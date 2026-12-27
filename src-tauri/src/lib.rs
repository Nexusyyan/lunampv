//! LunaMPV Tauri v2 desktop host wiring native libmpv embedding, Plugin SDK v1,
//! in-app self-updater, custom 308px tray popover, OS media file associations,
//! CLI `--json`, and stdio MCP server.

pub mod agent_core;
pub mod cli;
mod commands;
pub mod deeplink;
pub mod logging;
#[cfg(feature = "mcp")]
pub mod mcp;
mod platform;
mod thumbnails;
mod tray;

use agent_core::{RuntimeStatusSnapshot, remove_runtime_status, write_instance_lock, write_runtime_status};
use chrono::Utc;
use cli::GuiLaunchOptions;
use deeplink::OpenMediaPayload;
use lunampv_capture::LiveCaptureManager;
use lunampv_core::{
    AppSettings, CoreStore, MAX_WINDOW_HEIGHT, MAX_WINDOW_WIDTH, MIN_WINDOW_HEIGHT,
    MIN_WINDOW_WIDTH, SettingsPatch, resolve_data_dir_with_profile,
};
use lunampv_mpv::MpvController;
use lunampv_plugin::{PluginHost, WsEvent};
use lunampv_quic::QuicMediaProxyManager;
use lunampv_updater::{UpdateCheckResult, Updater, UpdaterConfig};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, WebviewWindow, WindowEvent};
use thumbnails::ThumbnailExtractor;
use tray::TrayStateStore;

const DEFAULT_WINDOW_WIDTH: u32 = 1280;
const DEFAULT_WINDOW_HEIGHT: u32 = 720;
const WINDOW_BOUNDS_DEBOUNCE_MS: u64 = 400;
const MPV_SHUTDOWN_TIMEOUT_SECS: u64 = 3;

