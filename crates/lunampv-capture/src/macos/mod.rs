//! macOS ScreenCaptureKit window/display capture + VideoToolbox H.264 live broadcast pipeline.

#![cfg(target_os = "macos")]

pub mod cv_buffer;
pub mod encoder;

use std::collections::VecDeque;
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchQueueAttr, DispatchRetained};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::ProtocolObject;
use objc2::{AnyThread, DefinedClass, define_class, msg_send, sel};
use objc2_core_media::{CMSampleBuffer, CMTime, CMTimeFlags};
use objc2_core_video::kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol};
use objc2_screen_capture_kit::{
    SCContentFilter, SCShareableContent, SCStream, SCStreamConfiguration, SCStreamOutput,
    SCStreamOutputType, SCWindow,
};

use crate::audio_pcm::{
    PcmAudioChunk, StereoAudioConditioner, TARGET_AUDIO_SAMPLE_RATE, downmix_channels_to_stereo,
};
use crate::live_http::LiveBroadcastSender;
use crate::macos::cv_buffer::OwnedCvPixelBuffer;
use crate::macos::encoder::VideoToolboxH264Encoder;
use crate::mkv_muxer::LiveMkvMuxer;
use crate::types::{
    CaptureAudioMode, CaptureCapabilityStatus, CaptureError, CaptureResult, CaptureSource,
    CaptureSourceKind, LiveShareConfig, compute_scaled_dimensions,
};

const MAX_AUDIO_QUEUE_CHUNKS: usize = 32;
const STATIC_KEEPALIVE_INTERVAL: Duration = Duration::from_millis(500);
const MAX_AUDIO_BUFFER_LIST_BYTES: usize = 4096;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayIsBuiltin(display: u32) -> u32;
    fn CGDisplayCopyDisplayMode(display: u32) -> *const c_void;
    fn CGDisplayModeGetWidth(mode: *const c_void) -> usize;
    fn CGDisplayModeGetHeight(mode: *const c_void) -> usize;
    fn CGDisplayModeGetPixelWidth(mode: *const c_void) -> usize;
    fn CGDisplayModeGetPixelHeight(mode: *const c_void) -> usize;
    fn CGDisplayModeRelease(mode: *const c_void);
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct AudioStreamBasicDescriptionRaw {
    sample_rate: f64,
    format_id: u32,
    format_flags: u32,
    bytes_per_packet: u32,
    frames_per_packet: u32,
    bytes_per_frame: u32,
    channels_per_frame: u32,
    bits_per_channel: u32,
    reserved: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct AudioBufferRaw {
    number_channels: u32,
    data_byte_size: u32,
    data: *mut c_void,
}

#[repr(C)]
struct AudioBufferListEight {
    number_buffers: u32,
    buffers: [AudioBufferRaw; 8],
}

const K_AUDIO_FORMAT_FLAG_IS_FLOAT: u32 = 1 << 0;
const K_AUDIO_FORMAT_FLAG_IS_BIG_ENDIAN: u32 = 1 << 1;
const K_AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER: u32 = 1 << 2;
const K_AUDIO_FORMAT_FLAG_IS_NON_INTERLEAVED: u32 = 1 << 5;
const K_CM_SAMPLE_BUFFER_FLAG_AUDIO_BUFFER_LIST_ASSURE_16_BYTE_ALIGNMENT: u32 = 1 << 0;

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(cf: *const c_void);
}

#[link(name = "CoreMedia", kind = "framework")]
unsafe extern "C" {
    fn CMSampleBufferGetFormatDescription(sbuf: *const c_void) -> *const c_void;
    fn CMAudioFormatDescriptionGetStreamBasicDescription(
        desc: *const c_void,
    ) -> *const AudioStreamBasicDescriptionRaw;
    fn CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sbuf: *const c_void,
        buffer_list_size_needed_out: *mut usize,
        buffer_list_out: *mut c_void,
        buffer_list_size: usize,
        block_buffer_structure_allocator: *const c_void,
        block_buffer_memory_allocator: *const c_void,
        flags: u32,
        block_buffer_out: *mut *mut c_void,
    ) -> i32;
}

