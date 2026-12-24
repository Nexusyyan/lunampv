use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use url::Url;
use uuid::Uuid;

use crate::error::{PluginError, PluginResult};

const MAX_OUTBOUND_QUEUE: usize = 256;
pub const DEFAULT_WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Event emitted by `WsManager` when a plugin WebSocket receives a message or closes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum WsEvent {
    Message {
        plugin_id: String,
        conn_id: String,
        data: String,
    },
    Closed {
        plugin_id: String,
        conn_id: String,
        code: Option<u16>,
        reason: String,
    },
}

struct ManagedConn {
    outbound_tx: mpsc::Sender<Message>,
    reader_task: JoinHandle<()>,
    writer_task: JoinHandle<()>,
}

type ConnKey = (String, String);

/// Manages plugin-scoped WebSocket client connections (`ws://` and `wss://`).
pub struct WsManager {
    connections: Arc<Mutex<HashMap<ConnKey, ManagedConn>>>,
    event_sink: Arc<dyn Fn(WsEvent) + Send + Sync>,
    connect_timeout: Duration,
}

impl WsManager {
    /// Creates a `WsManager` that delivers incoming events to `event_sink`.
    pub fn new(event_sink: Arc<dyn Fn(WsEvent) + Send + Sync>) -> Self {
        Self {
            connections: Arc::new(Mutex::new(HashMap::new())),
            event_sink,
            connect_timeout: DEFAULT_WS_CONNECT_TIMEOUT,
        }
    }

    /// Configures a custom connect/handshake timeout (useful for tests or custom profiles).
    pub fn with_connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }

    /// Creates a `WsManager` paired with an unbounded Tokio receiver for `WsEvent`s.
    pub fn with_channel() -> (Self, mpsc::UnboundedReceiver<WsEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let manager = Self::new(Arc::new(move |evt| {
            let _ = tx.send(evt);
        }));
        (manager, rx)
    }

    /// Connects a plugin WebSocket to `url` (`ws://` or `wss://`). If `conn_id` is empty,
    /// a fresh unique connection ID is generated and returned.
    pub async fn connect(
        &self,
        plugin_id: &str,
        conn_id: &str,
        url: &str,
    ) -> PluginResult<String> {
        let parsed = Url::parse(url)
            .map_err(|e| PluginError::WebSocket(format!("invalid websocket url: {e}")))?;
        match parsed.scheme() {
            "ws" | "wss" => {}
            other => {
                return Err(PluginError::WebSocket(format!(
                    "disallowed websocket scheme '{other}', expected ws or wss"
                )));
            }
        }

        let effective_conn_id = if conn_id.trim().is_empty() {
            Uuid::new_v4().simple().to_string()
        } else {
            conn_id.trim().to_string()
        };

        // Close any previous connection with the same (plugin_id, conn_id).
        let _ = self.close(plugin_id, &effective_conn_id).await;

        let (ws_stream, _resp) = tokio::time::timeout(
            self.connect_timeout,
            tokio_tungstenite::connect_async(parsed.as_str()),
        )
        .await
        .map_err(|_| {
            PluginError::WebSocket(format!(
                "websocket connect/handshake timed out after {}ms",
                self.connect_timeout.as_millis()
            ))
        })?
        .map_err(|e| PluginError::WebSocket(format!("websocket connect failed: {e}")))?;

        let (mut write_half, mut read_half) = ws_stream.split();
        let (outbound_tx, mut outbound_rx) = mpsc::channel::<Message>(MAX_OUTBOUND_QUEUE);

        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if write_half.send(msg).await.is_err() {
                    break;
                }
            }
            let _ = write_half.close().await;
        });

        let connections_ref = Arc::clone(&self.connections);
        let sink = Arc::clone(&self.event_sink);
        let pid = plugin_id.to_string();
        let cid = effective_conn_id.clone();

        let reader_task = tokio::spawn(async move {
            let mut close_code: Option<u16> = None;
            let mut close_reason = String::new();

            while let Some(item) = read_half.next().await {
                match item {
                    Ok(Message::Text(text)) => {
                        sink(WsEvent::Message {
                            plugin_id: pid.clone(),
                            conn_id: cid.clone(),
                            data: text.to_string(),
                        });
                    }
                    Ok(Message::Binary(bin)) => {
                        if let Ok(text) = String::from_utf8(bin.to_vec()) {
                            sink(WsEvent::Message {
                                plugin_id: pid.clone(),
                                conn_id: cid.clone(),
                                data: text,
                            });
                        }
                    }
                    Ok(Message::Close(frame)) => {
                        if let Some(cf) = frame {
                            close_code = Some(cf.code.into());
                            close_reason = cf.reason.to_string();
                        }
                        break;
                    }
                    Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => {}
                    Err(err) => {
                        close_reason = err.to_string();
                        break;
                    }
                }
            }

            if let Ok(mut guard) = connections_ref.lock()
                && let Some(removed) = guard.remove(&(pid.clone(), cid.clone()))
            {
                removed.writer_task.abort();
            }

            sink(WsEvent::Closed {
                plugin_id: pid,
                conn_id: cid,
                code: close_code,
                reason: close_reason,
            });
        });

        let mut guard = self
            .connections
            .lock()
            .map_err(|_| PluginError::WebSocket("ws registry lock poisoned".into()))?;
        guard.insert(
            (plugin_id.to_string(), effective_conn_id.clone()),
            ManagedConn {
                outbound_tx,
                reader_task,
                writer_task,
            },
        );

        Ok(effective_conn_id)
    }

    /// Sends a text frame over an active plugin-owned WebSocket connection.
    pub async fn send(&self, plugin_id: &str, conn_id: &str, payload: String) -> PluginResult<()> {
        let tx = {
            let guard = self
                .connections
                .lock()
                .map_err(|_| PluginError::WebSocket("ws registry lock poisoned".into()))?;
            guard
                .get(&(plugin_id.to_string(), conn_id.to_string()))
                .map(|c| c.outbound_tx.clone())
                .ok_or_else(|| {
                    PluginError::WebSocket(format!(
                        "websocket connection '{conn_id}' not found for plugin '{plugin_id}'"
                    ))
                })?
        };

        tx.send(Message::Text(payload.into()))
            .await
            .map_err(|_| PluginError::WebSocket("websocket connection already closed".into()))
    }

    /// Closes a specific plugin-owned WebSocket connection.
    pub async fn close(&self, plugin_id: &str, conn_id: &str) -> PluginResult<bool> {
        let removed = {
            let mut guard = self
                .connections
                .lock()
                .map_err(|_| PluginError::WebSocket("ws registry lock poisoned".into()))?;
            guard.remove(&(plugin_id.to_string(), conn_id.to_string()))
        };

        if let Some(conn) = removed {
            let _ = conn.outbound_tx.send(Message::Close(None)).await;
            conn.reader_task.abort();
            conn.writer_task.abort();
            return Ok(true);
        }
        Ok(false)
    }

    /// Closes every active WebSocket owned by `plugin_id` (e.g. when disabled).
    pub fn close_all_for_plugin(&self, plugin_id: &str) {
        if let Ok(mut guard) = self.connections.lock() {
            let keys: Vec<ConnKey> = guard
                .keys()
                .filter(|(pid, _)| pid == plugin_id)
                .cloned()
                .collect();
            for key in keys {
                if let Some(conn) = guard.remove(&key) {
                    conn.reader_task.abort();
                    conn.writer_task.abort();
                }
            }
        }
    }

    /// Closes every active WebSocket across all plugins.
    pub fn close_all(&self) {
        if let Ok(mut guard) = self.connections.lock() {
            for (_, conn) in guard.drain() {
                conn.reader_task.abort();
                conn.writer_task.abort();
            }
        }
    }
}

