//! Thread-safe MpvController backed by a dedicated libmpv worker thread and non-blocking snapshot cache.

use crate::ffi::{
    FnWakeup, MpvFormat, MpvHandle, MpvNode, MpvNodeArena, MpvNodeUnion, MpvRawApi,
    mpv_node_to_json, resolve_libmpv_path,
};
use crate::types::{
    BenchmarkAccumulator, BenchmarkReport, ChapterInfo, MpvError, MpvInitConfig, MpvInitInfo,
    MpvMediaStats, MpvTelemetry, Result, TrackInfo, format_extra_http_headers, parse_chapter_list,
    parse_custom_option, parse_track_list, validate_screenshot_mode,
};
use chrono::Local;
use serde_json::Value;
use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_double, c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SNAPSHOT_REFRESH_ACTIVE: Duration = Duration::from_millis(100);
const SNAPSHOT_REFRESH_IDLE: Duration = Duration::from_millis(250);
const MEDIA_STATS_TIMEOUT: Duration = Duration::from_secs(2);
const BENCHMARK_SAMPLE_INTERVAL: Duration = Duration::from_millis(200);

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

enum WorkerMsg {
    OpenFile {
        path: String,
        start_time: Option<f64>,
        reply: Sender<Result<()>>,
    },
    OpenUrl {
        url: String,
        headers: HashMap<String, String>,
        audio_url: Option<String>,
        title: Option<String>,
        start_time: Option<f64>,
        reply: Sender<Result<()>>,
    },
    Command {
        args: Vec<String>,
        reply: Sender<Result<()>>,
    },
    CommandString {
        cmd: String,
        reply: Sender<Result<()>>,
    },
    SetPropertyJson {
        name: String,
        value: Value,
        reply: Sender<Result<()>>,
    },
    GetPropertyJson {
        name: String,
        reply: Sender<Result<Value>>,
    },
    GetTelemetryLive {
        reply: Sender<MpvTelemetry>,
    },
    GetMediaStats {
        reply: Sender<MpvMediaStats>,
    },
    GetTracks {
        reply: Sender<Result<Vec<TrackInfo>>>,
    },
    GetChapters {
        reply: Sender<Result<Vec<ChapterInfo>>>,
    },
    AddSubtitle {
        path: String,
        reply: Sender<Result<()>>,
    },
    Screenshot {
        mode: String,
        target_dir: PathBuf,
        reply: Sender<Result<String>>,
    },
    RunBenchmark {
        label: String,
        warmup_secs: u64,
        duration_secs: u64,
        output_path: Option<PathBuf>,
        reply: Sender<Result<BenchmarkReport>>,
    },
    Shutdown,
}

struct ActiveBench {
    label: String,
    warmup_secs: u64,
    duration_secs: u64,
    output_path: Option<PathBuf>,
    started_at: Instant,
    warmup_done: bool,
    last_sample_at: Instant,
    acc: Option<BenchmarkAccumulator>,
    reply: Sender<Result<BenchmarkReport>>,
}

struct MpvInstance {
    api: MpvRawApi,
    handle: *mut MpvHandle,
    lib_path: String,
    wid: i64,
    last_error: Option<String>,
}

/// Returns `true` when `url` represents a live HTTP-MKV stream (e.g. Watch Together screen/window share).
pub fn is_live_stream_url(url: &str) -> bool {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return false;
    }
    if let Some((path, query)) = trimmed.split_once('?') {
        let has_live_param = query.split('&').any(|pair| {
            matches!(
                pair.to_ascii_lowercase().as_str(),
                "live=1" | "live=true"
            )
        });
        if has_live_param {
            return true;
        }
        return path.contains("/live/") && path.to_ascii_lowercase().ends_with(".mkv");
    }
    trimmed.contains("/live/") && trimmed.to_ascii_lowercase().ends_with(".mkv")
}

