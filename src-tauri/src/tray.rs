//! Custom system tray / macOS menu bar icon and lazily-created 308px frameless popover.

use crate::platform;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::image::Image;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

pub const TRAY_ID: &str = "lunampv-tray";
pub const TRAY_POPUP_LABEL: &str = "tray-popup";
pub const TRAY_POPUP_WIDTH: f64 = 308.0;
pub const TRAY_POPUP_HEIGHT_IDLE: f64 = 196.0;
pub const TRAY_POPUP_HEIGHT_IDLE_WITH_PLUGIN: f64 = 238.0;
pub const TRAY_POPUP_HEIGHT: f64 = 320.0;
pub const TRAY_POPUP_HEIGHT_WITH_PLUGIN: f64 = 362.0;
const POPUP_MARGIN_LOGICAL: f64 = 10.0;
const BLUR_IGNORE_AFTER_SHOW_MS: u64 = 180;
const REOPEN_DEBOUNCE_AFTER_HIDE_MS: u64 = 240;

const ICON_TEMPLATE: &[u8] = include_bytes!("../icons/tray/tray-template.png");
const ICON_LIGHT: &[u8] = include_bytes!("../icons/tray/tray-light.png");
const ICON_DARK: &[u8] = include_bytes!("../icons/tray/tray-dark.png");
const ICON_LIGHT_ACTIVE: &[u8] = include_bytes!("../icons/tray/tray-light-active.png");
const ICON_DARK_ACTIVE: &[u8] = include_bytes!("../icons/tray/tray-dark-active.png");
const ICON_LIGHT_WARN: &[u8] = include_bytes!("../icons/tray/tray-light-warn.png");
const ICON_DARK_WARN: &[u8] = include_bytes!("../icons/tray/tray-dark-warn.png");

static TRAY_POPUP_BUSY: AtomicBool = AtomicBool::new(false);
static LAST_SHOWN_MS: AtomicU64 = AtomicU64::new(0);
static LAST_HIDDEN_MS: AtomicU64 = AtomicU64::new(0);

struct BusyGuard;

impl BusyGuard {
    fn try_acquire() -> Option<Self> {
        if TRAY_POPUP_BUSY
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            Some(Self)
        } else {
            None
        }
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        TRAY_POPUP_BUSY.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayVisualState {
    Idle,
    Active,
    Warn,
}

/// Exact payload shared with frontend `TraySyncState` (`src/types/ipc.ts`)
/// and emitted via the `tray-state-update` event.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TraySyncState {
    pub playing: bool,
    pub has_media: bool,
    pub title: String,
    pub time_pos: f64,
    pub duration: f64,
    pub plugin_status: Option<String>,
    pub plugin_icon: Option<String>,
    pub theme: String,
    pub locale: String,
    pub warning: bool,
}

impl Default for TraySyncState {
    fn default() -> Self {
        Self {
            playing: false,
            has_media: false,
            title: String::new(),
            time_pos: 0.0,
            duration: 0.0,
            plugin_status: None,
            plugin_icon: None,
            theme: if platform::is_system_dark_mode() {
                "dark".to_string()
            } else {
                "light".to_string()
            },
            locale: "en".to_string(),
            warning: false,
        }
    }
}

impl TraySyncState {
    pub fn visual_state(&self) -> TrayVisualState {
        if self.warning {
            TrayVisualState::Warn
        } else if self.has_media || self.playing {
            TrayVisualState::Active
        } else {
            TrayVisualState::Idle
        }
    }
}

#[derive(Debug, Clone)]
struct TrayStoreInner {
    sync: TraySyncState,
    click_action: String,
}

pub struct TrayStateStore {
    inner: Mutex<TrayStoreInner>,
}

impl Default for TrayStateStore {
    fn default() -> Self {
        Self {
            inner: Mutex::new(TrayStoreInner {
                sync: TraySyncState::default(),
                click_action: "popover".to_string(),
            }),
        }
    }
}

impl TrayStateStore {
    pub fn snapshot(&self) -> TraySyncState {
        self.inner
            .lock()
            .map(|g| g.sync.clone())
            .unwrap_or_default()
    }

    pub fn click_action(&self) -> String {
        self.inner
            .lock()
            .map(|g| g.click_action.clone())
            .unwrap_or_else(|_| "popover".to_string())
    }

    pub fn update(&self, next: TraySyncState) -> TraySyncState {
        if let Ok(mut guard) = self.inner.lock() {
            guard.sync = next.clone();
        }
        next
    }

