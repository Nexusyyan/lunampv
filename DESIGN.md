---
version: alpha
name: "LunaMPV"
description: "Silver Nocturne design system for LunaMPV, a lightweight cross-platform desktop video player built on Rust, Tauri v2, and native libmpv."
---

# Design System: LunaMPV

## Overview

**Visual World:** **Silver Nocturne** (Moonlit Cinema Glass). LunaMPV balances two intentional visual states without mixing their physics:

1. **Cinema Playback Stage (Always Dark & Borderless):** Video occupies 100% of the window viewport. Controls appear only on demand inside a centered floating lunar-glass pill dock and an optional right-side slide-over inspector drawer, vanishing cleanly when the pointer rests.
2. **Launch Home, Settings & Custom Tray Popover (Light + Dark Dual Theme):** Crisp, airy desktop surfaces that follow OS appearance (or user override) with cool pearl-mist daylight clarity (`#F4F6FA` / `#FFFFFF`) and calm moonlit obsidian darkness (`#0C1018` / `#131926`), anchored by a single moonlight-blue accent (`#8AB4F8` in dark / `#2563EB` in light).

**Brand Identity & Master Assets:**

- **Product Name:** `LunaMPV` (lowercase ASCII repository and binary slug: `lunampv`)
- **Logo Motif:** **Concept A -- Crescent Play** (a geometric waxing crescent moon in deep lunar slate cradling a softly rounded cobalt play triangle) framed inside a **Light Frost squircle tile** (`#FFFFFF` to `#E5ECF7`) for crisp legibility on both dark Docks/taskbars and light desktops.
- **Synced Brand Surfaces:**
  - Master `1024x1024` vector: `src-tauri/icons/logo.svg`
  - Desktop & taskbar bundle: `src-tauri/icons/{icon.icns, icon.ico, icon.png, 32x32.png, 64x64.png, 128x128.png, 128x128@2x.png}`
  - Dedicated `44x44` (`@2x`, logical `22pt`) tray & menu bar glyphs: `src-tauri/icons/tray/{tray-template, tray-light, tray-dark, tray-light-active, tray-dark-active, tray-light-warn, tray-dark-warn}.png`
  - Web favicon: `public/favicon.svg`
  - In-app monochrome & tile component: `src/components/BrandLogo.tsx`
  - GitHub social preview: `assets/social-preview.svg` and `assets/social-preview.png` (`1280x640`)
  - Reproducible generator: `scripts/generate_icons.mjs`

## Colors

All text/surface pairings meet or exceed WCAG AA `4.5:1` contrast. Playback surfaces use cool smoked glass calibrated to stay neutral against SDR and HDR10 cinema frames.

```yaml
colors:
  primary: "#2563EB"
  dark:
    canvas: "#0C1018"
    surface: "#131926"
    surface-elevated: "#1A2233"
    surface-hover: "#202A3F"
    border: "#263248"
    border-strong: "#364663"
    text-primary: "#F1F5F9"
    text-secondary: "#CBD5E1"
    text-muted: "#94A3B8"
    accent: "#8AB4F8"
    accent-hover: "#A8C7FA"
    on-accent: "#0B1220"
    success: "#4ADE80"
    warning: "#FBBF24"
    danger: "#F87171"
  light:
    canvas: "#F4F6FA"
    surface: "#FFFFFF"
    surface-subtle: "#EDF1F7"
    surface-hover: "#E4EAF3"
    border: "#DCE3EE"
    border-strong: "#C2CDDE"
    text-primary: "#0F172A"
    text-secondary: "#334155"
    text-muted: "#475569"
    accent: "#2563EB"
    accent-hover: "#1D4ED8"
    on-accent: "#FFFFFF"
    success: "#15803D"
    warning: "#B45309"
    danger: "#DC2626"
  cinema:
    stage: "#000000"
    hud-bg: "rgba(10, 14, 22, 0.22)"
    hud-bg-win: "rgba(10, 14, 22, 0.34)"
    drawer-bg: "rgba(13, 17, 27, 0.78)"
    hairline: "rgba(226, 238, 255, 0.18)"
    specular: "rgba(255, 255, 255, 0.16)"
    text-primary: "#F8FAFC"
    text-secondary: "#CBD5E1"
    track-bg: "rgba(255, 255, 255, 0.20)"
```

## Typography

