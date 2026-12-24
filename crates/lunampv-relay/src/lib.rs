//! LunaMPV Watch Together standalone WebSocket room relay library.
//!
//! Exposes a single-port HTTP/WebSocket server serving `GET /health` JSON
//! diagnostics and `GET /ws` WebSocket room connections with host authority,
//! automatic host handover, message size caps, and per-client rate limiting.

pub mod http;
pub mod protocol;
pub mod ratelimit;
pub mod state;

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use thiserror::Error;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::http::{
    IncomingRoute, PrefixedStream, inspect_connection, write_error_response, write_health_response,
};
use crate::protocol::{ClientMessage, HealthResponse, MAX_MESSAGE_BYTES, ServerMessage};
use crate::ratelimit::TokenBucket;
use crate::state::{DispatchOutcome, RelayState, send_single};

/// Default bind address (`0.0.0.0:8787`).
pub const DEFAULT_BIND_ADDR: &str = "0.0.0.0:8787";

/// Default maximum concurrent rooms.
pub const DEFAULT_MAX_ROOMS: usize = 64;

/// Default maximum members per room.
pub const DEFAULT_MAX_MEMBERS_PER_ROOM: usize = 16;

/// Default token-bucket burst size per client.
pub const DEFAULT_RATE_LIMIT_BURST: f64 = 40.0;

/// Default token-bucket sustained refill rate per client (messages/sec).
pub const DEFAULT_RATE_LIMIT_PER_SEC: f64 = 20.0;

/// Bounded per-client outbound channel capacity.
const OUTBOUND_QUEUE_CAPACITY: usize = 64;

/// Maximum time allowed for the WebSocket upgrade handshake after HTTP header inspection.
const WS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Errors returned while configuring or starting the relay server.
#[derive(Debug, Error)]
pub enum RelayError {
    #[error("failed to bind TCP listener on '{addr}': {source}")]
    Bind { addr: String, source: io::Error },
    #[error("failed to query bound local address: {0}")]
    LocalAddr(#[source] io::Error),
}

/// Runtime configuration for `lunampv-relay`.
#[derive(Debug, Clone, PartialEq)]
pub struct RelayConfig {
    pub bind: String,
    pub server_token: Option<String>,
    pub max_rooms: usize,
    pub max_members_per_room: usize,
    pub rate_limit_burst: f64,
    pub rate_limit_per_sec: f64,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            bind: DEFAULT_BIND_ADDR.to_string(),
            server_token: None,
            max_rooms: DEFAULT_MAX_ROOMS,
            max_members_per_room: DEFAULT_MAX_MEMBERS_PER_ROOM,
            rate_limit_burst: DEFAULT_RATE_LIMIT_BURST,
            rate_limit_per_sec: DEFAULT_RATE_LIMIT_PER_SEC,
        }
    }
}

/// Handle to a running relay server instance, used in tests and embedded runners.
pub struct RelayHandle {
    local_addr: SocketAddr,
    state: Arc<RelayState>,
    shutdown_tx: broadcast::Sender<()>,
    server_task: JoinHandle<()>,
}

impl RelayHandle {
    /// Returns the actual bound TCP socket address (useful when binding `:0`).
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Returns a lock-free `/health` snapshot.
    pub fn health(&self) -> HealthResponse {
        self.state.health_snapshot()
    }

    /// Gracefully stops the accept loop and signals connected clients to close.
    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(());
        let _ = self.server_task.await;
    }
}

