//! Application settings model, partial patch merging, and platform defaults.

use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

pub const SETTINGS_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_AUTO_HIDE_MS: u64 = 2400;
pub const MIN_AUTO_HIDE_MS: u64 = 500;
pub const MAX_AUTO_HIDE_MS: u64 = 30_000;
pub const DEFAULT_VOLUME: f64 = 100.0;
pub const MAX_VOLUME: f64 = 150.0;
pub const DEFAULT_SPEED: f64 = 1.0;
pub const MIN_SPEED: f64 = 0.25;
pub const MAX_SPEED: f64 = 4.0;
pub const MIN_WINDOW_WIDTH: u32 = 680;
pub const MAX_WINDOW_WIDTH: u32 = 7680;
pub const MIN_WINDOW_HEIGHT: u32 = 420;
pub const MAX_WINDOW_HEIGHT: u32 = 4320;

fn default_schema_version() -> u32 {
    SETTINGS_SCHEMA_VERSION
}

fn default_locale() -> String {
    "auto".to_string()
}

fn default_theme() -> String {
    "system".to_string()
}

fn default_keymap_preset() -> String {
    "iina".to_string()
}

fn default_overlay_mode() -> String {
    "single".to_string()
}

fn default_glass_mode() -> String {
    "css".to_string()
}

fn default_auto_hide_ms() -> u64 {
    DEFAULT_AUTO_HIDE_MS
}

fn default_true() -> bool {
    true
}

fn default_hwdec() -> String {
    "auto-copy".to_string()
}

fn default_gpu_api() -> String {
    "auto".to_string()
}

fn default_tray_click_action() -> String {
    "popover".to_string()
}

fn default_volume() -> f64 {
    DEFAULT_VOLUME
}

fn default_speed() -> f64 {
    DEFAULT_SPEED
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    #[serde(default = "default_schema_version", alias = "schemaVersion")]
    pub schema_version: u32,
    #[serde(default = "default_locale")]
    pub locale: String,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_keymap_preset", alias = "keymapPreset")]
    pub keymap_preset: String,
    #[serde(default = "default_overlay_mode", alias = "overlayMode")]
    pub overlay_mode: String,
    #[serde(default = "default_glass_mode", alias = "glassMode")]
    pub glass_mode: String,
    #[serde(default = "default_auto_hide_ms", alias = "autoHideMs")]
    pub auto_hide_ms: u64,
    #[serde(default = "default_true", alias = "watchLaterEnabled")]
    pub watch_later_enabled: bool,
    #[serde(default = "default_true", alias = "autoPlayNext")]
    pub auto_play_next: bool,
    #[serde(default = "default_true", alias = "autoScanFolder")]
    pub auto_scan_folder: bool,
    #[serde(default = "default_true", alias = "keyframeSeek")]
    pub keyframe_seek: bool,
    #[serde(default = "default_hwdec")]
    pub hwdec: String,
    #[serde(default = "default_gpu_api", alias = "gpuApi")]
    pub gpu_api: String,
    #[serde(default, alias = "screenshotDir")]
    pub screenshot_dir: Option<String>,
    #[serde(default = "default_tray_click_action", alias = "trayClickAction")]
    pub tray_click_action: String,
    #[serde(default = "default_volume")]
    pub volume: f64,
    #[serde(default = "default_speed")]
    pub speed: f64,
    #[serde(default)]
    pub muted: bool,
    /// Deprecated: retained only for backwards-compatible deserialization of legacy settings.json.
    #[serde(default, alias = "updateProxyEnabled")]
    pub update_proxy_enabled: bool,
    #[serde(default, alias = "customMpvOptions")]
    pub custom_mpv_options: Vec<String>,
    #[serde(default, alias = "customKeymaps")]
    pub custom_keymaps: BTreeMap<String, String>,
    #[serde(default, alias = "windowX")]
    pub window_x: Option<i32>,
    #[serde(default, alias = "windowY")]
    pub window_y: Option<i32>,
    #[serde(default, alias = "windowWidth")]
    pub window_width: Option<u32>,
    #[serde(default, alias = "windowHeight")]
    pub window_height: Option<u32>,
    #[serde(default, alias = "windowMaximized")]
    pub window_maximized: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            locale: default_locale(),
            theme: default_theme(),
            keymap_preset: default_keymap_preset(),
            overlay_mode: default_overlay_mode(),
            glass_mode: default_glass_mode(),
            auto_hide_ms: DEFAULT_AUTO_HIDE_MS,
            watch_later_enabled: true,
            auto_play_next: true,
            auto_scan_folder: true,
            keyframe_seek: true,
            hwdec: default_hwdec(),
            gpu_api: default_gpu_api(),
            screenshot_dir: None,
            tray_click_action: default_tray_click_action(),
            volume: DEFAULT_VOLUME,
            speed: DEFAULT_SPEED,
            muted: false,
            update_proxy_enabled: false,
            custom_mpv_options: Vec::new(),
            custom_keymaps: BTreeMap::new(),
            window_x: None,
            window_y: None,
            window_width: None,
            window_height: None,
            window_maximized: false,
        }
    }
}

