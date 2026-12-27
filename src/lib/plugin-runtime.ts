import { EMPTY_TELEMETRY, ipc } from "./ipc";
import { translateKey } from "./i18n";
import {
  ISOLATED_GLOBALS_REGISTRY_SYMBOL,
  SandboxedPluginHost,
  createIsolatedGlobalProxy,
} from "./plugin-sandbox";
import type {
  HistoryEntry,
  Locale,
  MpvTelemetry,
  PluginCapability,
  PluginRecord,
  PluginSlotType,
  PluginWsClosedEvent,
  PluginWsMessageEvent,
  ResolvedTheme,
} from "../types/ipc";
import type {
  LunaPluginContext,
  PluginActiveSession,
  PluginModuleExports,
  PluginSlotDescriptor,
  PluginTrayStatus,
  PluginUrlOpenOptions,
  PluginUrlResolverHandler,
  RegisteredPluginSlot,
  ToastTone,
} from "../types/plugin";

export interface PluginMediaOpenedMeta {
  streamPath?: string;
  sourceUrl?: string;
  title?: string;
}

export interface PluginRuntimeHostCallbacks {
  onShowToast: (message: string, tone: ToastTone) => void;
  onOpenDrawerTab: (slotId: string) => void;
  onCloseDrawer: () => void;
  onOpenWorkspace?: (slotId: string) => void;
  onCloseWorkspace?: () => void;
  onMediaOpened?: (meta?: PluginMediaOpenedMeta) => void;
  onOpenMedia?: (url: string, options?: { startTime?: number; title?: string }) => Promise<void>;
  onOpenLocalFile?: (path: string, startTime?: number) => Promise<void>;
  onPickMediaFile?: () => Promise<string | null>;
  onGetRecentHistory?: () => Promise<HistoryEntry[]>;
  getCanonicalSourceUrl?: () => string | null;
}

interface LoadedPluginHandle {
  record: PluginRecord;
  cleanup: (() => void) | null;
  sandbox: SandboxedPluginHost | null;
  isolatedProxyKey: string | null;
  blobUrls: string[];
  slotIds: Set<string>;
  wsConnections: Set<string>;
  urlResolvers: Set<PluginUrlResolverHandler>;
}

