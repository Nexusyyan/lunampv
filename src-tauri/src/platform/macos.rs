//! macOS AppKit host NSView, NSVisualEffectView, and appearance integration
//! for libmpv macvk --wid rendering.

use super::{GlassRect, OverlaySetupResult};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSAutoresizingMaskOptions, NSColor, NSView, NSVisualEffectBlendingMode,
    NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowButton,
    NSWindowOrderingMode,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{ns_string, NSUserDefaults};
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::WebviewWindow;

static GLASS_VIEW_PTR: AtomicUsize = AtomicUsize::new(0);

pub fn setup_video_host(window: &WebviewWindow) -> Result<OverlaySetupResult, String> {
    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "setup_video_host must run on macOS main thread".to_string())?;

    let ns_window_raw = window
        .ns_window()
        .map_err(|e| format!("failed to get NSWindow: {e}"))?;
    let ns_window = unsafe { &*(ns_window_raw as *const NSWindow) };
    let content_view = ns_window
        .contentView()
        .ok_or_else(|| "NSWindow has no contentView".to_string())?;

    content_view.setWantsLayer(true);
    if let Some(content_layer) = content_view.layer() {
        content_layer.setMasksToBounds(true);
    }

    let bounds = content_view.bounds();
    let video_host = NSView::initWithFrame(mtm.alloc::<NSView>(), bounds);
    video_host.setWantsLayer(true);
    video_host.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );

    if let Some(layer) = video_host.layer() {
        let black = NSColor::blackColor().CGColor();
        layer.setBackgroundColor(Some(&black));
        layer.setMasksToBounds(true);
    }

    // Place videoHostView strictly beneath WKWebView so mpv's host.addSubview(EmbeddedView)
    // stays behind the transparent HTML/CSS HUD layer.
    content_view.addSubview_positioned_relativeTo(
        &video_host,
        NSWindowOrderingMode::Below,
        None,
    );

    // Native NSVisualEffectView sandwiched between videoHostView and WKWebView
    // for optional native frosted glass mode.
    let glass_view = NSVisualEffectView::initWithFrame(
        mtm.alloc::<NSVisualEffectView>(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(0.0, 0.0)),
    );
    glass_view.setBlendingMode(NSVisualEffectBlendingMode::WithinWindow);
    glass_view.setMaterial(NSVisualEffectMaterial::HUDWindow);
    glass_view.setState(NSVisualEffectState::Active);
    glass_view.setWantsLayer(true);
    glass_view.setHidden(true);
    glass_view.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewMinXMargin
            | NSAutoresizingMaskOptions::ViewMaxXMargin
            | NSAutoresizingMaskOptions::ViewMaxYMargin,
    );
    if let Some(layer) = glass_view.layer() {
        layer.setCornerRadius(20.0);
        layer.setMasksToBounds(true);
    }

    content_view.addSubview_positioned_relativeTo(
        &glass_view,
        NSWindowOrderingMode::Above,
        Some(&video_host),
    );

    let wid = Retained::as_ptr(&video_host) as usize as i64;
    let glass_ptr = Retained::as_ptr(&glass_view) as usize;
    GLASS_VIEW_PTR.store(glass_ptr, Ordering::SeqCst);

    // Match OS appearance for window chrome background so AppKit/WKWebView never biases
    // prefers-color-scheme toward dark when macOS is in Light Mode; cinema black backing lives
    // strictly on video_host.layer().
    let bg = if is_system_dark_mode() {
        NSColor::colorWithSRGBRed_green_blue_alpha(12.0 / 255.0, 16.0 / 255.0, 24.0 / 255.0, 1.0)
    } else {
        NSColor::colorWithSRGBRed_green_blue_alpha(
            244.0 / 255.0,
            246.0 / 255.0,
            250.0 / 255.0,
            1.0,
        )
    };
    ns_window.setBackgroundColor(Some(&bg));
    ns_window.setHasShadow(true);
    ns_window.invalidateShadow();
    disable_webview_rubber_banding(window);

    Ok(OverlaySetupResult {
        wid,
        overlay_mode: "macos-subview".to_string(),
        native_glass_supported: true,
    })
}