fn deserialize_nullable_option<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SettingsPatch {
    pub locale: Option<String>,
    pub theme: Option<String>,
    #[serde(alias = "keymapPreset")]
    pub keymap_preset: Option<String>,
    #[serde(alias = "overlayMode")]
    pub overlay_mode: Option<String>,
    #[serde(alias = "glassMode")]
    pub glass_mode: Option<String>,
    #[serde(alias = "autoHideMs")]
    pub auto_hide_ms: Option<u64>,
    #[serde(alias = "watchLaterEnabled")]
    pub watch_later_enabled: Option<bool>,
    #[serde(alias = "autoPlayNext")]
    pub auto_play_next: Option<bool>,
    #[serde(alias = "autoScanFolder")]
    pub auto_scan_folder: Option<bool>,
    #[serde(alias = "keyframeSeek")]
    pub keyframe_seek: Option<bool>,
    pub hwdec: Option<String>,
    #[serde(alias = "gpuApi")]
    pub gpu_api: Option<String>,
    #[serde(
        default,
        alias = "screenshotDir",
        deserialize_with = "deserialize_nullable_option"
    )]
    pub screenshot_dir: Option<Option<String>>,
    #[serde(alias = "trayClickAction")]
    pub tray_click_action: Option<String>,
    pub volume: Option<f64>,
    pub speed: Option<f64>,
    pub muted: Option<bool>,
    #[serde(alias = "updateProxyEnabled")]
    pub update_proxy_enabled: Option<bool>,
    #[serde(alias = "customMpvOptions")]
    pub custom_mpv_options: Option<Vec<String>>,
    #[serde(alias = "customKeymaps")]
    pub custom_keymaps: Option<BTreeMap<String, String>>,
    #[serde(alias = "windowX")]
    pub window_x: Option<i32>,
    #[serde(alias = "windowY")]
    pub window_y: Option<i32>,
    #[serde(alias = "windowWidth")]
    pub window_width: Option<u32>,
    #[serde(alias = "windowHeight")]
    pub window_height: Option<u32>,
    #[serde(alias = "windowMaximized")]
    pub window_maximized: Option<bool>,
}

impl AppSettings {
    /// Merge a partial patch into this settings struct and normalize all fields.
    pub fn apply_patch(&mut self, patch: SettingsPatch) {
        if let Some(v) = patch.locale {
            self.locale = v;
        }
        if let Some(v) = patch.theme {
            self.theme = v;
        }
        if let Some(v) = patch.keymap_preset {
            self.keymap_preset = v;
        }
        if let Some(v) = patch.overlay_mode {
            self.overlay_mode = v;
        }
        if let Some(v) = patch.glass_mode {
            self.glass_mode = v;
        }
        if let Some(v) = patch.auto_hide_ms {
            self.auto_hide_ms = v;
        }
        if let Some(v) = patch.watch_later_enabled {
            self.watch_later_enabled = v;
        }
        if let Some(v) = patch.auto_play_next {
            self.auto_play_next = v;
        }
        if let Some(v) = patch.auto_scan_folder {
            self.auto_scan_folder = v;
        }
        if let Some(v) = patch.keyframe_seek {
            self.keyframe_seek = v;
        }
        if let Some(v) = patch.hwdec {
            self.hwdec = v;
        }
        if let Some(v) = patch.gpu_api {
            self.gpu_api = v;
        }
        if let Some(v) = patch.screenshot_dir {
            self.screenshot_dir = v;
        }
        if let Some(v) = patch.tray_click_action {
            self.tray_click_action = v;
        }
        if let Some(v) = patch.volume {
            self.volume = v;
        }
        if let Some(v) = patch.speed {
            self.speed = v;
        }
        if let Some(v) = patch.muted {
            self.muted = v;
        }
        if let Some(v) = patch.update_proxy_enabled {
            self.update_proxy_enabled = v;
        }
        if let Some(v) = patch.custom_mpv_options {
            self.custom_mpv_options = v;
        }
        if let Some(v) = patch.custom_keymaps {
            self.custom_keymaps = v;
        }
        if let Some(v) = patch.window_x {
            self.window_x = Some(v);
        }
        if let Some(v) = patch.window_y {
            self.window_y = Some(v);
        }
        if let Some(v) = patch.window_width {
            self.window_width = Some(v);
        }
        if let Some(v) = patch.window_height {
            self.window_height = Some(v);
        }
        if let Some(v) = patch.window_maximized {
            self.window_maximized = v;
        }
        self.sanitize();
    }

