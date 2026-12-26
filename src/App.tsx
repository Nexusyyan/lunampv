import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ToastHost, type ToastItem } from "./components/ui/ToastHost";
import { basenameFromPath, formatOffsetSeconds, formatSpeed, isSubtitlePath } from "./lib/format";
import { I18nProvider, useI18n } from "./lib/i18n";
import { DEFAULT_SETTINGS, EMPTY_TELEMETRY, ipc, isTauriRuntime } from "./lib/ipc";
import { isEditableTarget, isRepeatableAction, matchKeymapAction } from "./lib/keymaps";
import { PluginRuntime } from "./lib/plugin-runtime";
import { ThemeProvider, useTheme } from "./lib/theme";
import type {
  AppSettings,
  ChapterInfo,
  HistoryEntry,
  MpvTelemetry,
  OpenMediaEvent,
  PlatformInfo,
  PlaylistState,
  PluginCapability,
  PluginRecord,
  SettingsPatch,
  TrackInfo,
} from "./types/ipc";
import type { RegisteredPluginSlot, ToastTone } from "./types/plugin";
import { LaunchHome } from "./views/LaunchHome";
import { PlaybackStage } from "./views/PlaybackStage";
import { PluginLaunchModal } from "./views/PluginLaunchModal";
import { PluginWorkspaceView } from "./views/PluginWorkspaceView";
import { SettingsModal, type SettingsTabId } from "./views/SettingsModal";
import { TrayPopover } from "./views/TrayPopover";

type AppStage = "home" | "workspace" | "cinema";

const NETWORK_MEDIA_URL_RE = /^(https?|rtsps?|rtmps?|mmsh?):\/\//i;

export function isNetworkMediaUrl(target: string): boolean {
  return NETWORK_MEDIA_URL_RE.test(target.trim());
}

const DEFAULT_PLATFORM: PlatformInfo = {
  os: "macos",
  arch: "aarch64",
  app_version: "0.1.0",
  overlay_mode: "single",
  os_theme: "dark",
  supports_backdrop_blur: true,
};

function parseSettingsTabParam(raw: string | null): SettingsTabId {
  if (!raw) return "general";
  if (raw === "video") return "playback";
  if (raw === "audio" || raw === "appearance") return "general";
  if (
    raw === "general" ||
    raw === "playback" ||
    raw === "keymaps" ||
    raw === "plugins" ||
    raw === "about" ||
    raw.startsWith("plugin:")
  ) {
    return raw as SettingsTabId;
  }
  return "general";
}

