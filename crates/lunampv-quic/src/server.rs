//! QUIC BBR media servers for VOD file shares and live Matroska broadcasts.

use std::io::SeekFrom;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::{mpsc, watch};

use crate::tls::{build_server_config, generate_ephemeral_identity};
use crate::{
    QuicMediaError, QuicMediaKind, QuicMediaRequest, QuicMediaResponse, QuicMediaResult,
    constant_time_eq, read_control_frame, write_control_frame,
};

const VOD_READ_CHUNK_BYTES: usize = 64 * 1024;
const STREAM_REQ_TIMEOUT: Duration = Duration::from_secs(10);

/// Single muxed Matroska frame chunk forwarded over a live QUIC stream.
#[derive(Debug, Clone)]
pub struct LiveFrame {
    pub starts_keyframe_cluster: bool,
    pub bytes: Vec<u8>,
}

/// Boxed future resolving to the Matroska stream header bytes once ready.
pub type HeaderFuture = Pin<Box<dyn std::future::Future<Output = Option<Arc<Vec<u8>>>> + Send>>;

/// Active live viewer subscription returned by a `LiveSubscriberFactory`.
/// Dropping `guard` decrements active viewer count and unsubscribes the viewer.
pub struct LiveSubscription {
    pub header_future: HeaderFuture,
    pub rx: mpsc::Receiver<Arc<LiveFrame>>,
    pub guard: Box<dyn Send + Sync>,
}

/// Factory invoked by `QuicLiveServer` whenever an authenticated viewer opens a live QUIC stream.
pub type LiveSubscriberFactory =
    Arc<dyn Fn(watch::Receiver<bool>) -> LiveSubscription + Send + Sync>;

/// QUIC BBR server pinned to a single local media file for Watch Together VOD sharing.
pub struct QuicVodServer {
    port: u16,
    cert_sha256_hex: String,
    endpoint: quinn::Endpoint,
    shutdown_tx: watch::Sender<bool>,
}

impl QuicVodServer {
    /// Bind a QUIC BBR UDP endpoint on `bind_ip:0` serving `pinned_path` under `share_id` + `token`.
    pub async fn start(
        bind_ip: IpAddr,
        pinned_path: PathBuf,
        share_id: String,
        token: String,
        mime_type: String,
    ) -> QuicMediaResult<Self> {
        let identity = generate_ephemeral_identity()?;
        let (server_cfg, cert_sha256_hex) = build_server_config(identity)?;
        let bind_addr = SocketAddr::new(bind_ip, 0);
        let endpoint = quinn::Endpoint::server(server_cfg, bind_addr).map_err(|e| {
            QuicMediaError::Transport(format!("failed to bind QUIC VOD endpoint {bind_addr}: {e}"))
        })?;
        let port = endpoint.local_addr()?.port();

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let endpoint_task = endpoint.clone();
        let path_arc = Arc::new(pinned_path);
        let share_id_arc = Arc::new(share_id);
        let token_arc = Arc::new(token);
        let mime_arc = Arc::new(mime_type);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    incoming = endpoint_task.accept() => {
                        let Some(inc) = incoming else { break };
                        let p = Arc::clone(&path_arc);
                        let sid = Arc::clone(&share_id_arc);
                        let tok = Arc::clone(&token_arc);
                        let mime = Arc::clone(&mime_arc);
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            let Ok(conn) = inc.await else { return };
                            serve_vod_connection(conn, p, sid, tok, mime, conn_shutdown).await;
                        });
                    }
                }
            }
            endpoint_task.close(0u32.into(), b"vod share stopped");
        });

        tracing::info!(port, "started QUIC BBR VOD media server");

        Ok(Self {
            port,
            cert_sha256_hex,
            endpoint,
            shutdown_tx,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn cert_sha256_hex(&self) -> &str {
        &self.cert_sha256_hex
    }

    pub fn stop(&self) {
        let _ = self.shutdown_tx.send(true);
        self.endpoint.close(0u32.into(), b"vod share stopped");
    }
}

impl Drop for QuicVodServer {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn serve_vod_connection(
    conn: quinn::Connection,
    pinned_path: Arc<PathBuf>,
    expected_share_id: Arc<String>,
    expected_token: Arc<String>,
    mime_type: Arc<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    conn.close(0u32.into(), b"shutdown");
                    break;
                }
            }
            bi = conn.accept_bi() => {
                let Ok((send, recv)) = bi else { break };
                let p = Arc::clone(&pinned_path);
                let sid = Arc::clone(&expected_share_id);
                let tok = Arc::clone(&expected_token);
                let mime = Arc::clone(&mime_type);
                let stream_shutdown = shutdown_rx.clone();
                tokio::spawn(async move {
                    let _ = handle_vod_stream(send, recv, p, sid, tok, mime, stream_shutdown).await;
                });
            }
        }
    }
}

