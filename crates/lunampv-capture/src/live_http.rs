//! Multi-client HTTP/1.1 chunked Live Matroska broadcaster.
//!
//! Serves `/live/<share_id>.mkv?token=<32hex>&live=1` with:
//! - Constant-time query token validation
//! - Immediate EBML/Tracks header delivery once ready
//! - Automatic keyframe trigger on every new viewer connect so viewers start on a fresh IDR
//! - Bounded per-client channels so a stalled viewer never blocks capture or other viewers

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use lunampv_quic::{
    LiveFrame, LiveSubscriberFactory, LiveSubscription, QuicLiveServer, append_quic_params,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, mpsc, watch};
use uuid::Uuid;

use crate::mkv_muxer::MkvChunk;
use crate::types::{CaptureError, CaptureResult};

const MAX_REQUEST_BYTES: usize = 16 * 1024;
const CLIENT_QUEUE_CAPACITY: usize = 240;
const HEADER_WAIT_TIMEOUT: Duration = Duration::from_secs(6);

struct Subscriber {
    id: u64,
    tx: mpsc::Sender<Arc<LiveFrame>>,
}

struct BroadcasterInner {
    share_id: String,
    token: String,
    header: Mutex<Option<Arc<Vec<u8>>>>,
    header_ready: Notify,
    subscribers: Mutex<Vec<Subscriber>>,
    next_sub_id: AtomicUsize,
    client_count: AtomicUsize,
    keyframe_requested: Arc<AtomicBool>,
}

/// Active multi-viewer HTTP/1.1 chunked + QUIC BBR `.mkv` broadcast server.
pub struct LiveHttpBroadcaster {
    share_id: String,
    port: u16,
    urls: Vec<String>,
    local_url: String,
    inner: Arc<BroadcasterInner>,
    quic_server: Option<QuicLiveServer>,
    shutdown_tx: watch::Sender<bool>,
}