const EXIT_IDLE: u8 = 0;
const EXIT_SHUTTING_DOWN: u8 = 1;
const EXIT_READY: u8 = 2;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CachedWindowBounds {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub maximized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RestoredWindowRect {
    pub size: Option<(u32, u32)>,
    pub position: Option<(i32, i32)>,
}

pub struct AppState {
    pub store: Arc<CoreStore>,
    pub mpv: Arc<MpvController>,
    pub plugins: Arc<PluginHost>,
    pub capture: Arc<LiveCaptureManager>,
    pub quic_proxy: Arc<QuicMediaProxyManager>,
    pub thumbnails: Arc<ThumbnailExtractor>,
    pub updater: Arc<Updater>,
    pub wid: i64,
    pub overlay_mode: String,
    pub last_update_check: Mutex<Option<UpdateCheckResult>>,
    pending_open_media: Mutex<Option<OpenMediaPayload>>,
    frontend_ready: AtomicBool,
    window_bounds_restored: AtomicBool,
    last_window_bounds: Mutex<CachedWindowBounds>,
    bounds_save_seq: AtomicU64,
    exit_state: AtomicU8,
    close_in_progress: AtomicBool,
}

impl AppState {
    pub fn set_pending_open_media(&self, payload: OpenMediaPayload) {
        if let Ok(mut guard) = self.pending_open_media.lock() {
            *guard = Some(payload);
        }
    }

    pub fn take_pending_open_media(&self) -> Option<OpenMediaPayload> {
        self.pending_open_media
            .lock()
            .ok()
            .and_then(|mut g| g.take())
    }

    pub fn mark_frontend_ready(&self) {
        self.frontend_ready.store(true, Ordering::SeqCst);
    }

    pub fn is_frontend_ready(&self) -> bool {
        self.frontend_ready.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Serialize)]
struct PluginWsMessagePayload {
    plugin_id: String,
    conn_id: String,
    payload: String,
    data: String,
}

#[derive(Debug, Clone, Serialize)]
struct PluginWsClosedPayload {
    plugin_id: String,
    conn_id: String,
    code: Option<u16>,
    reason: String,
}

fn resolve_bundled_plugin_dirs(app: &AppHandle) -> Vec<PathBuf> {
    let mut dirs_out = Vec::new();

    if let Ok(resource_dir) = app.path().resource_dir() {
        let p = resource_dir.join("plugins");
        if p.is_dir() {
            dirs_out.push(p);
        }
    }

    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        // Windows portable layout: <exe_dir>/plugins
        let sibling = exe_dir.join("plugins");
        if sibling.is_dir() && !dirs_out.contains(&sibling) {
            dirs_out.push(sibling);
        }
        // macOS app bundle layout: LunaMPV.app/Contents/Resources/plugins
        let mac_res = exe_dir.join("../Resources/plugins");
        if mac_res.is_dir() && !dirs_out.contains(&mac_res) {
            dirs_out.push(mac_res);
        }
        // Development target directory fallback: walk up ancestors looking for workspace plugins/
        let mut cursor = Some(exe_dir);
        for _ in 0..5 {
            if let Some(dir) = cursor {
                let candidate = dir.join("plugins");
                if candidate.is_dir() && !dirs_out.contains(&candidate) {
                    dirs_out.push(candidate);
                    break;
                }
                cursor = dir.parent();
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for candidate in [cwd.join("plugins"), cwd.join("../plugins")] {
            if candidate.is_dir() && !dirs_out.contains(&candidate) {
                dirs_out.push(candidate);
            }
        }
    }

    dirs_out
}

pub fn handle_external_media_open(app: &AppHandle, raw: String) {
    let payload = match deeplink::resolve_external_open(&raw) {
        Ok(resolved) => resolved,
        Err(reason) => {
            tracing::warn!(reason = %reason, "rejected external media open request");
            return;
        }
    };
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    if state.is_frontend_ready() {
        tray::show_main_window(app);
        let _ = app.emit_to("main", "app-open-media", payload);
    } else {
        state.set_pending_open_media(payload);
    }
}

fn rect_intersection_area(x: i32, y: i32, w: u32, h: u32, mon: MonitorWorkArea) -> i64 {
    let left = i64::from(x).max(i64::from(mon.x));
    let top = i64::from(y).max(i64::from(mon.y));
    let right = (i64::from(x) + i64::from(w)).min(i64::from(mon.x) + i64::from(mon.width));
    let bottom = (i64::from(y) + i64::from(h)).min(i64::from(mon.y) + i64::from(mon.height));
    if right <= left || bottom <= top {
        0
    } else {
        (right - left) * (bottom - top)
    }
}

pub fn compute_restored_window_rect(
    saved_x: Option<i32>,
    saved_y: Option<i32>,
    saved_w: Option<u32>,
    saved_h: Option<u32>,
    monitors: &[MonitorWorkArea],
) -> RestoredWindowRect {
    let has_saved_size = saved_w.is_some() && saved_h.is_some();
    let has_saved_pos = saved_x.is_some() && saved_y.is_some();
    if !has_saved_size && !has_saved_pos {
        return RestoredWindowRect::default();
    }

    let desired_w = saved_w
        .unwrap_or(DEFAULT_WINDOW_WIDTH)
        .clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
    let desired_h = saved_h
        .unwrap_or(DEFAULT_WINDOW_HEIGHT)
        .clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);

    if monitors.is_empty() {
        return RestoredWindowRect {
            size: Some((desired_w, desired_h)),
            position: match (saved_x, saved_y) {
                (Some(x), Some(y)) => Some((x, y)),
                _ => None,
            },
        };
    }

    let primary = monitors
        .iter()
        .copied()
        .find(|m| m.is_primary)
        .unwrap_or(monitors[0]);

    if let (Some(x), Some(y)) = (saved_x, saved_y) {
        let best_monitor = monitors
            .iter()
            .copied()
            .filter_map(|m| {
                let area = rect_intersection_area(x, y, desired_w, desired_h, m);
                if area > 0 { Some((area, m)) } else { None }
            })
            .max_by_key(|(area, _)| *area)
            .map(|(_, m)| m);

        if let Some(mon) = best_monitor {
            let max_w = mon.width.max(1);
            let max_h = mon.height.max(1);
            let w = desired_w.min(max_w).max(MIN_WINDOW_WIDTH.min(max_w));
            let h = desired_h.min(max_h).max(MIN_WINDOW_HEIGHT.min(max_h));
            let max_x = mon.x.saturating_add((max_w.saturating_sub(w)) as i32);
            let max_y = mon.y.saturating_add((max_h.saturating_sub(h)) as i32);
            let clamped_x = x.clamp(mon.x, max_x.max(mon.x));
            let clamped_y = y.clamp(mon.y, max_y.max(mon.y));
            return RestoredWindowRect {
                size: Some((w, h)),
                position: Some((clamped_x, clamped_y)),
            };
        }

        // Saved rect does not intersect any active monitor (e.g. external display disconnected):
        // clamp size to primary work area and center safely on screen.
        let max_w = primary.width.max(1);
        let max_h = primary.height.max(1);
        let w = desired_w.min(max_w).max(MIN_WINDOW_WIDTH.min(max_w));
        let h = desired_h.min(max_h).max(MIN_WINDOW_HEIGHT.min(max_h));
        let centered_x = primary
            .x
            .saturating_add(((max_w.saturating_sub(w)) / 2) as i32);
        let centered_y = primary
            .y
            .saturating_add(((max_h.saturating_sub(h)) / 2) as i32);
        return RestoredWindowRect {
            size: Some((w, h)),
            position: Some((centered_x, centered_y)),
        };
    }

    let max_w = primary.width.max(1);
    let max_h = primary.height.max(1);
    let w = desired_w.min(max_w).max(MIN_WINDOW_WIDTH.min(max_w));
    let h = desired_h.min(max_h).max(MIN_WINDOW_HEIGHT.min(max_h));
    RestoredWindowRect {
        size: Some((w, h)),
        position: None,
    }
}

fn restore_main_window_bounds(
    window: &WebviewWindow,
    settings: &AppSettings,
) -> CachedWindowBounds {
    let primary_pos = window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| *m.position());
    let monitors: Vec<MonitorWorkArea> = window
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let scale = if m.scale_factor().is_finite() && m.scale_factor() > 0.0 {
                m.scale_factor()
            } else {
                1.0
            };
            let work = m.work_area();
            let is_primary = primary_pos.is_some_and(|p| p == *m.position());
            MonitorWorkArea {
                x: (f64::from(work.position.x) / scale).round() as i32,
                y: (f64::from(work.position.y) / scale).round() as i32,
                width: (f64::from(work.size.width) / scale).round().max(1.0) as u32,
                height: (f64::from(work.size.height) / scale).round().max(1.0) as u32,
                is_primary,
            }
        })
        .collect();

    let restored = compute_restored_window_rect(
        settings.window_x,
        settings.window_y,
        settings.window_width,
        settings.window_height,
        &monitors,
    );

    if let Some((w, h)) = restored.size {
        let _ = window.set_size(LogicalSize::new(f64::from(w), f64::from(h)));
    }
    if let Some((x, y)) = restored.position {
        let _ = window.set_position(LogicalPosition::new(f64::from(x), f64::from(y)));
    } else {
        let _ = window.center();
    }

    CachedWindowBounds {
        x: restored.position.map(|(x, _)| x).or(settings.window_x),
        y: restored.position.map(|(_, y)| y).or(settings.window_y),
        width: restored.size.map(|(w, _)| w).or(settings.window_width),
        height: restored.size.map(|(_, h)| h).or(settings.window_height),
        maximized: settings.window_maximized,
    }
}

