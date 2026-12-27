import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { basenameFromPath, formatTimecode } from "./format";
import type {
  AppSettings,
  BenchmarkReport,
  CaptureSource,
  ChapterInfo,
  HistoryEntry,
  HttpFetchRequest,
  HttpFetchResponse,
  HttpShareInfo,
  LiveShareConfig,
  LiveShareStatus,
  LocalFileEntry,
  MpvInitInfo,
  MpvMediaStats,
  MpvTelemetry,
  NativeGlassRect,
  OpenMediaEvent,
  PlatformInfo,
  PlaylistState,
  PluginCapability,
  PluginRecord,
  PluginWsClosedEvent,
  PluginWsMessageEvent,
  RawPluginInfo,
  SettingsPatch,
  SubprocessOutput,
  TrackInfo,
  TrayActionEvent,
  TraySyncState,
  UpdateApplyResult,
  UpdateCheckResult,
  UpdaterProgressEvent,
} from "../types/ipc";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const DEFAULT_SETTINGS: AppSettings = {
  locale: "auto",
  theme: "system",
  keymap_preset: "iina",
  overlay_mode: "single",
  glass_mode: "css",
  auto_hide_ms: 2400,
  watch_later_enabled: true,
  auto_play_next: true,
  auto_scan_folder: true,
  keyframe_seek: true,
  hwdec: "auto-copy",
  gpu_api: "auto",
  screenshot_dir: null,
  tray_click_action: "popover",
  volume: 100,
  speed: 1.0,
  muted: false,
  custom_mpv_options: [],
  custom_keymaps: {},
};

export function createEmptyTrayState(): TraySyncState {
  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isZh =
    typeof navigator !== "undefined" &&
    typeof navigator.language === "string" &&
    navigator.language.toLowerCase().startsWith("zh");
  return {
    playing: false,
    has_media: false,
    title: "",
    time_pos: 0,
    duration: 0,
    plugin_status: null,
    plugin_icon: null,
    theme: prefersDark ? "dark" : "light",
    locale: isZh ? "zh-CN" : "en",
    warning: false,
  };
}

export const EMPTY_TELEMETRY: MpvTelemetry = {
  initialized: false,
  libmpv_path: "",
  wid: 0,
  current_vo: "gpu-next",
  gpu_context: "macvk",
  gpu_api: "vulkan",
  hwdec_current: "videotoolbox-copy",
  video_width: 0,
  video_height: 0,
  osd_width: 0,
  osd_height: 0,
  display_fps: 60,
  estimated_vf_fps: 0,
  vo_drop: 0,
  dec_drop: 0,
  vo_delayed: 0,
  time_pos: 0,
  duration: 0,
  pause: true,
  volume: 100,
  mute: false,
  speed: 1.0,
  filename: "",
  media_title: "",
  glsl_shaders: "",
  vf: "",
  sub_delay: 0,
  sub_scale: 1.0,
  eof_reached: false,
  idle_active: true,
  path: "",
  last_error: null,
};

export function normalizePluginRecord(raw: RawPluginInfo): PluginRecord {
  const manifest = raw.manifest;
  const id = manifest?.id ?? raw.id ?? "unknown-plugin";
  const capabilities = manifest?.capabilities ?? raw.capabilities ?? [];
  return {
    id,
    name: manifest?.name ?? raw.name ?? id,
    version: manifest?.version ?? raw.version ?? "0.1.0",
    description: manifest?.description ?? raw.description ?? "",
    author: manifest?.author ?? raw.author ?? "LunaMPV",
    api_version: manifest?.apiVersion ?? manifest?.api_version ?? raw.apiVersion ?? raw.api_version ?? "1.0",
    entry: manifest?.entry ?? raw.entry ?? "index.js",
    slots: manifest?.slots ?? raw.slots ?? [],
    capabilities,
    granted_capabilities: raw.granted_capabilities ?? capabilities,
    enabled: Boolean(raw.enabled),
    builtin: raw.origin ? raw.origin === "builtin" : Boolean(raw.builtin),
    root_dir: raw.root_dir ?? "",
    bundled_files: raw.bundled_files ?? [],
    declared_locales: manifest?.locales ?? {},
    module_sources: raw.module_sources ?? (raw.entry_source ? { [manifest?.entry ?? raw.entry ?? "index.js"]: raw.entry_source } : undefined),
    locales: raw.locales,
  };
}

// --- Browser Preview Shim State ---
interface PreviewStore {
  settings: AppSettings;
  telemetry: MpvTelemetry;
  tracks: TrackInfo[];
  chapters: ChapterInfo[];
  history: HistoryEntry[];
  playlist: PlaylistState;
  plugins: PluginRecord[] | null;
  storage: Map<string, Record<string, unknown>>;
  keychain: Map<string, string>;
  fullscreen: boolean;
  trayState: TraySyncState;
  liveCapture: LiveShareStatus | null;
  lastTickMs: number;
  listeners: Map<string, Set<(payload: unknown) => void>>;
}

