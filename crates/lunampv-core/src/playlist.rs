//! Playlist data model with bounds-safe index management and natural media folder scanning.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};

pub const SUPPORTED_MEDIA_EXTENSIONS: &[&str] = &[
    "mp4", "mkv", "webm", "mov", "avi", "flv", "m4v", "ts", "m2ts", "wmv", "mpg", "mpeg", "ogv",
    "3gp", "rmvb", "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus",
];

const MAX_SCAN_ITEMS: usize = 500;

fn default_repeat_mode() -> String {
    "off".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlaylistItem {
    pub path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub duration: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PlaylistState {
    pub items: Vec<PlaylistItem>,
    #[serde(default, alias = "currentIndex")]
    pub current_index: Option<usize>,
    #[serde(default = "default_repeat_mode", alias = "repeatMode")]
    pub repeat_mode: String,
}

impl Default for PlaylistState {
    fn default() -> Self {
        Self {
            items: Vec::new(),
            current_index: None,
            repeat_mode: default_repeat_mode(),
        }
    }
}

impl PlaylistState {
    pub fn sanitize(&mut self) {
        for item in &mut self.items {
            item.path = item.path.trim().to_string();
            if item.title.trim().is_empty() {
                item.title = item
                    .path
                    .rsplit(['/', '\\'])
                    .next()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&item.path)
                    .to_string();
            }
            if let Some(d) = item.duration
                && (!d.is_finite() || d < 0.0)
            {
                item.duration = None;
            }
        }
        self.items.retain(|item| !item.path.is_empty());

        if self.items.is_empty() {
            self.current_index = None;
        } else if let Some(idx) = self.current_index
            && idx >= self.items.len()
        {
            self.current_index = Some(self.items.len() - 1);
        }

        self.repeat_mode = match self.repeat_mode.trim().to_ascii_lowercase().as_str() {
            "all" => "all".to_string(),
            "one" => "one".to_string(),
            _ => "off".to_string(),
        };
    }

    pub fn current(&self) -> Option<&PlaylistItem> {
        self.current_index.and_then(|idx| self.items.get(idx))
    }

    pub fn push(&mut self, mut item: PlaylistItem) {
        item.path = item.path.trim().to_string();
        if item.path.is_empty() {
            return;
        }
        if item.title.trim().is_empty() {
            item.title = item
                .path
                .rsplit(['/', '\\'])
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or(&item.path)
                .to_string();
        }
        self.items.push(item);
        if self.current_index.is_none() {
            self.current_index = Some(0);
        }
    }

    pub fn remove(&mut self, index: usize) -> Option<PlaylistItem> {
        if index >= self.items.len() {
            return None;
        }
        let removed = self.items.remove(index);
        self.current_index = match self.current_index {
            None => None,
            Some(_) if self.items.is_empty() => None,
            Some(curr) if index < curr => Some(curr - 1),
            Some(curr) if curr >= self.items.len() => Some(self.items.len() - 1),
            Some(curr) => Some(curr),
        };
        Some(removed)
    }

    pub fn select(&mut self, index: usize) -> Option<&PlaylistItem> {
        if index < self.items.len() {
            self.current_index = Some(index);
            self.items.get(index)
        } else {
            None
        }
    }

    pub fn next_index(&self) -> Option<usize> {
        if self.items.is_empty() {
            return None;
        }
        match self.current_index {
            None => Some(0),
            Some(curr) if curr + 1 < self.items.len() => Some(curr + 1),
            Some(_) => None,
        }
    }

    pub fn prev_index(&self) -> Option<usize> {
        if self.items.is_empty() {
            return None;
        }
        match self.current_index {
            None => Some(0),
            Some(curr) if curr > 0 => Some(curr - 1),
            Some(_) => None,
        }
    }

    pub fn advance_next(&mut self) -> Option<&PlaylistItem> {
        let next = self.next_index()?;
        self.current_index = Some(next);
        self.items.get(next)
    }

    pub fn advance_prev(&mut self) -> Option<&PlaylistItem> {
        let prev = self.prev_index()?;
        self.current_index = Some(prev);
        self.items.get(prev)
    }
}

/// Returns true if the given path has a recognized video/audio media extension.
pub fn is_supported_media_file(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    SUPPORTED_MEDIA_EXTENSIONS.contains(&lower.as_str())
}

fn is_hidden_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.starts_with('.'))
        .unwrap_or(false)
}

