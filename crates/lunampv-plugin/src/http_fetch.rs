use std::collections::HashMap;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::time::Duration;

use base64::Engine;
use flate2::read::{DeflateDecoder, ZlibDecoder};
use futures_util::StreamExt;
use reqwest::Method;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::error::{PluginError, PluginResult};

pub const DEFAULT_FETCH_TIMEOUT_MS: u64 = 15_000;
pub const MAX_FETCH_TIMEOUT_MS: u64 = 60_000;
pub const MAX_FETCH_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_FETCH_REDIRECTS: usize = 10;

/// HTTP fetch request submitted by a plugin with the `http-fetch` capability.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpFetchRequest {
    pub url: String,
    #[serde(default = "default_get_method")]
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

fn default_get_method() -> String {
    "GET".to_string()
}

/// Bounded HTTP fetch response returned to plugins without WebView CORS restrictions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpFetchResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub set_cookies: Vec<String>,
    pub body_text: String,
    pub body_base64: String,
}

/// Returns `true` if `ip` belongs to a loopback, private RFC 1918, link-local / cloud metadata,
/// CGNAT, unspecified, multicast, documentation, ULA, or reserved network range.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

fn is_blocked_ipv4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        // 0.0.0.0/8 ("this network")
        || octets[0] == 0
        // 100.64.0.0/10 (RFC 6598 CGNAT / Tailscale / NetBird mesh space)
        || (octets[0] == 100 && (octets[1] & 0xC0) == 64)
        // 198.18.0.0/15 (benchmarking)
        || (octets[0] == 198 && (octets[1] & 0xFE) == 18)
        // 240.0.0.0/4 (reserved)
        || octets[0] >= 240
}

fn is_blocked_ipv6(v6: Ipv6Addr) -> bool {
    if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
        return true;
    }
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_blocked_ipv4(mapped);
    }
    let segs = v6.segments();
    // Unique Local Addresses: fc00::/7
    if (segs[0] & 0xFE00) == 0xFC00 {
        return true;
    }
    // Link-Local Unicast: fe80::/10
    if (segs[0] & 0xFFC0) == 0xFE80 {
        return true;
    }
    // Deprecated Site-Local: fec0::/10
    if (segs[0] & 0xFFC0) == 0xFEC0 {
        return true;
    }
    // Documentation prefix: 2001:db8::/32
    if segs[0] == 0x2001 && segs[1] == 0x0DB8 {
        return true;
    }
    // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
    if segs[0..6] == [0, 0, 0, 0, 0, 0] {
        let embedded = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xFF) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xFF) as u8,
        );
        return is_blocked_ipv4(embedded);
    }
    // NAT64 well-known prefix: 64:ff9b::/96
    if segs[0] == 0x0064 && segs[1] == 0xFF9B && segs[2..6] == [0, 0, 0, 0] {
        let embedded = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xFF) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xFF) as u8,
        );
        return is_blocked_ipv4(embedded);
    }
    false
}

/// Returns `true` if `host` is a known loopback or cloud metadata hostname.
pub fn is_blocked_hostname(host: &str) -> bool {
    let clean = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if clean.is_empty() {
        return true;
    }
    matches!(
        clean.as_str(),
        "localhost"
            | "localhost.localdomain"
            | "ip6-localhost"
            | "ip6-loopback"
            | "metadata.google.internal"
            | "metadata.goog"
            | "metadata"
            | "instance-data"
    ) || clean.ends_with(".localhost")
        || clean.ends_with(".localhost.localdomain")
}

fn is_ip_blocked_with_mode(ip: IpAddr, allow_loopback: bool) -> bool {
    if allow_loopback && ip.is_loopback() {
        return false;
    }
    is_blocked_ip(ip)
}

