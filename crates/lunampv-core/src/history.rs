//! Deduplicated playback history and watch-later progress persistence.

use chrono::Utc;
use serde::{Deserialize, Serialize};

pub const MAX_HISTORY_ITEMS: usize = 50;
pub const WATCH_LATER_COMPLETE_RATIO: f64 = 0.95;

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
        if trimmed_path.is_empty() {
            return;
        }

        let clean_duration = if duration.is_finite() && duration > 0.0 {
            duration
        } else {
            0.0
        };

        let clean_position = compute_saved_position(position, clean_duration, watch_later_enabled);

        let clean_title = {
            let t = title.trim();
            if t.is_empty() {
                derive_title_from_path(trimmed_path)
            } else {
                t.to_string()
            }
        };

        self.items.retain(|item| item.path != trimmed_path);
        self.items.insert(
            0,
            HistoryEntry {
                path: trimmed_path.to_string(),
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
        let trimmed = path.trim();
        self.items
            .iter()
            .find(|item| item.path == trimmed)
            .map(|item| item.last_position)
            .filter(|pos| pos.is_finite() && *pos > 0.0)
    }

    pub fn remove(&mut self, path: &str) -> bool {
        let before = self.items.len();
        self.items.retain(|item| item.path != path.trim());
        self.items.len() != before
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }

    pub fn sanitize(&mut self) {
        let mut seen = Vec::with_capacity(self.items.len());
        let mut deduped = Vec::with_capacity(self.items.len().min(MAX_HISTORY_ITEMS));
        for mut item in self.items.drain(..) {
            item.path = item.path.trim().to_string();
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