fn query_display_pixels(display_id: u32) -> Option<(u32, u32)> {
    let mode = unsafe { CGDisplayCopyDisplayMode(display_id) };
    if mode.is_null() {
        return None;
    }
    let lw = unsafe { CGDisplayModeGetWidth(mode) }.max(1) as u32;
    let lh = unsafe { CGDisplayModeGetHeight(mode) }.max(1) as u32;
    let pw = unsafe { CGDisplayModeGetPixelWidth(mode) }.max(lw as usize) as u32;
    let ph = unsafe { CGDisplayModeGetPixelHeight(mode) }.max(lh as usize) as u32;
    unsafe { CGDisplayModeRelease(mode) };
    Some((pw, ph))
}

/// Non-prompting macOS Screen Recording readiness check for `doctor --json` and Settings.
pub fn capability_status() -> CaptureCapabilityStatus {
    let granted = unsafe { CGPreflightScreenCaptureAccess() };
    CaptureCapabilityStatus {
        supported: true,
        platform: "macos".to_string(),
        screen_recording_granted: Some(granted),
        process_audio_supported: true,
        hint: if granted {
            None
        } else {
            Some(
                "Grant Screen & System Audio Recording permission to LunaMPV in System Settings > Privacy & Security."
                    .to_string(),
            )
        },
    }
}

struct SendRetained<T: objc2::Message>(Retained<T>);
unsafe impl<T: objc2::Message> Send for SendRetained<T> {}
unsafe impl<T: objc2::Message> Sync for SendRetained<T> {}

fn fetch_shareable_content() -> CaptureResult<Retained<SCShareableContent>> {
    if !unsafe { CGPreflightScreenCaptureAccess() } {
        return Err(CaptureError::PermissionDenied(
            "Screen Recording permission is not granted. Enable LunaMPV in System Settings > Privacy & Security > Screen & System Audio Recording."
                .to_string(),
        ));
    }

    let (tx, rx) = mpsc::sync_channel::<Result<SendRetained<SCShareableContent>, String>>(1);
    let block = RcBlock::new(move |content: *mut SCShareableContent, err: *mut NSError| {
        if !err.is_null() {
            let err_ref = unsafe { &*err };
            let _ = tx.send(Err(err_ref.localizedDescription().to_string()));
        } else if let Some(retained) = unsafe { Retained::retain(content) } {
            let _ = tx.send(Ok(SendRetained(retained)));
        } else {
            let _ = tx.send(Err(
                "ScreenCaptureKit returned null shareable content".to_string(),
            ));
        }
    });

    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true,
            false,
            &block,
        );
    }

    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(wrapped)) => Ok(wrapped.0),
        Ok(Err(msg)) => Err(CaptureError::Capture(format!(
            "ScreenCaptureKit content unavailable: {msg}"
        ))),
        Err(_) => Err(CaptureError::Capture(
            "timed out waiting for ScreenCaptureKit shareable content".to_string(),
        )),
    }
}

