//! LunaMPV Tauri v2 desktop host wiring native libmpv embedding, Plugin SDK v1,
//! in-app self-updater, custom 308px tray popover, and OS media file associations.

mod commands;
mod platform;
mod thumbnails;
mod tray;

#[cfg(target_os = "macos")]
use commands::OpenMediaPayload;
use lunampv_core::CoreStore;
use lunampv_mpv::MpvController;
use lunampv_plugin::{PluginHost, WsEvent};
use lunampv_updater::UpdateCheckResult;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use thumbnails::ThumbnailExtractor;
use tray::TrayStateStore;

#[derive(Debug, Clone, Default)]
struct CliArgs {
    overlay_mode_override: Option<String>,
    initial_media_path: Option<String>,
}

impl CliArgs {
    fn parse() -> Self {
        let mut out = Self::default();
        let mut iter = std::env::args().skip(1);
        while let Some(arg) = iter.next() {
            if arg == "--overlay-mode" {
                out.overlay_mode_override = iter.next();
            } else if let Some(val) = arg.strip_prefix("--overlay-mode=") {
                out.overlay_mode_override = Some(val.to_string());
            } else if arg == "--file" {
                out.initial_media_path = iter.next();
            } else if let Some(val) = arg.strip_prefix("--file=") {
                out.initial_media_path = Some(val.to_string());
            } else if !arg.starts_with('-') && out.initial_media_path.is_none() {
                // Ignore macOS LaunchServices -psn_* arguments.
                out.initial_media_path = Some(arg);
            }
        }
        out
    }
}

pub struct AppState {
    pub store: Arc<CoreStore>,
    pub mpv: Arc<MpvController>,
    pub plugins: Arc<PluginHost>,
    pub thumbnails: Arc<ThumbnailExtractor>,
    pub wid: i64,
    pub overlay_mode: String,
    pub last_update_check: Mutex<Option<UpdateCheckResult>>,
    pending_open_media: Mutex<Option<String>>,
}

impl AppState {
    #[cfg(target_os = "macos")]
    pub fn set_pending_open_media(&self, path: String) {
        if let Ok(mut guard) = self.pending_open_media.lock() {
            *guard = Some(path);
        }
    }

    pub fn take_pending_open_media(&self) -> Option<String> {
        self.pending_open_media
            .lock()
            .ok()
            .and_then(|mut g| g.take())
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

#[cfg(target_os = "macos")]
fn handle_external_media_open(app: &AppHandle, path: String) {
    if path.trim().is_empty() {
        return;
    }
    let state = app.state::<AppState>();
    if state.mpv.is_initialized() {
        tray::show_main_window(app);
        let _ = app.emit_to("main", "app-open-media", OpenMediaPayload { path });
    } else {
        state.set_pending_open_media(path);
    }
}

pub fn run() {
    let cli = CliArgs::parse();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let store = Arc::new(
                CoreStore::open_default()
                    .map_err(|e| format!("failed to open LunaMPV CoreStore: {e}"))?,
            );
            let settings = store.settings().unwrap_or_default();
            let requested_overlay = cli
                .overlay_mode_override
                .clone()
                .unwrap_or_else(|| settings.overlay_mode.clone());

            let window = app
                .get_webview_window("main")
                .ok_or("main window missing")?;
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

            let state = AppState {
                store,
                mpv: Arc::new(MpvController::new()),
                plugins,
                thumbnails: Arc::new(ThumbnailExtractor::default()),
                wid: overlay.wid,
                overlay_mode: overlay.overlay_mode,
                last_update_check: Mutex::new(None),
                pending_open_media: Mutex::new(cli.initial_media_path.clone()),
            };
            app.manage(state);

            tray::setup_tray(app.handle())?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && let WindowEvent::Destroyed = event
            {
                let state = window.app_handle().state::<AppState>();
                state.mpv.shutdown();
                state.plugins.ws.close_all();
                platform::cleanup_overlay();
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
            commands::mpv_get_tracks,
            commands::mpv_get_chapters,
            commands::mpv_add_subtitle,
            commands::mpv_screenshot,
            commands::mpv_run_benchmark,
            commands::mpv_get_thumbnail,
            commands::window_set_native_glass_rect,
            commands::window_set_win_backdrop,
            commands::window_toggle_fullscreen,
            commands::window_show_main,
            commands::app_pick_media_file,
            commands::app_pick_subtitle_file,
            commands::app_pick_plugin_archive,
            commands::app_get_platform_info,
            commands::app_quit,
            commands::settings_get,
            commands::settings_update,
            commands::history_list,
            commands::history_save_progress,
            commands::history_clear,
            commands::playlist_get,
            commands::playlist_set,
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
            commands::plugin_ws_connect,
            commands::plugin_ws_send,
            commands::plugin_ws_close,
            commands::plugin_http_fetch,
            commands::plugin_list_local_files,
            commands::updater_check,
            commands::updater_download_and_apply,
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
        RunEvent::Exit => {
            let state = app_handle.state::<AppState>();
            state.mpv.shutdown();
            state.plugins.ws.close_all();
            platform::cleanup_overlay();
        }
        _ => {}
    });
}
