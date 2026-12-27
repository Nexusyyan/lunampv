//! Shared AI-First core: defines every machine-operable capability once for CLI (`--json`),
//! MCP (`lunampv mcp`), and GUI audit/runtime-status integration.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use lunampv_capture::{CaptureError, LiveCaptureManager};
use lunampv_core::playlist::PlaylistItem;
use lunampv_core::{
    AppSettings, CoreStore, PlaylistState, SettingsPatch, resolve_data_dir_with_profile,
};
use lunampv_mpv::find_existing_libmpv_path;
use lunampv_plugin::{PluginInfo, PluginManager, PluginOrigin, list_local_files};
use lunampv_updater::{
    GITHUB_REPO_WEB_PREFIX, UpdateTarget, detect_install_capability, probe_directory_writable,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zip::write::SimpleFileOptions;

use crate::logging::{
    LOG_ENV_VAR, list_log_files, read_recent_jsonl_logs, redact_json_value, redact_sensitive_text,
};

pub const RUNTIME_STATUS_FILE: &str = "runtime-status.json";
pub const INSTANCE_LOCK_FILE: &str = "instance.lock";
const DEFAULT_TAIL_LINES: usize = 50;

/// Machine-readable error envelope shared across CLI (`--json`) and MCP tool responses.
#[derive(Debug, Clone, Serialize)]
pub struct AppError {
    pub code: &'static str,
    pub message: String,
    pub hint: String,
}

impl AppError {
    pub fn new(code: &'static str, message: impl Into<String>, hint: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            hint: hint.into(),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({ "ok": false, "error": self })
    }
}

pub type AppResult = Result<Value, AppError>;

/// Origin surface recorded on every `target: "audit"` log event.
#[derive(Debug, Clone, Copy)]
pub enum Source {
    Cli,
    #[cfg(feature = "mcp")]
    Mcp,
    #[allow(dead_code)]
    Gui,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cli => "cli",
            #[cfg(feature = "mcp")]
            Self::Mcp => "mcp",
            Self::Gui => "gui",
        }
    }
}

/// Live GUI runtime snapshot written to `<profile>/runtime-status.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeStatusSnapshot {
    pub pid: u32,
    pub window_visible: bool,
    pub tray_ready: bool,
    pub mpv_initialized: bool,
    pub overlay_mode: String,
    pub active_plugins: usize,
    pub last_error: Option<String>,
    pub updated_at: String,
}

pub fn write_runtime_status(profile: &Path, snapshot: &RuntimeStatusSnapshot) {
    let path = profile.join(RUNTIME_STATUS_FILE);
    let _ = lunampv_core::atomic_write_json(&path, snapshot);
}

pub fn remove_runtime_status(profile: &Path) {
    let _ = fs::remove_file(profile.join(RUNTIME_STATUS_FILE));
    let _ = fs::remove_file(profile.join(INSTANCE_LOCK_FILE));
}

pub fn write_instance_lock(profile: &Path) {
    let lock_path = profile.join(INSTANCE_LOCK_FILE);
    let payload = json!({
        "pid": std::process::id(),
        "started_at": Utc::now().to_rfc3339(),
    });
    let _ = lunampv_core::atomic_write_json(&lock_path, &payload);
}

fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let filter = format!("PID eq {pid}");
        let Ok(out) = std::process::Command::new("tasklist")
            .args(["/FI", &filter, "/FO", "CSV", "/NH"])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return false;
        };
        out.status.success()
            && lunampv_updater::parse_tasklist_pid_alive(&String::from_utf8_lossy(&out.stdout), pid)
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        false
    }
}

pub fn read_live_runtime_status(profile: &Path) -> Option<RuntimeStatusSnapshot> {
    let path = profile.join(RUNTIME_STATUS_FILE);
    let raw = fs::read_to_string(path).ok()?;
    let snap: RuntimeStatusSnapshot = serde_json::from_str(&raw).ok()?;
    if is_process_alive(snap.pid) {
        Some(snap)
    } else {
        None
    }
}

// --- Shared CLI (`clap::Args`) + MCP (`Deserialize` + `JsonSchema`) Parameter Structs ---

fn default_tail_lines() -> usize {
    DEFAULT_TAIL_LINES
}

#[derive(Debug, Clone, clap::Args, Deserialize, JsonSchema)]
pub struct TailLogsArgs {
    /// Number of most recent JSONL log entries to return (1-500).
    #[arg(long, default_value_t = DEFAULT_TAIL_LINES)]
    #[serde(default = "default_tail_lines")]
    pub lines: usize,
}

#[derive(Debug, Clone, clap::Args, Deserialize, JsonSchema)]
pub struct DebugBundleArgs {
    /// Output path for the redacted diagnostic ZIP archive.
    #[arg(long)]
    pub out: PathBuf,
}