    pub fn update_preferences(&self, theme: &str, locale: &str, click_action: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            if theme == "dark" || theme == "light" {
                guard.sync.theme = theme.to_string();
            } else {
                guard.sync.theme = if platform::is_system_dark_mode() {
                    "dark".to_string()
                } else {
                    "light".to_string()
                };
            }
            if locale.starts_with("zh") {
                guard.sync.locale = "zh-CN".to_string();
            } else if locale == "en" {
                guard.sync.locale = "en".to_string();
            }
            guard.click_action = click_action.to_string();
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Selects the appropriate 44x44 @2x tray icon bytes and whether macOS template
/// rendering should be enabled.
pub fn select_tray_icon(
    state: TrayVisualState,
    is_macos: bool,
    is_dark: bool,
) -> (&'static [u8], bool) {
    if is_macos {
        match state {
            TrayVisualState::Idle => (ICON_TEMPLATE, true),
            TrayVisualState::Active => {
                if is_dark {
                    (ICON_DARK_ACTIVE, false)
                } else {
                    (ICON_LIGHT_ACTIVE, false)
                }
            }
            TrayVisualState::Warn => {
                if is_dark {
                    (ICON_DARK_WARN, false)
                } else {
                    (ICON_LIGHT_WARN, false)
                }
            }
        }
    } else {
        match state {
            TrayVisualState::Idle => {
                if is_dark {
                    (ICON_DARK, false)
                } else {
                    (ICON_LIGHT, false)
                }
            }
            TrayVisualState::Active => {
                if is_dark {
                    (ICON_DARK_ACTIVE, false)
                } else {
                    (ICON_LIGHT_ACTIVE, false)
                }
            }
            TrayVisualState::Warn => {
                if is_dark {
                    (ICON_DARK_WARN, false)
                } else {
                    (ICON_LIGHT_WARN, false)
                }
            }
        }
    }
}

pub fn format_tray_tooltip(state: &TraySyncState) -> String {
    let clean_title = state.title.trim();
    match state.visual_state() {
        TrayVisualState::Idle => "LunaMPV - Ready".to_string(),
        TrayVisualState::Warn => "LunaMPV - Attention".to_string(),
        TrayVisualState::Active => {
            let verb = if state.playing { "Playing" } else { "Paused" };
            if clean_title.is_empty() {
                format!("LunaMPV - {verb}")
            } else {
                let short: String = clean_title.chars().take(48).collect();
                format!("LunaMPV - {verb}: {short}")
            }
        }
    }
}

pub fn resolve_effective_dark(theme_pref: &str) -> bool {
    match theme_pref {
        "dark" => true,
        "light" => false,
        _ => platform::is_system_dark_mode(),
    }
}

/// Computes the physical top-left (x, y) anchor for the tray popover clamped strictly
/// inside the monitor work area with DPI-scaled clearance.
#[allow(clippy::too_many_arguments)]
pub fn compute_tray_popup_position(
    click_x: f64,
    click_y: f64,
    work_x: i32,
    work_y: i32,
    work_w: i32,
    work_h: i32,
    popup_w: i32,
    popup_h: i32,
    scale_factor: f64,
) -> (i32, i32) {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let margin = (POPUP_MARGIN_LOGICAL * scale).round() as i32;

    let min_x = work_x + margin;
    let max_x = (work_x + work_w - popup_w - margin).max(min_x);
    let desired_x = (click_x - (popup_w as f64) / 2.0).round() as i32;
    let x = desired_x.clamp(min_x, max_x);

    let work_mid_y = (work_y as f64) + (work_h as f64) / 2.0;
    let desired_y = if click_y < work_mid_y {
        // Top menu bar (macOS) or top-docked taskbar: open below click point.
        (click_y.round() as i32).max(work_y) + margin
    } else {
        // Bottom taskbar (Windows): open above click point.
        (click_y.round() as i32) - popup_h - margin
    };

    let min_y = work_y + margin;
    let max_y = (work_y + work_h - popup_h - margin).max(min_y);
    let y = desired_y.clamp(min_y, max_y);

    (x, y)
}

pub fn setup_tray(app: &AppHandle) -> Result<(), String> {
    let is_macos = cfg!(target_os = "macos");
    let is_dark = platform::is_system_dark_mode();
    let (bytes, as_template) = select_tray_icon(TrayVisualState::Idle, is_macos, is_dark);
    let icon = Image::from_bytes(bytes).map_err(|e| format!("failed to decode tray icon: {e}"))?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("LunaMPV - Ready")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            handle_tray_event(tray.app_handle(), event);
        });

    #[cfg(target_os = "macos")]
    {
        builder = if as_template {
            builder.icon_templated(icon)
        } else {
            builder.icon(icon)
        };
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = as_template;
        builder = builder.icon(icon);
    }