async fn handle_vod_stream(
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    pinned_path: Arc<PathBuf>,
    expected_share_id: Arc<String>,
    expected_token: Arc<String>,
    mime_type: Arc<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> QuicMediaResult<()> {
    let req: QuicMediaRequest =
        tokio::time::timeout(STREAM_REQ_TIMEOUT, read_control_frame(&mut recv))
            .await
            .map_err(|_| QuicMediaError::Transport("VOD request header timeout".into()))??;

    if req.kind != QuicMediaKind::Vod || req.share_id != expected_share_id.as_str() {
        let resp = QuicMediaResponse {
            status: 404,
            content_type: "text/plain; charset=utf-8".into(),
            total_size: None,
            range_start: None,
            range_end: None,
            content_length: Some(0),
        };
        let _ = write_control_frame(&mut send, &resp).await;
        let _ = send.finish();
        return Ok(());
    }

    if !constant_time_eq(req.token.as_bytes(), expected_token.as_bytes()) {
        let resp = QuicMediaResponse {
            status: 403,
            content_type: "text/plain; charset=utf-8".into(),
            total_size: None,
            range_start: None,
            range_end: None,
            content_length: Some(0),
        };
        let _ = write_control_frame(&mut send, &resp).await;
        let _ = send.finish();
        return Ok(());
    }

    let mut file = match File::open(pinned_path.as_ref()).await {
        Ok(f) => f,
        Err(_) => {
            let resp = QuicMediaResponse {
                status: 404,
                content_type: "text/plain; charset=utf-8".into(),
                total_size: None,
                range_start: None,
                range_end: None,
                content_length: Some(0),
            };
            let _ = write_control_frame(&mut send, &resp).await;
            let _ = send.finish();
            return Ok(());
        }
    };
    let file_len = file.metadata().await?.len();

    let is_partial = req.start.is_some() || req.end.is_some();
    let (status, start, end, content_length) = if file_len == 0 {
        if is_partial {
            (416u16, 0u64, 0u64, 0u64)
        } else {
            (200u16, 0u64, 0u64, 0u64)
        }
    } else if is_partial {
        let s = req.start.unwrap_or(0);
        let e = req.end.unwrap_or(file_len - 1).min(file_len - 1);
        if s >= file_len || e < s {
            (416u16, 0u64, 0u64, 0u64)
        } else {
            (206u16, s, e, e - s + 1)
        }
    } else {
        (200u16, 0u64, file_len - 1, file_len)
    };

    let resp = QuicMediaResponse {
        status,
        content_type: mime_type.as_ref().clone(),
        total_size: Some(file_len),
        range_start: if status == 206 || status == 200 { Some(start) } else { None },
        range_end: if status == 206 || status == 200 { Some(end) } else { None },
        content_length: Some(content_length),
    };
    write_control_frame(&mut send, &resp).await?;

    if status == 416 || req.head_only || content_length == 0 {
        let _ = send.finish();
        return Ok(());
    }

    file.seek(SeekFrom::Start(start)).await?;
    let mut remaining = content_length;
    let mut buf = vec![0u8; VOD_READ_CHUNK_BYTES];

    while remaining > 0 {
        if *shutdown_rx.borrow() {
            break;
        }
        let to_read = (remaining as usize).min(buf.len());
        let n = file.read(&mut buf[..to_read]).await?;
        if n == 0 {
            break;
        }
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            write_res = send.write_all(&buf[..n]) => {
                if write_res.is_err() {
                    return Ok(());
                }
            }
        }
        remaining -= n as u64;
    }

    let _ = send.finish();
    Ok(())
}

/// QUIC BBR server for multi-viewer live Matroska (`.mkv`) broadcasts.
pub struct QuicLiveServer {
    port: u16,
    cert_sha256_hex: String,
    endpoint: quinn::Endpoint,
    shutdown_tx: watch::Sender<bool>,
}