#[derive(Debug, Clone, Default, clap::Args, Deserialize, JsonSchema)]
pub struct SettingsUpdateArgs {
    /// UI locale preference ("auto", "en", or "zh-CN").
    #[arg(long)]
    pub locale: Option<String>,
    /// UI theme preference ("system", "light", or "dark").
    #[arg(long)]
    pub theme: Option<String>,
    /// Keyboard shortcut preset ("iina" or "potplayer").
    #[arg(long)]
    pub keymap_preset: Option<String>,
    /// Hardware decode preference (e.g. "auto-copy", "videotoolbox-copy", "d3d11va-copy", "no").
    #[arg(long)]
    pub hwdec: Option<String>,
    /// GPU backend preference ("auto", "vulkan", "d3d11").
    #[arg(long)]
    pub gpu_api: Option<String>,
    /// Windows video overlay mode ("single" or "owned").
    #[arg(long)]
    pub overlay_mode: Option<String>,
    /// HUD glass material mode ("css", "native", or "opaque").
    #[arg(long)]
    pub glass_mode: Option<String>,
    /// Enable watch-later resume persistence.
    #[arg(long)]
    pub watch_later_enabled: Option<bool>,
    /// Enable automatic playback of next playlist item on EOF.
    #[arg(long)]
    pub auto_play_next: Option<bool>,
    /// Enable auto-scanning sibling folder episodes when opening local files.
    #[arg(long)]
    pub auto_scan_folder: Option<bool>,
    /// Snap 5s relative seeks and timeline clicks to nearest keyframes for instant seeking.
    #[arg(long)]
    pub keyframe_seek: Option<bool>,
    /// Default volume (0-150).
    #[arg(long)]
    pub volume: Option<f64>,
    /// Default playback speed (0.25-4.0).
    #[arg(long)]
    pub speed: Option<f64>,
    /// Default mute flag.
    #[arg(long)]
    pub muted: Option<bool>,
    /// Preview the settings change without persisting to disk.
    #[arg(long)]
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Default, clap::Args, Deserialize, JsonSchema)]
pub struct HistoryListArgs {
    /// Optional maximum number of recent history items to return (1-50).
    #[arg(long)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Default, clap::Args, Deserialize, JsonSchema)]
pub struct HistoryClearArgs {
    /// Preview how many history entries would be cleared without modifying disk.
    #[arg(long)]
    #[serde(default)]
    pub dry_run: bool,
    /// Explicit confirmation required for destructive history clearing.
    #[arg(long)]
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Clone, clap::Args, Deserialize, JsonSchema)]
pub struct PlaylistAddArgs {
    /// Media file paths or stream URLs to append to the playlist.
    #[arg(required = true)]
    pub paths: Vec<String>,
    /// Preview additions without persisting changes.
    #[arg(long)]
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Default, clap::Args, Deserialize, JsonSchema)]
pub struct PlaylistClearArgs {
    /// Preview how many playlist items would be removed without writing.
    #[arg(long)]
    #[serde(default)]
    pub dry_run: bool,
    /// Explicit confirmation required for destructive playlist clearing.
    #[arg(long)]
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Clone, clap::Args, Deserialize, JsonSchema)]
pub struct PluginToggleArgs {
    /// Target plugin identifier (e.g. "quality-lab", "watch-together", "online-danmaku").
    pub plugin_id: String,
    /// Desired enabled state (`true` or `false`).
    #[arg(long, action = clap::ArgAction::Set)]
    pub enabled: bool,
    /// Preview the state change without writing `plugins-state.json`.
    #[arg(long)]
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, clap::Args, Deserialize, JsonSchema)]
pub struct PluginUninstallArgs {
    /// Identifier of a user-installed plugin to remove.
    pub plugin_id: String,
    /// Preview removal without deleting files.
    #[arg(long)]
    #[serde(default)]
    pub dry_run: bool,
    /// Explicit confirmation required for destructive plugin removal.
    #[arg(long)]
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Clone, Default, clap::Args, Deserialize, JsonSchema)]
pub struct QualityShadersArgs {
    /// Optional shader/VapourSynth directory to inspect (defaults to ~/.config/mpv/shaders).
    #[arg(long)]
    pub dir: Option<String>,
}

/// Core domain facade shared by CLI subcommands and the stdio MCP server.
pub struct AgentCore {
    profile: PathBuf,
    custom_profile: bool,
    store: Arc<CoreStore>,
    plugins: Arc<PluginManager>,
}

