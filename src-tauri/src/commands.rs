//! Tauri v2 IPC command handlers bridging React UI, Plugin SDK v1, libmpv,
//! persistence, thumbnails, updater, and custom tray popover.

use crate::deeplink::OpenMediaPayload;
use crate::platform::{self, GlassRect};
use crate::tray::{self, TrayStateStore, TraySyncState};
use crate::AppState;
use lunampv_capture::{CaptureSource, LiveShareConfig, LiveShareStatus};
use lunampv_core::{AppSettings, HistoryEntry, PlaylistState, SettingsPatch};
use lunampv_mpv::{
    BenchmarkReport, ChapterInfo, MpvInitConfig, MpvInitInfo, MpvMediaStats, MpvTelemetry,
    TrackInfo, format_shader_list,
};
use lunampv_plugin::{
    HttpFetchRequest, HttpFetchResponse, HttpShareInfo, LocalFileEntry, PluginCapability,
    PluginInfo, PluginRecord, SubprocessOutput,
};
use lunampv_updater::{
    FormattedReleaseNotes, UpdateApplyResult, UpdateCheckResult, consume_apply_result,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, FilePath};

#[derive(Debug, Clone, Serialize)]
pub struct PlatformInfoDto {
    pub os: String,
    pub arch: String,
    pub app_version: String,
    pub overlay_mode: String,
    pub os_theme: String,
    pub supports_backdrop_blur: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateCheckDto {
    pub current_version: String,
    pub latest_version: String,
    pub latest_tag: String,
    pub update_available: bool,
    pub no_release_yet: bool,
    pub release_url: String,
    pub release_notes_raw: String,
    pub release_notes: String,
    pub release_notes_structured: FormattedReleaseNotes,
    pub asset_name: Option<String>,
    pub asset_download_url: Option<String>,
    pub asset_size: Option<u64>,
    pub checksums_url: Option<String>,
    pub in_app_update_supported: bool,
    pub unsupported_reason: Option<String>,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrayActionPayload {
    pub action: String,
}

pub fn format_release_notes_text(notes: &FormattedReleaseNotes) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(ref summary) = notes.summary
        && !summary.trim().is_empty()
    {
        parts.push(summary.trim().to_string());
    }
    for sec in &notes.sections {
        if sec.items.is_empty() {
            continue;
        }
        parts.push(sec.heading.clone());
        for item in &sec.items {
            parts.push(format!("- {item}"));
        }
    }
    parts.join("\n")
}

fn to_update_check_dto(res: &UpdateCheckResult) -> UpdateCheckDto {
    let formatted_notes = format_release_notes_text(&res.release_notes);
    let latest_version = res
        .latest_version
        .clone()
        .unwrap_or_else(|| res.current_version.clone());
    let latest_tag = res
        .latest_tag
        .clone()
        .unwrap_or_else(|| format!("v{latest_version}"));
    let release_url = res
        .release_url
        .clone()
        .unwrap_or_else(|| "https://github.com/Nexusyyan/lunampv/releases".to_string());

    UpdateCheckDto {
        current_version: res.current_version.clone(),
        latest_version,
        latest_tag,
        update_available: res.update_available,
        no_release_yet: res.no_release_yet,
        release_url,
        release_notes_raw: res.release_notes_raw.clone(),
        release_notes: formatted_notes,
        release_notes_structured: res.release_notes.clone(),
        asset_name: res.asset_name.clone(),
        asset_download_url: res.asset_download_url.clone(),
        asset_size: res.asset_size,
        checksums_url: res.checksums_url.clone(),
        in_app_update_supported: res.in_app_update_supported,
        unsupported_reason: res.unsupported_reason.clone(),
        checked_at: res.checked_at.clone(),
    }
}

fn canonical_overlay_mode(raw: &str) -> String {
    if raw.eq_ignore_ascii_case("owned") || raw.contains("owned") {
        "owned".to_string()
    } else {
        "single".to_string()
    }
}

// --- MPV Commands (ALL libmpv calls strictly async + spawn_blocking!) ---

#[tauri::command]
pub async fn mpv_attach_and_init(app: AppHandle) -> Result<MpvInitInfo, String> {
    let state = app.state::<AppState>();
    let wid = state.wid;
    let overlay_mode = state.overlay_mode.clone();
    let settings = state.store.settings().map_err(|e| e.to_string())?;
    let mpv = Arc::clone(&state.mpv);

    let init_cfg = MpvInitConfig {
        vo: "gpu-next".to_string(),
        gpu_api: settings.gpu_api.clone(),
        hwdec: settings.hwdec.clone(),
        volume: settings.volume,
        speed: settings.speed,
        mute: settings.muted,
        custom_mpv_options: settings.custom_mpv_options.clone(),
        ..MpvInitConfig::default()
    };

    let info = tauri::async_runtime::spawn_blocking(move || {
        mpv.attach_and_init(wid, init_cfg).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_attach_and_init join error: {e}"))??;

    if let Some(win) = app.get_webview_window("main") {
        let mode_for_post = overlay_mode.clone();
        let win_for_post = win.clone();
        let _ = win.run_on_main_thread(move || {
            platform::post_wid_attach(&win_for_post, &mode_for_post);
        });
    }

    crate::sync_gui_runtime_status(&app, None);
    Ok(info)
}

#[tauri::command]
pub async fn mpv_open_file(
    path: String,
    start_time: Option<f64>,
    window: WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    app.state::<AppState>().quic_proxy.stop_all();
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    let path_for_mpv = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        mpv.open_file(&path_for_mpv, start_time)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_open_file join error: {e}"))??;

    // If opened from tray-popup, notify main window so it transitions into PlaybackStage.
    if window.label() == tray::TRAY_POPUP_LABEL {
        let _ = app.emit_to("main", "app-open-media", OpenMediaPayload::from_path(path));
    }
    Ok(())
}

#[tauri::command]
pub async fn mpv_open_url(
    url: String,
    headers: Option<HashMap<String, String>>,
    audio_url: Option<String>,
    title: Option<String>,
    start_time: Option<f64>,
    app: AppHandle,
) -> Result<(), String> {
    let quic_proxy = Arc::clone(&app.state::<AppState>().quic_proxy);
    let resolution = quic_proxy.prepare_for_url(&url).await;
    let effective_url = resolution.effective_url().to_string();

    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    let hdrs = headers.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        mpv.open_url(
            &effective_url,
            &hdrs,
            audio_url.as_deref(),
            title.as_deref(),
            start_time,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_open_url join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_command(args: Vec<String>, app: AppHandle) -> Result<(), String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    tauri::async_runtime::spawn_blocking(move || mpv.command(&args).map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("mpv_command join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_set_property(
    name: String,
    value: Value,
    app: AppHandle,
) -> Result<(), String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    let normalized_value = if name == "glsl-shaders" {
        if let Value::Array(items) = &value {
            let paths: Vec<String> = items
                .iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect();
            Value::String(format_shader_list(&paths))
        } else {
            value
        }
    } else {
        value
    };

    tauri::async_runtime::spawn_blocking(move || {
        mpv.set_property_json(&name, &normalized_value)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_set_property join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_get_property(name: String, app: AppHandle) -> Result<Value, String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    tauri::async_runtime::spawn_blocking(move || {
        mpv.get_property_json(&name).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_get_property join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_get_telemetry(app: AppHandle) -> Result<MpvTelemetry, String> {
    // Non-blocking snapshot cache read -- never waits on mpv worker thread.
    Ok(app.state::<AppState>().mpv.telemetry())
}

#[tauri::command]
pub async fn mpv_get_media_stats(app: AppHandle) -> Result<MpvMediaStats, String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    tauri::async_runtime::spawn_blocking(move || mpv.get_media_stats().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("mpv_get_media_stats join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_get_tracks(app: AppHandle) -> Result<Vec<TrackInfo>, String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    tauri::async_runtime::spawn_blocking(move || mpv.get_tracks().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("mpv_get_tracks join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_get_chapters(app: AppHandle) -> Result<Vec<ChapterInfo>, String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    tauri::async_runtime::spawn_blocking(move || mpv.get_chapters().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("mpv_get_chapters join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_add_subtitle(path: String, app: AppHandle) -> Result<(), String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    tauri::async_runtime::spawn_blocking(move || {
        mpv.add_subtitle(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_add_subtitle join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_screenshot(mode: Option<String>, app: AppHandle) -> Result<String, String> {
    let state = app.state::<AppState>();
    let mpv = Arc::clone(&state.mpv);
    let configured_dir = state
        .store
        .settings()
        .ok()
        .and_then(|s| s.screenshot_dir);

    let target_dir = configured_dir
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            dirs::picture_dir()
                .or_else(dirs::home_dir)
                .unwrap_or_else(std::env::temp_dir)
                .join("LunaMPV")
        });
    let eff_mode = mode.unwrap_or_else(|| "subtitles".to_string());

    tauri::async_runtime::spawn_blocking(move || {
        mpv.screenshot(&eff_mode, &target_dir)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_screenshot join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_run_benchmark(
    duration_secs: Option<u64>,
    app: AppHandle,
) -> Result<BenchmarkReport, String> {
    let mpv = Arc::clone(&app.state::<AppState>().mpv);
    let secs = duration_secs.unwrap_or(15).clamp(1, 120);
    tauri::async_runtime::spawn_blocking(move || {
        mpv.run_benchmark(secs).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mpv_run_benchmark join error: {e}"))?
}

#[tauri::command]
pub async fn mpv_get_thumbnail(
    path: String,
    time_secs: f64,
    width: Option<u32>,
    app: AppHandle,
) -> Result<String, String> {
    let extractor = Arc::clone(&app.state::<AppState>().thumbnails);
    tauri::async_runtime::spawn_blocking(move || {
        extractor.get_thumbnail(&path, time_secs, width)
    })
    .await
    .map_err(|e| format!("mpv_get_thumbnail join error: {e}"))
}

// --- Window & App Commands ---

#[tauri::command]
pub fn window_set_native_glass_rect(
    visible: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    radius: f64,
    app: AppHandle,
) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    platform::set_native_glass_rect(
        &window,
        GlassRect {
            x,
            y,
            width,
            height,
            visible,
            radius,
        },
    )
}

#[tauri::command]
pub fn window_set_win_backdrop(mode: String, app: AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    platform::set_win_backdrop(&window, &mode)
}

#[tauri::command]
pub fn window_toggle_fullscreen(app: AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let current = window.is_fullscreen().map_err(|e| e.to_string())?;
    let next = !current;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
pub fn window_set_traffic_lights_hidden(hidden: bool, app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        platform::set_traffic_lights_hidden(&window, hidden)?;
    }
    Ok(())
}

#[tauri::command]
pub fn window_show_main(
    open_settings: Option<bool>,
    open_plugins: Option<bool>,
    app: AppHandle,
) -> Result<(), String> {
    tray::show_main_window(&app);
    if open_plugins == Some(true) {
        let _ = app.emit_to(
            "main",
            "tray-action",
            TrayActionPayload {
                action: "open_plugins".to_string(),
            },
        );
    } else if open_settings == Some(true) {
        let _ = app.emit_to(
            "main",
            "tray-action",
            TrayActionPayload {
                action: "open_settings".to_string(),
            },
        );
    }
    Ok(())
}

fn file_path_to_string(fp: FilePath) -> Option<String> {
    fp.into_path()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn app_pick_media_file(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter(
            "Media Files",
            &[
                "mp4", "mkv", "webm", "mov", "avi", "flv", "m4v", "ts", "m2ts", "wmv", "mpg",
                "mpeg", "ogv", "3gp", "rmvb", "mp3", "flac", "m4a", "wav", "opus",
            ],
        )
        .pick_file(move |picked| {
            let _ = tx.send(picked.and_then(file_path_to_string));
        });
    rx.await
        .map_err(|_| "media file dialog channel closed".to_string())
}

#[tauri::command]
pub async fn app_pick_media_files(app: AppHandle) -> Result<Vec<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter(
            "Media Files",
            &[
                "mp4", "mkv", "webm", "mov", "avi", "flv", "m4v", "ts", "m2ts", "wmv", "mpg",
                "mpeg", "ogv", "3gp", "rmvb", "mp3", "flac", "m4a", "wav", "opus",
            ],
        )
        .pick_files(move |picked| {
            let list = picked
                .unwrap_or_default()
                .into_iter()
                .filter_map(file_path_to_string)
                .collect();
            let _ = tx.send(list);
        });
    rx.await
        .map_err(|_| "media files dialog channel closed".to_string())
}

#[tauri::command]
pub async fn app_pick_media_folder(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |picked| {
        let _ = tx.send(picked.and_then(file_path_to_string));
    });
    rx.await
        .map_err(|_| "media folder dialog channel closed".to_string())
}

#[tauri::command]
pub async fn app_pick_subtitle_file(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter(
            "Subtitle & Danmaku Files",
            &["srt", "ass", "ssa", "vtt", "sub", "idx", "sup", "xml"],
        )
        .pick_file(move |picked| {
            let _ = tx.send(picked.and_then(file_path_to_string));
        });
    rx.await
        .map_err(|_| "subtitle file dialog channel closed".to_string())
}

#[tauri::command]
pub async fn app_pick_plugin_archive(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("LunaMPV Plugin Package", &["zip"])
        .pick_file(move |picked| {
            let _ = tx.send(picked.and_then(file_path_to_string));
        });
    rx.await
        .map_err(|_| "plugin archive dialog channel closed".to_string())
}

#[tauri::command]
pub fn app_get_platform_info(app: AppHandle) -> PlatformInfoDto {
    let state = app.state::<AppState>();
    let os = match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    };
    PlatformInfoDto {
        os: os.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        overlay_mode: canonical_overlay_mode(&state.overlay_mode),
        os_theme: if platform::is_system_dark_mode() {
            "dark".to_string()
        } else {
            "light".to_string()
        },
        supports_backdrop_blur: cfg!(target_os = "macos"),
    }
}

#[tauri::command]
pub fn app_take_pending_open_media(app: AppHandle) -> Option<OpenMediaPayload> {
    let state = app.state::<AppState>();
    state.mark_frontend_ready();
    state.take_pending_open_media()
}

#[tauri::command]
pub fn app_quit(app: AppHandle) {
    if !crate::request_graceful_exit(&app, 0) {
        app.exit(0);
    }
}

// --- Settings, History, and Playlist Commands ---

#[tauri::command]
pub fn settings_get(app: AppHandle) -> Result<AppSettings, String> {
    app.state::<AppState>()
        .store
        .settings()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn settings_update(patch: SettingsPatch, app: AppHandle) -> Result<AppSettings, String> {
    let updated = app
        .state::<AppState>()
        .store
        .update_settings(patch)
        .map_err(|e| e.to_string())?;
    app.state::<TrayStateStore>().update_preferences(
        &updated.theme,
        &updated.locale,
        &updated.tray_click_action,
    );
    tracing::info!(
        target: "audit",
        source = "gui",
        action = "update_settings",
        object_id = "settings",
        locale = %updated.locale,
        theme = %updated.theme,
        "updated settings from GUI"
    );
    Ok(updated)
}

#[tauri::command]
pub fn history_list(app: AppHandle) -> Result<Vec<HistoryEntry>, String> {
    app.state::<AppState>()
        .store
        .history()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn history_save_progress(
    path: String,
    title: String,
    position: f64,
    duration: f64,
    app: AppHandle,
) -> Result<Vec<HistoryEntry>, String> {
    app.state::<AppState>()
        .store
        .save_progress(&path, &title, position, duration)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn history_clear(app: AppHandle) -> Result<(), String> {
    app.state::<AppState>()
        .store
        .clear_history()
        .map_err(|e| e.to_string())?;
    tracing::info!(
        target: "audit",
        source = "gui",
        action = "clear_history",
        object_id = "history",
        "cleared history from GUI"
    );
    Ok(())
}

#[tauri::command]
pub fn playlist_get(app: AppHandle) -> Result<PlaylistState, String> {
    app.state::<AppState>()
        .store
        .playlist()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn playlist_set(state: PlaylistState, app: AppHandle) -> Result<PlaylistState, String> {
    app.state::<AppState>()
        .store
        .set_playlist(state)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn playlist_scan_siblings(path: String) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        lunampv_core::playlist::scan_media_siblings(std::path::Path::new(&path))
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn playlist_expand_paths(paths: Vec<String>) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let input_paths: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        lunampv_core::playlist::expand_media_paths(&input_paths)
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

// --- Plugin SDK v1 Host Commands ---

#[tauri::command]
pub fn plugin_list(app: AppHandle) -> Result<Vec<PluginRecord>, String> {
    app.state::<AppState>()
        .plugins
        .manager
        .list_records()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_load_file(
    plugin_id: String,
    rel_path: String,
    app: AppHandle,
) -> Result<String, String> {
    app.state::<AppState>()
        .plugins
        .manager
        .load_plugin_file(&plugin_id, &rel_path)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_load_entry(plugin_id: String, app: AppHandle) -> Result<String, String> {
    app.state::<AppState>()
        .plugins
        .manager
        .load_entry_source(&plugin_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_load_locale(
    plugin_id: String,
    lang: String,
    app: AppHandle,
) -> Result<Value, String> {
    app.state::<AppState>()
        .plugins
        .manager
        .load_locale(&plugin_id, &lang)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_set_enabled(
    plugin_id: String,
    enabled: bool,
    app: AppHandle,
) -> Result<PluginInfo, String> {
    let info = app
        .state::<AppState>()
        .plugins
        .set_enabled(&plugin_id, enabled)
        .map_err(|e| e.to_string())?;
    if !enabled {
        app.state::<AppState>()
            .capture
            .stop_all_for_plugin(&plugin_id);
    }
    tracing::info!(
        target: "audit",
        source = "gui",
        action = "set_plugin_enabled",
        object_id = %plugin_id,
        enabled,
        "updated plugin enabled state from GUI"
    );
    crate::sync_gui_runtime_status(&app, None);
    Ok(info)
}

#[tauri::command]
pub fn plugin_set_capabilities(
    plugin_id: String,
    capabilities: Vec<PluginCapability>,
    app: AppHandle,
) -> Result<PluginInfo, String> {
    let info = app
        .state::<AppState>()
        .plugins
        .manager
        .set_capabilities(&plugin_id, capabilities)
        .map_err(|e| e.to_string())?;
    tracing::info!(
        target: "audit",
        source = "gui",
        action = "set_plugin_capabilities",
        object_id = %plugin_id,
        "updated plugin capabilities from GUI"
    );
    Ok(info)
}

#[tauri::command]
pub fn plugin_install_from_path(
    source_path: String,
    app: AppHandle,
) -> Result<PluginInfo, String> {
    let info = app
        .state::<AppState>()
        .plugins
        .manager
        .install_from_path(std::path::Path::new(&source_path))
        .map_err(|e| e.to_string())?;
    tracing::info!(
        target: "audit",
        source = "gui",
        action = "install_plugin",
        object_id = %info.manifest.id,
        "installed plugin from GUI"
    );
    crate::sync_gui_runtime_status(&app, None);
    Ok(info)
}

#[tauri::command]
pub fn plugin_uninstall(plugin_id: String, app: AppHandle) -> Result<(), String> {
    app.state::<AppState>()
        .capture
        .stop_all_for_plugin(&plugin_id);
    app.state::<AppState>()
        .plugins
        .uninstall(&plugin_id)
        .map_err(|e| e.to_string())?;
    tracing::info!(
        target: "audit",
        source = "gui",
        action = "uninstall_plugin",
        object_id = %plugin_id,
        "uninstalled plugin from GUI"
    );
    crate::sync_gui_runtime_status(&app, None);
    Ok(())
}

#[tauri::command]
pub fn plugin_storage_get(
    plugin_id: String,
    key: String,
    app: AppHandle,
) -> Result<Option<Value>, String> {
    app.state::<AppState>()
        .plugins
        .storage_get(&plugin_id, &key)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_storage_set(
    plugin_id: String,
    key: String,
    value: Value,
    app: AppHandle,
) -> Result<(), String> {
    app.state::<AppState>()
        .plugins
        .storage_set(&plugin_id, &key, value)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_keychain_set(
    plugin_id: String,
    account: String,
    secret: String,
    app: AppHandle,
) -> Result<(), String> {
    app.state::<AppState>()
        .plugins
        .keychain_set(&plugin_id, &account, &secret)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_keychain_get(
    plugin_id: String,
    account: String,
    app: AppHandle,
) -> Result<Option<String>, String> {
    app.state::<AppState>()
        .plugins
        .keychain_get(&plugin_id, &account)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_keychain_delete(
    plugin_id: String,
    account: String,
    app: AppHandle,
) -> Result<(), String> {
    app.state::<AppState>()
        .plugins
        .keychain_delete(&plugin_id, &account)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_subprocess_run(
    plugin_id: String,
    program: String,
    args: Vec<String>,
    timeout_ms: Option<u64>,
    app: AppHandle,
) -> Result<SubprocessOutput, String> {
    let plugins = Arc::clone(&app.state::<AppState>().plugins);
    plugins
        .subprocess_run(&plugin_id, &program, &args, timeout_ms)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_http_share_start(
    plugin_id: String,
    file_path: String,
    bind_addr: Option<String>,
    app: AppHandle,
) -> Result<HttpShareInfo, String> {
    let plugins = Arc::clone(&app.state::<AppState>().plugins);
    plugins
        .http_share_start(
            &plugin_id,
            std::path::Path::new(&file_path),
            bind_addr.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_http_share_stop(
    plugin_id: String,
    share_id: String,
    app: AppHandle,
) -> Result<bool, String> {
    app.state::<AppState>()
        .plugins
        .http_share_stop(&plugin_id, &share_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_capture_list_sources(
    plugin_id: String,
    app: AppHandle,
) -> Result<Vec<CaptureSource>, String> {
    let state = app.state::<AppState>();
    state
        .plugins
        .require_capability(&plugin_id, PluginCapability::ScreenCapture)
        .map_err(|e| e.to_string())?;
    let capture = Arc::clone(&state.capture);
    tauri::async_runtime::spawn_blocking(move || {
        capture.list_sources().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("plugin_capture_list_sources join error: {e}"))?
}

#[tauri::command]
pub async fn plugin_capture_start_live(
    plugin_id: String,
    config: LiveShareConfig,
    app: AppHandle,
) -> Result<LiveShareStatus, String> {
    let state = app.state::<AppState>();
    state
        .plugins
        .require_capability(&plugin_id, PluginCapability::ScreenCapture)
        .map_err(|e| e.to_string())?;
    let capture = Arc::clone(&state.capture);
    let ipv4s: Vec<String> = lunampv_plugin::enumerate_share_ipv4s()
        .into_iter()
        .map(|ip| ip.to_string())
        .collect();
    let status = capture
        .start_live(&plugin_id, config, ipv4s)
        .await
        .map_err(|e| e.to_string())?;
    tracing::info!(
        target: "audit",
        source = "gui",
        action = "start_live_capture",
        object_id = %status.share_id,
        plugin_id = %plugin_id,
        source_id = %status.source_id,
        "started live window/screen broadcast"
    );
    Ok(status)
}

#[tauri::command]
pub async fn plugin_capture_stop_live(
    plugin_id: String,
    share_id: Option<String>,
    app: AppHandle,
) -> Result<bool, String> {
    let state = app.state::<AppState>();
    state
        .plugins
        .require_capability(&plugin_id, PluginCapability::ScreenCapture)
        .map_err(|e| e.to_string())?;
    let capture = Arc::clone(&state.capture);
    let pid = plugin_id.clone();
    let sid = share_id.clone();
    let stopped = tauri::async_runtime::spawn_blocking(move || {
        capture.stop_live(&pid, sid.as_deref())
    })
    .await
    .map_err(|e| format!("plugin_capture_stop_live join error: {e}"))?;
    if stopped {
        tracing::info!(
            target: "audit",
            source = "gui",
            action = "stop_live_capture",
            plugin_id = %plugin_id,
            "stopped live window/screen broadcast"
        );
    }
    Ok(stopped)
}

#[tauri::command]
pub async fn plugin_capture_status(
    plugin_id: String,
    app: AppHandle,
) -> Result<Option<LiveShareStatus>, String> {
    let state = app.state::<AppState>();
    state
        .plugins
        .require_capability(&plugin_id, PluginCapability::ScreenCapture)
        .map_err(|e| e.to_string())?;
    Ok(state.capture.status(Some(&plugin_id)))
}

#[tauri::command]
pub async fn plugin_ws_connect(
    plugin_id: String,
    conn_id: String,
    url: String,
    app: AppHandle,
) -> Result<String, String> {
    let plugins = Arc::clone(&app.state::<AppState>().plugins);
    plugins
        .ws_connect(&plugin_id, &conn_id, &url)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_ws_send(
    plugin_id: String,
    conn_id: String,
    payload: String,
    app: AppHandle,
) -> Result<(), String> {
    let plugins = Arc::clone(&app.state::<AppState>().plugins);
    plugins
        .ws_send(&plugin_id, &conn_id, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_ws_close(
    plugin_id: String,
    conn_id: String,
    app: AppHandle,
) -> Result<bool, String> {
    let plugins = Arc::clone(&app.state::<AppState>().plugins);
    plugins
        .ws_close(&plugin_id, &conn_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_http_fetch(
    plugin_id: String,
    request: HttpFetchRequest,
    app: AppHandle,
) -> Result<HttpFetchResponse, String> {
    let plugins = Arc::clone(&app.state::<AppState>().plugins);
    plugins
        .http_fetch(&plugin_id, &request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_list_local_files(
    plugin_id: String,
    dir: String,
    extensions: Option<Vec<String>>,
    app: AppHandle,
) -> Result<Vec<LocalFileEntry>, String> {
    app.state::<AppState>()
        .plugins
        .list_local_files(&plugin_id, &dir, extensions.as_deref())
        .map_err(|e| e.to_string())
}

// --- In-App Self-Updater Commands ---

#[tauri::command]
pub async fn updater_check(
    use_proxy: Option<bool>,
    app: AppHandle,
) -> Result<UpdateCheckDto, String> {
    let updater = Arc::clone(&app.state::<AppState>().updater);
    let check = updater
        .check_with_proxy(use_proxy.unwrap_or(true))
        .await
        .map_err(|e| e.to_string())?;
    let dto = to_update_check_dto(&check);
    if let Ok(mut guard) = app.state::<AppState>().last_update_check.lock() {
        *guard = Some(check);
    }
    Ok(dto)
}

#[tauri::command]
pub async fn updater_download_and_apply(
    use_proxy: Option<bool>,
    app: AppHandle,
) -> Result<UpdateApplyResult, String> {
    let updater = Arc::clone(&app.state::<AppState>().updater);
    let effective_proxy = use_proxy.unwrap_or(true);
    let cached = app
        .state::<AppState>()
        .last_update_check
        .lock()
        .ok()
        .and_then(|g| g.clone());

    let check = match cached {
        Some(c) if c.update_available => c,
        _ => updater
            .check_with_proxy(effective_proxy)
            .await
            .map_err(|e| e.to_string())?,
    };

    if !check.update_available {
        return Ok(UpdateApplyResult {
            success: false,
            from_version: check.current_version,
            to_version: check.latest_version.unwrap_or_default(),
            to_tag: check.latest_tag.unwrap_or_default(),
            error: Some("Already on the latest version.".to_string()),
            applied_at: String::new(),
        });
    }

    let app_for_progress = app.clone();
    updater
        .download_and_apply_with_proxy(&check, effective_proxy, move |progress| {
            let _ = app_for_progress.emit("updater-progress", &progress);
        })
        .await
        .map_err(|e| e.to_string())?;

    let result = UpdateApplyResult {
        success: true,
        from_version: check.current_version.clone(),
        to_version: check.latest_version.clone().unwrap_or_default(),
        to_tag: check.latest_tag.clone().unwrap_or_default(),
        error: None,
        applied_at: check.checked_at.clone(),
    };

    // Allow the IPC response to flush before terminating so the detached helper can proceed.
    let app_for_exit = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if !crate::request_graceful_exit(&app_for_exit, 0) {
            app_for_exit.exit(0);
        }
    });

    Ok(result)
}

#[tauri::command]
pub fn updater_cancel(app: AppHandle) -> Result<(), String> {
    app.state::<AppState>().updater.cancel();
    Ok(())
}

#[tauri::command]
pub fn updater_consume_apply_result(app: AppHandle) -> Result<Option<UpdateApplyResult>, String> {
    let data_dir = app.state::<AppState>().store.data_dir().to_path_buf();
    consume_apply_result(&data_dir).map_err(|e| e.to_string())
}

// --- Tray Commands ---

#[tauri::command]
pub fn tray_sync_state(state: TraySyncState, app: AppHandle) -> Result<(), String> {
    tray::apply_tray_sync(&app, state)
}

#[tauri::command]
pub fn tray_hide_popover(app: AppHandle) -> Result<(), String> {
    tray::hide_tray_popover(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lunampv_updater::ReleaseNoteSection;

    #[test]
    fn canonical_overlay_mode_normalizes_platform_strings() {
        assert_eq!(canonical_overlay_mode("win-owned-hud"), "owned");
        assert_eq!(canonical_overlay_mode("owned"), "owned");
        assert_eq!(canonical_overlay_mode("win-single-hwnd"), "single");
        assert_eq!(canonical_overlay_mode("macos-subview"), "single");
    }

    #[test]
    fn format_release_notes_text_renders_clean_sections() {
        let notes = FormattedReleaseNotes {
            summary: Some("Silver Nocturne release".to_string()),
            sections: vec![ReleaseNoteSection {
                heading: "Features".to_string(),
                items: vec!["Add Watch Together".to_string()],
            }],
            has_changelog: true,
        };
        let text = format_release_notes_text(&notes);
        assert!(text.contains("Silver Nocturne release"));
        assert!(text.contains("Features"));
        assert!(text.contains("- Add Watch Together"));
    }
}