fn capture_logical_window_bounds(window: &WebviewWindow) -> Option<(i32, i32, u32, u32)> {
    let scale = window
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let logical_x = (f64::from(pos.x) / scale).round() as i32;
    let logical_y = (f64::from(pos.y) / scale).round() as i32;
    let logical_w = (f64::from(size.width) / scale).round() as u32;
    let logical_h = (f64::from(size.height) / scale).round() as u32;
    if logical_w < MIN_WINDOW_WIDTH / 2 || logical_h < MIN_WINDOW_HEIGHT / 2 {
        return None;
    }
    Some((
        logical_x,
        logical_y,
        logical_w.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH),
        logical_h.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT),
    ))
}

fn update_cached_window_bounds(window: &WebviewWindow, state: &AppState) -> bool {
    if window.is_fullscreen().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return false;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    if let Ok(mut guard) = state.last_window_bounds.lock() {
        if maximized {
            guard.maximized = true;
            return true;
        }
        if let Some((x, y, w, h)) = capture_logical_window_bounds(window) {
            guard.x = Some(x);
            guard.y = Some(y);
            guard.width = Some(w);
            guard.height = Some(h);
            guard.maximized = false;
            return true;
        }
    }
    false
}

fn schedule_debounced_window_bounds_save(app: &AppHandle) {
    let state = app.state::<AppState>();
    let seq = state.bounds_save_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(WINDOW_BOUNDS_DEBOUNCE_MS)).await;
        let state = app_clone.state::<AppState>();
        if state.bounds_save_seq.load(Ordering::SeqCst) != seq {
            return;
        }
        let Some(bounds) = state.last_window_bounds.lock().ok().map(|g| *g) else {
            return;
        };
        if bounds.width.is_none() && bounds.height.is_none() && !bounds.maximized {
            return;
        }
        let store = Arc::clone(&state.store);
        let patch = SettingsPatch {
            window_x: bounds.x,
            window_y: bounds.y,
            window_width: bounds.width,
            window_height: bounds.height,
            window_maximized: Some(bounds.maximized),
            ..SettingsPatch::default()
        };
        let _ = tauri::async_runtime::spawn_blocking(move || store.update_settings(patch)).await;
    });
}

