//! Windows Win32 HWND integration for libmpv (Single-HWND default; Owned-HUD fallback)
//! and Windows taskbar theme detection.

use super::OverlaySetupResult;
use std::sync::atomic::{AtomicIsize, Ordering};
use tauri::WebviewWindow;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWCP_ROUND, DWMWA_SYSTEMBACKDROP_TYPE,
    DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{ClientToScreen, CreateSolidBrush};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD,
    REG_VALUE_TYPE,
};
use windows::Win32::UI::Shell::{
    DefSubclassProc, DragAcceptFiles, RemoveWindowSubclass, SetWindowSubclass,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, IsIconic, RegisterClassW,
    SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_HIDE, SW_SHOWNOACTIVATE,
    WM_ACTIVATE, WM_DESTROY, WM_MOVE, WM_SHOWWINDOW, WM_SIZE, WM_WINDOWPOSCHANGED, WNDCLASSW,
    WS_CLIPCHILDREN, WS_CLIPSIBLINGS, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    WS_POPUP, WS_VISIBLE,
};

static OWNED_VIDEO_HWND: AtomicIsize = AtomicIsize::new(0);
static OWNED_TAURI_HWND: AtomicIsize = AtomicIsize::new(0);
const SUBCLASS_ID: usize = 0x4C55_4E41;

fn wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn apply_dwm_chrome(hwnd: HWND, dark_mode: bool) {
    unsafe {
        let dark: i32 = i32::from(dark_mode);
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        );
        let corner = DWMWCP_ROUND.0;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&corner as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        );
    }
}

pub fn set_immersive_dark_mode(window: &WebviewWindow, is_dark: bool) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        apply_dwm_chrome(hwnd, is_dark);
    }
}

pub fn is_system_dark_mode() -> bool {
    let subkey = wide_null("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
    let value_name = wide_null("SystemUsesLightTheme");
    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return true;
        }
        let mut reg_type = REG_VALUE_TYPE(0);
        let mut data: u32 = 0;
        let mut data_len = std::mem::size_of::<u32>() as u32;
        let query_res = RegQueryValueExW(
            hkey,
            PCWSTR(value_name.as_ptr()),
            None,
            Some(&mut reg_type),
            Some((&mut data as *mut u32).cast()),
            Some(&mut data_len),
        );
        let _ = RegCloseKey(hkey);
        if query_res.is_ok() && reg_type == REG_DWORD {
            return data == 0;
        }
    }
    true
}

