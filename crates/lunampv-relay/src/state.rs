//! Room registry, host authority, broadcast routing, and disconnect handover.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::sync::{Mutex, mpsc};
use tracing::debug;

use crate::protocol::{
    ClientMessage, HealthResponse, MAX_CHAT_CHARS, MemberInfo, PlaybackState, RELAY_VERSION,
    ServerMessage, SyncAction, constant_time_eq, normalize_media_title, normalize_nickname,
    normalize_optional_secret, normalize_reaction_emoji, normalize_room_code, now_unix_ms,
    validate_stream_url,
};

/// Result of dispatching a single parsed client message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchOutcome {
    /// Keep the connection open.
    Continue,
    /// Close the connection after flushing pending outbound messages.
    CloseAfterFlush,
}

struct MemberEntry {
    info: MemberInfo,
    tx: mpsc::Sender<String>,
}

struct Room {
    passcode: Option<String>,
    host_id: String,
    members: Vec<MemberEntry>,
    state: PlaybackState,
}

impl Room {
    fn member_infos(&self) -> Vec<MemberInfo> {
        self.members.iter().map(|m| m.info.clone()).collect()
    }

    fn find_member(&self, client_id: &str) -> Option<&MemberEntry> {
        self.members.iter().find(|m| m.info.client_id == client_id)
    }

    fn broadcast_all(&self, msg: &ServerMessage) {
        let Ok(payload) = serde_json::to_string(msg) else {
            return;
        };
        for member in &self.members {
            if member.tx.try_send(payload.clone()).is_err() {
                debug!(client_id = %member.info.client_id, "dropping outbound message for slow/closed client");
            }
        }
    }

    fn broadcast_except(&self, skip_client_id: &str, msg: &ServerMessage) {
        let Ok(payload) = serde_json::to_string(msg) else {
            return;
        };
        for member in &self.members {
            if member.info.client_id == skip_client_id {
                continue;
            }
            if member.tx.try_send(payload.clone()).is_err() {
                debug!(client_id = %member.info.client_id, "dropping outbound message for slow/closed client");
            }
        }
    }
}

struct Registry {
    rooms: HashMap<String, Room>,
    client_room: HashMap<String, String>,
}

impl Registry {
    fn new() -> Self {
        Self {
            rooms: HashMap::new(),
            client_room: HashMap::new(),
        }
    }
}

/// Shared concurrent relay state across all connections.
pub struct RelayState {
    server_token: Option<String>,
    max_rooms: usize,
    max_members_per_room: usize,
    active_clients: AtomicUsize,
    active_rooms: AtomicUsize,
    registry: Mutex<Registry>,
}

impl RelayState {
    pub fn new(
        server_token: Option<String>,
        max_rooms: usize,
        max_members_per_room: usize,
    ) -> Self {
        Self {
            server_token: normalize_optional_secret(server_token.as_deref()),
            max_rooms: max_rooms.max(1),
            max_members_per_room: max_members_per_room.max(1),
            active_clients: AtomicUsize::new(0),
            active_rooms: AtomicUsize::new(0),
            registry: Mutex::new(Registry::new()),
        }
    }

    /// Increments the active WebSocket client counter.
    pub fn register_connection(&self) {
        self.active_clients.fetch_add(1, Ordering::Relaxed);
    }

    /// Decrements the active WebSocket client counter.
    pub fn unregister_connection(&self) {
        self.active_clients.fetch_sub(1, Ordering::Relaxed);
    }

    /// Returns a lock-free health snapshot for `GET /health`.
    pub fn health_snapshot(&self) -> HealthResponse {
        HealthResponse {
            status: "ok".to_string(),
            rooms: self.active_rooms.load(Ordering::Relaxed),
            clients: self.active_clients.load(Ordering::Relaxed),
            version: RELAY_VERSION.to_string(),
        }
    }