pub fn persist_main_window_and_playback_state(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };

    if state.window_bounds_restored.load(Ordering::SeqCst)
        && let Some(window) = app.get_webview_window("main")
    {
        let _ = update_cached_window_bounds(&window, &state);
    }

    let mut patch = SettingsPatch::default();
    let mut has_changes = false;

    if let Ok(bounds) = state.last_window_bounds.lock()
        && (bounds.x.is_some()
            || bounds.y.is_some()
            || bounds.width.is_some()
            || bounds.height.is_some()
            || bounds.maximized)
    {
        patch.window_x = bounds.x;
        patch.window_y = bounds.y;
        patch.window_width = bounds.width;
        patch.window_height = bounds.height;
        patch.window_maximized = Some(bounds.maximized);
        has_changes = true;
    }

    if state.mpv.is_initialized() {
        let telemetry = state.mpv.telemetry();
        if telemetry.initialized {
            if telemetry.volume.is_finite() {
                patch.volume = Some(telemetry.volume);
            }
            if telemetry.speed.is_finite() && telemetry.speed > 0.0 {
                patch.speed = Some(telemetry.speed);
            }
            patch.muted = Some(telemetry.mute);
            has_changes = true;
        }
    }

    if has_changes {
        let _ = state.store.update_settings(patch);
    }
}