impl MpvInstance {
    fn create_and_init(wid: i64, config: &MpvInitConfig) -> Result<(Self, MpvInitInfo)> {
        let lib_path = resolve_libmpv_path();
        let api = unsafe { MpvRawApi::load(&lib_path)? };
        let api_version = api.api_version_string();
        let handle = unsafe { (api.create)() };
        if handle.is_null() {
            return Err(MpvError::Api {
                code: -1,
                message: "mpv_create returned null".to_string(),
            });
        }

        let mut inst = Self {
            api,
            handle,
            lib_path: lib_path.display().to_string(),
            wid,
            last_error: None,
        };

        let vo = if config.vo.trim().is_empty() {
            "gpu-next".to_string()
        } else {
            config.vo.trim().to_string()
        };
        let (gpu_api, gpu_context) = config.resolved_gpu_backend(std::env::consts::OS);
        let hwdec = config.resolved_hwdec(std::env::consts::OS);
        let shader_cache_dir = config.resolved_shader_cache_dir();
        if let Err(err) = std::fs::create_dir_all(&shader_cache_dir) {
            tracing::warn!("failed to create shader cache dir: {err}");
        }

        if let Some(ref log_file) = config.log_file
            && !log_file.trim().is_empty()
        {
            inst.set_option("log-file", log_file.trim())?;
            inst.set_option_best_effort("msg-level", "all=v");
        }

        // Core embedded player isolation options.
        inst.set_option("config", "no")?;
        inst.set_option("terminal", "no")?;
        inst.set_option_best_effort("osc", "no");
        inst.set_option_best_effort("osd-bar", "no");
        inst.set_option_best_effort("osd-level", "0");
        inst.set_option_best_effort("input-default-bindings", "no");
        inst.set_option_best_effort("input-vo-keyboard", "no");
        inst.set_option_best_effort("input-cursor", "no");
        inst.set_option_best_effort("input-drag-and-drop", "no");
        inst.set_option_best_effort("input-builtin-drag-and-drop", "no");
        inst.set_option_best_effort("input-builtin-dragging", "no");
        inst.set_option_best_effort("auto-window-resize", "no");
        inst.set_option_best_effort("ytdl", "no");
        // Prefer battle-tested FFmpeg libavformat HTTP over mpv's experimental stream_curl
        // (avoids HTTP/2 framing stalls and dual-stream DASH timeouts on edge CDNs).
        inst.set_option_best_effort("curl-enabled", "no");
        inst.set_option_best_effort("network-timeout", "20");
        // Generous demuxer cache & readahead for online streams without bloating local 4K RAM.
        inst.set_option_best_effort("cache", "auto");
        inst.set_option_best_effort("demuxer-max-bytes", "256MiB");
        inst.set_option_best_effort("demuxer-max-back-bytes", "64MiB");
        inst.set_option_best_effort("demuxer-readahead-secs", "60");
        inst.set_option_best_effort("demuxer-donate-buffer", "yes");
        inst.set_option("keep-open", "yes")?;
        inst.set_option("idle", "yes")?;

        // Rendering & hardware decoding defaults.
        inst.set_option("vo", &vo)?;
        if let Some(ref ao) = config.ao
            && !ao.trim().is_empty()
        {
            inst.set_option("ao", ao.trim())?;
        }

        if vo != "null" {
            inst.set_option("gpu-api", &gpu_api)?;
            if let Some(ref ctx) = gpu_context {
                inst.set_option("gpu-context", ctx)?;
            }
            inst.set_option("hwdec", &hwdec)?;
            inst.set_option_best_effort("hwdec-codecs", "all");
            inst.set_option_best_effort("gpu-shader-cache", "yes");
            inst.set_option_best_effort(
                "gpu-shader-cache-dir",
                &shader_cache_dir.display().to_string(),
            );
            inst.set_option_best_effort("profile", "high-quality");
            inst.set_option_best_effort("scale", "spline36");
            inst.set_option_best_effort("cscale", "spline36");
            inst.set_option_best_effort("dscale", "mitchell");
            inst.set_option_best_effort("correct-downscaling", "yes");
            inst.set_option_best_effort("linear-downscaling", "yes");
            inst.set_option_best_effort("sigmoid-upscaling", "yes");
            inst.set_option_best_effort("deband", "no");
            inst.set_option_best_effort("video-sync", "audio");
            inst.set_option_best_effort("hr-seek-framedrop", "no");
            inst.set_option_best_effort("target-colorspace-hint", "yes");
            inst.set_option_best_effort("tone-mapping", "bt.2446a");
        }

        let volume = if config.volume.is_finite() {
            config.volume.clamp(0.0, 150.0)
        } else {
            100.0
        };
        let speed = if config.speed.is_finite() {
            config.speed.clamp(0.25, 4.0)
        } else {
            1.0
        };
        inst.set_option_best_effort("volume", &format!("{volume:.2}"));
        inst.set_option_best_effort("speed", &format!("{speed:.3}"));
        inst.set_option_best_effort("mute", if config.mute { "yes" } else { "no" });

        for raw in &config.custom_mpv_options {
            if let Some((key, val)) = parse_custom_option(raw) {
                inst.set_option_best_effort(&key, &val);
            }
        }

        if wid > 0 && vo != "null" {
            inst.set_option("wid", &wid.to_string())?;
        }

        let rc = unsafe { (inst.api.initialize)(inst.handle) };
        inst.api.check(rc)?;

        if let Some(ref shader) = config.initial_shader
            && !shader.trim().is_empty()
            && let Err(err) = inst.set_property_string("glsl-shaders", shader.trim())
        {
            inst.last_error = Some(err.to_string());
        }
        if let Some(ref vf) = config.initial_vf
            && !vf.trim().is_empty()
            && let Err(err) = inst.set_property_string("vf", vf.trim())
        {
            inst.last_error = Some(err.to_string());
        }
        if let Some(ref file) = config.initial_file
            && !file.trim().is_empty()
            && let Err(err) = inst.open_file(file.trim(), None)
        {
            inst.last_error = Some(err.to_string());
        }

        let init_info = MpvInitInfo {
            wid,
            libmpv_path: inst.lib_path.clone(),
            api_version,
            vo,
            gpu_api,
            gpu_context: gpu_context.unwrap_or_default(),
            hwdec,
            shader_cache_dir: shader_cache_dir.display().to_string(),
        };

        Ok((inst, init_info))
    }

    fn set_option(&self, key: &str, value: &str) -> Result<()> {
        let c_key = CString::new(key).map_err(|_| MpvError::InteriorNul)?;
        let c_val = CString::new(value).map_err(|_| MpvError::InteriorNul)?;
        let rc =
            unsafe { (self.api.set_option_string)(self.handle, c_key.as_ptr(), c_val.as_ptr()) };
        if rc >= 0 {
            Ok(())
        } else {
            Err(MpvError::Api {
                code: rc,
                message: format!("option {key}={value}: {}", self.api.err_text(rc)),
            })
        }
    }

    fn set_option_best_effort(&self, key: &str, value: &str) {
        if let Err(err) = self.set_option(key, value) {
            tracing::warn!("ignoring unsupported mpv option: {err}");
        }
    }

    fn set_property_string(&self, key: &str, value: &str) -> Result<()> {
        let c_key = CString::new(key).map_err(|_| MpvError::InteriorNul)?;
        let c_val = CString::new(value).map_err(|_| MpvError::InteriorNul)?;
        let rc =
            unsafe { (self.api.set_property_string)(self.handle, c_key.as_ptr(), c_val.as_ptr()) };
        self.api.check(rc)
    }

