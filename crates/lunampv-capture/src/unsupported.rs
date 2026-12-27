use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64};

use crate::live_http::LiveBroadcastSender;
use crate::types::{
    CaptureAudioMode, CaptureCapabilityStatus, CaptureError, CaptureResult, CaptureSource,
    LiveShareConfig,
};

pub struct ActivePlatformCapture;

impl ActivePlatformCapture {
    pub fn stop(&mut self) {}
}

pub fn capability_status() -> CaptureCapabilityStatus {
    CaptureCapabilityStatus {
        supported: false,
        platform: std::env::consts::OS.to_string(),
        screen_recording_granted: None,
        process_audio_supported: false,
        hint: Some("Native window/screen live broadcast is supported on Windows and macOS.".to_string()),
    }
}

pub fn list_sources() -> CaptureResult<Vec<CaptureSource>> {
    Err(CaptureError::Unsupported(std::env::consts::OS.to_string()))
}

pub struct StartedPlatformCapture {
    pub source: CaptureSource,
    pub width: u32,
    pub height: u32,
    pub fps: u16,
    pub encoder: String,
    pub audio_mode: CaptureAudioMode,
    pub handle: ActivePlatformCapture,
}

pub fn start_platform_capture(
    _cfg: &LiveShareConfig,
    _sender: LiveBroadcastSender,
    _keyframe_requested: Arc<AtomicBool>,
    _frames_encoded: Arc<AtomicU64>,
) -> CaptureResult<StartedPlatformCapture> {
    Err(CaptureError::Unsupported(std::env::consts::OS.to_string()))
}
