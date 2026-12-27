import type {
  Locale,
  MpvTelemetry,
  PluginRecord,
  PluginSlotType,
  ResolvedTheme,
} from "../types/ipc";
import type { LunaPluginContext, PluginSlotDescriptor, ToastTone } from "../types/plugin";

const BLOCKED_GLOBAL_KEY_RE = /^__TAURI/i;

/**
 * Static, immutable bootstrap executed inside an opaque-origin `<iframe sandbox="allow-scripts">`.
 * Its SHA-256 digest is pinned in `src-tauri/tauri.conf.json` so third-party plugins run with
 * zero `'unsafe-inline'` or `'unsafe-eval'` in the host CSP and zero access to Tauri IPC internals.
 */
export const SANDBOX_BOOTSTRAP_SCRIPT = `
(function () {
  "use strict";
  for (const key of Object.keys(globalThis)) {
    if (/^__TAURI/i.test(key)) {
      try {
        Object.defineProperty(globalThis, key, { value: undefined, writable: false, configurable: false });
      } catch (_) {
        try { delete globalThis[key]; } catch (__) {}
      }
    }
  }

  let token = null;
  let pluginId = "";
  let locale = "en";
  let theme = "dark";
  let cachedTelemetry = {};
  let locales = {};
  let rpcSeq = 0;
  let pluginCleanup = null;
  const pendingRpc = new Map();
  const blobUrls = [];
  const localeListeners = new Set();
  const themeListeners = new Set();
  const telemetryListeners = new Set();
  const wsMsgHandlers = new Map();
  const wsCloseHandlers = new Map();
  const slotDescriptors = new Map();
  const slotUnmounts = new Map();
  const slotUpdateListeners = new Map();

  function postHost(msg) {
    if (!token) return;
    window.parent.postMessage({ __lunaSandbox: true, token, ...msg }, "*");
  }

  function callRpc(method, args) {
    return new Promise((resolve, reject) => {
      const id = ++rpcSeq;
      pendingRpc.set(id, { resolve, reject });
      postHost({ type: "rpc-call", id, method, args });
    });
  }

  function translate(key, vars) {
    const dict = (locales && locales[locale]) || (locales && locales.en) || {};
    let text = typeof dict[key] === "string" ? dict[key] : key;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replace(new RegExp("\\\\{" + k + "\\\\}", "g"), String(v));
      }
    }
    return text;
  }

  function resolveRelativePath(fromPath, specifier) {
    const cleanFrom = String(fromPath).replace(/\\\\/g, "/");
    const baseParts = cleanFrom.split("/").slice(0, -1);
    const specParts = String(specifier).replace(/\\\\/g, "/").split("/");
    const stack = baseParts.slice();
    for (const part of specParts) {
      if (!part || part === ".") continue;
      if (part === "..") stack.pop();
      else stack.push(part);
    }
    return stack.join("/");
  }

  const REL_RE = /((?:import|export)\\s+(?:[\\s\\S]*?\\s+from\\s+)?|import\\s*\\(\\s*)(["'])(\\.\\.?\\/[^"']+)\\2/g;

  async function loadModuleGraph(sources, entry) {
    const norm = {};
    for (const [k, v] of Object.entries(sources || {})) {
      norm[k.replace(/\\\\/g, "/").replace(/^\\.\\//, "")] = v;
    }
    const entryKey = String(entry || "index.js").replace(/\\\\/g, "/").replace(/^\\.\\//, "");
    if (!(entryKey in norm)) {
      throw new Error("Plugin entry module not found: " + entryKey);
    }
    const cache = new Map();
    const visiting = new Set();
    function buildUrl(relPath) {
      if (cache.has(relPath)) return cache.get(relPath);
      if (visiting.has(relPath)) throw new Error("Circular plugin import: " + relPath);
      const raw = norm[relPath];
      if (raw === undefined) throw new Error("Missing plugin module: " + relPath);
      visiting.add(relPath);
      const rewritten = raw.replace(REL_RE, function (full, prefix, quote, spec) {
        const target = resolveRelativePath(relPath, spec);
        if (!(target in norm)) return full;
        return prefix + quote + buildUrl(target) + quote;
      });
      visiting.delete(relPath);
      const url = URL.createObjectURL(new Blob([rewritten], { type: "text/javascript;charset=utf-8" }));
      blobUrls.push(url);
      cache.set(relPath, url);
      return url;
    }
    return import(buildUrl(entryKey));
  }

  function createContext(init) {
    const mpv = Object.freeze({
      getTelemetry: () => callRpc("mpv.getTelemetry", []),
      getCachedTelemetry: () => ({ ...cachedTelemetry }),
      subscribeTelemetry: (cb) => {
        telemetryListeners.add(cb);
        return () => telemetryListeners.delete(cb);
      },
      command: (args) => callRpc("mpv.command", [args]),
      setProperty: (name, value) => callRpc("mpv.setProperty", [name, value]),
      getProperty: (name) => callRpc("mpv.getProperty", [name]),
      openFile: (path, startTime) => callRpc("mpv.openFile", [path, startTime]),
      openUrl: (url, headers, audioUrl, title, options) =>
        callRpc("mpv.openUrl", [url, headers, audioUrl, title, options]),
      openMedia: (url, options) => callRpc("mpv.openMedia", [url, options]),
      getCanonicalSourceUrl: () => null,
      runBenchmark: (durationSecs) => callRpc("mpv.runBenchmark", [durationSecs]),
    });

    const storage = Object.freeze({
      get: (key) => callRpc("storage.get", [key]),
      set: (key, value) => callRpc("storage.set", [key, value]),
    });

    const keychain = Object.freeze({
      get: (account) => callRpc("keychain.get", [account]),
      set: (account, secret) => callRpc("keychain.set", [account, secret]),
      delete: (account) => callRpc("keychain.delete", [account]),
    });

    const subprocess = Object.freeze({
      run: (program, args, timeoutMs) => callRpc("subprocess.run", [program, args, timeoutMs]),
    });

    const httpShare = Object.freeze({
      start: (filePath, bindAddr) => callRpc("httpShare.start", [filePath, bindAddr]),
      stop: (shareId) => callRpc("httpShare.stop", [shareId]),
    });

    const capture = Object.freeze({
      listSources: () => callRpc("capture.listSources", []),
      startLive: (config) => callRpc("capture.startLive", [config]),
      stopLive: (shareId) => callRpc("capture.stopLive", [shareId]),
      getStatus: () => callRpc("capture.getStatus", []),
    });

    const ws = Object.freeze({
      connect: (a, b) => callRpc("ws.connect", [a, b]),
      send: (connId, payload) => callRpc("ws.send", [connId, payload]),
      close: (connId) => {
        wsMsgHandlers.delete(connId);
        wsCloseHandlers.delete(connId);
        return callRpc("ws.close", [connId]);
      },
      onMessage: (connId, cb) => {
        let set = wsMsgHandlers.get(connId);
        if (!set) { set = new Set(); wsMsgHandlers.set(connId, set); }
        set.add(cb);
        return () => { set.delete(cb); if (set.size === 0) wsMsgHandlers.delete(connId); };
      },
      onClose: (connId, cb) => {
        let set = wsCloseHandlers.get(connId);
        if (!set) { set = new Set(); wsCloseHandlers.set(connId, set); }
        set.add(cb);
        return () => { set.delete(cb); if (set.size === 0) wsCloseHandlers.delete(connId); };
      },
    });

    const httpFetch = Object.freeze({
      request: (req) => callRpc("httpFetch.request", [req]),
    });

    const fs = Object.freeze({
      listLocalFiles: (dir, extensions) => callRpc("fs.listLocalFiles", [dir, extensions]),
    });

    const ui = Object.freeze({
      showToast: (message, tone) => postHost({ type: "ui-toast", message, tone }),
      openDrawerTab: (slotId) => postHost({ type: "ui-open-drawer", slotId }),
      closeDrawer: () => postHost({ type: "ui-close-drawer" }),
      setTrayStatus: (status) => postHost({ type: "ui-tray-status", status }),
      registerSlot: (slotType, descriptor) => {
        if (!Array.isArray(init.declaredSlots) || !init.declaredSlots.includes(slotType)) {
          throw new Error('Plugin "' + pluginId + '" attempted to register undeclared slot "' + slotType + '"');
        }
        slotDescriptors.set(descriptor.id, descriptor);
        postHost({
          type: "ui-register-slot",
          slotType,
          descriptor: {
            id: descriptor.id,
            title: descriptor.title,
            titleKey: descriptor.titleKey,
            description: descriptor.description,
            descriptionKey: descriptor.descriptionKey,
            icon: descriptor.icon,
            badge: descriptor.badge,
            active: descriptor.active,
            order: descriptor.order,
            hasOnClick: typeof descriptor.onClick === "function",
            hasMount: typeof descriptor.mount === "function",
          },
        });
        return () => {
          slotDescriptors.delete(descriptor.id);
          const u = slotUnmounts.get(descriptor.id);
          if (typeof u === "function") { try { u(); } catch (_) {} }
          slotUnmounts.delete(descriptor.id);
          postHost({ type: "ui-unregister-slot", slotId: descriptor.id });
        };
      },
      updateSlot: (slotId, patch) => {
        postHost({ type: "ui-update-slot", slotId, patch });
      },
    });

    return Object.freeze({
      pluginId,
      rootDir: init.rootDir || "",
      get locale() { return locale; },
      get theme() { return theme; },
      t: translate,
      onLocaleChange: (cb) => { localeListeners.add(cb); return () => localeListeners.delete(cb); },
      onThemeChange: (cb) => { themeListeners.add(cb); return () => themeListeners.delete(cb); },
      mpv,
      storage,
      keychain,
      subprocess,
      httpShare,
      capture,
      ws,
      httpFetch,
      fs,
      ui,
    });
  }

  function mountSlot(slotId, surface) {
    const desc = slotDescriptors.get(slotId);
    const root = document.getElementById("sandbox-root");
    if (!desc || !root || typeof desc.mount !== "function") return;
    const prev = slotUnmounts.get(slotId);
    if (typeof prev === "function") { try { prev(); } catch (_) {} }
    root.innerHTML = "";
    const listeners = new Set();
    slotUpdateListeners.set(slotId, listeners);
    const api = {
      getLocale: () => locale,
      getTheme: () => theme,
      getSurface: () => surface || "cinema",
      t: translate,
      onUpdate: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
      setBadge: (badge) => postHost({ type: "ui-slot-badge", slotId, badge }),
    };
    const unmount = desc.mount(root, api);
    if (typeof unmount === "function") {
      slotUnmounts.set(slotId, unmount);
    }
  }

  window.addEventListener("message", async function (event) {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.__lunaSandboxHost !== true) return;

    if (data.type === "init") {
      if (token !== null) return;
      token = data.token;
      pluginId = data.pluginId;
      locale = data.locale || "en";
      theme = data.theme || "dark";
      locales = data.locales || {};
      cachedTelemetry = data.telemetry || {};
      try {
        const mod = await loadModuleGraph(data.moduleSources, data.entry);
        const activateFn = mod.activate || mod.default;
        if (typeof activateFn !== "function") {
          throw new Error('Plugin "' + pluginId + '" must export an activate(ctx) function');
        }
        const ctx = createContext(data);
        const maybeCleanup = await activateFn(ctx);
        pluginCleanup = typeof maybeCleanup === "function" ? maybeCleanup : null;
        postHost({ type: "activated" });
      } catch (err) {
        postHost({ type: "activation-error", message: err && err.message ? err.message : String(err) });
      }
      return;
    }

    if (!token || data.token !== token) return;

    if (data.type === "rpc-result") {
      const pending = pendingRpc.get(data.id);
      if (!pending) return;
      pendingRpc.delete(data.id);
      if (data.ok) pending.resolve(data.value);
      else pending.reject(new Error(data.error || "Plugin RPC error"));
    } else if (data.type === "locale") {
      locale = data.locale;
      for (const cb of localeListeners) { try { cb(locale); } catch (_) {} }
      for (const set of slotUpdateListeners.values()) {
        for (const cb of set) { try { cb({ locale, theme }); } catch (_) {} }
      }
    } else if (data.type === "theme") {
      theme = data.theme;
      for (const cb of themeListeners) { try { cb(theme); } catch (_) {} }
      for (const set of slotUpdateListeners.values()) {
        for (const cb of set) { try { cb({ locale, theme }); } catch (_) {} }
      }
    } else if (data.type === "telemetry") {
      cachedTelemetry = data.telemetry || {};
      for (const cb of telemetryListeners) { try { cb(cachedTelemetry); } catch (_) {} }
    } else if (data.type === "ws-message") {
      const set = wsMsgHandlers.get(data.connId);
      if (set) { for (const cb of set) { try { cb(data.payload); } catch (_) {} } }
    } else if (data.type === "ws-closed") {
      const set = wsCloseHandlers.get(data.connId);
      if (set) { for (const cb of set) { try { cb(data.reason); } catch (_) {} } }
      wsMsgHandlers.delete(data.connId);
      wsCloseHandlers.delete(data.connId);
    } else if (data.type === "slot-click") {
      const desc = slotDescriptors.get(data.slotId);
      if (desc && typeof desc.onClick === "function") {
        try { await desc.onClick(); } catch (_) {}
      }
    } else if (data.type === "slot-mount") {
      mountSlot(data.slotId, data.surface);
    } else if (data.type === "slot-unmount") {
      const u = slotUnmounts.get(data.slotId);
      if (typeof u === "function") { try { u(); } catch (_) {} }
      slotUnmounts.delete(data.slotId);
      slotUpdateListeners.delete(data.slotId);
      const root = document.getElementById("sandbox-root");
      if (root) root.innerHTML = "";
    } else if (data.type === "dispose") {
      if (typeof pluginCleanup === "function") { try { pluginCleanup(); } catch (_) {} }
      for (const u of slotUnmounts.values()) { if (typeof u === "function") { try { u(); } catch (_) {} } }
      for (const url of blobUrls) { try { URL.revokeObjectURL(url); } catch (_) {} }
      pendingRpc.clear();
    }
  });

  window.parent.postMessage({ __lunaSandboxReady: true }, "*");
})();
`;