/// Natural numeric-aware case-insensitive comparator so "EP2.mkv" sorts before "EP10.mkv".
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ac), Some(bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut an = String::new();
                while let Some(&c) = ai.peek() {
                    if c.is_ascii_digit() {
                        an.push(c);
                        ai.next();
                    } else {
                        break;
                    }
                }
                let mut bn = String::new();
                while let Some(&c) = bi.peek() {
                    if c.is_ascii_digit() {
                        bn.push(c);
                        bi.next();
                    } else {
                        break;
                    }
                }
                let at = an.trim_start_matches('0');
                let bt = bn.trim_start_matches('0');
                match at.len().cmp(&bt.len()).then_with(|| at.cmp(bt)) {
                    Ordering::Equal => match an.len().cmp(&bn.len()) {
                        Ordering::Equal => continue,
                        ord => return ord,
                    },
                    ord => return ord,
                }
            }
            (Some(ac), Some(bc)) => {
                ai.next();
                bi.next();
                let al = ac.to_ascii_lowercase();
                let bl = bc.to_ascii_lowercase();
                if al != bl {
                    return al.cmp(&bl);
                }
            }
        }
    }
}

fn sort_paths_naturally(paths: &mut [PathBuf]) {
    paths.sort_by(|a, b| {
        let an = a.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        let bn = b.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        natural_cmp(an, bn).then_with(|| a.cmp(b))
    });
}

/// Scans sibling media files in the same directory as `file_path`, sorted naturally.
pub fn scan_media_siblings(file_path: &Path) -> Vec<PathBuf> {
    let Some(parent) = file_path.parent() else {
        return vec![file_path.to_path_buf()];
    };
    let Ok(entries) = std::fs::read_dir(parent) else {
        return vec![file_path.to_path_buf()];
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if is_hidden_name(&p) || !p.is_file() || !is_supported_media_file(&p) {
            continue;
        }
        found.push(p);
        if found.len() >= MAX_SCAN_ITEMS {
            break;
        }
    }
    if found.is_empty() {
        return vec![file_path.to_path_buf()];
    }
    sort_paths_naturally(&mut found);
    found
}

fn collect_dir_media(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if out.len() >= MAX_SCAN_ITEMS {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files = Vec::new();
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if is_hidden_name(&p) {
            continue;
        }
        if p.is_file() && is_supported_media_file(&p) {
            files.push(p);
        } else if depth > 0 && p.is_dir() {
            subdirs.push(p);
        }
    }
    sort_paths_naturally(&mut files);
    for f in files {
        if out.len() >= MAX_SCAN_ITEMS {
            return;
        }
        out.push(f);
    }
    if depth > 0 {
        sort_paths_naturally(&mut subdirs);
        for sub in subdirs {
            collect_dir_media(&sub, depth - 1, out);
            if out.len() >= MAX_SCAN_ITEMS {
                return;
            }
        }
    }
}

/// Expands a mixed list of media files and directories (depth up to 2) into naturally sorted media paths.
pub fn expand_media_paths(inputs: &[PathBuf]) -> Vec<PathBuf> {
    let mut result = Vec::new();
    let mut loose_files = Vec::new();
    for p in inputs {
        if p.is_dir() {
            collect_dir_media(p, 2, &mut result);
        } else if p.is_file() && is_supported_media_file(p) {
            loose_files.push(p.clone());
        }
    }
    if !loose_files.is_empty() {
        sort_paths_naturally(&mut loose_files);
        for f in loose_files {
            if result.len() >= MAX_SCAN_ITEMS {
                break;
            }
            result.push(f);
        }
    }
    let mut seen = std::collections::HashSet::new();
    result.retain(|p| seen.insert(p.clone()));
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_sort_orders_episodes_numerically() {
        let mut names = vec!["EP10.mkv", "EP2.mkv", "EP1.mkv", "ep03.mkv", "EP20.mkv"];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(names, vec!["EP1.mkv", "EP2.mkv", "ep03.mkv", "EP10.mkv", "EP20.mkv"]);
    }

    #[test]
    fn scan_siblings_and_expand_paths_filter_and_sort_media() {
        let tmp = std::env::temp_dir().join(format!(
            "lunampv-playlist-scan-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        for name in ["S01E10.mkv", "S01E2.mkv", "S01E1.mkv", "notes.txt", ".hidden.mkv"] {
            std::fs::write(tmp.join(name), b"x").unwrap();
        }

        let siblings = scan_media_siblings(&tmp.join("S01E2.mkv"));
        let sibling_names: Vec<String> = siblings
            .iter()
            .filter_map(|p| p.file_name().and_then(|n| n.to_str()).map(String::from))
            .collect();
        assert_eq!(sibling_names, vec!["S01E1.mkv", "S01E2.mkv", "S01E10.mkv"]);

        let expanded = expand_media_paths(std::slice::from_ref(&tmp));
        assert_eq!(expanded, siblings);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
