use std::collections::{HashMap, HashSet};
use std::io::SeekFrom;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use lunampv_quic::{QuicVodServer, append_quic_params};
use serde::{Deserialize, Serialize};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::{PluginError, PluginResult};

const MAX_REQUEST_HEADER_BYTES: usize = 16 * 1024;
const HEADER_READ_TIMEOUT_SECS: u64 = 10;
const STREAM_BUF_CAPACITY: usize = 64 * 1024;

/// Metadata returned when a local read-only HTTP Range media share starts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpShareInfo {
    pub share_id: String,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quic_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cert_sha256: Option<String>,
    pub token: String,
    pub filename: String,
    pub file_size: u64,
    pub mime_type: String,
    pub urls: Vec<String>,
    pub local_url: String,
}

struct ActiveShare {
    plugin_id: String,
    shutdown_tx: watch::Sender<bool>,
    quic_server: Option<QuicVodServer>,
}

/// Zero-copy read-only HTTP/1.1 Range media server for Watch Together local file sharing.
#[derive(Default)]
pub struct HttpShareManager {
    shares: Arc<Mutex<HashMap<String, ActiveShare>>>,
}

impl HttpShareManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts an isolated HTTP Range listener pinned strictly to `file_path`.
    pub async fn start(
        &self,
        plugin_id: &str,
        file_path: &Path,
        bind_addr: Option<&str>,
    ) -> PluginResult<HttpShareInfo> {
        let canonical_path = std::fs::canonicalize(file_path).map_err(|e| {
            PluginError::Http(format!(
                "cannot access shared media file '{}': {e}",
                file_path.display()
            ))
        })?;
        let meta = std::fs::metadata(&canonical_path)?;
        if !meta.is_file() {
            return Err(PluginError::Http(format!(
                "shared path '{}' is not a regular file",
                canonical_path.display()
            )));
        }

        let file_size = meta.len();
        let filename = canonical_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("media.bin")
            .to_string();
        let mime_type = mime_for_path(&canonical_path).to_string();

        let bind_target = bind_addr
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("0.0.0.0:0");

        let listener = TcpListener::bind(bind_target).await.map_err(|e| {
            PluginError::Http(format!("failed to bind share listener '{bind_target}': {e}"))
        })?;
        let local_addr = listener.local_addr()?;
        let port = local_addr.port();

        let share_id = Uuid::new_v4().simple().to_string();
        let token = generate_hex_token_32()?;
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let quic_server = match QuicVodServer::start(
            local_addr.ip(),
            canonical_path.clone(),
            share_id.clone(),
            token.clone(),
            mime_type.clone(),
        )
        .await
        {
            Ok(server) => Some(server),
            Err(err) => {
                tracing::warn!("failed to start QUIC BBR sidecar for VOD share (falling back to HTTP only): {err}");
                None
            }
        };
        let quic_port = quic_server.as_ref().map(QuicVodServer::port);
        let cert_sha256 = quic_server
            .as_ref()
            .map(|s| s.cert_sha256_hex().to_string());

        let pinned_path = Arc::new(canonical_path);
        let expected_path = Arc::new(format!("/stream/{share_id}"));
        let expected_token = Arc::new(token.clone());
        let mime_arc = Arc::new(mime_type.clone());

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((stream, _peer)) => {
                                let path_ref = Arc::clone(&pinned_path);
                                let exp_path = Arc::clone(&expected_path);
                                let exp_tok = Arc::clone(&expected_token);
                                let mime = Arc::clone(&mime_arc);
                                tokio::spawn(async move {
                                    let _ = handle_connection(stream, path_ref, exp_path, exp_tok, mime).await;
                                });
                            }
                            Err(err) => {
                                tracing::debug!("http share accept error: {err}");
                                break;
                            }
                        }
                    }
                }
            }
        });

        {
            let mut guard = self
                .shares
                .lock()
                .map_err(|_| PluginError::Http("http share lock poisoned".into()))?;
            guard.insert(
                share_id.clone(),
                ActiveShare {
                    plugin_id: plugin_id.to_string(),
                    shutdown_tx,
                    quic_server,
                },
            );
        }

        let ips = enumerate_share_ipv4s();
        let decorate = |base: String| -> String {
            if let (Some(qp), Some(fp)) = (quic_port, cert_sha256.as_deref()) {
                append_quic_params(&base, qp, fp)
            } else {
                base
            }
        };
        let local_url = decorate(format!("http://127.0.0.1:{port}/stream/{share_id}?token={token}"));
        let mut urls: Vec<String> = ips
            .into_iter()
            .map(|ip| decorate(format!("http://{ip}:{port}/stream/{share_id}?token={token}")))
            .collect();
        if urls.is_empty() {
            urls.push(local_url.clone());
        }

        Ok(HttpShareInfo {
            share_id,
            port,
            quic_port,
            cert_sha256,
            token,
            filename,
            file_size,
            mime_type,
            urls,
            local_url,
        })
    }

    /// Stops an active HTTP Range share owned by `plugin_id` (or any plugin if `plugin_id` is None).
    pub fn stop(&self, plugin_id: Option<&str>, share_id: &str) -> PluginResult<bool> {
        let mut guard = self
            .shares
            .lock()
            .map_err(|_| PluginError::Http("http share lock poisoned".into()))?;
        if let Some(pid) = plugin_id
            && let Some(active) = guard.get(share_id)
            && active.plugin_id != pid
        {
            return Err(PluginError::PermissionDenied {
                plugin_id: pid.to_string(),
                capability: "http-range-share".into(),
                reason: "share is owned by another plugin".into(),
            });
        }
        if let Some(active) = guard.remove(share_id) {
            let _ = active.shutdown_tx.send(true);
            if let Some(quic) = active.quic_server {
                quic.stop();
            }
            return Ok(true);
        }
        Ok(false)
    }

    /// Stops all active shares belonging to a specific plugin (e.g. on plugin disable).
    pub fn stop_all_for_plugin(&self, plugin_id: &str) {
        if let Ok(mut guard) = self.shares.lock() {
            let ids: Vec<String> = guard
                .iter()
                .filter(|(_, s)| s.plugin_id == plugin_id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                if let Some(active) = guard.remove(&id) {
                    let _ = active.shutdown_tx.send(true);
                    if let Some(quic) = active.quic_server {
                        quic.stop();
                    }
                }
            }
        }
    }

    /// Stops all active shares across all plugins.
    pub fn stop_all(&self) {
        if let Ok(mut guard) = self.shares.lock() {
            for (_, active) in guard.drain() {
                let _ = active.shutdown_tx.send(true);
                if let Some(quic) = active.quic_server {
                    quic.stop();
                }
            }
        }
    }
}