impl AgentCore {
    pub fn open(profile_override: Option<&Path>) -> Result<Self, AppError> {
        let custom_profile = profile_override.is_some()
            || std::env::var_os(lunampv_core::PROFILE_ENV_VAR)
                .is_some_and(|v| !v.to_string_lossy().trim().is_empty());
        let profile = resolve_data_dir_with_profile(profile_override);

        fs::create_dir_all(&profile).map_err(|e| {
            AppError::new(
                "PROFILE_UNAVAILABLE",
                format!("cannot create profile directory '{}': {e}", profile.display()),
                "Pass a writable directory via --profile <DIR> or LUNAMPV_PROFILE.",
            )
        })?;

        let store = Arc::new(CoreStore::open(&profile).map_err(|e| {
            AppError::new(
                "STORAGE_UNAVAILABLE",
                format!("failed to open core store: {e}"),
                "Run `lunampv doctor --json` to inspect profile permissions and storage files.",
            )
        })?);

        let bundled_dirs = discover_bundled_plugin_dirs();
        let plugins = Arc::new(
            PluginManager::new(bundled_dirs, profile.clone()).map_err(|e| {
                AppError::new(
                    "PLUGIN_REGISTRY_FAILED",
                    format!("failed to initialize plugin registry: {e}"),
                    "Check plugins-state.json and plugin manifests via `lunampv doctor --json`.",
                )
            })?,
        );

        Ok(Self {
            profile,
            custom_profile,
            store,
            plugins,
        })
    }

    pub fn profile(&self) -> &Path {
        &self.profile
    }

    pub fn log_dir(&self) -> PathBuf {
        self.profile.join("logs")
    }

    /// Read-only self-diagnostics covering profile, storage, logging, plugins, libmpv,
    /// companion tools, relay binary, and self-updater channel.
    pub fn doctor(&self) -> AppResult {
        let mut checks: Vec<Value> = Vec::new();

        let profile_writable = probe_directory_writable(&self.profile);
        checks.push(json!({
            "id": "profile_writable",
            "ok": profile_writable,
            "required": true,
            "detail": redact_sensitive_text(&self.profile.display().to_string()),
            "hint": "Ensure the profile directory exists and is writable, or pass --profile <DIR>.",
        }));

        let log_dir = self.log_dir();
        let _ = fs::create_dir_all(&log_dir);
        let logging_writable = probe_directory_writable(&log_dir);
        checks.push(json!({
            "id": "logging_writable",
            "ok": logging_writable,
            "required": true,
            "detail": redact_sensitive_text(&log_dir.display().to_string()),
            "hint": "Grant write permissions to the profile logs directory.",
        }));

        let corrupt_count = self.store.corrupt_backups().len();
        let storage_ok = self.store.settings().is_ok()
            && self.store.history().is_ok()
            && self.store.playlist().is_ok();
        let storage_detail = if corrupt_count > 0 {
            format!("recovered {corrupt_count} corrupt JSON file(s) to .corrupt.* backup")
        } else {
            "settings.json, history.json, playlist.json readable".to_string()
        };
        checks.push(json!({
            "id": "storage_valid",
            "ok": storage_ok,
            "required": true,
            "detail": storage_detail,
            "hint": "Inspect any *.corrupt.* backup files inside the profile directory.",
        }));

        let plugin_list = self.plugins.list();
        let enabled_plugins = plugin_list.iter().filter(|p| p.enabled).count();
        checks.push(json!({
            "id": "plugins_ready",
            "ok": true,
            "required": true,
            "detail": format!("{} discovered ({} enabled)", plugin_list.len(), enabled_plugins),
            "hint": "Run `lunampv plugins list --json` to inspect plugin manifests and capabilities.",
        }));

        let libmpv_path = find_existing_libmpv_path();
        let libmpv_ok = libmpv_path.is_some();
        checks.push(json!({
            "id": "libmpv_available",
            "ok": libmpv_ok,
            "required": false,
            "detail": libmpv_path
                .as_ref()
                .map(|p| redact_sensitive_text(&p.display().to_string()))
                .unwrap_or_else(|| "libmpv dynamic library not found in standard locations".to_string()),
            "hint": "Bundle libmpv via scripts/build-macos-libmpv.mjs (macOS) or scripts/fetch-win-libmpv.mjs (Windows), or set LUNAMPV_LIBMPV_PATH.",
        }));

        let ffmpeg_ok = is_tool_available("ffmpeg");
        let ytdlp_ok = is_tool_available("yt-dlp");
        checks.push(json!({
            "id": "companion_tools",
            "ok": ffmpeg_ok || ytdlp_ok,
            "required": false,
            "detail": format!(
                "ffmpeg={}, yt-dlp={}",
                if ffmpeg_ok { "present" } else { "missing" },
                if ytdlp_ok { "present" } else { "missing" }
            ),
            "hint": "Install optional ffmpeg (thumbnails) and yt-dlp (online-danmaku stream resolution) into PATH.",
        }));

        let updater_detail = match (std::env::current_exe().ok(), UpdateTarget::current()) {
            (Some(exe), Some(target)) => {
                let cap = detect_install_capability(&exe, target);
                if cap.in_app_update_supported {
                    json!({
                        "ok": true,
                        "detail": format!(
                            "supported ({:?}, requires_elevation={}, repo={})",
                            target, cap.requires_elevation, GITHUB_REPO_WEB_PREFIX
                        ),
                    })
                } else {
                    json!({
                        "ok": false,
                        "detail": cap.reason.unwrap_or_else(|| "in-app update unsupported here".into()),
                    })
                }
            }
            _ => json!({
                "ok": false,
                "detail": "unable to determine target or executable path",
            }),
        };
        checks.push(json!({
            "id": "updater_channel",
            "ok": updater_detail["ok"],
            "required": false,
            "detail": updater_detail["detail"],
            "hint": "On macOS, move LunaMPV.app to /Applications to enable one-click in-app updates.",
        }));

        let relay_path = find_relay_binary();
        checks.push(json!({
            "id": "relay_binary",
            "ok": relay_path.is_some(),
            "required": false,
            "detail": relay_path
                .as_ref()
                .map(|p| redact_sensitive_text(&p.display().to_string()))
                .unwrap_or_else(|| "standalone lunampv-relay not found alongside executable".to_string()),
            "hint": "Download lunampv-relay from GitHub Releases or build with `cargo build --release -p lunampv-relay`.",
        }));

        let capture_cap = LiveCaptureManager::new().capability_status();
        let capture_ok = capture_cap.supported && capture_cap.screen_recording_granted != Some(false);
        let capture_detail = format!(
            "platform={}, supported={}, permission={}, process_audio={}",
            capture_cap.platform,
            capture_cap.supported,
            match capture_cap.screen_recording_granted {
                Some(true) => "granted",
                Some(false) => "not_granted",
                None => "unknown",
            },
            capture_cap.process_audio_supported
        );
        checks.push(json!({
            "id": "screen_capture",
            "ok": capture_ok,
            "required": false,
            "detail": capture_detail,
            "hint": capture_cap.hint.unwrap_or_else(|| {
                "Native window/screen live broadcast is ready for Watch Together.".to_string()
            }),
        }));

        let healthy = checks
            .iter()
            .filter(|c| c["required"] == true)
            .all(|c| c["ok"] == true);

        Ok(json!({
            "healthy": healthy,
            "playback_ready": libmpv_ok,
            "version": env!("CARGO_PKG_VERSION"),
            "profile": redact_sensitive_text(&self.profile.display().to_string()),
            "custom_profile": self.custom_profile,
            "checks": checks,
        }))
    }

