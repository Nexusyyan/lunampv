//! Atomic JSON persistence store for settings, history, and playlist state.

use crate::history::{HistoryEntry, HistoryFile};
use crate::keymaps::{KeyBinding, KeymapPreset};
use crate::playlist::PlaylistState;
use crate::settings::{AppSettings, SettingsPatch};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::RwLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
use tracing::warn;

const SETTINGS_FILE: &str = "settings.json";
const HISTORY_FILE: &str = "history.json";
const PLAYLIST_FILE: &str = "playlist.json";
pub const PROFILE_ENV_VAR: &str = "LUNAMPV_PROFILE";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("internal store lock poisoned")]
    LockPoisoned,
}

pub type Result<T> = std::result::Result<T, CoreError>;

/// Resolve the application data directory with optional explicit `--profile` override
/// and `LUNAMPV_PROFILE` environment variable support.
/// Priority: explicit `profile` arg -> `LUNAMPV_PROFILE` env -> portable sibling dir -> OS data dir.
pub fn resolve_data_dir_with_profile(profile: Option<&Path>) -> PathBuf {
    if let Some(p) = profile
        && !p.as_os_str().is_empty()
    {
        return p.to_path_buf();
    }

    if let Some(raw_env) = std::env::var_os(PROFILE_ENV_VAR) {
        let trimmed = raw_env.to_string_lossy();
        if !trimmed.trim().is_empty() {
            return PathBuf::from(trimmed.trim());
        }
    }

    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        let portable_marker = exe_dir.join("portable.json");
        let portable_dir = exe_dir.join("lunampv-data");
        if portable_marker.exists() || portable_dir.is_dir() {
            return portable_dir;
        }
    }

    dirs::data_local_dir()
        .or_else(dirs::config_dir)
        .unwrap_or_else(std::env::temp_dir)
        .join("LunaMPV")
}

/// Resolve the default application data directory (honoring `LUNAMPV_PROFILE` and portable mode).
pub fn resolve_data_dir() -> PathBuf {
    resolve_data_dir_with_profile(None)
}

/// Atomically serialize a value as pretty JSON by writing to a sibling temp file,
/// syncing to disk, and renaming over the target path.
pub fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    let payload = serde_json::to_vec_pretty(value)?;
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data.json");
    let tmp_path = path.with_file_name(format!(".{file_name}.{pid}.{seq}.tmp"));

    let write_result = (|| -> Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(&payload)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }

    write_result
}

fn backup_corrupt_file(path: &Path) -> Option<PathBuf> {
    if !path.is_file() {
        return None;
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data.json");

    let mut candidate = path.with_file_name(format!("{file_name}.corrupt.{ts}"));
    if candidate.exists() {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        candidate = path.with_file_name(format!("{file_name}.corrupt.{ts}.{seq}"));
    }

    if fs::rename(path, &candidate).is_ok() {
        return Some(candidate);
    }
    if fs::copy(path, &candidate).is_ok() {
        let _ = fs::remove_file(path);
        return Some(candidate);
    }
    None
}

fn load_json_or_default<T: DeserializeOwned + Default>(
    path: &Path,
    corrupt_backups: &mut Vec<PathBuf>,
) -> T {
    match fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str(&text) {
            Ok(parsed) => parsed,
            Err(err) => {
                let backup = backup_corrupt_file(path);
                if let Some(ref backup_path) = backup {
                    corrupt_backups.push(backup_path.clone());
                }
                warn!(
                    path = %path.display(),
                    backup = ?backup.as_ref().map(|p| p.display().to_string()),
                    error = %err,
                    "corrupt core store JSON backed up before falling back to defaults"
                );
                T::default()
            }
        },
        Err(err) if err.kind() == ErrorKind::NotFound => T::default(),
        Err(err) => {
            let backup = backup_corrupt_file(path);
            if let Some(ref backup_path) = backup {
                corrupt_backups.push(backup_path.clone());
            }
            warn!(
                path = %path.display(),
                backup = ?backup.as_ref().map(|p| p.display().to_string()),
                error = %err,
                "unreadable core store JSON backed up before falling back to defaults"
            );
            T::default()
        }
    }
}

/// Thread-safe store managing `settings.json`, `history.json`, and `playlist.json`.
pub struct CoreStore {
    data_dir: PathBuf,
    settings: RwLock<AppSettings>,
    history: RwLock<HistoryFile>,
    playlist: RwLock<PlaylistState>,
    corrupt_backups: Vec<PathBuf>,
}