/// Starts the relay server on `config.bind` in a background Tokio task.
pub async fn start_server(config: RelayConfig) -> Result<RelayHandle, RelayError> {
    let listener = TcpListener::bind(&config.bind)
        .await
        .map_err(|source| RelayError::Bind {
            addr: config.bind.clone(),
            source,
        })?;
    let local_addr = listener.local_addr().map_err(RelayError::LocalAddr)?;

    let state = Arc::new(RelayState::new(
        config.server_token.clone(),
        config.max_rooms,
        config.max_members_per_room,
    ));
    let (shutdown_tx, shutdown_rx) = broadcast::channel(16);

    let accept_state = Arc::clone(&state);
    let accept_shutdown_tx = shutdown_tx.clone();
    let burst = config.rate_limit_burst;
    let refill = config.rate_limit_per_sec;

    let server_task = tokio::spawn(async move {
        accept_loop(
            listener,
            accept_state,
            accept_shutdown_tx,
            shutdown_rx,
            burst,
            refill,
        )
        .await;
    });

    info!(
        addr = %local_addr,
        max_rooms = config.max_rooms,
        max_members_per_room = config.max_members_per_room,
        token_protected = config.server_token.as_deref().is_some_and(|t| !t.trim().is_empty()),
        "lunampv-relay listening"
    );

    Ok(RelayHandle {
        local_addr,
        state,
        shutdown_tx,
        server_task,
    })
}

/// Starts the relay server and blocks until `shutdown_signal` resolves, then stops cleanly.
pub async fn run_with_shutdown<F>(config: RelayConfig, shutdown_signal: F) -> Result<(), RelayError>
where
    F: Future<Output = ()>,
{
    let handle = start_server(config).await?;
    shutdown_signal.await;
    info!("shutdown signal received, stopping lunampv-relay");
    handle.shutdown().await;
    Ok(())
}

async fn accept_loop(
    listener: TcpListener,
    state: Arc<RelayState>,
    shutdown_tx: broadcast::Sender<()>,
    mut shutdown_rx: broadcast::Receiver<()>,
    rate_limit_burst: f64,
    rate_limit_per_sec: f64,
) {
    loop {
        tokio::select! {
            _ = shutdown_rx.recv() => {
                break;
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, peer_addr)) => {
                        let conn_state = Arc::clone(&state);
                        let conn_shutdown = shutdown_tx.subscribe();
                        tokio::spawn(async move {
                            handle_tcp_connection(
                                stream,
                                peer_addr,
                                conn_state,
                                conn_shutdown,
                                rate_limit_burst,
                                rate_limit_per_sec,
                            )
                            .await;
                        });
                    }
                    Err(err) => {
                        warn!(error = %err, "TCP accept error");
                    }
                }
            }
        }
    }
}

async fn handle_tcp_connection(
    stream: TcpStream,
    peer_addr: SocketAddr,
    state: Arc<RelayState>,
    shutdown_rx: broadcast::Receiver<()>,
    rate_limit_burst: f64,
    rate_limit_per_sec: f64,
) {
    let _ = stream.set_nodelay(true);
    let (route, remaining_stream) = match inspect_connection(stream).await {
        Ok(res) => res,
        Err(err) => {
            debug!(peer = %peer_addr, error = %err, "incoming connection closed during HTTP inspection");
            return;
        }
    };

    match route {
        IncomingRoute::Health { head_only } => {
            if let Some(stream) = remaining_stream {
                let snapshot = state.health_snapshot();
                if let Err(err) = write_health_response(stream, &snapshot, head_only).await {
                    debug!(peer = %peer_addr, error = %err, "failed writing /health response");
                }
            }
        }
        IncomingRoute::HttpError {
            status_line,
            error_code,
        } => {
            if let Some(stream) = remaining_stream {
                let _ = write_error_response(stream, status_line, error_code).await;
            }
        }
        IncomingRoute::WebSocket(prefixed) => {
            handle_ws_connection(
                prefixed,
                peer_addr,
                state,
                shutdown_rx,
                rate_limit_burst,
                rate_limit_per_sec,
            )
            .await;
        }
    }
}

struct ActiveClientGuard {
    state: Arc<RelayState>,
}

impl ActiveClientGuard {
    fn new(state: Arc<RelayState>) -> Self {
        state.register_connection();
        Self { state }
    }
}