function getInitialQueryState() {
  if (typeof window === "undefined") {
    return {
      isTray: false,
      demoCinema: false,
      demoRoom: false,
      openSettings: false,
      settingsTab: "general" as SettingsTabId,
      drawerTab: null as string | null,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const view = params.get("view");
  const demo = params.get("demo");
  return {
    isTray: view === "tray",
    demoCinema: demo === "cinema",
    demoRoom: demo === "room" || demo === "room-guest",
    openSettings: view === "settings",
    settingsTab: parseSettingsTabParam(params.get("tab")),
    drawerTab: params.get("drawer"),
  };
}

function MainAppShell() {
  const initialQuery = useMemo(() => getInitialQueryState(), []);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [nativeOsTheme, setNativeOsTheme] = useState<"light" | "dark" | null>(null);
  const [stage, setStage] = useState<AppStage>(
    initialQuery.demoCinema ? "cinema" : "home"
  );

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    void ipc
      .appGetPlatformInfo()
      .then((plat) => {
        if (active && (plat.os_theme === "light" || plat.os_theme === "dark")) {
          setNativeOsTheme(plat.os_theme);
        }
      })
      .catch(() => {});

    let unlisten: (() => void) | null = null;
    void ipc
      .onOsThemeChanged((nextTheme) => {
        if (active && (nextTheme === "light" || nextTheme === "dark")) {
          setNativeOsTheme(nextTheme);
        }
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  const handleLocalePrefChange = useCallback((localePref: AppSettings["locale"]) => {
    setSettings((prev) => ({ ...prev, locale: localePref }));
    void ipc.settingsUpdate({ locale: localePref }).catch(() => {});
  }, []);

  const handleThemePrefChange = useCallback((themePref: AppSettings["theme"]) => {
    setSettings((prev) => ({ ...prev, theme: themePref }));
    void ipc.settingsUpdate({ theme: themePref }).catch(() => {});
  }, []);

  return (
    <I18nProvider
      initialPreference={settings.locale}
      onPreferenceChange={handleLocalePrefChange}
    >
      <ThemeProvider
        initialPreference={settings.theme}
        nativeOsTheme={nativeOsTheme}
        isCinema={stage === "cinema"}
        onPreferenceChange={handleThemePrefChange}
      >
        <MainAppWorkspace
          settings={settings}
          setSettings={setSettings}
          stage={stage}
          setStage={setStage}
          initialSettingsOpen={initialQuery.openSettings}
          initialSettingsTab={initialQuery.settingsTab}
          initialDrawerTab={initialQuery.drawerTab}
        />
      </ThemeProvider>
    </I18nProvider>
  );
}

interface MainAppWorkspaceProps {
  settings: AppSettings;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  stage: AppStage;
  setStage: React.Dispatch<React.SetStateAction<AppStage>>;
  initialSettingsOpen: boolean;
  initialSettingsTab: SettingsTabId;
  initialDrawerTab: string | null;
}

function MainAppWorkspace({
  settings,
  setSettings,
  stage,
  setStage,
  initialSettingsOpen,
  initialSettingsTab,
  initialDrawerTab,
}: MainAppWorkspaceProps) {
  const { t, locale } = useI18n();
  const { resolved: theme } = useTheme();

  const [platform, setPlatform] = useState<PlatformInfo>(DEFAULT_PLATFORM);
  const [telemetry, setTelemetry] = useState<MpvTelemetry>(EMPTY_TELEMETRY);
  const [tracks, setTracks] = useState<TrackInfo[]>([]);
  const [chapters, setChapters] = useState<ChapterInfo[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [playlist, setPlaylist] = useState<PlaylistState>({
    items: [],
    current_index: null,
    repeat_mode: "off",
  });
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [nativeDragOver, setNativeDragOver] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>(initialSettingsTab);
  const [homePluginSlotId, setHomePluginSlotId] = useState<string | null>(null);
  const [activeWorkspaceSlotId, setActiveWorkspaceSlotId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(Boolean(initialDrawerTab));
  const [activeDrawerTab, setActiveDrawerTab] = useState<string>(initialDrawerTab || "tracks");
  const [statsOpen, setStatsOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [, setPluginRevision] = useState(0);

  const stageRef = useRef(stage);
  stageRef.current = stage;
  const drawerOpenRef = useRef(drawerOpen);
  drawerOpenRef.current = drawerOpen;
  const activeDrawerTabRef = useRef(activeDrawerTab);
  activeDrawerTabRef.current = activeDrawerTab;
  const canonicalMediaSourceRef = useRef<{
    streamPath: string;
    sourceUrl: string;
    title?: string;
  } | null>(null);

  const toastCounterRef = useRef(0);
  const toastTimersRef = useRef<Map<number, number>>(new Map());
  const lastMediaPathRef = useRef("");
  const metadataLoadedPathRef = useRef("");
  const metadataRetryCountRef = useRef(0);
  const metadataInFlightRef = useRef(false);
  const subVisibleRef = useRef(true);
  const telemetryRef = useRef<MpvTelemetry>(EMPTY_TELEMETRY);
  telemetryRef.current = telemetry;
  const playlistRef = useRef<PlaylistState>(playlist);
  playlistRef.current = playlist;
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const eofHandledKeyRef = useRef("");
  const autoAdvanceLockRef = useRef(false);
  const bootstrappedRef = useRef(false);
  const showToastRef = useRef<(message: string, tone?: ToastTone, group?: string) => void>(
    () => {}
  );
  const tRef = useRef(t);
  tRef.current = t;
  const refreshMediaMetadataRef = useRef<(targetPath?: string) => Promise<void>>(async () => {});

  // 800ms debounced playback state fallback persistence (volume, muted, speed)
  const playbackPersistTimerRef = useRef<number | null>(null);
  const pendingPlaybackPatchRef = useRef<Pick<SettingsPatch, "volume" | "muted" | "speed">>({});

  const schedulePersistPlaybackState = useCallback(
    (patch: Pick<SettingsPatch, "volume" | "muted" | "speed">) => {
      pendingPlaybackPatchRef.current = {
        ...pendingPlaybackPatchRef.current,
        ...patch,
      };
      setSettings((prev) => ({ ...prev, ...patch }));
      if (playbackPersistTimerRef.current !== null) {
        window.clearTimeout(playbackPersistTimerRef.current);
      }
      playbackPersistTimerRef.current = window.setTimeout(() => {
        const toSave = pendingPlaybackPatchRef.current;
        pendingPlaybackPatchRef.current = {};
        playbackPersistTimerRef.current = null;
        if (Object.keys(toSave).length > 0) {
          void ipc.settingsUpdate(toSave).catch(() => {});
        }
      }, 800);
    },
    [setSettings]
  );

  useEffect(() => {
    return () => {
      if (playbackPersistTimerRef.current !== null) {
        window.clearTimeout(playbackPersistTimerRef.current);
        playbackPersistTimerRef.current = null;
        const pending = pendingPlaybackPatchRef.current;
        pendingPlaybackPatchRef.current = {};
        if (Object.keys(pending).length > 0) {
          void ipc.settingsUpdate(pending).catch(() => {});
        }
      }
    };
  }, []);

  // Ensure macOS traffic lights are always visible on Launch Home, Workspace, or whenever any modal is open
  useEffect(() => {
    if (platform.os !== "macos") return;
    if (stage !== "cinema" || settingsOpen || homePluginSlotId !== null) {
      void ipc.windowSetTrafficLightsHidden(false);
    }
  }, [platform.os, stage, settingsOpen, homePluginSlotId]);

  const showToast = useCallback((message: string, tone: ToastTone = "info", group?: string) => {
    toastCounterRef.current += 1;
    const id = toastCounterRef.current;
    setToasts((prev) => {
      let filtered = prev;
      if (group) {
        for (const item of prev) {
          if (item.group === group) {
            const oldTimer = toastTimersRef.current.get(item.id);
            if (oldTimer !== undefined) {
              window.clearTimeout(oldTimer);
              toastTimersRef.current.delete(item.id);
            }
          }
        }
        filtered = prev.filter((item) => item.group !== group);
      }
      return [...filtered.slice(-2), { id, message, tone, group }];
    });
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 2600);
    toastTimersRef.current.set(id, timer);
  }, []);
  showToastRef.current = showToast;

  useEffect(() => {
    return () => {
      for (const timer of toastTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      toastTimersRef.current.clear();
    };
  }, []);

  const runtimeRef = useRef<PluginRuntime | null>(null);

  const handlePluginOpenWorkspace = useCallback(
    (slotId: string) => {
      setHomePluginSlotId(null);
      setActiveWorkspaceSlotId(slotId);
      setStage("workspace");
    },
    [setStage]
  );

  const handlePluginCloseWorkspace = useCallback(() => {
    setActiveWorkspaceSlotId(null);
    if (stageRef.current === "workspace") {
      setStage("home");
    }
  }, [setStage]);

  const handlePluginOpenDrawerTab = useCallback(
    (slotId: string) => {
      // On Launch Home or Workspace (no media playing yet), jump straight to full-window workspace
      // if this plugin already has an active session (e.g. Watch Together room), otherwise open the modal.
      if (stageRef.current !== "cinema") {
        const slot = runtimeRef.current?.getSlotById(slotId);
        const existingSession = slot
          ? runtimeRef.current?.getActiveSessionForPlugin(slot.pluginId)
          : null;
        if (existingSession) {
          handlePluginOpenWorkspace(existingSession.slotId || slotId);
          return;
        }
        setHomePluginSlotId((prev) => (prev === slotId ? null : slotId));
        return;
      }
      // In Cinema Playback Stage, toggle the drawer closed when clicking the already-active tab shortcut.
      if (drawerOpenRef.current && activeDrawerTabRef.current === slotId) {
        setDrawerOpen(false);
      } else {
        setActiveDrawerTab(slotId);
        setDrawerOpen(true);
      }
    },
    [handlePluginOpenWorkspace]
  );

  const handlePluginCloseDrawer = useCallback(() => {
    setDrawerOpen(false);
    setHomePluginSlotId(null);
  }, []);

  const handlePluginMediaOpened = useCallback(
    (meta?: { streamPath?: string; sourceUrl?: string; title?: string }) => {
      if (meta?.sourceUrl && meta.streamPath) {
        canonicalMediaSourceRef.current = {
          streamPath: meta.streamPath,
          sourceUrl: meta.sourceUrl,
          title: meta.title,
        };
      } else {
        canonicalMediaSourceRef.current = null;
      }
      setHomePluginSlotId(null);
      setStage("cinema");
    },
    [setStage]
  );

  const openMediaFileRef = useRef<
    (
      filePath: string,
      startTime?: number,
      options?: { skipSiblingScan?: boolean; playlistIndex?: number }
    ) => Promise<void>
  >(async () => {});
  const openMediaUrlRef = useRef<
    (url: string, startTime?: number, title?: string) => Promise<void>
  >(async () => {});
  const openExternalMediaRef = useRef<(ev: OpenMediaEvent) => Promise<void>>(async () => {});

  const getCanonicalSourceUrl = useCallback((): string | null => {
    const tel = telemetryRef.current;
    const canonical = canonicalMediaSourceRef.current;
    if (canonical?.sourceUrl && tel.path) {
      if (
        canonical.streamPath === tel.path ||
        tel.path.startsWith("http://") ||
        tel.path.startsWith("https://")
      ) {
        return canonical.sourceUrl;
      }
    }
    if (tel.path && (tel.path.startsWith("http://") || tel.path.startsWith("https://"))) {
      return tel.path;
    }
    return null;
  }, []);

  const handlePluginOpenMedia = useCallback(
    async (url: string, options?: { startTime?: number; title?: string }) => {
      await openMediaUrlRef.current(url, options?.startTime, options?.title);
    },
    []
  );

  const handlePluginOpenLocalFile = useCallback(async (path: string, startTime?: number) => {
    await openMediaFileRef.current(path, startTime);
  }, []);

  const handlePluginPickMediaFile = useCallback(async () => {
    return ipc.appPickMediaFile();
  }, []);

  const handlePluginGetRecentHistory = useCallback(async () => {
    try {
      return await ipc.historyList();
    } catch {
      return [];
    }
  }, []);

  if (!runtimeRef.current) {
    runtimeRef.current = new PluginRuntime({
      onShowToast: showToast,
      onOpenDrawerTab: handlePluginOpenDrawerTab,
      onCloseDrawer: handlePluginCloseDrawer,
      onOpenWorkspace: handlePluginOpenWorkspace,
      onCloseWorkspace: handlePluginCloseWorkspace,
      onMediaOpened: handlePluginMediaOpened,
      onOpenMedia: handlePluginOpenMedia,
      onOpenLocalFile: handlePluginOpenLocalFile,
      onPickMediaFile: handlePluginPickMediaFile,
      onGetRecentHistory: handlePluginGetRecentHistory,
      getCanonicalSourceUrl,
    });
  }
  const runtime = runtimeRef.current;

  useEffect(() => {
    runtime.updateCallbacks({
      onShowToast: showToast,
      onOpenDrawerTab: handlePluginOpenDrawerTab,
      onCloseDrawer: handlePluginCloseDrawer,
      onOpenWorkspace: handlePluginOpenWorkspace,
      onCloseWorkspace: handlePluginCloseWorkspace,
      onMediaOpened: handlePluginMediaOpened,
      onOpenMedia: handlePluginOpenMedia,
      onOpenLocalFile: handlePluginOpenLocalFile,
      onPickMediaFile: handlePluginPickMediaFile,
      onGetRecentHistory: handlePluginGetRecentHistory,
      getCanonicalSourceUrl,
    });
  }, [
    runtime,
    showToast,
    handlePluginOpenDrawerTab,
    handlePluginCloseDrawer,
    handlePluginOpenWorkspace,
    handlePluginCloseWorkspace,
    handlePluginMediaOpened,
    handlePluginOpenMedia,
    handlePluginOpenLocalFile,
    handlePluginPickMediaFile,
    handlePluginGetRecentHistory,
    getCanonicalSourceUrl,
  ]);

  useEffect(() => {
    return runtime.subscribe(() => {
      setPluginRevision((rev) => rev + 1);
    });
  }, [runtime]);

  useEffect(() => {
    runtime.setLocale(locale);
  }, [runtime, locale]);

  useEffect(() => {
    runtime.setTheme(theme);
  }, [runtime, theme]);

  useEffect(() => {
    return () => {
      runtime.disposeAll();
    };
  }, [runtime]);

  const refreshMediaMetadata = useCallback(async (targetPath?: string) => {
    if (metadataInFlightRef.current) return;
    metadataInFlightRef.current = true;
    try {
      const [nextTracks, nextChapters] = await Promise.all([
        ipc.mpvGetTracks(),
        ipc.mpvGetChapters(),
      ]);
      setTracks(nextTracks);
      setChapters(nextChapters);
      const resolvedPath = targetPath ?? telemetryRef.current.path;
      if (nextTracks.length > 0 && resolvedPath) {
        metadataLoadedPathRef.current = resolvedPath;
        metadataRetryCountRef.current = 0;
      }
    } catch {
      // Non-fatal metadata fetch error
    } finally {
      metadataInFlightRef.current = false;
    }
  }, []);
  refreshMediaMetadataRef.current = refreshMediaMetadata;

  const refreshHistory = useCallback(async () => {
    try {
      const items = await ipc.historyList();
      setHistory(items);
    } catch {
      // Ignore history read failure
    }
  }, []);

  const saveCurrentProgress = useCallback(async () => {
    const tel = telemetryRef.current;
    if (!settings.watch_later_enabled || !tel.path || tel.duration <= 0) return;
    const canonical = canonicalMediaSourceRef.current;
    const historyPath =
      canonical &&
      (canonical.streamPath === tel.path ||
        tel.path.startsWith("http://") ||
        tel.path.startsWith("https://"))
        ? canonical.sourceUrl
        : tel.path;
    const historyTitle =
      tel.media_title ||
      canonical?.title ||
      basenameFromPath(tel.filename || historyPath);
    try {
      await ipc.historySaveProgress(historyPath, historyTitle, tel.time_pos, tel.duration);
      await refreshHistory();
    } catch {
      // Ignore save error
    }
  }, [settings.watch_later_enabled, refreshHistory]);

  const openMediaFile = useCallback(
    async (
      filePath: string,
      startTime?: number,
      options?: { skipSiblingScan?: boolean; playlistIndex?: number }
    ) => {
      try {
        await saveCurrentProgress();
        canonicalMediaSourceRef.current = null;
        eofHandledKeyRef.current = "";
        setHomePluginSlotId(null);
        setStage("cinema");
        metadataLoadedPathRef.current = "";
        metadataRetryCountRef.current = 0;
        setTracks([]);
        setChapters([]);
        await ipc.mpvOpenFile(filePath, startTime);
        const tel = await ipc.mpvGetTelemetry();
        setTelemetry(tel);
        runtime.publishTelemetry(tel);
        lastMediaPathRef.current = tel.path || filePath;
        await refreshMediaMetadata(tel.path || filePath);

        // Sync playlist entry cleanly (auto-scan sibling folder episodes when enabled).
        const currentPlaylist = await ipc.playlistGet();
        const existingIdx =
          typeof options?.playlistIndex === "number" &&
          currentPlaylist.items[options.playlistIndex]?.path === filePath
            ? options.playlistIndex
            : currentPlaylist.items.findIndex((item) => item.path === filePath);

        if (existingIdx >= 0) {
          const nextItems = currentPlaylist.items.map((item, idx) =>
            idx === existingIdx && tel.duration > 0 ? { ...item, duration: tel.duration } : item
          );
          const nextState = await ipc.playlistSet({
            ...currentPlaylist,
            items: nextItems,
            current_index: existingIdx,
          });
          setPlaylist(nextState);
        } else if (!options?.skipSiblingScan && (settingsRef.current.auto_scan_folder ?? true)) {
          let siblings: string[] = [];
          try {
            siblings = await ipc.playlistScanSiblings(filePath);
          } catch {
            siblings = [];
          }
          if (siblings.length > 1) {
            const targetIdx = Math.max(0, siblings.indexOf(filePath));
            const nextItems = siblings.map((p, idx) => ({
              path: p,
              title: basenameFromPath(p),
              duration: idx === targetIdx && tel.duration > 0 ? tel.duration : null,
            }));
            const nextState = await ipc.playlistSet({
              ...currentPlaylist,
              items: nextItems,
              current_index: targetIdx,
            });
            setPlaylist(nextState);
          } else {
            const nextItems = [
              ...currentPlaylist.items,
              { path: filePath, title: basenameFromPath(filePath), duration: tel.duration || null },
            ];
            const nextState = await ipc.playlistSet({
              ...currentPlaylist,
              items: nextItems,
              current_index: nextItems.length - 1,
            });
            setPlaylist(nextState);
          }
        } else {
          const nextItems = [
            ...currentPlaylist.items,
            { path: filePath, title: basenameFromPath(filePath), duration: tel.duration || null },
          ];
          const nextState = await ipc.playlistSet({
            ...currentPlaylist,
            items: nextItems,
            current_index: nextItems.length - 1,
          });
          setPlaylist(nextState);
        }
      } catch (err) {
        showToast(
          t("stage.toastError", {
            message: err instanceof Error ? err.message : String(err),
          }),
          "danger"
        );
      }
    },
    [saveCurrentProgress, setStage, runtime, refreshMediaMetadata, showToast, t]
  );
  openMediaFileRef.current = openMediaFile;

  const openMediaUrl = useCallback(
    async (url: string, startTime?: number, title?: string) => {
      try {
        await saveCurrentProgress();
        eofHandledKeyRef.current = "";
        const currentPlaylist = playlistRef.current;
        const matchedIdx = currentPlaylist.items.findIndex((item) => item.path === url);
        if (matchedIdx >= 0 && currentPlaylist.current_index !== matchedIdx) {
          const synced = await ipc.playlistSet({
            ...currentPlaylist,
            current_index: matchedIdx,
          });
          setPlaylist(synced);
        }
        const handledByPlugin = await runtime.tryResolveUrl(url, { startTime });
        if (handledByPlugin) {
          return;
        }
        canonicalMediaSourceRef.current = { streamPath: url, sourceUrl: url, title };
        setHomePluginSlotId(null);
        setStage("cinema");
        metadataLoadedPathRef.current = "";
        metadataRetryCountRef.current = 0;
        setTracks([]);
        setChapters([]);
        await ipc.mpvOpenUrl(url, undefined, undefined, title, startTime ?? null);
        const tel = await ipc.mpvGetTelemetry();
        setTelemetry(tel);
        runtime.publishTelemetry(tel);
        lastMediaPathRef.current = tel.path || url;
        await refreshMediaMetadata(tel.path || url);
      } catch (err) {
        showToast(
          t("stage.toastError", {
            message: err instanceof Error ? err.message : String(err),
          }),
          "danger"
        );
      }
    },
    [saveCurrentProgress, setStage, runtime, refreshMediaMetadata, showToast, t]
  );
  openMediaFileRef.current = openMediaFile;
  openMediaUrlRef.current = openMediaUrl;

  const openExternalMedia = useCallback(
    async (ev: OpenMediaEvent) => {
      const target = ev.path?.trim();
      if (!target) return;
      if (isNetworkMediaUrl(target)) {
        await openMediaUrl(target, ev.start_time, ev.title);
      } else {
        await openMediaFile(target, ev.start_time);
      }
    },
    [openMediaFile, openMediaUrl]
  );
  openExternalMediaRef.current = openExternalMedia;

  const playPlaylistIndex = useCallback(
    async (index: number, announceAutoNext = false) => {
      const current = playlistRef.current;
      const target = current.items[index];
      if (!target) return;
      const synced = await ipc.playlistSet({
        ...current,
        current_index: index,
      });
      setPlaylist(synced);
      if (announceAutoNext) {
        showToast(
          t("stage.toastAutoNext", {
            index: index + 1,
            total: synced.items.length,
            title: target.title,
          }),
          "info",
          "playlist-nav"
        );
      }
      if (/^https?:\/\//i.test(target.path)) {
        await openMediaUrl(target.path, 0, target.title);
      } else {
        await openMediaFile(target.path, 0, { skipSiblingScan: true, playlistIndex: index });
      }
    },
    [openMediaFile, openMediaUrl, showToast, t]
  );

  const handleOpenMediaPaths = useCallback(
    async (rawPaths: string[]) => {
      if (!rawPaths || rawPaths.length === 0) return;
      if (rawPaths.length === 1 && isSubtitlePath(rawPaths[0]) && stageRef.current === "cinema") {
        await ipc.mpvAddSubtitle(rawPaths[0]);
        await refreshMediaMetadata();
        showToast(t("stage.toastSubLoaded", { name: basenameFromPath(rawPaths[0]) }), "success");
        return;
      }
      let expanded: string[] = [];
      try {
        expanded = await ipc.playlistExpandPaths(rawPaths);
      } catch {
        expanded = rawPaths.filter((p) => !isSubtitlePath(p));
      }
      if (expanded.length === 0) return;
      if (expanded.length === 1) {
        await openMediaFile(expanded[0]);
        return;
      }
      const nextState = await ipc.playlistSet({
        items: expanded.map((p) => ({
          path: p,
          title: basenameFromPath(p),
          duration: null,
        })),
        current_index: 0,
        repeat_mode: playlistRef.current.repeat_mode ?? "off",
      });
      setPlaylist(nextState);
      showToast(t("stage.toastAddedPlaylist", { count: expanded.length }), "success");
      await openMediaFile(expanded[0], undefined, { skipSiblingScan: true, playlistIndex: 0 });
    },
    [openMediaFile, refreshMediaMetadata, showToast, t]
  );

  const handlePrevTrack = useCallback(async () => {
    const pl = playlistRef.current;
    if (pl.items.length <= 1) return;
    const curr = pl.current_index ?? 0;
    const repeat = pl.repeat_mode ?? "off";
    let prevIdx = curr - 1;
    if (prevIdx < 0) {
      if (repeat === "all") {
        prevIdx = pl.items.length - 1;
      } else {
        return;
      }
    }
    await playPlaylistIndex(prevIdx, false);
  }, [playPlaylistIndex]);

  const handleNextTrack = useCallback(
    async (autoTriggered = false) => {
      const pl = playlistRef.current;
      const repeat = pl.repeat_mode ?? "off";
      if (autoTriggered && repeat === "one") {
        await ipc.mpvSetProperty("time-pos", 0);
        await ipc.mpvSetProperty("pause", false);
        eofHandledKeyRef.current = "";
        return;
      }
      if (pl.items.length === 0) return;
      const curr = pl.current_index ?? 0;
      let nextIdx = curr + 1;
      if (nextIdx >= pl.items.length) {
        if (repeat === "all" && pl.items.length > 0) {
          nextIdx = 0;
        } else {
          if (!autoTriggered) {
            showToast(t("stage.toastPlaylistEnd"), "info", "playlist-nav");
          }
          return;
        }
      }
      await playPlaylistIndex(nextIdx, autoTriggered);
    },
    [playPlaylistIndex, showToast, t]
  );

  const handleNextTrackRef = useRef(handleNextTrack);
  handleNextTrackRef.current = handleNextTrack;

  const handlePickMediaFile = useCallback(async () => {
    try {
      const picked = await ipc.appPickMediaFile();
      if (picked) {
        await openMediaFile(picked);
      }
    } catch (err) {
      showToast(
        t("stage.toastError", { message: err instanceof Error ? err.message : String(err) }),
        "danger"
      );
    }
  }, [openMediaFile, showToast, t]);

  const handleLoadSubtitle = useCallback(
    async (subPath: string) => {
      try {
        await ipc.mpvAddSubtitle(subPath);
        await refreshMediaMetadata();
        showToast(t("stage.toastSubLoaded", { name: basenameFromPath(subPath) }), "success");
      } catch (err) {
        showToast(
          t("stage.toastError", { message: err instanceof Error ? err.message : String(err) }),
          "danger"
        );
      }
    },
    [refreshMediaMetadata, showToast, t]
  );

  const handlePickSubtitle = useCallback(async () => {
    const picked = await ipc.appPickSubtitleFile();
    if (picked) {
      await handleLoadSubtitle(picked);
    }
  }, [handleLoadSubtitle]);

  // One-time bootstrap: platform, settings, history, playlist, plugins, libmpv attach.
  // Kept independent of locale/theme callbacks so saved locale resolution never triggers double-init.
  useEffect(() => {
    if (bootstrappedRef.current) return;
    bootstrappedRef.current = true;
    async function init() {
      try {
        const [plat, loadedSettings, loadedHistory, loadedPlaylist, loadedPlugins] =
          await Promise.all([
            ipc.appGetPlatformInfo(),
            ipc.settingsGet(),
            ipc.historyList(),
            ipc.playlistGet(),
            ipc.pluginList(),
          ]);
        setPlatform(plat);
        setSettings(loadedSettings);
        setHistory(loadedHistory);
        setPlaylist(loadedPlaylist);
        setPlugins(loadedPlugins);
        await runtime.syncPlugins(loadedPlugins);
        await ipc.mpvAttachAndInit();
        const pendingOpen = await ipc.appTakePendingOpenMedia();
        if (pendingOpen?.path) {
          await openExternalMediaRef.current(pendingOpen);
        } else {
          const initialTel = await ipc.mpvGetTelemetry();
          setTelemetry(initialTel);
          runtime.publishTelemetry(initialTel);
          if (!initialTel.idle_active && initialTel.path) {
            setStage("cinema");
            await refreshMediaMetadataRef.current();
          }
        }
        try {
          const applyRes = await ipc.updaterConsumeApplyResult();
          if (applyRes) {
            if (applyRes.success) {
              showToastRef.current(
                tRef.current("settings.about.updateAppliedToast", {
                  version: applyRes.to_version || plat.app_version,
                }),
                "success"
              );
            } else {
              showToastRef.current(
                tRef.current("settings.about.updateFailedToast", {
                  error: applyRes.error || "Unknown error",
                }),
                "danger"
              );
            }
          }
        } catch {
          // Ignore non-fatal apply result read error on startup
        }
      } catch (err) {
        showToastRef.current(
          tRef.current("stage.toastError", {
            message: err instanceof Error ? err.message : String(err),
          }),
          "danger"
        );
      }
    }
    void init();
  }, [runtime, setSettings, setStage]);

  // Stable subscription for external media / lunampv:// deep-link events (never tears down on stage changes)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let active = true;
    void ipc.onOpenMedia((ev) => {
      if (ev.path) {
        void openExternalMediaRef.current(ev);
      }
    }).then((u) => {
      if (active) {
        unlisten = u;
      } else {
        u();
      }
    });
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  // Subscribe to backend events (tray-action, plugin WS events, native drag-drop)
  useEffect(() => {
    const unlisteners: (() => void)[] = [];

    void ipc.onTrayAction((ev) => {
      if (ev.action === "open_settings") {
        setSettingsTab("general");
        setSettingsOpen(true);
      } else if (ev.action === "open_plugins") {
        setSettingsTab("plugins");
        setSettingsOpen(true);
      } else if (ev.action === "open_file") {
        void handlePickMediaFile();
      }
    }).then((u) => unlisteners.push(u));

    void ipc.onPluginWsMessage((ev) => {
      runtime.handleWsMessage(ev);
    }).then((u) => unlisteners.push(u));

    void ipc.onPluginWsClosed((ev) => {
      runtime.handleWsClosed(ev);
    }).then((u) => unlisteners.push(u));

    if (isTauriRuntime()) {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          const kind = event.payload.type;
          if (kind === "enter" || kind === "over") {
            setNativeDragOver(true);
            return;
          }
          if (kind === "leave") {
            setNativeDragOver(false);
            return;
          }
          if (kind === "drop") {
            setNativeDragOver(false);
            const paths = event.payload.paths;
            if (!paths || paths.length === 0) return;
            void handleOpenMediaPaths(paths);
          }
        })
        .then((u) => unlisteners.push(u))
        .catch(() => {});
    }

    return () => {
      for (const u of unlisteners) u();
    };
  }, [openMediaFile, handleOpenMediaPaths, handlePickMediaFile, handleLoadSubtitle, runtime, stage]);

  // Telemetry refresh strictly while in Cinema Playback Stage (ZERO idle timers on Launch Home)
  useEffect(() => {
    if (stage !== "cinema") return;
    let active = true;
    const poll = async () => {
      try {
        const next = await ipc.mpvGetTelemetry();
        if (!active) return;
        setTelemetry(next);
        runtime.publishTelemetry(next);
        if (next.path && next.path !== lastMediaPathRef.current) {
          lastMediaPathRef.current = next.path;
          metadataLoadedPathRef.current = "";
          metadataRetryCountRef.current = 0;
          eofHandledKeyRef.current = "";
          await refreshMediaMetadata(next.path);
        } else if (
          !next.idle_active &&
          next.path &&
          (next.video_width > 0 || next.duration > 0) &&
          metadataLoadedPathRef.current !== next.path &&
          metadataRetryCountRef.current < 15
        ) {
          metadataRetryCountRef.current += 1;
          await refreshMediaMetadata(next.path);
        }

        // Seamless auto-play next episode when EOF is reached (with keep-open=yes).
        if (
          next.eof_reached &&
          !next.idle_active &&
          next.duration > 1 &&
          (settingsRef.current.auto_play_next ?? true)
        ) {
          const eofKey = `${next.path}#${playlistRef.current.current_index ?? -1}`;
          if (eofHandledKeyRef.current !== eofKey && !autoAdvanceLockRef.current) {
            eofHandledKeyRef.current = eofKey;
            autoAdvanceLockRef.current = true;
            try {
              await handleNextTrackRef.current(true);
            } finally {
              autoAdvanceLockRef.current = false;
            }
          }
        } else if (!next.eof_reached) {
          eofHandledKeyRef.current = "";
        }
      } catch {
        // Ignore transient poll errors
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 200);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [stage, runtime, refreshMediaMetadata]);

  // Push compact state snapshot to native tray icon & tray-popup on meaningful changes
  const activeTrayStatusInfo = runtime.getActiveTrayStatusInfo();
  const activeTrayPluginStatus = activeTrayStatusInfo?.text ?? null;
  const activeTrayPluginIcon = activeTrayStatusInfo?.icon ?? null;
  useEffect(() => {
    const hasMedia = stage === "cinema" && Boolean(telemetry.path || telemetry.media_title);
    void ipc
      .traySyncState({
        playing: hasMedia && !telemetry.pause,
        has_media: hasMedia,
        title: hasMedia
          ? telemetry.media_title || basenameFromPath(telemetry.filename || telemetry.path)
          : "",
        time_pos: telemetry.time_pos,
        duration: telemetry.duration,
        plugin_status: activeTrayPluginStatus,
        plugin_icon: activeTrayPluginIcon,
        theme,
        locale,
        warning: false,
      })
      .catch(() => {});
  }, [
    stage,
    telemetry.pause,
    telemetry.path,
    telemetry.media_title,
    telemetry.filename,
    Math.floor(telemetry.time_pos / 2),
    Math.floor(telemetry.duration),
    activeTrayPluginStatus,
    activeTrayPluginIcon,
    theme,
    locale,
  ]);

  // Core playback controls
  const handleTogglePlay = useCallback(async () => {
    await ipc.mpvCommand(["cycle", "pause"]);
    const next = await ipc.mpvGetTelemetry();
    setTelemetry(next);
    runtime.publishTelemetry(next);
    if (next.pause) {
      await saveCurrentProgress();
    }
  }, [runtime, saveCurrentProgress]);

  const handleSeekRelative = useCallback(
    async (delta: number, mode?: "keyframes" | "exact") => {
      const effectiveMode =
        mode ?? ((settingsRef.current.keyframe_seek ?? true) ? "keyframes" : "exact");
      await ipc.mpvCommand(["seek", String(delta), `relative+${effectiveMode}`]);
      const next = await ipc.mpvGetTelemetry();
      setTelemetry(next);
      runtime.publishTelemetry(next);
    },
    [runtime]
  );

  const handleSeekKeyframe = useCallback(
    async (direction: -1 | 1) => {
      const current = telemetryRef.current;
      let delta: number;
      if (direction > 0) {
        delta = 0.05;
      } else if (current.pause) {
        delta = -0.05;
      } else {
        const speed = Number.isFinite(current.speed) && current.speed > 0 ? current.speed : 1;
        delta = -Math.round(Math.max(0.5, 0.5 * Math.max(1, speed)) * 100) / 100;
      }
      await ipc.mpvCommand(["seek", String(delta), "relative+keyframes"]);
      const next = await ipc.mpvGetTelemetry();
      setTelemetry(next);
      runtime.publishTelemetry(next);
      showToast(
        direction < 0 ? t("stage.toastKeyframeBack") : t("stage.toastKeyframeForward"),
        "info",
        "seek"
      );
    },
    [runtime, showToast, t]
  );

  const handleSeekAbsolute = useCallback(
    async (seconds: number) => {
      const target = Math.max(0, seconds);
      const mode = (settingsRef.current.keyframe_seek ?? true) ? "keyframes" : "exact";
      await ipc.mpvCommand(["seek", String(target), `absolute+${mode}`]);
      const next = await ipc.mpvGetTelemetry();
      setTelemetry(next);
      runtime.publishTelemetry(next);
    },
    [runtime]
  );

  const handleSetVolume = useCallback(
    async (volume: number) => {
      const clamped = Math.max(0, Math.min(150, Math.round(volume)));
      const wasMuted = telemetryRef.current.mute;
      await ipc.mpvSetProperty("volume", clamped);
      if (clamped > 0 && wasMuted) {
        await ipc.mpvSetProperty("mute", false);
      }
      const next = await ipc.mpvGetTelemetry();
      setTelemetry(next);
      runtime.publishTelemetry(next);
      schedulePersistPlaybackState({
        volume: clamped,
        ...(clamped > 0 && wasMuted ? { muted: false } : {}),
      });
    },
    [runtime, schedulePersistPlaybackState]
  );

  const handleToggleMute = useCallback(async () => {
    await ipc.mpvCommand(["cycle", "mute"]);
    const next = await ipc.mpvGetTelemetry();
    setTelemetry(next);
    runtime.publishTelemetry(next);
    schedulePersistPlaybackState({ muted: next.mute });
    showToast(next.mute ? t("stage.toastMuted") : t("stage.toastUnmuted"), "info", "volume");
  }, [runtime, schedulePersistPlaybackState, showToast, t]);

  const handleSetSpeed = useCallback(
    async (speed: number) => {
      const clamped = Math.max(0.25, Math.min(4.0, Math.round(speed * 100) / 100));
      await ipc.mpvSetProperty("speed", clamped);
      const next = await ipc.mpvGetTelemetry();
      setTelemetry(next);
      runtime.publishTelemetry(next);
      schedulePersistPlaybackState({ speed: clamped });
      showToast(t("stage.toastSpeed", { speed: formatSpeed(clamped) }), "info", "speed");
    },
    [runtime, schedulePersistPlaybackState, showToast, t]
  );

  const handleScreenshot = useCallback(async () => {
    try {
      const savedPath = await ipc.mpvScreenshot("subtitles");
      showToast(t("stage.toastScreenshot", { path: basenameFromPath(savedPath) }), "success");
    } catch (err) {
      showToast(
        t("stage.toastError", { message: err instanceof Error ? err.message : String(err) }),
        "danger"
      );
    }
  }, [showToast, t]);

  const handleToggleFullscreen = useCallback(async () => {
    const next = await ipc.windowToggleFullscreen();
    setFullscreen(next);
  }, []);

  const handleAdjustSubDelay = useCallback(
    async (delta: number) => {
      const nextVal = Math.round((telemetryRef.current.sub_delay + delta) * 100) / 100;
      await ipc.mpvSetProperty("sub-delay", nextVal);
      const next = await ipc.mpvGetTelemetry();
      setTelemetry(next);
      showToast(
        t("stage.toastSubDelay", { offset: formatOffsetSeconds(nextVal) }),
        "info",
        "sub-delay"
      );
    },
    [showToast, t]
  );

  const handleResetSubDelay = useCallback(async () => {
    await ipc.mpvSetProperty("sub-delay", 0);
    const next = await ipc.mpvGetTelemetry();
    setTelemetry(next);
    showToast(t("stage.toastSubDelay", { offset: formatOffsetSeconds(0) }), "info", "sub-delay");
  }, [showToast, t]);

  const handleAdjustSubScale = useCallback(async (delta: number) => {
    const nextVal = Math.max(
      0.3,
      Math.min(3.0, Math.round((telemetryRef.current.sub_scale + delta) * 100) / 100)
    );
    await ipc.mpvSetProperty("sub-scale", nextVal);
    const next = await ipc.mpvGetTelemetry();
    setTelemetry(next);
  }, []);

  const handleResetSubScale = useCallback(async () => {
    await ipc.mpvSetProperty("sub-scale", 1.0);
    const next = await ipc.mpvGetTelemetry();
    setTelemetry(next);
  }, []);

  const handleReturnHome = useCallback(async () => {
    await saveCurrentProgress();
    await ipc.mpvCommand(["stop"]);
    canonicalMediaSourceRef.current = null;
    setDrawerOpen(false);
    setStatsOpen(false);
    setHomePluginSlotId(null);
    const activeSession = runtime.getPrimaryActiveSession();
    const returnSlot = activeSession
      ? runtime
          .getSlots("inspector-tab")
          .find(
            (slot) =>
              slot.id === activeSession.slotId || slot.pluginId === activeSession.pluginId
          )
      : null;
    if (returnSlot) {
      setActiveWorkspaceSlotId(returnSlot.id);
      setStage("workspace");
    } else {
      setActiveWorkspaceSlotId(null);
      setStage("home");
    }
    lastMediaPathRef.current = "";
    metadataLoadedPathRef.current = "";
    metadataRetryCountRef.current = 0;
    setTracks([]);
    setChapters([]);
    setTelemetry(EMPTY_TELEMETRY);
    runtime.publishTelemetry(EMPTY_TELEMETRY);
    if (platform.os === "macos") {
      void ipc.windowSetTrafficLightsHidden(false);
    }
    await refreshHistory();
  }, [saveCurrentProgress, setStage, runtime, platform.os, refreshHistory]);

  const handleCopyCurrentSource = useCallback(() => {
    const source = getCanonicalSourceUrl() || telemetryRef.current.path;
    if (!source) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(source)
        .then(() => {
          showToast(t("stage.toastCopiedSource"), "info");
        })
        .catch(() => {
          showToast(t("stage.toastCopyFailed"), "warning");
        });
    } else {
      showToast(t("stage.toastCopyFailed"), "warning");
    }
  }, [getCanonicalSourceUrl, showToast, t]);

  // Suppress default WebKit/WebView2 browser context menu outside editable inputs
  useEffect(() => {
    const handleGlobalContextMenu = (event: MouseEvent) => {
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
    };
    window.addEventListener("contextmenu", handleGlobalContextMenu);
    return () => window.removeEventListener("contextmenu", handleGlobalContextMenu);
  }, []);

  // Dual Keymap Engine global keyboard listener (supports user custom_keymaps overrides)
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (settingsOpen || homePluginSlotId !== null) return;
      const action = matchKeymapAction(
        settings.keymap_preset,
        event,
        settings.custom_keymaps
      );
      if (!action) return;
      if (event.repeat && !isRepeatableAction(action)) {
        event.preventDefault();
        return;
      }

      if (action === "openFile") {
        event.preventDefault();
        void handlePickMediaFile();
        return;
      }
      if (action === "openSettings") {
        event.preventDefault();
        setSettingsTab("general");
        setSettingsOpen(true);
        return;
      }

      if (stage !== "cinema") return;
      event.preventDefault();

      switch (action) {
        case "playPause":
          void handleTogglePlay();
          break;
        case "seekBack5":
          void handleSeekRelative(-5);
          break;
        case "seekForward5":
          void handleSeekRelative(5);
          break;
        case "seekBack1":
          void handleSeekRelative(-1, "exact");
          break;
        case "seekForward1":
          void handleSeekRelative(1, "exact");
          break;
        case "seekKeyframeBack":
          void handleSeekKeyframe(-1);
          break;
        case "seekKeyframeForward":
          void handleSeekKeyframe(1);
          break;
        case "volumeUp": {
          const nextVol = Math.min(150, Math.round(telemetryRef.current.volume + 5));
          void handleSetVolume(nextVol);
          showToast(t("stage.toastVolume", { volume: nextVol }), "info", "volume");
          break;
        }
        case "volumeDown": {
          const nextVol = Math.max(0, Math.round(telemetryRef.current.volume - 5));
          void handleSetVolume(nextVol);
          showToast(t("stage.toastVolume", { volume: nextVol }), "info", "volume");
          break;
        }
        case "mute":
          void handleToggleMute();
          break;
        case "fullscreen":
          void handleToggleFullscreen();
          break;
        case "speedDown":
          void handleSetSpeed(Math.max(0.25, telemetryRef.current.speed - 0.25));
          break;
        case "speedUp":
          void handleSetSpeed(Math.min(4.0, telemetryRef.current.speed + 0.25));
          break;
        case "speedReset":
          void handleSetSpeed(1.0);
          break;
        case "screenshot":
          void handleScreenshot();
          break;
        case "cycleAudio":
          void ipc.mpvCommand(["cycle", "audio"]).then(() => refreshMediaMetadata());
          break;
        case "cycleSub":
          void ipc.mpvCommand(["cycle", "sub"]).then(() => refreshMediaMetadata());
          break;
        case "toggleSub":
          subVisibleRef.current = !subVisibleRef.current;
          void ipc.mpvSetProperty("sub-visibility", subVisibleRef.current);
          break;
        case "subDelayDown":
          void handleAdjustSubDelay(-0.1);
          break;
        case "subDelayUp":
          void handleAdjustSubDelay(0.1);
          break;
        case "prevTrack":
          void handlePrevTrack();
          break;
        case "nextTrack":
          void handleNextTrack(false);
          break;
        case "toggleDrawer":
          setDrawerOpen((prev) => !prev);
          break;
        case "toggleStats":
          setStatsOpen((prev) => !prev);
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    settingsOpen,
    homePluginSlotId,
    settings.keymap_preset,
    settings.custom_keymaps,
    stage,
    handlePickMediaFile,
    handleTogglePlay,
    handleSeekRelative,
    handleSeekKeyframe,
    handleSetVolume,
    handleToggleMute,
    handleToggleFullscreen,
    handleSetSpeed,
    handleScreenshot,
    handleAdjustSubDelay,
    handlePrevTrack,
    handleNextTrack,
    refreshMediaMetadata,
    showToast,
    t,
  ]);

  // Settings & Plugin Management Handlers
  const handleUpdateSettings = useCallback(
    async (patch: SettingsPatch) => {
      setSettings((prev) => ({ ...prev, ...patch }));
      try {
        const updated = await ipc.settingsUpdate(patch);
        setSettings(updated);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
      }
    },
    [setSettings, showToast]
  );

  const handleTogglePlugin = useCallback(
    async (pluginId: string, enabled: boolean) => {
      try {
        const updated = await ipc.pluginSetEnabled(pluginId, enabled);
        const nextList = plugins.map((p) => (p.id === pluginId ? updated : p));
        setPlugins(nextList);
        await runtime.syncPlugins(nextList);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
      }
    },
    [plugins, runtime, showToast]
  );

  const handleTogglePluginCapability = useCallback(
    async (pluginId: string, cap: PluginCapability) => {
      const target = plugins.find((p) => p.id === pluginId);
      if (!target) return;
      const has = target.granted_capabilities.includes(cap);
      const nextCaps = has
        ? target.granted_capabilities.filter((c) => c !== cap)
        : [...target.granted_capabilities, cap];
      try {
        const updated = await ipc.pluginSetCapabilities(pluginId, nextCaps);
        const nextList = plugins.map((p) => (p.id === pluginId ? updated : p));
        setPlugins(nextList);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
      }
    },
    [plugins, showToast]
  );

  const handleInstallPlugin = useCallback(async () => {
    try {
      const archivePath = await ipc.appPickPluginArchive();
      if (!archivePath) return;
      const installed = await ipc.pluginInstallFromPath(archivePath);
      const nextList = [...plugins.filter((p) => p.id !== installed.id), installed];
      setPlugins(nextList);
      await runtime.syncPlugins(nextList);
      showToast(t("settings.plugins.installedToast", { name: installed.name }), "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    }
  }, [plugins, runtime, showToast, t]);

  const handleUninstallPlugin = useCallback(
    async (pluginId: string) => {
      const target = plugins.find((p) => p.id === pluginId);
      try {
        await ipc.pluginUninstall(pluginId);
        const nextList = plugins.filter((p) => p.id !== pluginId);
        setPlugins(nextList);
        await runtime.syncPlugins(nextList);
        if (target) {
          showToast(t("settings.plugins.uninstalledToast", { name: target.name }), "info");
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
      }
    },
    [plugins, runtime, showToast, t]
  );

  const handleInvokeEmptyPluginSlot = useCallback(
    (slot: RegisteredPluginSlot) => {
      const existingSession = runtime.getActiveSessionForPlugin(slot.pluginId);
      if (existingSession) {
        handlePluginOpenWorkspace(existingSession.slotId);
        return;
      }
      if (slot.onClick) {
        void slot.onClick();
        return;
      }
      const matchingInspector = runtime
        .getSlots("inspector-tab")
        .find((s) => s.pluginId === slot.pluginId);
      if (matchingInspector) {
        setHomePluginSlotId(matchingInspector.id);
      }
    },
    [runtime, handlePluginOpenWorkspace]
  );

  const handleSlotBadgeChange = useCallback(
    (slotId: string, badge: string | undefined) => {
      const existing = runtime.getSlotById(slotId);
      if (!existing) return;
      existing.badge = badge;
      setPluginRevision((r) => r + 1);
    },
    [runtime]
  );

  const emptyStateSlots = runtime.getSlots("empty-state-action");
  const hudOverlaySlots = runtime.getSlots("hud-overlay");
  const toolbarSlots = runtime.getSlots("toolbar-action");
  const inspectorSlots = runtime.getSlots("inspector-tab");
  const settingsSlots = runtime.getSlots("settings-tab");
  const primaryActiveSession = runtime.getPrimaryActiveSession();

  const activeHomePluginSlot =
    stage === "home" && homePluginSlotId
      ? inspectorSlots.find(
          (slot) => slot.id === homePluginSlotId || slot.pluginId === homePluginSlotId
        ) ?? null
      : null;

  const activeHomePluginRecord = activeHomePluginSlot
    ? plugins.find((p) => p.id === activeHomePluginSlot.pluginId) ?? null
    : null;

  const activeWorkspaceSlot =
    stage === "workspace" && activeWorkspaceSlotId
      ? inspectorSlots.find(
          (slot) => slot.id === activeWorkspaceSlotId || slot.pluginId === activeWorkspaceSlotId
        ) ?? null
      : null;

  const activeWorkspacePluginRecord = activeWorkspaceSlot
    ? plugins.find((p) => p.id === activeWorkspaceSlot.pluginId) ?? null
    : null;

  useEffect(() => {
    if (homePluginSlotId && !activeHomePluginSlot && stage === "home") {
      setHomePluginSlotId(null);
    }
  }, [homePluginSlotId, activeHomePluginSlot, stage]);

  useEffect(() => {
    if (stage === "workspace" && !activeWorkspaceSlot) {
      setActiveWorkspaceSlotId(null);
      setStage("home");
    }
  }, [stage, activeWorkspaceSlot, setStage]);

  const pluginErrors: Record<string, string | undefined> = {};
  for (const p of plugins) {
    pluginErrors[p.id] = runtime.getPluginError(p.id);
  }

  return (
    <>
      {stage === "home" ? (
        <LaunchHome
          platform={platform}
          history={history}
          pluginSlots={emptyStateSlots}
          activeSession={primaryActiveSession}
          nativeDragOver={nativeDragOver}
          onPickFile={() => void handlePickMediaFile()}
          onOpenFile={(path, start) => {
            if (path.startsWith("http://") || path.startsWith("https://")) {
              void openMediaUrl(path, start);
            } else {
              void openMediaFile(path, start);
            }
          }}
          onOpenUrl={(url) => void openMediaUrl(url)}
          onClearHistory={() => {
            void ipc.historyClear().then(() => setHistory([]));
          }}
          onOpenSettings={(tab) => {
            setSettingsTab(tab ?? "general");
            setSettingsOpen(true);
          }}
          onInvokePluginSlot={handleInvokeEmptyPluginSlot}
          onOpenActiveSession={(session) => handlePluginOpenWorkspace(session.slotId)}
        />
      ) : stage === "workspace" && activeWorkspaceSlot ? (
        <PluginWorkspaceView
          platform={platform}
          slot={activeWorkspaceSlot}
          plugin={activeWorkspacePluginRecord}
          nativeDragOver={nativeDragOver}
          onReturnHome={() => {
            setStage("home");
            void refreshHistory();
          }}
          onOpenSettings={(tab) => {
            setSettingsTab(tab ?? "general");
            setSettingsOpen(true);
          }}
          onDropMediaPaths={(paths) => void handleOpenMediaPaths(paths)}
          onOpenUrl={(url) => void openMediaUrl(url)}
          onSlotBadgeChange={handleSlotBadgeChange}
        />
      ) : (
        <PlaybackStage
          platform={platform}
          settings={settings}
          telemetry={telemetry}
          tracks={tracks}
          chapters={chapters}
          playlist={playlist}
          fullscreen={fullscreen}
          drawerOpen={drawerOpen}
          activeDrawerTab={activeDrawerTab}
          statsOpen={statsOpen}
          canonicalSourceUrl={getCanonicalSourceUrl()}
          settingsOpen={settingsOpen}
          nativeDragOver={nativeDragOver}
          hudOverlaySlots={hudOverlaySlots}
          toolbarSlots={toolbarSlots}
          inspectorSlots={inspectorSlots}
          onSetDrawerOpen={setDrawerOpen}
          onSetDrawerTab={setActiveDrawerTab}
          onSetStatsOpen={setStatsOpen}
          onCopySource={handleCopyCurrentSource}
          onReturnHome={() => void handleReturnHome()}
          onOpenSettings={(tab) => {
            setSettingsTab(tab ?? "general");
            setSettingsOpen(true);
          }}
          onTogglePlay={() => void handleTogglePlay()}
          onSeekTo={(sec) => void handleSeekAbsolute(sec)}
          onSeekRelative={(delta, exact) =>
            void handleSeekRelative(delta, exact ? "exact" : undefined)
          }
          onSetVolume={(vol) => void handleSetVolume(vol)}
          onToggleMute={() => void handleToggleMute()}
          onSetSpeed={(spd) => void handleSetSpeed(spd)}
          onSelectAudioTrack={(id) => {
            void ipc.mpvSetProperty("aid", id).then(() => refreshMediaMetadata());
          }}
          onSelectSubtitleTrack={(id) => {
            void ipc.mpvSetProperty("sid", id).then(() => refreshMediaMetadata());
          }}
          onPickSubtitle={() => void handlePickSubtitle()}
          onAdjustSubDelay={(delta) => void handleAdjustSubDelay(delta)}
          onResetSubDelay={() => void handleResetSubDelay()}
          onAdjustSubScale={(delta) => void handleAdjustSubScale(delta)}
          onResetSubScale={() => void handleResetSubScale()}
          onScreenshot={() => void handleScreenshot()}
          onToggleFullscreen={() => void handleToggleFullscreen()}
          onDropMediaFile={(path) => void openMediaFile(path)}
          onDropMediaPaths={(paths) => void handleOpenMediaPaths(paths)}
          onDropSubtitleFile={(path) => void handleLoadSubtitle(path)}
          onPlayPlaylistIndex={(idx) => void playPlaylistIndex(idx, false)}
          onPrevTrack={() => void handlePrevTrack()}
          onNextTrack={() => void handleNextTrack(false)}
          onAddPlaylistFile={() => {
            void ipc.appPickMediaFiles().then(async (pickedList) => {
              if (!pickedList || pickedList.length === 0) return;
              const existing = new Set(playlistRef.current.items.map((i) => i.path));
              const additions = pickedList
                .filter((p) => !existing.has(p))
                .map((p) => ({ path: p, title: basenameFromPath(p), duration: null }));
              if (additions.length === 0) return;
              const nextState = await ipc.playlistSet({
                ...playlistRef.current,
                items: [...playlistRef.current.items, ...additions],
              });
              setPlaylist(nextState);
              showToast(t("stage.toastAddedPlaylist", { count: additions.length }), "success");
            });
          }}
          onAddPlaylistFolder={() => {
            void ipc.appPickMediaFolder().then(async (folder) => {
              if (!folder) return;
              const expanded = await ipc.playlistExpandPaths([folder]);
              if (expanded.length === 0) return;
              const existing = new Set(playlistRef.current.items.map((i) => i.path));
              const additions = expanded
                .filter((p) => !existing.has(p))
                .map((p) => ({ path: p, title: basenameFromPath(p), duration: null }));
              if (additions.length === 0) return;
              const nextState = await ipc.playlistSet({
                ...playlistRef.current,
                items: [...playlistRef.current.items, ...additions],
              });
              setPlaylist(nextState);
              showToast(t("stage.toastAddedPlaylist", { count: additions.length }), "success");
            });
          }}
          onAddPlaylistUrl={(rawUrl) => {
            const clean = rawUrl.trim();
            if (!clean) return;
            const normalized = /^BV[0-9A-Za-z]{8,16}$/i.test(clean)
              ? `https://www.bilibili.com/video/${clean}`
              : clean;
            if (!/^https?:\/\//i.test(normalized)) {
              showToast(t("stage.toastError", { message: "URL must start with http:// or https://" }), "warning");
              return;
            }
            const existingIdx = playlistRef.current.items.findIndex((i) => i.path === normalized);
            if (existingIdx >= 0) return;
            void ipc
              .playlistSet({
                ...playlistRef.current,
                items: [
                  ...playlistRef.current.items,
                  { path: normalized, title: basenameFromPath(normalized) || normalized, duration: null },
                ],
              })
              .then((nextState) => {
                setPlaylist(nextState);
                showToast(t("stage.toastAddedPlaylist", { count: 1 }), "success");
              });
          }}
          onRemovePlaylistItem={(idx) => {
            const cur = playlistRef.current;
            if (idx < 0 || idx >= cur.items.length) return;
            const nextItems = cur.items.filter((_, i) => i !== idx);
            let nextIndex = cur.current_index;
            if (nextItems.length === 0) {
              nextIndex = null;
            } else if (nextIndex !== null) {
              if (idx < nextIndex) nextIndex -= 1;
              else if (nextIndex >= nextItems.length) nextIndex = nextItems.length - 1;
            }
            void ipc
              .playlistSet({ ...cur, items: nextItems, current_index: nextIndex })
              .then(setPlaylist);
          }}
          onMovePlaylistItem={(fromIdx, toIdx) => {
            const cur = playlistRef.current;
            if (
              fromIdx < 0 ||
              toIdx < 0 ||
              fromIdx >= cur.items.length ||
              toIdx >= cur.items.length ||
              fromIdx === toIdx
            ) {
              return;
            }
            const nextItems = [...cur.items];
            const [moved] = nextItems.splice(fromIdx, 1);
            nextItems.splice(toIdx, 0, moved);
            let nextIndex = cur.current_index;
            if (nextIndex === fromIdx) nextIndex = toIdx;
            else if (nextIndex !== null) {
              if (fromIdx < nextIndex && toIdx >= nextIndex) nextIndex -= 1;
              else if (fromIdx > nextIndex && toIdx <= nextIndex) nextIndex += 1;
            }
            void ipc
              .playlistSet({ ...cur, items: nextItems, current_index: nextIndex })
              .then(setPlaylist);
          }}
          onCycleRepeatMode={() => {
            const cur = playlistRef.current;
            const order: ("off" | "all" | "one")[] = ["off", "all", "one"];
            const idx = order.indexOf(cur.repeat_mode ?? "off");
            const nextMode = order[(idx + 1) % order.length];
            void ipc.playlistSet({ ...cur, repeat_mode: nextMode }).then(setPlaylist);
          }}
          onToggleAutoPlayNext={(enabled) => {
            void handleUpdateSettings({ auto_play_next: enabled });
          }}
          onClearPlaylist={() => {
            void ipc
              .playlistSet({
                items: [],
                current_index: null,
                repeat_mode: playlistRef.current.repeat_mode ?? "off",
              })
              .then(setPlaylist);
          }}
          onSlotBadgeChange={handleSlotBadgeChange}
          onRefreshMetadata={() =>
            void refreshMediaMetadata(telemetryRef.current.path || undefined)
          }
        />
      )}

      <PluginLaunchModal
        slot={activeHomePluginSlot}
        plugin={activeHomePluginRecord}
        onClose={() => setHomePluginSlotId(null)}
        onSlotBadgeChange={handleSlotBadgeChange}
      />

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        settings={settings}
        platform={platform}
        plugins={plugins}
        pluginErrors={pluginErrors}
        settingsSlots={settingsSlots}
        onClose={() => setSettingsOpen(false)}
        onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
        onTogglePlugin={(id, enabled) => void handleTogglePlugin(id, enabled)}
        onTogglePluginCapability={(id, cap) => void handleTogglePluginCapability(id, cap)}
        onInstallPlugin={() => void handleInstallPlugin()}
        onUninstallPlugin={(id) => void handleUninstallPlugin(id)}
        onShowToast={showToast}
      />

      <ToastHost toasts={toasts} cinema={stage === "cinema"} />
    </>
  );
}

function TrayAppShell() {
  const [nativeOsTheme, setNativeOsTheme] = useState<"light" | "dark" | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    void ipc
      .appGetPlatformInfo()
      .then((plat) => {
        if (active && (plat.os_theme === "light" || plat.os_theme === "dark")) {
          setNativeOsTheme(plat.os_theme);
        }
      })
      .catch(() => {});

    let unlisten: (() => void) | null = null;
    void ipc
      .onOsThemeChanged((nextTheme) => {
        if (active && (nextTheme === "light" || nextTheme === "dark")) {
          setNativeOsTheme(nextTheme);
        }
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  return (
    <I18nProvider>
      <ThemeProvider nativeOsTheme={nativeOsTheme}>
        <TrayPopover />
      </ThemeProvider>
    </I18nProvider>
  );
}

export function App() {
  const initial = useMemo(() => getInitialQueryState(), []);

  if (initial.isTray) {
    return <TrayAppShell />;
  }

  return <MainAppShell />;
}

export default App;