/// Validates a URL's scheme, hostname, and IP literal against SSRF rules.
/// Returns `(host, port)` on success.
pub fn validate_url_static(url: &Url, allow_loopback: bool) -> PluginResult<(String, u16)> {
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(PluginError::Http(format!(
                "disallowed url scheme '{other}', only http and https are allowed"
            )));
        }
    }

    let port = url
        .port_or_known_default()
        .ok_or_else(|| PluginError::Http("unable to determine port for url".into()))?;

    let host = url
        .host()
        .ok_or_else(|| PluginError::Http("url is missing a host".into()))?;

    match host {
        Host::Ipv4(v4) => {
            if is_ip_blocked_with_mode(IpAddr::V4(v4), allow_loopback) {
                return Err(PluginError::Http(format!(
                    "ssrf protection blocked private or reserved IPv4 target: {v4}"
                )));
            }
            Ok((v4.to_string(), port))
        }
        Host::Ipv6(v6) => {
            if is_ip_blocked_with_mode(IpAddr::V6(v6), allow_loopback) {
                return Err(PluginError::Http(format!(
                    "ssrf protection blocked private or reserved IPv6 target: {v6}"
                )));
            }
            Ok((v6.to_string(), port))
        }
        Host::Domain(domain) => {
            let trimmed = domain.trim().trim_end_matches('.');
            if trimmed.is_empty() {
                return Err(PluginError::Http("url host cannot be empty".into()));
            }
            if !allow_loopback && is_blocked_hostname(trimmed) {
                return Err(PluginError::Http(format!(
                    "ssrf protection blocked internal hostname: {trimmed}"
                )));
            }
            // Also catch IP literals parsed as domains (e.g. non-canonical forms).
            if let Ok(ip) = trimmed.parse::<IpAddr>()
                && is_ip_blocked_with_mode(ip, allow_loopback)
            {
                return Err(PluginError::Http(format!(
                    "ssrf protection blocked private or reserved IP target: {ip}"
                )));
            }
            Ok((trimmed.to_string(), port))
        }
    }
}

/// Validates a set of DNS-resolved socket addresses against SSRF rules.
pub fn validate_resolved_addrs(
    host: &str,
    addrs: &[SocketAddr],
    allow_loopback: bool,
) -> PluginResult<()> {
    if addrs.is_empty() {
        return Err(PluginError::Http(format!(
            "dns resolution returned no addresses for '{host}'"
        )));
    }
    for addr in addrs {
        if is_ip_blocked_with_mode(addr.ip(), allow_loopback) {
            return Err(PluginError::Http(format!(
                "ssrf protection blocked resolved private/reserved address {} for '{host}'",
                addr.ip()
            )));
        }
    }
    Ok(())
}

/// Validates a redirect target URL synchronously (scheme, host, IP literal, and DNS resolution).
pub fn validate_redirect_url_sync(url: &Url, allow_loopback: bool) -> PluginResult<()> {
    let (host, port) = validate_url_static(url, allow_loopback)?;
    if matches!(url.host(), Some(Host::Domain(_))) {
        let addrs: Vec<SocketAddr> = (host.as_str(), port)
            .to_socket_addrs()
            .map_err(|e| PluginError::Http(format!("redirect dns lookup failed for '{host}': {e}")))?
            .collect();
        validate_resolved_addrs(&host, &addrs, allow_loopback)?;
    }
    Ok(())
}

/// Builds a custom `reqwest::redirect::Policy` validating every redirect hop against SSRF rules
/// and bounding total redirects to `MAX_FETCH_REDIRECTS`.
pub fn build_ssrf_redirect_policy(allow_loopback: bool) -> Policy {
    Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_FETCH_REDIRECTS {
            return attempt.error(format!(
                "redirect limit ({MAX_FETCH_REDIRECTS}) exceeded"
            ));
        }
        match validate_redirect_url_sync(attempt.url(), allow_loopback) {
            Ok(()) => attempt.follow(),
            Err(err) => attempt.error(err.to_string()),
        }
    })
}

async fn resolve_and_validate_url(
    url: &Url,
    allow_loopback: bool,
) -> PluginResult<Vec<SocketAddr>> {
    let (host, port) = validate_url_static(url, allow_loopback)?;
    match url.host() {
        Some(Host::Ipv4(v4)) => Ok(vec![SocketAddr::new(IpAddr::V4(v4), port)]),
        Some(Host::Ipv6(v6)) => Ok(vec![SocketAddr::new(IpAddr::V6(v6), port)]),
        Some(Host::Domain(_)) => {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
                .await
                .map_err(|e| PluginError::Http(format!("dns lookup failed for '{host}': {e}")))?
                .collect();
            validate_resolved_addrs(&host, &addrs, allow_loopback)?;
            Ok(addrs)
        }
        None => Err(PluginError::Http("url is missing a host".into())),
    }
}

/// Async HTTP client for plugins enforcing http/https schemes, SSRF + redirect hop validation,
/// timeouts, and response size caps.
#[derive(Clone)]
pub struct HttpFetcher {
    max_response_bytes: usize,
    allow_loopback_initial: bool,
    allow_loopback_redirects: bool,
    disable_proxy: bool,
}