/// Persists window + playback state and tears down libmpv off the main thread so macOS
/// `MacCommon.uninit` (`dispatch_sync(main_queue)`) never deadlocks against `NSApplication terminate:`.
///
/// Returns `true` when exit has been deferred to a background shutdown thread (callers inside
/// `RunEvent::ExitRequested` should call `api.prevent_exit()`), or `false` when it is safe to
/// exit immediately.
pub fn request_graceful_exit(app: &AppHandle, exit_code: i32) -> bool {
    let Some(state) = app.try_state::<AppState>() else {
        return false;
    };

    match state.exit_state.load(Ordering::SeqCst) {
        EXIT_READY => return false,
        EXIT_SHUTTING_DOWN => return true,
        _ => {}
    }

    if state
        .exit_state
        .compare_exchange(
            EXIT_IDLE,
            EXIT_SHUTTING_DOWN,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_err()
    {
        return state.exit_state.load(Ordering::SeqCst) != EXIT_READY;
    }

    persist_main_window_and_playback_state(app);
    remove_runtime_status(state.store.data_dir());
    tray::hide_tray_popover(app);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }

    let needs_async_mpv_shutdown =
        state.mpv.is_initialized() || state.close_in_progress.load(Ordering::SeqCst);
    if !needs_async_mpv_shutdown {
        state.plugins.ws.close_all();
        platform::cleanup_overlay();
        state.exit_state.store(EXIT_READY, Ordering::SeqCst);
        return false;
    }

    let mpv = Arc::clone(&state.mpv);
    let plugins = Arc::clone(&state.plugins);
    let app_for_exit = app.clone();
    let spawn_res = std::thread::Builder::new()
        .name("lunampv-graceful-exit".to_string())
        .spawn(move || {
            let (done_tx, done_rx) = std::sync::mpsc::channel();
            let mpv_worker = Arc::clone(&mpv);
            let _ = std::thread::Builder::new()
                .name("lunampv-mpv-shutdown".to_string())
                .spawn(move || {
                    mpv_worker.shutdown();
                    let _ = done_tx.send(());
                });

            let completed = done_rx
                .recv_timeout(std::time::Duration::from_secs(MPV_SHUTDOWN_TIMEOUT_SECS))
                .is_ok();
            plugins.ws.close_all();
            if let Some(st) = app_for_exit.try_state::<AppState>() {
                st.exit_state.store(EXIT_READY, Ordering::SeqCst);
            }
            if completed {
                app_for_exit.exit(exit_code);
            } else {
                std::process::exit(exit_code);
            }
        });

    if spawn_res.is_err() {
        state.plugins.ws.close_all();
        platform::cleanup_overlay();
        state.exit_state.store(EXIT_READY, Ordering::SeqCst);
        return false;
    }

    true
}

pub fn sync_gui_runtime_status(app: &AppHandle, last_error: Option<String>) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let window_visible = app
        .get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    let tray_ready = app.tray_by_id(tray::TRAY_ID).is_some();
    let active_plugins = state
        .plugins
        .manager
        .list()
        .into_iter()
        .filter(|p| p.enabled)
        .count();
    let snap = RuntimeStatusSnapshot {
        pid: std::process::id(),
        window_visible,
        tray_ready,
        mpv_initialized: state.mpv.is_initialized(),
        overlay_mode: state.overlay_mode.clone(),
        active_plugins,
        last_error,
        updated_at: Utc::now().to_rfc3339(),
    };
    write_runtime_status(state.store.data_dir(), &snap);
}

#[allow(dead_code)]
pub fn run() {
    run_gui(GuiLaunchOptions::default());
}