/// Enumerate shareable macOS application windows and displays via `ScreenCaptureKit`.
pub fn list_sources() -> CaptureResult<Vec<CaptureSource>> {
    autoreleasepool(|_| {
        let content = fetch_shareable_content()?;
        let self_pid = std::process::id();
        let main_display = unsafe { CGMainDisplayID() };

        let mut sources = Vec::new();

        let windows = unsafe { content.windows() };
        for idx in 0..windows.count() {
            let win = windows.objectAtIndex(idx);
            let layer = unsafe { win.windowLayer() };
            if layer != 0 {
                continue;
            }
            let frame = unsafe { win.frame() };
            let width = frame.size.width.round().max(0.0) as u32;
            let height = frame.size.height.round().max(0.0) as u32;
            if width < 160 || height < 120 {
                continue;
            }
            let app = unsafe { win.owningApplication() };
            let (app_name, pid) = match app {
                Some(ref a) => {
                    let name = unsafe { a.applicationName() }.to_string();
                    let raw_pid: i32 = unsafe { msg_send![&**a, processID] };
                    (name, raw_pid.max(0) as u32)
                }
                None => (String::new(), 0),
            };
            if pid == self_pid || app_name == "Window Server" || app_name == "Dock" {
                continue;
            }
            let raw_title = unsafe { win.title() }
                .map(|s| s.to_string())
                .unwrap_or_default();
            let title = if raw_title.trim().is_empty() {
                if app_name.trim().is_empty() {
                    continue;
                }
                app_name.clone()
            } else {
                raw_title.trim().to_string()
            };
            let wid = unsafe { win.windowID() };
            sources.push(CaptureSource {
                id: format!("window:{wid}"),
                kind: CaptureSourceKind::Window,
                title,
                app_name: if app_name.is_empty() {
                    "Application".to_string()
                } else {
                    app_name
                },
                pid,
                width,
                height,
                is_primary: false,
            });
        }

        let displays = unsafe { content.displays() };
        for idx in 0..displays.count() {
            let disp = displays.objectAtIndex(idx);
            let did = unsafe { disp.displayID() };
            let lw = unsafe { disp.width() }.max(2) as u32;
            let lh = unsafe { disp.height() }.max(2) as u32;
            let (pw, ph) = query_display_pixels(did).unwrap_or((lw, lh));
            let builtin = unsafe { CGDisplayIsBuiltin(did) } != 0;
            let is_primary = did == main_display;
            let title = if builtin {
                "Built-in Display".to_string()
            } else if is_primary {
                format!("Primary Display {}", idx + 1)
            } else {
                format!("Display {}", idx + 1)
            };
            sources.push(CaptureSource {
                id: format!("display:{did}"),
                kind: CaptureSourceKind::Display,
                title,
                app_name: "macOS Display".to_string(),
                pid: 0,
                width: pw,
                height: ph,
                is_primary,
            });
        }

        sources.sort_by(|a, b| {
            let kind_ord = (a.kind as u8).cmp(&(b.kind as u8));
            if kind_ord != std::cmp::Ordering::Equal {
                return kind_ord;
            }
            b.is_primary
                .cmp(&a.is_primary)
                .then_with(|| a.app_name.to_lowercase().cmp(&b.app_name.to_lowercase()))
                .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
        });

        Ok(sources)
    })
}

struct CapturedVideoFrame {
    timestamp_us: u64,
    buffer: OwnedCvPixelBuffer,
}

struct FrameWakeSlot {
    inner: Mutex<Option<CapturedVideoFrame>>,
    closed: AtomicBool,
    cvar: Condvar,
}

impl FrameWakeSlot {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(None),
            closed: AtomicBool::new(false),
            cvar: Condvar::new(),
        })
    }

    fn push(&self, frame: CapturedVideoFrame) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some(frame);
            self.cvar.notify_one();
        }
    }

    fn take_timeout(&self, timeout: Duration) -> Option<CapturedVideoFrame> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        if let Some(frame) = guard.take() {
            return Some(frame);
        }
        if self.closed.load(Ordering::Acquire) {
            return None;
        }
        let (mut guard, _) = self.cvar.wait_timeout(guard, timeout).ok()?;
        guard.take()
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.cvar.notify_all();
    }
}

struct StreamDelegateIvars {
    started_at: Instant,
    video_slot: Arc<FrameWakeSlot>,
    audio_queue: Arc<Mutex<VecDeque<PcmAudioChunk>>>,
    audio_conditioner: Mutex<StereoAudioConditioner>,
    stop_flag: Arc<AtomicBool>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = StreamDelegateIvars]
    struct LunaScStreamOutput;

    unsafe impl NSObjectProtocol for LunaScStreamOutput {}

    unsafe impl SCStreamOutput for LunaScStreamOutput {
        #[allow(non_snake_case)]
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        unsafe fn stream_didOutputSampleBuffer_ofType(
            &self,
            _stream: &SCStream,
            sample_buffer: &CMSampleBuffer,
            r#type: SCStreamOutputType,
        ) {
            let ivars = self.ivars();
            if ivars.stop_flag.load(Ordering::Acquire) {
                return;
            }
            autoreleasepool(|_| {
                if !unsafe { sample_buffer.data_is_ready() } {
                    return;
                }
                let timestamp_us = ivars.started_at.elapsed().as_micros() as u64;
                if r#type == SCStreamOutputType::Screen {
                    let Some(image_buf) = (unsafe { sample_buffer.image_buffer() }) else {
                        return;
                    };
                    let raw_ptr: *mut c_void = &*image_buf as *const _ as *mut c_void;
                    let Some(owned) = (unsafe { OwnedCvPixelBuffer::retain_raw(raw_ptr) }) else {
                        return;
                    };
                    if owned.width() >= 16 && owned.height() >= 16 {
                        ivars.video_slot.push(CapturedVideoFrame {
                            timestamp_us,
                            buffer: owned,
                        });
                    }
                } else if r#type == SCStreamOutputType::Audio {
                    let raw_sbuf: *const c_void = (sample_buffer as *const CMSampleBuffer).cast();
                    if let Ok(mut cond) = ivars.audio_conditioner.lock()
                        && let Some(chunks) = unsafe {
                            extract_pcm_chunks_from_sample_buffer(raw_sbuf, timestamp_us, &mut cond)
                        }
                        && let Ok(mut q) = ivars.audio_queue.lock()
                    {
                        for chunk in chunks {
                            while q.len() >= MAX_AUDIO_QUEUE_CHUNKS {
                                q.pop_front();
                            }
                            q.push_back(chunk);
                        }
                    }
                }
            });
        }
    }
);