// Pinned SHA-256 digest of SANDBOX_BOOTSTRAP_SCRIPT (must match src-tauri/tauri.conf.json CSP).
export const SANDBOX_BOOTSTRAP_SHA256 = "sha256-kap8dEDTto9DyNmX6GREIuzYzNeaxi0qOVZY1wnhlJ4=";

export const ISOLATED_GLOBALS_REGISTRY_SYMBOL = Symbol.for("lunampv.plugin.isolatedGlobals");

export function buildSandboxSrcdoc(scriptHash: string = SANDBOX_BOOTSTRAP_SHA256): string {
  const csp = [
    "default-src 'none'",
    `script-src '${scriptHash}' blob:`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="UTF-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
    "<style>html,body{margin:0;padding:0;background:transparent;color:inherit;font-family:-apple-system,BlinkMacSystemFont,sans-serif;}</style>",
    "</head>",
    "<body>",
    '<div id="sandbox-root"></div>',
    `<script>${SANDBOX_BOOTSTRAP_SCRIPT}</script>`,
    "</body>",
    "</html>",
  ].join("");
}

function generateChannelToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Creates a hardened Proxy wrapper around `globalThis` used for third-party plugins in
 * non-iframe test environments (jsdom). Any access to `__TAURI*` internals returns `undefined`,
 * and `eval` / `Function` are blocked.
 */