    fn set_property_node(&self, key: &str, value: &Value) -> Result<()> {
        let c_key = CString::new(key).map_err(|_| MpvError::InteriorNul)?;
        let mut arena = MpvNodeArena::new();
        let mut node = arena.build_node(value)?;
        let rc = unsafe {
            (self.api.set_property)(
                self.handle,
                c_key.as_ptr(),
                MpvFormat::Node as c_int,
                (&mut node as *mut MpvNode).cast::<c_void>(),
            )
        };
        self.api.check(rc)
    }

    fn set_property_json(&self, key: &str, value: &Value) -> Result<()> {
        match value {
            Value::Null => self.set_property_string(key, ""),
            Value::Bool(b) => {
                let c_key = CString::new(key).map_err(|_| MpvError::InteriorNul)?;
                let mut flag: c_int = if *b { 1 } else { 0 };
                let rc = unsafe {
                    (self.api.set_property)(
                        self.handle,
                        c_key.as_ptr(),
                        MpvFormat::Flag as c_int,
                        (&mut flag as *mut c_int).cast::<c_void>(),
                    )
                };
                if rc >= 0 {
                    Ok(())
                } else {
                    self.set_property_string(key, if *b { "yes" } else { "no" })
                }
            }
            Value::Number(n) => {
                let c_key = CString::new(key).map_err(|_| MpvError::InteriorNul)?;
                if let Some(mut i) = n.as_i64() {
                    let rc = unsafe {
                        (self.api.set_property)(
                            self.handle,
                            c_key.as_ptr(),
                            MpvFormat::Int64 as c_int,
                            (&mut i as *mut i64).cast::<c_void>(),
                        )
                    };
                    if rc >= 0 {
                        return Ok(());
                    }
                }
                if let Some(mut f) = n.as_f64().filter(|v| v.is_finite()) {
                    let rc = unsafe {
                        (self.api.set_property)(
                            self.handle,
                            c_key.as_ptr(),
                            MpvFormat::Double as c_int,
                            (&mut f as *mut c_double).cast::<c_void>(),
                        )
                    };
                    if rc >= 0 {
                        return Ok(());
                    }
                }
                self.set_property_string(key, &n.to_string())
            }
            Value::String(s) => self.set_property_string(key, s),
            Value::Array(_) | Value::Object(_) => self.set_property_node(key, value),
        }
    }

    fn get_property_json(&self, key: &str) -> Result<Value> {
        let c_key = CString::new(key).map_err(|_| MpvError::InteriorNul)?;
        let mut node = MpvNode {
            u: MpvNodeUnion { int64: 0 },
            format: MpvFormat::None as c_int,
        };
        let rc = unsafe {
            (self.api.get_property)(
                self.handle,
                c_key.as_ptr(),
                MpvFormat::Node as c_int,
                (&mut node as *mut MpvNode).cast::<c_void>(),
            )
        };
        self.api.check(rc)?;
        let out = unsafe { mpv_node_to_json(&node) };
        unsafe {
            (self.api.free_node_contents)(&mut node);
        }
        Ok(out)
    }

    fn command_slices(&self, args: &[&str]) -> Result<()> {
        if args.is_empty() {
            return Err(MpvError::InvalidArgument(
                "mpv command arguments cannot be empty".to_string(),
            ));
        }
        let c_args: Vec<CString> = args
            .iter()
            .map(|s| CString::new(*s).map_err(|_| MpvError::InteriorNul))
            .collect::<Result<Vec<_>>>()?;
        let mut ptrs: Vec<*const c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        let rc = unsafe { (self.api.command)(self.handle, ptrs.as_ptr()) };
        self.api.check(rc)
    }

    fn command_owned(&self, args: &[String]) -> Result<()> {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.command_slices(&refs)
    }

    fn command_string(&self, cmd: &str) -> Result<()> {
        let c_cmd = CString::new(cmd).map_err(|_| MpvError::InteriorNul)?;
        let rc = unsafe { (self.api.command_string)(self.handle, c_cmd.as_ptr()) };
        self.api.check(rc)
    }

    fn apply_stream_cache_profile(&self, live: bool) {
        if live {
            let _ = self.set_property_string("cache", "yes");
            let _ = self.set_property_string("cache-secs", "0.5");
            let _ = self.set_property_string("cache-pause-initial", "no");
            let _ = self.set_property_string("cache-pause-wait", "0.15");
            let _ = self.set_property_string("demuxer-readahead-secs", "0.3");
            let _ = self.set_property_string("demuxer-max-bytes", "16MiB");
            let _ = self.set_property_string("demuxer-lavf-analyzeduration", "0.2");
            let _ = self.set_property_string("hr-seek", "no");
        } else {
            let _ = self.set_property_string("cache", "auto");
            let _ = self.set_property_string("cache-secs", "30");
            let _ = self.set_property_string("cache-pause-initial", "yes");
            let _ = self.set_property_string("cache-pause-wait", "1");
            let _ = self.set_property_string("demuxer-readahead-secs", "60");
            let _ = self.set_property_string("demuxer-max-bytes", "256MiB");
            let _ = self.set_property_string("demuxer-lavf-analyzeduration", "0");
            let _ = self.set_property_string("hr-seek", "yes");
        }
    }