impl LunaScStreamOutput {
    fn new(ivars: StreamDelegateIvars) -> Retained<Self> {
        let this = Self::alloc().set_ivars(ivars);
        unsafe { msg_send![super(this), init] }
    }
}

struct ActiveScObjects {
    stream: SendRetained<SCStream>,
    _delegate: SendRetained<LunaScStreamOutput>,
    _video_queue: DispatchRetained<DispatchQueue>,
    _audio_queue: Option<DispatchRetained<DispatchQueue>>,
}

pub struct ActivePlatformCapture {
    stop_flag: Arc<AtomicBool>,
    video_slot: Arc<FrameWakeSlot>,
    sc_objects: Option<ActiveScObjects>,
    worker: Option<JoinHandle<()>>,
}

impl ActivePlatformCapture {
    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        self.video_slot.close();
        if let Some(sc) = self.sc_objects.take() {
            autoreleasepool(|_| {
                let _ = stop_sc_stream_blocking(&sc.stream.0);
                drop(sc);
            });
        }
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

pub fn start_platform_capture(
    cfg: &LiveShareConfig,
    sender: LiveBroadcastSender,
    keyframe_requested: Arc<AtomicBool>,
    frames_encoded: Arc<AtomicU64>,
) -> CaptureResult<StartedPlatformCapture> {
    autoreleasepool(|_| {
        let content = fetch_shareable_content()?;
        let (source, filter, src_w, src_h, effective_audio_mode) =
            build_filter_for_source(&content, &cfg.source_id, cfg.audio_mode)?;

        let (out_w, out_h) = compute_scaled_dimensions(src_w, src_h, cfg.max_height);
        let fps = cfg.fps.clamp(15, 60);
        let capture_audio = effective_audio_mode != CaptureAudioMode::None;

        let sc_cfg = unsafe { SCStreamConfiguration::new() };
        unsafe {
            sc_cfg.setWidth(out_w as usize);
            sc_cfg.setHeight(out_h as usize);
            sc_cfg.setPixelFormat(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
            sc_cfg.setShowsCursor(false);
            sc_cfg.setQueueDepth(5);
            let supports_scales: bool =
                msg_send![&*sc_cfg, respondsToSelector: sel!(setScalesToFit:)];
            if supports_scales {
                let _: () = msg_send![&*sc_cfg, setScalesToFit: true];
            }
            let supports_best_res: bool =
                msg_send![&*sc_cfg, respondsToSelector: sel!(setCaptureResolution:)];
            if supports_best_res {
                let _: () = msg_send![&*sc_cfg, setCaptureResolution: 1isize];
            }
            sc_cfg.setMinimumFrameInterval(CMTime {
                value: 1,
                timescale: i32::from(fps),
                flags: CMTimeFlags::Valid,
                epoch: 0,
            });
            sc_cfg.setCapturesAudio(capture_audio);
            if capture_audio {
                sc_cfg.setSampleRate(TARGET_AUDIO_SAMPLE_RATE as isize);
                sc_cfg.setChannelCount(2);
                sc_cfg.setExcludesCurrentProcessAudio(true);
            }
        }

        let started_at = Instant::now();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let video_slot = FrameWakeSlot::new();
        let audio_queue = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_AUDIO_QUEUE_CHUNKS)));

        let delegate = LunaScStreamOutput::new(StreamDelegateIvars {
            started_at,
            video_slot: Arc::clone(&video_slot),
            audio_queue: Arc::clone(&audio_queue),
            audio_conditioner: Mutex::new(StereoAudioConditioner::default()),
            stop_flag: Arc::clone(&stop_flag),
        });

        let stream = unsafe {
            SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &sc_cfg,
                None,
            )
        };