    /// Dispatches a validated `ClientMessage` for `client_id`.
    pub async fn handle_message(
        &self,
        client_id: &str,
        tx: &mpsc::Sender<String>,
        message: ClientMessage,
    ) -> DispatchOutcome {
        match message {
            ClientMessage::Ping { client_ts_ms } => {
                send_single(
                    tx,
                    &ServerMessage::Pong {
                        client_ts_ms,
                        server_ts_ms: now_unix_ms(),
                    },
                );
                DispatchOutcome::Continue
            }
            ClientMessage::Join {
                room,
                nickname,
                passcode,
                server_token,
            } => {
                self.handle_join(client_id, tx, room, nickname, passcode, server_token)
                    .await
            }
            ClientMessage::Sync {
                action,
                position,
                paused,
                rate,
                sent_at_ms,
                media_title,
                stream_url,
            } => {
                self.handle_sync(
                    client_id,
                    tx,
                    action,
                    position,
                    paused,
                    rate,
                    sent_at_ms,
                    media_title,
                    stream_url,
                )
                .await;
                DispatchOutcome::Continue
            }
            ClientMessage::Chat { text } => {
                self.handle_chat(client_id, tx, text).await;
                DispatchOutcome::Continue
            }
            ClientMessage::Reaction { emoji } => {
                self.handle_reaction(client_id, tx, emoji).await;
                DispatchOutcome::Continue
            }
            ClientMessage::SetStream {
                stream_url,
                media_title,
            } => {
                self.handle_set_stream(client_id, tx, stream_url, media_title)
                    .await;
                DispatchOutcome::Continue
            }
            ClientMessage::TransferHost { target_id } => {
                self.handle_transfer_host(client_id, tx, target_id).await;
                DispatchOutcome::Continue
            }
        }
    }

    /// Removes a disconnecting client from its room, handing over host or cleaning up empty rooms.
    pub async fn remove_client(&self, client_id: &str) {
        let mut reg = self.registry.lock().await;
        let Some(room_code) = reg.client_room.remove(client_id) else {
            return;
        };

        let mut remove_room = false;
        if let Some(room) = reg.rooms.get_mut(&room_code) {
            let was_host = room.host_id == client_id;
            room.members.retain(|m| m.info.client_id != client_id);

            if room.members.is_empty() {
                remove_room = true;
            } else {
                if was_host {
                    // Hand over host to the oldest remaining member.
                    room.members[0].info.is_host = true;
                    room.host_id = room.members[0].info.client_id.clone();
                }
                let members = room.member_infos();
                let left_msg = ServerMessage::MemberLeft {
                    client_id: client_id.to_string(),
                    host_id: room.host_id.clone(),
                    members,
                };
                room.broadcast_all(&left_msg);
            }
        }

        if remove_room {
            reg.rooms.remove(&room_code);
            self.active_rooms.store(reg.rooms.len(), Ordering::Relaxed);
        }
    }

