//! Cross-platform native window/display capture, hardware H.264 encoding, and live HTTP-MKV
//! broadcast manager for LunaMPV Watch Together.

pub mod audio_pcm;
pub mod live_http;
pub mod mkv_muxer;
pub mod types;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod unsupported;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::Utc;

use crate::live_http::LiveHttpBroadcaster;
pub use crate::types::{
    CaptureAudioMode, CaptureCapabilityStatus, CaptureError, CaptureResult, CaptureSource,
    CaptureSourceKind, LiveShareConfig, LiveShareStatus, compute_scaled_dimensions,
};

#[cfg(target_os = "macos")]
use crate::macos as backend;
#[cfg(target_os = "windows")]
use crate::windows as backend;
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
use crate::unsupported as backend;

struct ActiveSession {
    plugin_id: String,
    source_id: String,
    source_kind: CaptureSourceKind,
    source_title: String,
    app_name: String,
    width: u32,
    height: u32,
    fps: u16,
    bitrate_kbps: u32,
    encoder: String,
    audio_mode: CaptureAudioMode,
    started_at_ms: i64,
    frames_encoded: Arc<AtomicU64>,
    broadcaster: LiveHttpBroadcaster,
    platform_handle: backend::ActivePlatformCapture,
}

impl ActiveSession {
    fn status(&self) -> LiveShareStatus {
        LiveShareStatus {
            share_id: self.broadcaster.share_id().to_string(),
            plugin_id: self.plugin_id.clone(),
            source_id: self.source_id.clone(),
            source_kind: self.source_kind,
            source_title: self.source_title.clone(),
            app_name: self.app_name.clone(),
            urls: self.broadcaster.urls().to_vec(),
            local_url: self.broadcaster.local_url().to_string(),
            port: self.broadcaster.port(),
            width: self.width,
            height: self.height,
            fps: self.fps,
            bitrate_kbps: self.bitrate_kbps,
            encoder: self.encoder.clone(),
            audio_mode: self.audio_mode,
            clients: self.broadcaster.client_count(),
            frames_encoded: self.frames_encoded.load(Ordering::Relaxed),
            started_at_ms: self.started_at_ms,
        }
    }

    fn stop(&mut self) {
        self.platform_handle.stop();
        self.broadcaster.stop();
    }
}

/// Thread-safe manager owning at most one active live screen/window broadcast session at a time.
pub struct LiveCaptureManager {
    active: Mutex<Option<ActiveSession>>,
}

impl Default for LiveCaptureManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveCaptureManager {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(None),
        }
    }

    /// Report host capture capability and OS permission status without prompting dialogs.
    pub fn capability_status(&self) -> CaptureCapabilityStatus {
        backend::capability_status()
    }

    /// Enumerate currently shareable application windows and displays on this machine.
    pub fn list_sources(&self) -> CaptureResult<Vec<CaptureSource>> {
        backend::list_sources()
    }

    /// Start (or replace) the active live window/display broadcast session.
    pub async fn start_live(
        &self,
        plugin_id: &str,
        config: LiveShareConfig,
        host_ipv4s: Vec<String>,
    ) -> CaptureResult<LiveShareStatus> {
        let cfg = config.normalized()?;

        // Tear down any previous active broadcast before creating a fresh pipeline.
        self.stop_all();

        let keyframe_requested = Arc::new(AtomicBool::new(true));
        let frames_encoded = Arc::new(AtomicU64::new(0));

        let broadcaster = LiveHttpBroadcaster::start(
            cfg.bind_addr.as_deref(),
            &host_ipv4s,
            Arc::clone(&keyframe_requested),
        )
        .await?;

        let sender = broadcaster.sender();
        let cfg_for_platform = cfg.clone();
        let kf_for_platform = Arc::clone(&keyframe_requested);
        let frames_for_platform = Arc::clone(&frames_encoded);

        let started = tokio::task::spawn_blocking(move || {
            backend::start_platform_capture(
                &cfg_for_platform,
                sender,
                kf_for_platform,
                frames_for_platform,
            )
        })
        .await
        .map_err(|e| CaptureError::Capture(format!("capture startup task panicked: {e}")))?;

        let started = match started {
            Ok(s) => s,
            Err(err) => {
                broadcaster.stop();
                return Err(err);
            }
        };

        let session = ActiveSession {
            plugin_id: plugin_id.to_string(),
            source_id: started.source.id,
            source_kind: started.source.kind,
            source_title: started.source.title,
            app_name: started.source.app_name,
            width: started.width,
            height: started.height,
            fps: started.fps,
            bitrate_kbps: cfg.bitrate_kbps,
            encoder: started.encoder,
            audio_mode: started.audio_mode,
            started_at_ms: Utc::now().timestamp_millis(),
            frames_encoded,
            broadcaster,
            platform_handle: started.handle,
        };
        let status = session.status();

        if let Ok(mut guard) = self.active.lock() {
            *guard = Some(session);
        }

        tracing::info!(
            plugin_id = %plugin_id,
            share_id = %status.share_id,
            source = %status.source_title,
            resolution = format!("{}x{}@{}", status.width, status.height, status.fps),
            encoder = %status.encoder,
            audio_mode = ?status.audio_mode,
            "started live window/screen broadcast"
        );
        Ok(status)
    }

    /// Stop a specific broadcast session owned by `plugin_id`, or any session when `share_id` is None.
    pub fn stop_live(&self, plugin_id: &str, share_id: Option<&str>) -> bool {
        let mut removed = None;
        if let Ok(mut guard) = self.active.lock() {
            let should_stop = guard.as_ref().is_some_and(|sess| {
                sess.plugin_id == plugin_id
                    && share_id.is_none_or(|id| sess.broadcaster.share_id() == id)
            });
            if should_stop {
                removed = guard.take();
            }
        }
        if let Some(mut sess) = removed {
            sess.stop();
            tracing::info!(plugin_id = %plugin_id, "stopped live window/screen broadcast");
            true
        } else {
            false
        }
    }

    /// Stop all active broadcasts owned by `plugin_id` (e.g. when the plugin is disabled).
    pub fn stop_all_for_plugin(&self, plugin_id: &str) {
        let _ = self.stop_live(plugin_id, None);
    }

    /// Stop any active broadcast (e.g. on app exit).
    pub fn stop_all(&self) {
        let removed = self.active.lock().ok().and_then(|mut g| g.take());
        if let Some(mut sess) = removed {
            sess.stop();
            tracing::info!("stopped active live broadcast session");
        }
    }

    /// Return current active broadcast status (optionally filtered by plugin_id).
    pub fn status(&self, plugin_id: Option<&str>) -> Option<LiveShareStatus> {
        let guard = self.active.lock().ok()?;
        let sess = guard.as_ref()?;
        if let Some(pid) = plugin_id
            && sess.plugin_id != pid
        {
            return None;
        }
        Some(sess.status())
    }
}

impl Drop for LiveCaptureManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}
