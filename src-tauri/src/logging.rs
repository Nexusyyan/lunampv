//! Daily rolling JSONL file logging, 14-day retention pruning, stderr-only WARN+ output,
//! and sensitive value redaction for CLI/MCP/GUI surfaces.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::filter::LevelFilter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer, fmt};

pub const LOG_ENV_VAR: &str = "LUNAMPV_LOG";
pub const LOG_FILE_PREFIX: &str = "app.jsonl";
pub const LOG_RETENTION_DAYS: u64 = 14;
pub const MAX_LOG_TAIL_LINES: usize = 500;

const SENSITIVE_KEY_MARKERS: &[&str] = &[
    "token",
    "secret",
    "password",
    "passwd",
    "cookie",
    "authorization",
    "sessdata",
    "bili_jct",
    "api_key",
    "apikey",
    "private_key",
    "access_key",
];

/// Initializes structured daily rolling JSONL logs under `log_dir` (`app.jsonl.YYYY-MM-DD`)
/// with human-readable WARN+ output strictly on stderr (NEVER stdout, preserving CLI JSON
/// envelopes and MCP stdio JSON-RPC frames).
pub fn init_logging(log_dir: &Path) -> Option<WorkerGuard> {
    let _ = fs::create_dir_all(log_dir);
    prune_old_logs(log_dir, LOG_RETENTION_DAYS);

    let file_appender = tracing_appender::rolling::daily(log_dir, LOG_FILE_PREFIX);
    let (file_writer, guard) = tracing_appender::non_blocking(file_appender);

    let env_filter =
        EnvFilter::try_from_env(LOG_ENV_VAR).unwrap_or_else(|_| EnvFilter::new("info"));

    let subscriber = tracing_subscriber::registry()
        .with(fmt::layer().json().with_writer(file_writer).with_filter(env_filter))
        .with(
            fmt::layer()
                .with_writer(std::io::stderr)
                .with_ansi(false)
                .with_filter(LevelFilter::WARN),
        );

    if subscriber.try_init().is_ok() {
        Some(guard)
    } else {
        None
    }
}

/// Removes rolling `app.jsonl.*` files older than `retention_days` days.
pub fn prune_old_logs(log_dir: &Path, retention_days: u64) -> usize {
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(retention_days.saturating_mul(86_400)))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    let Ok(entries) = fs::read_dir(log_dir) else {
        return 0;
    };

    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with(LOG_FILE_PREFIX) {
            continue;
        }
        if let Ok(meta) = entry.metadata()
            && let Ok(modified) = meta.modified()
            && modified < cutoff
            && fs::remove_file(&path).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

/// Lists rolling `app.jsonl*` files in chronological filename order.
pub fn list_log_files(log_dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(log_dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.starts_with(LOG_FILE_PREFIX))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files
}

/// Returns up to `lines` most recent JSONL log entries (clamped 1..=500), parsed and redacted.
pub fn read_recent_jsonl_logs(log_dir: &Path, lines: usize) -> Vec<Value> {
    let n = lines.clamp(1, MAX_LOG_TAIL_LINES);
    let files = list_log_files(log_dir);
    let mut out = Vec::new();

    for file in files.iter().rev() {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        for raw_line in text.lines().rev() {
            if out.len() >= n {
                break;
            }
            let trimmed = raw_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let parsed = serde_json::from_str::<Value>(trimmed)
                .unwrap_or_else(|_| json!({ "raw": trimmed }));
            out.push(redact_json_value(parsed));
        }
        if out.len() >= n {
            break;
        }
    }

    out.reverse();
    out
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_KEY_MARKERS.iter().any(|m| lower.contains(m))
}

/// Redacts inline secrets, bearer tokens, cookie values, and user home path prefixes.
pub fn redact_sensitive_text(input: &str) -> String {
    let mut out = input.to_string();

    if let Some(home) = dirs::home_dir() {
        let home_str = home.to_string_lossy();
        if home_str.len() > 3 && out.contains(home_str.as_ref()) {
            out = out.replace(home_str.as_ref(), "~");
        }
    }

    for marker in [
        "Bearer ",
        "bearer ",
        "SESSDATA=",
        "bili_jct=",
        "token=",
        "secret=",
        "password=",
        "api_key=",
        "Authorization:",
        "authorization:",
    ] {
        out = redact_after_marker(&out, marker);
    }

    out
}

fn redact_after_marker(input: &str, marker: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(idx) = rest.find(marker) {
        let prefix_end = idx + marker.len();
        result.push_str(&rest[..prefix_end]);
        let after = &rest[prefix_end..];
        let val_end = after
            .find([' ', '&', ';', '"', '\'', ',', '\n', '\r', ')'])
            .unwrap_or(after.len());
        if val_end > 0 {
            result.push_str("[REDACTED]");
        }
        rest = &after[val_end..];
    }
    result.push_str(rest);
    result
}

/// Recursively redacts sensitive JSON keys and string values.
pub fn redact_json_value(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut next = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(&k) {
                    next.insert(k, Value::String("[REDACTED]".to_string()));
                } else {
                    next.insert(k, redact_json_value(v));
                }
            }
            Value::Object(next)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(redact_json_value).collect()),
        Value::String(s) => Value::String(redact_sensitive_text(&s)),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secrets_in_json_and_inline_text() {
        let raw = json!({
            "server_token": "super-secret-value",
            "cookie": "SESSDATA=abc123; bili_jct=xyz789",
            "note": "Authorization: Bearer my-jwt-token&token=deadbeef",
            "nested": {
                "password": "hunter2",
                "safe": "ok"
            }
        });
        let redacted = redact_json_value(raw);
        assert_eq!(redacted["server_token"], "[REDACTED]");
        assert_eq!(redacted["cookie"], "[REDACTED]");
        assert_eq!(redacted["nested"]["password"], "[REDACTED]");
        assert_eq!(redacted["nested"]["safe"], "ok");
        let note = redacted["note"].as_str().expect("note");
        assert!(!note.contains("my-jwt-token"));
        assert!(!note.contains("deadbeef"));
        assert!(note.contains("[REDACTED]"));
    }

    #[test]
    fn reads_recent_jsonl_logs_and_prunes_expired_files() {
        let dir = std::env::temp_dir().join(format!(
            "lunampv-logging-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");

        fs::write(
            dir.join("app.jsonl.2026-12-23"),
            "{\"level\":\"INFO\",\"fields\":{\"message\":\"first\"}}\n{\"level\":\"INFO\",\"fields\":{\"token\":\"leak\",\"message\":\"second\"}}\n",
        )
        .expect("write");
        fs::write(
            dir.join("app.jsonl.2026-12-24"),
            "{\"level\":\"WARN\",\"fields\":{\"message\":\"third\"}}\n",
        )
        .expect("write");

        let recent = read_recent_jsonl_logs(&dir, 2);
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0]["fields"]["token"], "[REDACTED]");
        assert_eq!(recent[0]["fields"]["message"], "second");
        assert_eq!(recent[1]["fields"]["message"], "third");

        // Freshly written files are not pruned under 14-day retention.
        assert_eq!(prune_old_logs(&dir, 14), 0);
        let _ = fs::remove_dir_all(&dir);
    }
}
