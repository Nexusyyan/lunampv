import type {
  BenchmarkReport,
  CaptureSource,
  HistoryEntry,
  HttpFetchRequest,
  HttpFetchResponse,
  HttpShareInfo,
  LiveShareConfig,
  LiveShareStatus,
  LocalFileEntry,
  Locale,
  MpvTelemetry,
  PluginSlotType,
  ResolvedTheme,
  SubprocessOutput,
} from "./ipc";

export type ToastTone = "info" | "success" | "warning" | "danger" | "error";

export type PluginMountSurface = "cinema" | "dialog" | "settings" | "workspace";

export interface PluginActiveSession {
  pluginId: string;
  slotId: string;
  title: string;
  detail?: string;
  icon?: string;
  active?: boolean;
}

export interface PluginUrlOpenOptions {
  sourceUrl?: string;
  startTime?: number;
  title?: string;
}

export type PluginUrlResolverHandler = (
  url: string,
  options?: { startTime?: number }
) => boolean | Promise<boolean>;

export interface PluginSlotMountApi {
  getLocale: () => Locale;
  getTheme: () => ResolvedTheme;
  getSurface?: () => PluginMountSurface;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdate: (
    cb: (state: { locale: Locale; theme: ResolvedTheme; surface?: PluginMountSurface }) => void
  ) => () => void;
  setBadge: (badge: string | undefined) => void;
}

export interface PluginSlotDescriptor {
  id: string;
  title: string;
  titleKey?: string;
  description?: string;
  descriptionKey?: string;
  icon?: string;
  badge?: string;
  active?: boolean;
  order?: number;
  onClick?: () => void | Promise<void>;
  mount?: (container: HTMLElement, api: PluginSlotMountApi) => void | (() => void);
}

export interface RegisteredPluginSlot extends PluginSlotDescriptor {
  pluginId: string;
  slotType: PluginSlotType;
  translate: (key: string, vars?: Record<string, string | number>) => string;
}

export interface PluginTrayStatus {
  pluginId: string;
  text: string;
  active?: boolean;
  icon?: string;
}

export interface LunaPluginContext {
  readonly pluginId: string;
  readonly rootDir: string;
  readonly locale: Locale;
  readonly theme: ResolvedTheme;
  t(key: string, vars?: Record<string, string | number>): string;
  onLocaleChange(cb: (locale: Locale) => void): () => void;
  onThemeChange(cb: (theme: ResolvedTheme) => void): () => void;
  readonly mpv: {
    getTelemetry(): Promise<MpvTelemetry>;
    getCachedTelemetry(): MpvTelemetry;
    subscribeTelemetry(cb: (telemetry: MpvTelemetry) => void): () => void;
    command(args: string[]): Promise<void>;
    setProperty(name: string, value: unknown): Promise<void>;
    getProperty<T = unknown>(name: string): Promise<T>;
    openFile(path: string, startTime?: number): Promise<void>;
    openUrl(
      url: string,
      headers?: Record<string, string>,
      audioUrl?: string,
      title?: string,
      options?: string | PluginUrlOpenOptions
    ): Promise<void>;
    openMedia?(url: string, options?: { startTime?: number; title?: string }): Promise<void>;
    openLocalFile?(path: string, startTime?: number): Promise<void>;
    pickMediaFile?(): Promise<string | null>;
    getRecentHistory?(): Promise<HistoryEntry[]>;
    getCanonicalSourceUrl?(): string | null;
    registerUrlResolver?(handler: PluginUrlResolverHandler): () => void;
    runBenchmark(durationSecs?: number): Promise<BenchmarkReport>;
  };
  readonly storage: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<void>;
  };
  readonly keychain: {
    get(account: string): Promise<string | null>;
    set(account: string, secret: string): Promise<void>;
    delete(account: string): Promise<void>;
  };
  readonly subprocess: {
    run(program: string, args: string[], timeoutMs?: number): Promise<SubprocessOutput>;
  };
  readonly httpShare: {
    start(filePath: string, bindAddr?: string): Promise<HttpShareInfo>;
    stop(shareId: string): Promise<void>;
  };
  readonly capture?: {
    listSources(): Promise<CaptureSource[]>;
    startLive(config: LiveShareConfig): Promise<LiveShareStatus>;
    stopLive(shareId?: string): Promise<boolean>;
    getStatus(): Promise<LiveShareStatus | null>;
  };
  readonly ws: {
    connect(urlOrConnId: string, maybeUrl?: string): Promise<string>;
    send(connId: string, payload: string): Promise<void>;
    close(connId: string): Promise<void>;
    onMessage(connId: string, cb: (payload: string) => void): () => void;
    onClose(connId: string, cb: (reason: string) => void): () => void;
  };
  readonly httpFetch: {
    request(req: HttpFetchRequest): Promise<HttpFetchResponse>;
  };
  readonly fs: {
    listLocalFiles(dir: string, extensions?: string[]): Promise<LocalFileEntry[]>;
  };
  readonly ui: {
    showToast(message: string, tone?: ToastTone): void;
    openDrawerTab(slotId: string): void;
    closeDrawer(): void;
    openWorkspace?(slotId: string): void;
    closeWorkspace?(): void;
    setActiveSession?(session: Omit<PluginActiveSession, "pluginId"> | null): void;
    setTrayStatus(status: string | { text: string; active?: boolean } | null): void;
    registerSlot(slotType: PluginSlotType, descriptor: PluginSlotDescriptor): () => void;
    updateSlot(
      slotId: string,
      patch: Partial<
        Pick<PluginSlotDescriptor, "title" | "description" | "badge" | "icon" | "active">
      >
    ): void;
  };
}

export type PluginModuleExports = {
  activate?: (ctx: LunaPluginContext) => void | (() => void) | Promise<void | (() => void)>;
  default?: (ctx: LunaPluginContext) => void | (() => void) | Promise<void | (() => void)>;
};
