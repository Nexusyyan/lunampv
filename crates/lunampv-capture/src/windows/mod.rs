//! Windows WGC / DXGI + D3D11 NV12 + Media Foundation H.264 + WASAPI Process Loopback pipeline.

#![cfg(target_os = "windows")]

pub mod audio;
pub mod capture;
pub mod encoder;

use std::ffi::c_void;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HWND;

use crate::live_http::LiveBroadcastSender;
use crate::mkv_muxer::LiveMkvMuxer;
use crate::types::{
    CaptureAudioMode, CaptureCapabilityStatus, CaptureError, CaptureResult, CaptureSource,
    CaptureSourceKind, LiveShareConfig, compute_scaled_dimensions,
};
use crate::windows::audio::WasapiLiveAudio;
use crate::windows::capture::{
    DxgiDisplayCapturer, HighResTimer, WgcWindowCapturer, list_windows_sources,
};
use crate::windows::encoder::MediaFoundationH264Encoder;

const STATIC_KEEPALIVE_INTERVAL: Duration = Duration::from_millis(500);

pub fn capability_status() -> CaptureCapabilityStatus {
    CaptureCapabilityStatus {
        supported: true,
        platform: "windows".to_string(),
        screen_recording_granted: Some(true),
        process_audio_supported: true,
        hint: None,
    }
}

pub fn list_sources() -> CaptureResult<Vec<CaptureSource>> {
    list_windows_sources()
}