fn sync_owned_video_geometry(tauri_hwnd: HWND, video_hwnd: HWND) {
    unsafe {
        if IsIconic(tauri_hwnd).as_bool() {
            let _ = ShowWindow(video_hwnd, SW_HIDE);
            return;
        }
        let mut rc = RECT::default();
        if GetClientRect(tauri_hwnd, &mut rc).is_err() {
            return;
        }
        let mut origin = POINT { x: 0, y: 0 };
        let _ = ClientToScreen(tauri_hwnd, &mut origin);
        let width = (rc.right - rc.left).max(1);
        let height = (rc.bottom - rc.top).max(1);
        let _ = ShowWindow(video_hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(
            video_hwnd,
            Some(tauri_hwnd),
            origin.x,
            origin.y,
            width,
            height,
            SWP_NOACTIVATE,
        );
    }
}

unsafe extern "system" fn owned_sync_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uid_subclass: usize,
    ref_data: usize,
) -> LRESULT {
    let video_hwnd = HWND(ref_data as *mut core::ffi::c_void);
    match msg {
        WM_WINDOWPOSCHANGED | WM_SIZE | WM_MOVE => {
            sync_owned_video_geometry(hwnd, video_hwnd);
        }
        WM_ACTIVATE => unsafe {
            let _ = SetWindowPos(
                video_hwnd,
                Some(hwnd),
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            );
        },
        WM_SHOWWINDOW => unsafe {
            if wparam.0 == 0 {
                let _ = ShowWindow(video_hwnd, SW_HIDE);
            } else {
                sync_owned_video_geometry(hwnd, video_hwnd);
            }
        },
        WM_DESTROY => {
            unsafe {
                let _ = RemoveWindowSubclass(hwnd, Some(owned_sync_subclass_proc), SUBCLASS_ID);
                let _ = DestroyWindow(video_hwnd);
            }
            OWNED_VIDEO_HWND.store(0, Ordering::SeqCst);
            OWNED_TAURI_HWND.store(0, Ordering::SeqCst);
        }
        _ => {}
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

unsafe extern "system" fn video_host_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

pub fn setup_video_host(
    window: &WebviewWindow,
    overlay_mode: &str,
) -> Result<OverlaySetupResult, String> {
    let raw_hwnd = window
        .hwnd()
        .map_err(|e| format!("failed to get HWND: {e}"))?;
    let tauri_hwnd = HWND(raw_hwnd.0 as _);
    apply_dwm_chrome(tauri_hwnd, is_system_dark_mode());

    if overlay_mode.eq_ignore_ascii_case("owned") {
        let class_name_w = wide_null("LunaMpvVideoHostWindow");
        let title_w = wide_null("LunaMPV Video Host");

        let video_hwnd = unsafe {
            let hinstance = GetModuleHandleW(None)
                .map_err(|e| format!("GetModuleHandleW failed: {e}"))?;
            let brush = CreateSolidBrush(COLORREF(0));
            let wc = WNDCLASSW {
                lpfnWndProc: Some(video_host_wnd_proc),
                hInstance: hinstance.into(),
                hbrBackground: brush,
                lpszClassName: PCWSTR(class_name_w.as_ptr()),
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);

            let mut rc = RECT::default();
            let _ = GetClientRect(tauri_hwnd, &mut rc);
            let mut origin = POINT { x: 0, y: 0 };
            let _ = ClientToScreen(tauri_hwnd, &mut origin);
            let w = (rc.right - rc.left).max(680);
            let h = (rc.bottom - rc.top).max(420);

            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT,
                PCWSTR(class_name_w.as_ptr()),
                PCWSTR(title_w.as_ptr()),
                WS_POPUP | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
                origin.x,
                origin.y,
                w,
                h,
                None,
                None,
                Some(hinstance.into()),
                None,
            )
            .map_err(|e| format!("CreateWindowExW failed: {e}"))?
        };

        OWNED_VIDEO_HWND.store(video_hwnd.0 as isize, Ordering::SeqCst);
        OWNED_TAURI_HWND.store(tauri_hwnd.0 as isize, Ordering::SeqCst);

        unsafe {
            let _ = SetWindowSubclass(
                tauri_hwnd,
                Some(owned_sync_subclass_proc),
                SUBCLASS_ID,
                video_hwnd.0 as usize,
            );
        }
        sync_owned_video_geometry(tauri_hwnd, video_hwnd);

        return Ok(OverlaySetupResult {
            wid: video_hwnd.0 as isize as i64,
            overlay_mode: "win-owned-hud".to_string(),
            native_glass_supported: false,
        });
    }

    Ok(OverlaySetupResult {
        wid: tauri_hwnd.0 as isize as i64,
        overlay_mode: "win-single-hwnd".to_string(),
        native_glass_supported: false,
    })
}

pub fn post_wid_attach(window: &WebviewWindow, overlay_mode: &str) {
    if overlay_mode.eq_ignore_ascii_case("owned") {
        return;
    }
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            // Prevent libmpv from hijacking WM_DROPFILES away from WebView2.
            DragAcceptFiles(hwnd, false);
        }
    }
}

pub fn set_win_backdrop(window: &WebviewWindow, mode: &str) -> Result<bool, String> {
    let raw_hwnd = window
        .hwnd()
        .map_err(|e| format!("failed to get HWND: {e}"))?;
    let hwnd = HWND(raw_hwnd.0 as _);
    // Win11 DWMWA_SYSTEMBACKDROP_TYPE values: 1=None, 2=MainWindow(Mica), 3=Transient(Acrylic).
    let value: i32 = match mode {
        "acrylic" => 3,
        "mica" => 2,
        _ => 1,
    };
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_SYSTEMBACKDROP_TYPE,
            (&value as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        );
    }
    Ok(true)
}

pub fn set_traffic_lights_hidden(_window: &WebviewWindow, _hidden: bool) {}

pub fn cleanup_overlay() {
    let video_ptr = OWNED_VIDEO_HWND.swap(0, Ordering::SeqCst);
    let tauri_ptr = OWNED_TAURI_HWND.swap(0, Ordering::SeqCst);
    if tauri_ptr != 0 {
        unsafe {
            let _ = RemoveWindowSubclass(
                HWND(tauri_ptr as *mut core::ffi::c_void),
                Some(owned_sync_subclass_proc),
                SUBCLASS_ID,
            );
        }
    }
    if video_ptr != 0 {
        unsafe {
            let _ = DestroyWindow(HWND(video_ptr as *mut core::ffi::c_void));
        }
    }
}
