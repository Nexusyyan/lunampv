use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Errors returned by native capture, hardware encoding, and live HTTP-MKV broadcasting.
#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("capture is not supported on this platform: {0}")]
    Unsupported(String),
    #[error("invalid capture configuration: {0}")]
    InvalidConfig(String),
    #[error("capture source not found: {0}")]
    SourceNotFound(String),
    #[error("screen recording permission denied: {0}")]
    PermissionDenied(String),
    #[error("capture backend error: {0}")]
    Capture(String),
    #[error("video encoder error: {0}")]
    Encoder(String),
    #[error("audio capture error: {0}")]
    Audio(String),
    #[error("live broadcast server error: {0}")]
    Server(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

pub type CaptureResult<T> = Result<T, CaptureError>;

/// Whether a shareable source represents an individual application window or an entire display.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaptureSourceKind {
    Window,
    Display,
}

/// Audio capture isolation strategy for a live broadcast session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaptureAudioMode {
    /// Capture only the selected window's owning application/process tree (prevents voice-call echo).
    #[default]
    Process,
    /// Capture all desktop system playback audio (excluding LunaMPV itself when supported).
    System,
    /// Video-only stream without an audio track.
    None,
}

/// Shareable window or display discovered on the local host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureSource {
    pub id: String,
    pub kind: CaptureSourceKind,
    pub title: String,
    pub app_name: String,
    pub pid: u32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

/// Configuration requested when starting a Watch Together live window/screen broadcast.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveShareConfig {
    pub source_id: String,
    /// Maximum vertical resolution in pixels (`0` keeps native capture resolution, capped at 2160p).
    #[serde(default = "default_max_height")]
    pub max_height: u32,
    #[serde(default = "default_fps")]
    pub fps: u16,
    #[serde(default = "default_bitrate_kbps")]
    pub bitrate_kbps: u32,
    #[serde(default)]
    pub audio_mode: CaptureAudioMode,
    #[serde(default)]
    pub bind_addr: Option<String>,
}

const fn default_max_height() -> u32 {
    1080
}

const fn default_fps() -> u16 {
    60
}

const fn default_bitrate_kbps() -> u32 {
    12_000
}

impl LiveShareConfig {
    pub fn normalized(&self) -> CaptureResult<Self> {
        let source_id = self.source_id.trim().to_string();
        if source_id.is_empty() {
            return Err(CaptureError::InvalidConfig(
                "source_id cannot be empty".to_string(),
            ));
        }
        let max_height = if self.max_height == 0 {
            0
        } else {
            self.max_height.clamp(360, 2160)
        };
        let fps = self.fps.clamp(15, 60);
        let bitrate_kbps = self.bitrate_kbps.clamp(2_000, 30_000);
        let bind_addr = self
            .bind_addr
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        Ok(Self {
            source_id,
            max_height,
            fps,
            bitrate_kbps,
            audio_mode: self.audio_mode,
            bind_addr,
        })
    }
}

/// Live telemetry and connection URLs for an active screen/window broadcast session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveShareStatus {
    pub share_id: String,
    pub plugin_id: String,
    pub source_id: String,
    pub source_kind: CaptureSourceKind,
    pub source_title: String,
    pub app_name: String,
    pub urls: Vec<String>,
    pub local_url: String,
    pub port: u16,
    pub width: u32,
    pub height: u32,
    pub fps: u16,
    pub bitrate_kbps: u32,
    pub encoder: String,
    pub audio_mode: CaptureAudioMode,
    pub clients: usize,
    pub frames_encoded: u64,
    pub started_at_ms: i64,
}

/// Host platform screen capture readiness reported in `doctor --json` and Settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureCapabilityStatus {
    pub supported: bool,
    pub platform: String,
    pub screen_recording_granted: Option<bool>,
    pub process_audio_supported: bool,
    pub hint: Option<String>,
}

/// Compute even-aligned output dimensions clamped to `max_height` (or 2160p when `max_height == 0`)
/// while preserving aspect ratio.
pub fn compute_scaled_dimensions(src_w: u32, src_h: u32, max_height: u32) -> (u32, u32) {
    let w = src_w.max(16);
    let h = src_h.max(16);
    let cap_h = if max_height == 0 {
        2160
    } else {
        max_height.clamp(360, 2160)
    };
    let cap_w = (cap_h.saturating_mul(16) / 9).max(3840.min(cap_h * 2));

    let mut out_w = w;
    let mut out_h = h;
    if out_h > cap_h || out_w > cap_w {
        let scale_h = f64::from(cap_h) / f64::from(out_h);
        let scale_w = f64::from(cap_w) / f64::from(out_w);
        let scale = scale_h.min(scale_w);
        out_w = ((f64::from(out_w) * scale).round() as u32).max(16);
        out_h = ((f64::from(out_h) * scale).round() as u32).max(16);
    }

    // Align to even dimensions required by NV12 / H.264 4:2:0 hardware encoders.
    let even_w = (out_w & !1).max(16);
    let even_h = (out_h & !1).max(16);
    (even_w, even_h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scales_dimensions_preserving_aspect_and_even_alignment() {
        assert_eq!(compute_scaled_dimensions(2560, 1440, 1080), (1920, 1080));
        assert_eq!(compute_scaled_dimensions(3840, 2160, 1080), (1920, 1080));
        assert_eq!(compute_scaled_dimensions(1920, 1080, 1080), (1920, 1080));
        assert_eq!(compute_scaled_dimensions(1281, 721, 1080), (1280, 720));
        assert_eq!(compute_scaled_dimensions(2940, 1912, 1080), (1660, 1080));
        assert_eq!(compute_scaled_dimensions(2560, 1440, 0), (2560, 1440));
    }

    #[test]
    fn normalizes_live_share_config_bounds() {
        let cfg = LiveShareConfig {
            source_id: " window:42 ".to_string(),
            max_height: 1080,
            fps: 120,
            bitrate_kbps: 100_000,
            audio_mode: CaptureAudioMode::Process,
            bind_addr: Some("  ".to_string()),
        }
        .normalized()
        .expect("normalized");
        assert_eq!(cfg.source_id, "window:42");
        assert_eq!(cfg.fps, 60);
        assert_eq!(cfg.bitrate_kbps, 30_000);
        assert_eq!(cfg.bind_addr, None);
    }
}