    builder
        .build(app)
        .map_err(|e| format!("failed to build system tray icon: {e}"))?;

    Ok(())
}

pub fn apply_tray_sync(app: &AppHandle, state: TraySyncState) -> Result<(), String> {
    let stored = app.state::<TrayStateStore>().update(state);
    let is_macos = cfg!(target_os = "macos");
    let os_dark = platform::is_system_dark_mode();
    let (bytes, as_template) = select_tray_icon(stored.visual_state(), is_macos, os_dark);
    let tooltip = format_tray_tooltip(&stored);

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(img) = Image::from_bytes(bytes) {
            #[cfg(target_os = "macos")]
            {
                if as_template {
                    let _ = tray.set_icon_templated(Some(img));
                } else {
                    let _ = tray.set_icon(Some(img));
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = as_template;
                let _ = tray.set_icon(Some(img));
            }
        }
        let _ = tray.set_tooltip(Some(tooltip));
    }

    if let Some(popup) = app.get_webview_window(TRAY_POPUP_LABEL) {
        let ui_dark = resolve_effective_dark(&stored.theme);
        let desired_h = desired_popup_height(&stored);
        let _ = popup.set_size(LogicalSize::new(TRAY_POPUP_WIDTH, desired_h));
        platform::sync_window_theme(&popup, ui_dark, true);
        let _ = app.emit_to(TRAY_POPUP_LABEL, "tray-state-update", &stored);
    }

    Ok(())
}

pub fn hide_tray_popover(app: &AppHandle) {
    if let Some(popup) = app.get_webview_window(TRAY_POPUP_LABEL) {
        let _ = popup.hide();
        LAST_HIDDEN_MS.store(now_ms(), Ordering::SeqCst);
    }
}

pub fn show_main_window(app: &AppHandle) {
    hide_tray_popover(app);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn handle_tray_event(app: &AppHandle, event: TrayIconEvent) {
    if let TrayIconEvent::Click {
        button,
        button_state: MouseButtonState::Up,
        position,
        rect,
        ..
    } = event
    {
        let click_action_is_window = app
            .state::<TrayStateStore>()
            .click_action()
            .eq_ignore_ascii_case("window");

        let should_toggle_popover = match button {
            MouseButton::Left => !click_action_is_window,
            MouseButton::Right => click_action_is_window,
            MouseButton::Middle => false,
        };

        if !should_toggle_popover {
            show_main_window(app);
            return;
        }

        let (anchor_x, anchor_y) = match (rect.position, rect.size) {
            (tauri::Position::Physical(p), tauri::Size::Physical(s)) if s.width > 0 => (
                f64::from(p.x) + f64::from(s.width) / 2.0,
                f64::from(p.y) + f64::from(s.height) / 2.0,
            ),
            _ => (position.x, position.y),
        };

        toggle_tray_popover(app.clone(), anchor_x, anchor_y);
    }
}

fn toggle_tray_popover(app: AppHandle, anchor_x: f64, anchor_y: f64) {
    if let Some(popup) = app.get_webview_window(TRAY_POPUP_LABEL)
        && popup.is_visible().unwrap_or(false)
    {
        let _ = popup.hide();
        LAST_HIDDEN_MS.store(now_ms(), Ordering::SeqCst);
        return;
    }

    // Prevent flash-reopen when clicking the tray icon triggered focus-loss hide moments earlier.
    let hidden_ago = now_ms().saturating_sub(LAST_HIDDEN_MS.load(Ordering::SeqCst));
    if hidden_ago < REOPEN_DEBOUNCE_AFTER_HIDE_MS {
        return;
    }

    // Offload creation off tray callback to prevent Windows WebView2 STA deadlocks,
    // guarded by atomic re-entrancy lock.
    tauri::async_runtime::spawn_blocking(move || {
        let Some(_guard) = BusyGuard::try_acquire() else {
            return;
        };

        let snapshot = app.state::<TrayStateStore>().snapshot();
        let ui_dark = resolve_effective_dark(&snapshot.theme);

        let popup = match app.get_webview_window(TRAY_POPUP_LABEL) {
            Some(existing) => existing,
            None => match build_tray_popup_window(&app, &snapshot, ui_dark) {
                Ok(created) => created,
                Err(err) => {
                    eprintln!("[LunaMPV] failed to create tray-popup window: {err}");
                    return;
                }
            },
        };

        let desired_h = desired_popup_height(&snapshot);
        let _ = popup.set_size(LogicalSize::new(TRAY_POPUP_WIDTH, desired_h));
        platform::sync_window_theme(&popup, ui_dark, true);
        position_tray_popup(&app, &popup, anchor_x, anchor_y);

        let _ = app.emit_to(TRAY_POPUP_LABEL, "tray-state-update", &snapshot);
        LAST_SHOWN_MS.store(now_ms(), Ordering::SeqCst);
        let _ = popup.show();
        let _ = popup.set_focus();
    });
}

pub fn desired_popup_height(state: &TraySyncState) -> f64 {
    let has_plugin = state
        .plugin_status
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let has_media = state.has_media || !state.title.trim().is_empty();
    match (has_media, has_plugin) {
        (true, true) => TRAY_POPUP_HEIGHT_WITH_PLUGIN,
        (true, false) => TRAY_POPUP_HEIGHT,
        (false, true) => TRAY_POPUP_HEIGHT_IDLE_WITH_PLUGIN,
        (false, false) => TRAY_POPUP_HEIGHT_IDLE,
    }
}

fn build_tray_popup_window(
    app: &AppHandle,
    snapshot: &TraySyncState,
    ui_dark: bool,
) -> Result<WebviewWindow, String> {
    let theme_param = if ui_dark { "dark" } else { "light" };
    let locale_param = if snapshot.locale.starts_with("zh") {
        "zh-CN"
    } else {
        "en"
    };
    let bg_hex = if ui_dark { "#131926" } else { "#FFFFFF" };
    let url = format!("index.html?view=tray&theme={theme_param}&lang={locale_param}");
    let init_script = format!(
        "(function(){{var d=document.documentElement;d.dataset.theme='{theme_param}';d.classList.toggle('dark',{ui_dark});d.style.backgroundColor='{bg_hex}';}})();"
    );

    let builder = WebviewWindowBuilder::new(app, TRAY_POPUP_LABEL, WebviewUrl::App(url.into()))
        .title("LunaMPV Tray")
        .inner_size(TRAY_POPUP_WIDTH, desired_popup_height(snapshot))
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .background_color(platform::tray_surface_color(ui_dark))
        .initialization_script(&init_script);

    let popup = builder
        .build()
        .map_err(|e| format!("WebviewWindowBuilder::build failed: {e}"))?;

    let popup_for_events = popup.clone();
    popup.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            let shown_ago = now_ms().saturating_sub(LAST_SHOWN_MS.load(Ordering::SeqCst));
            if shown_ago >= BLUR_IGNORE_AFTER_SHOW_MS {
                let _ = popup_for_events.hide();
                LAST_HIDDEN_MS.store(now_ms(), Ordering::SeqCst);
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = popup_for_events.hide();
            LAST_HIDDEN_MS.store(now_ms(), Ordering::SeqCst);
        }
        _ => {}
    });

    Ok(popup)
}

