//! Playlist data model with bounds-safe index management.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlaylistItem {
    pub path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub duration: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PlaylistState {
    pub items: Vec<PlaylistItem>,
    #[serde(default, alias = "currentIndex")]
    pub current_index: Option<usize>,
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
