//! Deduplicated playback history and watch-later progress persistence.

use chrono::Utc;
use serde::{Deserialize, Serialize};

pub const MAX_HISTORY_ITEMS: usize = 50;
pub const WATCH_LATER_COMPLETE_RATIO: f64 = 0.95;

/// Returns true for transient/expiring signed CDN segment URLs or one-time LAN share URLs
/// that cannot be reliably replayed later and would otherwise spam history with duplicates.
pub fn is_ephemeral_stream_url(path: &str) -> bool {
    let trimmed = path.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return false;
    }

    let (without_query, query) = match lower.split_once('?') {
        Some((base, q)) => (base, q),
        None => (lower.as_str(), ""),
    };

    // Watch Together zero-copy LAN HTTP Range share URLs (`http://<ip>:<port>/stream?token=...`).
    if without_query.ends_with("/stream") && query.contains("token=") {
        return true;
    }

    // Known Bilibili raw CDN/PCDN media hosts (direct `.m4s`/`.flv` URLs expire quickly).
    let host = without_query
        .strip_prefix("https://")
        .or_else(|| without_query.strip_prefix("http://"))
        .and_then(|rest| rest.split('/').next())
        .unwrap_or("");
    let host_no_port = host.split(':').next().unwrap_or(host);
    if host_no_port.ends_with(".bilivideo.com")
        || host_no_port.ends_with(".bilivideo.cn")
        || host_no_port.ends_with(".edge.mountaintoys.cn")
        || host_no_port.ends_with(".szbdyd.com")
    {
        return true;
    }

    // Generic expiring signed media segments (e.g., `.m4s?deadline=...&upsig=...`).
    let is_media_segment = without_query.ends_with(".m4s")
        || without_query.ends_with(".ts")
        || without_query.ends_with(".f4v");
    let has_signing_param = query.contains("upsig=")
        || query.contains("deadline=")
        || query.contains("expire=")
        || query.contains("auth_key=")
        || query.contains("signature=");

    is_media_segment && has_signing_param
}

/// Normalize canonical online video URLs (such as Bilibili BV pages) so tracking parameters
/// or redundant `?p=1` do not create duplicate history entries.
pub fn normalize_history_path(path: &str) -> String {
    let trimmed = path.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return trimmed.to_string();
    }

    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let (host_and_path, query) = match rest.split_once('?') {
        Some((hp, q)) => (hp, Some(q)),
        None => (rest, None),
    };
    let host_and_path = host_and_path.split('#').next().unwrap_or(host_and_path);
    let mut split = host_and_path.splitn(2, '/');
    let host = split.next().unwrap_or("").to_ascii_lowercase();
    let path_part = split.next().unwrap_or("");

    if host.ends_with("bilibili.com") {
        // Extract canonical `/video/BVxxxxxxxxxx` segment when present.
        let clean_path = path_part.trim_end_matches('/');
        for segment in clean_path.split('/') {
            if segment.len() == 12
                && segment.starts_with("BV")
                && segment[2..].chars().all(|c| c.is_ascii_alphanumeric())
            {
                let page_num = query.and_then(|q| {
                    let clean_q = q.split('#').next().unwrap_or(q);
                    clean_q.split('&').find_map(|pair| {
                        let (k, v) = pair.split_once('=')?;
                        if k == "p" {
                            v.parse::<u32>().ok().filter(|n| *n > 1)
                        } else {
                            None
                        }
                    })
                });
                return match page_num {
                    Some(p) => format!("https://www.bilibili.com/video/{segment}?p={p}"),
                    None => format!("https://www.bilibili.com/video/{segment}"),
                };
            }
        }
    }

    trimmed.to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub path: String,
    pub title: String,
    #[serde(default, alias = "lastPosition")]
    pub last_position: f64,
    #[serde(default)]
    pub duration: f64,
    #[serde(default, alias = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct HistoryFile {
    pub items: Vec<HistoryEntry>,
}

impl HistoryFile {
    /// Insert or update a media item at the top of the history list.
    /// Auto-clears watch-later position when progress reaches >= 95% of duration
    /// or when watch_later_enabled is false.
    pub fn record_progress(
        &mut self,
        path: &str,
        title: &str,
        position: f64,
        duration: f64,
        watch_later_enabled: bool,
    ) {
        self.record_progress_at(
            path,
            title,
            position,
            duration,
            watch_later_enabled,
            Utc::now().to_rfc3339(),
        );
    }

    pub fn record_progress_at(
        &mut self,
        path: &str,
        title: &str,
        position: f64,
        duration: f64,
        watch_later_enabled: bool,
        updated_at: String,
    ) {
        let trimmed_path = path.trim();
        if trimmed_path.is_empty() || is_ephemeral_stream_url(trimmed_path) {
            return;
        }
        let normalized_path = normalize_history_path(trimmed_path);

        let clean_duration = if duration.is_finite() && duration > 0.0 {
            duration
        } else {
            0.0
        };

        let clean_position = compute_saved_position(position, clean_duration, watch_later_enabled);

        let clean_title = {
            let t = title.trim();
            if t.is_empty() {
                derive_title_from_path(&normalized_path)
            } else {
                t.to_string()
            }
        };

        self.items.retain(|item| item.path != normalized_path);
        self.items.insert(
            0,
            HistoryEntry {
                path: normalized_path,
                title: clean_title,
                last_position: clean_position,
                duration: clean_duration,
                updated_at,
            },
        );
        self.items.truncate(MAX_HISTORY_ITEMS);
    }

    /// Return saved watch-later resume timestamp if positive.
    pub fn resume_position(&self, path: &str) -> Option<f64> {
        let normalized = normalize_history_path(path);
        self.items
            .iter()
            .find(|item| item.path == normalized)
            .map(|item| item.last_position)
            .filter(|pos| pos.is_finite() && *pos > 0.0)
    }

    pub fn remove(&mut self, path: &str) -> bool {
        let normalized = normalize_history_path(path);
        let before = self.items.len();
        self.items
            .retain(|item| item.path != path.trim() && item.path != normalized);
        self.items.len() != before
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }

    pub fn sanitize(&mut self) {
        let mut seen = Vec::with_capacity(self.items.len());
        let mut deduped = Vec::with_capacity(self.items.len().min(MAX_HISTORY_ITEMS));
        for mut item in self.items.drain(..) {
            let raw = item.path.trim();
            if raw.is_empty() || is_ephemeral_stream_url(raw) {
                continue;
            }
            item.path = normalize_history_path(raw);
            if item.path.is_empty() || seen.iter().any(|p| p == &item.path) {
                continue;
            }
            if !item.duration.is_finite() || item.duration < 0.0 {
                item.duration = 0.0;
            }
            item.last_position = compute_saved_position(item.last_position, item.duration, true);
            if item.title.trim().is_empty() {
                item.title = derive_title_from_path(&item.path);
            }
            seen.push(item.path.clone());
            deduped.push(item);
            if deduped.len() >= MAX_HISTORY_ITEMS {
                break;
            }
        }
        self.items = deduped;
    }
}

pub fn compute_saved_position(position: f64, duration: f64, watch_later_enabled: bool) -> f64 {
    if !watch_later_enabled || !position.is_finite() || position <= 0.0 {
        return 0.0;
    }
    if duration.is_finite() && duration > 0.0 {
        if position / duration >= WATCH_LATER_COMPLETE_RATIO {
            return 0.0;
        }
        position.min(duration)
    } else {
        position
    }
}

fn derive_title_from_path(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string()
}
