//! Guest-side local `127.0.0.1` HTTP/1.1 -> QUIC BBR bridge proxy.
//!
//! Transparently intercepts LunaMPV share/live URLs carrying `&quic=<port>&fp=<sha256>`:
//! - Establishes a pinned-certificate QUIC BBR connection (1.5s timeout; falls back to HTTP/TCP on failure).
//! - For VOD files: serves RFC 7233 Range requests and accelerates large reads via 4-way
//!   striped 1 MiB concurrent QUIC BBR prefetch streams with instant cancellation on seek.
//! - For Live MKV streams: pumps a single low-latency QUIC BBR stream directly as chunked HTTP.

use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex as AsyncMutex, watch};
use tokio::task::JoinHandle;

use crate::tls::build_client_config;
use crate::{
    QuicMediaError, QuicMediaKind, QuicMediaRequest, QuicMediaResponse, QuicMediaResult,
    QuicMediaTarget, parse_quic_media_url, read_control_frame, write_control_frame,
};

const QUIC_CONNECT_TIMEOUT: Duration = Duration::from_millis(1500);
const LOCAL_HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_LOCAL_HEADER_BYTES: usize = 16 * 1024;
const VOD_STRIPED_THRESHOLD_BYTES: u64 = 512 * 1024;
const VOD_STRIPE_CHUNK_BYTES: u64 = 1024 * 1024;
const VOD_STRIPE_CONCURRENCY: usize = 4;
const LIVE_PUMP_BUF_BYTES: usize = 32 * 1024;
const SINGLE_STREAM_BUF_BYTES: usize = 64 * 1024;

/// Result returned when resolving a playback URL for `libmpv`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProxyResolution {
    /// Non-LunaMPV URL or no QUIC hint present; pass straight to `libmpv`.
    Passthrough(String),
    /// QUIC BBR connection established; pass `local_url` (`127.0.0.1`) to `libmpv`.
    ProxiedQuic {
        local_url: String,
        remote_addr: SocketAddr,
        handshake_ms: u64,
    },
    /// QUIC handshake failed or timed out; fall back cleanly to original HTTP/TCP URL.
    FallbackHttp {
        original_url: String,
        reason: String,
    },
}

impl ProxyResolution {
    pub fn effective_url(&self) -> &str {
        match self {
            Self::Passthrough(u) => u,
            Self::ProxiedQuic { local_url, .. } => local_url,
            Self::FallbackHttp { original_url, .. } => original_url,
        }
    }
}

/// Snapshot of the currently active QUIC media proxy session (if any).
#[derive(Debug, Clone, Serialize)]
pub struct QuicProxyStats {
    pub active: bool,
    pub kind: Option<QuicMediaKind>,
    pub remote_addr: Option<String>,
    pub local_port: Option<u16>,
    pub handshake_ms: Option<u64>,
}

struct CachedVodMeta {
    total_size: u64,
    content_type: String,
}

struct ProxySessionState {
    target: QuicMediaTarget,
    remote_addr: SocketAddr,
    endpoint: quinn::Endpoint,
    conn: AsyncMutex<quinn::Connection>,
    vod_meta: AsyncMutex<Option<CachedVodMeta>>,
}

impl ProxySessionState {
    async fn get_connection(&self) -> QuicMediaResult<quinn::Connection> {
        let mut guard = self.conn.lock().await;
        if guard.close_reason().is_none() {
            return Ok(guard.clone());
        }
        let fresh = dial_quic(&self.endpoint, self.remote_addr).await?;
        *guard = fresh.clone();
        Ok(fresh)
    }

    async fn get_vod_meta(&self) -> QuicMediaResult<(u64, String)> {
        if let Some(ref cached) = *self.vod_meta.lock().await {
            return Ok((cached.total_size, cached.content_type.clone()));
        }
        let conn = self.get_connection().await?;
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| QuicMediaError::Transport(format!("open HEAD bi-stream failed: {e}")))?;
        let req = QuicMediaRequest {
            kind: QuicMediaKind::Vod,
            share_id: self.target.share_id.clone(),
            token: self.target.token.clone(),
            head_only: true,
            start: None,
            end: None,
        };
        write_control_frame(&mut send, &req).await?;
        let _ = send.finish();