    async fn handle_join(
        &self,
        client_id: &str,
        tx: &mpsc::Sender<String>,
        raw_room: String,
        raw_nickname: String,
        raw_passcode: Option<String>,
        raw_server_token: Option<String>,
    ) -> DispatchOutcome {
        if let Some(expected_token) = &self.server_token {
            let provided = normalize_optional_secret(raw_server_token.as_deref());
            match provided {
                Some(tok) if constant_time_eq(&tok, expected_token) => {}
                _ => {
                    send_single(
                        tx,
                        &ServerMessage::error(
                            "invalid_server_token",
                            "Server access token is missing or invalid",
                        ),
                    );
                    return DispatchOutcome::CloseAfterFlush;
                }
            }
        }

        let room_code = match normalize_room_code(&raw_room) {
            Ok(code) => code,
            Err(reason) => {
                send_single(tx, &ServerMessage::error("invalid_room", reason));
                return DispatchOutcome::Continue;
            }
        };

        let nickname = match normalize_nickname(&raw_nickname) {
            Ok(name) => name,
            Err(reason) => {
                send_single(tx, &ServerMessage::error("invalid_nickname", reason));
                return DispatchOutcome::Continue;
            }
        };

        let passcode = normalize_optional_secret(raw_passcode.as_deref());

        let mut reg = self.registry.lock().await;
        if reg.client_room.contains_key(client_id) {
            send_single(
                tx,
                &ServerMessage::error("already_joined", "Client has already joined a room"),
            );
            return DispatchOutcome::Continue;
        }

        let now_ms = now_unix_ms();

        if let Some(room) = reg.rooms.get_mut(&room_code) {
            if let Some(room_passcode) = &room.passcode {
                match &passcode {
                    Some(candidate) if constant_time_eq(candidate, room_passcode) => {}
                    _ => {
                        send_single(
                            tx,
                            &ServerMessage::error("invalid_passcode", "Invalid room passcode"),
                        );
                        return DispatchOutcome::Continue;
                    }
                }
            }

            if room.members.len() >= self.max_members_per_room {
                send_single(
                    tx,
                    &ServerMessage::error("room_full", "Room has reached maximum member capacity"),
                );
                return DispatchOutcome::Continue;
            }

            let member_info = MemberInfo {
                client_id: client_id.to_string(),
                nickname,
                is_host: false,
                joined_at_ms: now_ms,
            };
            room.members.push(MemberEntry {
                info: member_info.clone(),
                tx: tx.clone(),
            });

            let members = room.member_infos();
            let welcome = ServerMessage::Welcome {
                client_id: client_id.to_string(),
                room: room_code.clone(),
                is_host: false,
                host_id: room.host_id.clone(),
                members: members.clone(),
                state: room.state.clone(),
                stream_url: room.state.stream_url.clone(),
                media_title: room.state.media_title.clone(),
            };
            send_single(tx, &welcome);

            let joined = ServerMessage::MemberJoined {
                member: member_info,
                members,
            };
            room.broadcast_except(client_id, &joined);

            reg.client_room.insert(client_id.to_string(), room_code);
            return DispatchOutcome::Continue;
        }

        // Room does not exist yet: create a new room with this client as host.
        if reg.rooms.len() >= self.max_rooms {
            send_single(
                tx,
                &ServerMessage::error(
                    "max_rooms_reached",
                    "Relay has reached maximum active room capacity",
                ),
            );
            return DispatchOutcome::Continue;
        }

        let member_info = MemberInfo {
            client_id: client_id.to_string(),
            nickname,
            is_host: true,
            joined_at_ms: now_ms,
        };
        let state = PlaybackState::initial(now_ms);
        let welcome = ServerMessage::Welcome {
            client_id: client_id.to_string(),
            room: room_code.clone(),
            is_host: true,
            host_id: client_id.to_string(),
            members: vec![member_info.clone()],
            state: state.clone(),
            stream_url: None,
            media_title: String::new(),
        };

        let room = Room {
            passcode,
            host_id: client_id.to_string(),
            members: vec![MemberEntry {
                info: member_info,
                tx: tx.clone(),
            }],
            state,
        };
        reg.rooms.insert(room_code.clone(), room);
        reg.client_room.insert(client_id.to_string(), room_code);
        self.active_rooms.store(reg.rooms.len(), Ordering::Relaxed);

        send_single(tx, &welcome);
        DispatchOutcome::Continue
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_sync(
        &self,
        client_id: &str,
        tx: &mpsc::Sender<String>,
        action: SyncAction,
        position: f64,
        paused: bool,
        rate: f64,
        sent_at_ms: u64,
        media_title: Option<String>,
        stream_url: Option<String>,
    ) {
        if !position.is_finite() || position < 0.0 {
            send_single(
                tx,
                &ServerMessage::error("invalid_payload", "Playback position must be finite and >= 0"),
            );
            return;
        }
        if !rate.is_finite() || !(0.1..=16.0).contains(&rate) {
            send_single(
                tx,
                &ServerMessage::error("invalid_payload", "Playback rate must be within 0.1..=16.0"),
            );
            return;
        }

        let validated_url = match stream_url {
            Some(raw) => match validate_stream_url(&raw) {
                Ok(cleaned) if cleaned.is_empty() => None,
                Ok(cleaned) => Some(cleaned),
                Err(reason) => {
                    send_single(tx, &ServerMessage::error("invalid_payload", reason));
                    return;
                }
            },
            None => None,
        };

        let normalized_title = media_title
            .as_deref()
            .map(normalize_media_title)
            .filter(|t| !t.is_empty());

        let mut reg = self.registry.lock().await;
        let Some(room_code) = reg.client_room.get(client_id).cloned() else {
            send_single(
                tx,
                &ServerMessage::error("not_joined", "Join a room before sending sync events"),
            );
            return;
        };

        let Some(room) = reg.rooms.get_mut(&room_code) else {
            return;
        };

        if room.host_id != client_id {
            send_single(
                tx,
                &ServerMessage::error("not_host", "Only the room host may broadcast playback sync"),
            );
            return;
        }

        let server_ts_ms = now_unix_ms();
        room.state.position = position;
        room.state.paused = paused;
        room.state.rate = rate;
        room.state.updated_at_ms = server_ts_ms;
        if let Some(title) = &normalized_title {
            room.state.media_title = title.clone();
        }
        if let Some(url) = &validated_url {
            room.state.stream_url = Some(url.clone());
        }

        let sync_msg = ServerMessage::Sync {
            from_id: client_id.to_string(),
            action,
            position,
            paused,
            rate,
            sent_at_ms,
            server_ts_ms,
            media_title: normalized_title,
            stream_url: validated_url,
        };
        room.broadcast_except(client_id, &sync_msg);
    }

    async fn handle_chat(&self, client_id: &str, tx: &mpsc::Sender<String>, raw_text: String) {
        let text = raw_text.trim();
        let count = text.chars().count();
        if count == 0 || count > MAX_CHAT_CHARS {
            send_single(
                tx,
                &ServerMessage::error(
                    "invalid_payload",
                    "Chat text must be between 1 and 500 characters",
                ),
            );
            return;
        }

        let reg = self.registry.lock().await;
        let Some(room_code) = reg.client_room.get(client_id) else {
            send_single(
                tx,
                &ServerMessage::error("not_joined", "Join a room before sending chat messages"),
            );
            return;
        };
        let Some(room) = reg.rooms.get(room_code) else {
            return;
        };
        let Some(sender) = room.find_member(client_id) else {
            return;
        };

        let chat_msg = ServerMessage::Chat {
            from_id: client_id.to_string(),
            nickname: sender.info.nickname.clone(),
            text: text.to_string(),
            server_ts_ms: now_unix_ms(),
        };
        room.broadcast_all(&chat_msg);
    }

    async fn handle_reaction(
        &self,
        client_id: &str,
        tx: &mpsc::Sender<String>,
        raw_emoji: String,
    ) {
        let emoji = match normalize_reaction_emoji(&raw_emoji) {
            Ok(valid) => valid,
            Err(reason) => {
                send_single(tx, &ServerMessage::error("invalid_payload", reason));
                return;
            }
        };

        let reg = self.registry.lock().await;
        let Some(room_code) = reg.client_room.get(client_id) else {
            send_single(
                tx,
                &ServerMessage::error("not_joined", "Join a room before sending reactions"),
            );
            return;
        };
        let Some(room) = reg.rooms.get(room_code) else {
            return;
        };
        let Some(sender) = room.find_member(client_id) else {
            return;
        };

        let reaction_msg = ServerMessage::Reaction {
            from_id: client_id.to_string(),
            nickname: sender.info.nickname.clone(),
            emoji,
            server_ts_ms: now_unix_ms(),
        };
        room.broadcast_all(&reaction_msg);
    }

    async fn handle_set_stream(
        &self,
        client_id: &str,
        tx: &mpsc::Sender<String>,
        raw_url: String,
        raw_title: String,
    ) {
        let stream_url = match validate_stream_url(&raw_url) {
            Ok(url) => url,
            Err(reason) => {
                send_single(tx, &ServerMessage::error("invalid_payload", reason));
                return;
            }
        };
        let media_title = normalize_media_title(&raw_title);

        let mut reg = self.registry.lock().await;
        let Some(room_code) = reg.client_room.get(client_id).cloned() else {
            send_single(
                tx,
                &ServerMessage::error("not_joined", "Join a room before sharing a stream"),
            );
            return;
        };
        let Some(room) = reg.rooms.get_mut(&room_code) else {
            return;
        };

        if room.host_id != client_id {
            send_single(
                tx,
                &ServerMessage::error("not_host", "Only the room host may set the shared stream"),
            );
            return;
        }

        room.state.stream_url = if stream_url.is_empty() {
            None
        } else {
            Some(stream_url.clone())
        };
        room.state.media_title = media_title.clone();
        room.state.updated_at_ms = now_unix_ms();

        let update_msg = ServerMessage::StreamUpdated {
            from_id: client_id.to_string(),
            stream_url,
            media_title,
        };
        room.broadcast_all(&update_msg);
    }

    async fn handle_transfer_host(
        &self,
        client_id: &str,
        tx: &mpsc::Sender<String>,
        target_id: String,
    ) {
        let mut reg = self.registry.lock().await;
        let Some(room_code) = reg.client_room.get(client_id).cloned() else {
            send_single(
                tx,
                &ServerMessage::error("not_joined", "Join a room before transferring host"),
            );
            return;
        };
        let Some(room) = reg.rooms.get_mut(&room_code) else {
            return;
        };

        if room.host_id != client_id {
            send_single(
                tx,
                &ServerMessage::error("not_host", "Only the current host may transfer host"),
            );
            return;
        }

        if !room.members.iter().any(|m| m.info.client_id == target_id) {
            send_single(
                tx,
                &ServerMessage::error(
                    "target_not_found",
                    "Requested host transfer target is not in this room",
                ),
            );
            return;
        }

        let previous_host_id = room.host_id.clone();
        room.host_id = target_id.clone();
        for member in &mut room.members {
            member.info.is_host = member.info.client_id == target_id;
        }

        let members = room.member_infos();
        let changed = ServerMessage::HostChanged {
            host_id: target_id,
            previous_host_id,
            members,
        };
        room.broadcast_all(&changed);
    }
}

pub fn send_single(tx: &mpsc::Sender<String>, msg: &ServerMessage) {
    if let Ok(payload) = serde_json::to_string(msg) {
        let _ = tx.try_send(payload);
    }
}