        let video_queue = DispatchQueue::new(
            "io.nexusyyan.lunampv.capture.video",
            DispatchQueueAttr::SERIAL,
        );
        let proto: &ProtocolObject<dyn SCStreamOutput> = ProtocolObject::from_ref(&*delegate);
        unsafe {
            stream.addStreamOutput_type_sampleHandlerQueue_error(
                proto,
                SCStreamOutputType::Screen,
                Some(&video_queue),
            )
        }
        .map_err(|e| CaptureError::Capture(format!("addStreamOutput(Screen) failed: {e}")))?;

        let audio_dispatch = if capture_audio {
            let aq = DispatchQueue::new(
                "io.nexusyyan.lunampv.capture.audio",
                DispatchQueueAttr::SERIAL,
            );
            unsafe {
                stream.addStreamOutput_type_sampleHandlerQueue_error(
                    proto,
                    SCStreamOutputType::Audio,
                    Some(&aq),
                )
            }
            .map_err(|e| CaptureError::Audio(format!("addStreamOutput(Audio) failed: {e}")))?;
            Some(aq)
        } else {
            None
        };

        // Construct hardware VideoToolbox encoder before starting SCStream so failures are clean.
        let mut vt_encoder = VideoToolboxH264Encoder::new(out_w, out_h, fps, cfg.bitrate_kbps)?;

        start_sc_stream_blocking(&stream)?;

        let stop_for_worker = Arc::clone(&stop_flag);
        let slot_for_worker = Arc::clone(&video_slot);
        let audio_for_worker = Arc::clone(&audio_queue);
        let worker = std::thread::Builder::new()
            .name("lunampv-capture-mac".to_string())
            .spawn(move || {
                let mut muxer = LiveMkvMuxer::new(out_w, out_h, fps, capture_audio);
                let mut header_sent = false;
                let mut last_cv: Option<OwnedCvPixelBuffer> = None;
                let mut last_encode_at = Instant::now();
                let wait_slice = Duration::from_millis(20);

                while !stop_for_worker.load(Ordering::Acquire) {
                    let frame_opt = slot_for_worker.take_timeout(wait_slice);
                    let want_kf = keyframe_requested.swap(false, Ordering::AcqRel);

                    let to_encode = match frame_opt {
                        Some(f) => {
                            last_cv = Some(f.buffer.clone());
                            Some((f.buffer, f.timestamp_us, want_kf))
                        }
                        None => {
                            if let Some(ref cached) = last_cv
                                && (want_kf || last_encode_at.elapsed() >= STATIC_KEEPALIVE_INTERVAL)
                            {
                                let ts = started_at.elapsed().as_micros() as u64;
                                Some((cached.clone(), ts, want_kf))
                            } else {
                                None
                            }
                        }
                    };

                    if let Some((cv_buf, ts_us, force_kf)) = to_encode {
                        match vt_encoder.encode(&cv_buf, ts_us, force_kf) {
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
                                tracing::warn!("macOS VideoToolbox encode error: {err}");
                            }
                        }
                    }

                    // Drain available 20ms PCM chunks and interleave them into the MKV stream.
                    if capture_audio
                        && let Ok(mut q) = audio_for_worker.lock()
                    {
                        while let Some(audio) = q.pop_front() {
                            if let Some(chunk) =
                                muxer.push_audio_pcm(audio.timestamp_us, &audio.pcm_s16le)
                            {
                                sender.broadcast(chunk);
                            }
                        }
                    }
                }
            })
            .map_err(|e| CaptureError::Capture(format!("failed to spawn capture worker: {e}")))?;

        Ok(StartedPlatformCapture {
            source,
            width: out_w,
            height: out_h,
            fps,
            encoder: "VideoToolbox H.264".to_string(),
            audio_mode: effective_audio_mode,
            handle: ActivePlatformCapture {
                stop_flag,
                video_slot,
                sc_objects: Some(ActiveScObjects {
                    stream: SendRetained(stream),
                    _delegate: SendRetained(delegate),
                    _video_queue: video_queue,
                    _audio_queue: audio_dispatch,
                }),
                worker: Some(worker),
            },
        })
    })
}