export function createIsolatedGlobalProxy(target: Record<string, unknown> = globalThis as Record<string, unknown>): Record<string, unknown> {
  const blockedEval = () => {
    throw new Error("eval is disabled inside the third-party plugin sandbox");
  };
  const blockedFunction = new Proxy(function () {}, {
    apply() {
      throw new Error("Function constructor is disabled inside the third-party plugin sandbox");
    },
    construct() {
      throw new Error("Function constructor is disabled inside the third-party plugin sandbox");
    },
  });

  const proxy: Record<string, unknown> = new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === ISOLATED_GLOBALS_REGISTRY_SYMBOL) {
        return undefined;
      }
      if (typeof prop === "string") {
        if (BLOCKED_GLOBAL_KEY_RE.test(prop)) {
          return undefined;
        }
        if (prop === "window" || prop === "self" || prop === "globalThis" || prop === "top" || prop === "parent" || prop === "frames") {
          return proxy;
        }
        if (prop === "eval") {
          return blockedEval;
        }
        if (prop === "Function") {
          return blockedFunction;
        }
      }
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value === "function") {
        return value.bind(obj);
      }
      return value;
    },
    has(obj, prop) {
      if (prop === ISOLATED_GLOBALS_REGISTRY_SYMBOL) {
        return false;
      }
      if (typeof prop === "string" && BLOCKED_GLOBAL_KEY_RE.test(prop)) {
        return false;
      }
      return Reflect.has(obj, prop);
    },
    set(obj, prop, value) {
      if (prop === ISOLATED_GLOBALS_REGISTRY_SYMBOL) {
        return false;
      }
      if (typeof prop === "string" && BLOCKED_GLOBAL_KEY_RE.test(prop)) {
        return false;
      }
      return Reflect.set(obj, prop, value);
    },
    getOwnPropertyDescriptor(obj, prop) {
      if (prop === ISOLATED_GLOBALS_REGISTRY_SYMBOL) {
        return undefined;
      }
      if (typeof prop === "string" && BLOCKED_GLOBAL_KEY_RE.test(prop)) {
        return undefined;
      }
      return Reflect.getOwnPropertyDescriptor(obj, prop);
    },
    ownKeys(obj) {
      return Reflect.ownKeys(obj).filter(
        (key) =>
          key !== ISOLATED_GLOBALS_REGISTRY_SYMBOL &&
          !(typeof key === "string" && BLOCKED_GLOBAL_KEY_RE.test(key))
      );
    },
  });
  return proxy;
}