const RELATIVE_SPECIFIER_RE =
  /((?:import|export)\s+(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*)(["'])(\.\.?\/[^"']+)\2/g;

export function resolveRelativeModulePath(fromPath: string, specifier: string): string {
  const cleanFrom = fromPath.replace(/\\/g, "/");
  const baseParts = cleanFrom.split("/").slice(0, -1);
  const specParts = specifier.replace(/\\/g, "/").split("/");
  const stack = [...baseParts];
  for (const part of specParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

function encodeBase64Utf8(source: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(source, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(source);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function isNodeTestEnvironment(): boolean {
  return (
    typeof process !== "undefined" &&
    Boolean(process.env?.VITEST || process.env?.NODE_ENV === "test")
  );
}

let isolatedProxySeq = 0;

function getIsolatedGlobalsRegistry(): Map<string, Record<string, unknown>> {
  const hostGlobal = globalThis as Record<PropertyKey, unknown>;
  let map = hostGlobal[ISOLATED_GLOBALS_REGISTRY_SYMBOL] as
    | Map<string, Record<string, unknown>>
    | undefined;
  if (!map) {
    map = new Map<string, Record<string, unknown>>();
    Object.defineProperty(hostGlobal, ISOLATED_GLOBALS_REGISTRY_SYMBOL, {
      value: map,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  return map;
}

export async function importPluginModuleGraph(
  moduleSources: Record<string, string>,
  entry: string,
  options?: { isolateGlobals?: boolean }
): Promise<{ exports: PluginModuleExports; blobUrls: string[]; isolatedProxyKey: string | null }> {
  const normalizedSources: Record<string, string> = {};
  for (const [key, val] of Object.entries(moduleSources)) {
    normalizedSources[key.replace(/\\/g, "/").replace(/^\.\//, "")] = val;
  }
  const entryKey = entry.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!(entryKey in normalizedSources)) {
    throw new Error(`Plugin entry module "${entryKey}" not found in module_sources`);
  }

  const useBlob =
    !isNodeTestEnvironment() &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function";

  const resolvedUrlCache = new Map<string, string>();
  const visiting = new Set<string>();
  const blobUrls: string[] = [];

  let isolatedProxyKey: string | null = null;
  let isolationPreamble = "";
  if (options?.isolateGlobals) {
    isolatedProxySeq += 1;
    isolatedProxyKey = `iso-${isolatedProxySeq}-${Math.random().toString(16).slice(2)}`;
    getIsolatedGlobalsRegistry().set(isolatedProxyKey, createIsolatedGlobalProxy());
    const helperCode = `export const __luna_g = globalThis[Symbol.for("lunampv.plugin.isolatedGlobals")].get(${JSON.stringify(
      isolatedProxyKey
    )});`;
    let helperUrl: string;
    if (useBlob) {
      helperUrl = URL.createObjectURL(
        new Blob([helperCode], { type: "text/javascript;charset=utf-8" })
      );
      blobUrls.push(helperUrl);
    } else {
      helperUrl = `data:text/javascript;base64,${encodeBase64Utf8(helperCode)}`;
    }
    isolationPreamble =
      `import { __luna_g as __luna_iso_g } from ${JSON.stringify(helperUrl)};\n` +
      `const window = __luna_iso_g, globalThis = __luna_iso_g, self = __luna_iso_g, top = __luna_iso_g, parent = __luna_iso_g, frames = __luna_iso_g, Function = __luna_iso_g.Function;\n`;
  }

  const buildModuleUrl = (relPath: string): string => {
    const cached = resolvedUrlCache.get(relPath);
    if (cached) return cached;
    if (visiting.has(relPath)) {
      throw new Error(`Circular plugin ES module import detected: ${relPath}`);
    }
    const raw = normalizedSources[relPath];
    if (raw === undefined) {
      throw new Error(`Missing plugin module "${relPath}"`);
    }
    visiting.add(relPath);
    const rewrittenBody = raw.replace(
      RELATIVE_SPECIFIER_RE,
      (full, prefix: string, quote: string, spec: string) => {
        const target = resolveRelativeModulePath(relPath, spec);
        if (!(target in normalizedSources)) {
          return full;
        }
        const targetUrl = buildModuleUrl(target);
        return `${prefix}${quote}${targetUrl}${quote}`;
      }
    );
    visiting.delete(relPath);
    const rewritten = isolationPreamble ? `${isolationPreamble}${rewrittenBody}` : rewrittenBody;

    let url: string;
    if (useBlob) {
      const blob = new Blob([rewritten], { type: "text/javascript;charset=utf-8" });
      url = URL.createObjectURL(blob);
      blobUrls.push(url);
    } else {
      url = `data:text/javascript;base64,${encodeBase64Utf8(rewritten)}`;
    }
    resolvedUrlCache.set(relPath, url);
    return url;
  };

  const entryUrl = buildModuleUrl(entryKey);
  const mod = (await import(/* @vite-ignore */ entryUrl)) as PluginModuleExports;
  return { exports: mod, blobUrls, isolatedProxyKey };
}

export class PluginRuntime {
  private locale: Locale = "en";
  private theme: ResolvedTheme = "dark";
  private telemetry: MpvTelemetry = { ...EMPTY_TELEMETRY };
  private callbacks: PluginRuntimeHostCallbacks;

  private loaded = new Map<string, LoadedPluginHandle>();
  private slots = new Map<string, RegisteredPluginSlot>();
  private trayStatuses = new Map<string, PluginTrayStatus>();
  private activeSessions = new Map<string, PluginActiveSession>();
  private errors = new Map<string, string>();

  private localeListeners = new Set<(locale: Locale) => void>();
  private themeListeners = new Set<(theme: ResolvedTheme) => void>();
  private telemetryListeners = new Set<(telemetry: MpvTelemetry) => void>();
  private stateListeners = new Set<() => void>();

  private wsMessageHandlers = new Map<string, Set<(payload: string) => void>>();
  private wsCloseHandlers = new Map<string, Set<(reason: string) => void>>();
  private urlResolvers = new Set<PluginUrlResolverHandler>();
  private wsCounter = 0;

  constructor(callbacks: PluginRuntimeHostCallbacks) {
    this.callbacks = callbacks;
  }

  public updateCallbacks(callbacks: PluginRuntimeHostCallbacks): void {
    this.callbacks = callbacks;
  }

  public subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      try {
        listener();
      } catch {
        // Keep runtime resilient to UI listener errors
      }
    }
  }

  public setLocale(next: Locale): void {
    if (this.locale === next) return;
    this.locale = next;
    for (const cb of this.localeListeners) {
      try {
        cb(next);
      } catch {
        // Isolate plugin locale callback failures
      }
    }
    for (const handle of this.loaded.values()) {
      handle.sandbox?.notifyLocale(next);
    }
    this.notifyState();
  }

  public setTheme(next: ResolvedTheme): void {
    if (this.theme === next) return;
    this.theme = next;
    for (const cb of this.themeListeners) {
      try {
        cb(next);
      } catch {
        // Isolate plugin theme callback failures
      }
    }
    for (const handle of this.loaded.values()) {
      handle.sandbox?.notifyTheme(next);
    }
    this.notifyState();
  }

  public publishTelemetry(next: MpvTelemetry): void {
    this.telemetry = next;
    for (const cb of this.telemetryListeners) {
      try {
        cb(next);
      } catch {
        // Isolate plugin telemetry listener failures
      }
    }
    for (const handle of this.loaded.values()) {
      handle.sandbox?.notifyTelemetry(next);
    }
  }

  public handleWsMessage(event: PluginWsMessageEvent): void {
    const key = `${event.plugin_id}:${event.conn_id}`;
    const handlers = this.wsMessageHandlers.get(key);
    if (!handlers) return;
    const text = event.data ?? event.payload ?? "";
    for (const cb of handlers) {
      try {
        cb(text);
      } catch {
        // Isolate plugin WS callback failures
      }
    }
  }

  public handleWsClosed(event: PluginWsClosedEvent): void {
    const key = `${event.plugin_id}:${event.conn_id}`;
    const handlers = this.wsCloseHandlers.get(key);
    if (handlers) {
      for (const cb of handlers) {
        try {
          cb(event.reason || "closed");
        } catch {
          // Isolate plugin WS callback failures
        }
      }
    }
    this.wsMessageHandlers.delete(key);
    this.wsCloseHandlers.delete(key);
    const handle = this.loaded.get(event.plugin_id);
    handle?.wsConnections.delete(event.conn_id);
  }

  public getSlots(slotType: PluginSlotType): RegisteredPluginSlot[] {
    const out: RegisteredPluginSlot[] = [];
    for (const slot of this.slots.values()) {
      if (slot.slotType === slotType) {
        out.push(slot);
      }
    }
    out.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));
    return out;
  }

  public getSlotById(slotId: string): RegisteredPluginSlot | undefined {
    return this.slots.get(slotId);
  }

  public getActiveTrayStatus(): string | null {
    return this.getActiveTrayStatusInfo()?.text ?? null;
  }

  public getActiveSessions(): PluginActiveSession[] {
    return Array.from(this.activeSessions.values());
  }

  public getActiveSessionForPlugin(pluginId: string): PluginActiveSession | null {
    return this.activeSessions.get(pluginId) ?? null;
  }

  public getPrimaryActiveSession(): PluginActiveSession | null {
    const first = this.activeSessions.values().next();
    return first.done ? null : first.value;
  }

  public getActiveTrayStatusInfo(): { text: string; icon?: string } | null {
    const items = Array.from(this.trayStatuses.values()).filter((s) => s.text.trim().length > 0);
    if (items.length === 0) return null;
    const primary = items[0];
    const icon = primary.icon ?? this.resolvePluginIcon(primary.pluginId);
    return {
      text: items.map((s) => s.text).join(" | "),
      icon,
    };
  }

  private resolvePluginIcon(pluginId: string): string | undefined {
    const priority: PluginSlotType[] = [
      "toolbar-action",
      "inspector-tab",
      "empty-state-action",
      "settings-tab",
    ];
    for (const slotType of priority) {
      for (const slot of this.slots.values()) {
        if (slot.pluginId === pluginId && slot.slotType === slotType && slot.icon) {
          return slot.icon;
        }
      }
    }
    return undefined;
  }

  public getPluginError(pluginId: string): string | undefined {
    return this.errors.get(pluginId);
  }

  public isLoaded(pluginId: string): boolean {
    return this.loaded.has(pluginId);
  }

  public async syncPlugins(plugins: PluginRecord[]): Promise<void> {
    const enabledIds = new Set(plugins.filter((p) => p.enabled).map((p) => p.id));

    // Unload plugins that were disabled or removed
    for (const id of Array.from(this.loaded.keys())) {
      if (!enabledIds.has(id)) {
        this.unloadPlugin(id);
      }
    }

    // Load newly enabled plugins
    for (const record of plugins) {
      if (!record.enabled) continue;
      if (this.loaded.has(record.id)) continue;
      await this.loadPlugin(record);
    }

    this.notifyState();
  }

  public async tryResolveUrl(
    url: string,
    options?: { startTime?: number }
  ): Promise<boolean> {
    for (const handler of Array.from(this.urlResolvers)) {
      try {
        const handled = await handler(url, options);
        if (handled) return true;
      } catch {
        // Isolate plugin URL resolver failure so fallback playback still works
      }
    }
    return false;
  }

  public async loadPlugin(record: PluginRecord): Promise<void> {
    this.errors.delete(record.id);
    const sources = record.module_sources;
    if (!sources || Object.keys(sources).length === 0) {
      this.errors.set(record.id, `No JavaScript source bundled for plugin "${record.id}"`);
      this.notifyState();
      return;
    }

    const slotIds = new Set<string>();
    const wsConnections = new Set<string>();
    const pluginUrlResolvers = new Set<PluginUrlResolverHandler>();
    const pluginLocales = record.locales ?? {};

    const translate = (key: string, vars?: Record<string, string | number>): string => {
      return translateKey(this.locale, key, vars, pluginLocales);
    };

    const ctx = this.createFrozenContext(
      record,
      translate,
      slotIds,
      wsConnections,
      pluginUrlResolvers
    );

    let blobUrls: string[] = [];
    let sandbox: SandboxedPluginHost | null = null;
    let isolatedProxyKey: string | null = null;
    const useIframeSandbox =
      !record.builtin &&
      !isNodeTestEnvironment() &&
      typeof document !== "undefined" &&
      typeof window !== "undefined";

    try {
      if (useIframeSandbox) {
        sandbox = new SandboxedPluginHost({
          record,
          ctx,
          initialLocale: this.locale,
          initialTheme: this.theme,
          initialTelemetry: this.telemetry,
        });
        await sandbox.start();
        this.loaded.set(record.id, {
          record,
          cleanup: null,
          sandbox,
          isolatedProxyKey: null,
          blobUrls: [],
          slotIds,
          wsConnections,
          urlResolvers: pluginUrlResolvers,
        });
      } else {
        const loadedMod = await importPluginModuleGraph(sources, record.entry || "index.js", {
          isolateGlobals: !record.builtin,
        });
        blobUrls = loadedMod.blobUrls;
        isolatedProxyKey = loadedMod.isolatedProxyKey;
        const activateFn = loadedMod.exports.activate ?? loadedMod.exports.default;
        if (typeof activateFn !== "function") {
          throw new Error(`Plugin "${record.id}" must export an activate(ctx) function`);
        }
        const maybeCleanup = await activateFn(ctx);
        this.loaded.set(record.id, {
          record,
          cleanup: typeof maybeCleanup === "function" ? maybeCleanup : null,
          sandbox: null,
          isolatedProxyKey,
          blobUrls,
          slotIds,
          wsConnections,
          urlResolvers: pluginUrlResolvers,
        });
      }
    } catch (err) {
      if (sandbox) {
        sandbox.dispose();
      }
      if (isolatedProxyKey) {
        getIsolatedGlobalsRegistry().delete(isolatedProxyKey);
      }
      // Cleanup partial registrations if activation threw
      for (const id of slotIds) {
        this.slots.delete(id);
      }
      for (const resolver of pluginUrlResolvers) {
        this.urlResolvers.delete(resolver);
      }
      for (const url of blobUrls) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      }
      this.trayStatuses.delete(record.id);
      this.activeSessions.delete(record.id);
      const msg = err instanceof Error ? err.message : String(err);
      this.errors.set(record.id, msg);
    }
    this.notifyState();
  }

  public unloadPlugin(pluginId: string): void {
    const handle = this.loaded.get(pluginId);
    if (!handle) return;
    if (handle.sandbox) {
      try {
        handle.sandbox.dispose();
      } catch {
        // Isolate sandbox teardown errors
      }
    }
    if (handle.isolatedProxyKey) {
      getIsolatedGlobalsRegistry().delete(handle.isolatedProxyKey);
    }
    if (handle.cleanup) {
      try {
        handle.cleanup();
      } catch {
        // Isolate cleanup errors
      }
    }
    for (const slotId of handle.slotIds) {
      this.slots.delete(slotId);
    }
    for (const resolver of handle.urlResolvers) {
      this.urlResolvers.delete(resolver);
    }
    for (const connId of handle.wsConnections) {
      const key = `${pluginId}:${connId}`;
      this.wsMessageHandlers.delete(key);
      this.wsCloseHandlers.delete(key);
      void ipc.pluginWsClose(pluginId, connId).catch(() => {});
    }
    void ipc.pluginCaptureStopLive(pluginId).catch(() => {});
    for (const url of handle.blobUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors
      }
    }
    this.trayStatuses.delete(pluginId);
    this.activeSessions.delete(pluginId);
    this.loaded.delete(pluginId);
    this.notifyState();
  }

  public disposeAll(): void {
    for (const id of Array.from(this.loaded.keys())) {
      this.unloadPlugin(id);
    }
    this.localeListeners.clear();
    this.themeListeners.clear();
    this.telemetryListeners.clear();
    this.urlResolvers.clear();
  }

  private createFrozenContext(
    record: PluginRecord,
    translate: (key: string, vars?: Record<string, string | number>) => string,
    slotIds: Set<string>,
    wsConnections: Set<string>,
    pluginUrlResolvers: Set<PluginUrlResolverHandler>
  ): LunaPluginContext {
    const pluginId = record.id;
    const runtime = this;
    const grantedCaps = new Set<PluginCapability>(record.granted_capabilities);
    const requireCapability = (cap: PluginCapability): void => {
      if (!grantedCaps.has(cap)) {
        throw new Error(
          `Permission denied: plugin "${pluginId}" is missing capability "${cap}"`
        );
      }
    };

    const mpvApi = Object.freeze({
      getTelemetry: async () => {
        requireCapability("mpv");
        return ipc.mpvGetTelemetry();
      },
      getCachedTelemetry: () => {
        requireCapability("mpv");
        return {
          ...runtime.telemetry,
        };
      },
      subscribeTelemetry: (cb: (telemetry: MpvTelemetry) => void) => {
        requireCapability("mpv");
        runtime.telemetryListeners.add(cb);
        return () => {
          runtime.telemetryListeners.delete(cb);
        };
      },
      command: async (args: string[]) => {
        requireCapability("mpv");
        return ipc.mpvCommand(args);
      },
      setProperty: async (name: string, value: unknown) => {
        requireCapability("mpv");
        return ipc.mpvSetProperty(name, value);
      },
      getProperty: async <T = unknown>(name: string) => {
        requireCapability("mpv");
        return ipc.mpvGetProperty<T>(name);
      },
      openFile: async (path: string, startTime?: number) => {
        requireCapability("mpv");
        await ipc.mpvOpenFile(path, startTime);
        runtime.callbacks.onMediaOpened?.({ streamPath: path });
      },
      openUrl: async (
        url: string,
        headers?: Record<string, string>,
        audioUrl?: string,
        title?: string,
        options?: string | PluginUrlOpenOptions
      ) => {
        requireCapability("mpv");
        const parsedOpts: PluginUrlOpenOptions =
          typeof options === "string" ? { sourceUrl: options } : options ?? {};
        await ipc.mpvOpenUrl(url, headers, audioUrl, title, parsedOpts.startTime ?? null);
        runtime.callbacks.onMediaOpened?.({
          streamPath: url,
          sourceUrl: parsedOpts.sourceUrl,
          title: title ?? parsedOpts.title,
        });
      },
      openMedia: async (url: string, options?: { startTime?: number; title?: string }) => {
        requireCapability("mpv");
        if (runtime.callbacks.onOpenMedia) {
          await runtime.callbacks.onOpenMedia(url, options);
          return;
        }
        const handled = await runtime.tryResolveUrl(url, { startTime: options?.startTime });
        if (handled) return;
        await ipc.mpvOpenUrl(url, undefined, undefined, options?.title, options?.startTime ?? null);
        runtime.callbacks.onMediaOpened?.({
          streamPath: url,
          sourceUrl: url,
          title: options?.title,
        });
      },
      openLocalFile: async (path: string, startTime?: number) => {
        requireCapability("mpv");
        if (runtime.callbacks.onOpenLocalFile) {
          await runtime.callbacks.onOpenLocalFile(path, startTime);
          return;
        }
        await ipc.mpvOpenFile(path, startTime);
        runtime.callbacks.onMediaOpened?.({ streamPath: path });
      },
      pickMediaFile: async () => {
        requireCapability("mpv");
        if (runtime.callbacks.onPickMediaFile) {
          return runtime.callbacks.onPickMediaFile();
        }
        return ipc.appPickMediaFile();
      },
      getRecentHistory: async () => {
        requireCapability("mpv");
        if (runtime.callbacks.onGetRecentHistory) {
          return runtime.callbacks.onGetRecentHistory();
        }
        return ipc.historyList();
      },
      getCanonicalSourceUrl: () => {
        requireCapability("mpv");
        if (runtime.callbacks.getCanonicalSourceUrl) {
          return runtime.callbacks.getCanonicalSourceUrl();
        }
        const currentPath = runtime.telemetry.path || "";
        return /^https?:\/\//i.test(currentPath) ? currentPath : null;
      },
      registerUrlResolver: (handler: PluginUrlResolverHandler) => {
        requireCapability("mpv");
        runtime.urlResolvers.add(handler);
        pluginUrlResolvers.add(handler);
        return () => {
          runtime.urlResolvers.delete(handler);
          pluginUrlResolvers.delete(handler);
        };
      },
      runBenchmark: async (durationSecs = 15) => {
        requireCapability("mpv");
        return ipc.mpvRunBenchmark(durationSecs);
      },
    });

    const storageApi = Object.freeze({
      get: async <T = unknown>(key: string) => {
        requireCapability("storage");
        return ipc.pluginStorageGet<T>(pluginId, key);
      },
      set: async (key: string, value: unknown) => {
        requireCapability("storage");
        return ipc.pluginStorageSet(pluginId, key, value);
      },
    });

    const keychainApi = Object.freeze({
      get: async (account: string) => {
        requireCapability("keychain");
        return ipc.pluginKeychainGet(pluginId, account);
      },
      set: async (account: string, secret: string) => {
        requireCapability("keychain");
        return ipc.pluginKeychainSet(pluginId, account, secret);
      },
      delete: async (account: string) => {
        requireCapability("keychain");
        return ipc.pluginKeychainDelete(pluginId, account);
      },
    });

    const subprocessApi = Object.freeze({
      run: async (program: string, args: string[], timeoutMs?: number) => {
        requireCapability("subprocess");
        return ipc.pluginSubprocessRun(pluginId, program, args, timeoutMs);
      },
    });

    const httpShareApi = Object.freeze({
      start: async (filePath: string, bindAddr?: string) => {
        requireCapability("http-range-share");
        return ipc.pluginHttpShareStart(pluginId, filePath, bindAddr);
      },
      stop: async (shareId: string) => {
        requireCapability("http-range-share");
        return ipc.pluginHttpShareStop(pluginId, shareId);
      },
    });

    const captureApi = Object.freeze({
      listSources: async () => {
        requireCapability("screen-capture");
        return ipc.pluginCaptureListSources(pluginId);
      },
      startLive: async (config: Parameters<typeof ipc.pluginCaptureStartLive>[1]) => {
        requireCapability("screen-capture");
        return ipc.pluginCaptureStartLive(pluginId, config);
      },
      stopLive: async (shareId?: string) => {
        requireCapability("screen-capture");
        return ipc.pluginCaptureStopLive(pluginId, shareId);
      },
      getStatus: async () => {
        requireCapability("screen-capture");
        return ipc.pluginCaptureStatus(pluginId);
      },
    });

    const wsApi = Object.freeze({
      connect: async (urlOrConnId: string, maybeUrl?: string): Promise<string> => {
        requireCapability("ws");
        let connId: string;
        let url: string;
        if (typeof maybeUrl === "string") {
          connId = urlOrConnId;
          url = maybeUrl;
        } else {
          runtime.wsCounter += 1;
          connId = `ws-${pluginId}-${runtime.wsCounter}`;
          url = urlOrConnId;
        }
        wsConnections.add(connId);
        await ipc.pluginWsConnect(pluginId, connId, url);
        return connId;
      },
      send: async (connId: string, payload: string) => {
        requireCapability("ws");
        return ipc.pluginWsSend(pluginId, connId, payload);
      },
      close: async (connId: string) => {
        requireCapability("ws");
        wsConnections.delete(connId);
        const key = `${pluginId}:${connId}`;
        runtime.wsMessageHandlers.delete(key);
        runtime.wsCloseHandlers.delete(key);
        await ipc.pluginWsClose(pluginId, connId);
      },
      onMessage: (connId: string, cb: (payload: string) => void) => {
        requireCapability("ws");
        const key = `${pluginId}:${connId}`;
        const set = runtime.wsMessageHandlers.get(key) ?? new Set();
        set.add(cb);
        runtime.wsMessageHandlers.set(key, set);
        return () => {
          set.delete(cb);
          if (set.size === 0) runtime.wsMessageHandlers.delete(key);
        };
      },
      onClose: (connId: string, cb: (reason: string) => void) => {
        requireCapability("ws");
        const key = `${pluginId}:${connId}`;
        const set = runtime.wsCloseHandlers.get(key) ?? new Set();
        set.add(cb);
        runtime.wsCloseHandlers.set(key, set);
        return () => {
          set.delete(cb);
          if (set.size === 0) runtime.wsCloseHandlers.delete(key);
        };
      },
    });

    const httpFetchApi = Object.freeze({
      request: async (req: Parameters<typeof ipc.pluginHttpFetch>[1]) => {
        requireCapability("http-fetch");
        return ipc.pluginHttpFetch(pluginId, req);
      },
    });

    const fsApi = Object.freeze({
      listLocalFiles: async (dir: string, extensions?: string[]) => {
        requireCapability("fs-read-shaders");
        return ipc.pluginListLocalFiles(pluginId, dir, extensions);
      },
    });

    const uiApi = Object.freeze({
      showToast: (message: string, tone: ToastTone = "info") => {
        runtime.callbacks.onShowToast(message, tone === "error" ? "danger" : tone);
      },
      openDrawerTab: (slotId: string) => {
        runtime.callbacks.onOpenDrawerTab(slotId);
      },
      closeDrawer: () => {
        runtime.callbacks.onCloseDrawer();
      },
      openWorkspace: (slotId: string) => {
        if (runtime.callbacks.onOpenWorkspace) {
          runtime.callbacks.onOpenWorkspace(slotId);
        } else {
          runtime.callbacks.onOpenDrawerTab(slotId);
        }
      },
      closeWorkspace: () => {
        runtime.callbacks.onCloseWorkspace?.();
      },
      setActiveSession: (session: Omit<PluginActiveSession, "pluginId"> | null) => {
        if (!session || !session.slotId.trim()) {
          runtime.activeSessions.delete(pluginId);
        } else {
          runtime.activeSessions.set(pluginId, {
            pluginId,
            slotId: session.slotId,
            title: session.title,
            detail: session.detail,
            icon: session.icon ?? runtime.resolvePluginIcon(pluginId),
            active: session.active ?? true,
          });
        }
        runtime.notifyState();
      },
      setTrayStatus: (status: string | { text: string; active?: boolean } | null) => {
        const text = typeof status === "string" ? status : status?.text ?? "";
        const active = typeof status === "string" ? true : status?.active;
        if (!text.trim()) {
          runtime.trayStatuses.delete(pluginId);
        } else {
          runtime.trayStatuses.set(pluginId, {
            pluginId,
            text,
            active,
          });
        }
        runtime.notifyState();
      },
      registerSlot: (slotType: PluginSlotType, descriptor: PluginSlotDescriptor) => {
        if (!record.slots.includes(slotType)) {
          throw new Error(
            `Plugin "${pluginId}" attempted to register undeclared slot "${slotType}"`
          );
        }
        const registered: RegisteredPluginSlot = {
          ...descriptor,
          pluginId,
          slotType,
          translate,
        };
        runtime.slots.set(descriptor.id, registered);
        slotIds.add(descriptor.id);
        runtime.notifyState();
        return () => {
          runtime.slots.delete(descriptor.id);
          slotIds.delete(descriptor.id);
          runtime.notifyState();
        };
      },
      updateSlot: (
        slotId: string,
        patch: Partial<
          Pick<PluginSlotDescriptor, "title" | "description" | "badge" | "icon" | "active">
        >
      ) => {
        const existing = runtime.slots.get(slotId);
        if (!existing || existing.pluginId !== pluginId) return;
        const next: RegisteredPluginSlot = { ...existing, ...patch };
        if (patch.title !== undefined) {
          next.titleKey = undefined;
        }
        if (patch.description !== undefined) {
          next.descriptionKey = undefined;
        }
        runtime.slots.set(slotId, next);
        runtime.notifyState();
      },
    });

    const ctx: LunaPluginContext = {
      pluginId,
      rootDir: record.root_dir,
      get locale() {
        return runtime.locale;
      },
      get theme() {
        return runtime.theme;
      },
      t: translate,
      onLocaleChange: (cb) => {
        runtime.localeListeners.add(cb);
        return () => {
          runtime.localeListeners.delete(cb);
        };
      },
      onThemeChange: (cb) => {
        runtime.themeListeners.add(cb);
        return () => {
          runtime.themeListeners.delete(cb);
        };
      },
      mpv: mpvApi,
      storage: storageApi,
      keychain: keychainApi,
      subprocess: subprocessApi,
      httpShare: httpShareApi,
      capture: captureApi,
      ws: wsApi,
      httpFetch: httpFetchApi,
      fs: fsApi,
      ui: uiApi,
    };

    return Object.freeze(ctx);
  }
}