impl QuicLiveServer {
    /// Bind a QUIC BBR UDP endpoint on `bind_ip:0` serving live MKV chunks via `subscribe`.
    pub async fn start(
        bind_ip: IpAddr,
        share_id: String,
        token: String,
        subscribe: LiveSubscriberFactory,
    ) -> QuicMediaResult<Self> {
        let identity = generate_ephemeral_identity()?;
        let (server_cfg, cert_sha256_hex) = build_server_config(identity)?;
        let bind_addr = SocketAddr::new(bind_ip, 0);
        let endpoint = quinn::Endpoint::server(server_cfg, bind_addr).map_err(|e| {
            QuicMediaError::Transport(format!("failed to bind QUIC live endpoint {bind_addr}: {e}"))
        })?;
        let port = endpoint.local_addr()?.port();

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let endpoint_task = endpoint.clone();
        let share_id_arc = Arc::new(share_id);
        let token_arc = Arc::new(token);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    incoming = endpoint_task.accept() => {
                        let Some(inc) = incoming else { break };
                        let sid = Arc::clone(&share_id_arc);
                        let tok = Arc::clone(&token_arc);
                        let sub = Arc::clone(&subscribe);
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            let Ok(conn) = inc.await else { return };
                            serve_live_connection(conn, sid, tok, sub, conn_shutdown).await;
                        });
                    }
                }
            }
            endpoint_task.close(0u32.into(), b"live broadcast stopped");
        });

        tracing::info!(port, "started QUIC BBR live MKV broadcast server");

        Ok(Self {
            port,
            cert_sha256_hex,
            endpoint,
            shutdown_tx,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn cert_sha256_hex(&self) -> &str {
        &self.cert_sha256_hex
    }

    pub fn stop(&self) {
        let _ = self.shutdown_tx.send(true);
        self.endpoint.close(0u32.into(), b"live broadcast stopped");
    }
}

impl Drop for QuicLiveServer {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn serve_live_connection(
    conn: quinn::Connection,
    expected_share_id: Arc<String>,
    expected_token: Arc<String>,
    subscribe: LiveSubscriberFactory,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    conn.close(0u32.into(), b"shutdown");
                    break;
                }
            }
            bi = conn.accept_bi() => {
                let Ok((send, recv)) = bi else { break };
                let sid = Arc::clone(&expected_share_id);
                let tok = Arc::clone(&expected_token);
                let sub = Arc::clone(&subscribe);
                let stream_shutdown = shutdown_rx.clone();
                tokio::spawn(async move {
                    let _ = handle_live_stream(send, recv, sid, tok, sub, stream_shutdown).await;
                });
            }
        }
    }
}

async fn handle_live_stream(
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    expected_share_id: Arc<String>,
    expected_token: Arc<String>,
    subscribe: LiveSubscriberFactory,
    mut shutdown_rx: watch::Receiver<bool>,
) -> QuicMediaResult<()> {
    let req: QuicMediaRequest =
        tokio::time::timeout(STREAM_REQ_TIMEOUT, read_control_frame(&mut recv))
            .await
            .map_err(|_| QuicMediaError::Transport("live request header timeout".into()))??;

    if req.kind != QuicMediaKind::Live || req.share_id != expected_share_id.as_str() {
        let resp = QuicMediaResponse {
            status: 404,
            content_type: "text/plain; charset=utf-8".into(),
            total_size: None,
            range_start: None,
            range_end: None,
            content_length: Some(0),
        };
        let _ = write_control_frame(&mut send, &resp).await;
        let _ = send.finish();
        return Ok(());
    }

    if !constant_time_eq(req.token.as_bytes(), expected_token.as_bytes()) {
        let resp = QuicMediaResponse {
            status: 403,
            content_type: "text/plain; charset=utf-8".into(),
            total_size: None,
            range_start: None,
            range_end: None,
            content_length: Some(0),
        };
        let _ = write_control_frame(&mut send, &resp).await;
        let _ = send.finish();
        return Ok(());
    }

    if req.head_only {
        let resp = QuicMediaResponse {
            status: 200,
            content_type: "video/x-matroska".into(),
            total_size: None,
            range_start: None,
            range_end: None,
            content_length: Some(0),
        };
        let _ = write_control_frame(&mut send, &resp).await;
        let _ = send.finish();
        return Ok(());
    }

    let mut sub = subscribe(shutdown_rx.clone());
    let Some(header) = sub.header_future.await else {
        let resp = QuicMediaResponse {
            status: 503,
            content_type: "text/plain; charset=utf-8".into(),
            total_size: None,
            range_start: None,
            range_end: None,
            content_length: Some(0),
        };
        let _ = write_control_frame(&mut send, &resp).await;
        let _ = send.finish();
        return Ok(());
    };

    let resp = QuicMediaResponse {
        status: 200,
        content_type: "video/x-matroska".into(),
        total_size: None,
        range_start: None,
        range_end: None,
        content_length: None,
    };
    write_control_frame(&mut send, &resp).await?;

    if send.write_all(&header).await.is_err() {
        return Ok(());
    }

    let mut synced_to_keyframe = false;
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            maybe_chunk = sub.rx.recv() => {
                let Some(chunk) = maybe_chunk else { break };
                if !synced_to_keyframe {
                    if !chunk.starts_keyframe_cluster {
                        continue;
                    }
                    synced_to_keyframe = true;
                }
                if send.write_all(&chunk.bytes).await.is_err() {
                    break;
                }
            }
        }
    }

    drop(sub.guard);
    let _ = send.finish();
    Ok(())
}
