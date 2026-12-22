//! Minimal single-port HTTP request router for `/health` and `/ws` upgrades.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;

use crate::protocol::HealthResponse;

/// Maximum bytes buffered while sniffing the HTTP request header.
pub const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;

/// Maximum time allowed for a client to send the initial HTTP request line/headers.
pub const HTTP_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Result of inspecting the initial HTTP request on a newly accepted TCP connection.
pub enum IncomingRoute {
    /// Plain `GET /health` or `HEAD /health` request.
    Health { head_only: bool },
    /// WebSocket upgrade candidate targeting `/ws`.
    WebSocket(PrefixedStream),
    /// Any other HTTP route, with status code and error label.
    HttpError {
        status_line: &'static str,
        error_code: &'static str,
    },
}

/// A `TcpStream` prefixed with bytes already read while peeking the HTTP request header.
pub struct PrefixedStream {
    prefix: Vec<u8>,
    offset: usize,
    inner: TcpStream,
}

impl PrefixedStream {
    pub fn new(prefix: Vec<u8>, inner: TcpStream) -> Self {
        Self {
            prefix,
            offset: 0,
            inner,
        }
    }
}

impl AsyncRead for PrefixedStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if this.offset < this.prefix.len() {
            let remaining = &this.prefix[this.offset..];
            let to_copy = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..to_copy]);
            this.offset += to_copy;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for PrefixedStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// Reads the initial HTTP request header from `stream` and classifies the route.
pub async fn inspect_connection(mut stream: TcpStream) -> io::Result<(IncomingRoute, Option<TcpStream>)> {
    let mut buffer = Vec::with_capacity(512);
    let mut chunk = [0u8; 1024];

    let read_result = tokio::time::timeout(HTTP_HANDSHAKE_TIMEOUT, async {
        loop {
            if find_header_end(&buffer).is_some() {
                break Ok(());
            }
            if buffer.len() >= MAX_HTTP_HEADER_BYTES {
                break Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "HTTP header exceeds limit",
                ));
            }
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                break Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Connection closed before HTTP header completed",
                ));
            }
            let remaining = MAX_HTTP_HEADER_BYTES.saturating_sub(buffer.len());
            let take = n.min(remaining);
            buffer.extend_from_slice(&chunk[..take]);
            if take < n {
                break Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "HTTP header exceeds limit",
                ));
            }
        }
    })
    .await;

    match read_result {
        Ok(Ok(())) => {}
        Ok(Err(err)) if err.kind() == io::ErrorKind::InvalidData => {
            return Ok((
                IncomingRoute::HttpError {
                    status_line: "431 Request Header Fields Too Large",
                    error_code: "header_too_large",
                },
                Some(stream),
            ));
        }
        Ok(Err(err)) => return Err(err),
        Err(_) => {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "HTTP handshake timed out",
            ));
        }
    }

    let Some(header_end) = find_header_end(&buffer) else {
        return Ok((
            IncomingRoute::HttpError {
                status_line: "400 Bad Request",
                error_code: "bad_request",
            },
            Some(stream),
        ));
    };

    let Ok(head_str) = std::str::from_utf8(&buffer[..header_end]) else {
        return Ok((
            IncomingRoute::HttpError {
                status_line: "400 Bad Request",
                error_code: "invalid_utf8",
            },
            Some(stream),
        ));
    };

    let Some(request_line) = head_str.lines().next() else {
        return Ok((
            IncomingRoute::HttpError {
                status_line: "400 Bad Request",
                error_code: "missing_request_line",
            },
            Some(stream),
        ));
    };

    let mut parts = request_line.split_whitespace();
    let Some(method) = parts.next() else {
        return Ok((
            IncomingRoute::HttpError {
                status_line: "400 Bad Request",
                error_code: "bad_request",
            },
            Some(stream),
        ));
    };
    let Some(raw_target) = parts.next() else {
        return Ok((
            IncomingRoute::HttpError {
                status_line: "400 Bad Request",
                error_code: "bad_request",
            },
            Some(stream),
        ));
    };
    let path = raw_target.split('?').next().unwrap_or(raw_target);

    if path == "/health" {
        return match method {
            "GET" => Ok((IncomingRoute::Health { head_only: false }, Some(stream))),
            "HEAD" => Ok((IncomingRoute::Health { head_only: true }, Some(stream))),
            _ => Ok((
                IncomingRoute::HttpError {
                    status_line: "405 Method Not Allowed",
                    error_code: "method_not_allowed",
                },
                Some(stream),
            )),
        };
    }

    if path == "/ws" || path == "/ws/" {
        if method != "GET" {
            return Ok((
                IncomingRoute::HttpError {
                    status_line: "405 Method Not Allowed",
                    error_code: "method_not_allowed",
                },
                Some(stream),
            ));
        }
        return Ok((
            IncomingRoute::WebSocket(PrefixedStream::new(buffer, stream)),
            None,
        ));
    }

    Ok((
        IncomingRoute::HttpError {
            status_line: "404 Not Found",
            error_code: "not_found",
        },
        Some(stream),
    ))
}

/// Writes an HTTP/1.1 `200 OK` JSON health response and closes the socket.
pub async fn write_health_response(
    mut stream: TcpStream,
    health: &HealthResponse,
    head_only: bool,
) -> io::Result<()> {
    let body = serde_json::to_string(health)
        .unwrap_or_else(|_| r#"{"status":"ok","rooms":0,"clients":0,"version":"0.1.0"}"#.to_string());
    write_json_response(&mut stream, "200 OK", &body, head_only).await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Writes a plain HTTP/1.1 JSON error response and closes the socket.
pub async fn write_error_response(
    mut stream: TcpStream,
    status_line: &str,
    error_code: &str,
) -> io::Result<()> {
    let body = format!(r#"{{"error":"{error_code}"}}"#);
    write_json_response(&mut stream, status_line, &body, false).await?;
    let _ = stream.shutdown().await;
    Ok(())
}

async fn write_json_response(
    stream: &mut TcpStream,
    status_line: &str,
    body: &str,
    head_only: bool,
) -> io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    if !head_only {
        stream.write_all(body.as_bytes()).await?;
    }
    stream.flush().await
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_crlf_header_boundary() {
        let req = b"GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n";
        assert_eq!(find_header_end(req), Some(req.len() - 4));
        assert_eq!(find_header_end(b"GET /health HTTP/1.1\r\n"), None);
    }
}
