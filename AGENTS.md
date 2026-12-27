# LunaMPV -- Repository Agent Guide

`Lightweight, minimalist cross-platform desktop video player powered by Rust, Tauri v2, and native libmpv (gpu-next) with a declarative JS/TS plugin architecture.`

## Stack & Layout

- **Stack**: Rust 2024 + Tauri v2 + React 19 + TypeScript + Tailwind v4 + `shadcn/ui` + `pnpm` (single root Cargo Workspace)
- **License**: GPL-3.0 (Public repository; bundles full GPL `libmpv` dynamically via `libloading` and ships cross-platform in-app self-update)
- **Key paths**:
  - `crates/lunampv-core/` -- Core settings, keymaps, history, watch-later, playlist, and i18n models
  - `crates/lunampv-mpv/` -- Dynamic `libmpv` FFI (`libloading`), dedicated worker thread, and non-blocking telemetry snapshot cache
  - `crates/lunampv-quic/` -- QUIC + BBR (`quinn` / `rustls-ring`, `MTU 1200`) media transport server and local HTTP-to-QUIC bridge proxy for VOD & Live sharing
  - `crates/lunampv-plugin/` -- Declarative JS/TS plugin manifest loader, permission broker, and host capability bridges
  - `crates/lunampv-updater/` -- Cross-platform GitHub Releases self-updater (`SHA256SUMS.txt` + binary validation + atomic swap/rollback)
  - `src-tauri/` -- Tauri v2 host, macOS/Windows native video overlay glue, and custom `tray-popup` lifecycle
  - `src/` -- React + TypeScript UI (`src/locales/{en,zh-CN}.json`, `src/styles/design-tokens.css`)
  - `plugins/` -- First-party plugins dogfooding the Plugin SDK (`quality-lab`, `watch-together`, `online-danmaku`)
  - `DESIGN.md` -- Canonical `Silver Nocturne` UI design system and `Crescent Play` brand specification
  - `scripts/generate_icons.mjs` -- Reproducible icon, tray glyph, and social preview generator
  - `.github/workflows/{ci,release}.yml` -- Automated CI and idempotent Release

## Agent Interfaces

- **CLI**: `lunampv <command> --json` -> `{"ok":true,"data":...}` / `{"ok":false,"error":{"code","message","hint"}}`; exit `0` ok, `1` domain error, `2` usage. Commands: `doctor`, `status`, `logs --lines N`, `debug-bundle --out <zip>`, `settings get|set`, `history list|clear`, `playlist get|add|clear`, `plugins list|set-enabled|uninstall`, `quality-lab shaders`.
- **MCP**: `lunampv mcp` (official `rmcp` 3.17 stdio JSON-RPC server; 15 annotated tools with `dry_run` on mutations and `confirm: true` on destructive ops). Print client config: `lunampv mcp --print-config`.
- **Diagnostics**: `lunampv doctor --json`, `lunampv status --json`, `lunampv logs --lines 100 --json`, `lunampv debug-bundle --out <zip> --json`.
- **Logs**: `<PROFILE>/logs/app.jsonl.YYYY-MM-DD` (daily rolling JSONL, 14-day retention, secret redaction, `target: "audit"` on mutations, `LUNAMPV_LOG` env filter; WARN+ on stderr only, never stdout).
- **Isolation**: always pass `--profile <TEMP_DIR>` (or `LUNAMPV_PROFILE`) when testing CLI, MCP, or GUI; never touch the real user profile.

## Verification Commands

```bash
# 1. Pure 7-bit ASCII source audit, privacy gate & DESIGN.md schema/contrast lint
node scripts/check_ascii.mjs --root "."
node scripts/check-privacy.mjs --root "."
npx -p @google/design.md designmd lint DESIGN.md

# 2. Frontend typecheck, unit tests, and production build
pnpm typecheck
pnpm test
pnpm build

# 3. Rust strict lint and full workspace tests (incl. real-binary CLI & MCP contract tests)
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p lunampv --no-default-features --features custom-protocol --all-targets -- -D warnings
cargo test --workspace

# 4. Agent-interface smoke run in an isolated profile
TMP_PROFILE="$(mktemp -d)"
target/debug/lunampv --profile "$TMP_PROFILE" --json doctor
target/debug/lunampv --profile "$TMP_PROFILE" --json status
target/debug/lunampv mcp --print-config
rm -rf "$TMP_PROFILE"

# 5. Release builds (macOS .app / Windows standalone portable .exe)
pnpm tauri build --bundles app
pnpm tauri build --no-bundle --target x86_64-pc-windows-msvc --runner cargo-xwin
```

## Project-Specific Constraints

- Keep all `*.rs`, `*.ts`, `*.tsx`, `*.js`, `*.jsx`, `*.mjs`, `*.py`, `*.ps1`, and `*.yml` files 100% pure 7-bit ASCII English; place Simplified Chinese UI strings exclusively in `src/locales/zh-CN.json`.
- Follow repo-root `DESIGN.md` (`Silver Nocturne` visual school, Light + Dark dual themes for Empty/Settings/Tray surfaces, Cinema Glass for Playback) and keep `DESIGN.md` synced on any token or geometry change.
- **macOS `macvk` `--wid` threading invariant**: `libmpv` PR #19011 (`EmbeddedCommon.config`) calls `DispatchQueue.main.sync` on mpv's VO thread. NEVER block the macOS main thread on any `libmpv` call; every `#[tauri::command]` interacting with `libmpv` MUST be `async fn` offloaded via `tauri::async_runtime::spawn_blocking`, and telemetry reads MUST hit the worker-refreshed snapshot cache. Always mount `videoHostView` via `NSWindowOrderingMode::Below` beneath `WKWebView`.
- **Windows overlay invariant**: Default to Single-HWND (`gpu-api=vulkan,d3d11`, `gpu-shader-cache=yes`) with `DragAcceptFiles(hwnd, false)` right after `wid` attach and an opaque dark pre-frame cover while `videoWidth === 0`; retain Owned-HUD (`--overlay-mode=owned`) as an explicit Settings fallback.
- **Custom tray invariant**: Never use plain native OS tray menus; maintain the lazily-created frameless `tray-popup` (`308px` wide, zero idle timers, zero white flash) and dedicated `44x44` `@2x` tray glyphs (`src-tauri/icons/tray/`).
- **Privacy & plugin hygiene**: Never hardcode personal NetBird IPs, hostnames, or credentials in core or first-party plugins; store user tokens exclusively in OS Keychain / Credential Manager.