function createInitialPreviewStore(): PreviewStore {
  const params =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const demoCinema = params.get("demo") === "cinema";
  const isTray = params.get("view") === "tray";
  const isWindowsPreview = params.get("os") === "windows";
  const paramTheme = params.get("theme");
  const paramLang = params.get("lang") ?? params.get("locale");

  const settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    theme: paramTheme === "light" || paramTheme === "dark" ? paramTheme : "system",
    locale: paramLang === "zh-CN" || paramLang === "en" ? paramLang : "auto",
  };

  const activeDemo = demoCinema || isTray;
  const telemetry: MpvTelemetry = activeDemo
    ? {
        initialized: true,
        libmpv_path: "preview-mock",
        wid: 1,
        current_vo: "gpu-next",
        gpu_context: isWindowsPreview ? "vulkan" : "macvk",
        gpu_api: "vulkan",
        hwdec_current: isWindowsPreview ? "d3d11va-copy" : "videotoolbox-copy",
        video_width: 1920,
        video_height: 1080,
        osd_width: 1440,
        osd_height: 900,
        display_fps: 60,
        estimated_vf_fps: 59.94,
        vo_drop: 0,
        dec_drop: 0,
        vo_delayed: 0,
        time_pos: 142.5,
        duration: 765.0,
        pause: false,
        volume: 85,
        mute: false,
        speed: 1.0,
        filename: "Nocturne_Orbital_4K_HDR10.mkv",
        media_title: "Nocturne Orbital - 4K HDR10 Master",
        glsl_shaders: "ArtCNN_C4F16.glsl",
        vf: "",
        sub_delay: 0,
        sub_scale: 1.0,
        eof_reached: false,
        idle_active: false,
        path: "/demo/Nocturne_Orbital_4K_HDR10.mkv",
        last_error: null,
      }
    : { ...EMPTY_TELEMETRY };

  const tracks: TrackInfo[] = [
    {
      id: 1,
      type: "video",
      title: "HEVC Main10 HDR10 (1920x1080)",
      lang: "und",
      codec: "hevc",
      selected: true,
      external: false,
      default: true,
    },
    {
      id: 1,
      type: "audio",
      title: "Japanese 5.1 FLAC",
      lang: "jpn",
      codec: "flac",
      selected: true,
      external: false,
      default: true,
    },
    {
      id: 2,
      type: "audio",
      title: "English Stereo AAC",
      lang: "eng",
      codec: "aac",
      selected: false,
      external: false,
      default: false,
    },
    {
      id: 1,
      type: "sub",
      title: "Simplified Chinese (ASS)",
      lang: "zh-CN",
      codec: "ass",
      selected: true,
      external: false,
      default: true,
    },
    {
      id: 2,
      type: "sub",
      title: "English Dialogue (SRT)",
      lang: "eng",
      codec: "subrip",
      selected: false,
      external: true,
      default: false,
    },
  ];

  const chapters: ChapterInfo[] = [
    { index: 0, title: "Opening Horizon", time: 0 },
    { index: 1, title: "Lunar Transit", time: 118 },
    { index: 2, title: "Quiet Telemetry", time: 390 },
    { index: 3, title: "Final Descent", time: 615 },
  ];

  const history: HistoryEntry[] = [
    {
      path: "/demo/Nocturne_Orbital_4K_HDR10.mkv",
      title: "Nocturne Orbital - 4K HDR10 Master",
      last_position: 142.5,
      duration: 765,
      updated_at: "2026-12-22T14:20:00Z",
    },
    {
      path: "/demo/Kyoto_Rain_60fps_HEVC.mp4",
      title: "Kyoto Rain 60fps HEVC",
      last_position: 412,
      duration: 940,
      updated_at: "2026-12-21T20:10:00Z",
    },
    {
      path: "/demo/Glass_Soundstage_Demo.webm",
      title: "Glass Soundstage Reference Clip",
      last_position: 0,
      duration: 184,
      updated_at: "2026-12-20T09:45:00Z",
    },
  ];

  const playlist: PlaylistState = {
    items: history.map((h) => ({ path: h.path, title: h.title, duration: h.duration })),
    current_index: activeDemo ? 0 : null,
  };

  return {
    settings,
    telemetry,
    tracks,
    chapters,
    history,
    playlist,
    plugins: null,
    storage: new Map(),
    keychain: new Map(),
    fullscreen: false,
    trayState: {
      playing: activeDemo,
      has_media: activeDemo,
      title: activeDemo ? telemetry.media_title : "",
      time_pos: telemetry.time_pos,
      duration: telemetry.duration,
      plugin_status: activeDemo
        ? paramLang === "zh-CN"
          ? "\u753b\u8d28\u5b9e\u9a8c\u5ba4: ArtCNN C4F16"
          : "Quality Lab: ArtCNN C4F16"
        : null,
      plugin_icon: activeDemo ? "sparkles" : null,
      theme: paramTheme === "light" ? "light" : "dark",
      locale: paramLang === "zh-CN" ? "zh-CN" : "en",
      warning: false,
    },
    liveCapture: null,
    lastTickMs: Date.now(),
    listeners: new Map(),
  };
}

let previewStore: PreviewStore = createInitialPreviewStore();
let inFlightMpvInit: Promise<MpvInitInfo> | null = null;

export function resetPreviewStoreForTest(): void {
  previewStore = createInitialPreviewStore();
  inFlightMpvInit = null;
}

function emitPreviewEvent(eventName: string, payload: unknown): void {
  const set = previewStore.listeners.get(eventName);
  if (!set) return;
  for (const cb of set) {
    cb(payload);
  }
}

function advancePreviewClock(): void {
  const now = Date.now();
  const deltaSec = Math.max(0, (now - previewStore.lastTickMs) / 1000);
  previewStore.lastTickMs = now;
  const t = previewStore.telemetry;
  if (!t.idle_active && !t.pause && t.duration > 0) {
    const nextPos = t.time_pos + deltaSec * t.speed;
    if (nextPos >= t.duration) {
      t.time_pos = t.duration;
      t.pause = true;
      t.eof_reached = true;
    } else {
      t.time_pos = nextPos;
    }
  }
}