impl CoreStore {
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self> {
        let data_dir = data_dir.as_ref().to_path_buf();
        fs::create_dir_all(&data_dir)?;

        let mut corrupt_backups = Vec::new();

        let mut settings: AppSettings =
            load_json_or_default(&data_dir.join(SETTINGS_FILE), &mut corrupt_backups);
        settings.sanitize();

        let mut history: HistoryFile =
            load_json_or_default(&data_dir.join(HISTORY_FILE), &mut corrupt_backups);
        history.sanitize();

        let mut playlist: PlaylistState =
            load_json_or_default(&data_dir.join(PLAYLIST_FILE), &mut corrupt_backups);
        playlist.sanitize();

        Ok(Self {
            data_dir,
            settings: RwLock::new(settings),
            history: RwLock::new(history),
            playlist: RwLock::new(playlist),
            corrupt_backups,
        })
    }

    pub fn open_default() -> Result<Self> {
        Self::open(resolve_data_dir())
    }

    pub fn open_with_profile(profile: Option<&Path>) -> Result<Self> {
        Self::open(resolve_data_dir_with_profile(profile))
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Returns any `.corrupt.<ts>` backup files created while opening this store.
    pub fn corrupt_backups(&self) -> &[PathBuf] {
        &self.corrupt_backups
    }

    pub fn settings(&self) -> Result<AppSettings> {
        self.settings
            .read()
            .map(|g| g.clone())
            .map_err(|_| CoreError::LockPoisoned)
    }

    pub fn update_settings(&self, patch: SettingsPatch) -> Result<AppSettings> {
        let mut guard = self.settings.write().map_err(|_| CoreError::LockPoisoned)?;
        guard.apply_patch(patch);
        let updated = guard.clone();
        atomic_write_json(&self.data_dir.join(SETTINGS_FILE), &updated)?;
        Ok(updated)
    }

    pub fn replace_settings(&self, mut next: AppSettings) -> Result<AppSettings> {
        next.sanitize();
        let mut guard = self.settings.write().map_err(|_| CoreError::LockPoisoned)?;
        *guard = next.clone();
        atomic_write_json(&self.data_dir.join(SETTINGS_FILE), &next)?;
        Ok(next)
    }

    pub fn history(&self) -> Result<Vec<HistoryEntry>> {
        self.history
            .read()
            .map(|g| g.items.clone())
            .map_err(|_| CoreError::LockPoisoned)
    }

    pub fn save_progress(
        &self,
        path: &str,
        title: &str,
        position: f64,
        duration: f64,
    ) -> Result<Vec<HistoryEntry>> {
        let watch_later_enabled = self.settings()?.watch_later_enabled;
        let mut guard = self.history.write().map_err(|_| CoreError::LockPoisoned)?;
        guard.record_progress(path, title, position, duration, watch_later_enabled);
        atomic_write_json(&self.data_dir.join(HISTORY_FILE), &*guard)?;
        Ok(guard.items.clone())
    }

    pub fn resume_position(&self, path: &str) -> Result<Option<f64>> {
        if !self.settings()?.watch_later_enabled {
            return Ok(None);
        }
        let guard = self.history.read().map_err(|_| CoreError::LockPoisoned)?;
        Ok(guard.resume_position(path))
    }

    pub fn remove_history(&self, path: &str) -> Result<Vec<HistoryEntry>> {
        let mut guard = self.history.write().map_err(|_| CoreError::LockPoisoned)?;
        guard.remove(path);
        atomic_write_json(&self.data_dir.join(HISTORY_FILE), &*guard)?;
        Ok(guard.items.clone())
    }

    pub fn clear_history(&self) -> Result<()> {
        let mut guard = self.history.write().map_err(|_| CoreError::LockPoisoned)?;
        guard.clear();
        atomic_write_json(&self.data_dir.join(HISTORY_FILE), &*guard)?;
        Ok(())
    }

    pub fn playlist(&self) -> Result<PlaylistState> {
        self.playlist
            .read()
            .map(|g| g.clone())
            .map_err(|_| CoreError::LockPoisoned)
    }

    pub fn set_playlist(&self, mut state: PlaylistState) -> Result<PlaylistState> {
        state.sanitize();
        let mut guard = self.playlist.write().map_err(|_| CoreError::LockPoisoned)?;
        *guard = state.clone();
        atomic_write_json(&self.data_dir.join(PLAYLIST_FILE), &state)?;
        Ok(state)
    }

    pub fn keymaps(&self, preset_override: Option<&str>) -> Result<Vec<KeyBinding>> {
        let preset_name = match preset_override {
            Some(p) => p.to_string(),
            None => self.settings()?.keymap_preset,
        };
        let preset = KeymapPreset::from_str(&preset_name).unwrap_or(KeymapPreset::Iina);
        Ok(preset.bindings())
    }
}