impl LiveHttpBroadcaster {
    /// Bind and start a live HTTP-MKV broadcast server using the caller-provided host IPv4 list.
    pub async fn start(
        bind_addr: Option<&str>,
        ipv4s: &[String],
        keyframe_requested: Arc<AtomicBool>,
    ) -> CaptureResult<Self> {
        let share_id = Uuid::new_v4().simple().to_string();
        let token = Uuid::new_v4().simple().to_string();

        let bind_target = bind_addr
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("0.0.0.0:0");

        let listener = TcpListener::bind(bind_target).await.map_err(|e| {
            CaptureError::Server(format!("failed to bind live broadcast socket '{bind_target}': {e}"))
        })?;
        let local_addr = listener.local_addr()?;
        let port = local_addr.port();

        let inner = Arc::new(BroadcasterInner {
            share_id: share_id.clone(),
            token: token.clone(),
            header: Mutex::new(None),
            header_ready: Notify::new(),
            subscribers: Mutex::new(Vec::new()),
            next_sub_id: AtomicUsize::new(1),
            client_count: AtomicUsize::new(0),
            keyframe_requested,
        });

        let inner_for_quic = Arc::clone(&inner);
        let subscriber_factory: LiveSubscriberFactory = Arc::new(move |mut shutdown_rx| {
            let (tx, rx) = mpsc::channel::<Arc<LiveFrame>>(CLIENT_QUEUE_CAPACITY);
            let sub_id = inner_for_quic.next_sub_id.fetch_add(1, Ordering::Relaxed) as u64;
            inner_for_quic.client_count.fetch_add(1, Ordering::Relaxed);
            if let Ok(mut subs) = inner_for_quic.subscribers.lock() {
                subs.push(Subscriber { id: sub_id, tx });
            }
            inner_for_quic
                .keyframe_requested
                .store(true, Ordering::Release);
            let guard = ClientGuard {
                sub_id,
                inner: Arc::clone(&inner_for_quic),
            };
            let inner_hdr = Arc::clone(&inner_for_quic);
            LiveSubscription {
                header_future: Box::pin(async move {
                    let hdr = wait_for_header(&inner_hdr, &mut shutdown_rx).await;
                    if hdr.is_some() {
                        inner_hdr.keyframe_requested.store(true, Ordering::Release);
                    }
                    hdr
                }),
                rx,
                guard: Box::new(guard),
            }
        });

        let quic_server = match QuicLiveServer::start(
            local_addr.ip(),
            share_id.clone(),
            token.clone(),
            subscriber_factory,
        )
        .await
        {
            Ok(server) => Some(server),
            Err(err) => {
                tracing::warn!("failed to start QUIC BBR sidecar for live broadcast (falling back to HTTP only): {err}");
                None
            }
        };

        let decorate = |base: String| -> String {
            if let Some(ref quic) = quic_server {
                append_quic_params(&base, quic.port(), quic.cert_sha256_hex())
            } else {
                base
            }
        };

        let query_path = format!("/live/{share_id}.mkv?token={token}&live=1");
        let local_url = decorate(format!("http://127.0.0.1:{port}{query_path}"));

        let mut urls = Vec::new();
        if local_addr.ip().is_unspecified() {
            for ip in ipv4s {
                let url = decorate(format!("http://{ip}:{port}{query_path}"));
                if !urls.contains(&url) {
                    urls.push(url);
                }
            }
            if !urls.contains(&local_url) {
                urls.push(local_url.clone());
            }
        } else {
            urls.push(decorate(format!("http://{}:{port}{query_path}", local_addr.ip())));
        }

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let inner_accept = Arc::clone(&inner);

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
                            Ok((stream, peer)) => {
                                let inner_conn = Arc::clone(&inner_accept);
                                let conn_shutdown = shutdown_rx.clone();
                                tokio::spawn(async move {
                                    handle_client(stream, peer, inner_conn, conn_shutdown).await;
                                });
                            }
                            Err(err) => {
                                tracing::warn!("live HTTP accept error: {err}");
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            share_id,
            port,
            urls,
            local_url,
            inner,
            quic_server,
            shutdown_tx,
        })
    }

    pub fn share_id(&self) -> &str {
        &self.share_id
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn urls(&self) -> &[String] {
        &self.urls
    }

    pub fn local_url(&self) -> &str {
        &self.local_url
    }

    pub fn client_count(&self) -> usize {
        self.inner.client_count.load(Ordering::Relaxed)
    }

    /// Create a cheap thread-safe handle for pushing muxed headers and chunks from the encoder thread.
    pub fn sender(&self) -> LiveBroadcastSender {
        LiveBroadcastSender {
            inner: Arc::clone(&self.inner),
        }
    }

    /// Shut down the HTTP and QUIC listeners and disconnect all active viewers.
    pub fn stop(&self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(ref quic) = self.quic_server {
            quic.stop();
        }
        if let Ok(mut subs) = self.inner.subscribers.lock() {
            subs.clear();
        }
        self.inner.header_ready.notify_waiters();
    }
}

impl Drop for LiveHttpBroadcaster {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Sync-friendly sender used by the capture/encoder thread to publish MKV headers and chunks.
#[derive(Clone)]
pub struct LiveBroadcastSender {
    inner: Arc<BroadcasterInner>,
}

impl LiveBroadcastSender {
    /// Store the Matroska stream header once SPS & PPS are known and wake any waiting viewers.
    pub fn set_header(&self, header_bytes: Vec<u8>) {
        if let Ok(mut guard) = self.inner.header.lock()
            && guard.is_none()
        {
            *guard = Some(Arc::new(header_bytes));
        }
        self.inner.header_ready.notify_waiters();
    }

    /// Broadcast a muxed Matroska chunk to all connected viewers without blocking the encoder.
    pub fn broadcast(&self, chunk: MkvChunk) {
        let shared = Arc::new(LiveFrame {
            starts_keyframe_cluster: chunk.starts_keyframe_cluster,
            bytes: chunk.bytes,
        });
        if let Ok(mut subs) = self.inner.subscribers.lock() {
            subs.retain(|sub| match sub.tx.try_send(Arc::clone(&shared)) {
                Ok(()) => true,
                Err(mpsc::error::TrySendError::Full(_)) => {
                    // Drop chunk for slow client rather than backpressuring the capture pipeline.
                    true
                }
                Err(mpsc::error::TrySendError::Closed(_)) => false,
            });
        }
    }

