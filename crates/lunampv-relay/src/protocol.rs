//! Wire protocol types and validation helpers for `lunampv-relay`.

use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

/// Maximum accepted WebSocket text frame size in bytes (16 KiB).
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024;

/// Maximum accepted length of a chat message in Unicode scalar values.
pub const MAX_CHAT_CHARS: usize = 500;

/// Maximum accepted length of a shared stream URL in bytes.
pub const MAX_STREAM_URL_BYTES: usize = 2048;

/// Maximum accepted length of a media title in Unicode scalar values.
pub const MAX_MEDIA_TITLE_CHARS: usize = 256;

/// Maximum accepted length of a floating HUD reaction emoji in Unicode scalar values.
pub const MAX_REACTION_CHARS: usize = 16;

/// Legacy reaction keywords preserved for backwards compatibility.
pub const LEGACY_REACTION_KEYWORDS: &[&str] = &["moon", "spark", "laugh", "wow", "heart"];

/// Relay semantic version reported by `/health`.
pub const RELAY_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Returns current UNIX timestamp in milliseconds.
pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Response body returned by `GET /health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub rooms: usize,
    pub clients: usize,
    pub version: String,
}

/// Public description of a room member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberInfo {
    pub client_id: String,
    pub nickname: String,
    pub is_host: bool,
    pub joined_at_ms: u64,
}

/// Canonical room playback snapshot maintained by the relay.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlaybackState {
    pub position: f64,
    pub paused: bool,
    pub rate: f64,
    pub updated_at_ms: u64,
    pub media_title: String,
    pub stream_url: Option<String>,
}

impl PlaybackState {
    pub fn initial(now_ms: u64) -> Self {
        Self {
            position: 0.0,
            paused: true,
            rate: 1.0,
            updated_at_ms: now_ms,
            media_title: String::new(),
            stream_url: None,
        }
    }
}

/// Supported playback sync action variants.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncAction {
    Play,
    Pause,
    Seek,
    Rate,
    State,
}

fn is_emoji_base_char(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x203C
            | 0x2049
            | 0x2122
            | 0x2139
            | 0x2194..=0x2199
            | 0x21A9..=0x21AA
            | 0x231A..=0x231B
            | 0x2328
            | 0x23CF
            | 0x23E9..=0x23F3
            | 0x23F8..=0x23FA
            | 0x24C2
            | 0x25AA..=0x25AB
            | 0x25B6
            | 0x25C0
            | 0x25FB..=0x25FE
            | 0x2600..=0x27BF
            | 0x2934..=0x2935
            | 0x2B05..=0x2B07
            | 0x2B1B..=0x2B1C
            | 0x2B50
            | 0x2B55
            | 0x3030
            | 0x303D
            | 0x3297
            | 0x3299
            | 0x1F000..=0x1FAFF
    )
}

fn is_emoji_modifier_or_joiner(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x200D
            | 0x20E3
            | 0xFE0E..=0xFE0F
            | 0x1F1E6..=0x1F1FF
            | 0x1F3FB..=0x1F3FF
            | 0xE0020..=0xE007F
    )
}

fn is_disallowed_format_char(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x200E..=0x200F | 0x202A..=0x202E | 0x2066..=0x2069 | 0xFEFF
    )
}

/// Normalizes and validates a floating HUD reaction token.
/// Accepts the legacy 5 ASCII keywords (`moon`, `spark`, `laugh`, `wow`, `heart`)
/// as well as genuine Unicode emoji sequences (up to 16 scalar values, rejecting
/// whitespace, control/bidi format characters, and plain CJK/alphanumeric text).
pub fn normalize_reaction_emoji(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > MAX_REACTION_CHARS {
        return Err("Reaction emoji must be between 1 and 16 characters");
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || is_disallowed_format_char(c))
    {
        return Err("Reaction emoji must not contain whitespace or control characters");
    }
    if LEGACY_REACTION_KEYWORDS.contains(&trimmed) {
        return Ok(trimmed.to_string());
    }
    if trimmed.is_ascii() {
        return Err("Reaction emoji must be a supported keyword or Unicode emoji");
    }
    let mut has_emoji_base = false;
    for c in trimmed.chars() {
        if is_emoji_base_char(c) {
            has_emoji_base = true;
        } else if is_emoji_modifier_or_joiner(c)
            || matches!(c, '0'..='9' | '#' | '*')
        {
            continue;
        } else {
            return Err("Reaction emoji must contain valid Unicode emoji characters");
        }
    }
    if !has_emoji_base {
        return Err("Reaction emoji must contain at least one emoji glyph");
    }
    Ok(trimmed.to_string())
}

/// Messages sent from a client to the relay server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Join {
        room: String,
        nickname: String,
        #[serde(default)]
        passcode: Option<String>,
        #[serde(default)]
        server_token: Option<String>,
    },
    Sync {
        action: SyncAction,
        position: f64,
        paused: bool,
        rate: f64,
        sent_at_ms: u64,
        #[serde(default)]
        media_title: Option<String>,
        #[serde(default)]
        stream_url: Option<String>,
    },
    Ping {
        client_ts_ms: u64,
    },
    Chat {
        text: String,
    },
    Reaction {
        emoji: String,
    },
    SetStream {
        stream_url: String,
        #[serde(default)]
        media_title: String,
    },
    TransferHost {
        target_id: String,
    },
}

/// Messages sent from the relay server to clients.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    Welcome {
        client_id: String,
        room: String,
        is_host: bool,
        host_id: String,
        members: Vec<MemberInfo>,
        state: PlaybackState,
        stream_url: Option<String>,
        media_title: String,
    },
    MemberJoined {
        member: MemberInfo,
        members: Vec<MemberInfo>,
    },
    MemberLeft {
        client_id: String,
        host_id: String,
        members: Vec<MemberInfo>,
    },
    HostChanged {
        host_id: String,
        previous_host_id: String,
        members: Vec<MemberInfo>,
    },
    Sync {
        from_id: String,
        action: SyncAction,
        position: f64,
        paused: bool,
        rate: f64,
        sent_at_ms: u64,
        server_ts_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        media_title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        stream_url: Option<String>,
    },
    Pong {
        client_ts_ms: u64,
        server_ts_ms: u64,
    },
    Chat {
        from_id: String,
        nickname: String,
        text: String,
        server_ts_ms: u64,
    },
    Reaction {
        from_id: String,
        nickname: String,
        emoji: String,
        server_ts_ms: u64,
    },
    StreamUpdated {
        from_id: String,
        stream_url: String,
        media_title: String,
    },
    Error {
        code: String,
        message: String,
    },
}

impl ServerMessage {
    /// Builds a typed wire error message.
    pub fn error(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Error {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// Normalizes and validates a room identifier (3..=32 ASCII `[A-Z0-9_-]`).
pub fn normalize_room_code(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim().to_ascii_uppercase();
    if trimmed.len() < 3 || trimmed.len() > 32 {
        return Err("Room code must be between 3 and 32 characters");
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err("Room code may only contain ASCII letters, digits, '-' or '_'");
    }
    Ok(trimmed)
}

/// Normalizes and validates a member nickname (1..=32 non-control chars).
pub fn normalize_nickname(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > 32 {
        return Err("Nickname must be between 1 and 32 characters");
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Nickname must not contain control characters");
    }
    Ok(trimmed.to_string())
}

/// Normalizes an optional secret field, turning empty/whitespace into `None`.
pub fn normalize_optional_secret(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// Validates a shared HTTP(S) stream URL (or empty string to clear).
pub fn validate_stream_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > MAX_STREAM_URL_BYTES {
        return Err("Stream URL exceeds maximum length");
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("Stream URL must use http:// or https://");
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Stream URL must not contain control characters");
    }
    Ok(trimmed.to_string())
}

/// Validates and trims a media title string.
pub fn normalize_media_title(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_MEDIA_TITLE_CHARS)
        .collect()
}

/// Constant-time equality comparison for passcodes and server tokens.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a_bytes = a.as_bytes();
    let b_bytes = b.as_bytes();
    let max_len = a_bytes.len().max(b_bytes.len());
    let mut diff = a_bytes.len() ^ b_bytes.len();
    for i in 0..max_len {
        let x = a_bytes.get(i).copied().unwrap_or(0);
        let y = b_bytes.get(i).copied().unwrap_or(0);
        diff |= usize::from(x ^ y);
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_code_normalization_and_validation() {
        assert_eq!(normalize_room_code("  abcd12 "), Ok("ABCD12".to_string()));
        assert_eq!(normalize_room_code("my_room-1"), Ok("MY_ROOM-1".to_string()));
        assert!(normalize_room_code("ab").is_err());
        assert!(normalize_room_code("bad room").is_err());
        assert!(normalize_room_code(&"A".repeat(33)).is_err());
    }

    #[test]
    fn nickname_and_url_validation() {
        assert_eq!(normalize_nickname("  Alice  "), Ok("Alice".to_string()));
        assert!(normalize_nickname("   ").is_err());
        assert!(normalize_nickname("a\nb").is_err());

        assert_eq!(validate_stream_url(""), Ok(String::new()));
        assert_eq!(
            validate_stream_url("http://127.0.0.1:9000/stream/1?token=abc"),
            Ok("http://127.0.0.1:9000/stream/1?token=abc".to_string())
        );
        assert!(validate_stream_url("file:///etc/passwd").is_err());
        assert!(validate_stream_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn reaction_emoji_validation_allows_legacy_and_unicode_emoji() {
        assert_eq!(normalize_reaction_emoji("moon"), Ok("moon".to_string()));
        assert_eq!(normalize_reaction_emoji("  heart "), Ok("heart".to_string()));
        assert_eq!(
            normalize_reaction_emoji("\u{1F525}"),
            Ok("\u{1F525}".to_string())
        );
        assert_eq!(
            normalize_reaction_emoji("\u{2764}\u{FE0F}"),
            Ok("\u{2764}\u{FE0F}".to_string())
        );
        assert!(normalize_reaction_emoji("").is_err());
        assert!(normalize_reaction_emoji("   ").is_err());
        assert!(normalize_reaction_emoji("invalid").is_err());
        assert!(normalize_reaction_emoji("\u{1F525} \u{1F525}").is_err());
        assert!(normalize_reaction_emoji("\u{1F525}\n").is_ok());
        assert!(normalize_reaction_emoji(&"\u{1F525}".repeat(17)).is_err());
        assert!(normalize_reaction_emoji("\u{4E2D}\u{6587}").is_err());
        assert!(normalize_reaction_emoji("\u{202E}\u{1F525}").is_err());
        assert_eq!(
            normalize_reaction_emoji("\u{1F1E8}\u{1F1F3}"),
            Ok("\u{1F1E8}\u{1F1F3}".to_string())
        );
    }

    #[test]
    fn constant_time_eq_works() {
        assert!(constant_time_eq("secret-123", "secret-123"));
        assert!(!constant_time_eq("secret-123", "secret-124"));
        assert!(!constant_time_eq("secret", "secret-123"));
    }

    #[test]
    fn client_and_server_json_round_trip() {
        let join_json = r#"{"type":"join","room":"ABCD12","nickname":"Alice","passcode":"1234"}"#;
        let parsed: ClientMessage = serde_json::from_str(join_json).expect("valid join json");
        match parsed {
            ClientMessage::Join {
                room,
                nickname,
                passcode,
                server_token,
            } => {
                assert_eq!(room, "ABCD12");
                assert_eq!(nickname, "Alice");
                assert_eq!(passcode.as_deref(), Some("1234"));
                assert_eq!(server_token, None);
            }
            other => panic!("unexpected variant: {other:?}"),
        }

        let pong = ServerMessage::Pong {
            client_ts_ms: 100,
            server_ts_ms: 112,
        };
        let raw = serde_json::to_string(&pong).expect("serialize pong");
        assert!(raw.contains(r#""type":"pong""#));
        assert!(raw.contains(r#""client_ts_ms":100"#));
    }
}