impl Drop for ActiveClientGuard {
    fn drop(&mut self) {
        self.state.unregister_connection();
    }
}

async fn handle_ws_connection(
    stream: PrefixedStream,
    peer_addr: SocketAddr,
    state: Arc<RelayState>,
    mut shutdown_rx: broadcast::Receiver<()>,
    rate_limit_burst: f64,
    rate_limit_per_sec: f64,
) {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_MESSAGE_BYTES);
    ws_config.max_frame_size = Some(MAX_MESSAGE_BYTES);

    let ws_stream = match tokio::time::timeout(
        WS_HANDSHAKE_TIMEOUT,
        tokio_tungstenite::accept_async_with_config(stream, Some(ws_config)),
    )
    .await
    {
        Ok(Ok(ws)) => ws,
        Ok(Err(err)) => {
            debug!(peer = %peer_addr, error = %err, "WebSocket handshake failed");
            return;
        }
        Err(_) => {
            debug!(peer = %peer_addr, "WebSocket handshake timed out");
            return;
        }
    };

    let _active_guard = ActiveClientGuard::new(Arc::clone(&state));
    let client_id = format!("c_{}", Uuid::new_v4().simple());
    let (mut ws_tx, mut ws_rx) = ws_stream.split();
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<String>(OUTBOUND_QUEUE_CAPACITY);
    let mut rate_limiter = TokenBucket::new(rate_limit_burst, rate_limit_per_sec);

    debug!(client_id = %client_id, peer = %peer_addr, "WebSocket client connected");

    loop {
        tokio::select! {
            _ = shutdown_rx.recv() => {
                let _ = ws_tx.send(Message::Close(None)).await;
                break;
            }
            outbound = outbound_rx.recv() => {
                match outbound {
                    Some(payload) => {
                        if ws_tx.send(Message::Text(payload.into())).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            inbound = ws_rx.next() => {
                match inbound {
                    Some(Ok(Message::Text(text))) => {
                        if text.len() > MAX_MESSAGE_BYTES {
                            let err = ServerMessage::error("invalid_message", "Message exceeds 16 KiB limit");
                            if let Ok(raw) = serde_json::to_string(&err) {
                                let _ = ws_tx.send(Message::Text(raw.into())).await;
                            }
                            continue;
                        }
                        if !rate_limiter.allow() {
                            send_single(
                                &outbound_tx,
                                &ServerMessage::error("rate_limited", "Message rate limit exceeded"),
                            );
                            continue;
                        }
                        match serde_json::from_str::<ClientMessage>(text.as_str()) {
                            Ok(msg) => {
                                let outcome = state.handle_message(&client_id, &outbound_tx, msg).await;
                                if outcome == DispatchOutcome::CloseAfterFlush {
                                    while let Ok(pending) = outbound_rx.try_recv() {
                                        let _ = ws_tx.send(Message::Text(pending.into())).await;
                                    }
                                    let _ = ws_tx.send(Message::Close(None)).await;
                                    break;
                                }
                            }
                            Err(_) => {
                                send_single(
                                    &outbound_tx,
                                    &ServerMessage::error("invalid_message", "Malformed or unsupported JSON message"),
                                );
                            }
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        send_single(
                            &outbound_tx,
                            &ServerMessage::error("invalid_message", "Binary frames are not supported"),
                        );
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(WsError::Capacity(_))) => {
                        let err = ServerMessage::error("invalid_message", "Message exceeds 16 KiB limit");
                        if let Ok(raw) = serde_json::to_string(&err) {
                            let _ = ws_tx.send(Message::Text(raw.into())).await;
                        }
                        let _ = ws_tx.send(Message::Close(None)).await;
                        break;
                    }
                    Some(Err(err)) => {
                        debug!(client_id = %client_id, error = %err, "WebSocket receive error");
                        break;
                    }
                }
            }
        }
    }

    state.remove_client(&client_id).await;
    debug!(client_id = %client_id, "WebSocket client disconnected");
}