export interface SandboxedPluginHostOptions {
  record: PluginRecord;
  ctx: LunaPluginContext;
  initialLocale: Locale;
  initialTheme: ResolvedTheme;
  initialTelemetry: MpvTelemetry;
  timeoutMs?: number;
}

interface SandboxRpcPayload {
  __lunaSandbox?: boolean;
  __lunaSandboxReady?: boolean;
  token?: string;
  type?: string;
  id?: number;
  method?: string;
  args?: unknown[];
  message?: string;
  tone?: ToastTone;
  slotId?: string;
  slotType?: PluginSlotType;
  descriptor?: {
    id: string;
    title: string;
    titleKey?: string;
    description?: string;
    descriptionKey?: string;
    icon?: string;
    badge?: string;
    active?: boolean;
    order?: number;
    hasOnClick?: boolean;
    hasMount?: boolean;
  };
  patch?: Partial<Pick<PluginSlotDescriptor, "title" | "description" | "badge" | "icon" | "active">>;
  status?: string | { text: string; active?: boolean } | null;
  badge?: string | undefined;
}

/**
 * Executes an untrusted third-party plugin inside an opaque-origin `<iframe sandbox="allow-scripts">`
 * communicating strictly over a nonce-authenticated `postMessage` RPC bridge.
 */