impl Default for HttpFetcher {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpFetcher {
    pub fn new() -> Self {
        Self {
            max_response_bytes: MAX_FETCH_RESPONSE_BYTES,
            allow_loopback_initial: false,
            allow_loopback_redirects: false,
            disable_proxy: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn new_for_loopback_test(
        max_response_bytes: usize,
        allow_loopback_redirects: bool,
    ) -> Self {
        Self {
            max_response_bytes,
            allow_loopback_initial: true,
            allow_loopback_redirects,
            disable_proxy: true,
        }
    }

    fn build_request_client(
        &self,
        domain_host: Option<&str>,
        pinned_addrs: &[SocketAddr],
    ) -> PluginResult<reqwest::Client> {
        // Disable reqwest's strict RFC 1950 deflate auto-decoder because servers such as
        // comment.bilibili.com send raw RFC 1951 deflate streams with `Content-Encoding: deflate`.
        // We decode deflate manually below with zlib -> raw-deflate fallback and size bounds.
        let mut builder = reqwest::Client::builder()
            .user_agent("LunaMPV/0.1.0")
            .no_deflate()
            .redirect(build_ssrf_redirect_policy(self.allow_loopback_redirects));

        if self.disable_proxy {
            builder = builder.no_proxy();
        }
        if let Some(host) = domain_host
            && !pinned_addrs.is_empty()
        {
            builder = builder.resolve_to_addrs(host, pinned_addrs);
        }

        builder
            .build()
            .map_err(|e| PluginError::Http(format!("failed to construct http client: {e}")))
    }

    /// Executes an HTTP/HTTPS request enforcing SSRF checks on initial DNS resolution and every
    /// redirect hop, returning status, headers, `Set-Cookie` values, text, and base64 bytes.
    pub async fn fetch(&self, req: &HttpFetchRequest) -> PluginResult<HttpFetchResponse> {
        let parsed = Url::parse(&req.url)
            .map_err(|e| PluginError::Http(format!("invalid fetch url: {e}")))?;

        let resolved_addrs =
            resolve_and_validate_url(&parsed, self.allow_loopback_initial).await?;

        let method = Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|e| PluginError::Http(format!("invalid http method '{}': {e}", req.method)))?;

        let timeout_ms = req
            .timeout_ms
            .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS)
            .clamp(500, MAX_FETCH_TIMEOUT_MS);

        let domain_host = match parsed.host() {
            Some(Host::Domain(d)) => Some(d.trim().trim_end_matches('.')),
            _ => None,
        };
        let active_client = self.build_request_client(domain_host, &resolved_addrs)?;

        let mut builder = active_client
            .request(method, parsed)
            .timeout(Duration::from_millis(timeout_ms));

        for (k, v) in &req.headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
        if let Some(body) = &req.body {
            builder = builder.body(body.clone());
        }

        let response = builder
            .send()
            .await
            .map_err(|e| PluginError::Http(format!("http request failed: {e}")))?;

        let status = response.status().as_u16();
        // If reqwest declined to follow a redirect (e.g. non-http/https Location such as file://),
        // explicitly validate the Location target so disallowed schemes fail closed.
        if response.status().is_redirection()
            && let Some(loc_val) = response.headers().get(reqwest::header::LOCATION)
            && let Ok(loc_str) = loc_val.to_str()
            && let Ok(target) = response.url().join(loc_str.trim())
        {
            validate_url_static(&target, self.allow_loopback_redirects)?;
        }
        if let Some(cl) = response.content_length()
            && cl > self.max_response_bytes as u64
        {
            return Err(PluginError::Http(format!(
                "response size {cl} exceeds limit of {} bytes",
                self.max_response_bytes
            )));
        }

        let mut headers = HashMap::new();
        let mut set_cookies = Vec::new();
        for (name, val) in response.headers() {
            let key = name.as_str().to_ascii_lowercase();
            let value_str = val.to_str().unwrap_or("").to_string();
            if key == "set-cookie" {
                set_cookies.push(value_str.clone());
                headers
                    .entry(key)
                    .and_modify(|existing: &mut String| {
                        existing.push('\n');
                        existing.push_str(&value_str);
                    })
                    .or_insert(value_str);
            } else {
                headers
                    .entry(key)
                    .and_modify(|existing: &mut String| {
                        existing.push_str(", ");
                        existing.push_str(&value_str);
                    })
                    .or_insert(value_str);
            }
        }

        let mut body_bytes = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res
                .map_err(|e| PluginError::Http(format!("failed reading response body: {e}")))?;
            if body_bytes.len().saturating_add(chunk.len()) > self.max_response_bytes {
                return Err(PluginError::Http(format!(
                    "response body exceeds limit of {} bytes",
                    self.max_response_bytes
                )));
            }
            body_bytes.extend_from_slice(&chunk);
        }