LunaMPV enforces a strict two-family type system: native OS sans-serif for all interface prose and labels, paired with native monospace strictly for timecodes, frame rates, shader diagnostics, and file paths. Body content stays within three size tiers (`16px`, `13.5px`, `12.5px`), uses sentence case for controls, and applies `font-variant-numeric: tabular-nums` to every live counter so timecodes and FPS readouts never jitter horizontally.

```yaml
typography:
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
    fontSize: "20px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  heading:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
    fontSize: "13.5px"
    fontWeight: 400
    lineHeight: 1.45
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
    fontSize: "12.5px"
    fontWeight: 500
    lineHeight: 1.3
  telemetry:
    fontFamily: "'SF Mono', 'JetBrains Mono', 'Cascadia Mono', ui-monospace, monospace"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.35
    fontFeature: "'tnum' 1"
```

## Layout

LunaMPV opens directly into a calm functional workspace with zero marketing banners:

- **Empty Launch Home:** Single-row `44px` draggable titlebar (on macOS, native traffic lights only on the left with no titlebar logo or wordmark; on Windows/Linux frameless chrome, `BrandLogo` + `LunaMPV` wordmark on the left; theme toggle, Settings gear icon, and platform window controls on the right), optional slim **Active Session Return Banner** when a background room/plugin session is live, centered focal drag-and-drop viewport (`max-width: 760px`), followed by a two-column bottom strip for **Recent Playback** (with watch-later timestamps) and **Plugins** (automatically hidden when no plugin launchers are active, letting Recent Playback span full width).
- **Full-Window Plugin Workspace (`surface="workspace"`):** Same Light + Dark Silver Nocturne chrome and `44px` titlebar (`Home` return button + plugin identity) hosting full-window plugin flows up to `1440px` wide (such as the **Watch Together Screening Room**: top room status strip, `1.55fr` left drag-and-drop/local/online/recent screening picker or guest waiting stage, `0.95fr` right live member & text-chat column) with native file drag-and-drop forwarding so users never have to dismiss a modal and return to Launch Home to open media.
- **Cinema Playback Shell:** Edge-to-edge `100vw x 100vh` native `libmpv` video canvas (`macOS` `videoHostView` positioned strictly beneath transparent `WKWebView`; `Windows` Single-HWND behind transparent `WebView2` with an opaque black pre-frame cover until `videoWidth > 0`).
  - Top auto-hiding `44px` translucent scrim (`data-tauri-drag-region`) showing back button, file title, settings action, and window controls (with macOS traffic lights synchronized to HUD visibility).
  - Bottom centered floating pill HUD (`max-width: 720px`, `20px` bottom clearance) with seekbar, hover thumbnail preview card (`160x90`), transport controls, volume/speed, track/subtitle quick popovers, playlist toggle, drawer toggle, and fullscreen toggle.
  - Right-side slide-over glass inspector drawer (`320px` wide, inset `16px` from top/right/bottom clearance) hosting a single-row tab strip (`Tracks`, `Playlist` as concise text plus mounted plugin tabs as compact icon buttons with tooltips).
- **Custom System Tray / macOS Menu Bar Popover:** Fixed `308px` width, dynamic height (`max-height: 460px`), anchored strictly inside monitor `work_area` with `10px` DPI-scaled clearance.

```yaml
spacing:
  unit: "4px"
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  hud-clearance: "20px"
  drawer-width: "320px"
  tray-width: "308px"
  titlebar-height: "44px"
```

## Elevation & Depth

LunaMPV uses three distinct depth tiers matched to real OS compositor capabilities verified in Phase 0:

1. **Flat Tonal Separation (Empty Home & Settings):** Canvas (`#F4F6FA` / `#0C1018`) vs elevated cards (`#FFFFFF` / `#131926`) separated by crisp `1px` hairlines (`border`) with zero heavy shadows.
2. **Floating Cinema Glass (Playback HUD & Right Drawer):**
   - Follows the active **Light** (frosted alabaster `rgba(248, 250, 253, 0.84-0.88)` + deep slate ink `#0F172A` + blue accent `#2563EB`) and **Dark** (moonlit charcoal `rgba(13, 17, 27, 0.78)` + snow ink `#F8FAFC` + lunar blue `#8AB4F8`) theme across the 44px topbar, bottom HUD pill, popovers, right inspector drawer (including all plugin inspector tabs), context menu, media info overlay, and toasts.
   - **macOS (`macOS 27+` `WKWebView`):** Real-time GPU frosted glass via `backdrop-filter: blur(20px)` over live `CAMetalLayer` video (Phase 0 verified 0 drops at `2940x1846` 60fps with ArtCNN + VapourSynth), with optional `NSVisualEffectView` (`WithinWindow`, `HUDWindow`) fallback. Top `1px` specular inner rim + ambient shadow.
   - **Windows 11 (`WebView2`):** Calibrated high-contrast translucent glass (`rgba(14, 18, 28, 0.76)` dark / `rgba(248, 250, 253, 0.92)` light) + crisp `1px` perimeter hairline + specular inner rim (`0` GPU overhead, `0` Airspace clipping).