export class SandboxedPluginHost {
  public readonly iframe: HTMLIFrameElement;
  public readonly token: string;
  private readonly record: PluginRecord;
  private readonly ctx: LunaPluginContext;
  private readonly messageHandler: (event: MessageEvent) => void;
  private readonly slotUnregisters = new Map<string, () => void>();
  private readonly slotBadgeCallbacks = new Map<string, (badge: string | undefined) => void>();
  private readySent = false;
  private disposed = false;
  private resolveActivation: (() => void) | null = null;
  private rejectActivation: ((err: Error) => void) | null = null;
  private readonly initialLocale: Locale;
  private readonly initialTheme: ResolvedTheme;
  private readonly initialTelemetry: MpvTelemetry;

  constructor(options: SandboxedPluginHostOptions) {
    this.record = options.record;
    this.ctx = options.ctx;
    this.initialLocale = options.initialLocale;
    this.initialTheme = options.initialTheme;
    this.initialTelemetry = options.initialTelemetry;
    this.token = generateChannelToken();

    this.iframe = document.createElement("iframe");
    this.iframe.setAttribute("sandbox", "allow-scripts");
    this.iframe.setAttribute("data-luna-plugin-sandbox", options.record.id);
    this.iframe.setAttribute("aria-label", `${options.record.name} sandbox`);
    this.iframe.style.cssText =
      "position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;";
    this.iframe.srcdoc = buildSandboxSrcdoc();

    this.messageHandler = (event: MessageEvent) => {
      void this.handleMessageEvent(event);
    };
    window.addEventListener("message", this.messageHandler);
  }