    fn open_file(&self, path: &str, start_time: Option<f64>) -> Result<()> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(MpvError::InvalidArgument(
                "media path cannot be empty".to_string(),
            ));
        }

        // Clear any network stream overrides and live cache profile from prior open_url calls.
        self.apply_stream_cache_profile(false);
        let empty_arr = Value::Array(Vec::new());
        let _ = self.set_property_node("audio-files", &empty_arr);
        let _ = self.set_property_node("http-header-fields", &empty_arr);
        let _ = self.set_property_string("referrer", "");
        let _ = self.set_property_string("user-agent", "");
        let _ = self.set_property_string("force-media-title", "");

        match start_time {
            Some(secs) if secs.is_finite() && secs > 0.0 => {
                let _ = self.set_property_string("start", &format!("{secs:.3}"));
            }
            _ => {
                let _ = self.set_property_string("start", "none");
            }
        }

        self.command_slices(&["loadfile", trimmed, "replace"])
    }

    fn open_url(
        &self,
        url: &str,
        headers: &HashMap<String, String>,
        audio_url: Option<&str>,
        title: Option<&str>,
        start_time: Option<f64>,
    ) -> Result<()> {
        let trimmed_url = url.trim();
        if trimmed_url.is_empty() {
            return Err(MpvError::InvalidArgument(
                "stream URL cannot be empty".to_string(),
            ));
        }

        let live = is_live_stream_url(trimmed_url);
        self.apply_stream_cache_profile(live);

        match start_time {
            Some(secs) if !live && secs.is_finite() && secs > 0.0 => {
                let _ = self.set_property_string("start", &format!("{secs:.3}"));
            }
            _ => {
                let _ = self.set_property_string("start", "none");
            }
        }

        // Apply dedicated User-Agent and Referer properties (resetting stale values when absent)
        // and pass only additional custom headers via http-header-fields to avoid duplicate headers.
        let mut user_agent = String::new();
        let mut referrer = String::new();
        for (k, v) in headers {
            let clean_v = v.replace(['\r', '\n'], "").trim().to_string();
            if k.eq_ignore_ascii_case("user-agent") {
                user_agent = clean_v;
            } else if k.eq_ignore_ascii_case("referer") || k.eq_ignore_ascii_case("referrer") {
                referrer = clean_v;
            }
        }
        let _ = self.set_property_string("user-agent", &user_agent);
        let _ = self.set_property_string("referrer", &referrer);

        let header_lines: Vec<Value> = format_extra_http_headers(headers)
            .into_iter()
            .map(Value::String)
            .collect();
        let _ = self.set_property_node("http-header-fields", &Value::Array(header_lines));

        let audio_nodes = match audio_url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(a_url) => Value::Array(vec![Value::String(a_url.to_string())]),
            None => Value::Array(Vec::new()),
        };
        let _ = self.set_property_node("audio-files", &audio_nodes);

        match title.map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => {
                let _ = self.set_property_string("force-media-title", t);
            }
            None => {
                let _ = self.set_property_string("force-media-title", "");
            }
        }

        self.command_slices(&["loadfile", trimmed_url, "replace"])
    }

    fn add_subtitle(&self, path: &str) -> Result<()> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(MpvError::InvalidArgument(
                "subtitle path cannot be empty".to_string(),
            ));
        }
        self.command_slices(&["sub-add", trimmed, "select"])
    }

    fn screenshot(&self, mode: &str, target_dir: &Path) -> Result<String> {
        let validated_mode = validate_screenshot_mode(mode)?;
        std::fs::create_dir_all(target_dir)?;
        let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f");
        let file_path = target_dir.join(format!("lunampv-{stamp}.png"));
        let path_str = file_path.display().to_string();
        self.command_slices(&["screenshot-to-file", &path_str, validated_mode])?;
        Ok(path_str)
    }

    fn get_string(&self, key: &str) -> String {
        let Ok(c_key) = CString::new(key) else {
            return String::new();
        };
        unsafe {
            let ptr = (self.api.get_property_string)(self.handle, c_key.as_ptr());
            if ptr.is_null() {
                String::new()
            } else {
                let s = CStr::from_ptr(ptr).to_string_lossy().into_owned();
                (self.api.free)(ptr.cast::<c_void>());
                s
            }
        }
    }

    fn get_i64(&self, key: &str) -> i64 {
        let Ok(c_key) = CString::new(key) else {
            return 0;
        };
        let mut val: i64 = 0;
        let rc = unsafe {
            (self.api.get_property)(
                self.handle,
                c_key.as_ptr(),
                MpvFormat::Int64 as c_int,
                (&mut val as *mut i64).cast::<c_void>(),
            )
        };
        if rc >= 0 { val } else { 0 }
    }

    fn get_f64_or(&self, key: &str, fallback: f64) -> f64 {
        let Ok(c_key) = CString::new(key) else {
            return fallback;
        };
        let mut val: c_double = 0.0;
        let rc = unsafe {
            (self.api.get_property)(
                self.handle,
                c_key.as_ptr(),
                MpvFormat::Double as c_int,
                (&mut val as *mut c_double).cast::<c_void>(),
            )
        };
        if rc >= 0 && val.is_finite() {
            val
        } else {
            fallback
        }
    }

    fn get_bool(&self, key: &str) -> bool {
        let Ok(c_key) = CString::new(key) else {
            return false;
        };
        let mut val: c_int = 0;
        let rc = unsafe {
            (self.api.get_property)(
                self.handle,
                c_key.as_ptr(),
                MpvFormat::Flag as c_int,
                (&mut val as *mut c_int).cast::<c_void>(),
            )
        };
        rc >= 0 && val != 0
    }

    fn telemetry(&self) -> MpvTelemetry {
        MpvTelemetry {
            initialized: true,
            libmpv_path: self.lib_path.clone(),
            wid: self.wid,
            current_vo: self.get_string("current-vo"),
            gpu_context: self.get_string("current-gpu-context"),
            gpu_api: self.get_string("gpu-api"),
            hwdec_current: self.get_string("hwdec-current"),
            video_width: self.get_i64("video-params/w"),
            video_height: self.get_i64("video-params/h"),
            osd_width: self.get_i64("osd-width"),
            osd_height: self.get_i64("osd-height"),
            display_fps: self.get_f64_or("display-fps", 0.0),
            estimated_vf_fps: self.get_f64_or("estimated-vf-fps", 0.0),
            vo_drop: self.get_i64("frame-drop-count"),
            dec_drop: self.get_i64("decoder-frame-drop-count"),
            vo_delayed: self.get_i64("vo-delayed-frame-count"),
            time_pos: self.get_f64_or("time-pos", 0.0),
            duration: self.get_f64_or("duration", 0.0),
            pause: self.get_bool("pause"),
            volume: self.get_f64_or("volume", 100.0),
            mute: self.get_bool("mute"),
            speed: self.get_f64_or("speed", 1.0),
            filename: self.get_string("filename"),
            media_title: self.get_string("media-title"),
            glsl_shaders: self.get_string("glsl-shaders"),
            vf: self.get_string("vf"),
            sub_delay: self.get_f64_or("sub-delay", 0.0),
            sub_scale: self.get_f64_or("sub-scale", 1.0),
            eof_reached: self.get_bool("eof-reached"),
            idle_active: self.get_bool("idle-active"),
            path: self.get_string("path"),
            captured_at_ms: now_unix_ms(),
            last_error: self.last_error.clone(),
        }
    }

    fn media_stats(&self) -> MpvMediaStats {
        let cache_state = self.get_property_json("demuxer-cache-state").ok();
        let cache_fw_bytes = cache_state
            .as_ref()
            .and_then(|v| v.get("fw-bytes"))
            .and_then(|v| v.as_i64())
            .filter(|&b| b > 0)
            .unwrap_or_else(|| self.get_i64("demuxer-cache-state/fw-bytes"));
        let cache_duration = cache_state
            .as_ref()
            .and_then(|v| v.get("cache-duration"))
            .and_then(|v| v.as_f64())
            .filter(|d| d.is_finite() && *d > 0.0)
            .unwrap_or_else(|| self.get_f64_or("demuxer-cache-duration", 0.0));

        MpvMediaStats {
            file_format: self.get_string("file-format"),
            file_size: self.get_i64("file-size"),
            video_codec: self.get_string("video-codec"),
            video_format: self.get_string("video-format"),
            video_pixel_format: self.get_string("video-params/pixelformat"),
            video_width: self.get_i64("video-params/w"),
            video_height: self.get_i64("video-params/h"),
            osd_width: self.get_i64("osd-width"),
            osd_height: self.get_i64("osd-height"),
            container_fps: self.get_f64_or("container-fps", 0.0),
            estimated_vf_fps: self.get_f64_or("estimated-vf-fps", 0.0),
            display_fps: self.get_f64_or("display-fps", 0.0),
            video_bitrate: self.get_f64_or("video-bitrate", 0.0),
            colormatrix: self.get_string("video-params/colormatrix"),
            primaries: self.get_string("video-params/primaries"),
            gamma: self.get_string("video-params/gamma"),
            sig_peak: self.get_f64_or("video-params/sig-peak", 0.0),
            audio_codec: self.get_string("audio-codec"),
            audio_channels: self.get_i64("audio-params/channel-count"),
            audio_sample_rate: self.get_i64("audio-params/samplerate"),
            audio_format: self.get_string("audio-params/format"),
            audio_bitrate: self.get_f64_or("audio-bitrate", 0.0),
            current_vo: self.get_string("current-vo"),
            gpu_api: self.get_string("gpu-api"),
            gpu_context: self.get_string("current-gpu-context"),
            hwdec_current: self.get_string("hwdec-current"),
            video_sync: self.get_string("video-sync"),
            avsync: self.get_f64_or("avsync", 0.0),
            vo_drop: self.get_i64("frame-drop-count"),
            dec_drop: self.get_i64("decoder-frame-drop-count"),
            vo_delayed: self.get_i64("vo-delayed-frame-count"),
            mistimed_frames: self.get_i64("mistimed-frame-count"),
            cache_duration,
            cache_fw_bytes,
            cache_buffering_state: self.get_i64("cache-buffering-state"),
            paused_for_cache: self.get_bool("paused-for-cache"),
            glsl_shaders: self.get_string("glsl-shaders"),
            vf: self.get_string("vf"),
        }
    }

    fn drain_events(&self, timeout_secs: f64) -> bool {
        let mut saw_state_change = false;
        let is_state_event = |id: c_int| matches!(id, 7 | 8 | 20 | 21);
        unsafe {
            let ev = (self.api.wait_event)(self.handle, timeout_secs);
            if !ev.is_null() && (*ev).event_id != 0 {
                if is_state_event((*ev).event_id) {
                    saw_state_change = true;
                }
                loop {
                    let next = (self.api.wait_event)(self.handle, 0.0);
                    if next.is_null() || (*next).event_id == 0 {
                        break;
                    }
                    if is_state_event((*next).event_id) {
                        saw_state_change = true;
                    }
                }
            }
        }
        saw_state_change
    }
}

