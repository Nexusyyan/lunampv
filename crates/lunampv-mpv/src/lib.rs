//! Production dynamic libmpv controller and telemetry engine for LunaMPV.

pub mod controller;
pub mod ffi;
pub mod types;

pub use controller::MpvController;
pub use ffi::{
    find_existing_libmpv_path, resolve_libmpv_candidates, resolve_libmpv_candidates_for_os,
    resolve_libmpv_path,
};
pub use types::{
    BenchmarkAccumulator, BenchmarkReport, ChapterInfo, MpvError, MpvInitConfig, MpvInitInfo,
    MpvMediaStats, MpvTelemetry, Result, TrackInfo, format_extra_http_headers, format_http_headers,
    format_shader_list, format_shader_list_with_sep, parse_chapter_list, parse_custom_option,
    parse_track_list, validate_screenshot_mode,
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::collections::HashMap;
    use std::path::Path;

    #[test]
    fn parse_track_list_extracts_video_audio_and_subtitle_tracks() {
        let raw = json!([
            {
                "id": 1,
                "type": "video",
                "title": "Main HEVC",
                "lang": "und",
                "codec": "hevc",
                "selected": true,
                "external": false,
                "default": true,
                "forced": false,
                "demux-w": 3840,
                "demux-h": 2160,
                "demux-fps": 23.976
            },
            {
                "id": 1,
                "type": "audio",
                "title": "Japanese FLAC",
                "lang": "jpn",
                "codec": "flac",
                "selected": true,
                "external": false,
                "default": true,
                "forced": false,
                "demux-channel-count": 6,
                "demux-samplerate": 48000
            },
            {
                "id": 2,
                "type": "sub",
                "title": "Simplified Chinese ASS",
                "lang": "chi",
                "codec": "ass",
                "selected": false,
                "external": true,
                "default": false,
                "forced": false
            }
        ]);

        let tracks = parse_track_list(&raw).expect("parse tracks");
        assert_eq!(tracks.len(), 3);
        assert_eq!(tracks[0].track_type, "video");
        assert_eq!(tracks[0].demux_w, Some(3840));
        assert_eq!(tracks[0].demux_h, Some(2160));
        assert!(tracks[0].selected);

        assert_eq!(tracks[1].track_type, "audio");
        assert_eq!(tracks[1].audio_channels, Some(6));
        assert_eq!(tracks[1].sample_rate, Some(48000));

        assert_eq!(tracks[2].track_type, "sub");
        assert!(tracks[2].external);
        assert_eq!(tracks[2].lang.as_deref(), Some("chi"));

        // Also accepts JSON-encoded string form.
        let as_string = Value::String(raw.to_string());
        let tracks_from_str = parse_track_list(&as_string).expect("parse string tracks");
        assert_eq!(tracks_from_str, tracks);
    }

    #[test]
    fn parse_chapter_list_handles_titles_and_fallbacks() {
        let raw = json!([
            { "title": "Opening", "time": 0.0 },
            { "title": "", "time": 90.5 },
            { "time": 1320.25 }
        ]);

        let chapters = parse_chapter_list(&raw).expect("parse chapters");
        assert_eq!(chapters.len(), 3);
        assert_eq!(chapters[0].title, "Opening");
        assert!((chapters[0].time - 0.0).abs() < f64::EPSILON);
        assert_eq!(chapters[1].title, "Chapter 2");
        assert!((chapters[1].time - 90.5).abs() < f64::EPSILON);
        assert_eq!(chapters[2].index, 2);
        assert_eq!(chapters[2].title, "Chapter 3");
    }

    #[test]
    fn shader_list_formatting_and_http_headers_sanitize() {
        let paths = vec![
            " /shaders/ArtCNN.glsl ".to_string(),
            "".to_string(),
            "/shaders/KrigBilateral.glsl".to_string(),
        ];
        assert_eq!(
            format_shader_list_with_sep(&paths, ':'),
            "/shaders/ArtCNN.glsl:/shaders/KrigBilateral.glsl"
        );
        assert_eq!(
            format_shader_list_with_sep(&paths, ';'),
            "/shaders/ArtCNN.glsl;/shaders/KrigBilateral.glsl"
        );

        let mut headers = HashMap::new();
        headers.insert("Referer".to_string(), "https://example.com\r\nX-Injected: 1".to_string());
        headers.insert("User-Agent".to_string(), "LunaMPV/0.1".to_string());
        headers.insert("Origin".to_string(), "https://example.com".to_string());
        let formatted = format_http_headers(&headers);
        assert_eq!(formatted.len(), 3);
        assert!(!formatted[1].contains('\r'));
        assert!(!formatted[1].contains('\n'));
        assert_eq!(formatted[2], "User-Agent: LunaMPV/0.1");

        let extra = format_extra_http_headers(&headers);
        assert_eq!(extra, vec!["Origin: https://example.com".to_string()]);

        assert_eq!(
            parse_custom_option("--deband=yes"),
            Some(("deband".to_string(), "yes".to_string()))
        );
        assert_eq!(
            parse_custom_option("interpolation"),
            Some(("interpolation".to_string(), "yes".to_string()))
        );
        assert_eq!(parse_custom_option("# comment"), None);
    }

    #[test]
    fn library_path_resolution_prioritizes_env_bundle_and_workspace() {
        let mac_candidates = resolve_libmpv_candidates_for_os(
            Some(Path::new("/Applications/LunaMPV.app/Contents/MacOS")),
            Some("/custom/libmpv.2.dylib"),
            Some(Path::new("/repo/lunampv")),
            "macos",
        );
        assert_eq!(mac_candidates[0], Path::new("/custom/libmpv.2.dylib"));
        assert!(
            mac_candidates
                .iter()
                .any(|p| p.to_string_lossy().ends_with("Frameworks/libmpv.2.dylib"))
        );
        assert!(
            mac_candidates
                .iter()
                .any(|p| p.to_string_lossy().ends_with("Resources/runtime/macos/libmpv.2.dylib"))
        );
        assert!(
            mac_candidates
                .iter()
                .any(|p| p.to_string_lossy().ends_with("src-tauri/runtime/macos/libmpv.2.dylib"))
        );

        let win_candidates = resolve_libmpv_candidates_for_os(
            Some(Path::new("C:/LunaMPV")),
            None,
            Some(Path::new("C:/dev/lunampv")),
            "windows",
        );
        assert!(
            win_candidates
                .iter()
                .any(|p| p.to_string_lossy().ends_with("libmpv-2.dll"))
        );
        assert!(
            win_candidates
                .iter()
                .any(|p| p.to_string_lossy().contains("runtime/windows/libmpv-2.dll"))
        );
    }

    #[test]
    fn benchmark_accumulator_computes_deltas_and_fps_stats() {
        let initial = MpvTelemetry {
            current_vo: "gpu-next".to_string(),
            gpu_context: "macvk".to_string(),
            vo_drop: 4,
            dec_drop: 2,
            vo_delayed: 1,
            ..MpvTelemetry::default()
        };

        let mut acc = BenchmarkAccumulator::begin(initial);
        acc.push(MpvTelemetry {
            current_vo: "gpu-next".to_string(),
            gpu_context: "macvk".to_string(),
            estimated_vf_fps: 59.8,
            vo_drop: 4,
            dec_drop: 2,
            vo_delayed: 2,
            ..MpvTelemetry::default()
        });
        acc.push(MpvTelemetry {
            current_vo: "gpu-next".to_string(),
            gpu_context: "macvk".to_string(),
            estimated_vf_fps: 60.2,
            vo_drop: 4,
            dec_drop: 2,
            vo_delayed: 4,
            ..MpvTelemetry::default()
        });

        let report = acc.finalize("smoke".to_string(), 15, 0);
        assert!(report.pass_zero_drops);
        assert_eq!(report.vo_drop_delta, 0);
        assert_eq!(report.dec_drop_delta, 0);
        assert_eq!(report.vo_delayed_delta, 3);
        assert_eq!(report.sample_count, 2);
        assert!((report.avg_vf_fps - 60.0).abs() < 0.001);
        assert!((report.min_vf_fps - 59.8).abs() < 0.001);
        assert!((report.max_vf_fps - 60.2).abs() < 0.001);
    }

    #[test]
    fn headless_real_libmpv_load_init_and_property_roundtrip() {
        let Some(lib_path) = find_existing_libmpv_path() else {
            // Skip gracefully on environments without prebuilt runtime binary.
            return;
        };
        assert!(lib_path.exists());

        let config = MpvInitConfig {
            vo: "null".to_string(),
            ao: Some("null".to_string()),
            volume: 85.0,
            speed: 1.25,
            mute: true,
            ..MpvInitConfig::default()
        };

        let (controller, info) =
            MpvController::spawn(0, config).expect("headless libmpv attach and init");
        assert!(controller.is_initialized());
        assert!(!info.api_version.is_empty());

        // Non-blocking snapshot should reflect initialized state immediately.
        let snap = controller.telemetry();
        assert!(snap.initialized);
        assert!(snap.idle_active);
        assert!(snap.mute);
        assert!((snap.volume - 85.0).abs() < 0.5);
        assert!((snap.speed - 1.25).abs() < 0.01);

        // Typed JSON property round-trips via MPV_FORMAT_NODE / Flag / Double.
        controller
            .set_property_json("volume", &json!(72.0))
            .expect("set volume");
        let vol = controller
            .get_property_json("volume")
            .expect("get volume");
        assert!((vol.as_f64().unwrap_or(0.0) - 72.0).abs() < 0.5);

        controller
            .set_property_json("mute", &json!(false))
            .expect("set mute false");
        let muted = controller.get_property_json("mute").expect("get mute");
        assert_eq!(muted.as_bool(), Some(false));

        // Verify safe network defaults: built-in ytdl hook disabled and experimental curl-enabled off when present.
        assert_eq!(
            controller.get_property_json("ytdl").ok().and_then(|v| v.as_bool()),
            Some(false)
        );
        if let Ok(curl_val) = controller.get_property_json("curl-enabled") {
            assert_eq!(curl_val.as_bool(), Some(false));
        }

        // Typed JSON array round-trip via MpvNodeArena -> MPV_FORMAT_NODE_ARRAY.
        controller
            .set_property_json(
                "http-header-fields",
                &json!(["Referer: https://example.com", "User-Agent: LunaMPV/0.1"]),
            )
            .expect("set http-header-fields array");
        let headers = controller
            .get_property_json("http-header-fields")
            .expect("get http-header-fields");
        assert_eq!(
            headers,
            json!(["Referer: https://example.com", "User-Agent: LunaMPV/0.1"])
        );

        // Idempotent attach_and_init with same wid returns existing init info cleanly.
        let info_again = controller
            .attach_and_init(0, MpvInitConfig::default())
            .expect("idempotent attach");
        assert_eq!(info_again.libmpv_path, info.libmpv_path);

        // Track and chapter queries work cleanly in idle state.
        let tracks = controller.get_tracks().expect("get tracks");
        assert!(tracks.is_empty());
        let chapters = controller.get_chapters().expect("get chapters");
        assert!(chapters.is_empty());

        // Short 1s benchmark completes cleanly and reports zero frame drops.
        let bench = controller.run_benchmark(1).expect("run 1s benchmark");
        assert_eq!(bench.duration_secs, 1);
        assert!(bench.pass_zero_drops);

        // Explicit shutdown destroys libmpv cleanly without hanging.
        controller.shutdown();
        assert!(!controller.is_initialized());
        assert!(!controller.telemetry().initialized);
    }

    #[test]
    fn uninitialized_controller_is_non_blocking_and_validates_config() {
        let ctrl = MpvController::new();
        assert!(!ctrl.is_initialized());
        assert!(!ctrl.telemetry().initialized);
        assert!(matches!(
            ctrl.open_file("/tmp/demo.mp4", None),
            Err(MpvError::NotInitialized)
        ));

        let cfg = MpvInitConfig::default();
        assert_eq!(
            cfg.resolved_gpu_backend("macos"),
            ("vulkan".to_string(), Some("macvk".to_string()))
        );
        assert_eq!(
            cfg.resolved_gpu_backend("windows"),
            ("vulkan,d3d11".to_string(), None)
        );
        assert_eq!(cfg.resolved_hwdec("macos"), "videotoolbox-copy");
        assert_eq!(cfg.resolved_hwdec("windows"), "d3d11va-copy");

        assert!(validate_screenshot_mode("subtitles").is_ok());
        assert!(validate_screenshot_mode("video").is_ok());
        assert!(validate_screenshot_mode("window").is_ok());
        assert!(validate_screenshot_mode("invalid").is_err());
    }

    #[test]
    fn concurrent_attach_and_init_spawns_single_worker_and_preserves_snapshot() {
        let Some(_) = find_existing_libmpv_path() else {
            return;
        };

        let controller = std::sync::Arc::new(MpvController::new());
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let mut handles = Vec::new();

        for _ in 0..4 {
            let ctrl = std::sync::Arc::clone(&controller);
            let bar = std::sync::Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                let cfg = MpvInitConfig {
                    vo: "null".to_string(),
                    ao: Some("null".to_string()),
                    volume: 90.0,
                    ..MpvInitConfig::default()
                };
                bar.wait();
                ctrl.attach_and_init(0, cfg)
            }));
        }

        let mut infos = Vec::new();
        for h in handles {
            infos.push(h.join().expect("thread join").expect("attach ok"));
        }

        // Strictly ONE worker must have been spawned despite 4 concurrent callers.
        assert_eq!(controller.worker_spawn_count(), 1);
        for info in &infos {
            assert_eq!(info.wid, 0);
            assert_eq!(info.libmpv_path, infos[0].libmpv_path);
        }

        // Mutate state and ensure periodic snapshot refreshes stay consistent (no stale worker interference).
        controller
            .set_property_json("volume", &json!(42.0))
            .expect("set volume 42");
        std::thread::sleep(std::time::Duration::from_millis(260));
        let snap = controller.telemetry();
        assert!(snap.initialized);
        assert!((snap.volume - 42.0).abs() < 0.5);

        // Shutdown invalidates generation cleanly; re-attaching spawns generation #2.
        controller.shutdown();
        assert!(!controller.is_initialized());
        assert!(!controller.telemetry().initialized);

        let reinit_cfg = MpvInitConfig {
            vo: "null".to_string(),
            ao: Some("null".to_string()),
            volume: 65.0,
            ..MpvInitConfig::default()
        };
        controller
            .attach_and_init(0, reinit_cfg)
            .expect("re-attach after shutdown");
        assert_eq!(controller.worker_spawn_count(), 2);
        assert!((controller.telemetry().volume - 65.0).abs() < 0.5);

        controller.shutdown();
    }
}