pub fn run_gui(opts: GuiLaunchOptions) {
    let profile_dir = resolve_data_dir_with_profile(opts.profile.as_deref());
    let _log_guard = logging::init_logging(&profile_dir.join("logs"));
    let _ = std::fs::create_dir_all(&profile_dir);

    if platform::try_forward_to_running_instance(&profile_dir, opts.initial_media_path.as_deref()) {
        tracing::info!("forwarded launch target to existing LunaMPV instance");
        return;
    }

    if opts.profile.is_none() {
        platform::register_url_protocol_if_supported();
    }

    let initial_open_media = opts.initial_media_path.as_deref().and_then(|raw| {
        match deeplink::resolve_external_open(raw) {
            Ok(payload) => Some(payload),
            Err(reason) => {
                tracing::warn!(reason = %reason, "ignored invalid initial open target");
                None
            }
        }
    });

    write_instance_lock(&profile_dir);
    let profile_dir_for_setup = profile_dir.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let store = Arc::new(
                CoreStore::open(&profile_dir_for_setup)
                    .map_err(|e| format!("failed to open LunaMPV CoreStore: {e}"))?,
            );
            let settings = match store.settings() {
                Ok(s) => s,
                Err(err) => {
                    tracing::warn!(error = %err, "failed reading initial settings; falling back to defaults");
                    AppSettings::default()
                }
            };
            let requested_overlay = opts
                .overlay_mode_override
                .clone()
                .unwrap_or_else(|| settings.overlay_mode.clone());

            let window = app
                .get_webview_window("main")
                .ok_or("main window missing")?;
            let initial_bounds = restore_main_window_bounds(&window, &settings);
            let overlay = platform::setup_video_host(&window, &requested_overlay)?;

            let tray_store = TrayStateStore::default();
            tray_store.update_preferences(
                &settings.theme,
                &settings.locale,
                &settings.tray_click_action,
            );
            app.manage(tray_store);

            let app_for_ws = app.handle().clone();
            let ws_sink = Arc::new(move |evt: WsEvent| match evt {
                WsEvent::Message {
                    plugin_id,
                    conn_id,
                    data,
                } => {
                    let _ = app_for_ws.emit(
                        "plugin-ws-message",
                        PluginWsMessagePayload {
                            plugin_id,
                            conn_id,
                            payload: data.clone(),
                            data,
                        },
                    );
                }
                WsEvent::Closed {
                    plugin_id,
                    conn_id,
                    code,
                    reason,
                } => {
                    let _ = app_for_ws.emit(
                        "plugin-ws-closed",
                        PluginWsClosedPayload {
                            plugin_id,
                            conn_id,
                            code,
                            reason,
                        },
                    );
                }
            });

            let bundled_dirs = resolve_bundled_plugin_dirs(app.handle());
            let plugins = Arc::new(
                PluginHost::new(bundled_dirs, store.data_dir().to_path_buf(), ws_sink)
                    .map_err(|e| format!("failed to initialize PluginHost: {e}"))?,
            );

            let updater_cfg =
                UpdaterConfig::for_app(env!("CARGO_PKG_VERSION"), store.data_dir().to_path_buf());
            let updater = Arc::new(Updater::new(updater_cfg));

            let state = AppState {
                store,
                mpv: Arc::new(MpvController::new()),
                plugins,
                capture: Arc::new(LiveCaptureManager::new()),
                quic_proxy: Arc::new(QuicMediaProxyManager::new()),
                thumbnails: Arc::new(ThumbnailExtractor::default()),
                updater,
                wid: overlay.wid,
                overlay_mode: overlay.overlay_mode,
                last_update_check: Mutex::new(None),
                pending_open_media: Mutex::new(initial_open_media),
                frontend_ready: AtomicBool::new(false),
                window_bounds_restored: AtomicBool::new(false),
                last_window_bounds: Mutex::new(initial_bounds),
                bounds_save_seq: AtomicU64::new(0),
                exit_state: AtomicU8::new(EXIT_IDLE),
                close_in_progress: AtomicBool::new(false),
            };
            app.manage(state);

            platform::start_single_instance_listener(app.handle().clone(), &profile_dir_for_setup);
            tray::setup_tray(app.handle())?;

            let _ = window.show();
            if settings.window_maximized {
                let _ = window.maximize();
            }
            platform::invalidate_shadow(&window);
            app.state::<AppState>()
                .window_bounds_restored
                .store(true, Ordering::SeqCst);
            sync_gui_runtime_status(app.handle(), None);

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::ThemeChanged(theme) => {
                    let theme_str = match theme {
                        tauri::Theme::Dark => "dark",
                        _ => "light",
                    };
                    let _ = window.app_handle().emit("os-theme-changed", theme_str);
                }
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    let app = window.app_handle();
                    let state = app.state::<AppState>();
                    if !state.window_bounds_restored.load(Ordering::SeqCst) {
                        return;
                    }
                    if let Some(webview) = app.get_webview_window("main")
                        && update_cached_window_bounds(&webview, &state)
                    {
                        schedule_debounced_window_bounds_save(app);
                    }
                }
                WindowEvent::CloseRequested { api, .. } => {
                    let app = window.app_handle();
                    persist_main_window_and_playback_state(app);
                    let state = app.state::<AppState>();
                    if state.mpv.is_initialized() {
                        api.prevent_close();
                        let _ = window.hide();
                        if state
                            .close_in_progress
                            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                        {
                            let mpv = Arc::clone(&state.mpv);
                            let app_for_close = app.clone();
                            let _ = std::thread::Builder::new()
                                .name("lunampv-close-shutdown".to_string())
                                .spawn(move || {
                                    mpv.shutdown();
                                    if let Some(st) = app_for_close.try_state::<AppState>() {
                                        st.close_in_progress.store(false, Ordering::SeqCst);
                                        if st.exit_state.load(Ordering::SeqCst) != EXIT_IDLE {
                                            return;
                                        }
                                    }
                                    let app_for_main = app_for_close.clone();
                                    let _ = app_for_close.run_on_main_thread(move || {
                                        if let Some(main_win) =
                                            app_for_main.get_webview_window("main")
                                        {
                                            let _ = main_win.destroy();
                                        }
                                    });
                                });
                        }
                    }
                }
                WindowEvent::Destroyed => {
                    let state = window.app_handle().state::<AppState>();
                    state.capture.stop_all();
                    state.quic_proxy.stop_all();
                    if state.mpv.is_initialized() {
                        let mpv = Arc::clone(&state.mpv);
                        let _ = std::thread::Builder::new()
                            .name("lunampv-destroyed-shutdown".to_string())
                            .spawn(move || {
                                mpv.shutdown();
                            });
                    }
                    state.plugins.ws.close_all();
                    platform::cleanup_overlay();
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::mpv_attach_and_init,
            commands::mpv_open_file,
            commands::mpv_open_url,
            commands::mpv_command,
            commands::mpv_set_property,
            commands::mpv_get_property,
            commands::mpv_get_telemetry,
            commands::mpv_get_media_stats,
            commands::mpv_get_tracks,
            commands::mpv_get_chapters,
            commands::mpv_add_subtitle,
            commands::mpv_screenshot,
            commands::mpv_run_benchmark,
            commands::mpv_get_thumbnail,
            commands::window_set_native_glass_rect,
            commands::window_set_win_backdrop,
            commands::window_toggle_fullscreen,
            commands::window_set_traffic_lights_hidden,
            commands::window_show_main,
            commands::app_pick_media_file,
            commands::app_pick_media_files,
            commands::app_pick_media_folder,
            commands::app_pick_subtitle_file,
            commands::app_pick_plugin_archive,
            commands::app_get_platform_info,
            commands::app_take_pending_open_media,
            commands::app_quit,
            commands::settings_get,
            commands::settings_update,
            commands::history_list,
            commands::history_save_progress,
            commands::history_clear,
            commands::playlist_get,
            commands::playlist_set,
            commands::playlist_scan_siblings,
            commands::playlist_expand_paths,
            commands::plugin_list,
            commands::plugin_load_file,
            commands::plugin_load_entry,
            commands::plugin_load_locale,
            commands::plugin_set_enabled,
            commands::plugin_set_capabilities,
            commands::plugin_install_from_path,
            commands::plugin_uninstall,
            commands::plugin_storage_get,
            commands::plugin_storage_set,
            commands::plugin_keychain_set,
            commands::plugin_keychain_get,
            commands::plugin_keychain_delete,
            commands::plugin_subprocess_run,
            commands::plugin_http_share_start,
            commands::plugin_http_share_stop,
            commands::plugin_capture_list_sources,
            commands::plugin_capture_start_live,
            commands::plugin_capture_stop_live,
            commands::plugin_capture_status,
            commands::plugin_ws_connect,
            commands::plugin_ws_send,
            commands::plugin_ws_close,
            commands::plugin_http_fetch,
            commands::plugin_list_local_files,
            commands::updater_check,
            commands::updater_download_and_apply,
            commands::updater_cancel,
            commands::updater_consume_apply_result,
            commands::tray_sync_state,
            commands::tray_hide_popover,
        ])
        .build(tauri::generate_context!())
        .expect("error while building LunaMPV application");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            if let Some(first) = urls.into_iter().next() {
                if let Ok(path) = first.to_file_path() {
                    handle_external_media_open(app_handle, path.to_string_lossy().into_owned());
                } else {
                    handle_external_media_open(app_handle, first.to_string());
                }
            }
        }
        RunEvent::ExitRequested { code, api, .. } => {
            if request_graceful_exit(app_handle, code.unwrap_or(0)) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                if state.exit_state.load(Ordering::SeqCst) == EXIT_IDLE {
                    persist_main_window_and_playback_state(app_handle);
                }
                remove_runtime_status(state.store.data_dir());
                state.capture.stop_all();
                state.quic_proxy.stop_all();
                state.plugins.ws.close_all();
                platform::cleanup_overlay();
                // On macOS, NSApplication terminate: invokes applicationWillTerminate: -> RunEvent::Exit
                // directly without RunEvent::ExitRequested, then drops the event callback on the main
                // thread. If libmpv is still initialized here, running MpvController::drop() on the
                // main thread deadlocks against MacCommon.uninit's dispatch_sync(main_queue).
                // Keep the Arc alive through process exit so the OS reclaims it cleanly without hang.
                if state.mpv.is_initialized()
                    || state.close_in_progress.load(Ordering::SeqCst)
                {
                    std::mem::forget(Arc::clone(&state.mpv));
                }
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_window_rect_keeps_in_bounds_geometry_exact() {
        let monitors = vec![MonitorWorkArea {
            x: 0,
            y: 37,
            width: 1512,
            height: 945,
            is_primary: true,
        }];
        let restored =
            compute_restored_window_rect(Some(120), Some(90), Some(1120), Some(660), &monitors);
        assert_eq!(restored.size, Some((1120, 660)));
        assert_eq!(restored.position, Some((120, 90)));
    }

    #[test]
    fn restore_window_rect_clamps_partially_offscreen_window_into_work_area() {
        let monitors = vec![MonitorWorkArea {
            x: 0,
            y: 37,
            width: 1512,
            height: 945,
            is_primary: true,
        }];
        let restored =
            compute_restored_window_rect(Some(900), Some(10), Some(1000), Some(600), &monitors);
        assert_eq!(restored.size, Some((1000, 600)));
        assert_eq!(restored.position, Some((512, 37)));
    }

    #[test]
    fn restore_window_rect_centers_on_primary_when_external_monitor_disconnected() {
        let monitors = vec![MonitorWorkArea {
            x: 0,
            y: 37,
            width: 1512,
            height: 945,
            is_primary: true,
        }];
        // Saved on a disconnected external monitor at x=2200.
        let restored =
            compute_restored_window_rect(Some(2200), Some(100), Some(1120), Some(660), &monitors);
        assert_eq!(restored.size, Some((1120, 660)));
        assert_eq!(restored.position, Some((196, 179)));
    }

    #[test]
    fn restore_window_rect_selects_secondary_monitor_with_largest_overlap() {
        let monitors = vec![
            MonitorWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
                is_primary: true,
            },
            MonitorWorkArea {
                x: 1920,
                y: 0,
                width: 2560,
                height: 1400,
                is_primary: false,
            },
        ];
        let restored =
            compute_restored_window_rect(Some(2100), Some(120), Some(1280), Some(720), &monitors);
        assert_eq!(restored.size, Some((1280, 720)));
        assert_eq!(restored.position, Some((2100, 120)));
    }
}