function generatePreviewThumbnail(timeSecs: number): string {
  const hue = Math.round((timeSecs * 7) % 360);
  const label = formatTimecode(timeSecs);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90" viewBox="0 0 160 90">`,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="hsl(${hue}, 38%, 16%)"/>`,
    `<stop offset="100%" stop-color="hsl(${(hue + 52) % 360}, 44%, 28%)"/>`,
    `</linearGradient></defs>`,
    `<rect width="160" height="90" fill="url(#g)"/>`,
    `<circle cx="118" cy="28" r="16" fill="rgba(138, 180, 248, 0.28)"/>`,
    `<path d="M0 72 Q 48 44 96 66 T 160 56 L 160 90 L 0 90 Z" fill="rgba(12, 16, 24, 0.56)"/>`,
    `<text x="10" y="80" fill="#f8fafc" font-family="monospace" font-size="11">${label}</text>`,
    `</svg>`,
  ].join("");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const FALLBACK_PREVIEW_PLUGINS: PluginRecord[] = [
  {
    id: "quality-lab",
    name: "Quality Lab",
    version: "0.1.0",
    description: "Shader presets, interpolation, GPU stats",
    author: "LunaMPV",
    api_version: "1.0",
    entry: "index.js",
    slots: ["inspector-tab", "toolbar-action", "settings-tab"],
    capabilities: ["mpv", "storage", "fs-read-shaders"],
    granted_capabilities: ["mpv", "storage", "fs-read-shaders"],
    enabled: true,
    builtin: true,
    root_dir: "plugins/quality-lab",
    bundled_files: ["index.js"],
    declared_locales: {},
    module_sources: {
      "index.js": `
export function activate(ctx) {
  const presets = [
    { id: "baseline", label: "Baseline (Spline36)", shaders: [] },
    { id: "artcnn", label: "ArtCNN C4F16", shaders: ["ArtCNN_C4F16.glsl"] },
    { id: "anime4k", label: "Anime4K Balanced", shaders: ["Anime4K_Restore.glsl", "Anime4K_Upscale.glsl"] }
  ];
  let activePreset = "artcnn";
  const disposers = [];
  disposers.push(ctx.ui.registerSlot("inspector-tab", {
    id: "quality-lab",
    title: "Quality Lab",
    icon: "sparkles",
    order: 10,
    mount(container) {
      let unsub = null;
      const render = (tel) => {
        container.innerHTML = "";
        const wrap = document.createElement("div");
        wrap.style.cssText = "display:flex;flex-direction:column;gap:12px;";
        const grid = document.createElement("div");
        grid.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:8px;font-family:var(--font-telemetry);font-size:12px;";
        const items = [
          ["VO / API", tel.current_vo + " / " + tel.gpu_context],
          ["HWDec", tel.hwdec_current || "none"],
          ["FPS", (tel.estimated_vf_fps || 0).toFixed(2) + " / " + (tel.display_fps || 60).toFixed(0)],
          ["Drops", "VO " + tel.vo_drop + " / Dec " + tel.dec_drop]
        ];
        for (const [k, v] of items) {
          const cell = document.createElement("div");
          cell.style.cssText = "padding:8px;border-radius:8px;background:rgba(255,255,255,0.05);";
          const lbl = document.createElement("div");
          lbl.textContent = k;
          lbl.style.cssText = "font-size:11px;color:#94a3b8;margin-bottom:2px;";
          const val = document.createElement("div");
          val.textContent = v;
          val.style.cssText = "font-variant-numeric:tabular-nums;color:#f8fafc;";
          cell.append(lbl, val);
          grid.appendChild(cell);
        }
        wrap.appendChild(grid);
        const list = document.createElement("div");
        list.style.cssText = "display:flex;flex-direction:column;gap:6px;";
        for (const preset of presets) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = preset.label;
          btn.style.cssText = "text-align:left;padding:8px 10px;border-radius:8px;border:1px solid " +
            (activePreset === preset.id ? "rgba(138,180,248,0.55)" : "rgba(226,238,255,0.12)") +
            ";background:" + (activePreset === preset.id ? "rgba(138,180,248,0.16)" : "rgba(255,255,255,0.03)") +
            ";color:#f8fafc;cursor:pointer;font-size:12.5px;";
          btn.onclick = () => {
            activePreset = preset.id;
            ctx.mpv.setProperty("glsl-shaders", preset.shaders);
            ctx.ui.showToast("Applied " + preset.label, "success");
            render(ctx.mpv.getCachedTelemetry());
          };
          list.appendChild(btn);
        }
        wrap.appendChild(list);
        container.appendChild(wrap);
      };
      render(ctx.mpv.getCachedTelemetry());
      unsub = ctx.mpv.subscribeTelemetry(render);
      return () => { if (unsub) unsub(); };
    }
  }));
  disposers.push(ctx.ui.registerSlot("toolbar-action", {
    id: "quality-lab-toggle",
    title: "Quality Lab",
    icon: "sparkles",
    order: 10,
    onClick() {
      ctx.ui.openDrawerTab("quality-lab");
    }
  }));
  return () => { disposers.forEach((d) => d()); };
}
`,
    },
  },
  {
    id: "watch-together",
    name: "Watch Together",
    version: "0.1.0",
    description: "Synced watch rooms with chat",
    author: "LunaMPV",
    api_version: "1.0",
    entry: "index.js",
    slots: ["inspector-tab", "empty-state-action", "hud-overlay", "settings-tab"],
    capabilities: ["mpv", "ws", "http-range-share", "screen-capture", "storage"],
    granted_capabilities: ["mpv", "ws", "http-range-share", "screen-capture", "storage"],
    enabled: true,
    builtin: true,
    root_dir: "plugins/watch-together",
    bundled_files: ["index.js"],
    declared_locales: {},
    module_sources: {
      "index.js": `
export function activate(ctx) {
  const disposers = [];
  disposers.push(ctx.ui.registerSlot("empty-state-action", {
    id: "watch-together-launch",
    title: "Watch Together",
    description: "Join or host a synchronized playback room over WebSocket relay.",
    icon: "users",
    order: 10,
    onClick() {
      ctx.ui.openDrawerTab("watch-together");
    }
  }));
  disposers.push(ctx.ui.registerSlot("inspector-tab", {
    id: "watch-together",
    title: "Watch Together",
    icon: "users",
    order: 20,
    mount(container) {
      container.innerHTML = "";
      const box = document.createElement("div");
      box.style.cssText = "display:flex;flex-direction:column;gap:10px;font-size:12.5px;color:#cbd5e1;";
      const p = document.createElement("p");
      p.textContent = "Connect to a LunaMPV relay server (e.g. ws://127.0.0.1:8787/ws) to sync playback and share local media.";
      p.style.margin = "0";
      box.appendChild(p);
      container.appendChild(box);
    }
  }));
  return () => { disposers.forEach((d) => d()); };
}
`,
    },
  },
  {
    id: "online-danmaku",
    name: "Online & Danmaku",
    version: "0.1.0",
    description: "Online streams with live danmaku",
    author: "LunaMPV",
    api_version: "1.0",
    entry: "index.js",
    slots: ["hud-overlay", "inspector-tab", "empty-state-action", "toolbar-action", "settings-tab"],
    capabilities: ["mpv", "subprocess", "keychain", "http-fetch", "storage"],
    granted_capabilities: ["mpv", "subprocess", "keychain", "http-fetch", "storage"],
    enabled: true,
    builtin: true,
    root_dir: "plugins/online-danmaku",
    bundled_files: ["index.js"],
    declared_locales: {},
    module_sources: {
      "index.js": `
export function activate(ctx) {
  const disposers = [];
  disposers.push(ctx.ui.registerSlot("empty-state-action", {
    id: "online-danmaku-launch",
    title: "Online Stream & Danmaku",
    description: "Play online streams and Bilibili XML danmaku at 60fps.",
    icon: "tv",
    order: 20,
    onClick() {
      ctx.ui.openDrawerTab("online-danmaku");
    }
  }));
  disposers.push(ctx.ui.registerSlot("inspector-tab", {
    id: "online-danmaku",
    title: "Danmaku",
    icon: "message-square",
    order: 30,
    mount(container) {
      container.innerHTML = "";
      const p = document.createElement("p");
      p.style.cssText = "margin:0;font-size:12.5px;color:#cbd5e1;";
      p.textContent = "Load Bilibili XML danmaku or resolve a supported stream URL.";
      container.appendChild(p);
    }
  }));
  disposers.push(ctx.ui.registerSlot("toolbar-action", {
    id: "danmaku-quick-toggle",
    title: "Danmaku",
    icon: "message-square",
    order: 20,
    onClick() {
      ctx.ui.openDrawerTab("online-danmaku");
    }
  }));
  return () => { disposers.forEach((d) => d()); };
}
`,
    },
  },
];