impl Drop for MpvInstance {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                (self.api.terminate_destroy)(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

struct WorkerChannel {
    tx: Sender<WorkerMsg>,
    wakeup_handle: usize,
    wakeup_fn: FnWakeup,
}

unsafe impl Send for WorkerChannel {}
unsafe impl Sync for WorkerChannel {}

impl WorkerChannel {
    fn send_and_wake(&self, msg: WorkerMsg) -> Result<()> {
        self.tx.send(msg).map_err(|_| MpvError::WorkerClosed)?;
        unsafe {
            (self.wakeup_fn)(self.wakeup_handle as *mut MpvHandle);
        }
        Ok(())
    }
}

struct WorkerState {
    channel: Arc<WorkerChannel>,
    info: MpvInitInfo,
    join_handle: Option<JoinHandle<()>>,
}

impl Drop for WorkerState {
    fn drop(&mut self) {
        if let Some(handle) = self.join_handle.take() {
            let _ = self.channel.send_and_wake(WorkerMsg::Shutdown);
            let _ = handle.join();
        }
    }
}

/// Production libmpv controller owning a dedicated worker thread and non-blocking snapshot cache.
pub struct MpvController {
    init_lock: Mutex<()>,
    worker: Mutex<Option<WorkerState>>,
    snapshot: Arc<Mutex<MpvTelemetry>>,
    generation: Arc<AtomicU64>,
    spawn_count: AtomicU64,
}

impl Default for MpvController {
    fn default() -> Self {
        Self::new()
    }
}

impl MpvController {
    /// Create an unattached controller shell. Call `attach_and_init` when a window ID is ready.
    pub fn new() -> Self {
        Self {
            init_lock: Mutex::new(()),
            worker: Mutex::new(None),
            snapshot: Arc::new(Mutex::new(MpvTelemetry::default())),
            generation: Arc::new(AtomicU64::new(0)),
            spawn_count: AtomicU64::new(0),
        }
    }

    /// Convenience constructor that creates and immediately initializes libmpv.
    pub fn spawn(wid: i64, config: MpvInitConfig) -> Result<(Self, MpvInitInfo)> {
        let controller = Self::new();
        let info = controller.attach_and_init(wid, config)?;
        Ok((controller, info))
    }

    /// Attach libmpv to a native window ID and start the dedicated worker thread.
    /// Concurrent calls are serialized via `init_lock` and idempotent for the same `wid`.
    pub fn attach_and_init(&self, wid: i64, config: MpvInitConfig) -> Result<MpvInitInfo> {
        let _init_guard = self.init_lock.lock().map_err(|_| MpvError::WorkerClosed)?;

        // If already attached to the same window ID, return existing init info cleanly.
        {
            let guard = self.worker.lock().map_err(|_| MpvError::WorkerClosed)?;
            if let Some(ref existing) = *guard
                && existing.info.wid == wid
            {
                return Ok(existing.info.clone());
            }
        }

        // Tear down any previous worker before spawning a new one.
        self.shutdown_inner();

        let worker_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.spawn_count.fetch_add(1, Ordering::SeqCst);

        let (tx, rx) = mpsc::channel::<WorkerMsg>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(usize, FnWakeup, MpvInitInfo)>>();
        let snapshot_for_worker = Arc::clone(&self.snapshot);
        let gen_for_worker = Arc::clone(&self.generation);

        let join_handle = thread::Builder::new()
            .name("lunampv-mpv-worker".to_string())
            .spawn(move || {
                worker_loop(
                    wid,
                    config,
                    rx,
                    ready_tx,
                    snapshot_for_worker,
                    gen_for_worker,
                    worker_gen,
                )
            })?;

        let (handle_addr, wakeup_fn, info) = match ready_rx.recv() {
            Ok(Ok(data)) => data,
            Ok(Err(err)) => {
                self.generation.fetch_add(1, Ordering::SeqCst);
                let _ = join_handle.join();
                if let Ok(mut snap) = self.snapshot.lock() {
                    snap.initialized = false;
                    snap.last_error = Some(err.to_string());
                }
                return Err(err);
            }
            Err(_) => {
                self.generation.fetch_add(1, Ordering::SeqCst);
                let _ = join_handle.join();
                return Err(MpvError::WorkerClosed);
            }
        };

        let channel = Arc::new(WorkerChannel {
            tx,
            wakeup_handle: handle_addr,
            wakeup_fn,
        });

        let prev = {
            let mut guard = self.worker.lock().map_err(|_| MpvError::WorkerClosed)?;
            guard.replace(WorkerState {
                channel,
                info: info.clone(),
                join_handle: Some(join_handle),
            })
        };
        drop(prev);

        Ok(info)
    }

    pub fn is_initialized(&self) -> bool {
        self.worker
            .lock()
            .map(|g| g.is_some())
            .unwrap_or(false)
    }

    /// Total number of worker threads spawned over this controller's lifetime.
    pub fn worker_spawn_count(&self) -> u64 {
        self.spawn_count.load(Ordering::SeqCst)
    }

    fn channel(&self) -> Result<Arc<WorkerChannel>> {
        let guard = self.worker.lock().map_err(|_| MpvError::WorkerClosed)?;
        guard
            .as_ref()
            .map(|w| Arc::clone(&w.channel))
            .ok_or(MpvError::NotInitialized)
    }

    /// Non-blocking read of the latest worker-refreshed telemetry snapshot.
    pub fn telemetry(&self) -> MpvTelemetry {
        self.snapshot
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// Request an immediate fresh telemetry poll on the worker thread.
    pub fn telemetry_live(&self) -> Result<MpvTelemetry> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::GetTelemetryLive { reply })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)
    }