impl Drop for HttpShareManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    pinned_path: Arc<PathBuf>,
    expected_path: Arc<String>,
    expected_token: Arc<String>,
    mime_type: Arc<String>,
) -> std::io::Result<()> {
    let raw_req = match read_http_headers(&mut stream).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) | Err(_) => return Ok(()),
    };

    let req_text = String::from_utf8_lossy(&raw_req);
    let mut lines = req_text.lines();
    let Some(request_line) = lines.next() else {
        write_simple_response(&mut stream, "400 Bad Request", "bad request").await?;
        return Ok(());
    };

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let _version = parts.next().unwrap_or("");

    let is_head = match method {
        "GET" => false,
        "HEAD" => true,
        _ => {
            write_simple_response(&mut stream, "405 Method Not Allowed", "method not allowed")
                .await?;
            return Ok(());
        }
    };

    let (path_part, query_part) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };

    if path_part != expected_path.as_str() {
        write_simple_response(&mut stream, "404 Not Found", "not found").await?;
        return Ok(());
    }

    let provided_token = query_part.and_then(|q| {
        q.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            if k == "token" { Some(v) } else { None }
        })
    });

    match provided_token {
        Some(tok) if constant_time_eq(tok.as_bytes(), expected_token.as_bytes()) => {}
        _ => {
            write_simple_response(&mut stream, "403 Forbidden", "forbidden").await?;
            return Ok(());
        }
    }

    let mut range_header: Option<String> = None;
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, val)) = trimmed.split_once(':')
            && name.trim().eq_ignore_ascii_case("range")
        {
            range_header = Some(val.trim().to_string());
        }
    }

    let mut file = match File::open(pinned_path.as_ref()).await {
        Ok(f) => f,
        Err(_) => {
            write_simple_response(&mut stream, "404 Not Found", "file unavailable").await?;
            return Ok(());
        }
    };
    let file_len = file.metadata().await?.len();

    let (status_line, start, end, is_partial) = if let Some(raw_range) = range_header {
        match parse_byte_range(&raw_range, file_len) {
            Some((s, e)) => ("206 Partial Content", s, e, true),
            None => {
                let resp = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{file_len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(resp.as_bytes()).await?;
                stream.flush().await?;
                return Ok(());
            }
        }
    } else if file_len == 0 {
        ("200 OK", 0, 0, false)
    } else {
        ("200 OK", 0, file_len - 1, false)
    };

    let content_length = if file_len == 0 { 0 } else { end - start + 1 };

    let mut headers = format!(
        "HTTP/1.1 {status_line}\r\nAccept-Ranges: bytes\r\nContent-Type: {mime_type}\r\nContent-Length: {content_length}\r\nCache-Control: no-store\r\nConnection: close\r\n"
    );
    if is_partial {
        headers.push_str(&format!("Content-Range: bytes {start}-{end}/{file_len}\r\n"));
    }
    headers.push_str("\r\n");

    stream.write_all(headers.as_bytes()).await?;

    if !is_head && content_length > 0 {
        file.seek(SeekFrom::Start(start)).await?;
        let limited = file.take(content_length);
        let mut reader = BufReader::with_capacity(STREAM_BUF_CAPACITY, limited);
        let _ = tokio::io::copy_buf(&mut reader, &mut stream).await;
    }

    let _ = stream.flush().await;
    Ok(())
}