async function loadPreviewPlugins(): Promise<PluginRecord[]> {
  if (previewStore.plugins) {
    return previewStore.plugins.map((p) => ({ ...p }));
  }
  if (
    typeof fetch === "function" &&
    typeof window !== "undefined" &&
    window.location.protocol.startsWith("http") &&
    (import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE !== "test"
  ) {
    try {
      const resp = await fetch("/preview-plugins.json");
      if (resp.ok) {
        const data = (await resp.json()) as RawPluginInfo[];
        if (Array.isArray(data) && data.length > 0) {
          previewStore.plugins = data.map(normalizePluginRecord);
          return previewStore.plugins.map((p) => ({ ...p }));
        }
      }
    } catch {
      // Fallback to built-in demo plugins
    }
  }
  previewStore.plugins = FALLBACK_PREVIEW_PLUGINS.map((p) => ({ ...p }));
  return previewStore.plugins.map((p) => ({ ...p }));
}

async function hydratePluginSources(record: PluginRecord): Promise<PluginRecord> {
  if (!isTauriRuntime()) return record;
  if (record.module_sources && Object.keys(record.module_sources).length > 0) {
    return record;
  }
  const filesToLoad = new Set<string>();
  if (record.entry) filesToLoad.add(record.entry);
  for (const rel of record.bundled_files) {
    if (
      (rel.endsWith(".js") || rel.endsWith(".mjs")) &&
      !rel.endsWith(".test.mjs") &&
      !rel.endsWith(".test.js")
    ) {
      filesToLoad.add(rel);
    }
  }
  const moduleSources: Record<string, string> = {};
  for (const relPath of filesToLoad) {
    try {
      const text = await invoke<string>("plugin_load_file", {
        pluginId: record.id,
        relPath,
      });
      moduleSources[relPath] = text;
    } catch {
      // Fallback to plugin_load_entry for entry file if plugin_load_file is absent
      if (relPath === record.entry) {
        try {
          moduleSources[relPath] = await invoke<string>("plugin_load_entry", {
            pluginId: record.id,
          });
        } catch {
          // Leave missing; runtime will log cleanly
        }
      }
    }
  }

  const locales: Record<string, Record<string, string>> = record.locales ? { ...record.locales } : {};
  for (const lang of Object.keys(record.declared_locales)) {
    if (locales[lang]) continue;
    try {
      const loaded = await invoke<Record<string, string>>("plugin_load_locale", {
        pluginId: record.id,
        lang,
      });
      if (loaded && typeof loaded === "object") {
        locales[lang] = loaded;
      }
    } catch {
      // Ignore missing locale bundle
    }
  }

  return {
    ...record,
    module_sources: moduleSources,
    locales,
  };
}

// --- Typed IPC Wrapper ---
export const ipc = {
  // mpv commands
  async mpvAttachAndInit(): Promise<MpvInitInfo> {
    if (inFlightMpvInit) {
      return inFlightMpvInit;
    }
    const task = (async (): Promise<MpvInitInfo> => {
      if (isTauriRuntime()) {
        return invoke<MpvInitInfo>("mpv_attach_and_init");
      }
      return {
        wid: 1,
        libmpv_path: "preview-mock",
        api_version: "2.3",
        vo: previewStore.telemetry.current_vo,
        gpu_api: previewStore.telemetry.gpu_api ?? "vulkan",
        gpu_context: previewStore.telemetry.gpu_context,
        hwdec: previewStore.telemetry.hwdec_current,
        shader_cache_dir: "/tmp/lunampv-shader-cache",
      };
    })();
    inFlightMpvInit = task;
    try {
      return await task;
    } finally {
      if (inFlightMpvInit === task) {
        inFlightMpvInit = null;
      }
    }
  },

  async mpvOpenFile(path: string, startTime?: number | null): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("mpv_open_file", { path, startTime: startTime ?? null });
      return;
    }
    const title = basenameFromPath(path);
    previewStore.telemetry = {
      ...previewStore.telemetry,
      video_width: 1920,
      video_height: 1080,
      osd_width: 1440,
      osd_height: 900,
      estimated_vf_fps: 59.94,
      time_pos: startTime ?? 0,
      duration: 765,
      pause: false,
      filename: title,
      media_title: title,
      path,
      idle_active: false,
      eof_reached: false,
    };
    previewStore.lastTickMs = Date.now();
  },

  async mpvOpenUrl(
    url: string,
    headers?: Record<string, string>,
    audioUrl?: string | null,
    title?: string | null,
    startTime?: number | null
  ): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("mpv_open_url", {
        url,
        headers: headers ?? {},
        audioUrl: audioUrl ?? null,
        title: title ?? null,
        startTime: startTime ?? null,
      });
      return;
    }
    const resolvedTitle = title || basenameFromPath(url) || url;
    previewStore.telemetry = {
      ...previewStore.telemetry,
      video_width: 1920,
      video_height: 1080,
      osd_width: 1440,
      osd_height: 900,
      estimated_vf_fps: 59.94,
      time_pos: startTime ?? 0,
      duration: 600,
      pause: false,
      filename: resolvedTitle,
      media_title: resolvedTitle,
      path: url,
      idle_active: false,
      eof_reached: false,
    };
    previewStore.lastTickMs = Date.now();
  },

  async mpvCommand(args: string[]): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("mpv_command", { args });
      return;
    }
    advancePreviewClock();
    const [cmd, arg1, arg2] = args;
    const t = previewStore.telemetry;
    if (cmd === "cycle" && arg1 === "pause") {
      t.pause = !t.pause;
    } else if (cmd === "cycle" && arg1 === "mute") {
      t.mute = !t.mute;
    } else if (cmd === "seek" && arg1 !== undefined) {
      const delta = Number(arg1);
      if (Number.isFinite(delta)) {
        const flags = (arg2 ?? "relative").split("+");
        const isAbsolute = flags.includes("absolute");
        const isKeyframes = flags.includes("keyframes");
        const duration = t.duration || 0;
        if (isAbsolute) {
          const target = Math.max(0, Math.min(duration, delta));
          t.time_pos = isKeyframes ? Math.floor(target / 5) * 5 : target;
        } else if (isKeyframes && Math.abs(delta) < 1) {
          const step = 5;
          const next =
            delta > 0
              ? Math.floor(t.time_pos / step + 1e-6) * step + step
              : Math.ceil(t.time_pos / step - 1e-6) * step - step;
          t.time_pos = Math.max(0, Math.min(duration, next));
        } else {
          const raw = Math.max(0, Math.min(duration, t.time_pos + delta));
          t.time_pos = isKeyframes
            ? delta >= 0
              ? Math.min(duration, Math.ceil(raw / 5) * 5)
              : Math.max(0, Math.floor(raw / 5) * 5)
            : raw;
        }
      }
    } else if (cmd === "stop") {
      previewStore.telemetry = { ...EMPTY_TELEMETRY };
    } else if (cmd === "cycle" && arg1 === "audio") {
      const audio = previewStore.tracks.filter((tr) => (tr.type ?? tr.track_type) === "audio");
      const idx = audio.findIndex((tr) => tr.selected);
      audio.forEach((tr, i) => {
        tr.selected = i === (idx + 1) % Math.max(1, audio.length);
      });
    } else if (cmd === "cycle" && arg1 === "sub") {
      const subs = previewStore.tracks.filter((tr) => (tr.type ?? tr.track_type) === "sub");
      const idx = subs.findIndex((tr) => tr.selected);
      subs.forEach((tr, i) => {
        tr.selected = i === (idx + 1) % Math.max(1, subs.length);
      });
    }
  },

  async mpvSetProperty(name: string, value: unknown): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("mpv_set_property", { name, value });
      return;
    }
    advancePreviewClock();
    const t = previewStore.telemetry;
    switch (name) {
      case "pause":
        t.pause = Boolean(value);
        break;
      case "volume":
        t.volume = Math.max(0, Math.min(150, Number(value) || 0));
        break;
      case "mute":
        t.mute = Boolean(value);
        break;
      case "speed":
        t.speed = Math.max(0.25, Math.min(4, Number(value) || 1));
        break;
      case "time-pos":
        t.time_pos = Math.max(0, Math.min(t.duration || 0, Number(value) || 0));
        break;
      case "sub-delay":
        t.sub_delay = Number(value) || 0;
        break;
      case "sub-scale":
        t.sub_scale = Math.max(0.3, Math.min(3, Number(value) || 1));
        break;
      case "glsl-shaders":
        if (Array.isArray(value)) {
          t.glsl_shaders = value.map(String).filter(Boolean).join(":");
        } else {
          t.glsl_shaders = String(value ?? "");
        }
        break;
      case "vf":
        t.vf = String(value ?? "");
        break;
      case "aid":
        previewStore.tracks
          .filter((tr) => (tr.type ?? tr.track_type) === "audio")
          .forEach((tr) => {
            tr.selected = tr.id === Number(value);
          });
        break;
      case "sid":
        previewStore.tracks
          .filter((tr) => (tr.type ?? tr.track_type) === "sub")
          .forEach((tr) => {
            tr.selected = value !== "no" && tr.id === Number(value);
          });
        break;
      default:
        break;
    }
  },

  async mpvGetProperty<T = unknown>(name: string): Promise<T> {
    if (isTauriRuntime()) {
      return invoke<T>("mpv_get_property", { name });
    }
    advancePreviewClock();
    const t = previewStore.telemetry;
    const map: Record<string, unknown> = {
      pause: t.pause,
      volume: t.volume,
      mute: t.mute,
      speed: t.speed,
      "time-pos": t.time_pos,
      duration: t.duration,
      "sub-delay": t.sub_delay,
      "sub-scale": t.sub_scale,
      "glsl-shaders": t.glsl_shaders,
      vf: t.vf,
      path: t.path,
    };
    return map[name] as T;
  },

  async mpvGetTelemetry(): Promise<MpvTelemetry> {
    if (isTauriRuntime()) {
      return invoke<MpvTelemetry>("mpv_get_telemetry");
    }
    advancePreviewClock();
    return { ...previewStore.telemetry };
  },

  async mpvGetTracks(): Promise<TrackInfo[]> {
    if (isTauriRuntime()) {
      const list = await invoke<TrackInfo[]>("mpv_get_tracks");
      return list.map((tr) => ({
        ...tr,
        type: tr.type ?? tr.track_type ?? "unknown",
      }));
    }
    return previewStore.tracks.map((tr) => ({ ...tr }));
  },

  async mpvGetChapters(): Promise<ChapterInfo[]> {
    if (isTauriRuntime()) {
      return invoke<ChapterInfo[]>("mpv_get_chapters");
    }
    return previewStore.chapters.map((ch) => ({ ...ch }));
  },

  async mpvAddSubtitle(path: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("mpv_add_subtitle", { path });
      return;
    }
    const maxId = previewStore.tracks
      .filter((tr) => (tr.type ?? tr.track_type) === "sub")
      .reduce((acc, tr) => Math.max(acc, tr.id), 0);
    previewStore.tracks
      .filter((tr) => (tr.type ?? tr.track_type) === "sub")
      .forEach((tr) => {
        tr.selected = false;
      });
    previewStore.tracks.push({
      id: maxId + 1,
      type: "sub",
      title: basenameFromPath(path),
      lang: "ext",
      codec: "sub",
      selected: true,
      external: true,
      default: false,
    });
  },

  async mpvScreenshot(mode = "subtitles"): Promise<string> {
    if (isTauriRuntime()) {
      return invoke<string>("mpv_screenshot", { mode });
    }
    return `Pictures/LunaMPV/lunampv-preview-${Math.floor(previewStore.telemetry.time_pos)}s.png`;
  },

  async mpvRunBenchmark(durationSecs = 15): Promise<BenchmarkReport> {
    if (isTauriRuntime()) {
      return invoke<BenchmarkReport>("mpv_run_benchmark", { durationSecs });
    }
    return {
      label: "preview",
      platform: "macos",
      duration_secs: durationSecs,
      warmup_secs: 0,
      sample_count: durationSecs * 5,
      current_vo: previewStore.telemetry.current_vo,
      gpu_context: previewStore.telemetry.gpu_context,
      gpu_api: previewStore.telemetry.gpu_api,
      hwdec_current: previewStore.telemetry.hwdec_current,
      video_width: previewStore.telemetry.video_width,
      video_height: previewStore.telemetry.video_height,
      osd_width: previewStore.telemetry.osd_width,
      osd_height: previewStore.telemetry.osd_height,
      display_fps: previewStore.telemetry.display_fps,
      avg_vf_fps: 59.94,
      min_vf_fps: 59.81,
      max_vf_fps: 60.02,
      vo_drop_delta: 0,
      dec_drop_delta: 0,
      vo_delayed_delta: 0,
      total_vo_drop_end: 0,
      total_dec_drop_end: 0,
      glsl_shaders: previewStore.telemetry.glsl_shaders,
      vf: previewStore.telemetry.vf,
      pass_zero_drops: true,
    };
  },

  async mpvGetThumbnail(path: string, timeSecs: number, width = 160): Promise<string> {
    if (isTauriRuntime()) {
      return invoke<string>("mpv_get_thumbnail", { path, timeSecs, width });
    }
    return generatePreviewThumbnail(timeSecs);
  },

  async mpvGetMediaStats(): Promise<MpvMediaStats> {
    if (isTauriRuntime()) {
      return invoke<MpvMediaStats>("mpv_get_media_stats");
    }
    const tel = previewStore.telemetry;
    return {
      file_format: "matroska,webm",
      file_size: 482_344_960,
      video_codec: "hevc (Main 10)",
      video_format: "hevc",
      video_pixel_format: "p010",
      video_width: tel.video_width,
      video_height: tel.video_height,
      osd_width: tel.osd_width,
      osd_height: tel.osd_height,
      container_fps: 23.976,
      estimated_vf_fps: tel.estimated_vf_fps || 59.94,
      display_fps: tel.display_fps || 60,
      video_bitrate: 14_200_000,
      colormatrix: "bt.2020-ncl",
      primaries: "bt.2020",
      gamma: "pq",
      sig_peak: 4.92,
      audio_codec: "flac",
      audio_channels: 6,
      audio_sample_rate: 48000,
      audio_format: "s32",
      audio_bitrate: 1_536_000,
      current_vo: tel.current_vo,
      gpu_api: tel.gpu_api || "vulkan",
      gpu_context: tel.gpu_context,
      hwdec_current: tel.hwdec_current,
      video_sync: "audio",
      avsync: 0.001,
      vo_drop: tel.vo_drop,
      dec_drop: tel.dec_drop,
      vo_delayed: tel.vo_delayed,
      mistimed_frames: 0,
      cache_duration: 42.5,
      cache_fw_bytes: 38_400_000,
      cache_buffering_state: 100,
      paused_for_cache: false,
      glsl_shaders: tel.glsl_shaders,
      vf: tel.vf,
    };
  },

  // window & app commands
  async windowSetNativeGlassRect(rect: NativeGlassRect): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("window_set_native_glass_rect", {
      visible: rect.visible,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      radius: rect.radius,
    });
  },

  async windowToggleFullscreen(): Promise<boolean> {
    if (isTauriRuntime()) {
      return invoke<boolean>("window_toggle_fullscreen");
    }
    previewStore.fullscreen = !previewStore.fullscreen;
    return previewStore.fullscreen;
  },

  async windowSetTrafficLightsHidden(hidden: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      await invoke("window_set_traffic_lights_hidden", { hidden });
    } catch {
      // Gracefully no-op on non-macOS or unsupported runtimes
    }
  },

  async windowShowMain(options?: { openSettings?: boolean; openPlugins?: boolean }): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("window_show_main", {
        openSettings: options?.openSettings ?? false,
        openPlugins: options?.openPlugins ?? false,
      });
      return;
    }
    if (options?.openPlugins) {
      emitPreviewEvent("tray-action", { action: "open_plugins" });
    } else if (options?.openSettings) {
      emitPreviewEvent("tray-action", { action: "open_settings" });
    }
  },

  async appPickMediaFile(): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>("app_pick_media_file");
    }
    return "/demo/Nocturne_Orbital_4K_HDR10.mkv";
  },

  async appPickMediaFiles(): Promise<string[]> {
    if (isTauriRuntime()) {
      return invoke<string[]>("app_pick_media_files");
    }
    return ["/demo/Nocturne_Orbital_EP01.mkv", "/demo/Nocturne_Orbital_EP02.mkv"];
  },

  async appPickMediaFolder(): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>("app_pick_media_folder");
    }
    return "/demo";
  },

  async appPickSubtitleFile(): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>("app_pick_subtitle_file");
    }
    return "/demo/Nocturne_Orbital.zh-CN.ass";
  },

  async appPickPluginArchive(): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>("app_pick_plugin_archive");
    }
    return null;
  },

  async appGetPlatformInfo(): Promise<PlatformInfo> {
    if (isTauriRuntime()) {
      return invoke<PlatformInfo>("app_get_platform_info");
    }
    const params =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
    const osParam = params.get("os");
    const isWin =
      osParam === "windows" ||
      (osParam === null &&
        typeof navigator !== "undefined" &&
        navigator.userAgent.toLowerCase().includes("windows"));
    return {
      os: isWin ? "windows" : "macos",
      arch: isWin ? "x86_64" : "aarch64",
      app_version: "0.1.0",
      overlay_mode: previewStore.settings.overlay_mode,
      os_theme: "dark",
      supports_backdrop_blur: !isWin,
    };
  },

  async appTakePendingOpenMedia(): Promise<OpenMediaEvent | null> {
    if (isTauriRuntime()) {
      return invoke<OpenMediaEvent | null>("app_take_pending_open_media");
    }
    return null;
  },

  async appQuit(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("app_quit");
    }
  },

  // settings, history, playlist commands
  async settingsGet(): Promise<AppSettings> {
    if (isTauriRuntime()) {
      return invoke<AppSettings>("settings_get");
    }
    return { ...previewStore.settings };
  },

  async settingsUpdate(patch: SettingsPatch): Promise<AppSettings> {
    if (isTauriRuntime()) {
      return invoke<AppSettings>("settings_update", { patch });
    }
    previewStore.settings = { ...previewStore.settings, ...patch };
    return { ...previewStore.settings };
  },

  async historyList(): Promise<HistoryEntry[]> {
    if (isTauriRuntime()) {
      return invoke<HistoryEntry[]>("history_list");
    }
    return previewStore.history.map((item) => ({ ...item }));
  },

  async historySaveProgress(
    path: string,
    title: string,
    position: number,
    duration: number
  ): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("history_save_progress", { path, title, position, duration });
      return;
    }
    const completed = duration > 0 && position / duration >= 0.95;
    const entry: HistoryEntry = {
      path,
      title,
      last_position: completed ? 0 : position,
      duration,
      updated_at: new Date().toISOString(),
    };
    previewStore.history = [
      entry,
      ...previewStore.history.filter((item) => item.path !== path),
    ].slice(0, 50);
  },

  async historyClear(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("history_clear");
      return;
    }
    previewStore.history = [];
  },

  async playlistGet(): Promise<PlaylistState> {
    if (isTauriRuntime()) {
      return invoke<PlaylistState>("playlist_get");
    }
    return {
      items: previewStore.playlist.items.map((item) => ({ ...item })),
      current_index: previewStore.playlist.current_index,
      repeat_mode: previewStore.playlist.repeat_mode ?? "off",
    };
  },

  async playlistSet(state: PlaylistState): Promise<PlaylistState> {
    if (isTauriRuntime()) {
      return invoke<PlaylistState>("playlist_set", { state });
    }
    previewStore.playlist = {
      items: state.items.map((item) => ({ ...item })),
      current_index: state.current_index,
      repeat_mode: state.repeat_mode ?? "off",
    };
    return this.playlistGet();
  },

  async playlistScanSiblings(path: string): Promise<string[]> {
    if (isTauriRuntime()) {
      return invoke<string[]>("playlist_scan_siblings", { path });
    }
    return [path];
  },

  async playlistExpandPaths(paths: string[]): Promise<string[]> {
    if (isTauriRuntime()) {
      return invoke<string[]>("playlist_expand_paths", { paths });
    }
    return paths;
  },

  // plugin host commands
  async pluginList(): Promise<PluginRecord[]> {
    if (isTauriRuntime()) {
      const rawList = await invoke<RawPluginInfo[]>("plugin_list");
      const normalized = rawList.map(normalizePluginRecord);
      return Promise.all(normalized.map(hydratePluginSources));
    }
    return loadPreviewPlugins();
  },

  async pluginSetEnabled(pluginId: string, enabled: boolean): Promise<PluginRecord> {
    if (isTauriRuntime()) {
      const raw = await invoke<RawPluginInfo>("plugin_set_enabled", { pluginId, enabled });
      return hydratePluginSources(normalizePluginRecord(raw));
    }
    const list = await loadPreviewPlugins();
    const target = previewStore.plugins?.find((p) => p.id === pluginId);
    if (!target) {
      throw new Error(`Plugin not found: ${pluginId}`);
    }
    target.enabled = enabled;
    return { ...target, capabilities: [...list.find((p) => p.id === pluginId)!.capabilities] };
  },

  async pluginSetCapabilities(
    pluginId: string,
    capabilities: PluginCapability[]
  ): Promise<PluginRecord> {
    if (isTauriRuntime()) {
      const raw = await invoke<RawPluginInfo>("plugin_set_capabilities", {
        pluginId,
        capabilities,
      });
      return hydratePluginSources(normalizePluginRecord(raw));
    }
    await loadPreviewPlugins();
    const target = previewStore.plugins?.find((p) => p.id === pluginId);
    if (!target) {
      throw new Error(`Plugin not found: ${pluginId}`);
    }
    target.granted_capabilities = [...capabilities];
    return { ...target };
  },

  async pluginInstallFromPath(sourcePath: string): Promise<PluginRecord> {
    if (isTauriRuntime()) {
      const raw = await invoke<RawPluginInfo>("plugin_install_from_path", { sourcePath });
      return hydratePluginSources(normalizePluginRecord(raw));
    }
    throw new Error("Installing plugins requires the desktop application runtime.");
  },

  async pluginUninstall(pluginId: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_uninstall", { pluginId });
      return;
    }
    await loadPreviewPlugins();
    previewStore.plugins = (previewStore.plugins ?? []).filter(
      (p) => p.id !== pluginId || p.builtin
    );
  },

  async pluginStorageGet<T = unknown>(pluginId: string, key: string): Promise<T | null> {
    if (isTauriRuntime()) {
      return invoke<T | null>("plugin_storage_get", { pluginId, key });
    }
    const bucket = previewStore.storage.get(pluginId);
    if (!bucket || !(key in bucket)) return null;
    return bucket[key] as T;
  },

  async pluginStorageSet(pluginId: string, key: string, value: unknown): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_storage_set", { pluginId, key, value });
      return;
    }
    const bucket = previewStore.storage.get(pluginId) ?? {};
    bucket[key] = value;
    previewStore.storage.set(pluginId, bucket);
  },

  async pluginKeychainSet(pluginId: string, account: string, secret: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_keychain_set", { pluginId, account, secret });
      return;
    }
    previewStore.keychain.set(`${pluginId}:${account}`, secret);
  },

  async pluginKeychainGet(pluginId: string, account: string): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>("plugin_keychain_get", { pluginId, account });
    }
    return previewStore.keychain.get(`${pluginId}:${account}`) ?? null;
  },

  async pluginKeychainDelete(pluginId: string, account: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_keychain_delete", { pluginId, account });
      return;
    }
    previewStore.keychain.delete(`${pluginId}:${account}`);
  },

  async pluginSubprocessRun(
    pluginId: string,
    program: string,
    args: string[],
    timeoutMs?: number
  ): Promise<SubprocessOutput> {
    if (isTauriRuntime()) {
      return invoke<SubprocessOutput>("plugin_subprocess_run", {
        pluginId,
        program,
        args,
        timeoutMs: timeoutMs ?? null,
      });
    }
    return {
      exit_code: 1,
      stdout: "",
      stderr: `Subprocess "${program}" is unavailable in browser preview mode.`,
      truncated: false,
    };
  },

  async pluginHttpShareStart(
    pluginId: string,
    filePath: string,
    bindAddr?: string | null
  ): Promise<HttpShareInfo> {
    if (isTauriRuntime()) {
      return invoke<HttpShareInfo>("plugin_http_share_start", {
        pluginId,
        filePath,
        bindAddr: bindAddr ?? null,
      });
    }
    return {
      share_id: "preview-share",
      port: 18900,
      token: "previewtoken00000000000000000000",
      filename: basenameFromPath(filePath),
      file_size: 128_000_000,
      mime_type: "video/x-matroska",
      urls: ["http://127.0.0.1:18900/stream/preview-share?token=previewtoken00000000000000000000"],
      local_url:
        "http://127.0.0.1:18900/stream/preview-share?token=previewtoken00000000000000000000",
    };
  },

  async pluginHttpShareStop(pluginId: string, shareId: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_http_share_stop", { pluginId, shareId });
    }
  },

  async pluginCaptureListSources(pluginId: string): Promise<CaptureSource[]> {
    if (isTauriRuntime()) {
      return invoke<CaptureSource[]>("plugin_capture_list_sources", { pluginId });
    }
    return [
      {
        id: "window:1001",
        kind: "window",
        title: "Tencent Video - Google Chrome",
        app_name: "Google Chrome",
        pid: 4201,
        width: 1920,
        height: 1080,
        is_primary: false,
      },
      {
        id: "window:1002",
        kind: "window",
        title: "iQIYI Cinema - Microsoft Edge",
        app_name: "Microsoft Edge",
        pid: 4388,
        width: 1720,
        height: 968,
        is_primary: false,
      },
      {
        id: "display:0",
        kind: "display",
        title: "Primary Display",
        app_name: "Display",
        pid: 0,
        width: 2560,
        height: 1440,
        is_primary: true,
      },
    ];
  },

  async pluginCaptureStartLive(
    pluginId: string,
    config: LiveShareConfig
  ): Promise<LiveShareStatus> {
    if (isTauriRuntime()) {
      return invoke<LiveShareStatus>("plugin_capture_start_live", { pluginId, config });
    }
    const sources = await ipc.pluginCaptureListSources(pluginId);
    const chosen = sources.find((s) => s.id === config.source_id) ?? sources[0];
    const maxH = config.max_height === 0 ? chosen.height : config.max_height ?? 1080;
    const scale = chosen.height > maxH ? maxH / chosen.height : 1;
    const width = Math.max(16, Math.round(chosen.width * scale) & ~1);
    const height = Math.max(16, Math.round(chosen.height * scale) & ~1);
    const shareId = "previewlive01";
    const token = "previewtoken00000000000000000000";
    const status: LiveShareStatus = {
      share_id: shareId,
      plugin_id: pluginId,
      source_id: chosen.id,
      source_kind: chosen.kind,
      source_title: chosen.title,
      app_name: chosen.app_name,
      urls: [
        `http://192.0.2.10:52100/live/${shareId}.mkv?token=${token}&live=1`,
        `http://198.51.100.20:52100/live/${shareId}.mkv?token=${token}&live=1`,
      ],
      local_url: `http://127.0.0.1:52100/live/${shareId}.mkv?token=${token}&live=1`,
      port: 52100,
      width,
      height,
      fps: config.fps ?? 60,
      bitrate_kbps: config.bitrate_kbps ?? 12000,
      encoder: "NVENC H.264",
      audio_mode:
        chosen.kind === "display" && config.audio_mode === "process"
          ? "system"
          : config.audio_mode ?? "process",
      clients: 1,
      frames_encoded: 120,
      started_at_ms: Date.now(),
    };
    previewStore.liveCapture = status;
    return status;
  },

  async pluginCaptureStopLive(pluginId: string, shareId?: string | null): Promise<boolean> {
    if (isTauriRuntime()) {
      return invoke<boolean>("plugin_capture_stop_live", {
        pluginId,
        shareId: shareId ?? null,
      });
    }
    const had = Boolean(previewStore.liveCapture);
    previewStore.liveCapture = null;
    return had;
  },

  async pluginCaptureStatus(pluginId: string): Promise<LiveShareStatus | null> {
    if (isTauriRuntime()) {
      return invoke<LiveShareStatus | null>("plugin_capture_status", { pluginId });
    }
    return previewStore.liveCapture;
  },

  async pluginWsConnect(pluginId: string, connId: string, url: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_ws_connect", { pluginId, connId, url });
      return;
    }
    const demoParam =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("demo") : null;
    if (demoParam === "room" || demoParam === "room-guest") {
      return;
    }
    throw new Error("WebSocket relay bridge requires desktop runtime or live relay.");
  },

  async pluginWsSend(pluginId: string, connId: string, payload: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_ws_send", { pluginId, connId, payload });
      return;
    }
    const demoParam =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("demo") : null;
    if (demoParam !== "room" && demoParam !== "room-guest") {
      return;
    }
    try {
      const msg = JSON.parse(payload) as Record<string, unknown>;
      const now = Date.now();
      const sendMock = (frame: Record<string, unknown>) => {
        const encoded = JSON.stringify(frame);
        window.setTimeout(() => {
          emitPreviewEvent("plugin-ws-message", {
            plugin_id: pluginId,
            conn_id: connId,
            payload: encoded,
            data: encoded,
          });
        }, 20);
      };
      if (msg.type === "join") {
        const isGuest = demoParam === "room-guest";
        const nick = String(msg.nickname || "Long");
        const room = String(msg.room || "DHJGPR");
        const members = isGuest
          ? [
              { client_id: "host-1", nickname: "Long", is_host: true, joined_at_ms: now - 40000 },
              { client_id: "self-2", nickname: nick, is_host: false, joined_at_ms: now },
            ]
          : [
              { client_id: "self-1", nickname: nick, is_host: true, joined_at_ms: now - 40000 },
              { client_id: "peer-2", nickname: "Piggy", is_host: false, joined_at_ms: now - 12000 },
            ];
        sendMock({
          type: "welcome",
          client_id: isGuest ? "self-2" : "self-1",
          room,
          is_host: !isGuest,
          host_id: isGuest ? "host-1" : "self-1",
          members,
          state: {
            position: 0,
            paused: true,
            rate: 1,
            updated_at_ms: now,
            media_title: "",
            stream_url: null,
          },
          stream_url: null,
          media_title: "",
        });
      } else if (msg.type === "ping") {
        sendMock({
          type: "pong",
          client_ts_ms: Number(msg.client_ts_ms) || now,
          server_ts_ms: now + 18,
        });
      } else if (msg.type === "chat") {
        sendMock({
          type: "chat",
          from_id: demoParam === "room-guest" ? "self-2" : "self-1",
          nickname: "Long",
          text: String(msg.text || ""),
          server_ts_ms: now,
        });
      } else if (msg.type === "reaction") {
        sendMock({
          type: "reaction",
          from_id: demoParam === "room-guest" ? "self-2" : "self-1",
          nickname: "Long",
          emoji: String(msg.emoji || ""),
          server_ts_ms: now,
        });
      }
    } catch {
      // Ignore malformed preview payload
    }
  },

  async pluginWsClose(pluginId: string, connId: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("plugin_ws_close", { pluginId, connId });
    }
  },

  async pluginHttpFetch(pluginId: string, request: HttpFetchRequest): Promise<HttpFetchResponse> {
    if (isTauriRuntime()) {
      return invoke<HttpFetchResponse>("plugin_http_fetch", {
        pluginId,
        request: {
          url: request.url,
          method: request.method ?? "GET",
          headers: request.headers ?? {},
          body: request.body ?? null,
          timeout_ms: request.timeout_ms ?? 15000,
        },
      });
    }
    return {
      status: 501,
      headers: {},
      set_cookies: [],
      body_text: "HTTP fetch bridge is disabled in offline preview mode.",
      body_base64: "",
    };
  },

  async pluginListLocalFiles(
    pluginId: string,
    dir: string,
    extensions?: string[]
  ): Promise<LocalFileEntry[]> {
    if (isTauriRuntime()) {
      return invoke<LocalFileEntry[]>("plugin_list_local_files", {
        pluginId,
        dir,
        extensions: extensions ?? null,
      });
    }
    return [
      {
        name: "ArtCNN_C4F16.glsl",
        path: `${dir}/ArtCNN_C4F16.glsl`,
        extension: ".glsl",
        size_bytes: 18_420,
      },
      {
        name: "Anime4K_Upscale_CNN_x2_M.glsl",
        path: `${dir}/Anime4K_Upscale_CNN_x2_M.glsl`,
        extension: ".glsl",
        size_bytes: 24_910,
      },
      {
        name: "KrigBilateral.glsl",
        path: `${dir}/KrigBilateral.glsl`,
        extension: ".glsl",
        size_bytes: 11_305,
      },
    ];
  },

  // updater commands
  async updaterCheck(useProxy = true): Promise<UpdateCheckResult> {
    if (isTauriRuntime()) {
      return invoke<UpdateCheckResult>("updater_check", { useProxy });
    }
    return {
      current_version: "0.1.0",
      latest_version: "0.1.0",
      latest_tag: "v0.1.0",
      update_available: false,
      no_release_yet: false,
      release_url: "https://github.com/Nexusyyan/lunampv/releases/tag/v0.1.0",
      release_notes_raw: "Initial Silver Nocturne desktop release.",
      release_notes: "Initial Silver Nocturne desktop release.",
      release_notes_structured: {
        summary: "Initial Silver Nocturne desktop release.",
        sections: [],
        has_changelog: true,
      },
      asset_name: "LunaMPV-v0.1.0-macos-arm64.zip",
      asset_download_url: null,
      asset_size: 28_400_000,
      checksums_url: null,
      in_app_update_supported: true,
      unsupported_reason: null,
      checked_at: new Date().toISOString(),
    };
  },

  async updaterDownloadAndApply(useProxy = true): Promise<UpdateApplyResult> {
    if (isTauriRuntime()) {
      return invoke<UpdateApplyResult>("updater_download_and_apply", { useProxy });
    }
    emitPreviewEvent("updater-progress", {
      stage: "downloading",
      downloaded_bytes: 14_200_000,
      total_bytes: 28_400_000,
      percent: 50,
      message: "Downloading preview package...",
    } satisfies UpdaterProgressEvent);
    return {
      success: true,
      from_version: "0.1.0",
      to_version: "0.1.0",
      to_tag: "v0.1.0",
      error: null,
      applied_at: new Date().toISOString(),
    };
  },

  async updaterCancel(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("updater_cancel");
    }
  },

  async updaterConsumeApplyResult(): Promise<UpdateApplyResult | null> {
    if (isTauriRuntime()) {
      return invoke<UpdateApplyResult | null>("updater_consume_apply_result");
    }
    return null;
  },

  // tray commands
  async traySyncState(state: TraySyncState): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("tray_sync_state", { state });
      return;
    }
    previewStore.trayState = { ...state };
    emitPreviewEvent("tray-state-update", previewStore.trayState);
  },

  async trayHidePopover(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke("tray_hide_popover");
    }
  },

  getPreviewTrayState(): TraySyncState {
    advancePreviewClock();
    return {
      ...previewStore.trayState,
      time_pos: previewStore.telemetry.time_pos,
      duration: previewStore.telemetry.duration,
      playing: !previewStore.telemetry.idle_active && !previewStore.telemetry.pause,
      has_media: !previewStore.telemetry.idle_active,
      title: previewStore.telemetry.media_title || previewStore.telemetry.filename,
    };
  },

  // event subscriptions
  async onOpenMedia(handler: (payload: OpenMediaEvent) => void): Promise<UnlistenFn> {
    return subscribeEvent("app-open-media", handler);
  },

  async onTrayStateUpdate(handler: (payload: TraySyncState) => void): Promise<UnlistenFn> {
    return subscribeEvent("tray-state-update", handler);
  },

  async onTrayAction(handler: (payload: TrayActionEvent) => void): Promise<UnlistenFn> {
    return subscribeEvent("tray-action", handler);
  },

  async onPluginWsMessage(handler: (payload: PluginWsMessageEvent) => void): Promise<UnlistenFn> {
    return subscribeEvent("plugin-ws-message", handler);
  },

  async onPluginWsClosed(handler: (payload: PluginWsClosedEvent) => void): Promise<UnlistenFn> {
    return subscribeEvent("plugin-ws-closed", handler);
  },

  async onUpdaterProgress(handler: (payload: UpdaterProgressEvent) => void): Promise<UnlistenFn> {
    return subscribeEvent("updater-progress", handler);
  },

  async onOsThemeChanged(handler: (theme: "light" | "dark") => void): Promise<UnlistenFn> {
    return subscribeEvent("os-theme-changed", handler);
  },
};

async function subscribeEvent<T>(
  eventName: string,
  handler: (payload: T) => void
): Promise<UnlistenFn> {
  if (isTauriRuntime()) {
    return listen<T>(eventName, (event) => handler(event.payload));
  }
  const set = previewStore.listeners.get(eventName) ?? new Set();
  const wrapped = (payload: unknown) => handler(payload as T);
  set.add(wrapped);
  previewStore.listeners.set(eventName, set);
  return () => {
    set.delete(wrapped);
  };
}