pub struct ActivePlatformCapture {
    stop_flag: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl ActivePlatformCapture {
    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for ActivePlatformCapture {
    fn drop(&mut self) {
        self.stop();
    }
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

enum VideoBackend {
    Window(WgcWindowCapturer),
    Display(DxgiDisplayCapturer),
}

impl VideoBackend {
    fn try_grab(&mut self, timeout_ms: u32) -> CaptureResult<Option<capture::CapturedNv12Frame>> {
        match self {
            Self::Window(w) => w.try_grab_frame(),
            Self::Display(d) => d.try_grab_frame(timeout_ms),
        }
    }

    fn repeat_latest(&self) -> CaptureResult<Option<capture::CapturedNv12Frame>> {
        match self {
            Self::Window(w) => w.repeat_latest_frame(),
            Self::Display(d) => d.repeat_latest_frame(),
        }
    }
}

pub fn start_platform_capture(
    cfg: &LiveShareConfig,
    sender: LiveBroadcastSender,
    keyframe_requested: Arc<AtomicBool>,
    frames_encoded: Arc<AtomicU64>,
) -> CaptureResult<StartedPlatformCapture> {
    let sources = list_windows_sources()?;
    let source = sources
        .into_iter()
        .find(|s| s.id == cfg.source_id)
        .ok_or_else(|| {
            CaptureError::SourceNotFound(format!("capture source '{}' not found", cfg.source_id))
        })?;

    let (out_w, out_h) = compute_scaled_dimensions(source.width, source.height, cfg.max_height);
    let fps = cfg.fps.clamp(15, 60);
    let started_at = Instant::now();

    let requested_audio = match (source.kind, cfg.audio_mode) {
        (_, CaptureAudioMode::None) => CaptureAudioMode::None,
        (CaptureSourceKind::Display, CaptureAudioMode::Process) => CaptureAudioMode::System,
        (_, mode) => mode,
    };

    // Initialize video capture, hardware encoder, and WASAPI audio inside the worker thread so
    // COM / WinRT / D3D11 / Media Foundation thread affinity stays cleanly on one thread!
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_for_worker = Arc::clone(&stop_flag);
    let source_for_worker = source.clone();
    let bitrate_kbps = cfg.bitrate_kbps;

    let (init_tx, init_rx) =
        std::sync::mpsc::sync_channel::<CaptureResult<(String, CaptureAudioMode)>>(1);

    let worker = std::thread::Builder::new()
        .name("lunampv-capture-win".to_string())
        .spawn(move || {
            let mut video = match source_for_worker.kind {
                CaptureSourceKind::Window => {
                    let Some(raw) = source_for_worker.id.strip_prefix("window:") else {
                        let _ = init_tx.send(Err(CaptureError::InvalidConfig(
                            "invalid window id".to_string(),
                        )));
                        return;
                    };
                    let Ok(addr) = raw.parse::<usize>() else {
                        let _ = init_tx.send(Err(CaptureError::InvalidConfig(
                            "invalid window handle".to_string(),
                        )));
                        return;
                    };
                    let hwnd = HWND(addr as *mut c_void);
                    match WgcWindowCapturer::new(hwnd, out_w, out_h, fps, started_at) {
                        Ok(w) => VideoBackend::Window(w),
                        Err(e) => {
                            let _ = init_tx.send(Err(e));
                            return;
                        }
                    }
                }
                CaptureSourceKind::Display => {
                    let Some(raw) = source_for_worker.id.strip_prefix("display:") else {
                        let _ = init_tx.send(Err(CaptureError::InvalidConfig(
                            "invalid display id".to_string(),
                        )));
                        return;
                    };
                    let Ok(idx) = raw.parse::<u32>() else {
                        let _ = init_tx.send(Err(CaptureError::InvalidConfig(
                            "invalid display index".to_string(),
                        )));
                        return;
                    };
                    match DxgiDisplayCapturer::new(idx, out_w, out_h, fps, started_at) {
                        Ok(d) => VideoBackend::Display(d),
                        Err(e) => {
                            let _ = init_tx.send(Err(e));
                            return;
                        }
                    }
                }
            };

            let mut encoder = match MediaFoundationH264Encoder::new(out_w, out_h, fps, bitrate_kbps)
            {
                Ok(enc) => enc,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let mut audio = match WasapiLiveAudio::start(
                requested_audio,
                source_for_worker.pid,
                started_at,
            ) {
                Ok(a) => a,
                Err(err) => {
                    tracing::warn!(error = %err, "WASAPI audio startup failed; continuing video-only");
                    None
                }
            };

            let effective_audio_mode = audio
                .as_ref()
                .map(|a| a.active_mode())
                .unwrap_or(CaptureAudioMode::None);
            let include_audio = effective_audio_mode != CaptureAudioMode::None;
            let encoder_name = encoder.encoder_name().to_string();

            let _ = init_tx.send(Ok((encoder_name, effective_audio_mode)));

            let mut muxer = LiveMkvMuxer::new(out_w, out_h, fps, include_audio);
            let mut header_sent = false;
            let timer = HighResTimer::new();
            let frame_interval = Duration::from_nanos(1_000_000_000 / u64::from(fps));
            let mut next_tick = Instant::now();
            let mut last_encode_at = Instant::now();

            while !stop_for_worker.load(Ordering::Acquire) {
                let want_kf = keyframe_requested.swap(false, Ordering::AcqRel);
                let frame_res = video.try_grab(8);
                let grabbed = match frame_res {
                    Ok(Some(f)) => Some(f),
                    Ok(None) => {
                        if want_kf || last_encode_at.elapsed() >= STATIC_KEEPALIVE_INTERVAL {
                            video.repeat_latest().ok().flatten()
                        } else {
                            None
                        }
                    }
                    Err(CaptureError::SourceNotFound(msg)) => {
                        tracing::info!(reason = %msg, "capture target window closed; stopping broadcast loop");
                        break;
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "Windows frame capture warning");
                        None
                    }
                };

                if let Some(frame) = grabbed {
                    match encoder.encode_nv12(&frame.nv12, frame.timestamp_us, want_kf) {
                        Ok(packets) => {
                            last_encode_at = Instant::now();
                            for pkt in packets {
                                if let Some(chunk) = muxer.push_video_annex_b(
                                    pkt.timestamp_us,
                                    pkt.keyframe,
                                    &pkt.annex_b,
                                ) {
                                    if !header_sent
                                        && let Some(hdr) = muxer.header()
                                    {
                                        sender.set_header(hdr.to_vec());
                                        header_sent = true;
                                    }
                                    sender.broadcast(chunk);
                                    frames_encoded.fetch_add(1, Ordering::Relaxed);
                                }
                            }
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "Windows H.264 encode warning");
                        }
                    }
                }

                if let Some(ref mut audio_cap) = audio
                    && let Ok(chunks) = audio_cap.drain_chunks()
                {
                    for audio_chunk in chunks {
                        if let Some(chunk) =
                            muxer.push_audio_pcm(audio_chunk.timestamp_us, &audio_chunk.pcm_s16le)
                        {
                            sender.broadcast(chunk);
                        }
                    }
                }

                next_tick += frame_interval;
                let now = Instant::now();
                if next_tick > now {
                    timer.sleep(next_tick - now);
                } else if now - next_tick > frame_interval * 3 {
                    next_tick = now;
                }
            }
        })
        .map_err(|e| CaptureError::Capture(format!("failed to spawn Windows capture worker: {e}")))?;

    let (encoder_name, effective_audio_mode) = match init_rx.recv_timeout(Duration::from_secs(8)) {
        Ok(Ok(res)) => res,
        Ok(Err(err)) => {
            stop_flag.store(true, Ordering::Release);
            let _ = worker.join();
            return Err(err);
        }
        Err(_) => {
            stop_flag.store(true, Ordering::Release);
            let _ = worker.join();
            return Err(CaptureError::Capture(
                "timed out initializing Windows capture pipeline".to_string(),
            ));
        }
    };

    Ok(StartedPlatformCapture {
        source,
        width: out_w,
        height: out_h,
        fps,
        encoder: encoder_name,
        audio_mode: effective_audio_mode,
        handle: ActivePlatformCapture {
            stop_flag,
            worker: Some(worker),
        },
    })
}
