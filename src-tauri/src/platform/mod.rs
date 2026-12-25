//! Platform-specific native video host, glass backdrop, and OS theme integration.

use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::window::Color;
use tauri::{AppHandle, WebviewWindow};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlaySetupResult {
    pub wid: i64,
    pub overlay_mode: String,
    pub native_glass_supported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlassRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
    pub radius: f64,
}

pub fn setup_video_host(
    window: &WebviewWindow,
    overlay_mode: &str,
) -> Result<OverlaySetupResult, String> {
    #[cfg(target_os = "macos")]
    {
        let _ = overlay_mode;
        macos::setup_video_host(window)
    }

    #[cfg(target_os = "windows")]
    {
        windows::setup_video_host(window, overlay_mode)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, overlay_mode);
        Err("unsupported desktop platform for native libmpv embedding".to_string())
    }
}

pub fn post_wid_attach(window: &WebviewWindow, overlay_mode: &str) {
    #[cfg(target_os = "macos")]
    {
        let _ = overlay_mode;
        macos::invalidate_shadow(window);
    }
    #[cfg(target_os = "windows")]
    {
        windows::post_wid_attach(window, overlay_mode);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, overlay_mode);
    }
}

pub fn invalidate_shadow(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        macos::invalidate_shadow(window);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
    }
}

pub fn set_traffic_lights_hidden(window: &WebviewWindow, hidden: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos::set_traffic_lights_hidden(window, hidden)
    }

    #[cfg(target_os = "windows")]
    {
        windows::set_traffic_lights_hidden(window, hidden);
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, hidden);
        Ok(())
    }
}

pub fn set_native_glass_rect(window: &WebviewWindow, rect: GlassRect) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        macos::set_native_glass_rect(window, rect)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, rect);
        Ok(false)
    }
}

pub fn set_win_backdrop(window: &WebviewWindow, mode: &str) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        windows::set_win_backdrop(window, mode)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, mode);
        Ok(false)
    }
}

pub fn is_system_dark_mode() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::is_system_dark_mode()
    }

    #[cfg(target_os = "windows")]
    {
        windows::is_system_dark_mode()
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        true
    }
}

/// Returns the DESIGN.md tray popover surface color for zero-white-flash native paint.
pub fn tray_surface_color(is_dark: bool) -> Color {
    if is_dark {
        // DESIGN.md dark.surface = #131926
        Color(0x13, 0x19, 0x26, 0xFF)
    } else {
        // DESIGN.md light.surface = #FFFFFF
        Color(0xFF, 0xFF, 0xFF, 0xFF)
    }
}

pub fn sync_window_theme(window: &WebviewWindow, is_dark: bool, is_tray: bool) {
    if is_tray {
        let _ = window.set_background_color(Some(tray_surface_color(is_dark)));
    }
    #[cfg(target_os = "windows")]
    {
        windows::set_immersive_dark_mode(window, is_dark);
    }
    #[cfg(target_os = "macos")]
    {
        if is_tray {
            macos::set_tray_window_background(window, is_dark);
        }
    }
}

pub fn cleanup_overlay() {
    #[cfg(target_os = "windows")]
    {
        windows::cleanup_overlay();
    }
}

pub fn register_url_protocol_if_supported() {
    #[cfg(target_os = "windows")]
    {
        windows::register_url_protocol_current_user();
    }
}

pub fn try_forward_to_running_instance(profile_dir: &Path, raw_media: Option<&str>) -> bool {
    #[cfg(target_os = "windows")]
    {
        windows::try_forward_to_running_instance(profile_dir, raw_media)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (profile_dir, raw_media);
        false
    }
}

pub fn start_single_instance_listener(app: AppHandle, profile_dir: &Path) {
    #[cfg(target_os = "windows")]
    {
        windows::start_single_instance_listener(app, profile_dir);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, profile_dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_surface_colors_match_design_tokens() {
        let dark = tray_surface_color(true);
        assert_eq!((dark.0, dark.1, dark.2, dark.3), (0x13, 0x19, 0x26, 0xFF));
        let light = tray_surface_color(false);
        assert_eq!((light.0, light.1, light.2, light.3), (0xFF, 0xFF, 0xFF, 0xFF));
    }
}