        let resp: QuicMediaResponse = read_control_frame(&mut recv).await?;
        if resp.status != 200 && resp.status != 206 {
            return Err(QuicMediaError::Protocol(format!(
                "remote VOD HEAD returned HTTP {}",
                resp.status
            )));
        }
        let total = resp.total_size.ok_or_else(|| {
            QuicMediaError::Protocol("remote VOD HEAD missing total_size".into())
        })?;
        let content_type = if resp.content_type.is_empty() {
            "application/octet-stream".to_string()
        } else {
            resp.content_type
        };

        let mut guard = self.vod_meta.lock().await;
        *guard = Some(CachedVodMeta {
            total_size: total,
            content_type: content_type.clone(),
        });
        Ok((total, content_type))
    }
}

struct ActiveBridge {
    kind: QuicMediaKind,
    remote_addr: SocketAddr,
    local_port: u16,
    handshake_ms: u64,
    endpoint: quinn::Endpoint,
    shutdown_tx: watch::Sender<bool>,
}

impl ActiveBridge {
    fn stop(&self) {
        let _ = self.shutdown_tx.send(true);
        self.endpoint.close(0u32.into(), b"proxy stopped");
    }
}

/// Manages the active local HTTP-to-QUIC BBR playback bridge for `src-tauri`.
#[derive(Default)]
pub struct QuicMediaProxyManager {
    active: Mutex<Option<ActiveBridge>>,
}

impl QuicMediaProxyManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Resolve a playback URL for `libmpv`: transparently proxies via QUIC BBR when hints are
    /// present and reachable, or falls back cleanly to HTTP/TCP on timeout/error.
    pub async fn prepare_for_url(&self, raw_url: &str) -> ProxyResolution {
        let Some(target) = parse_quic_media_url(raw_url) else {
            // Opening a non-QUIC URL tears down any previous bridge so ports/sockets do not linger.
            self.stop_all();
            return ProxyResolution::Passthrough(raw_url.trim().to_string());
        };

        let started = Instant::now();
        match self.start_bridge(target.clone(), started).await {
            Ok((local_url, remote_addr, handshake_ms)) => {
                tracing::info!(
                    transport = "quic-bbr",
                    kind = ?target.kind,
                    remote = %remote_addr,
                    handshake_ms,
                    "activated local HTTP-to-QUIC BBR media bridge"
                );
                ProxyResolution::ProxiedQuic {
                    local_url,
                    remote_addr,
                    handshake_ms,
                }
            }
            Err(err) => {
                let reason = err.to_string();
                tracing::warn!(
                    transport = "http-fallback",
                    host = %target.host,
                    quic_port = target.quic_port,
                    reason = %reason,
                    "QUIC BBR connect failed; falling back to HTTP/TCP"
                );
                self.stop_all();
                ProxyResolution::FallbackHttp {
                    original_url: target.raw_url,
                    reason,
                }
            }
        }
    }

    async fn start_bridge(
        &self,
        target: QuicMediaTarget,
        started: Instant,
    ) -> QuicMediaResult<(String, SocketAddr, u64)> {
        let remote_addr = resolve_remote_socket_addr(&target.host, target.quic_port).await?;
        let client_cfg = build_client_config(target.cert_sha256)?;

        let bind_addr = match remote_addr {
            SocketAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
            SocketAddr::V6(_) => SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
        };
        let mut endpoint = quinn::Endpoint::client(bind_addr).map_err(|e| {
            QuicMediaError::Transport(format!("failed to create QUIC client socket: {e}"))
        })?;
        endpoint.set_default_client_config(client_cfg);

        let conn = dial_quic(&endpoint, remote_addr).await?;
        let handshake_ms = started.elapsed().as_millis() as u64;

        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let local_port = listener.local_addr()?.port();

        let local_url = match target.kind {
            QuicMediaKind::Vod => format!(
                "http://127.0.0.1:{local_port}/stream/{}?token={}",
                target.share_id, target.token
            ),
            QuicMediaKind::Live => format!(
                "http://127.0.0.1:{local_port}/live/{}.mkv?token={}&live=1",
                target.share_id, target.token
            ),
        };

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let session = Arc::new(ProxySessionState {
            target: target.clone(),
            remote_addr,
            endpoint: endpoint.clone(),
            conn: AsyncMutex::new(conn),
            vod_meta: AsyncMutex::new(None),
        });

        // Swap out any previous bridge cleanly BEFORE accepting traffic on the new listener.
        let prev = self
            .active
            .lock()
            .ok()
            .and_then(|mut guard| {
                guard.replace(ActiveBridge {
                    kind: target.kind,
                    remote_addr,
                    local_port,
                    handshake_ms,
                    endpoint,
                    shutdown_tx,
                })
            });
        if let Some(old) = prev {
            old.stop();
        }

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let sess = Arc::clone(&session);
                                let conn_shutdown = shutdown_rx.clone();
                                tokio::spawn(async move {
                                    let _ = handle_local_http_client(stream, sess, conn_shutdown).await;
                                });
                            }
                            Err(err) => {
                                tracing::debug!("local QUIC bridge accept error: {err}");
                                break;
                            }
                        }
                    }
                }
            }
            session.endpoint.close(0u32.into(), b"bridge closed");
        });

        Ok((local_url, remote_addr, handshake_ms))
    }

    /// Return snapshot of active proxy state for diagnostics.
    pub fn stats(&self) -> QuicProxyStats {
        if let Ok(guard) = self.active.lock()
            && let Some(ref bridge) = *guard
        {
            return QuicProxyStats {
                active: true,
                kind: Some(bridge.kind),
                remote_addr: Some(bridge.remote_addr.to_string()),
                local_port: Some(bridge.local_port),
                handshake_ms: Some(bridge.handshake_ms),
            };
        }
        QuicProxyStats {
            active: false,
            kind: None,
            remote_addr: None,
            local_port: None,
            handshake_ms: None,
        }
    }

    /// Stop any active local bridge and close its QUIC connection.
    pub fn stop_all(&self) {
        let old = self.active.lock().ok().and_then(|mut g| g.take());
        if let Some(bridge) = old {
            bridge.stop();
        }
    }
}