        let content_encoding = headers
            .get("content-encoding")
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if content_encoding
            .split(',')
            .any(|part| part.trim() == "deflate")
            && !body_bytes.is_empty()
        {
            body_bytes = decode_deflate_bounded(&body_bytes, self.max_response_bytes)?;
        }

        let body_text = String::from_utf8_lossy(&body_bytes).into_owned();
        let body_base64 = base64::engine::general_purpose::STANDARD.encode(&body_bytes);

        Ok(HttpFetchResponse {
            status,
            headers,
            set_cookies,
            body_text,
            body_base64,
        })
    }
}

fn read_decoder_bounded<R: Read>(mut decoder: R, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = (&mut decoder).take((max_bytes as u64).saturating_add(1));
    limited.read_to_end(&mut out)?;
    if out.len() > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("decoded response exceeds limit of {max_bytes} bytes"),
        ));
    }
    Ok(out)
}

/// Decodes an HTTP `Content-Encoding: deflate` payload, trying RFC 1950 zlib framing first
/// and falling back to raw RFC 1951 deflate (used by Bilibili danmaku XML endpoints).
fn decode_deflate_bounded(raw: &[u8], max_bytes: usize) -> PluginResult<Vec<u8>> {
    if let Ok(decoded) = read_decoder_bounded(ZlibDecoder::new(raw), max_bytes) {
        return Ok(decoded);
    }
    read_decoder_bounded(DeflateDecoder::new(raw), max_bytes)
        .map_err(|e| PluginError::Http(format!("failed decoding deflate response body: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn rejects_non_http_schemes() {
        let fetcher = HttpFetcher::new();
        for bad in ["file:///etc/passwd", "ftp://example.com/a", "data:text/plain,hi"] {
            let req = HttpFetchRequest {
                url: bad.into(),
                method: "GET".into(),
                headers: HashMap::new(),
                body: None,
                timeout_ms: None,
            };
            assert!(fetcher.fetch(&req).await.is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn blocks_ssrf_loopback_private_link_local_metadata_and_ipv6_ranges() {
        let fetcher = HttpFetcher::new();
        let cgnat_url = format!("http://{}/cgnat", Ipv4Addr::new(100, 64, 0, 1));
        let blocked_urls = [
            "http://127.0.0.1:8080/admin",
            "http://127.0.0.2/internal",
            "http://localhost/secret",
            "http://sub.localhost:3000/",
            "http://[::1]:8080/",
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://10.0.0.1/router",
            "http://172.16.0.1/internal",
            "http://172.31.255.254/internal",
            "http://192.168.1.1/admin",
            "http://169.254.169.254/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://[fe80::1]/linklocal",
            "http://[fc00::1]/ula",
            "http://[fd12:3456:789a::1]/ula",
            cgnat_url.as_str(),
            "http://0.0.0.0:80/",
            "http://[64:ff9b::169.254.169.254]/nat64-metadata",
        ];

        for url in blocked_urls {
            let req = HttpFetchRequest {
                url: url.into(),
                method: "GET".into(),
                headers: HashMap::new(),
                body: None,
                timeout_ms: Some(1_000),
            };
            let err = fetcher.fetch(&req).await.expect_err(url);
            assert!(
                err.to_string().to_ascii_lowercase().contains("ssrf")
                    || err.to_string().to_ascii_lowercase().contains("blocked"),
                "expected SSRF error for {url}, got: {err}"
            );
        }
    }

    #[test]
    fn validates_public_vs_private_ips_and_dns_resolution_results() {
        assert!(!is_blocked_ip(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
        assert!(!is_blocked_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));
        assert!(!is_blocked_ip(IpAddr::V4(Ipv4Addr::new(172, 15, 0, 1))));
        assert!(!is_blocked_ip(IpAddr::V4(Ipv4Addr::new(172, 32, 0, 1))));
        assert!(!is_blocked_ip("2606:4700:4700::1111".parse().unwrap()));

        // DNS-to-private-IP bypass detection: even if a hostname looks public, any private
        // resolved IP in the answer set must reject the request.
        let mixed_addrs = vec![
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 42)), 443),
        ];
        assert!(validate_resolved_addrs("rebind.example.com", &mixed_addrs, false).is_err());

        let metadata_addrs = vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            80,
        )];
        assert!(validate_resolved_addrs("evil.example.com", &metadata_addrs, false).is_err());

        let public_addrs = vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
            443,
        )];
        assert!(validate_resolved_addrs("example.com", &public_addrs, false).is_ok());
    }

    #[tokio::test]
    async fn blocks_redirects_to_private_metadata_or_loopback_targets() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();

        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let location = if req.starts_with("GET /redir-metadata ") {
                        "http://169.254.169.254/latest/meta-data/".to_string()
                    } else if req.starts_with("GET /redir-private ") {
                        "http://10.0.0.1/secret".to_string()
                    } else if req.starts_with("GET /redir-loopback ") {
                        format!("http://127.0.0.1:{port}/reached")
                    } else if req.starts_with("GET /redir-file ") {
                        "file:///etc/passwd".to_string()
                    } else {
                        let resp =
                            "HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nreached";
                        let _ = sock.write_all(resp.as_bytes()).await;
                        return;
                    };
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        // Allow connecting to the local mock origin on hop 0, but enforce strict SSRF policy
        // (including blocking loopback!) on every redirect hop.
        let fetcher = HttpFetcher::new_for_loopback_test(MAX_FETCH_RESPONSE_BYTES, false);

        for path in [
            "/redir-metadata",
            "/redir-private",
            "/redir-loopback",
            "/redir-file",
        ] {
            let req = HttpFetchRequest {
                url: format!("http://127.0.0.1:{port}{path}"),
                method: "GET".into(),
                headers: HashMap::new(),
                body: None,
                timeout_ms: Some(3_000),
            };
            assert!(
                fetcher.fetch(&req).await.is_err(),
                "redirect path {path} must be blocked by SSRF redirect policy"
            );
        }
    }

    #[tokio::test]
    async fn fetches_multi_set_cookie_and_enforces_size_cap() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();

        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /big ") {
                        let body = "A".repeat(256);
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let body = r#"{"ok":true}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: SESSDATA=abc; Path=/\r\nSet-Cookie: bili_jct=xyz; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let fetcher = HttpFetcher::new_for_loopback_test(128, false);
        let ok_req = HttpFetchRequest {
            url: format!("http://127.0.0.1:{port}/cookies"),
            method: "GET".into(),
            headers: HashMap::new(),
            body: None,
            timeout_ms: Some(5_000),
        };
        let resp = fetcher.fetch(&ok_req).await.expect("fetch ok");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body_text, r#"{"ok":true}"#);
        assert_eq!(resp.set_cookies.len(), 2);
        assert!(resp.set_cookies[0].contains("SESSDATA=abc"));
        assert!(resp.set_cookies[1].contains("bili_jct=xyz"));

        let big_req = HttpFetchRequest {
            url: format!("http://127.0.0.1:{port}/big"),
            method: "GET".into(),
            headers: HashMap::new(),
            body: None,
            timeout_ms: Some(5_000),
        };
        assert!(fetcher.fetch(&big_req).await.is_err());
    }

    #[tokio::test]
    async fn decodes_both_raw_and_zlib_deflate_responses() {
        use flate2::Compression;
        use flate2::write::{DeflateEncoder, ZlibEncoder};
        use std::io::Write;

        let xml_payload = b"<i><d p=\"1.5,1,25,16777215,0,0,0,0\">hello danmaku</d></i>";

        let mut raw_enc = DeflateEncoder::new(Vec::new(), Compression::default());
        raw_enc.write_all(xml_payload).expect("write raw");
        let raw_bytes = raw_enc.finish().expect("finish raw");

        let mut zlib_enc = ZlibEncoder::new(Vec::new(), Compression::default());
        zlib_enc.write_all(xml_payload).expect("write zlib");
        let zlib_bytes = zlib_enc.finish().expect("finish zlib");

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();

        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let raw_bytes = raw_bytes.clone();
                let zlib_bytes = zlib_bytes.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let body = if req.starts_with("GET /raw ") {
                        raw_bytes
                    } else {
                        zlib_bytes
                    };
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nContent-Encoding: deflate\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = sock.write_all(header.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                });
            }
        });

        let fetcher = HttpFetcher::new_for_loopback_test(MAX_FETCH_RESPONSE_BYTES, false);
        for path in ["/raw", "/zlib"] {
            let req = HttpFetchRequest {
                url: format!("http://127.0.0.1:{port}{path}"),
                method: "GET".into(),
                headers: HashMap::new(),
                body: None,
                timeout_ms: Some(5_000),
            };
            let resp = fetcher.fetch(&req).await.expect("fetch deflate");
            assert_eq!(resp.status, 200);
            assert!(resp.body_text.contains("hello danmaku"), "{path}");
        }
    }
}
