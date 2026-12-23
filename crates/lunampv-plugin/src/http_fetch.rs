use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;

use base64::Engine;
use flate2::read::{DeflateDecoder, ZlibDecoder};
use futures_util::StreamExt;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::{PluginError, PluginResult};

pub const DEFAULT_FETCH_TIMEOUT_MS: u64 = 15_000;
pub const MAX_FETCH_TIMEOUT_MS: u64 = 60_000;
pub const MAX_FETCH_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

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

/// Async HTTP client for plugins enforcing http/https schemes, timeouts, and size caps.
#[derive(Clone)]
pub struct HttpFetcher {
    client: reqwest::Client,
    direct_client: reqwest::Client,
    max_response_bytes: usize,
}

impl Default for HttpFetcher {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpFetcher {
    pub fn new() -> Self {
        // Disable reqwest's strict RFC 1950 deflate auto-decoder because servers such as
        // comment.bilibili.com send raw RFC 1951 deflate streams with `Content-Encoding: deflate`.
        // We decode deflate manually below with zlib -> raw-deflate fallback and size bounds.
        let client = reqwest::Client::builder()
            .user_agent("LunaMPV/0.1.0")
            .no_deflate()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let direct_client = reqwest::Client::builder()
            .user_agent("LunaMPV/0.1.0")
            .no_deflate()
            .no_proxy()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            client,
            direct_client,
            max_response_bytes: MAX_FETCH_RESPONSE_BYTES,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_max_bytes(max_response_bytes: usize) -> Self {
        let mut fetcher = Self::new();
        fetcher.max_response_bytes = max_response_bytes;
        fetcher
    }

    /// Executes an HTTP/HTTPS request and returns status, headers, `Set-Cookie` values,
    /// UTF-8 lossy text, and base64-encoded raw bytes.
    pub async fn fetch(&self, req: &HttpFetchRequest) -> PluginResult<HttpFetchResponse> {
        let parsed = Url::parse(&req.url)
            .map_err(|e| PluginError::Http(format!("invalid fetch url: {e}")))?;
        match parsed.scheme() {
            "http" | "https" => {}
            other => {
                return Err(PluginError::Http(format!(
                    "disallowed url scheme '{other}', only http and https are allowed"
                )));
            }
        }

        let method = Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|e| PluginError::Http(format!("invalid http method '{}': {e}", req.method)))?;

        let timeout_ms = req
            .timeout_ms
            .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS)
            .clamp(500, MAX_FETCH_TIMEOUT_MS);

        let is_loopback = parsed
            .host_str()
            .is_some_and(|h| h == "127.0.0.1" || h == "localhost" || h == "::1");
        let active_client = if is_loopback {
            &self.direct_client
        } else {
            &self.client
        };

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

        let fetcher = HttpFetcher::with_max_bytes(128);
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

        let fetcher = HttpFetcher::new();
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