impl Drop for QuicMediaProxyManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

async fn resolve_remote_socket_addr(host: &str, port: u16) -> QuicMediaResult<SocketAddr> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(SocketAddr::new(ip, port));
    }
    let mut addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| QuicMediaError::InvalidTarget(format!("DNS resolve failed for {host}: {e}")))?;
    addrs
        .next()
        .ok_or_else(|| QuicMediaError::InvalidTarget(format!("no addresses found for {host}")))
}

async fn dial_quic(
    endpoint: &quinn::Endpoint,
    remote_addr: SocketAddr,
) -> QuicMediaResult<quinn::Connection> {
    let connecting = endpoint
        .connect(remote_addr, "lunampv.local")
        .map_err(|e| QuicMediaError::Transport(format!("QUIC connect setup failed: {e}")))?;
    let conn = tokio::time::timeout(QUIC_CONNECT_TIMEOUT, connecting)
        .await
        .map_err(|_| QuicMediaError::Transport("QUIC handshake timed out".into()))?
        .map_err(|e| QuicMediaError::Transport(format!("QUIC handshake failed: {e}")))?;
    Ok(conn)
}

async fn handle_local_http_client(
    mut stream: TcpStream,
    session: Arc<ProxySessionState>,
    shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let _ = stream.set_nodelay(true);
    let Some(raw_head) = read_local_http_head(&mut stream).await? else {
        return Ok(());
    };
    let head_str = String::from_utf8_lossy(&raw_head);
    let mut lines = head_str.lines();
    let Some(req_line) = lines.next() else {
        write_http_error(&mut stream, 400, "Bad Request").await?;
        return Ok(());
    };
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    let is_head = match method {
        "GET" => false,
        "HEAD" => true,
        _ => {
            write_http_error(&mut stream, 405, "Method Not Allowed").await?;
            return Ok(());
        }
    };

    let path_part = target.split_once('?').map_or(target, |(p, _)| p);
    if path_part != session.target.path {
        write_http_error(&mut stream, 404, "Not Found").await?;
        return Ok(());
    }

    let mut range_header: Option<String> = None;
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':')
            && k.trim().eq_ignore_ascii_case("range")
        {
            range_header = Some(v.trim().to_string());
        }
    }

    match session.target.kind {
        QuicMediaKind::Vod => {
            serve_local_vod_http(&mut stream, &session, is_head, range_header.as_deref(), shutdown_rx)
                .await
        }
        QuicMediaKind::Live => {
            serve_local_live_http(&mut stream, &session, is_head, shutdown_rx).await
        }
    }
}