    /// Normalize enums, clamp numeric bounds, and migrate older schema versions.
    pub fn sanitize(&mut self) {
        self.schema_version = SETTINGS_SCHEMA_VERSION;

        self.locale = match self.locale.trim() {
            "en" | "en-US" => "en".to_string(),
            "zh-CN" | "zh" | "zh-Hans" => "zh-CN".to_string(),
            _ => "auto".to_string(),
        };

        self.theme = match self.theme.trim().to_ascii_lowercase().as_str() {
            "light" => "light".to_string(),
            "dark" => "dark".to_string(),
            _ => "system".to_string(),
        };

        self.keymap_preset = match self.keymap_preset.trim().to_ascii_lowercase().as_str() {
            "potplayer" => "potplayer".to_string(),
            _ => "iina".to_string(),
        };

        self.overlay_mode = match self.overlay_mode.trim().to_ascii_lowercase().as_str() {
            "owned" => "owned".to_string(),
            _ => "single".to_string(),
        };

        self.glass_mode = match self.glass_mode.trim().to_ascii_lowercase().as_str() {
            "native" => "native".to_string(),
            "opaque" => "opaque".to_string(),
            _ => "css".to_string(),
        };

        self.auto_hide_ms = self.auto_hide_ms.clamp(MIN_AUTO_HIDE_MS, MAX_AUTO_HIDE_MS);

        let hwdec_trimmed = self.hwdec.trim();
        self.hwdec = if hwdec_trimmed.is_empty() {
            default_hwdec()
        } else {
            hwdec_trimmed.to_string()
        };

        let gpu_api_trimmed = self.gpu_api.trim();
        self.gpu_api = if gpu_api_trimmed.is_empty() {
            default_gpu_api()
        } else {
            gpu_api_trimmed.to_string()
        };

        self.screenshot_dir = self
            .screenshot_dir
            .take()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        self.tray_click_action = match self.tray_click_action.trim().to_ascii_lowercase().as_str() {
            "window" => "window".to_string(),
            _ => "popover".to_string(),
        };

        if !self.volume.is_finite() {
            self.volume = DEFAULT_VOLUME;
        } else {
            self.volume = self.volume.clamp(0.0, MAX_VOLUME);
        }

        if !self.speed.is_finite() {
            self.speed = DEFAULT_SPEED;
        } else {
            self.speed = self.speed.clamp(MIN_SPEED, MAX_SPEED);
        }

        self.custom_mpv_options = self
            .custom_mpv_options
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        self.custom_keymaps = self
            .custom_keymaps
            .iter()
            .filter_map(|(k, v)| {
                let ck = k.trim();
                let cv = v.trim();
                // Allow empty string "" as an explicit "unbound" sentinel when a default
                // preset binding is reassigned to another action.
                if ck.is_empty()
                    || ck.len() > 64
                    || cv.len() > 64
                    || ck.chars().any(char::is_control)
                    || cv.chars().any(char::is_control)
                {
                    None
                } else {
                    Some((ck.to_string(), cv.to_string()))
                }
            })
            .take(128)
            .collect();

        self.window_width = self
            .window_width
            .map(|w| w.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH));
        self.window_height = self
            .window_height
            .map(|h| h.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT));
    }

    /// Resolve effective platform-aware hwdec string for libmpv initialization.
    pub fn effective_hwdec(&self) -> String {
        resolve_platform_hwdec(&self.hwdec, std::env::consts::OS)
    }

    /// Resolve effective platform-aware (gpu_api, gpu_context) pair for libmpv.
    pub fn effective_gpu_backend(&self) -> (String, Option<String>) {
        resolve_platform_gpu_backend(&self.gpu_api, std::env::consts::OS)
    }
}

pub fn resolve_platform_hwdec(configured: &str, os: &str) -> String {
    let trimmed = configured.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto-copy") {
        match os {
            "macos" => "videotoolbox-copy".to_string(),
            "windows" => "d3d11va-copy".to_string(),
            _ => "auto-copy".to_string(),
        }
    } else {
        trimmed.to_string()
    }
}

pub fn resolve_platform_gpu_backend(configured: &str, os: &str) -> (String, Option<String>) {
    let trimmed = configured.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
        match os {
            "macos" => ("vulkan".to_string(), Some("macvk".to_string())),
            "windows" => ("vulkan,d3d11".to_string(), None),
            _ => ("vulkan".to_string(), None),
        }
    } else if os == "macos" && trimmed.eq_ignore_ascii_case("vulkan") {
        ("vulkan".to_string(), Some("macvk".to_string()))
    } else {
        (trimmed.to_string(), None)
    }
}