/// Disables native macOS WKWebView root viewport rubber-banding and always-bounce
/// so trackpad overscroll gestures cannot pull the HTML HUD layer out of alignment
/// with native NSWindow traffic lights or the underlying libmpv video host view.
pub fn disable_webview_rubber_banding(window: &WebviewWindow) {
    let _ = window.with_webview(|platform_webview| {
        let raw = platform_webview.inner();
        if raw.is_null() {
            return;
        }
        unsafe {
            let wv = &*(raw as *const AnyObject);
            let sel_vert = objc2::sel!(_setAlwaysBounceVertical:);
            let responds_vert: Bool = objc2::msg_send![wv, respondsToSelector: sel_vert];
            if responds_vert.as_bool() {
                let _: () = objc2::msg_send![wv, _setAlwaysBounceVertical: Bool::NO];
            }
            let sel_horiz = objc2::sel!(_setAlwaysBounceHorizontal:);
            let responds_horiz: Bool = objc2::msg_send![wv, respondsToSelector: sel_horiz];
            if responds_horiz.as_bool() {
                let _: () = objc2::msg_send![wv, _setAlwaysBounceHorizontal: Bool::NO];
            }
            let sel_rubber = objc2::sel!(_setRubberBandingEnabled:);
            let responds_rubber: Bool = objc2::msg_send![wv, respondsToSelector: sel_rubber];
            if responds_rubber.as_bool() {
                let _: () = objc2::msg_send![wv, _setRubberBandingEnabled: 0usize];
            }
        }
    });
}

pub fn invalidate_shadow(window: &WebviewWindow) {
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(ns_window_raw) = win.ns_window() else {
            return;
        };
        let ns_window = unsafe { &*(ns_window_raw as *const NSWindow) };
        ns_window.setHasShadow(true);
        ns_window.invalidateShadow();
    });
}

pub fn set_traffic_lights_hidden(window: &WebviewWindow, hidden: bool) -> Result<(), String> {
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            let effective_hidden = if hidden {
                !win.is_fullscreen().unwrap_or(false)
            } else {
                false
            };
            let Ok(ns_window_raw) = win.ns_window() else {
                return;
            };
            let ns_window = unsafe { &*(ns_window_raw as *const NSWindow) };
            for kind in [
                NSWindowButton::CloseButton,
                NSWindowButton::MiniaturizeButton,
                NSWindowButton::ZoomButton,
            ] {
                if let Some(btn) = ns_window.standardWindowButton(kind) {
                    btn.setHidden(effective_hidden);
                }
            }
        })
        .map_err(|e| format!("failed to update traffic light visibility: {e}"))
}

pub fn set_native_glass_rect(window: &WebviewWindow, rect: GlassRect) -> Result<bool, String> {
    let glass_ptr = GLASS_VIEW_PTR.load(Ordering::SeqCst);
    if glass_ptr == 0 {
        return Ok(false);
    }

    let win = window.clone();
    window
        .run_on_main_thread(move || {
            let Ok(ns_window_raw) = win.ns_window() else {
                return;
            };
            let ns_window = unsafe { &*(ns_window_raw as *const NSWindow) };
            let Some(content_view) = ns_window.contentView() else {
                return;
            };
            let glass = unsafe { &*(glass_ptr as *const NSVisualEffectView) };
            if !rect.visible || rect.width <= 1.0 || rect.height <= 1.0 {
                glass.setHidden(true);
                return;
            }

            let bounds = content_view.bounds();
            let y = if content_view.isFlipped() {
                rect.y
            } else {
                bounds.size.height - rect.y - rect.height
            };

            let frame = CGRect::new(
                CGPoint::new(rect.x, y),
                CGSize::new(rect.width, rect.height),
            );
            glass.setFrame(frame);
            if let Some(layer) = glass.layer() {
                layer.setCornerRadius(rect.radius.max(0.0));
                layer.setMasksToBounds(true);
            }
            glass.setHidden(false);
        })
        .map_err(|e| format!("failed to dispatch glass rect update: {e}"))?;

    Ok(true)
}

pub fn is_system_dark_mode() -> bool {
    let defaults = NSUserDefaults::standardUserDefaults();
    match defaults.stringForKey(ns_string!("AppleInterfaceStyle")) {
        Some(style) => style.to_string().eq_ignore_ascii_case("Dark"),
        None => false,
    }
}

pub fn set_tray_window_background(window: &WebviewWindow, is_dark: bool) {
    disable_webview_rubber_banding(window);
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(ns_window_raw) = win.ns_window() else {
            return;
        };
        let ns_window = unsafe { &*(ns_window_raw as *const NSWindow) };
        let color = if is_dark {
            NSColor::colorWithSRGBRed_green_blue_alpha(
                19.0 / 255.0,
                25.0 / 255.0,
                38.0 / 255.0,
                1.0,
            )
        } else {
            NSColor::colorWithSRGBRed_green_blue_alpha(1.0, 1.0, 1.0, 1.0)
        };
        ns_window.setBackgroundColor(Some(&NSColor::clearColor()));
        if let Some(content_view) = ns_window.contentView() {
            content_view.setWantsLayer(true);
            if let Some(layer) = content_view.layer() {
                let cg = color.CGColor();
                layer.setBackgroundColor(Some(&cg));
                layer.setCornerRadius(14.0);
                layer.setMasksToBounds(true);
            }
        }
    });
}