async fn read_http_headers(stream: &mut TcpStream) -> std::io::Result<Option<Vec<u8>>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];

    let res = tokio::time::timeout(Duration::from_secs(HEADER_READ_TIMEOUT_SECS), async {
        loop {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                return Ok::<Option<Vec<u8>>, std::io::Error>(None);
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n")
                || buf.windows(2).any(|w| w == b"\n\n")
            {
                return Ok(Some(buf));
            }
            if buf.len() > MAX_REQUEST_HEADER_BYTES {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "request headers too large",
                ));
            }
        }
    })
    .await;

    match res {
        Ok(inner) => inner,
        Err(_) => Ok(None),
    }
}

async fn write_simple_response(
    stream: &mut TcpStream,
    status: &str,
    body: &str,
) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

/// Parses a single RFC 7233 byte range (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
pub fn parse_byte_range(header: &str, file_len: u64) -> Option<(u64, u64)> {
    if file_len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    // Reject multi-range specs for simplicity and predictability in media players.
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        // Suffix range: bytes=-N
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = file_len.saturating_sub(suffix);
        return Some((start, file_len - 1));
    }

    let start: u64 = start_s.parse().ok()?;
    if start >= file_len {
        return None;
    }

    let end = if end_s.is_empty() {
        file_len - 1
    } else {
        let parsed: u64 = end_s.parse().ok()?;
        if parsed < start {
            return None;
        }
        parsed.min(file_len - 1)
    };

    Some((start, end))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_hex_token_32() -> PluginResult<String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| PluginError::Http(format!("CSPRNG failure: {e}")))?;
    Ok(hex::encode(bytes))
}

/// Enumerates local non-loopback IPv4 addresses (including LAN and NetBird/Tailscale overlay IPs).
pub fn enumerate_share_ipv4s() -> Vec<Ipv4Addr> {
    let Ok(ifaces) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };
    let mut normal = Vec::new();
    let mut link_local = Vec::new();
    let mut seen = HashSet::new();

    for iface in ifaces {
        if iface.is_loopback() {
            continue;
        }
        if let if_addrs::IfAddr::V4(v4) = iface.addr {
            let ip = v4.ip;
            if ip.is_loopback() || ip.is_unspecified() || !seen.insert(ip) {
                continue;
            }
            if ip.is_link_local() {
                link_local.push(ip);
            } else {
                normal.push(ip);
            }
        }
    }

    normal.sort();
    if normal.is_empty() {
        link_local.sort();
        return link_local;
    }
    normal
}