    pub fn client_count(&self) -> usize {
        self.inner.client_count.load(Ordering::Relaxed)
    }
}

struct ClientGuard {
    sub_id: u64,
    inner: Arc<BroadcasterInner>,
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        self.inner.client_count.fetch_sub(1, Ordering::Relaxed);
        if let Ok(mut subs) = self.inner.subscribers.lock() {
            subs.retain(|s| s.id != self.sub_id);
        }
    }
}

async fn handle_client(
    mut stream: TcpStream,
    peer: SocketAddr,
    inner: Arc<BroadcasterInner>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let _ = stream.set_nodelay(true);

    let req_bytes = match read_http_head(&mut stream).await {
        Ok(bytes) => bytes,
        Err(_) => return,
    };
    let req_text = String::from_utf8_lossy(&req_bytes);
    let mut lines = req_text.lines();
    let Some(request_line) = lines.next() else {
        return;
    };
    let mut parts = request_line.split_whitespace();
    let Some(method) = parts.next() else { return };
    let Some(target) = parts.next() else { return };

    if method != "GET" && method != "HEAD" {
        let _ = write_simple_error(&mut stream, 405, "Method Not Allowed").await;
        return;
    }

    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };
    let expected_path = format!("/live/{}.mkv", inner.share_id);
    if path != expected_path {
        let _ = write_simple_error(&mut stream, 404, "Not Found").await;
        return;
    }

    let token = query.and_then(|q| extract_query_param(q, "token"));
    if !token.is_some_and(|t| constant_time_eq(t.as_bytes(), inner.token.as_bytes())) {
        let _ = write_simple_error(&mut stream, 403, "Forbidden").await;
        return;
    }

    if method == "HEAD" {
        let resp = "HTTP/1.1 200 OK\r\n\
            Content-Type: video/x-matroska\r\n\
            Cache-Control: no-store\r\n\
            Connection: close\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        let _ = stream.flush().await;
        return;
    }

    // Subscribe BEFORE waiting for header/IDR so we never miss the triggered keyframe.
    let (tx, mut rx) = mpsc::channel::<Arc<LiveFrame>>(CLIENT_QUEUE_CAPACITY);
    let sub_id = inner.next_sub_id.fetch_add(1, Ordering::Relaxed) as u64;
    inner.client_count.fetch_add(1, Ordering::Relaxed);
    {
        if let Ok(mut subs) = inner.subscribers.lock() {
            subs.push(Subscriber { id: sub_id, tx });
        }
    }
    let _guard = ClientGuard {
        sub_id,
        inner: Arc::clone(&inner),
    };

    // Request an immediate IDR keyframe from the live encoder for fast viewer startup.
    inner.keyframe_requested.store(true, Ordering::Release);

    let header = match wait_for_header(&inner, &mut shutdown_rx).await {
        Some(h) => h,
        None => {
            let _ = write_simple_error(&mut stream, 503, "Service Unavailable").await;
            return;
        }
    };

    tracing::info!(
        share_id = %inner.share_id,
        peer = %peer,
        clients = inner.client_count.load(Ordering::Relaxed),
        "live MKV viewer connected"
    );

    let resp_head = "HTTP/1.1 200 OK\r\n\
        Content-Type: video/x-matroska\r\n\
        Transfer-Encoding: chunked\r\n\
        Cache-Control: no-store, no-cache\r\n\
        Connection: close\r\n\r\n";
    if stream.write_all(resp_head.as_bytes()).await.is_err() {
        return;
    }
    if write_http_chunk(&mut stream, &header).await.is_err() {
        return;
    }
    let _ = stream.flush().await;

    // Request one more IDR right after headers are sent if none arrived yet.
    inner.keyframe_requested.store(true, Ordering::Release);

    let mut synced_to_keyframe = false;
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            maybe_chunk = rx.recv() => {
                let Some(chunk) = maybe_chunk else { break };
                if !synced_to_keyframe {
                    if !chunk.starts_keyframe_cluster {
                        continue;
                    }
                    synced_to_keyframe = true;
                }
                if write_http_chunk(&mut stream, &chunk.bytes).await.is_err() {
                    break;
                }
            }
        }
    }

    let _ = stream.write_all(b"0\r\n\r\n").await;
    let _ = stream.shutdown().await;
    tracing::info!(
        share_id = %inner.share_id,
        peer = %peer,
        "live MKV viewer disconnected"
    );
}