async fn serve_local_vod_http(
    stream: &mut TcpStream,
    session: &Arc<ProxySessionState>,
    is_head: bool,
    range_header: Option<&str>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let (file_len, content_type) = match session.get_vod_meta().await {
        Ok(meta) => meta,
        Err(err) => {
            tracing::debug!("QUIC VOD meta error: {err}");
            write_http_error(stream, 502, "Bad Gateway").await?;
            return Ok(());
        }
    };

    let (status_line, start, end, is_partial) = if let Some(raw_range) = range_header {
        match parse_byte_range(raw_range, file_len) {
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
        "HTTP/1.1 {status_line}\r\nAccept-Ranges: bytes\r\nContent-Type: {content_type}\r\nContent-Length: {content_length}\r\nCache-Control: no-store\r\nConnection: close\r\n"
    );
    if is_partial {
        headers.push_str(&format!("Content-Range: bytes {start}-{end}/{file_len}\r\n"));
    }
    headers.push_str("\r\n");

    stream.write_all(headers.as_bytes()).await?;
    if is_head || content_length == 0 {
        stream.flush().await?;
        return Ok(());
    }

    if content_length <= VOD_STRIPED_THRESHOLD_BYTES {
        let _ = pump_single_vod_range(stream, session, start, end, &mut shutdown_rx).await;
    } else {
        let _ = pump_striped_vod_range(stream, session, start, end, &mut shutdown_rx).await;
    }

    let _ = stream.flush().await;
    Ok(())
}

async fn pump_single_vod_range(
    tcp: &mut TcpStream,
    session: &Arc<ProxySessionState>,
    start: u64,
    end: u64,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> QuicMediaResult<()> {
    let conn = session.get_connection().await?;
    let (mut send, mut recv) = conn
        .open_bi()
        .await
        .map_err(|e| QuicMediaError::Transport(format!("open VOD stream failed: {e}")))?;
    let req = QuicMediaRequest {
        kind: QuicMediaKind::Vod,
        share_id: session.target.share_id.clone(),
        token: session.target.token.clone(),
        head_only: false,
        start: Some(start),
        end: Some(end),
    };
    write_control_frame(&mut send, &req).await?;
    let _ = send.finish();

    let resp: QuicMediaResponse = read_control_frame(&mut recv).await?;
    if resp.status != 200 && resp.status != 206 {
        return Err(QuicMediaError::Protocol(format!(
            "VOD slice returned status {}",
            resp.status
        )));
    }

    let mut buf = vec![0u8; SINGLE_STREAM_BUF_BYTES];
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            chunk_res = recv.read(&mut buf) => {
                let maybe_n = chunk_res.map_err(|e| QuicMediaError::Transport(e.to_string()))?;
                let Some(n) = maybe_n else { break };
                if tcp.write_all(&buf[..n]).await.is_err() {
                    let _ = recv.stop(0u32.into());
                    break;
                }
            }
        }
    }
    Ok(())
}

struct PrefetchGuard(VecDeque<JoinHandle<QuicMediaResult<Vec<u8>>>>);

impl Drop for PrefetchGuard {
    fn drop(&mut self) {
        for handle in self.0.drain(..) {
            handle.abort();
        }
    }
}