fn build_filter_for_source(
    content: &SCShareableContent,
    source_id: &str,
    requested_audio: CaptureAudioMode,
) -> CaptureResult<(CaptureSource, Retained<SCContentFilter>, u32, u32, CaptureAudioMode)> {
    if let Some(raw_wid) = source_id.strip_prefix("window:") {
        let target_wid: u32 = raw_wid.parse().map_err(|_| {
            CaptureError::InvalidConfig(format!("invalid window source id '{source_id}'"))
        })?;
        let windows = unsafe { content.windows() };
        for idx in 0..windows.count() {
            let win = windows.objectAtIndex(idx);
            if unsafe { win.windowID() } == target_wid {
                let frame = unsafe { win.frame() };
                // Account for 2x Retina backing scale when clamping target window resolution.
                let main_id = unsafe { CGMainDisplayID() };
                let scale = query_display_pixels(main_id)
                    .map(|(pw, _)| {
                        let displays = unsafe { content.displays() };
                        for i in 0..displays.count() {
                            let d = displays.objectAtIndex(i);
                            if unsafe { d.displayID() } == main_id {
                                let lw = unsafe { d.width() }.max(1) as f64;
                                return (f64::from(pw) / lw).clamp(1.0, 2.0);
                            }
                        }
                        2.0
                    })
                    .unwrap_or(2.0);
                let src_w = ((frame.size.width * scale).round() as u32).max(16);
                let src_h = ((frame.size.height * scale).round() as u32).max(16);

                let app = unsafe { win.owningApplication() };
                let (app_name, pid) = match app {
                    Some(ref a) => {
                        let raw_pid: i32 = unsafe { msg_send![&**a, processID] };
                        (
                            unsafe { a.applicationName() }.to_string(),
                            raw_pid.max(0) as u32,
                        )
                    }
                    None => ("Application".to_string(), 0),
                };
                let title = unsafe { win.title() }
                    .map(|s| s.to_string())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| app_name.clone());

                let filter = unsafe {
                    SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), &win)
                };
                let source = CaptureSource {
                    id: format!("window:{target_wid}"),
                    kind: CaptureSourceKind::Window,
                    title,
                    app_name,
                    pid,
                    width: src_w,
                    height: src_h,
                    is_primary: false,
                };
                return Ok((source, filter, src_w, src_h, requested_audio));
            }
        }
        return Err(CaptureError::SourceNotFound(format!(
            "window '{source_id}' is no longer available"
        )));
    }

    if let Some(raw_did) = source_id.strip_prefix("display:") {
        let target_did: u32 = raw_did.parse().map_err(|_| {
            CaptureError::InvalidConfig(format!("invalid display source id '{source_id}'"))
        })?;
        let displays = unsafe { content.displays() };
        let main_id = unsafe { CGMainDisplayID() };
        for idx in 0..displays.count() {
            let disp = displays.objectAtIndex(idx);
            let did = unsafe { disp.displayID() };
            if did == target_did {
                let lw = unsafe { disp.width() }.max(2) as u32;
                let lh = unsafe { disp.height() }.max(2) as u32;
                let (pw, ph) = query_display_pixels(did).unwrap_or((lw, lh));
                let excluded: Retained<NSArray<SCWindow>> = NSArray::new();
                let filter = unsafe {
                    SCContentFilter::initWithDisplay_excludingWindows(
                        SCContentFilter::alloc(),
                        &disp,
                        &excluded,
                    )
                };
                let builtin = unsafe { CGDisplayIsBuiltin(did) } != 0;
                let title = if builtin {
                    "Built-in Display".to_string()
                } else {
                    format!("Display {}", idx + 1)
                };
                let source = CaptureSource {
                    id: format!("display:{did}"),
                    kind: CaptureSourceKind::Display,
                    title,
                    app_name: "macOS Display".to_string(),
                    pid: 0,
                    width: pw,
                    height: ph,
                    is_primary: did == main_id,
                };
                let effective_audio = match requested_audio {
                    CaptureAudioMode::None => CaptureAudioMode::None,
                    CaptureAudioMode::Process | CaptureAudioMode::System => {
                        CaptureAudioMode::System
                    }
                };
                return Ok((source, filter, pw, ph, effective_audio));
            }
        }
        return Err(CaptureError::SourceNotFound(format!(
            "display '{source_id}' is no longer available"
        )));
    }

    Err(CaptureError::InvalidConfig(format!(
        "source_id must start with 'window:' or 'display:', got '{source_id}'"
    )))
}

