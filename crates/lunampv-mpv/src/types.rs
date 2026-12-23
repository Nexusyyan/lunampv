//! Data models, error types, JSON parsers, and benchmark math for lunampv-mpv.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum MpvError {
    #[error("failed to load libmpv from {path}: {reason}")]
    LibraryLoad { path: String, reason: String },
    #[error("missing libmpv symbol {0}")]
    MissingSymbol(&'static str),
    #[error("libmpv call failed ({code}): {message}")]
    Api { code: i32, message: String },
    #[error("invalid string argument containing interior NUL")]
    InteriorNul,
    #[error("mpv controller is not initialized")]
    NotInitialized,
    #[error("mpv worker thread is not running")]
    WorkerClosed,
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, MpvError>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct MpvInitConfig {
    pub vo: String,
    pub ao: Option<String>,
    #[serde(alias = "gpuApi")]
    pub gpu_api: String,
    #[serde(alias = "gpuContext")]
    pub gpu_context: Option<String>,
    pub hwdec: String,
    #[serde(alias = "shaderCacheDir")]
    pub shader_cache_dir: Option<PathBuf>,
    pub volume: f64,
    pub speed: f64,
    pub mute: bool,
    #[serde(alias = "logFile")]
    pub log_file: Option<String>,
    #[serde(alias = "customMpvOptions")]
    pub custom_mpv_options: Vec<String>,
    #[serde(alias = "initialFile")]
    pub initial_file: Option<String>,
    #[serde(alias = "initialShader")]
    pub initial_shader: Option<String>,
    #[serde(alias = "initialVf")]
    pub initial_vf: Option<String>,
}

impl Default for MpvInitConfig {
    fn default() -> Self {
        Self {
            vo: "gpu-next".to_string(),
            ao: None,
            gpu_api: "auto".to_string(),
            gpu_context: None,
            hwdec: "auto-copy".to_string(),
            shader_cache_dir: None,
            volume: 100.0,
            speed: 1.0,
            mute: false,
            log_file: None,
            custom_mpv_options: Vec::new(),
            initial_file: None,
            initial_shader: None,
            initial_vf: None,
        }
    }
}

impl MpvInitConfig {
    /// Resolve effective (gpu_api, gpu_context) for the target OS.
    pub fn resolved_gpu_backend(&self, os: &str) -> (String, Option<String>) {
        let configured_api = self.gpu_api.trim();
        let configured_ctx = self
            .gpu_context
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        if configured_api.is_empty() || configured_api.eq_ignore_ascii_case("auto") {
            match os {
                "macos" => (
                    "vulkan".to_string(),
                    configured_ctx.or_else(|| Some("macvk".to_string())),
                ),
                "windows" => ("vulkan,d3d11".to_string(), configured_ctx),
                _ => ("vulkan".to_string(), configured_ctx),
            }
        } else if os == "macos" && configured_api.eq_ignore_ascii_case("vulkan") {
            (
                "vulkan".to_string(),
                configured_ctx.or_else(|| Some("macvk".to_string())),
            )
        } else {
            (configured_api.to_string(), configured_ctx)
        }
    }

    /// Resolve effective hwdec setting for the target OS.
    pub fn resolved_hwdec(&self, os: &str) -> String {
        let configured = self.hwdec.trim();
        if configured.is_empty() || configured.eq_ignore_ascii_case("auto-copy") {
            match os {
                "macos" => "videotoolbox-copy".to_string(),
                "windows" => "d3d11va-copy".to_string(),
                _ => "auto-copy".to_string(),
            }
        } else {
            configured.to_string()
        }
    }

    /// Resolve shader cache directory, creating a default location under OS cache dir.
    pub fn resolved_shader_cache_dir(&self) -> PathBuf {
        if let Some(ref dir) = self.shader_cache_dir {
            return dir.clone();
        }
        dirs::cache_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("LunaMPV")
            .join("shader-cache")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MpvInitInfo {
    pub wid: i64,
    pub libmpv_path: String,
    pub api_version: String,
    pub vo: String,
    pub gpu_api: String,
    pub gpu_context: String,
    pub hwdec: String,
    pub shader_cache_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MpvTelemetry {
    pub initialized: bool,
    pub libmpv_path: String,
    pub wid: i64,
    pub current_vo: String,
    pub gpu_context: String,
    pub gpu_api: String,
    pub hwdec_current: String,
    pub video_width: i64,
    pub video_height: i64,
    pub osd_width: i64,
    pub osd_height: i64,
    pub display_fps: f64,
    pub estimated_vf_fps: f64,
    pub vo_drop: i64,
    pub dec_drop: i64,
    pub vo_delayed: i64,
    pub time_pos: f64,
    pub duration: f64,
    pub pause: bool,
    pub volume: f64,
    pub mute: bool,
    pub speed: f64,
    pub filename: String,
    pub media_title: String,
    pub glsl_shaders: String,
    pub vf: String,
    pub sub_delay: f64,
    pub sub_scale: f64,
    pub eof_reached: bool,
    pub idle_active: bool,
    pub path: String,
    #[serde(default)]
    pub captured_at_ms: i64,
    pub last_error: Option<String>,
}

impl Default for MpvTelemetry {
    fn default() -> Self {
        Self {
            initialized: false,
            libmpv_path: String::new(),
            wid: 0,
            current_vo: String::new(),
            gpu_context: String::new(),
            gpu_api: String::new(),
            hwdec_current: String::new(),
            video_width: 0,
            video_height: 0,
            osd_width: 0,
            osd_height: 0,
            display_fps: 0.0,
            estimated_vf_fps: 0.0,
            vo_drop: 0,
            dec_drop: 0,
            vo_delayed: 0,
            time_pos: 0.0,
            duration: 0.0,
            pause: false,
            volume: 100.0,
            mute: false,
            speed: 1.0,
            filename: String::new(),
            media_title: String::new(),
            glsl_shaders: String::new(),
            vf: String::new(),
            sub_delay: 0.0,
            sub_scale: 1.0,
            eof_reached: false,
            idle_active: true,
            path: String::new(),
            captured_at_ms: 0,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MpvMediaStats {
    pub file_format: String,
    pub file_size: i64,
    pub video_codec: String,
    pub video_format: String,
    pub video_pixel_format: String,
    pub video_width: i64,
    pub video_height: i64,
    pub osd_width: i64,
    pub osd_height: i64,
    pub container_fps: f64,
    pub estimated_vf_fps: f64,
    pub display_fps: f64,
    pub video_bitrate: f64,
    pub colormatrix: String,
    pub primaries: String,
    pub gamma: String,
    pub sig_peak: f64,
    pub audio_codec: String,
    pub audio_channels: i64,
    pub audio_sample_rate: i64,
    pub audio_format: String,
    pub audio_bitrate: f64,
    pub current_vo: String,
    pub gpu_api: String,
    pub gpu_context: String,
    pub hwdec_current: String,
    pub video_sync: String,
    pub avsync: f64,
    pub vo_drop: i64,
    pub dec_drop: i64,
    pub vo_delayed: i64,
    pub mistimed_frames: i64,
    pub cache_duration: f64,
    pub cache_fw_bytes: i64,
    pub cache_buffering_state: i64,
    pub paused_for_cache: bool,
    pub glsl_shaders: String,
    pub vf: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrackInfo {
    pub id: i64,
    #[serde(rename = "type", alias = "track_type")]
    pub track_type: String,
    pub title: Option<String>,
    pub lang: Option<String>,
    pub codec: Option<String>,
    pub selected: bool,
    pub external: bool,
    pub default: bool,
    pub forced: bool,
    pub demux_w: Option<i64>,
    pub demux_h: Option<i64>,
    pub demux_fps: Option<f64>,
    pub audio_channels: Option<i64>,
    pub sample_rate: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChapterInfo {
    pub index: usize,
    pub title: String,
    pub time: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BenchmarkReport {
    pub label: String,
    pub platform: String,
    pub duration_secs: u64,
    pub warmup_secs: u64,
    pub sample_count: usize,
    pub current_vo: String,
    pub gpu_context: String,
    pub gpu_api: String,
    pub hwdec_current: String,
    pub video_width: i64,
    pub video_height: i64,
    pub osd_width: i64,
    pub osd_height: i64,
    pub display_fps: f64,
    pub avg_vf_fps: f64,
    pub min_vf_fps: f64,
    pub max_vf_fps: f64,
    pub vo_drop_delta: i64,
    pub dec_drop_delta: i64,
    pub vo_delayed_delta: i64,
    pub total_vo_drop_end: i64,
    pub total_dec_drop_end: i64,
    pub glsl_shaders: String,
    pub vf: String,
    pub pass_zero_drops: bool,
}

#[derive(Debug, Clone)]
pub struct BenchmarkAccumulator {
    pub start_vo_drop: i64,
    pub start_dec_drop: i64,
    pub start_vo_delayed: i64,
    pub vf_fps_samples: Vec<f64>,
    pub latest: MpvTelemetry,
}

impl BenchmarkAccumulator {
    pub fn begin(initial: MpvTelemetry) -> Self {
        Self {
            start_vo_drop: initial.vo_drop,
            start_dec_drop: initial.dec_drop,
            start_vo_delayed: initial.vo_delayed,
            vf_fps_samples: Vec::new(),
            latest: initial,
        }
    }

    pub fn push(&mut self, sample: MpvTelemetry) {
        if sample.estimated_vf_fps.is_finite() && sample.estimated_vf_fps > 0.0 {
            self.vf_fps_samples.push(sample.estimated_vf_fps);
        }
        self.latest = sample;
    }

    pub fn finalize(self, label: String, duration_secs: u64, warmup_secs: u64) -> BenchmarkReport {
        let sample_count = self.vf_fps_samples.len();
        let (avg_vf_fps, min_vf_fps, max_vf_fps) = if sample_count == 0 {
            (0.0, 0.0, 0.0)
        } else {
            let sum: f64 = self.vf_fps_samples.iter().sum();
            let min = self
                .vf_fps_samples
                .iter()
                .copied()
                .fold(f64::INFINITY, f64::min);
            let max = self
                .vf_fps_samples
                .iter()
                .copied()
                .fold(f64::NEG_INFINITY, f64::max);
            (sum / sample_count as f64, min, max)
        };

        let vo_drop_delta = (self.latest.vo_drop - self.start_vo_drop).max(0);
        let dec_drop_delta = (self.latest.dec_drop - self.start_dec_drop).max(0);
        let vo_delayed_delta = (self.latest.vo_delayed - self.start_vo_delayed).max(0);

        BenchmarkReport {
            label,
            platform: std::env::consts::OS.to_string(),
            duration_secs,
            warmup_secs,
            sample_count,
            current_vo: self.latest.current_vo,
            gpu_context: self.latest.gpu_context,
            gpu_api: self.latest.gpu_api,
            hwdec_current: self.latest.hwdec_current,
            video_width: self.latest.video_width,
            video_height: self.latest.video_height,
            osd_width: self.latest.osd_width,
            osd_height: self.latest.osd_height,
            display_fps: self.latest.display_fps,
            avg_vf_fps,
            min_vf_fps,
            max_vf_fps,
            vo_drop_delta,
            dec_drop_delta,
            vo_delayed_delta,
            total_vo_drop_end: self.latest.vo_drop,
            total_dec_drop_end: self.latest.dec_drop,
            glsl_shaders: self.latest.glsl_shaders,
            vf: self.latest.vf,
            pass_zero_drops: vo_drop_delta == 0 && dec_drop_delta == 0,
        }
    }
}

/// Parse mpv's `track-list` JSON property (either JSON array or JSON-encoded string).
pub fn parse_track_list(value: &Value) -> Result<Vec<TrackInfo>> {
    let owned_array;
    let items = match value {
        Value::Array(arr) => arr.as_slice(),
        Value::String(text) if !text.trim().is_empty() => {
            let parsed: Value = serde_json::from_str(text).map_err(|err| {
                MpvError::InvalidArgument(format!("invalid track-list JSON: {err}"))
            })?;
            match parsed {
                Value::Array(arr) => {
                    owned_array = arr;
                    owned_array.as_slice()
                }
                _ => return Ok(Vec::new()),
            }
        }
        _ => return Ok(Vec::new()),
    };

    let mut out = Vec::with_capacity(items.len());
    for entry in items {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_i64) else {
            continue;
        };
        let track_type = obj
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();

        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let lang = obj
            .get("lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let codec = obj
            .get("codec")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let selected = obj
            .get("selected")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let external = obj
            .get("external")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let default = obj.get("default").and_then(Value::as_bool).unwrap_or(false);
        let forced = obj.get("forced").and_then(Value::as_bool).unwrap_or(false);
        let demux_w = obj.get("demux-w").and_then(Value::as_i64);
        let demux_h = obj.get("demux-h").and_then(Value::as_i64);
        let demux_fps = obj
            .get("demux-fps")
            .and_then(Value::as_f64)
            .filter(|f| f.is_finite());
        let audio_channels = obj.get("demux-channel-count").and_then(Value::as_i64);
        let sample_rate = obj.get("demux-samplerate").and_then(Value::as_i64);

        out.push(TrackInfo {
            id,
            track_type,
            title,
            lang,
            codec,
            selected,
            external,
            default,
            forced,
            demux_w,
            demux_h,
            demux_fps,
            audio_channels,
            sample_rate,
        });
    }

    Ok(out)
}

/// Parse mpv's `chapter-list` JSON property (either JSON array or JSON-encoded string).
pub fn parse_chapter_list(value: &Value) -> Result<Vec<ChapterInfo>> {
    let owned_array;
    let items = match value {
        Value::Array(arr) => arr.as_slice(),
        Value::String(text) if !text.trim().is_empty() => {
            let parsed: Value = serde_json::from_str(text).map_err(|err| {
                MpvError::InvalidArgument(format!("invalid chapter-list JSON: {err}"))
            })?;
            match parsed {
                Value::Array(arr) => {
                    owned_array = arr;
                    owned_array.as_slice()
                }
                _ => return Ok(Vec::new()),
            }
        }
        _ => return Ok(Vec::new()),
    };

    let mut out = Vec::with_capacity(items.len());
    for (index, entry) in items.iter().enumerate() {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let time = obj
            .get("time")
            .and_then(Value::as_f64)
            .filter(|t| t.is_finite() && *t >= 0.0)
            .unwrap_or(0.0);
        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("Chapter {}", index + 1));

        out.push(ChapterInfo { index, title, time });
    }

    Ok(out)
}

/// Format a list of GLSL shader paths using the platform list separator (`:` on Unix, `;` on Windows).
pub fn format_shader_list(paths: &[String]) -> String {
    let sep = if cfg!(windows) { ';' } else { ':' };
    format_shader_list_with_sep(paths, sep)
}

/// Format a list of GLSL shader paths with an explicit separator character.
pub fn format_shader_list_with_sep(paths: &[String], sep: char) -> String {
    let cleaned: Vec<&str> = paths
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    cleaned.join(&sep.to_string())
}

/// Convert HTTP header map into sorted `"Name: Value"` lines suitable for mpv `http-header-fields`.
pub fn format_http_headers(headers: &HashMap<String, String>) -> Vec<String> {
    let mut pairs: Vec<(&String, &String)> = headers.iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));

    pairs
        .into_iter()
        .filter_map(|(k, v)| {
            let clean_k = k.replace(['\r', '\n'], "").trim().to_string();
            let clean_v = v.replace(['\r', '\n'], "").trim().to_string();
            if clean_k.is_empty() {
                None
            } else {
                Some(format!("{clean_k}: {clean_v}"))
            }
        })
        .collect()
}

/// Convert non-standard HTTP headers into sorted `"Name: Value"` lines for mpv `http-header-fields`,
/// omitting `User-Agent` and `Referer`/`Referrer` because libmpv emits those from dedicated properties.
pub fn format_extra_http_headers(headers: &HashMap<String, String>) -> Vec<String> {
    let mut pairs: Vec<(&String, &String)> = headers.iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));

    pairs
        .into_iter()
        .filter_map(|(k, v)| {
            let clean_k = k.replace(['\r', '\n'], "").trim().to_string();
            let clean_v = v.replace(['\r', '\n'], "").trim().to_string();
            if clean_k.is_empty()
                || clean_k.eq_ignore_ascii_case("user-agent")
                || clean_k.eq_ignore_ascii_case("referer")
                || clean_k.eq_ignore_ascii_case("referrer")
            {
                None
            } else {
                Some(format!("{clean_k}: {clean_v}"))
            }
        })
        .collect()
}

/// Parse a user-supplied mpv option string (`"--deband=yes"`, `"deband=yes"`, or `"deband"`).
pub fn parse_custom_option(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim().trim_start_matches("--").trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    if let Some((key, val)) = trimmed.split_once('=') {
        let k = key.trim();
        if k.is_empty() {
            None
        } else {
            Some((k.to_string(), val.trim().to_string()))
        }
    } else {
        Some((trimmed.to_string(), "yes".to_string()))
    }
}

/// Validate screenshot mode supported by mpv `screenshot-to-file`.
pub fn validate_screenshot_mode(mode: &str) -> Result<&'static str> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "" | "subtitles" => Ok("subtitles"),
        "video" => Ok("video"),
        "window" => Ok("window"),
        other => Err(MpvError::InvalidArgument(format!(
            "unsupported screenshot mode: {other}"
        ))),
    }
}
