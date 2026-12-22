# Changelog

All notable changes to **LunaMPV** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-23

### Added

#### Phase 1 -- Core Player, Design System & Plugin Architecture
- **Native `libmpv` (`gpu-next`) Engine (`crates/lunampv-mpv`)**: Dynamic `libloading` integration on a dedicated non-blocking worker thread with cached telemetry snapshots, track/chapter introspection, hardware decode defaults (`videotoolbox-copy` on macOS `macvk`, `d3d11va-copy` on Windows `vulkan,d3d11`), screenshots, and 15-second drop-frame benchmarks.
- **Core Persistence & Presets (`crates/lunampv-core`)**: Atomic JSON storage for application settings, deduplicated playback history with watch-later resume thresholds, playlist management, and dual keyboard presets (`Modern / IINA` and `PotPlayer`).
- **Tauri v2 Native Host (`src-tauri`)**:
  - macOS `videoHostView` (`NSWindowOrderingMode::Below`) beneath transparent `WKWebView` plus optional `NSVisualEffectView` (`WithinWindow`, `HUDWindow`) glass backdrop.
  - Windows Single-HWND default (`DragAcceptFiles(hwnd, false)`) with explicit Owned-HUD (`--overlay-mode=owned`) fallback.
  - Custom `308px` frameless System Tray / macOS Menu Bar mini-controller (`tray-popup`) with adaptive `44x44` `@2x` tray glyphs, DPI-aware monitor `work_area` anchor clamping, zero idle polling, and zero-white-flash themed first paint.
  - Bounded LRU `ffmpeg` hover seekbar thumbnail extractor (`mpv_get_thumbnail`) and OS file association / CLI media open handling (`app-open-media`).
- **Silver Nocturne UI (`src/`, `DESIGN.md`)**: Bilingual (`en` / `zh-CN`) Launch Home, Cinema Playback Stage with auto-hiding floating lunar-glass pill HUD and `300px` slide-over inspector drawer, Settings & Plugin Manager modal, and `Crescent Play` brand asset suite.
- **Declarative JS/TS Plugin SDK v1 (`crates/lunampv-plugin`)**: Manifest validation, capability-gated host bridges (`mpv`, `ws`, `http-range-share`, `keychain`, `subprocess`, `storage`, `http-fetch`, `fs-read-shaders`), ZIP/folder installation, and 5 UI slots (`hud-overlay`, `inspector-tab`, `empty-state-action`, `toolbar-action`, `settings-tab`).
- **First-Party Plugin #1 (`plugins/quality-lab`)**: GLSL upscaling shader presets (Anime4K, ArtCNN, KrigBilateral, CAS), VapourSynth MVTools interpolation templates, live GPU telemetry, and 15-second benchmark UI.

#### Phase 2 -- Watch Together & Online Stream / Danmaku Plugins
- **Standalone WebSocket Room Relay (`crates/lunampv-relay`)**: Lightweight single-port Rust server exposing `GET /health` and `GET /ws` with host authority, automatic host handover, rate limiting, and deployment guide (`docs/relay-deployment.md`).
- **First-Party Plugin #2 (`plugins/watch-together`)**: Configurable relay rooms, zero-copy local HTTP Range media sharing across LAN or mesh overlays, RTT drift-compensated playback sync engine, member management, chat, and floating HUD reactions.
- **First-Party Plugin #3 (`plugins/online-danmaku`)**: `yt-dlp` stream resolver, 60fps HTML5 Canvas danmaku engine (Bilibili/local XML with lane collision avoidance and keyword filters), and Bilibili QR login backed by OS Keychain / Credential Manager.

#### Phase 3 -- Self-Update, Cross-Platform Packaging & CI/Release
- **In-App Self-Updater (`crates/lunampv-updater`)**: GitHub Releases checker with proxy fallback, `SHA256SUMS.txt` verification, Mach-O / PE header validation, and detached atomic replacement with automatic rollback.
- **Packaging & Automation**: `scripts/package-macos.mjs` (bundles `libmpv.2.dylib` + plugins, verifies `_main`-only Mach-O exports and strict codesign, builds `.zip` + `ULMO` `.dmg`), `scripts/package-windows.mjs` (portable `.zip` with `lunampv.exe`, `libmpv-2.dll`, `plugins/`, and `install-windows-shortcut.ps1`), and `.github/workflows/{ci,release}.yml`.
