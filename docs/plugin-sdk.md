# LunaMPV Plugin SDK v1 Specification

LunaMPV ships a declarative, permission-enforced JavaScript/TypeScript Plugin SDK (`apiVersion: "1.0"`). Core playback stays lightweight while advanced workflows -- shader chains, VapourSynth interpolation, Watch Together rooms, and online stream/danmaku overlays -- run as isolated ES module plugins that share the `Silver Nocturne` design system.

## Architecture Overview

- **Zero runtime build step**: Plugins are loaded directly as browser-compatible ES modules (`index.js` plus optional sibling `./*.js` files). The host rewrites relative `./` imports into an isolated Blob URL module graph at load time.
- **Framework-agnostic DOM slots**: Plugins mount plain DOM/Canvas elements into declared UI slots, avoiding React version coupling while automatically inheriting LunaMPV CSS custom properties.
- **Default-deny permissions**: Every host bridge call is enforced in Rust (`lunampv-plugin`'s `PermissionBroker`). Built-in first-party plugins have their declared capabilities pre-approved on first launch; third-party plugins installed from a directory or `.zip` archive require explicit capability grants in **Settings -> Plugins**.
- **Path containment**: Plugin source reads, locale reads, and `.zip` archive extraction enforce strict canonical path containment inside the plugin root (zip-slip and `..` traversal are rejected).

## Plugin Package Layout

A plugin is either a directory or a `.zip` archive containing a root `plugin.json` manifest:

```text
my-plugin/
  plugin.json          # Required manifest (API v1.0)
  index.js             # Entry ES module exporting activate(ctx)
  helpers.js           # Optional sibling ES module imported via "./helpers.js"
  locales/
    en.json            # Optional English translation map
    zh-CN.json         # Optional Simplified Chinese translation map
```

Install a user plugin from **Settings -> Plugins -> Install Plugin** (accepts a folder or `.zip` package). Built-in plugins live in the bundled `plugins/` directory and can be disabled, but cannot be deleted.

## Manifest Specification (`plugin.json`)

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase slug matching `^[a-z0-9-]+$` (e.g. `hello-stats`) |
| `name` | `string` | Yes | Human-readable display name |
| `version` | `string` | Yes | Semantic version string (e.g. `0.1.0`) |
| `description` | `string` | Yes | Short summary shown in Plugin Manager |
| `author` | `string` | Yes | Author name or handle |
| `apiVersion` | `string` | Yes | Must be `"1.0"` (`api_version` accepted as a deserialization alias) |
| `entry` | `string` | Yes | Relative path to entry ES module (e.g. `"index.js"`, no `..` or absolute paths) |
| `slots` | `string[]` | Yes | Declared UI slots from the 5 allowed slot types |
| `capabilities` | `string[]` | Yes | Declared host capabilities from the 8 allowed capability slugs |
| `locales` | `Record<string, string>` | No | Map of locale tag (`"en"`, `"zh-CN"`) to relative JSON path |

Example `plugin.json`:

```json
{
  "id": "hello-stats",
  "name": "Hello Stats",
  "version": "0.1.0",
  "description": "Displays live frame rate and resolution telemetry.",
  "author": "Your Name",
  "apiVersion": "1.0",
  "entry": "index.js",
  "slots": ["inspector-tab", "toolbar-action", "hud-overlay"],
  "capabilities": ["mpv", "storage"],
  "locales": {
    "en": "locales/en.json",
    "zh-CN": "locales/zh-CN.json"
  }
}
```

## Plugin Lifecycle & `PluginContext`

Your entry module must export an `activate(ctx)` function (sync or async). It may optionally return a cleanup callback that LunaMPV invokes when the plugin is disabled, uninstalled, or reloaded.

```js
export function activate(ctx) {
  // Register UI slots and listeners here.
  return () => {
    // Cancel timers, RAF loops, WebSockets, or subscriptions here.
  };
}
```

### Core Context Properties & Helpers

| Member | Signature / Type | Description |
| --- | --- | --- |
| `ctx.pluginId` | `string` | Validated plugin `id` from `plugin.json` |
| `ctx.rootDir` | `string` | Canonical root directory of the plugin on disk |
| `ctx.locale` | `"en" \| "zh-CN"` (getter) | Active LunaMPV UI locale |
| `ctx.theme` | `"light" \| "dark"` (getter) | Active resolved theme for non-cinema surfaces |
| `ctx.t(key, vars?)` | `(string, Record<string, string \| number>?) => string` | Translates `key` from plugin locale JSON (interpolating `{name}` tokens), falling back to `"en"` then `key` |
| `ctx.onLocaleChange(cb)` | `((locale) => void) => () => void` | Subscribes to runtime locale switches; returns unsubscribe fn |
| `ctx.onThemeChange(cb)` | `((theme) => void) => () => void` | Subscribes to runtime theme switches; returns unsubscribe fn |

### UI & Slot Management (`ctx.ui`)

| Method | Signature | Description |
| --- | --- | --- |
| `ctx.ui.registerSlot(slotType, descriptor)` | `(SlotType, PluginSlotDescriptor) => () => void` | Registers a UI contribution in one of the plugin's declared `slots`; returns an unregister function |
| `ctx.ui.updateSlot(slotId, patch)` | `(string, Partial<Pick<PluginSlotDescriptor, "title" \| "description" \| "badge">>) => void` | Dynamically updates `title`, `description`, or `badge` |
| `ctx.ui.showToast(message, tone?)` | `(string, "info" \| "success" \| "warning" \| "danger"?) => void` | Displays a transient toast notification |
| `ctx.ui.openDrawerTab(slotId)` | `(string) => void` | Opens the right inspector drawer and activates the given tab |
| `ctx.ui.closeDrawer()` | `() => void` | Closes the right inspector drawer |
| `ctx.ui.setTrayStatus(status)` | `({ text: string, active?: boolean } \| null) => void` | Publishes a short status entry to the custom `308px` tray popover strip (pass `null` to clear) |

## Declarative UI Slots (All 5)

A plugin may only register into slot types declared in its `plugin.json` `slots` array.

### Slot Descriptor Contract

```ts
interface PluginSlotDescriptor {
  id: string;
  title: string;
  titleKey?: string;
  description?: string;
  descriptionKey?: string;
  icon?: string;
  badge?: string;
  order?: number;
  onClick?: () => void | Promise<void>;
  mount?: (container: HTMLElement, api: PluginSlotMountApi) => void | (() => void);
}

interface PluginSlotMountApi {
  getLocale: () => "en" | "zh-CN";
  getTheme: () => "light" | "dark";
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdate: (cb: (state: { locale: "en" | "zh-CN"; theme: "light" | "dark" }) => void) => () => void;
  setBadge: (badge: string | undefined) => void;
}
```

When `mount(container, api)` returns a cleanup function, LunaMPV calls it whenever the slot unmounts (for example when switching inspector tabs or closing settings).

### Slot Reference

1. **`hud-overlay`**
   - **Location**: Full-viewport (`100vw x 100vh`) layer mounted directly above live `libmpv` video and beneath the floating pill HUD.
   - **Interaction**: Strictly `pointer-events: none` so clicks, double-clicks, and file drops pass through to the playback stage.
   - **Use cases**: 60fps HTML5 `<canvas>` danmaku rendering, floating Watch Together reaction bubbles, lightweight stats HUD.
   - **Performance rule**: Pause any `requestAnimationFrame` loop when `telemetry.pause === true` or when your overlay is toggled off so idle playback consumes zero extra CPU/GPU.

2. **`inspector-tab`**
   - **Location**: Tab inside the `300px`-wide slide-over glass inspector drawer on the right edge of the Playback Stage (alongside core `Tracks` and `Playlist` tabs).
   - **Surface**: Always dark Cinema Glass (`--color-cinema-drawer-bg`).
   - **Use cases**: Quality Lab shader/VapourSynth controls, Watch Together room manager, Danmaku controls and stream resolver.

3. **`empty-state-action`**
   - **Location**: Action row inside the **Active Plugin Launchers** card on the Launch Home screen.
   - **Behavior**: Supports either a quick `onClick` handler (such as opening a dialog or drawer tab) or a compact `mount(container, api)` widget.
   - **Surface**: Adapts to Light and Dark themes (`--color-light-*` / `--color-dark-*`).

4. **`toolbar-action`**
   - **Location**: Compact icon action inside the bottom floating Cinema Pill HUD secondary control group.
   - **Behavior**: Uses `icon`, `title`/`titleKey`, optional `badge`, and `onClick`. Ideal for one-click toggles (e.g., toggling danmaku visibility or opening a specific `inspector-tab`).

5. **`settings-tab`**
   - **Location**: Dedicated configuration pane inside **Settings -> Plugins**.
   - **Surface**: Adapts to Light and Dark themes.
   - **Use cases**: Persistent relay defaults, Bilibili QR account status, shader search directories, and keyword blocklists.

## Permission-Gated Host Capabilities (All 8)

Each capability must be declared in `plugin.json` (`capabilities`) and granted to the plugin. Calling a capability without permission rejects with a typed `PermissionDenied` error.

| Capability Slug | Context Namespace | Summary |
| --- | --- | --- |
| `mpv` | `ctx.mpv` | Control `libmpv` playback, properties, streams, and telemetry |
| `storage` | `ctx.storage` | Scoped atomic JSON key-value persistence |
| `keychain` | `ctx.keychain` | OS Keychain / Windows Credential Manager secret storage |
| `ws` | `ctx.ws` | Host-managed WebSocket client connections |
| `http-range-share` | `ctx.httpShare` | Zero-copy local read-only HTTP Range (`206`) media server |
| `subprocess` | `ctx.subprocess` | Strictly allowlisted media CLI runner |
| `http-fetch` | `ctx.httpFetch` | CORS-free HTTP(S) client with raw `Set-Cookie` support |
| `fs-read-shaders` | `ctx.fs` | Read-only local shader/script/subtitle file listing |

### 1. `mpv` (`ctx.mpv`)

All `libmpv` calls are executed asynchronously off the UI/main thread so macOS `macvk` and Windows Single-HWND rendering never stall.

- `ctx.mpv.getTelemetry() -> Promise<MpvTelemetry>`
- `ctx.mpv.getCachedTelemetry() -> MpvTelemetry`
- `ctx.mpv.subscribeTelemetry(cb: (t: MpvTelemetry) => void) -> () => void`
- `ctx.mpv.command(args: string[]) -> Promise<void>`
- `ctx.mpv.setProperty(name: string, value: unknown) -> Promise<void>`
- `ctx.mpv.getProperty(name: string) -> Promise<unknown>`
- `ctx.mpv.openFile(path: string, startTime?: number) -> Promise<void>`
- `ctx.mpv.openUrl(url: string, headers?: Record<string, string>, audioUrl?: string, title?: string) -> Promise<void>`
- `ctx.mpv.runBenchmark(durationSecs?: number) -> Promise<BenchmarkReport>`

`MpvTelemetry` uses `snake_case` fields matching `crates/lunampv-mpv`:

`current_vo`, `gpu_context`, `hwdec_current`, `video_width`, `video_height`, `osd_width`, `osd_height`, `display_fps`, `estimated_vf_fps`, `vo_drop`, `dec_drop`, `vo_delayed`, `time_pos`, `duration`, `pause`, `volume`, `mute`, `speed`, `filename`, `media_title`, `glsl_shaders`, `vf`, `sub_delay`, `sub_scale`, `eof_reached`, `idle_active`, `path`.

### 2. `storage` (`ctx.storage`)

Backed by an atomic per-plugin JSON file at `<app_data_dir>/plugin-storage/<plugin_id>.json`.

- `ctx.storage.get(key: string) -> Promise<unknown | null>`
- `ctx.storage.set(key: string, value: unknown) -> Promise<void>`

Never store cookies, access tokens, or passwords in `ctx.storage`; use `ctx.keychain` instead.

### 3. `keychain` (`ctx.keychain`)

Stores credentials in the native macOS Keychain or Windows Credential Manager scoped to service `io.nexusyyan.lunampv.plugin.<plugin_id>`.

- `ctx.keychain.get(account: string) -> Promise<string | null>`
- `ctx.keychain.set(account: string, secret: string) -> Promise<void>`
- `ctx.keychain.delete(account: string) -> Promise<void>`

### 4. `ws` (`ctx.ws`)

Managed in Rust via `tokio-tungstenite`. Connections close automatically when the plugin is disabled or unloaded.

- `ctx.ws.connect(url: string) -> Promise<string>` (auto-generates and returns `connId`; also accepts `connect(connId, url)`)
- `ctx.ws.send(connId: string, payload: string) -> Promise<void>`
- `ctx.ws.close(connId: string) -> Promise<void>`
- `ctx.ws.onMessage(connId: string, cb: (payload: string) => void) -> () => void`
- `ctx.ws.onClose(connId: string, cb: (reason: string) => void) -> () => void`

### 5. `http-range-share` (`ctx.httpShare`)

Starts a zero-copy, read-only local HTTP Range (`206 Partial Content`) server pinned to a single file and protected by a cryptographically random 32-character hex token.

- `ctx.httpShare.start(filePath: string, bindAddr?: string) -> Promise<HttpShareInfo>`
- `ctx.httpShare.stop(shareId: string) -> Promise<void>`

`HttpShareInfo`:

```json
{
  "share_id": "s_8f1c...",
  "port": 54321,
  "token": "0123456789abcdef0123456789abcdef",
  "filename": "Sample.mkv",
  "file_size": 1073741824,
  "mime_type": "video/x-matroska",
  "urls": ["http://192.0.2.10:54321/stream/s_8f1c...?token=0123456789abcdef0123456789abcdef"],
  "local_url": "http://127.0.0.1:54321/stream/s_8f1c...?token=0123456789abcdef0123456789abcdef"
}
```

### 6. `subprocess` (`ctx.subprocess`)

Executes allowlisted binaries directly (never through `sh`, `cmd`, or `powershell`).

- **Allowlisted executables**: `yt-dlp`, `ffmpeg`, `ffprobe`, `vspipe` (path separators and shell metacharacters are rejected).
- **Limits**: Default timeout `30_000 ms`, maximum `120_000 ms`, `4 MiB` output cap per stream. Timed-out processes are terminated cleanly.
- `ctx.subprocess.run(program: string, args: string[], timeoutMs?: number) -> Promise<SubprocessOutput>`

`SubprocessOutput`: `{ exit_code: number, stdout: string, stderr: string, truncated: boolean }`.

### 7. `http-fetch` (`ctx.httpFetch`)

Performs HTTP/HTTPS requests from Rust (bypassing WebView CORS restrictions). Rejects `file://` and non-HTTP(S) schemes, enforces a `15s` default timeout and `8 MiB` body cap, and preserves multiple `Set-Cookie` headers.

- `ctx.httpFetch.request(req: { url: string, method?: string, headers?: Record<string, string>, body?: string | null, timeout_ms?: number }) -> Promise<HttpFetchResponse>`

`HttpFetchResponse`: `{ status: number, headers: Record<string, string>, set_cookies: string[], body_text: string, body_base64: string }`.

### 8. `fs-read-shaders` (`ctx.fs`)

Read-only file discovery for shaders, VapourSynth scripts, and subtitle/danmaku files (`~` is expanded safely; write operations are never exposed).

- **Allowed extensions**: `.glsl`, `.hook`, `.vpy`, `.xml`, `.ass`.
- `ctx.fs.listLocalFiles(dir: string, extensions?: string[]) -> Promise<LocalFileEntry[]>`

`LocalFileEntry`: `{ name: string, path: string, extension: string, size_bytes: number }`.

## Styling with Silver Nocturne Tokens

Plugins automatically inherit LunaMPV's `DESIGN.md` CSS custom properties. Prefer tokens over hardcoded colors so your UI matches Light, Dark, and Cinema Glass surfaces automatically:

- **Cinema surfaces (`inspector-tab`, `hud-overlay`)**: `--color-cinema-drawer-bg`, `--color-cinema-hairline`, `--color-cinema-text-primary`, `--color-cinema-text-secondary`, `--color-dark-accent`, `--color-dark-success`, `--color-dark-warning`, `--color-dark-danger`.
- **Dual-theme surfaces (`empty-state-action`, `settings-tab`)**: Use `api.getTheme()` (or `ctx.theme`) with `--color-light-surface` / `--color-dark-surface`, `--color-light-border` / `--color-dark-border`, `--color-light-text-primary` / `--color-dark-text-primary`, and `--color-light-accent` / `--color-dark-accent`.
- **Telemetry readouts**: Use `font-family: var(--font-telemetry)` and `font-variant-numeric: tabular-nums` so numbers never jitter horizontally.
- **Motion hygiene**: Animate only `opacity` and `transform` (never `transition: all`), and honor `@media (prefers-reduced-motion: reduce)`.

## End-to-End Minimal Example Plugin

Below is a complete, ready-to-install `hello-stats` plugin demonstrating `plugin.json`, bilingual locales, `inspector-tab`, `toolbar-action`, `hud-overlay`, `mpv` telemetry, and `storage`.

### `hello-stats/plugin.json`

```json
{
  "id": "hello-stats",
  "name": "Hello Stats",
  "version": "0.1.0",
  "description": "Minimal telemetry badge and overlay example.",
  "author": "LunaMPV Community",
  "apiVersion": "1.0",
  "entry": "index.js",
  "slots": ["inspector-tab", "toolbar-action", "hud-overlay"],
  "capabilities": ["mpv", "storage"],
  "locales": {
    "en": "locales/en.json",
    "zh-CN": "locales/zh-CN.json"
  }
}
```

### `hello-stats/locales/en.json`

```json
{
  "tab.title": "Stats",
  "toolbar.toggle": "Toggle FPS Badge",
  "label.fps": "Video FPS",
  "label.drops": "Dropped Frames",
  "label.overlay": "Show Corner Overlay",
  "status.enabled": "Overlay enabled",
  "status.disabled": "Overlay disabled"
}
```

### `hello-stats/locales/zh-CN.json`

```json
{
  "tab.title": "Stats",
  "toolbar.toggle": "Toggle FPS Badge",
  "label.fps": "Video FPS",
  "label.drops": "Dropped Frames",
  "label.overlay": "Show Corner Overlay",
  "status.enabled": "Overlay enabled",
  "status.disabled": "Overlay disabled"
}
```

_(Replace the values in `locales/zh-CN.json` with your Localized Simplified Chinese strings in UTF-8.)_

### `hello-stats/index.js`

```js
export function activate(ctx) {
  let showOverlay = false;
  let latest = ctx.mpv.getCachedTelemetry();
  const listeners = new Set();

  function notify() {
    for (const fn of listeners) {
      fn();
    }
  }

  async function setOverlayVisible(next) {
    showOverlay = Boolean(next);
    await ctx.storage.set("showOverlay", showOverlay);
    ctx.ui.updateSlot("hello-stats-toggle", {
      badge: showOverlay ? "ON" : undefined,
    });
    notify();
  }

  ctx.storage.get("showOverlay").then((saved) => {
    if (typeof saved === "boolean") {
      showOverlay = saved;
      ctx.ui.updateSlot("hello-stats-toggle", {
        badge: showOverlay ? "ON" : undefined,
      });
      notify();
    }
  });

  const unsubTelemetry = ctx.mpv.subscribeTelemetry((telemetry) => {
    latest = telemetry;
    notify();
  });

  const unregToolbar = ctx.ui.registerSlot("toolbar-action", {
    id: "hello-stats-toggle",
    title: "Toggle FPS Badge",
    titleKey: "toolbar.toggle",
    icon: "activity",
    badge: undefined,
    onClick: () => {
      void setOverlayVisible(!showOverlay);
      ctx.ui.showToast(
        ctx.t(showOverlay ? "status.disabled" : "status.enabled"),
        "info",
      );
    },
  });

  const unregOverlay = ctx.ui.registerSlot("hud-overlay", {
    id: "hello-stats-overlay",
    title: "Stats Overlay",
    mount(container) {
      const pill = document.createElement("div");
      pill.style.position = "absolute";
      pill.style.top = "56px";
      pill.style.left = "16px";
      pill.style.padding = "6px 10px";
      pill.style.borderRadius = "var(--radius-sm, 8px)";
      pill.style.background = "var(--color-cinema-drawer-bg, rgba(13, 17, 27, 0.68))";
      pill.style.border = "1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18))";
      pill.style.color = "var(--color-cinema-text-primary, #f8fafc)";
      pill.style.fontFamily = "var(--font-telemetry, monospace)";
      pill.style.fontSize = "12px";
      pill.style.fontVariantNumeric = "tabular-nums";
      container.appendChild(pill);

      const render = () => {
        if (!showOverlay || !latest) {
          pill.style.display = "none";
          return;
        }
        pill.style.display = "block";
        const fps = Number(latest.estimated_vf_fps || 0).toFixed(2);
        const drops = Number(latest.vo_drop || 0);
        pill.textContent = `${latest.video_width}x${latest.video_height}  ${fps} fps  drop:${drops}`;
      };

      listeners.add(render);
      render();
      return () => {
        listeners.delete(render);
        pill.remove();
      };
    },
  });

  const unregInspector = ctx.ui.registerSlot("inspector-tab", {
    id: "hello-stats-tab",
    title: "Stats",
    titleKey: "tab.title",
    icon: "activity",
    mount(container, api) {
      const root = document.createElement("div");
      root.style.display = "flex";
      root.style.flexDirection = "column";
      root.style.gap = "10px";

      const readout = document.createElement("div");
      readout.style.fontFamily = "var(--font-telemetry, monospace)";
      readout.style.fontVariantNumeric = "tabular-nums";
      readout.style.fontSize = "12px";

      const button = document.createElement("button");
      button.type = "button";
      button.style.padding = "8px 12px";
      button.style.borderRadius = "var(--radius-sm, 8px)";
      button.style.cursor = "pointer";
      button.addEventListener("click", () => {
        void setOverlayVisible(!showOverlay);
      });

      root.append(readout, button);
      container.appendChild(root);

      const render = () => {
        const fps = latest ? Number(latest.estimated_vf_fps || 0).toFixed(2) : "--";
        const drops = latest ? Number(latest.vo_drop || 0) : 0;
        readout.textContent = `${api.t("label.fps")}: ${fps} | ${api.t("label.drops")}: ${drops}`;
        button.textContent = `${api.t("label.overlay")}: ${showOverlay ? "ON" : "OFF"}`;
      };

      const unsubUpdate = api.onUpdate(render);
      listeners.add(render);
      render();
      return () => {
        unsubUpdate();
        listeners.delete(render);
        root.remove();
      };
    },
  });

  return () => {
    unsubTelemetry();
    unregToolbar();
    unregOverlay();
    unregInspector();
    listeners.clear();
  };
}
```

## Security & Quality Checklist

- Keep all `.js` / `.mjs` source files pure 7-bit ASCII English; place non-ASCII translations strictly inside `locales/<lang>.json`.
- Store secrets exclusively via `ctx.keychain`, never in `ctx.storage` or logs.
- Clean up every timer, `requestAnimationFrame`, WebSocket connection, and event subscription inside the function returned by `activate(ctx)`.
- Never hardcode personal IP addresses, domains, or home directory paths; expose them as user-configurable settings with generic placeholders (`ws://127.0.0.1:8787/ws`).
- Unit-test pure plugin logic with Node's built-in test runner (`node --test plugins/<id>/*.test.mjs`).