async fn wait_for_header(
    inner: &BroadcasterInner,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Option<Arc<Vec<u8>>> {
    let deadline = tokio::time::Instant::now() + HEADER_WAIT_TIMEOUT;
    loop {
        if *shutdown_rx.borrow() {
            return None;
        }
        if let Ok(guard) = inner.header.lock()
            && let Some(ref h) = *guard
        {
            return Some(Arc::clone(h));
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        tokio::select! {
            _ = inner.header_ready.notified() => {}
            _ = tokio::time::sleep(remaining) => return None,
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    return None;
                }
            }
        }
    }
}

async fn write_http_chunk(stream: &mut TcpStream, data: &[u8]) -> std::io::Result<()> {
    if data.is_empty() {
        return Ok(());
    }
    let prefix = format!("{:x}\r\n", data.len());
    stream.write_all(prefix.as_bytes()).await?;
    stream.write_all(data).await?;
    stream.write_all(b"\r\n").await
}

async fn write_simple_error(stream: &mut TcpStream, code: u16, reason: &str) -> std::io::Result<()> {
    let body = format!("{code} {reason}\n");
    let resp = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

async fn read_http_head(stream: &mut TcpStream) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "HTTP header timeout"))??;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > MAX_REQUEST_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "HTTP request header too large",
            ));
        }
    }
    Ok(buf)
}

fn extract_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
        {
            return Some(v);
        }
    }
    None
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn enforces_token_and_streams_header_plus_keyframe_cluster() {
        let kf_flag = Arc::new(AtomicBool::new(false));
        let server = LiveHttpBroadcaster::start(
            Some("127.0.0.1:0"),
            &["127.0.0.1".to_string()],
            Arc::clone(&kf_flag),
        )
        .await
        .expect("start server");

        let sender = server.sender();
        sender.set_header(b"MKV_HEADER".to_vec());

        // 1. Wrong token returns 403.
        let mut bad = TcpStream::connect(("127.0.0.1", server.port()))
            .await
            .expect("connect bad");
        let bad_req = format!(
            "GET /live/{}.mkv?token=wrong&live=1 HTTP/1.1\r\nHost: localhost\r\n\r\n",
            server.share_id()
        );
        bad.write_all(bad_req.as_bytes()).await.expect("write bad");
        let mut bad_resp = String::new();
        bad.read_to_string(&mut bad_resp).await.expect("read bad");
        assert!(bad_resp.starts_with("HTTP/1.1 403"));

        // 2. Valid token receives header + skips pre-IDR chunk + receives IDR chunk.
        let mut good = TcpStream::connect(("127.0.0.1", server.port()))
            .await
            .expect("connect good");
        let path_q = server
            .local_url()
            .split_once(&format!(":{}", server.port()))
            .expect("split url")
            .1
            .to_string();
        let good_req = format!("GET {path_q} HTTP/1.1\r\nHost: localhost\r\n\r\n");
        good.write_all(good_req.as_bytes())
            .await
            .expect("write good");

        // Wait until viewer subscribes and requests keyframe.
        for _ in 0..40 {
            if server.client_count() == 1 && kf_flag.load(Ordering::Acquire) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert_eq!(server.client_count(), 1);
        assert!(kf_flag.load(Ordering::Acquire));

        sender.broadcast(MkvChunk {
            starts_keyframe_cluster: false,
            bytes: b"ORPHAN_P".to_vec(),
        });
        sender.broadcast(MkvChunk {
            starts_keyframe_cluster: true,
            bytes: b"IDR_CLUSTER".to_vec(),
        });
        sender.broadcast(MkvChunk {
            starts_keyframe_cluster: false,
            bytes: b"NEXT_P".to_vec(),
        });

        tokio::time::sleep(Duration::from_millis(50)).await;
        server.stop();

        let mut body = Vec::new();
        good.read_to_end(&mut body).await.expect("read stream");
        let text = String::from_utf8_lossy(&body);
        assert!(text.starts_with("HTTP/1.1 200 OK"));
        assert!(text.contains("MKV_HEADER"));
        assert!(!text.contains("ORPHAN_P"));
        assert!(text.contains("IDR_CLUSTER"));
        assert!(text.contains("NEXT_P"));
    }
}