/// Maps common media file extensions to standard HTTP `Content-Type` values.
pub fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "ts" | "m2ts" => "video/mp2t",
        "flv" => "video/x-flv",
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "aac" | "m4a" => "audio/mp4",
        "ogg" | "opus" => "audio/ogg",
        "srt" => "text/plain; charset=utf-8",
        "vtt" => "text/vtt; charset=utf-8",
        "ass" => "text/x-ssa; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_rfc7233_byte_ranges() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_byte_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_byte_range("bytes=900-5000", 1000), Some((900, 999)));
        assert_eq!(parse_byte_range("bytes=1000-1010", 1000), None);
        assert_eq!(parse_byte_range("bytes=50-10", 1000), None);
        assert_eq!(parse_byte_range("bytes=-0", 1000), None);
    }

    #[tokio::test]
    async fn live_http_range_206_streaming_and_token_enforcement() {
        let tmp = TempDir::new().expect("tempdir");
        let media_path = tmp.path().join("clip.mp4");
        let payload: Vec<u8> = (0u8..=255).cycle().take(128 * 1024).collect();
        std::fs::write(&media_path, &payload).expect("write fixture");

        let mgr = HttpShareManager::new();
        let info = mgr
            .start("watch-together", &media_path, Some("127.0.0.1:0"))
            .await
            .expect("start share");

        assert_eq!(info.token.len(), 32);
        assert_eq!(info.file_size, payload.len() as u64);
        assert_eq!(info.mime_type, "video/mp4");
        assert!(info.quic_port.is_some());
        assert_eq!(info.cert_sha256.as_deref().map(str::len), Some(64));

        // 0. Verify transparent QUIC BBR local bridge streams exact content from `info.local_url`.
        let proxy = lunampv_quic::QuicMediaProxyManager::new();
        let proxied = proxy.prepare_for_url(&info.local_url).await;
        let proxied_url = match proxied {
            lunampv_quic::ProxyResolution::ProxiedQuic { local_url, .. } => local_url,
            other => panic!("expected ProxiedQuic for HttpShareManager URL, got {other:?}"),
        };
        let quic_client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("no_proxy client");
        let quic_partial = quic_client
            .get(&proxied_url)
            .header("Range", "bytes=2048-8191")
            .send()
            .await
            .expect("quic range req");
        assert_eq!(quic_partial.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            quic_partial.bytes().await.expect("quic body").as_ref(),
            &payload[2048..=8191]
        );
        proxy.stop_all();

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("no_proxy client");

        // 1. Missing token -> 403 Forbidden.
        let no_tok_url = format!("http://127.0.0.1:{}/stream/{}", info.port, info.share_id);
        let resp = client.get(&no_tok_url).send().await.expect("req");
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);

        // 2. Wrong token -> 403 Forbidden.
        let bad_tok_url = format!(
            "http://127.0.0.1:{}/stream/{}?token=00000000000000000000000000000000",
            info.port, info.share_id
        );
        let resp = client.get(&bad_tok_url).send().await.expect("req");
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);

        // 3. Unknown path -> 404 Not Found.
        let bad_path_url = format!(
            "http://127.0.0.1:{}/stream/does-not-exist?token={}",
            info.port, info.token
        );
        let resp = client.get(&bad_path_url).send().await.expect("req");
        assert_eq!(resp.status(), reqwest::StatusCode::NOT_FOUND);

        // 4. HEAD request -> 200 OK with Accept-Ranges and full Content-Length, empty body.
        let head = client.head(&info.local_url).send().await.expect("head");
        assert_eq!(head.status(), reqwest::StatusCode::OK);
        assert_eq!(
            head.headers().get("accept-ranges").and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(
            head.headers().get("content-length").and_then(|v| v.to_str().ok()),
            Some(payload.len().to_string().as_str())
        );
        assert!(head.bytes().await.expect("bytes").is_empty());

        // 5. Partial Range request -> 206 Partial Content matching exact slice.
        let partial = client
            .get(&info.local_url)
            .header("Range", "bytes=1024-5119")
            .send()
            .await
            .expect("range req");
        assert_eq!(partial.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            partial.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some(format!("bytes 1024-5119/{}", payload.len()).as_str())
        );
        let body = partial.bytes().await.expect("body");
        assert_eq!(body.as_ref(), &payload[1024..=5119]);

        // 6. Out-of-bounds range -> 416 Range Not Satisfiable.
        let oob = client
            .get(&info.local_url)
            .header("Range", "bytes=999999-1000000")
            .send()
            .await
            .expect("oob req");
        assert_eq!(oob.status(), reqwest::StatusCode::RANGE_NOT_SATISFIABLE);

        // 7. Stop shuts down listener immediately.
        assert!(mgr.stop(Some("watch-together"), &info.share_id).expect("stop"));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(client.get(&info.local_url).send().await.is_err());
    }
}