  public start(timeoutMs = 10_000): Promise<void> {
    if (!this.iframe.isConnected && document.body) {
      document.body.appendChild(this.iframe);
    }
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.resolveActivation = null;
        this.rejectActivation = null;
        reject(new Error(`Sandboxed plugin "${this.record.id}" activation timed out`));
      }, timeoutMs);

      this.resolveActivation = () => {
        window.clearTimeout(timer);
        this.resolveActivation = null;
        this.rejectActivation = null;
        resolve();
      };
      this.rejectActivation = (err: Error) => {
        window.clearTimeout(timer);
        this.resolveActivation = null;
        this.rejectActivation = null;
        reject(err);
      };
    });
  }

  public postToSandbox(msg: Record<string, unknown>): void {
    if (this.disposed) return;
    this.iframe.contentWindow?.postMessage(
      { __lunaSandboxHost: true, token: this.token, ...msg },
      "*"
    );
  }

  public notifyLocale(locale: Locale): void {
    this.postToSandbox({ type: "locale", locale });
  }

  public notifyTheme(theme: ResolvedTheme): void {
    this.postToSandbox({ type: "theme", theme });
  }

  public notifyTelemetry(telemetry: MpvTelemetry): void {
    this.postToSandbox({ type: "telemetry", telemetry });
  }

  public notifyWsMessage(connId: string, payload: string): void {
    this.postToSandbox({ type: "ws-message", connId, payload });
  }

  public notifyWsClosed(connId: string, reason: string): void {
    this.postToSandbox({ type: "ws-closed", connId, reason });
  }

  /**
   * Processes a message coming from the sandboxed iframe. Exposed for unit testing of the
   * nonce authentication and capability-checked RPC bridge.
   */
  public async handleMessageEvent(event: Pick<MessageEvent, "source" | "data">): Promise<void> {
    if (this.disposed) return;
    const expectedWindow = this.iframe.contentWindow;
    if (expectedWindow && event.source !== expectedWindow) {
      return;
    }
    const data = event.data as SandboxRpcPayload | null;
    if (!data || typeof data !== "object") return;

    if (data.__lunaSandboxReady === true && !this.readySent) {
      this.readySent = true;
      this.postToSandbox({
        type: "init",
        pluginId: this.record.id,
        rootDir: this.record.root_dir,
        entry: this.record.entry || "index.js",
        declaredSlots: this.record.slots,
        moduleSources: this.record.module_sources ?? {},
        locales: this.record.locales ?? {},
        locale: this.initialLocale,
        theme: this.initialTheme,
        telemetry: this.initialTelemetry,
      });
      return;
    }

    if (data.__lunaSandbox !== true || data.token !== this.token) {
      return;
    }

    if (data.type === "activated") {
      this.resolveActivation?.();
      return;
    }
    if (data.type === "activation-error") {
      this.rejectActivation?.(new Error(data.message || "Sandboxed plugin failed to activate"));
      return;
    }

    if (data.type === "rpc-call" && typeof data.id === "number" && typeof data.method === "string") {
      try {
        const value = await this.dispatchRpc(data.method, Array.isArray(data.args) ? data.args : []);
        this.postToSandbox({ type: "rpc-result", id: data.id, ok: true, value });
      } catch (err) {
        this.postToSandbox({
          type: "rpc-result",
          id: data.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (data.type === "ui-toast" && typeof data.message === "string") {
      this.ctx.ui.showToast(data.message, data.tone);
    } else if (data.type === "ui-open-drawer" && typeof data.slotId === "string") {
      this.ctx.ui.openDrawerTab(data.slotId);
    } else if (data.type === "ui-close-drawer") {
      this.ctx.ui.closeDrawer();
    } else if (data.type === "ui-tray-status") {
      this.ctx.ui.setTrayStatus(data.status ?? null);
    } else if (data.type === "ui-register-slot" && data.slotType && data.descriptor) {
      const desc = data.descriptor;
      const slotDescriptor: PluginSlotDescriptor = {
        id: desc.id,
        title: desc.title,
        titleKey: desc.titleKey,
        description: desc.description,
        descriptionKey: desc.descriptionKey,
        icon: desc.icon,
        badge: desc.badge,
        active: desc.active,
        order: desc.order,
        onClick: desc.hasOnClick
          ? () => {
              this.postToSandbox({ type: "slot-click", slotId: desc.id });
            }
          : undefined,
        mount: desc.hasMount
          ? (container, api) => {
              this.slotBadgeCallbacks.set(desc.id, api.setBadge);
              this.iframe.style.cssText =
                "width:100%;min-height:180px;border:0;display:block;background:transparent;";
              container.appendChild(this.iframe);
              this.postToSandbox({
                type: "slot-mount",
                slotId: desc.id,
                surface: api.getSurface?.() ?? "cinema",
              });
              return () => {
                this.slotBadgeCallbacks.delete(desc.id);
                this.postToSandbox({ type: "slot-unmount", slotId: desc.id });
                this.iframe.style.cssText =
                  "position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;";
                if (document.body) {
                  document.body.appendChild(this.iframe);
                }
              };
            }
          : undefined,
      };
      const unreg = this.ctx.ui.registerSlot(data.slotType, slotDescriptor);
      this.slotUnregisters.set(desc.id, unreg);
    } else if (data.type === "ui-unregister-slot" && typeof data.slotId === "string") {
      const unreg = this.slotUnregisters.get(data.slotId);
      if (unreg) {
        unreg();
        this.slotUnregisters.delete(data.slotId);
      }
    } else if (data.type === "ui-update-slot" && typeof data.slotId === "string" && data.patch) {
      this.ctx.ui.updateSlot(data.slotId, data.patch);
    } else if (data.type === "ui-slot-badge" && typeof data.slotId === "string") {
      this.slotBadgeCallbacks.get(data.slotId)?.(data.badge);
    }
  }

  public async dispatchRpc(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "mpv.getTelemetry":
        return this.ctx.mpv.getTelemetry();
      case "mpv.command":
        return this.ctx.mpv.command(args[0] as string[]);
      case "mpv.setProperty":
        return this.ctx.mpv.setProperty(args[0] as string, args[1]);
      case "mpv.getProperty":
        return this.ctx.mpv.getProperty(args[0] as string);
      case "mpv.openFile":
        return this.ctx.mpv.openFile(args[0] as string, args[1] as number | undefined);
      case "mpv.openUrl":
        return this.ctx.mpv.openUrl(
          args[0] as string,
          args[1] as Record<string, string> | undefined,
          args[2] as string | undefined,
          args[3] as string | undefined,
          args[4] as string | { sourceUrl?: string; startTime?: number; title?: string } | undefined
        );
      case "mpv.openMedia":
        if (this.ctx.mpv.openMedia) {
          return this.ctx.mpv.openMedia(
            args[0] as string,
            args[1] as { startTime?: number; title?: string } | undefined
          );
        }
        return undefined;
      case "mpv.runBenchmark":
        return this.ctx.mpv.runBenchmark(args[0] as number | undefined);
      case "storage.get":
        return this.ctx.storage.get(args[0] as string);
      case "storage.set":
        return this.ctx.storage.set(args[0] as string, args[1]);
      case "keychain.get":
        return this.ctx.keychain.get(args[0] as string);
      case "keychain.set":
        return this.ctx.keychain.set(args[0] as string, args[1] as string);
      case "keychain.delete":
        return this.ctx.keychain.delete(args[0] as string);
      case "subprocess.run":
        return this.ctx.subprocess.run(
          args[0] as string,
          args[1] as string[],
          args[2] as number | undefined
        );
      case "httpShare.start":
        return this.ctx.httpShare.start(args[0] as string, args[1] as string | undefined);
      case "httpShare.stop":
        return this.ctx.httpShare.stop(args[0] as string);
      case "capture.listSources":
        return this.ctx.capture ? this.ctx.capture.listSources() : [];
      case "capture.startLive":
        if (!this.ctx.capture) {
          throw new Error("Screen capture API is unavailable");
        }
        return this.ctx.capture.startLive(
          args[0] as Parameters<NonNullable<LunaPluginContext["capture"]>["startLive"]>[0]
        );
      case "capture.stopLive":
        return this.ctx.capture
          ? this.ctx.capture.stopLive(args[0] as string | undefined)
          : false;
      case "capture.getStatus":
        return this.ctx.capture ? this.ctx.capture.getStatus() : null;
      case "ws.connect": {
        const connId = await this.ctx.ws.connect(
          args[0] as string,
          args[1] as string | undefined
        );
        this.ctx.ws.onMessage(connId, (payload) => this.notifyWsMessage(connId, payload));
        this.ctx.ws.onClose(connId, (reason) => this.notifyWsClosed(connId, reason));
        return connId;
      }
      case "ws.send":
        return this.ctx.ws.send(args[0] as string, args[1] as string);
      case "ws.close":
        return this.ctx.ws.close(args[0] as string);
      case "httpFetch.request":
        return this.ctx.httpFetch.request(
          args[0] as Parameters<LunaPluginContext["httpFetch"]["request"]>[0]
        );
      case "fs.listLocalFiles":
        return this.ctx.fs.listLocalFiles(
          args[0] as string,
          args[1] as string[] | undefined
        );
      default:
        throw new Error(`Unsupported plugin sandbox RPC method: ${method}`);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.postToSandbox({ type: "dispose" });
    this.disposed = true;
    window.removeEventListener("message", this.messageHandler);
    for (const unreg of this.slotUnregisters.values()) {
      try {
        unreg();
      } catch {
        // Ignore teardown errors
      }
    }
    this.slotUnregisters.clear();
    this.slotBadgeCallbacks.clear();
    if (this.iframe.parentNode) {
      this.iframe.parentNode.removeChild(this.iframe);
    }
  }
}