/// Striped 4-way concurrent QUIC BBR prefetch pump for large sequential/post-seek VOD reads.
/// Keeps at most `VOD_STRIPE_CONCURRENCY` 1 MiB slices in flight and immediately aborts
/// remaining slices if `mpv` disconnects (e.g. on seek).
async fn pump_striped_vod_range(
    tcp: &mut TcpStream,
    session: &Arc<ProxySessionState>,
    start: u64,
    end: u64,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> QuicMediaResult<()> {
    let mut next_offset = start;
    let mut in_flight = PrefetchGuard(VecDeque::with_capacity(VOD_STRIPE_CONCURRENCY));

    let spawn_next = |offset: &mut u64, queue: &mut VecDeque<JoinHandle<QuicMediaResult<Vec<u8>>>>| {
        if *offset > end {
            return;
        }
        let s = *offset;
        let e = s
            .saturating_add(VOD_STRIPE_CHUNK_BYTES - 1)
            .min(end);
        *offset = e.saturating_add(1);
        let sess = Arc::clone(session);
        queue.push_back(tokio::spawn(async move {
            fetch_vod_chunk_with_retry(&sess, s, e).await
        }));
    };

    while in_flight.0.len() < VOD_STRIPE_CONCURRENCY && next_offset <= end {
        spawn_next(&mut next_offset, &mut in_flight.0);
    }

    while let Some(mut task) = in_flight.0.pop_front() {
        // Refill prefetch pipeline before awaiting the head chunk so 4 streams stay active.
        while in_flight.0.len() < VOD_STRIPE_CONCURRENCY && next_offset <= end {
            spawn_next(&mut next_offset, &mut in_flight.0);
        }

        let chunk_data = loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        task.abort();
                        return Ok(());
                    }
                }
                joined = &mut task => {
                    match joined {
                        Ok(Ok(bytes)) => break bytes,
                        Ok(Err(err)) => return Err(err),
                        Err(err) => return Err(QuicMediaError::Transport(format!("prefetch join error: {err}"))),
                    }
                }
            }
        };

        if tcp.write_all(&chunk_data).await.is_err() {
            // Client disconnected (seek or close) -> PrefetchGuard drops & aborts all in-flight streams.
            return Ok(());
        }
    }

    Ok(())
}

async fn fetch_vod_chunk_with_retry(
    session: &Arc<ProxySessionState>,
    start: u64,
    end: u64,
) -> QuicMediaResult<Vec<u8>> {
    match fetch_vod_chunk_once(session, start, end).await {
        Ok(data) => Ok(data),
        Err(first_err) => {
            tracing::debug!("QUIC VOD chunk {start}-{end} retrying once after: {first_err}");
            fetch_vod_chunk_once(session, start, end).await
        }
    }
}

async fn fetch_vod_chunk_once(
    session: &Arc<ProxySessionState>,
    start: u64,
    end: u64,
) -> QuicMediaResult<Vec<u8>> {
    let expected_len = (end - start + 1) as usize;
    let conn = session.get_connection().await?;
    let (mut send, mut recv) = conn
        .open_bi()
        .await
        .map_err(|e| QuicMediaError::Transport(format!("open VOD stripe failed: {e}")))?;

    let req = QuicMediaRequest {
        kind: QuicMediaKind::Vod,
        share_id: session.target.share_id.clone(),
        token: session.target.token.clone(),
        head_only: false,
        start: Some(start),
        end: Some(end),
    };
    write_control_frame(&mut send, &req).await?;
    let _ = send.finish();

    let resp: QuicMediaResponse = read_control_frame(&mut recv).await?;
    if resp.status != 200 && resp.status != 206 {
        return Err(QuicMediaError::Protocol(format!(
            "VOD stripe returned HTTP {}",
            resp.status
        )));
    }

    let data = recv
        .read_to_end(expected_len + 1024)
        .await
        .map_err(|e| QuicMediaError::Transport(format!("read VOD stripe failed: {e}")))?;
    Ok(data)
}