fn position_tray_popup(app: &AppHandle, popup: &WebviewWindow, anchor_x: f64, anchor_y: f64) {
    let monitor = app
        .available_monitors()
        .ok()
        .and_then(|monitors| {
            monitors.into_iter().find(|m| {
                let pos = m.position();
                let size = m.size();
                let x0 = f64::from(pos.x);
                let y0 = f64::from(pos.y);
                let x1 = x0 + f64::from(size.width);
                let y1 = y0 + f64::from(size.height);
                anchor_x >= x0 && anchor_x <= x1 && anchor_y >= y0 && anchor_y <= y1
            })
        })
        .or_else(|| app.primary_monitor().ok().flatten());

    let Some(mon) = monitor else {
        return;
    };
    let scale = mon.scale_factor();
    let work = mon.work_area();
    let (pop_w, pop_h) = popup
        .outer_size()
        .map(|s| (s.width as i32, s.height as i32))
        .unwrap_or_else(|_| {
            (
                (TRAY_POPUP_WIDTH * scale).round() as i32,
                (TRAY_POPUP_HEIGHT * scale).round() as i32,
            )
        });

    let (x, y) = compute_tray_popup_position(
        anchor_x,
        anchor_y,
        work.position.x,
        work.position.y,
        work.size.width as i32,
        work.size.height as i32,
        pop_w,
        pop_h,
        scale,
    );

    let _ = popup.set_position(PhysicalPosition::new(x, y));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_embedded_tray_pngs_decode_cleanly() {
        for bytes in [
            ICON_TEMPLATE,
            ICON_LIGHT,
            ICON_DARK,
            ICON_LIGHT_ACTIVE,
            ICON_DARK_ACTIVE,
            ICON_LIGHT_WARN,
            ICON_DARK_WARN,
        ] {
            let img = Image::from_bytes(bytes).expect("tray PNG must decode cleanly");
            assert_eq!(img.width(), 44);
            assert_eq!(img.height(), 44);
        }
    }

    #[test]
    fn tray_icon_selection_matches_platform_and_state() {
        let (bytes, tpl) = select_tray_icon(TrayVisualState::Idle, true, true);
        assert_eq!(bytes, ICON_TEMPLATE);
        assert!(tpl);

        let (bytes, tpl) = select_tray_icon(TrayVisualState::Active, true, true);
        assert_eq!(bytes, ICON_DARK_ACTIVE);
        assert!(!tpl);

        let (bytes, tpl) = select_tray_icon(TrayVisualState::Warn, true, false);
        assert_eq!(bytes, ICON_LIGHT_WARN);
        assert!(!tpl);

        let (bytes, tpl) = select_tray_icon(TrayVisualState::Idle, false, false);
        assert_eq!(bytes, ICON_LIGHT);
        assert!(!tpl);

        let (bytes, tpl) = select_tray_icon(TrayVisualState::Idle, false, true);
        assert_eq!(bytes, ICON_DARK);
        assert!(!tpl);
    }

    #[test]
    fn tooltip_formats_concisely() {
        let idle = TraySyncState::default();
        assert_eq!(format_tray_tooltip(&idle), "LunaMPV - Ready");

        let playing = TraySyncState {
            playing: true,
            has_media: true,
            title: "Blade Runner.mkv".to_string(),
            ..TraySyncState::default()
        };
        assert_eq!(
            format_tray_tooltip(&playing),
            "LunaMPV - Playing: Blade Runner.mkv"
        );

        let paused = TraySyncState {
            playing: false,
            has_media: true,
            title: "Episode 01.mp4".to_string(),
            ..TraySyncState::default()
        };
        assert_eq!(
            format_tray_tooltip(&paused),
            "LunaMPV - Paused: Episode 01.mp4"
        );

        let warn = TraySyncState {
            warning: true,
            ..TraySyncState::default()
        };
        assert_eq!(format_tray_tooltip(&warn), "LunaMPV - Attention");
    }

    #[test]
    fn busy_guard_prevents_reentrancy() {
        let g1 = BusyGuard::try_acquire().expect("first acquire should succeed");
        assert!(BusyGuard::try_acquire().is_none());
        drop(g1);
        let g2 = BusyGuard::try_acquire().expect("re-acquire after drop should succeed");
        drop(g2);
    }

    #[test]
    fn popup_position_anchors_and_clamps_windows_1x_bottom_right() {
        let (x, y) = compute_tray_popup_position(1850.0, 1060.0, 0, 0, 1920, 1040, 308, 320, 1.0);
        assert_eq!(x, 1602);
        assert_eq!(y, 710);
    }

    #[test]
    fn popup_position_anchors_and_clamps_macos_retina_2x_top_right() {
        let (x, y) = compute_tray_popup_position(2900.0, 36.0, 0, 74, 3024, 1890, 616, 640, 2.0);
        assert_eq!(x, 2388);
        assert_eq!(y, 94);
    }

    #[test]
    fn desired_popup_height_shrinks_cleanly_when_idle() {
        let idle = TraySyncState::default();
        assert_eq!(desired_popup_height(&idle), TRAY_POPUP_HEIGHT_IDLE);

        let idle_plugin = TraySyncState {
            plugin_status: Some("Quality Lab: Anime4K".to_string()),
            ..TraySyncState::default()
        };
        assert_eq!(
            desired_popup_height(&idle_plugin),
            TRAY_POPUP_HEIGHT_IDLE_WITH_PLUGIN
        );

        let active = TraySyncState {
            has_media: true,
            title: "Sample.mp4".to_string(),
            ..TraySyncState::default()
        };
        assert_eq!(desired_popup_height(&active), TRAY_POPUP_HEIGHT);

        let active_plugin = TraySyncState {
            has_media: true,
            title: "Sample.mp4".to_string(),
            plugin_status: Some("Quality Lab: Anime4K".to_string()),
            ..TraySyncState::default()
        };
        assert_eq!(
            desired_popup_height(&active_plugin),
            TRAY_POPUP_HEIGHT_WITH_PLUGIN
        );
        assert!(desired_popup_height(&idle) < desired_popup_height(&active));
        assert!(desired_popup_height(&idle_plugin) < desired_popup_height(&active_plugin));
    }

    #[test]
    fn popup_position_clamps_left_edge() {
        let (x, y) = compute_tray_popup_position(15.0, 20.0, 0, 25, 1920, 1055, 308, 320, 1.0);
        assert_eq!(x, 10);
        assert_eq!(y, 35);
    }
}