3. **Transient Popovers & Tray Mini-Controller:** Crisp `1px` border + dual-stop ambient shadow (`0 16px 40px rgba(0, 0, 0, 0.36)` in dark / `0 12px 32px rgba(15, 23, 42, 0.10)` in light).

## Shapes

Generous optical corner rounding echoes the `Crescent Play` squircle motif while keeping dense inspector controls crisp and disciplined.

```yaml
rounded:
  xs: "6px"
  sm: "8px"
  md: "10px"
  lg: "14px"
  drawer: "18px"
  hud: "20px"
  pill: "999px"
```

## Motion & Micro-interaction

Transitions stay brisk, purposeful, and GPU-composited (`opacity` and `transform` only; never `transition: all`). Every animation respects `@media (prefers-reduced-motion: reduce)`.

- **HUD Auto-Hide:** Fades out smoothly after `2400ms` of pointer stillness during active playback (`220ms` ease-out); wakes immediately on pointer move or keyboard transport input. Never auto-hides while the pointer hovers the HUD, while a popover/drawer is open, or while paused.
- **Inspector Drawer:** Slides `12px` + opacity fade (`200ms`).
- **Tray Popover:** Instant first-frame themed paint (zero white flash), zero idle polling timers while hidden.

```yaml
motion:
  fast:
    duration: "140ms"
    delay: "0ms"
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  standard:
    duration: "200ms"
    delay: "0ms"
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  hud-fade:
    duration: "220ms"
    delay: "0ms"
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
```

## Voice & Content Strategy

- **Bilingual from Day 1 (`en` and `zh-CN`):** Auto-detect OS locale on first launch, persist manual override, and provide a clean Language selector inside Settings -> General. All Chinese copy lives strictly in `src/locales/zh-CN.json`; source files stay 100% pure 7-bit ASCII English.
- **Calm, Direct Microcopy:** Lead controls and status messages with user outcomes (`"Hardware decode active"`, `"Subtitle delay +0.10s"`, `"Ready to play"`), never raw internal FFI/error codes unless inside an expandable diagnostics disclosure.
- **Typography Hygiene:** Sentence case on buttons and headings; zero decorative eyebrow kickers, zero marketing filler, zero em-dashes in UI copy.

## Components

Every core component and first-party plugin slot consumes the same token tree so third-party JS/TS plugins feel native to LunaMPV out of the box.

```yaml
components:
  primary-button-light:
    backgroundColor: "{colors.light.accent}"
    textColor: "{colors.light.on-accent}"
    rounded: "{rounded.md}"
    typography: "{typography.label}"
    padding: "{spacing.sm}"
  primary-button-dark:
    backgroundColor: "{colors.dark.accent}"
    textColor: "{colors.dark.on-accent}"
    rounded: "{rounded.md}"
    typography: "{typography.label}"
    padding: "{spacing.sm}"
  empty-card-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.text-primary}"
    rounded: "{rounded.lg}"
    typography: "{typography.body}"
    padding: "{spacing.lg}"
  empty-card-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.text-primary}"
    rounded: "{rounded.lg}"
    typography: "{typography.body}"
    padding: "{spacing.lg}"
  tray-popover-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.text-primary}"
    rounded: "{rounded.lg}"
    width: "{spacing.tray-width}"
    padding: "{spacing.md}"
  tray-popover-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.text-primary}"
    rounded: "{rounded.lg}"
    width: "{spacing.tray-width}"
    padding: "{spacing.md}"
  hud-pill:
    backgroundColor: "{colors.cinema.stage}"
    textColor: "{colors.cinema.text-primary}"
    rounded: "{rounded.hud}"
    typography: "{typography.label}"
    padding: "{spacing.md}"
  inspector-drawer:
    backgroundColor: "{colors.dark.surface-elevated}"
    textColor: "{colors.dark.text-primary}"
    rounded: "{rounded.drawer}"
    width: "{spacing.drawer-width}"
    padding: "{spacing.lg}"
  telemetry-readout:
    backgroundColor: "{colors.dark.canvas}"
    textColor: "{colors.dark.success}"
    rounded: "{rounded.sm}"
    typography: "{typography.telemetry}"
    padding: "{spacing.sm}"
  status-warning-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.warning}"
    rounded: "{rounded.xs}"
    typography: "{typography.label}"
  status-danger-light:
    backgroundColor: "{colors.light.danger}"
    textColor: "{colors.light.on-accent}"
    rounded: "{rounded.md}"
    typography: "{typography.label}"
```