async fn serve_local_live_http(
    stream: &mut TcpStream,
    session: &Arc<ProxySessionState>,
    is_head: bool,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    if is_head {
        let resp = "HTTP/1.1 200 OK\r\n\
            Content-Type: video/x-matroska\r\n\
            Cache-Control: no-store\r\n\
            Connection: close\r\n\r\n";
        stream.write_all(resp.as_bytes()).await?;
        stream.flush().await?;
        return Ok(());
    }

    let conn = match session.get_connection().await {
        Ok(c) => c,
        Err(_) => {
            write_http_error(stream, 502, "Bad Gateway").await?;
            return Ok(());
        }
    };
    let Ok((mut send, mut recv)) = conn.open_bi().await else {
        write_http_error(stream, 502, "Bad Gateway").await?;
        return Ok(());
    };
    let req = QuicMediaRequest {
        kind: QuicMediaKind::Live,
        share_id: session.target.share_id.clone(),
        token: session.target.token.clone(),
        head_only: false,
        start: None,
        end: None,
    };
    if write_control_frame(&mut send, &req).await.is_err() {
        write_http_error(stream, 502, "Bad Gateway").await?;
        return Ok(());
    }
    let _ = send.finish();

    let resp: QuicMediaResponse = match read_control_frame(&mut recv).await {
        Ok(r) => r,
        Err(_) => {
            write_http_error(stream, 502, "Bad Gateway").await?;
            return Ok(());
        }
    };
    if resp.status != 200 {
        write_http_error(stream, resp.status, "Upstream Error").await?;
        return Ok(());
    }

    let head = "HTTP/1.1 200 OK\r\n\
        Content-Type: video/x-matroska\r\n\
        Transfer-Encoding: chunked\r\n\
        Cache-Control: no-store, no-cache\r\n\
        Connection: close\r\n\r\n";
    stream.write_all(head.as_bytes()).await?;
    stream.flush().await?;

    let mut buf = vec![0u8; LIVE_PUMP_BUF_BYTES];
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    let _ = recv.stop(0u32.into());
                    break;
                }
            }
            read_res = recv.read(&mut buf) => {
                match read_res {
                    Ok(Some(n)) if n > 0 => {
                        let prefix = format!("{n:x}\r\n");
                        if stream.write_all(prefix.as_bytes()).await.is_err()
                            || stream.write_all(&buf[..n]).await.is_err()
                            || stream.write_all(b"\r\n").await.is_err()
                        {
                            let _ = recv.stop(0u32.into());
                            break;
                        }
                    }
                    Ok(Some(_)) => continue,
                    Ok(None) | Err(_) => break,
                }
            }
        }
    }

    let _ = stream.write_all(b"0\r\n\r\n").await;
    let _ = stream.flush().await;
    Ok(())
}