fn start_sc_stream_blocking(stream: &SCStream) -> CaptureResult<()> {
    let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
    let block = RcBlock::new(move |err: *mut NSError| {
        if !err.is_null() {
            let err_ref = unsafe { &*err };
            let _ = tx.send(Err(err_ref.localizedDescription().to_string()));
        } else {
            let _ = tx.send(Ok(()));
        }
    });
    unsafe {
        stream.startCaptureWithCompletionHandler(Some(&block));
    }
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(msg)) => Err(CaptureError::Capture(format!(
            "SCStream startCapture failed: {msg}"
        ))),
        Err(_) => Err(CaptureError::Capture(
            "timed out waiting for SCStream startCapture".to_string(),
        )),
    }
}

fn stop_sc_stream_blocking(stream: &SCStream) -> CaptureResult<()> {
    let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
    let block = RcBlock::new(move |err: *mut NSError| {
        if !err.is_null() {
            let err_ref = unsafe { &*err };
            let _ = tx.send(Err(err_ref.localizedDescription().to_string()));
        } else {
            let _ = tx.send(Ok(()));
        }
    });
    unsafe {
        stream.stopCaptureWithCompletionHandler(Some(&block));
    }
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(msg)) => Err(CaptureError::Capture(format!(
            "SCStream stopCapture failed: {msg}"
        ))),
        Err(_) => Ok(()),
    }
}

