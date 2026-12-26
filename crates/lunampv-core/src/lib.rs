//! LunaMPV core configuration, persistence, history, playlist, and keymap presets.

pub mod history;
pub mod keymaps;
pub mod playlist;
pub mod settings;
pub mod store;

pub use history::{
    HistoryEntry, HistoryFile, MAX_HISTORY_ITEMS, WATCH_LATER_COMPLETE_RATIO,
    compute_saved_position, is_ephemeral_stream_url, normalize_history_path,
};
pub use keymaps::{KeyBinding, KeymapPreset, iina_bindings, potplayer_bindings};
pub use playlist::{PlaylistItem, PlaylistState};
pub use settings::{
    AppSettings, DEFAULT_AUTO_HIDE_MS, DEFAULT_SPEED, DEFAULT_VOLUME, MAX_WINDOW_HEIGHT,
    MAX_WINDOW_WIDTH, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, SETTINGS_SCHEMA_VERSION, SettingsPatch,
    resolve_platform_gpu_backend, resolve_platform_hwdec,
};
pub use store::{
    CoreError, CoreStore, PROFILE_ENV_VAR, Result, atomic_write_json, resolve_data_dir,
    resolve_data_dir_with_profile,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_store_dir(tag: &str) -> PathBuf {
        let n = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "lunampv-core-test-{}-{}-{}",
            std::process::id(),
            tag,
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn default_settings_and_platform_resolution() {
        let defaults = AppSettings::default();
        assert_eq!(defaults.locale, "auto");
        assert_eq!(defaults.theme, "system");
        assert_eq!(defaults.keymap_preset, "iina");
        assert_eq!(defaults.overlay_mode, "single");
        assert_eq!(defaults.glass_mode, "css");
        assert_eq!(defaults.auto_hide_ms, 2400);
        assert!(defaults.watch_later_enabled);
        assert!(defaults.keyframe_seek);
        assert_eq!(defaults.hwdec, "auto-copy");
        assert_eq!(defaults.gpu_api, "auto");
        assert_eq!(defaults.screenshot_dir, None);
        assert_eq!(defaults.tray_click_action, "popover");
        assert!((defaults.volume - 100.0).abs() < f64::EPSILON);
        assert!((defaults.speed - 1.0).abs() < f64::EPSILON);
        assert!(!defaults.muted);
        assert!(!defaults.update_proxy_enabled);
        assert!(defaults.custom_mpv_options.is_empty());
        assert_eq!(defaults.window_x, None);
        assert_eq!(defaults.window_y, None);
        assert_eq!(defaults.window_width, None);
        assert_eq!(defaults.window_height, None);
        assert!(!defaults.window_maximized);

        assert_eq!(
            resolve_platform_hwdec("auto-copy", "macos"),
            "videotoolbox-copy"
        );
        assert_eq!(
            resolve_platform_hwdec("auto-copy", "windows"),
            "d3d11va-copy"
        );
        assert_eq!(resolve_platform_hwdec("no", "macos"), "no");

        assert_eq!(
            resolve_platform_gpu_backend("auto", "macos"),
            ("vulkan".to_string(), Some("macvk".to_string()))
        );
        assert_eq!(
            resolve_platform_gpu_backend("auto", "windows"),
            ("vulkan,d3d11".to_string(), None)
        );
        assert_eq!(
            resolve_platform_gpu_backend("d3d11", "windows"),
            ("d3d11".to_string(), None)
        );
    }

    #[test]
    fn settings_patch_merges_partially_and_persists_atomically() {
        let dir = temp_store_dir("patch");
        let store = CoreStore::open(&dir).expect("open store");

        let patch: SettingsPatch = serde_json::from_str(
            r#"{
                "locale": "zh-CN",
                "theme": "dark",
                "keymapPreset": "potplayer",
                "keyframeSeek": false,
                "glass_mode": "native",
                "auto_hide_ms": 100,
                "volume": 250.0,
                "speed": 10.0,
                "screenshot_dir": "/tmp/shots",
                "custom_mpv_options": ["  deband=yes  ", ""]
            }"#,
        )
        .expect("parse settings patch");

        let updated = store.update_settings(patch).expect("apply patch");
        assert_eq!(updated.locale, "zh-CN");
        assert_eq!(updated.theme, "dark");
        assert_eq!(updated.keymap_preset, "potplayer");
        assert!(!updated.keyframe_seek);
        assert_eq!(updated.glass_mode, "native");
        assert_eq!(updated.auto_hide_ms, 500);
        assert!((updated.volume - 150.0).abs() < f64::EPSILON);
        assert!((updated.speed - 4.0).abs() < f64::EPSILON);
        assert_eq!(updated.screenshot_dir.as_deref(), Some("/tmp/shots"));
        assert_eq!(updated.custom_mpv_options, vec!["deband=yes".to_string()]);
        assert_eq!(updated.overlay_mode, "single");

        // Clear screenshot_dir explicitly via null while preserving other fields.
        let clear_patch: SettingsPatch =
            serde_json::from_str(r#"{"screenshot_dir": null, "muted": true}"#)
                .expect("parse clear patch");
        let updated2 = store.update_settings(clear_patch).expect("apply clear");
        assert_eq!(updated2.screenshot_dir, None);
        assert!(updated2.muted);
        assert_eq!(updated2.keymap_preset, "potplayer");

        // Reload from disk and verify atomic persistence left no temp files.
        let reloaded = CoreStore::open(&dir).expect("reopen store");
        assert_eq!(reloaded.settings().expect("read settings"), updated2);

        let leftover_tmps: Vec<_> = fs::read_dir(&dir)
            .expect("list dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_migration_handles_legacy_partial_and_corrupt_json() {
        let dir = temp_store_dir("migrate");
        // Legacy partial config missing newer fields and with invalid enum values.
        fs::write(
            dir.join("settings.json"),
            r#"{"locale":"zh","theme":"neon","volume":82.5,"unknown_future_field":123}"#,
        )
        .expect("write legacy config");

        let store = CoreStore::open(&dir).expect("open migrated store");
        let settings = store.settings().expect("read migrated");
        assert_eq!(settings.schema_version, SETTINGS_SCHEMA_VERSION);
        assert_eq!(settings.locale, "zh-CN");
        assert_eq!(settings.theme, "system");
        assert!((settings.volume - 82.5).abs() < f64::EPSILON);
        assert_eq!(settings.auto_hide_ms, DEFAULT_AUTO_HIDE_MS);
        assert!(settings.watch_later_enabled);

        // Corrupt JSON backs up original bytes to `.corrupt.<ts>` before falling back to defaults.
        let dir2 = temp_store_dir("corrupt");
        fs::write(dir2.join("settings.json"), "{not valid json").expect("write corrupt");
        fs::write(dir2.join("history.json"), "broken history").expect("write corrupt history");
        let store2 = CoreStore::open(&dir2).expect("open corrupt fallback");
        assert_eq!(
            store2.settings().expect("read fallback"),
            AppSettings::default()
        );
        assert_eq!(store2.corrupt_backups().len(), 2);
        let settings_backup = store2
            .corrupt_backups()
            .iter()
            .find(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("settings.json.corrupt."))
            })
            .expect("settings corrupt backup exists");
        assert_eq!(
            fs::read_to_string(settings_backup).expect("read backup"),
            "{not valid json"
        );
        let history_backup = store2
            .corrupt_backups()
            .iter()
            .find(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("history.json.corrupt."))
            })
            .expect("history corrupt backup exists");
        assert_eq!(
            fs::read_to_string(history_backup).expect("read history backup"),
            "broken history"
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn window_bounds_serialization_clamping_and_partial_patches() {
        let dir = temp_store_dir("window-bounds");
        let store = CoreStore::open(&dir).expect("open store");

        // Clamps out-of-range dimensions cleanly.
        let low_patch: SettingsPatch = serde_json::from_str(
            r#"{
                "window_x": -120,
                "window_y": 48,
                "window_width": 200,
                "window_height": 100,
                "window_maximized": false
            }"#,
        )
        .expect("parse low window bounds");
        let clamped_low = store.update_settings(low_patch).expect("apply low bounds");
        assert_eq!(clamped_low.window_x, Some(-120));
        assert_eq!(clamped_low.window_y, Some(48));
        assert_eq!(clamped_low.window_width, Some(MIN_WINDOW_WIDTH));
        assert_eq!(clamped_low.window_height, Some(MIN_WINDOW_HEIGHT));
        assert!(!clamped_low.window_maximized);

        let high_patch: SettingsPatch = serde_json::from_str(
            r#"{
                "windowWidth": 99999,
                "windowHeight": 88888,
                "windowMaximized": true
            }"#,
        )
        .expect("parse high window bounds");
        let clamped_high = store
            .update_settings(high_patch)
            .expect("apply high bounds");
        assert_eq!(clamped_high.window_x, Some(-120));
        assert_eq!(clamped_high.window_y, Some(48));
        assert_eq!(clamped_high.window_width, Some(MAX_WINDOW_WIDTH));
        assert_eq!(clamped_high.window_height, Some(MAX_WINDOW_HEIGHT));
        assert!(clamped_high.window_maximized);

        // Partial playback-only patch preserves stored window geometry cleanly.
        let playback_patch = SettingsPatch {
            volume: Some(65.0),
            speed: Some(1.25),
            muted: Some(true),
            ..SettingsPatch::default()
        };
        let after_playback = store
            .update_settings(playback_patch)
            .expect("apply playback patch");
        assert!((after_playback.volume - 65.0).abs() < f64::EPSILON);
        assert!((after_playback.speed - 1.25).abs() < f64::EPSILON);
        assert!(after_playback.muted);
        assert_eq!(after_playback.window_x, Some(-120));
        assert_eq!(after_playback.window_y, Some(48));
        assert_eq!(after_playback.window_width, Some(MAX_WINDOW_WIDTH));
        assert_eq!(after_playback.window_height, Some(MAX_WINDOW_HEIGHT));
        assert!(after_playback.window_maximized);

        // Reload from disk and verify exact round-trip serialization.
        let reloaded = CoreStore::open(&dir)
            .expect("reopen store")
            .settings()
            .expect("read reloaded settings");
        assert_eq!(reloaded, after_playback);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_dedup_limit_and_watch_later_95_percent_threshold() {
        let dir = temp_store_dir("history");
        let store = CoreStore::open(&dir).expect("open store");

        store
            .save_progress("/media/ep01.mkv", "Episode 1", 120.0, 1000.0)
            .expect("save ep01");
        store
            .save_progress("/media/ep02.mkv", "Episode 2", 940.0, 1000.0)
            .expect("save ep02");
        assert_eq!(
            store.resume_position("/media/ep02.mkv").expect("resume"),
            Some(940.0)
        );

        // >= 95% complete auto-clears watch-later position to 0.0.
        store
            .save_progress("/media/ep02.mkv", "Episode 2", 950.0, 1000.0)
            .expect("save ep02 finished");
        assert_eq!(
            store.resume_position("/media/ep02.mkv").expect("cleared"),
            None
        );

        // Re-opening ep01 moves it back to index 0 without duplicating.
        let items = store
            .save_progress("/media/ep01.mkv", "Episode 1", 300.0, 1000.0)
            .expect("update ep01");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].path, "/media/ep01.mkv");
        assert!((items[0].last_position - 300.0).abs() < f64::EPSILON);

        // Enforce 50-item cap.
        for i in 0..60 {
            store
                .save_progress(&format!("/media/movie_{i}.mp4"), "", 15.0, 120.0)
                .expect("save item");
        }
        let capped = store.history().expect("list history");
        assert_eq!(capped.len(), MAX_HISTORY_ITEMS);
        assert_eq!(capped[0].path, "/media/movie_59.mp4");
        assert_eq!(capped[0].title, "movie_59.mp4");

        // Disabling watch_later suppresses resume position.
        store
            .update_settings(SettingsPatch {
                watch_later_enabled: Some(false),
                ..SettingsPatch::default()
            })
            .expect("disable watch later");
        assert_eq!(
            store
                .resume_position("/media/movie_59.mp4")
                .expect("disabled"),
            None
        );

        store.clear_history().expect("clear");
        assert!(store.history().expect("empty").is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_filters_ephemeral_signed_streams_and_deduplicates_canonical_bilibili_urls() {
        assert!(is_ephemeral_stream_url(
            "https://upos-sz-mirrorcoso1.bilivideo.com/upgcxcode/75/76/44677597675/44677597675-1-30120.m4s?deadline=1798001097&upsig=abc"
        ));
        assert!(is_ephemeral_stream_url(
            "https://b-baaa.edge.mountaintoys.cn:4483/video.m4s?os=mcdn"
        ));
        assert!(is_ephemeral_stream_url(
            "http://192.168.1.50:49152/stream?token=deadbeef"
        ));
        assert!(!is_ephemeral_stream_url(
            "https://www.bilibili.com/video/BV1oSUyz4EJN"
        ));
        assert!(!is_ephemeral_stream_url("/Users/demo/movie.mkv"));

        assert_eq!(
            normalize_history_path(
                "https://www.bilibili.com/video/BV1oSUyz4EJN/?p=1&spm_id_from=333.1007"
            ),
            "https://www.bilibili.com/video/BV1oSUyz4EJN"
        );
        assert_eq!(
            normalize_history_path(
                "https://www.bilibili.com/video/BV1oSUyz4EJN/?p=3&vd_source=abc"
            ),
            "https://www.bilibili.com/video/BV1oSUyz4EJN?p=3"
        );

        let dir = temp_store_dir("history-online");
        let store = CoreStore::open(&dir).expect("open store");

        // Ephemeral signed CDN URL must be ignored cleanly.
        let after_ephemeral = store
            .save_progress(
                "https://cn-gddg-ct-01-12.bilivideo.com/v-1-30120.m4s?deadline=123&upsig=xyz",
                "GPU Report",
                12.0,
                128.0,
            )
            .expect("save ephemeral");
        assert!(after_ephemeral.is_empty());

        // Canonical Bilibili URLs with different tracking params deduplicate into one entry.
        store
            .save_progress(
                "https://www.bilibili.com/video/BV1oSUyz4EJN?spm_id_from=1",
                "GPU Report",
                7.0,
                128.0,
            )
            .expect("save first");
        let items = store
            .save_progress(
                "https://www.bilibili.com/video/BV1oSUyz4EJN/?p=1&vd_source=2",
                "GPU Report",
                28.0,
                128.0,
            )
            .expect("save second");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].path, "https://www.bilibili.com/video/BV1oSUyz4EJN");
        assert!((items[0].last_position - 28.0).abs() < f64::EPSILON);

        // Legacy persisted history containing signed `.m4s` duplicates is pruned automatically on sanitize.
        let mut legacy = HistoryFile {
            items: vec![
                HistoryEntry {
                    path: "https://upos-sz-mirror.bilivideo.com/a-1-30080.m4s?upsig=1".to_string(),
                    title: "Dup 1".to_string(),
                    last_position: 7.0,
                    duration: 128.0,
                    updated_at: "2026-12-23T01:00:00Z".to_string(),
                },
                HistoryEntry {
                    path: "/media/sample.mp4".to_string(),
                    title: "sample.mp4".to_string(),
                    last_position: 10.0,
                    duration: 25.0,
                    updated_at: "2026-12-23T00:00:00Z".to_string(),
                },
            ],
        };
        legacy.sanitize();
        assert_eq!(legacy.items.len(), 1);
        assert_eq!(legacy.items[0].path, "/media/sample.mp4");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn playlist_bounds_navigation_and_persistence() {
        let dir = temp_store_dir("playlist");
        let store = CoreStore::open(&dir).expect("open store");

        let mut pl = PlaylistState {
            items: vec![
                PlaylistItem {
                    path: "/videos/a.mkv".to_string(),
                    title: "A".to_string(),
                    duration: Some(120.0),
                },
                PlaylistItem {
                    path: "/videos/b.mkv".to_string(),
                    title: "".to_string(),
                    duration: Some(-5.0),
                },
            ],
            current_index: Some(99),
            ..PlaylistState::default()
        };

        let saved = store.set_playlist(pl.clone()).expect("save playlist");
        assert_eq!(saved.current_index, Some(1));
        assert_eq!(saved.items[1].title, "b.mkv");
        assert_eq!(saved.items[1].duration, None);

        pl = saved;
        assert_eq!(pl.next_index(), None);
        assert_eq!(pl.prev_index(), Some(0));
        assert_eq!(pl.advance_prev().map(|i| i.path.as_str()), Some("/videos/a.mkv"));
        assert_eq!(pl.advance_next().map(|i| i.path.as_str()), Some("/videos/b.mkv"));

        // Removing earlier item shifts current_index down cleanly.
        assert!(pl.remove(0).is_some());
        assert_eq!(pl.current_index, Some(0));
        assert_eq!(pl.current().map(|i| i.path.as_str()), Some("/videos/b.mkv"));

        // Removing final item clears current_index to None.
        assert!(pl.remove(0).is_some());
        assert_eq!(pl.current_index, None);

        let reloaded = CoreStore::open(&dir).expect("reopen");
        assert_eq!(reloaded.playlist().expect("read").items.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn keymap_presets_export_structured_bindings() {
        let iina = KeymapPreset::Iina.bindings();
        let pot = KeymapPreset::Potplayer.bindings();
        assert!(!iina.is_empty());
        assert!(!pot.is_empty());

        let iina_fs = iina.iter().find(|b| b.action == "toggle_fullscreen");
        let pot_fs = pot.iter().find(|b| b.action == "toggle_fullscreen");
        assert_eq!(iina_fs.map(|b| b.keys.as_slice()), Some(["F".to_string()].as_slice()));
        assert_eq!(
            pot_fs.map(|b| b.keys.as_slice()),
            Some(["Enter".to_string()].as_slice())
        );

        let dir = temp_store_dir("keymaps");
        let store = CoreStore::open(&dir).expect("open store");
        let default_km = store.keymaps(None).expect("default keymaps");
        assert_eq!(default_km, iina);
        let override_km = store.keymaps(Some("potplayer")).expect("potplayer keymaps");
        assert_eq!(override_km, pot);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn explicit_profile_override_resolves_verbatim() {
        let custom = PathBuf::from("/tmp/lunampv-isolated-profile-test");
        assert_eq!(resolve_data_dir_with_profile(Some(&custom)), custom);
    }
}