async fn read_local_http_head(stream: &mut TcpStream) -> std::io::Result<Option<Vec<u8>>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let res = tokio::time::timeout(LOCAL_HEADER_TIMEOUT, async {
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
            if buf.len() > MAX_LOCAL_HEADER_BYTES {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "local HTTP request header too large",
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

async fn write_http_error(stream: &mut TcpStream, code: u16, reason: &str) -> std::io::Result<()> {
    let body = format!("{code} {reason}\n");
    let resp = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

fn parse_byte_range(header: &str, file_len: u64) -> Option<(u64, u64)> {
    if file_len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        return Some((file_len.saturating_sub(suffix), file_len - 1));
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::{LiveFrame, LiveSubscription, QuicLiveServer, QuicVodServer};
    use crate::append_quic_params;
    use tempfile::TempDir;

    #[tokio::test]
    async fn vod_quic_bbr_striped_proxy_roundtrip_range_and_fallback() {
        let tmp = TempDir::new().expect("tempdir");
        let media = tmp.path().join("movie.mp4");
        // 3.5 MiB deterministic fixture exercises 4-way striped 1 MiB QUIC BBR prefetch.
        let payload: Vec<u8> = (0usize..3_670_016)
            .map(|i| ((i * 31 + (i >> 8)) & 0xff) as u8)
            .collect();
        std::fs::write(&media, &payload).expect("write fixture");

        let server = QuicVodServer::start(
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            media,
            "share01".into(),
            "0123456789abcdef0123456789abcdef".into(),
            "video/mp4".into(),
        )
        .await
        .expect("start quic vod server");

        let share_url = append_quic_params(
            "http://127.0.0.1:65500/stream/share01?token=0123456789abcdef0123456789abcdef",
            server.port(),
            server.cert_sha256_hex(),
        );

        let proxy = QuicMediaProxyManager::new();
        let res = proxy.prepare_for_url(&share_url).await;
        let local_url = match res {
            ProxyResolution::ProxiedQuic { local_url, .. } => local_url,
            other => panic!("expected ProxiedQuic, got {other:?}"),
        };
        assert!(proxy.stats().active);

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("client");

        // 1. HEAD returns full Content-Length and Accept-Ranges.
        let head = client.head(&local_url).send().await.expect("head");
        assert_eq!(head.status(), reqwest::StatusCode::OK);
        assert_eq!(
            head.headers().get("content-length").and_then(|v| v.to_str().ok()),
            Some(payload.len().to_string().as_str())
        );

        // 2. Small range (< 512 KiB) -> single QUIC stream exact slice.
        let small = client
            .get(&local_url)
            .header("Range", "bytes=4096-16383")
            .send()
            .await
            .expect("small range");
        assert_eq!(small.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(small.bytes().await.expect("bytes").as_ref(), &payload[4096..=16383]);

        // 3. Full 3.5 MiB body -> striped 4-way concurrent 1 MiB QUIC BBR prefetch exact match!
        let full = client.get(&local_url).send().await.expect("full get");
        assert_eq!(full.status(), reqwest::StatusCode::OK);
        let full_bytes = full.bytes().await.expect("full bytes");
        assert_eq!(full_bytes.len(), payload.len());
        assert_eq!(full_bytes.as_ref(), payload.as_slice());

        // 4. Wrong certificate fingerprint -> automatic fallback to original HTTP URL!
        let wrong_fp = "f".repeat(64);
        let bad_fp_url = append_quic_params(
            "http://127.0.0.1:65500/stream/share01?token=0123456789abcdef0123456789abcdef",
            server.port(),
            &wrong_fp,
        );
        let fb = proxy.prepare_for_url(&bad_fp_url).await;
        assert!(matches!(fb, ProxyResolution::FallbackHttp { .. }));
        assert!(!proxy.stats().active);

        server.stop();
    }

    #[tokio::test]
    async fn live_quic_bbr_proxy_streams_header_and_skips_pre_idr_frames() {
        let (frame_tx, frame_rx) = tokio::sync::mpsc::channel::<Arc<LiveFrame>>(16);
        let rx_slot = Arc::new(Mutex::new(Some(frame_rx)));

        let factory: crate::LiveSubscriberFactory = Arc::new(move |_shutdown| {
            let rx = rx_slot
                .lock()
                .expect("lock")
                .take()
                .expect("single test subscriber");
            LiveSubscription {
                header_future: Box::pin(async { Some(Arc::new(b"MKV_HDR".to_vec())) }),
                rx,
                guard: Box::new(()),
            }
        });

        let server = QuicLiveServer::start(
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            "live01".into(),
            "abcdef0123456789abcdef0123456789".into(),
            factory,
        )
        .await
        .expect("start quic live server");

        let live_url = append_quic_params(
            "http://127.0.0.1:65501/live/live01.mkv?token=abcdef0123456789abcdef0123456789&live=1",
            server.port(),
            server.cert_sha256_hex(),
        );

        let proxy = QuicMediaProxyManager::new();
        let local_url = match proxy.prepare_for_url(&live_url).await {
            ProxyResolution::ProxiedQuic { local_url, .. } => local_url,
            other => panic!("expected ProxiedQuic, got {other:?}"),
        };
        assert!(local_url.contains("/live/live01.mkv"));
        assert!(local_url.contains("live=1"));

        // Feed frames before closing channel so the stream terminates cleanly.
        frame_tx
            .send(Arc::new(LiveFrame {
                starts_keyframe_cluster: false,
                bytes: b"SKIP_PRE_IDR".to_vec(),
            }))
            .await
            .expect("send pre-idr");
        frame_tx
            .send(Arc::new(LiveFrame {
                starts_keyframe_cluster: true,
                bytes: b"IDR_FRAME_1".to_vec(),
            }))
            .await
            .expect("send idr");
        frame_tx
            .send(Arc::new(LiveFrame {
                starts_keyframe_cluster: false,
                bytes: b"P_FRAME_2".to_vec(),
            }))
            .await
            .expect("send p");
        drop(frame_tx);

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("client");
        let resp = client.get(&local_url).send().await.expect("live get");
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let body = resp.bytes().await.expect("live bytes");
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("MKV_HDR"));
        assert!(!text.contains("SKIP_PRE_IDR"));
        assert!(text.contains("IDR_FRAME_1"));
        assert!(text.contains("P_FRAME_2"));

        proxy.stop_all();
        server.stop();
    }
}