impl Drop for WsManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn rejects_non_ws_schemes() {
        let (mgr, _rx) = WsManager::with_channel();
        assert!(mgr.connect("watch-together", "c1", "http://127.0.0.1:8787").await.is_err());
        assert!(mgr.connect("watch-together", "c1", "file:///etc/passwd").await.is_err());
    }

    #[tokio::test]
    async fn connects_sends_receives_and_closes_cleanly() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();

        tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await
                && let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await
            {
                while let Some(Ok(msg)) = ws.next().await {
                    if let Message::Text(txt) = msg {
                        let _ = ws.send(Message::Text(format!("echo:{txt}").into())).await;
                    }
                }
            }
        });

        let (mgr, mut rx) = WsManager::with_channel();
        let url = format!("ws://127.0.0.1:{port}/ws");
        let cid = mgr
            .connect("watch-together", "room-1", &url)
            .await
            .expect("connect");
        assert_eq!(cid, "room-1");

        mgr.send("watch-together", "room-1", "ping".into())
            .await
            .expect("send");

        // Another plugin cannot send on watch-together's connection.
        assert!(
            mgr.send("online-danmaku", "room-1", "hijack".into())
                .await
                .is_err()
        );

        let evt = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
            .await
            .expect("timeout")
            .expect("event");
        match evt {
            WsEvent::Message {
                plugin_id,
                conn_id,
                data,
            } => {
                assert_eq!(plugin_id, "watch-together");
                assert_eq!(conn_id, "room-1");
                assert_eq!(data, "echo:ping");
            }
            other => panic!("unexpected event: {other:?}"),
        }

        assert!(mgr.close("watch-together", "room-1").await.expect("close"));
    }

    #[tokio::test]
    async fn connect_times_out_when_handshake_stalls() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();

        // Accept TCP socket and hold it open without ever answering the WebSocket upgrade.
        let server_task = tokio::spawn(async move {
            if let Ok((_sock, _)) = listener.accept().await {
                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        });

        let (mgr, _rx) = WsManager::with_channel();
        let mgr = mgr.with_connect_timeout(Duration::from_millis(200));
        let url = format!("ws://127.0.0.1:{port}/ws");
        let err = mgr
            .connect("watch-together", "stall-1", &url)
            .await
            .expect_err("stalled handshake must time out");
        assert!(
            err.to_string().contains("timed out"),
            "expected timeout error, got: {err}"
        );
        server_task.abort();
    }
}