    /// Read-only runtime and configuration snapshot (strictly redacted).
    pub fn status(&self) -> AppResult {
        let settings = self.store.settings().map_err(|e| {
            AppError::new(
                "STORAGE_READ_FAILED",
                e.to_string(),
                "Run `lunampv doctor --json` to verify storage health.",
            )
        })?;
        let history = self.store.history().unwrap_or_default();
        let playlist = self.store.playlist().unwrap_or_default();
        let plugins = self.plugins.list();
        let builtin_count = plugins
            .iter()
            .filter(|p| p.origin == PluginOrigin::Builtin)
            .count();
        let enabled_count = plugins.iter().filter(|p| p.enabled).count();
        let live = read_live_runtime_status(&self.profile);
        let libmpv_ready = find_existing_libmpv_path().is_some();

        let runtime_json = match live {
            Some(snap) => json!({
                "gui_running": true,
                "pid": snap.pid,
                "window_visible": snap.window_visible,
                "tray_ready": snap.tray_ready,
                "mpv_initialized": snap.mpv_initialized,
                "overlay_mode": snap.overlay_mode,
                "active_plugins": snap.active_plugins,
                "last_error": snap.last_error.map(|e| redact_sensitive_text(&e)),
                "updated_at": snap.updated_at,
            }),
            None => json!({
                "gui_running": false,
                "window_visible": false,
                "tray_ready": false,
                "mpv_initialized": false,
                "overlay_mode": settings.overlay_mode,
                "active_plugins": enabled_count,
                "last_error": null,
            }),
        };

        Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "profile": redact_sensitive_text(&self.profile.display().to_string()),
            "custom_profile": self.custom_profile,
            "log_dir": redact_sensitive_text(&self.log_dir().display().to_string()),
            "log_env": LOG_ENV_VAR,
            "libmpv_ready": libmpv_ready,
            "config": redact_settings_summary(&settings),
            "runtime": runtime_json,
            "library": {
                "history_count": history.len(),
                "playlist_count": playlist.items.len(),
                "playlist_current_index": playlist.current_index,
                "repeat_mode": playlist.repeat_mode,
            },
            "plugins": {
                "total": plugins.len(),
                "enabled": enabled_count,
                "builtin": builtin_count,
                "user": plugins.len().saturating_sub(builtin_count),
            },
            "relay": {
                "binary_available": find_relay_binary().is_some(),
                "default_bind": "0.0.0.0:8787",
            },
            "capture": LiveCaptureManager::new().capability_status(),
        }))
    }

    /// Returns parsed, redacted recent JSONL log entries.
    pub fn tail_logs(&self, req: &TailLogsArgs) -> AppResult {
        let lines = read_recent_jsonl_logs(&self.log_dir(), req.lines);
        Ok(json!({
            "log_dir": redact_sensitive_text(&self.log_dir().display().to_string()),
            "count": lines.len(),
            "lines": lines,
        }))
    }

    /// Builds a redacted ZIP archive containing logs, redacted settings, doctor, status,
    /// plugin summary, and version metadata for offline debugging.
    pub fn debug_bundle(&self, req: &DebugBundleArgs, source: Source) -> AppResult {
        let out_path = &req.out;
        if out_path.as_os_str().is_empty() {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                "output path --out cannot be empty",
                "Provide a writable destination path such as --out /tmp/lunampv-debug.zip.",
            ));
        }
        if let Some(parent) = out_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|e| {
                AppError::new(
                    "IO_ERROR",
                    format!("cannot create output directory '{}': {e}", parent.display()),
                    "Choose a writable destination path for --out.",
                )
            })?;
        }

        let doctor = self.doctor()?;
        let status = self.status()?;
        let settings = self.get_settings()?;
        let plugins = self.list_plugins()?;
        let version_info = json!({
            "app": "lunampv",
            "version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "generated_at": Utc::now().to_rfc3339(),
        });

        let file = File::create(out_path).map_err(|e| {
            AppError::new(
                "IO_ERROR",
                format!("failed creating debug bundle '{}': {e}", out_path.display()),
                "Verify destination directory permissions and free disk space.",
            )
        })?;
        let mut zip = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

        let write_json_entry =
            |zw: &mut zip::ZipWriter<File>, name: &str, value: &Value| -> Result<(), AppError> {
                zw.start_file(name, opts).map_err(|e| {
                    AppError::new("BUNDLE_FAILED", e.to_string(), "Retry with another --out path.")
                })?;
                let bytes = serde_json::to_vec_pretty(value).unwrap_or_default();
                zw.write_all(&bytes).map_err(|e| {
                    AppError::new("BUNDLE_FAILED", e.to_string(), "Retry with another --out path.")
                })?;
                Ok(())
            };

        write_json_entry(&mut zip, "version.json", &version_info)?;
        write_json_entry(&mut zip, "doctor.json", &doctor)?;
        write_json_entry(&mut zip, "status.json", &status)?;
        write_json_entry(&mut zip, "settings-redacted.json", &settings)?;
        write_json_entry(&mut zip, "plugins-summary.json", &plugins)?;

        let mut included_logs = 0usize;
        for log_file in list_log_files(&self.log_dir()) {
            let Some(name) = log_file.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Ok(raw) = fs::read_to_string(&log_file) else {
                continue;
            };
            let mut redacted_lines = Vec::new();
            for line in raw.lines() {
                if let Ok(parsed) = serde_json::from_str::<Value>(line) {
                    let clean = redact_json_value(parsed);
                    if let Ok(s) = serde_json::to_string(&clean) {
                        redacted_lines.push(s);
                    }
                } else {
                    redacted_lines.push(redact_sensitive_text(line));
                }
            }
            zip.start_file(format!("logs/{name}"), opts).map_err(|e| {
                AppError::new("BUNDLE_FAILED", e.to_string(), "Retry creating the debug bundle.")
            })?;
            zip.write_all(redacted_lines.join("\n").as_bytes())
                .map_err(|e| {
                    AppError::new(
                        "BUNDLE_FAILED",
                        e.to_string(),
                        "Retry creating the debug bundle.",
                    )
                })?;
            included_logs += 1;
        }

        zip.finish().map_err(|e| {
            AppError::new("BUNDLE_FAILED", e.to_string(), "Retry creating the debug bundle.")
        })?;

        let size_bytes = fs::metadata(out_path).map(|m| m.len()).unwrap_or(0);
        tracing::info!(
            target: "audit",
            source = source.as_str(),
            action = "debug_bundle",
            object_id = %redact_sensitive_text(&out_path.display().to_string()),
            included_logs,
            size_bytes,
            "created redacted debug bundle"
        );

        Ok(json!({
            "path": redact_sensitive_text(&out_path.display().to_string()),
            "size_bytes": size_bytes,
            "included_log_files": included_logs,
        }))
    }

    pub fn get_settings(&self) -> AppResult {
        let settings = self.store.settings().map_err(|e| {
            AppError::new("STORAGE_READ_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        Ok(redact_settings_summary(&settings))
    }

    pub fn update_settings(&self, req: &SettingsUpdateArgs, source: Source) -> AppResult {
        if let Some(ref locale) = req.locale
            && !matches!(locale.trim(), "auto" | "en" | "zh-CN")
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                format!("unsupported locale '{locale}'"),
                "Use one of: auto, en, zh-CN.",
            ));
        }
        if let Some(ref theme) = req.theme
            && !matches!(theme.trim(), "system" | "light" | "dark")
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                format!("unsupported theme '{theme}'"),
                "Use one of: system, light, dark.",
            ));
        }
        if let Some(ref preset) = req.keymap_preset
            && !matches!(preset.trim(), "iina" | "potplayer")
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                format!("unsupported keymap_preset '{preset}'"),
                "Use one of: iina, potplayer.",
            ));
        }
        if let Some(ref overlay) = req.overlay_mode
            && !matches!(overlay.trim(), "single" | "owned")
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                format!("unsupported overlay_mode '{overlay}'"),
                "Use one of: single, owned.",
            ));
        }
        if let Some(ref glass) = req.glass_mode
            && !matches!(glass.trim(), "css" | "native" | "opaque")
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                format!("unsupported glass_mode '{glass}'"),
                "Use one of: css, native, opaque.",
            ));
        }
        if let Some(vol) = req.volume
            && (!vol.is_finite() || !(0.0..=150.0).contains(&vol))
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                format!("volume {vol} is out of range 0..=150"),
                "Retry with a volume between 0 and 150.",
            ));
        }
        if let Some(spd) = req.speed
            && (!spd.is_finite() || !(0.25..=4.0).contains(&spd))
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                format!("speed {spd} is out of range 0.25..=4.0"),
                "Retry with a speed between 0.25 and 4.0.",
            ));
        }

        let patch = SettingsPatch {
            locale: req.locale.clone(),
            theme: req.theme.clone(),
            keymap_preset: req.keymap_preset.clone(),
            hwdec: req.hwdec.clone(),
            gpu_api: req.gpu_api.clone(),
            overlay_mode: req.overlay_mode.clone(),
            glass_mode: req.glass_mode.clone(),
            watch_later_enabled: req.watch_later_enabled,
            auto_play_next: req.auto_play_next,
            auto_scan_folder: req.auto_scan_folder,
            keyframe_seek: req.keyframe_seek,
            volume: req.volume,
            speed: req.speed,
            muted: req.muted,
            ..SettingsPatch::default()
        };

        if req.dry_run {
            let mut preview = self.store.settings().map_err(|e| {
                AppError::new("STORAGE_READ_FAILED", e.to_string(), "Run `doctor`.")
            })?;
            preview.apply_patch(patch);
            return Ok(json!({
                "dry_run": true,
                "would_apply": redact_settings_summary(&preview),
            }));
        }

        let updated = self.store.update_settings(patch).map_err(|e| {
            AppError::new("STORAGE_WRITE_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        tracing::info!(
            target: "audit",
            source = source.as_str(),
            action = "update_settings",
            object_id = "settings",
            locale = %updated.locale,
            theme = %updated.theme,
            "updated application settings"
        );
        Ok(json!({
            "updated": true,
            "settings": redact_settings_summary(&updated),
        }))
    }

    pub fn list_history(&self, req: &HistoryListArgs) -> AppResult {
        let mut items = self.store.history().map_err(|e| {
            AppError::new("STORAGE_READ_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        let total = items.len();
        if let Some(limit) = req.limit {
            items.truncate(limit.clamp(1, 50));
        }
        let redacted_items: Vec<Value> = items
            .into_iter()
            .map(|entry| {
                json!({
                    "path": redact_sensitive_text(&entry.path),
                    "title": entry.title,
                    "last_position": entry.last_position,
                    "duration": entry.duration,
                    "updated_at": entry.updated_at,
                })
            })
            .collect();
        Ok(json!({
            "total": total,
            "items": redacted_items,
        }))
    }

    pub fn clear_history(&self, req: &HistoryClearArgs, source: Source) -> AppResult {
        let count = self.store.history().map(|h| h.len()).unwrap_or(0);
        if req.dry_run {
            return Ok(json!({
                "dry_run": true,
                "would_clear_count": count,
            }));
        }
        if !req.confirm {
            return Err(AppError::new(
                "CONFIRMATION_REQUIRED",
                "clearing playback history is destructive and requires explicit confirmation",
                "Re-run with --confirm (or confirm: true in MCP), or pass dry_run: true to preview.",
            ));
        }
        self.store.clear_history().map_err(|e| {
            AppError::new("STORAGE_WRITE_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        tracing::info!(
            target: "audit",
            source = source.as_str(),
            action = "clear_history",
            object_id = "history",
            cleared_count = count,
            "cleared playback history"
        );
        Ok(json!({
            "cleared": true,
            "cleared_count": count,
        }))
    }

    pub fn get_playlist(&self) -> AppResult {
        let state = self.store.playlist().map_err(|e| {
            AppError::new("STORAGE_READ_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        let items: Vec<Value> = state
            .items
            .iter()
            .map(|it| {
                json!({
                    "path": redact_sensitive_text(&it.path),
                    "title": it.title,
                    "duration": it.duration,
                })
            })
            .collect();
        Ok(json!({
            "count": items.len(),
            "current_index": state.current_index,
            "repeat_mode": state.repeat_mode,
            "items": items,
        }))
    }

    pub fn add_playlist(&self, req: &PlaylistAddArgs, source: Source) -> AppResult {
        let cleaned: Vec<String> = req
            .paths
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                "at least one non-empty media path or URL is required",
                "Pass one or more file paths or stream URLs.",
            ));
        }

        let mut state = self.store.playlist().map_err(|e| {
            AppError::new("STORAGE_READ_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        let before = state.items.len();
        for raw in &cleaned {
            let title = Path::new(raw)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(raw.as_str())
                .to_string();
            state.items.push(PlaylistItem {
                path: raw.clone(),
                title,
                duration: None,
            });
        }
        state.sanitize();

        if req.dry_run {
            return Ok(json!({
                "dry_run": true,
                "would_add_count": cleaned.len(),
                "projected_total": state.items.len(),
            }));
        }

        let saved = self.store.set_playlist(state).map_err(|e| {
            AppError::new("STORAGE_WRITE_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        let added = saved.items.len().saturating_sub(before);
        tracing::info!(
            target: "audit",
            source = source.as_str(),
            action = "add_playlist_items",
            object_id = "playlist",
            added_count = added,
            total_count = saved.items.len(),
            "added playlist items"
        );
        Ok(json!({
            "added_count": added,
            "total_count": saved.items.len(),
        }))
    }

    pub fn clear_playlist(&self, req: &PlaylistClearArgs, source: Source) -> AppResult {
        let current = self.store.playlist().unwrap_or_default();
        let count = current.items.len();
        if req.dry_run {
            return Ok(json!({
                "dry_run": true,
                "would_clear_count": count,
            }));
        }
        if !req.confirm {
            return Err(AppError::new(
                "CONFIRMATION_REQUIRED",
                "clearing the playlist is destructive and requires explicit confirmation",
                "Re-run with --confirm (or confirm: true in MCP), or pass dry_run: true to preview.",
            ));
        }
        let empty = PlaylistState {
            items: Vec::new(),
            current_index: None,
            repeat_mode: current.repeat_mode,
        };
        self.store.set_playlist(empty).map_err(|e| {
            AppError::new("STORAGE_WRITE_FAILED", e.to_string(), "Run `doctor`.")
        })?;
        tracing::info!(
            target: "audit",
            source = source.as_str(),
            action = "clear_playlist",
            object_id = "playlist",
            cleared_count = count,
            "cleared playlist"
        );
        Ok(json!({
            "cleared": true,
            "cleared_count": count,
        }))
    }

    pub fn list_plugins(&self) -> AppResult {
        let infos = self.plugins.list();
        let items: Vec<Value> = infos.iter().map(summarize_plugin_info).collect();
        Ok(json!({
            "count": items.len(),
            "plugins": items,
        }))
    }

    pub fn set_plugin_enabled(&self, req: &PluginToggleArgs, source: Source) -> AppResult {
        let existing = self.plugins.get(&req.plugin_id).map_err(|_| {
            AppError::new(
                "NOT_FOUND",
                format!("plugin '{}' not found", req.plugin_id),
                "Run `lunampv plugins list --json` (or MCP `list_plugins`) to inspect valid plugin IDs.",
            )
        })?;

        if req.dry_run {
            return Ok(json!({
                "dry_run": true,
                "plugin_id": existing.manifest.id,
                "current_enabled": existing.enabled,
                "would_set_enabled": req.enabled,
            }));
        }

        let updated = self
            .plugins
            .set_enabled(&req.plugin_id, req.enabled)
            .map_err(|e| AppError::new("PLUGIN_UPDATE_FAILED", e.to_string(), "Run `doctor`."))?;
        tracing::info!(
            target: "audit",
            source = source.as_str(),
            action = "set_plugin_enabled",
            object_id = %updated.manifest.id,
            enabled = updated.enabled,
            "updated plugin enabled state"
        );
        Ok(json!({
            "plugin": summarize_plugin_info(&updated),
        }))
    }

    pub fn uninstall_plugin(&self, req: &PluginUninstallArgs, source: Source) -> AppResult {
        let existing = self.plugins.get(&req.plugin_id).map_err(|_| {
            AppError::new(
                "NOT_FOUND",
                format!("plugin '{}' not found", req.plugin_id),
                "Run `lunampv plugins list --json` to inspect installed plugins.",
            )
        })?;

        if existing.origin == PluginOrigin::Builtin {
            return Err(AppError::new(
                "PERMISSION_DENIED",
                format!("built-in plugin '{}' cannot be uninstalled", req.plugin_id),
                "Disable the built-in plugin instead via `set_plugin_enabled`.",
            ));
        }

        if req.dry_run {
            return Ok(json!({
                "dry_run": true,
                "would_uninstall": existing.manifest.id,
            }));
        }

        if !req.confirm {
            return Err(AppError::new(
                "CONFIRMATION_REQUIRED",
                format!(
                    "uninstalling plugin '{}' is destructive and requires explicit confirmation",
                    req.plugin_id
                ),
                "Re-run with --confirm (or confirm: true in MCP), or pass dry_run: true to preview.",
            ));
        }

        self.plugins
            .uninstall(&req.plugin_id)
            .map_err(|e| AppError::new("PLUGIN_UNINSTALL_FAILED", e.to_string(), "Run `doctor`."))?;
        tracing::info!(
            target: "audit",
            source = source.as_str(),
            action = "uninstall_plugin",
            object_id = %req.plugin_id,
            "uninstalled user plugin"
        );
        Ok(json!({
            "uninstalled": req.plugin_id,
        }))
    }

    pub fn list_quality_shaders(&self, req: &QualityShadersArgs) -> AppResult {
        let dir = req
            .dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("~/.config/mpv/shaders");
        let entries = match list_local_files(dir, None) {
            Ok(list) => list,
            Err(lunampv_plugin::PluginError::Io(e))
                if e.kind() == std::io::ErrorKind::NotFound =>
            {
                Vec::new()
            }
            Err(err) => {
                return Err(AppError::new(
                    "SHADER_LIST_FAILED",
                    err.to_string(),
                    "Pass a valid local shader directory via --dir <DIR>.",
                ));
            }
        };
        let files: Vec<Value> = entries
            .into_iter()
            .map(|e| {
                json!({
                    "name": e.name,
                    "path": redact_sensitive_text(&e.path),
                    "extension": e.extension,
                    "size_bytes": e.size_bytes,
                })
            })
            .collect();
        Ok(json!({
            "dir": redact_sensitive_text(dir),
            "count": files.len(),
            "files": files,
        }))
    }

    pub fn list_capture_sources(&self) -> AppResult {
        let mgr = LiveCaptureManager::new();
        let capability = mgr.capability_status();
        match mgr.list_sources() {
            Ok(sources) => Ok(json!({
                "capability": capability,
                "count": sources.len(),
                "sources": sources,
            })),
            Err(CaptureError::PermissionDenied(msg)) => Err(AppError::new(
                "CAPTURE_PERMISSION_DENIED",
                msg,
                "Grant Screen & System Audio Recording permission to LunaMPV in OS privacy settings.",
            )),
            Err(err) => Err(AppError::new(
                "CAPTURE_SOURCES_FAILED",
                err.to_string(),
                "Run `lunampv doctor --json` to inspect platform screen capture readiness.",
            )),
        }
    }
}

fn summarize_plugin_info(info: &PluginInfo) -> Value {
    json!({
        "id": info.manifest.id,
        "name": info.manifest.name,
        "version": info.manifest.version,
        "origin": info.origin,
        "enabled": info.enabled,
        "slots": info.manifest.slots,
        "capabilities": info.manifest.capabilities,
        "granted_capabilities": info.granted_capabilities,
    })
}

fn redact_settings_summary(settings: &AppSettings) -> Value {
    json!({
        "schema_version": settings.schema_version,
        "locale": settings.locale,
        "theme": settings.theme,
        "keymap_preset": settings.keymap_preset,
        "overlay_mode": settings.overlay_mode,
        "glass_mode": settings.glass_mode,
        "auto_hide_ms": settings.auto_hide_ms,
        "watch_later_enabled": settings.watch_later_enabled,
        "auto_play_next": settings.auto_play_next,
        "auto_scan_folder": settings.auto_scan_folder,
        "keyframe_seek": settings.keyframe_seek,
        "hwdec": settings.hwdec,
        "gpu_api": settings.gpu_api,
        "has_screenshot_dir": settings.screenshot_dir.is_some(),
        "tray_click_action": settings.tray_click_action,
        "volume": settings.volume,
        "speed": settings.speed,
        "muted": settings.muted,
        "custom_mpv_options_count": settings.custom_mpv_options.len(),
        "custom_keymaps_count": settings.custom_keymaps.len(),
    })
}

fn is_tool_available(program: &str) -> bool {
    let resolved = lunampv_plugin::subprocess::resolve_allowed_program(program);
    resolved.is_file()
}

fn find_relay_binary() -> Option<PathBuf> {
    let name = if cfg!(target_os = "windows") {
        "lunampv-relay.exe"
    } else {
        "lunampv-relay"
    };
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join(name);
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

pub fn discover_bundled_plugin_dirs() -> Vec<PathBuf> {
    let mut dirs_out = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        let sibling = exe_dir.join("plugins");
        if sibling.is_dir() && !dirs_out.contains(&sibling) {
            dirs_out.push(sibling);
        }
        let mac_res = exe_dir.join("../Resources/plugins");
        if mac_res.is_dir() && !dirs_out.contains(&mac_res) {
            dirs_out.push(mac_res);
        }
        let mut cursor = Some(exe_dir);
        for _ in 0..5 {
            if let Some(dir) = cursor {
                let candidate = dir.join("plugins");
                if candidate.is_dir() && !dirs_out.contains(&candidate) {
                    dirs_out.push(candidate);
                    break;
                }
                cursor = dir.parent();
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for candidate in [cwd.join("plugins"), cwd.join("../plugins")] {
            if candidate.is_dir() && !dirs_out.contains(&candidate) {
                dirs_out.push(candidate);
            }
        }
    }
    dirs_out
}