### Core Component Specifications

1. **Floating Cinema Pill HUD:** Single centered pill containing two tight rows: full-width interactive seekbar (with `160x90` rounded hover thumbnail preview card and tabular timecodes) above a balanced transport row (Play/Pause, Volume slider, Playback Speed popover, Audio/Subtitle quick selectors, Playlist toggle, Inspector Drawer toggle, Fullscreen).
2. **Right-Side Glass Inspector Drawer:** Mounted on demand (`320px` wide), single-row tab strip switching between core text tabs (`Tracks`, `Playlist`) and registered plugin icon tabs (e.g., `Quality Lab`, `Watch Together`, `Danmaku`) with accessible tooltips. Uses tactile segmented selectors and switches (`shadcn/ui`) rather than native `<select>` dropdowns.
3. **Custom System Tray & macOS Menu Bar Mini-Controller (`index.html?view=tray`):**
   - **Click Model:** Left-click on Windows/macOS toggles the `308px` custom `tray-popup` mini-controller (with Right-click or Settings option to bring main window directly); `show_menu_on_left_click(false)` on `TrayIconBuilder`.
   - **Content:** Compact brand header + playback state dot, active media title + slim seek bar + `-10s / Play-Pause / +10s` transport controls (hidden cleanly when idle with no media loaded), active plugin status strip using each plugin's own slot icon, `Show Window` / `Open File` quick row, and `Settings` / `Quit LunaMPV` footer.
   - **Icon Set (`src-tauri/icons/tray/`):** macOS idle uses `tray-template.png` (`icon_as_template(true)`); active/warn states and Windows taskbar select Light/Dark `44x44` `@2x` variants dynamically via `AppleInterfaceStyle` / `SystemUsesLightTheme`.
4. **Declarative Plugin UI Slots:**
   - `hud-overlay`: Pointer-pass-through (`pointer-events: none`) full-viewport canvas/DOM layer above video and beneath HUD (used by 60fps HTML5 Bilibili Danmaku and Watch Together reaction bubbles).
   - `inspector-tab`: Renders inside the `320px` right-side glass drawer inheriting `DESIGN.md` CSS custom properties automatically.
   - `empty-state-action`: Clean entry row inside the Launch Home "Plugins" card.
   - `toolbar-action`: Compact icon action in the HUD secondary control group, supporting active state highlighting.
   - `settings-tab`: Dedicated sidebar entry and settings pane under the dynamic Plugins section inside Settings (automatically added when enabled and unmounted when disabled).

## Do's and Don'ts

- **Do** keep the playback canvas 100% unobstructed when idle, letting the floating pill HUD and right drawer vanish cleanly after pointer inactivity.
- **Do** use `font-variant-numeric: tabular-nums` on every timecode, duration, FPS counter, subtitle offset, and drop metric.
- **Do** maintain full Light and Dark theme parity across Launch Home, Settings, Plugin Manager, and the `308px` Tray Popover, syncing native window background colors before first paint to eliminate white flashes.
- **Do** keep core downloads lean by shipping only `libmpv` in the core bundle and routing optional shaders/VapourSynth/online features through the Plugin SDK.
- **Don't** fall back to a plain native OS tray menu (`NSMenu` / Win32 menu) or shrink the full Light Frost app tile directly into the `22pt` macOS menu bar.
- **Don't** place decorative non-interactive chips, eyebrow kickers, or nested bordered card cages inside the HUD or Launch Home.
- **Don't** use `transition: all` or run idle polling timers while the tray popover or inspector drawer is hidden.