    /// Query extended on-demand playback & codec statistics for the Media Info HUD overlay.
    pub fn get_media_stats(&self) -> Result<MpvMediaStats> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::GetMediaStats { reply })?;
        rx.recv_timeout(MEDIA_STATS_TIMEOUT).map_err(|err| match err {
            mpsc::RecvTimeoutError::Timeout => MpvError::Api {
                code: -1,
                message: "timed out querying media stats".to_string(),
            },
            mpsc::RecvTimeoutError::Disconnected => MpvError::WorkerClosed,
        })
    }

    pub fn open_file(&self, path: &str, start_time: Option<f64>) -> Result<()> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::OpenFile {
            path: path.to_string(),
            start_time,
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn open_url(
        &self,
        url: &str,
        headers: &HashMap<String, String>,
        audio_url: Option<&str>,
        title: Option<&str>,
        start_time: Option<f64>,
    ) -> Result<()> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::OpenUrl {
            url: url.to_string(),
            headers: headers.clone(),
            audio_url: audio_url.map(ToString::to_string),
            title: title.map(ToString::to_string),
            start_time,
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn command(&self, args: &[String]) -> Result<()> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::Command {
            args: args.to_vec(),
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn command_string(&self, cmd: &str) -> Result<()> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::CommandString {
            cmd: cmd.to_string(),
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn set_property_json(&self, name: &str, value: &Value) -> Result<()> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::SetPropertyJson {
            name: name.to_string(),
            value: value.clone(),
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn get_property_json(&self, name: &str) -> Result<Value> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::GetPropertyJson {
            name: name.to_string(),
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn get_tracks(&self) -> Result<Vec<TrackInfo>> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::GetTracks { reply })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn get_chapters(&self) -> Result<Vec<ChapterInfo>> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::GetChapters { reply })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn add_subtitle(&self, path: &str) -> Result<()> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::AddSubtitle {
            path: path.to_string(),
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn screenshot(&self, mode: &str, target_dir: &Path) -> Result<String> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::Screenshot {
            mode: mode.to_string(),
            target_dir: target_dir.to_path_buf(),
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    pub fn run_benchmark(&self, duration_secs: u64) -> Result<BenchmarkReport> {
        self.run_benchmark_with_options("benchmark", 0, duration_secs, None)
    }

    pub fn run_benchmark_with_options(
        &self,
        label: &str,
        warmup_secs: u64,
        duration_secs: u64,
        output_path: Option<PathBuf>,
    ) -> Result<BenchmarkReport> {
        let ch = self.channel()?;
        let (reply, rx) = mpsc::channel();
        ch.send_and_wake(WorkerMsg::RunBenchmark {
            label: label.to_string(),
            warmup_secs,
            duration_secs,
            output_path,
            reply,
        })?;
        rx.recv().map_err(|_| MpvError::WorkerClosed)?
    }

    /// Cleanly terminate the worker thread and destroy the underlying libmpv instance.
    pub fn shutdown(&self) {
        let _init_guard = self.init_lock.lock();
        self.shutdown_inner();
    }

    fn shutdown_inner(&self) {
        // Invalidate the current worker generation first so any in-flight tick stops updating snapshot.
        self.generation.fetch_add(1, Ordering::SeqCst);

        let existing = match self.worker.lock() {
            Ok(mut guard) => guard.take(),
            Err(_) => None,
        };

        if let Some(mut state) = existing {
            let _ = state.channel.send_and_wake(WorkerMsg::Shutdown);
            if let Some(handle) = state.join_handle.take() {
                let _ = handle.join();
            }
        }

        if let Ok(mut snap) = self.snapshot.lock() {
            snap.initialized = false;
        }
    }
}

impl Drop for MpvController {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn update_snapshot(
    snapshot: &Arc<Mutex<MpvTelemetry>>,
    active_gen: &AtomicU64,
    worker_gen: u64,
    telemetry: MpvTelemetry,
) {
    if active_gen.load(Ordering::SeqCst) != worker_gen {
        return;
    }
    if let Ok(mut guard) = snapshot.lock()
        && active_gen.load(Ordering::SeqCst) == worker_gen
    {
        *guard = telemetry;
    }
}

fn worker_loop(
    wid: i64,
    config: MpvInitConfig,
    rx: Receiver<WorkerMsg>,
    ready_tx: Sender<Result<(usize, FnWakeup, MpvInitInfo)>>,
    snapshot: Arc<Mutex<MpvTelemetry>>,
    active_gen: Arc<AtomicU64>,
    worker_gen: u64,
) {
    let mut inst = match MpvInstance::create_and_init(wid, &config) {
        Ok((inst, info)) => {
            update_snapshot(&snapshot, &active_gen, worker_gen, inst.telemetry());
            let _ = ready_tx.send(Ok((inst.handle as usize, inst.api.wakeup, info)));
            inst
        }
        Err(err) => {
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    let mut active_bench: Option<ActiveBench> = None;
    let mut last_snapshot_at = Instant::now();
    let mut last_active_playback = false;
    let mut pending_event_refresh = false;

    loop {
        let mut mutated = pending_event_refresh;
        pending_event_refresh = false;
        while let Ok(msg) = rx.try_recv() {
            match msg {
                WorkerMsg::OpenFile {
                    path,
                    start_time,
                    reply,
                } => {
                    let res = inst.open_file(&path, start_time);
                    inst.last_error = res.as_ref().err().map(ToString::to_string);
                    mutated = true;
                    let _ = reply.send(res);
                }
                WorkerMsg::OpenUrl {
                    url,
                    headers,
                    audio_url,
                    title,
                    start_time,
                    reply,
                } => {
                    let res = inst.open_url(
                        &url,
                        &headers,
                        audio_url.as_deref(),
                        title.as_deref(),
                        start_time,
                    );
                    inst.last_error = res.as_ref().err().map(ToString::to_string);
                    mutated = true;
                    let _ = reply.send(res);
                }
                WorkerMsg::Command { args, reply } => {
                    let res = inst.command_owned(&args);
                    inst.last_error = res.as_ref().err().map(ToString::to_string);
                    mutated = true;
                    let _ = reply.send(res);
                }
                WorkerMsg::CommandString { cmd, reply } => {
                    let res = inst.command_string(&cmd);
                    inst.last_error = res.as_ref().err().map(ToString::to_string);
                    mutated = true;
                    let _ = reply.send(res);
                }
                WorkerMsg::SetPropertyJson { name, value, reply } => {
                    let res = inst.set_property_json(&name, &value);
                    inst.last_error = res.as_ref().err().map(ToString::to_string);
                    mutated = true;
                    let _ = reply.send(res);
                }
                WorkerMsg::GetPropertyJson { name, reply } => {
                    let res = inst.get_property_json(&name);
                    let _ = reply.send(res);
                }
                WorkerMsg::GetTelemetryLive { reply } => {
                    let current = inst.telemetry();
                    update_snapshot(&snapshot, &active_gen, worker_gen, current.clone());
                    last_snapshot_at = Instant::now();
                    let _ = reply.send(current);
                }
                WorkerMsg::GetMediaStats { reply } => {
                    let _ = reply.send(inst.media_stats());
                }
                WorkerMsg::GetTracks { reply } => {
                    let res = inst
                        .get_property_json("track-list")
                        .and_then(|val| parse_track_list(&val));
                    let _ = reply.send(res);
                }
                WorkerMsg::GetChapters { reply } => {
                    let res = inst
                        .get_property_json("chapter-list")
                        .and_then(|val| parse_chapter_list(&val));
                    let _ = reply.send(res);
                }
                WorkerMsg::AddSubtitle { path, reply } => {
                    let res = inst.add_subtitle(&path);
                    inst.last_error = res.as_ref().err().map(ToString::to_string);
                    mutated = true;
                    let _ = reply.send(res);
                }
                WorkerMsg::Screenshot {
                    mode,
                    target_dir,
                    reply,
                } => {
                    let res = inst.screenshot(&mode, &target_dir);
                    inst.last_error = res.as_ref().err().map(ToString::to_string);
                    let _ = reply.send(res);
                }
                WorkerMsg::RunBenchmark {
                    label,
                    warmup_secs,
                    duration_secs,
                    output_path,
                    reply,
                } => {
                    if active_bench.is_some() {
                        let _ = reply.send(Err(MpvError::InvalidArgument(
                            "benchmark is already running".to_string(),
                        )));
                        continue;
                    }
                    let now = Instant::now();
                    active_bench = Some(ActiveBench {
                        label,
                        warmup_secs,
                        duration_secs: duration_secs.max(1),
                        output_path,
                        started_at: now,
                        warmup_done: warmup_secs == 0,
                        last_sample_at: now,
                        acc: if warmup_secs == 0 {
                            Some(BenchmarkAccumulator::begin(inst.telemetry()))
                        } else {
                            None
                        },
                        reply,
                    });
                }
                WorkerMsg::Shutdown => {
                    return;
                }
            }
        }

        if let Some(mut bench) = active_bench.take() {
            let elapsed = bench.started_at.elapsed();
            if !bench.warmup_done {
                if elapsed >= Duration::from_secs(bench.warmup_secs) {
                    bench.warmup_done = true;
                    bench.last_sample_at = Instant::now();
                    bench.acc = Some(BenchmarkAccumulator::begin(inst.telemetry()));
                }
                active_bench = Some(bench);
            } else {
                let sample_elapsed = elapsed.saturating_sub(Duration::from_secs(bench.warmup_secs));
                if bench.last_sample_at.elapsed() >= BENCHMARK_SAMPLE_INTERVAL {
                    bench.last_sample_at = Instant::now();
                    if let Some(ref mut acc) = bench.acc {
                        acc.push(inst.telemetry());
                    }
                }
                if sample_elapsed >= Duration::from_secs(bench.duration_secs) {
                    let mut acc = bench
                        .acc
                        .unwrap_or_else(|| BenchmarkAccumulator::begin(inst.telemetry()));
                    acc.push(inst.telemetry());
                    let report = acc.finalize(bench.label, bench.duration_secs, bench.warmup_secs);
                    let write_res = if let Some(out_path) = bench.output_path {
                        if let Some(parent) = out_path.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        serde_json::to_string_pretty(&report)
                            .map_err(|e| MpvError::Io(std::io::Error::other(e)))
                            .and_then(|json| std::fs::write(&out_path, json).map_err(MpvError::Io))
                    } else {
                        Ok(())
                    };
                    match write_res {
                        Ok(()) => {
                            let _ = bench.reply.send(Ok(report));
                        }
                        Err(err) => {
                            let _ = bench.reply.send(Err(err));
                        }
                    }
                } else {
                    active_bench = Some(bench);
                }
            }
        }

        let refresh_interval = if last_active_playback {
            SNAPSHOT_REFRESH_ACTIVE
        } else {
            SNAPSHOT_REFRESH_IDLE
        };
        if mutated || last_snapshot_at.elapsed() >= refresh_interval {
            last_snapshot_at = Instant::now();
            let current = inst.telemetry();
            last_active_playback = !current.idle_active && !current.pause && !current.path.is_empty();
            update_snapshot(&snapshot, &active_gen, worker_gen, current);
        }

        if inst.drain_events(0.04) {
            pending_event_refresh = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_live_stream_url;

    #[test]
    fn detects_live_http_mkv_urls_without_false_positives() {
        assert!(is_live_stream_url(
            "http://192.0.2.10:51234/live/abc123.mkv?token=deadbeef&live=1"
        ));
        assert!(is_live_stream_url(
            "http://192.0.2.15:8080/live/stream.mkv"
        ));
        assert!(!is_live_stream_url(
            "http://192.0.2.10:51234/stream/abc123?token=deadbeef"
        ));
        assert!(!is_live_stream_url("https://www.bilibili.com/video/BV1xx"));
        assert!(!is_live_stream_url("/media/demo/movie.mkv"));
    }
}