unsafe fn extract_pcm_chunks_from_sample_buffer(
    sample_buffer: *const c_void,
    timestamp_us: u64,
    conditioner: &mut StereoAudioConditioner,
) -> Option<Vec<PcmAudioChunk>> {
    if sample_buffer.is_null() {
        return None;
    }
    let fmt_desc = unsafe { CMSampleBufferGetFormatDescription(sample_buffer) };
    if fmt_desc.is_null() {
        return None;
    }
    let asbd_ptr = unsafe { CMAudioFormatDescriptionGetStreamBasicDescription(fmt_desc) };
    if asbd_ptr.is_null() {
        return None;
    }
    let asbd = unsafe { *asbd_ptr };
    let sample_rate = (asbd.sample_rate.round() as u32).clamp(8_000, 192_000);
    let is_float = (asbd.format_flags & K_AUDIO_FORMAT_FLAG_IS_FLOAT) != 0;
    let is_big_endian = (asbd.format_flags & K_AUDIO_FORMAT_FLAG_IS_BIG_ENDIAN) != 0;
    let is_signed_int = (asbd.format_flags & K_AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER) != 0;
    let is_non_interleaved = (asbd.format_flags & K_AUDIO_FORMAT_FLAG_IS_NON_INTERLEAVED) != 0;

    let buffers_offset = std::mem::offset_of!(AudioBufferListEight, buffers);
    let min_needed = buffers_offset + std::mem::size_of::<AudioBufferRaw>();
    let mut needed_bytes: usize = 0;
    let query_status = unsafe {
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sample_buffer,
            &mut needed_bytes,
            ptr::null_mut(),
            0,
            ptr::null(),
            ptr::null(),
            0,
            ptr::null_mut(),
        )
    };
    if query_status != 0
        || needed_bytes < min_needed
        || needed_bytes > MAX_AUDIO_BUFFER_LIST_BYTES
    {
        return None;
    }

    let mut stack_abl = AudioBufferListEight {
        number_buffers: 0,
        buffers: [AudioBufferRaw {
            number_channels: 0,
            data_byte_size: 0,
            data: ptr::null_mut(),
        }; 8],
    };
    let mut heap_abl: Vec<u64> = Vec::new();
    let abl_ptr: *mut c_void = if needed_bytes <= std::mem::size_of::<AudioBufferListEight>() {
        (&raw mut stack_abl).cast::<c_void>()
    } else {
        heap_abl.resize(needed_bytes.div_ceil(std::mem::size_of::<u64>()), 0);
        heap_abl.as_mut_ptr().cast::<c_void>()
    };

    let mut block_buf: *mut c_void = ptr::null_mut();
    let status = unsafe {
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sample_buffer,
            ptr::null_mut(),
            abl_ptr,
            needed_bytes,
            ptr::null(),
            ptr::null(),
            K_CM_SAMPLE_BUFFER_FLAG_AUDIO_BUFFER_LIST_ASSURE_16_BYTE_ALIGNMENT,
            &mut block_buf,
        )
    };
    if status != 0 {
        if !block_buf.is_null() {
            unsafe { CFRelease(block_buf) };
        }
        return None;
    }

    let raw_num_bufs = unsafe { *(abl_ptr.cast::<u32>()) } as usize;
    let max_fit = (needed_bytes - buffers_offset) / std::mem::size_of::<AudioBufferRaw>();
    let num_bufs = raw_num_bufs.min(max_fit).min(8);
    if num_bufs == 0 {
        if !block_buf.is_null() {
            unsafe { CFRelease(block_buf) };
        }
        return None;
    }
    let buffers: &[AudioBufferRaw] = unsafe {
        std::slice::from_raw_parts(
            abl_ptr
                .cast::<u8>()
                .add(buffers_offset)
                .cast::<AudioBufferRaw>(),
            num_bufs,
        )
    };

    let chunks = if is_float && !is_big_endian && asbd.bits_per_channel == 32 {
        if is_non_interleaved && num_bufs >= 2 {
            let mut planes: Vec<&[f32]> = Vec::with_capacity(num_bufs);
            for b in buffers {
                if !b.data.is_null() && b.data_byte_size >= 4 {
                    let count = (b.data_byte_size as usize) / 4;
                    planes.push(unsafe { std::slice::from_raw_parts(b.data.cast::<f32>(), count) });
                }
            }
            conditioner.push_planar_f32(&planes, sample_rate, timestamp_us)
        } else if !buffers[0].data.is_null() && buffers[0].data_byte_size >= 4 {
            let b0 = buffers[0];
            let total_floats = (b0.data_byte_size as usize) / 4;
            let samples =
                unsafe { std::slice::from_raw_parts(b0.data.cast::<f32>(), total_floats) };
            let ch = (asbd.channels_per_frame as usize)
                .max(b0.number_channels as usize)
                .max(1);
            conditioner.push_interleaved_f32(samples, ch, sample_rate, timestamp_us)
        } else {
            Vec::new()
        }
    } else if !is_float && is_signed_int && asbd.bits_per_channel == 16 {
        if is_non_interleaved && num_bufs >= 2 {
            let mut planes: Vec<Vec<f32>> = Vec::with_capacity(num_bufs);
            for b in buffers {
                if !b.data.is_null() && b.data_byte_size >= 2 {
                    let bytes = unsafe {
                        std::slice::from_raw_parts(b.data.cast::<u8>(), b.data_byte_size as usize)
                    };
                    let floats = bytes
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|c| {
                            let s = if is_big_endian {
                                i16::from_be_bytes(*c)
                            } else {
                                i16::from_le_bytes(*c)
                            };
                            f32::from(s) / 32768.0
                        })
                        .collect();
                    planes.push(floats);
                }
            }
            let refs: Vec<&[f32]> = planes.iter().map(Vec::as_slice).collect();
            conditioner.push_planar_f32(&refs, sample_rate, timestamp_us)
        } else if !buffers[0].data.is_null() && buffers[0].data_byte_size >= 2 {
            let b0 = buffers[0];
            let bytes = unsafe {
                std::slice::from_raw_parts(b0.data.cast::<u8>(), b0.data_byte_size as usize)
            };
            let ch = (asbd.channels_per_frame as usize)
                .max(b0.number_channels as usize)
                .clamp(1, 8);
            let frame_bytes = ch * 2;
            let frames = bytes.len() / frame_bytes;
            let mut stereo = Vec::with_capacity(frames);
            let mut scratch = [0.0f32; 8];
            for f in 0..frames {
                for (c, slot) in scratch.iter_mut().enumerate().take(ch) {
                    let off = f * frame_bytes + c * 2;
                    let s = if is_big_endian {
                        i16::from_be_bytes([bytes[off], bytes[off + 1]])
                    } else {
                        i16::from_le_bytes([bytes[off], bytes[off + 1]])
                    };
                    *slot = f32::from(s) / 32768.0;
                }
                stereo.push(downmix_channels_to_stereo(&scratch[..ch]));
            }
            conditioner.push_stereo_f32(&stereo, sample_rate, timestamp_us)
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    if !block_buf.is_null() {
        unsafe { CFRelease(block_buf) };
    }

    if chunks.is_empty() {
        None
    } else {
        Some(chunks)
    }
}
