<div align="center">

<img src="assets/social-preview.png" alt="LunaMPV - Silver Nocturne Desktop Video Player" width="100%" />

# LunaMPV

**Lightweight, minimalist cross-platform desktop video player powered by Rust, Tauri v2, and native `libmpv` (`gpu-next`) with a declarative JS/TS plugin architecture.**

[English](README.md) | [简体中文](README.zh-CN.md) | [Design System](DESIGN.md) | [Plugin SDK](docs/plugin-sdk.md) | [Relay Guide](docs/relay-deployment.md)

![License](https://img.shields.io/badge/license-GPL--3.0-111827?style=flat-square)
![Platforms](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Windows%20x64-111827?style=flat-square)
![Stack](https://img.shields.io/badge/stack-Rust%20%2B%20Tauri%20v2%20%2B%20libmpv-111827?style=flat-square)
![CI](https://img.shields.io/github/actions/workflow/status/Nexusyyan/lunampv/ci.yml?branch=main&style=flat-square&label=CI&color=111827)
![Release](https://img.shields.io/github/v/release/Nexusyyan/lunampv?style=flat-square&label=release&color=111827)

</div>

---

## Highlights

- **Native `libmpv` (`gpu-next`) Zero-Copy Playback**: Dynamically loads `libmpv` via `libloading` on a dedicated non-blocking worker thread (`macvk` Vulkan-over-Metal on macOS arm64; `vulkan,d3d11` Single-HWND with Owned-HUD fallback on Windows 11 x64).
- **Silver Nocturne Dual-Mode Interface**: Borderless, auto-hiding Cinema Glass floating pill HUD and `300px` slide-over inspector drawer during playback, paired with crisp Light & Dark dual-theme Launch Home, Settings, and a custom `308px` System Tray / macOS Menu Bar mini-controller.
- **Fast Seekbar Thumbnails & Complete Core Playback**: Hardware decode (`videotoolbox-copy` / `d3d11va-copy`), seekbar hover JPEG preview thumbnails, multi-track audio/subtitle switching, external `.srt`/`.ass`/`.vtt` drag-and-drop, subtitle delay & scale, chapter markers, watch-later history, playlist queue, screenshots, and bilingual (`en` / `zh-CN`) UI from day one.
- **Dual Keymap Presets**: Switch instantly between **Modern / IINA** and **PotPlayer** keyboard bindings.
- **Declarative JS/TS Plugin SDK v1**: Capability-gated plugin architecture (`mpv`, `ws`, `http-range-share`, `keychain`, `subprocess`, `storage`, `http-fetch`, `fs-read-shaders`) with 5 native UI slots (`hud-overlay`, `inspector-tab`, `empty-state-action`, `toolbar-action`, `settings-tab`) and ZIP/folder installation.
- **Built-In In-App Self-Update**: Queries GitHub Releases (with configurable proxy fallback), verifies `SHA256SUMS.txt` and Mach-O / PE binary headers, and performs atomic bundle/binary replacement with automatic rollback.

## Bundled First-Party Plugins

| Plugin | Capabilities | Highlights |
| --- | --- | --- |
| **`quality-lab`** | `mpv`, `storage`, `fs-read-shaders` | GLSL upscaling shader presets (Anime4K, ArtCNN, KrigBilateral, CAS), VapourSynth MVTools 60fps/display-rate interpolation templates, live GPU drop telemetry, and 15-second benchmark runner. |
| **`watch-together`** | `mpv`, `ws`, `http-range-share`, `storage` | Self-hostable `lunampv-relay` WebSocket rooms, zero-copy local HTTP Range media sharing across LAN or mesh overlays (Tailscale/NetBird/WireGuard), RTT drift-compensated playback sync, member list, chat, and HUD reactions. |
| **`online-danmaku`** | `mpv`, `subprocess`, `keychain`, `http-fetch`, `storage` | `yt-dlp` stream resolution (4K/1080P60 video + audio), 60fps HTML5 Canvas danmaku renderer (local & Bilibili XML with lane collision avoidance and keyword filters), and Bilibili QR login backed by OS Keychain / Credential Manager. |

## Architecture

```text
lunampv/
├── crates/
│   ├── lunampv-core/       # Settings, keymap presets, history, watch-later, playlist
│   ├── lunampv-mpv/        # Dynamic libmpv FFI, worker thread, telemetry snapshot cache
│   ├── lunampv-plugin/     # Manifest registry, capability broker, HTTP Range share, WS, Keychain
│   ├── lunampv-updater/    # GitHub Releases checker, SHA256SUMS verifier, atomic swap/rollback
│   └── lunampv-relay/      # Standalone lightweight WebSocket Watch Together room relay
├── src-tauri/              # Tauri v2 host, macOS/Windows native video overlay, custom 308px tray
├── src/                    # React 19 + TypeScript + Tailwind v4 Silver Nocturne UI & Plugin Runtime
├── plugins/                # Bundled first-party plugins (quality-lab, watch-together, online-danmaku)
├── scripts/                # Icon generator, libmpv build/fetch scripts, macOS & Windows packagers
└── docs/                   # Plugin SDK specification and Watch Together relay deployment guide
```

## Downloads & Self-Update

Download prebuilt releases from [GitHub Releases](https://github.com/Nexusyyan/lunampv/releases):

- **macOS (Apple Silicon `arm64`)**:
  - `LunaMPV-vX.Y.Z-macos-arm64.dmg` — Recommended for first install; drag `LunaMPV.app` to `/Applications`.
  - `LunaMPV-vX.Y.Z-macos-arm64.zip` — Used automatically by in-app self-update (requires running from a writable location such as `/Applications`).
- **Windows (`x64` Portable)**:
  - `LunaMPV-vX.Y.Z-windows-x64-portable.zip` — Self-contained portable folder (`lunampv.exe`, `libmpv-2.dll`, `plugins/`, `portable.json`, `install-windows-shortcut.ps1`). Extract anywhere and run `lunampv.exe`; optionally run `install-windows-shortcut.ps1` to register a Start Menu shortcut.
- **Watch Together Relay (`lunampv-relay`)**:
  - `LunaMPV-vX.Y.Z-relay-macos-arm64.tar.gz` / `LunaMPV-vX.Y.Z-relay-windows-x64.zip`.
- **Verification**: Check every archive against `SHA256SUMS.txt` published alongside each release.
- **In-App Updates**: Open **Settings -> Updates & About** inside LunaMPV to check, verify, download, and apply new releases automatically.

## Browser Bookmarklet (`lunampv://` URL Scheme)

LunaMPV registers the `lunampv://` custom URL scheme on both macOS (`CFBundleURLTypes`) and Windows (`HKCU\Software\Classes\lunampv`, with single-instance forwarding) so you can launch playback straight from any browser tab (including automatic `online-danmaku` plugin resolution for Bilibili and YouTube):

```javascript
javascript:location.href='lunampv://weblink?url='+encodeURIComponent(location.href)
```

You can copy this script with one click under **Settings -> General -> Browser bookmarklet**. Supported actions: `lunampv://weblink?url=...`, `lunampv://open?url=...`, `lunampv://play?url=...` (with optional `&start=<seconds>&title=<text>`). Only safe network protocols (`http`, `https`, `rtsp`, `rtmp`, `mms`) are accepted from browser deep links.

## Keyboard Shortcuts

| Action | Modern / IINA (Default) | PotPlayer |
| --- | --- | --- |
| Play / Pause | `Space` | `Space` |
| Seek `-5s` / `+5s` | `Left` / `Right` | `Left` / `Right` |
| Fine Seek `-1s` / `+1s` | `Shift+Left` / `Shift+Right` | `Shift+Left` / `Shift+Right` |
| Volume Up / Down | `Up` / `Down` | `Up` / `Down` |
| Mute | `M` | `M` |
| Fullscreen | `F` | `Enter` / `F` |
| Playback Speed | `[` / `]` | `X` / `C` (`Z` reset) |
| Subtitle Delay | `Z` / `X` | `<` / `>` |
| Cycle Audio / Subtitle | `A` / `L` | `Alt+A` / `Alt+H` |
| Screenshot | `S` | `Ctrl+E` |
| Inspector Drawer | `I` | `Tab` |

## AI Integration

LunaMPV ships a single-binary **AI-First** interface (`lunampv <cmd> --json` and `lunampv mcp`) backed by the same core store and plugin registry as the desktop GUI, with isolated `--profile <DIR>` / `LUNAMPV_PROFILE` support and daily rolling redacted JSONL logs (`<profile>/logs/app.jsonl.YYYY-MM-DD`, filtered via `LUNAMPV_LOG`).

### CLI (`--json`)

Every subcommand returns a single envelope on stdout (`{"ok":true,"data":...}` or `{"ok":false,"error":{"code","message","hint"}}`, exit `0` / `1` / `2`):

```bash
# Diagnostics and runtime snapshot (isolated profile recommended for automation)
lunampv --profile /tmp/lunampv-test doctor --json
lunampv --profile /tmp/lunampv-test status --json
lunampv --profile /tmp/lunampv-test logs --lines 50 --json
lunampv --profile /tmp/lunampv-test debug-bundle --out /tmp/lunampv-debug.zip --json

# Settings, history, playlist, plugins, and Quality Lab
lunampv settings get --json
lunampv settings set --theme dark --dry-run --json
lunampv history list --limit 10 --json
lunampv playlist get --json
lunampv plugins list --json
lunampv quality-lab shaders --json
```

### MCP Server (`lunampv mcp`)

LunaMPV embeds an official `rmcp` stdio MCP server (`lunampv mcp`) exposing 15 annotated tools (`doctor`, `status`, `tail_logs`, `create_debug_bundle`, `get_settings`, `update_settings`, `list_history`, `clear_history`, `get_playlist`, `add_playlist_items`, `clear_playlist`, `list_plugins`, `set_plugin_enabled`, `uninstall_plugin`, `list_quality_shaders`) with `dry_run` previews on mutations and mandatory `confirm: true` on destructive actions.

Print a ready-to-paste client snippet pointing at your installed binary:

```bash
lunampv mcp --print-config
```

**Antigravity (`~/.gemini/config/mcp_config.json`) & Claude Code (`.mcp.json`)**:

```json
{
  "mcpServers": {
    "lunampv": {
      "command": "/Applications/LunaMPV.app/Contents/MacOS/lunampv",
      "args": ["mcp"]
    }
  }
}
```

**Claude Code CLI**:

```bash
claude mcp add lunampv -- /Applications/LunaMPV.app/Contents/MacOS/lunampv mcp
```

**Codex (`~/.codex/config.toml`)**:

```toml
[mcp_servers.lunampv]
command = "/Applications/LunaMPV.app/Contents/MacOS/lunampv"
args = ["mcp"]
```

## Development & Building from Source

### Prerequisites

- **Rust** (stable, edition 2024) + **Node.js 22+** + **pnpm 10+**
- **macOS**: Homebrew `libmpv` (`node scripts/build-macos-libmpv.mjs` for custom PR #19011 `macvk --wid` build)
- **Windows**: `node scripts/fetch-win-libmpv.mjs` (fetches `libmpv-2.dll` into `src-tauri/runtime/windows/`)

### Local Commands

```bash
# Install dependencies
pnpm install

# Run full static, frontend, plugin, and Rust verification suite
node scripts/check_ascii.mjs --root "."
pnpm design:lint
pnpm typecheck && pnpm test && pnpm build
node --test plugins/**/*.test.mjs
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Start desktop dev session
pnpm tauri dev

# Build release packages into dist-release/
node scripts/package-macos.mjs
node scripts/package-windows.mjs
```

## License

LunaMPV is free software licensed under the **GNU General Public License v3.0** (`GPL-3.0-only`). See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for details.
