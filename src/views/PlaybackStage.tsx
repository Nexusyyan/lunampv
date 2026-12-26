import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  Check,
  Film,
  FolderOpen,
  FolderPlus,
  Gauge,
  Link2,
  ListVideo,
  Maximize2,
  Minimize2,
  Moon,
  PanelRight,
  Pause,
  Play,
  Plus,
  Repeat,
  Repeat1,
  Settings,
  SkipBack,
  SkipForward,
  Subtitles,
  Sun,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { CinemaContextMenu } from "../components/CinemaContextMenu";
import { MediaInfoOverlay } from "../components/MediaInfoOverlay";
import {
  PluginSlotIcon,
  PluginSlotMount,
  resolveSlotLabel,
} from "../components/PluginSlotHost";
import { Button } from "../components/ui/Button";
import { Switch } from "../components/ui/Switch";
import { WindowControls } from "../components/WindowControls";
import { cn } from "../lib/cn";
import {
  basenameFromPath,
  formatOffsetSeconds,
  formatProgressPercent,
  formatSpeed,
  formatTimecode,
  isSubtitlePath,
} from "../lib/format";
import { useI18n } from "../lib/i18n";
import { ipc, isTauriRuntime } from "../lib/ipc";
import { getEffectiveShortcutLabel } from "../lib/keymaps";
import { useTheme } from "../lib/theme";
import type {
  AppSettings,
  ChapterInfo,
  MpvTelemetry,
  PlatformInfo,
  PlaylistState,
  TrackInfo,
} from "../types/ipc";
import type { RegisteredPluginSlot } from "../types/plugin";
import type { SettingsTabId } from "./SettingsModal";

const SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

type ActivePopover = null | "speed" | "tracks";

interface PlaybackStageProps {
  platform: PlatformInfo;
  settings: AppSettings;
  telemetry: MpvTelemetry;
  tracks: TrackInfo[];
  chapters: ChapterInfo[];
  playlist: PlaylistState;
  fullscreen: boolean;
  drawerOpen: boolean;
  activeDrawerTab: string;
  statsOpen?: boolean;
  canonicalSourceUrl?: string | null;
  settingsOpen?: boolean;
  nativeDragOver?: boolean;
  hudOverlaySlots: RegisteredPluginSlot[];
  toolbarSlots: RegisteredPluginSlot[];
  inspectorSlots: RegisteredPluginSlot[];
  onSetDrawerOpen: (open: boolean) => void;
  onSetDrawerTab: (tab: string) => void;
  onSetStatsOpen?: (open: boolean) => void;
  onCopySource?: () => void;
  onReturnHome: () => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onTogglePlay: () => void;
  onSeekTo: (seconds: number) => void;
  onSeekRelative?: (delta: number, exact?: boolean) => void;
  onSetVolume: (volume: number) => void;
  onToggleMute: () => void;
  onSetSpeed: (speed: number) => void;
  onSelectAudioTrack: (id: number) => void;
  onSelectSubtitleTrack: (id: number | "no") => void;
  onPickSubtitle: () => void;
  onAdjustSubDelay: (delta: number) => void;
  onResetSubDelay: () => void;
  onAdjustSubScale: (delta: number) => void;
  onResetSubScale: () => void;
  onScreenshot: () => void;
  onToggleFullscreen: () => void;
  onDropMediaFile: (path: string) => void;
  onDropMediaPaths?: (paths: string[]) => void;
  onDropSubtitleFile: (path: string) => void;
  onPlayPlaylistIndex: (index: number) => void;
  onPrevTrack?: () => void;
  onNextTrack?: () => void;
  onAddPlaylistFile: () => void;
  onAddPlaylistFolder?: () => void;
  onAddPlaylistUrl?: (url: string) => void;
  onRemovePlaylistItem?: (index: number) => void;
  onMovePlaylistItem?: (fromIndex: number, toIndex: number) => void;
  onCycleRepeatMode?: () => void;
  onToggleAutoPlayNext?: (enabled: boolean) => void;
  onClearPlaylist: () => void;
  onSlotBadgeChange: (slotId: string, badge: string | undefined) => void;
  onRefreshMetadata?: () => void;
}

export function PlaybackStage({
  platform,
  settings,
  telemetry,
  tracks,
  chapters,
  playlist,
  fullscreen,
  drawerOpen,
  activeDrawerTab,
  statsOpen = false,
  canonicalSourceUrl = null,
  settingsOpen = false,
  nativeDragOver = false,
  hudOverlaySlots,
  toolbarSlots,
  inspectorSlots,
  onSetDrawerOpen,
  onSetDrawerTab,
  onSetStatsOpen,
  onCopySource,
  onReturnHome,
  onOpenSettings,
  onTogglePlay,
  onSeekTo,
  onSeekRelative,
  onSetVolume,
  onToggleMute,
  onSetSpeed,
  onSelectAudioTrack,
  onSelectSubtitleTrack,
  onPickSubtitle,
  onAdjustSubDelay,
  onResetSubDelay,
  onAdjustSubScale,
  onResetSubScale,
  onScreenshot,
  onToggleFullscreen,
  onDropMediaFile,
  onDropMediaPaths,
  onDropSubtitleFile,
  onPlayPlaylistIndex,
  onPrevTrack,
  onNextTrack,
  onAddPlaylistFile,
  onAddPlaylistFolder,
  onAddPlaylistUrl,
  onRemovePlaylistItem,
  onMovePlaylistItem,
  onCycleRepeatMode,
  onToggleAutoPlayNext,
  onClearPlaylist,
  onSlotBadgeChange,
  onRefreshMetadata,
}: PlaybackStageProps) {
  const { t, locale } = useI18n();
  const { resolved: theme, toggleTheme } = useTheme();
  const [hudVisible, setHudVisible] = useState(true);
  const [isHoveringHud, setIsHoveringHud] = useState(false);
  const [activePopover, setActivePopover] = useState<ActivePopover>(null);
  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isAdjustingVolume, setIsAdjustingVolume] = useState(false);
  const [playlistUrlDraft, setPlaylistUrlDraft] = useState("");
  const volumeFadeTimerRef = useRef<number | null>(null);

  // Seekbar hover thumbnail preview state
  const seekBarRef = useRef<HTMLDivElement | null>(null);
  const [hoverSeek, setHoverSeek] = useState<{
    time: number;
    leftPx: number;
    thumbSrc: string;
    chapterTitle: string | null;
  } | null>(null);
  const thumbCacheRef = useRef<Map<number, string>>(new Map());
  const lastThumbFetchMsRef = useRef<number>(0);

  // Drawer tab keyboard refs
  const tabRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  // Native glass rect sync ref
  const hudRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);

  const dragActive = isDragOver || nativeDragOver;

  // Note: drawerOpen intentionally does NOT pin the bottom HUD so subtitles stay unobstructed
  // while chatting in Watch Together or inspecting playlist/shaders.
  const shouldStayVisible =
    telemetry.pause ||
    telemetry.video_width === 0 ||
    isHoveringHud ||
    activePopover !== null ||
    contextMenuPos !== null ||
    settingsOpen ||
    dragActive ||
    settings.auto_hide_ms <= 0;

  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (shouldStayVisible) {
      setHudVisible(true);
      return;
    }
    hideTimerRef.current = window.setTimeout(() => {
      setHudVisible(false);
    }, Math.max(800, settings.auto_hide_ms));
  }, [shouldStayVisible, settings.auto_hide_ms]);

  const wakeHud = useCallback(() => {
    setHudVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    scheduleHide();
    return () => {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
      }
    };
  }, [scheduleHide]);

  useEffect(() => {
    return () => {
      if (volumeFadeTimerRef.current !== null) {
        window.clearTimeout(volumeFadeTimerRef.current);
      }
    };
  }, []);

  // Synchronize macOS native traffic lights visibility with HUD visibility during playback
  useEffect(() => {
    if (platform.os !== "macos") return;
    const shouldHideTrafficLights = !hudVisible && !fullscreen && !settingsOpen;
    void ipc.windowSetTrafficLightsHidden(shouldHideTrafficLights);
  }, [platform.os, hudVisible, fullscreen, settingsOpen]);

  // Always restore traffic lights cleanly on unmount
  useEffect(() => {
    if (platform.os !== "macos") return;
    return () => {
      void ipc.windowSetTrafficLightsHidden(false);
    };
  }, [platform.os]);

  // Clear thumbnail cache whenever media path changes
  useEffect(() => {
    thumbCacheRef.current.clear();
  }, [telemetry.path]);

  // Refresh tracks/chapters on demand if user opens Tracks view before initial demux populated them
  useEffect(() => {
    if (!onRefreshMetadata) return;
    if ((drawerOpen && activeDrawerTab === "tracks") || activePopover === "tracks") {
      if (tracks.length === 0 && (telemetry.video_width > 0 || telemetry.duration > 0)) {
        onRefreshMetadata();
      }
    }
  }, [
    drawerOpen,
    activeDrawerTab,
    activePopover,
    tracks.length,
    telemetry.video_width,
    telemetry.duration,
    onRefreshMetadata,
  ]);

  // Sync macOS native NSVisualEffectView glass rect when glass_mode === "native"
  useEffect(() => {
    if (settings.glass_mode !== "native") {
      void ipc.windowSetNativeGlassRect({
        visible: false,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        radius: 20,
      });
      return;
    }
    const el = hudRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      void ipc.windowSetNativeGlassRect({
        visible: hudVisible && rect.width > 0 && rect.height > 0,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        radius: 20,
      });
    };
    sync();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    window.addEventListener("resize", sync);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", sync);
      void ipc.windowSetNativeGlassRect({
        visible: false,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        radius: 20,
      });
    };
  }, [settings.glass_mode, hudVisible, drawerOpen]);

  // Stage click vs double-click handling
  const handleStageClick = () => {
    if (contextMenuPos !== null) {
      setContextMenuPos(null);
      return;
    }
    if (activePopover !== null) {
      setActivePopover(null);
      return;
    }
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      return;
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      onTogglePlay();
      wakeHud();
    }, 200);
  };

  const handleStageContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setActivePopover(null);
    const isKeyboardOrigin = event.clientX === 0 && event.clientY === 0;
    const x = isKeyboardOrigin
      ? Math.round((typeof window !== "undefined" ? window.innerWidth : 1280) / 2)
      : event.clientX;
    const y = isKeyboardOrigin
      ? Math.round((typeof window !== "undefined" ? window.innerHeight : 720) / 2)
      : event.clientY;
    setContextMenuPos({ x, y });
    wakeHud();
  };

  const handleStageDoubleClick = () => {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    onToggleFullscreen();
    wakeHud();
  };

  // Drag & drop directly onto playback stage (video or subtitle)
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!isDragOver) setIsDragOver(true);
    wakeHud();
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    const files = event.dataTransfer.files;
    if (!files || files.length === 0) return;
    const droppedPaths: string[] = [];
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i] as File & { path?: string };
      const p = f.path || f.name;
      if (p) droppedPaths.push(p);
    }
    if (droppedPaths.length === 0) return;
    if (droppedPaths.length === 1 && isSubtitlePath(droppedPaths[0])) {
      onDropSubtitleFile(droppedPaths[0]);
      return;
    }
    if (droppedPaths.length > 1 && onDropMediaPaths) {
      onDropMediaPaths(droppedPaths);
    } else {
      onDropMediaFile(droppedPaths[0]);
    }
  };

  // Chapter lookup for hover timestamp
  const findChapterAt = useCallback(
    (timeSecs: number): string | null => {
      if (chapters.length === 0) return null;
      let matched: ChapterInfo | null = null;
      for (const ch of chapters) {
        if (ch.time <= timeSecs) {
          matched = ch;
        } else {
          break;
        }
      }
      return matched ? matched.title : null;
    },
    [chapters]
  );

  const handleSeekBarMouseMove = (event: ReactMouseEvent<HTMLDivElement>) => {
    const el = seekBarRef.current;
    if (!el || telemetry.duration <= 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const hoverTime = ratio * telemetry.duration;
    const halfCard = 80;
    const clampedLeft = Math.max(halfCard, Math.min(rect.width - halfCard, ratio * rect.width));
    const bucket = Math.floor(hoverTime / 2) * 2;
    const cached = thumbCacheRef.current.get(bucket) ?? "";
    const chapterTitle = findChapterAt(hoverTime);

    setHoverSeek({
      time: hoverTime,
      leftPx: clampedLeft,
      thumbSrc: cached,
      chapterTitle,
    });

    const now = Date.now();
    if (!cached && telemetry.path && now - lastThumbFetchMsRef.current >= 160) {
      lastThumbFetchMsRef.current = now;
      void ipc
        .mpvGetThumbnail(telemetry.path, bucket, 160)
        .then((dataUrl) => {
          if (!dataUrl) return;
          if (thumbCacheRef.current.size > 48) {
            const firstKey = thumbCacheRef.current.keys().next().value;
            if (firstKey !== undefined) thumbCacheRef.current.delete(firstKey);
          }
          thumbCacheRef.current.set(bucket, dataUrl);
          setHoverSeek((prev) =>
            prev && Math.floor(prev.time / 2) * 2 === bucket
              ? { ...prev, thumbSrc: dataUrl }
              : prev
          );
        })
        .catch(() => {
          // Graceful fallback when thumbnail extraction is unavailable
        });
    }
  };

  const handleSeekBarClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const el = seekBarRef.current;
    if (!el || telemetry.duration <= 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    onSeekTo(ratio * telemetry.duration);
    wakeHud();
  };

  const handleSeekBarKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (telemetry.duration <= 0) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const isFine = Boolean(event.shiftKey);
    const step = isFine ? 1 : 5;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      if (onSeekRelative) {
        onSeekRelative(-step, isFine);
      } else {
        onSeekTo(Math.max(0, telemetry.time_pos - step));
      }
      wakeHud();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      if (onSeekRelative) {
        onSeekRelative(step, isFine);
      } else {
        onSeekTo(Math.min(telemetry.duration, telemetry.time_pos + step));
      }
      wakeHud();
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      onSeekTo(0);
      wakeHud();
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      onSeekTo(telemetry.duration);
      wakeHud();
    }
  };

  const beginVolumeAdjust = () => {
    if (volumeFadeTimerRef.current !== null) {
      window.clearTimeout(volumeFadeTimerRef.current);
      volumeFadeTimerRef.current = null;
    }
    setIsAdjustingVolume(true);
  };

  const endVolumeAdjust = () => {
    if (volumeFadeTimerRef.current !== null) {
      window.clearTimeout(volumeFadeTimerRef.current);
    }
    volumeFadeTimerRef.current = window.setTimeout(() => {
      setIsAdjustingVolume(false);
      volumeFadeTimerRef.current = null;
    }, 600);
  };

  const videoTracks = useMemo(
    () => tracks.filter((tr) => (tr.type ?? tr.track_type) === "video"),
    [tracks]
  );
  const audioTracks = useMemo(
    () => tracks.filter((tr) => (tr.type ?? tr.track_type) === "audio"),
    [tracks]
  );
  const subTracks = useMemo(
    () => tracks.filter((tr) => (tr.type ?? tr.track_type) === "sub"),
    [tracks]
  );

  const activePluginDrawerSlot = useMemo(
    () =>
      inspectorSlots.find(
        (s) => s.id === activeDrawerTab || s.pluginId === activeDrawerTab
      ) ?? null,
    [inspectorSlots, activeDrawerTab]
  );

  const resolvedDrawerTabId = activePluginDrawerSlot
    ? activePluginDrawerSlot.id
    : activeDrawerTab === "playlist"
      ? "playlist"
      : "tracks";

  const drawerTabIds = useMemo(
    () => ["tracks", "playlist", ...inspectorSlots.map((slot) => slot.id)],
    [inspectorSlots]
  );

  const handleDrawerTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const idx = drawerTabIds.indexOf(resolvedDrawerTabId);
    if (idx < 0 || drawerTabIds.length <= 1) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight") {
      nextIdx = (idx + 1) % drawerTabIds.length;
    } else if (event.key === "ArrowLeft") {
      nextIdx = (idx - 1 + drawerTabIds.length) % drawerTabIds.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = drawerTabIds.length - 1;
    }
    if (nextIdx !== null) {
      event.preventDefault();
      event.stopPropagation();
      const targetId = drawerTabIds[nextIdx];
      onSetDrawerTab(targetId);
      tabRefs.current.get(targetId)?.focus();
    }
  };

  const shortcutLabels = useMemo(
    () => ({
      playPause: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "playPause",
        platform.os,
        settings.custom_keymaps
      ),
      mute: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "mute",
        platform.os,
        settings.custom_keymaps
      ),
      screenshot: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "screenshot",
        platform.os,
        settings.custom_keymaps
      ),
      fullscreen: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "fullscreen",
        platform.os,
        settings.custom_keymaps
      ),
      toggleStats: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "toggleStats",
        platform.os,
        settings.custom_keymaps
      ),
      toggleDrawer: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "toggleDrawer",
        platform.os,
        settings.custom_keymaps
      ),
      openSettings: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "openSettings",
        platform.os,
        settings.custom_keymaps
      ),
      prevTrack: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "prevTrack",
        platform.os,
        settings.custom_keymaps
      ),
      nextTrack: getEffectiveShortcutLabel(
        settings.keymap_preset,
        "nextTrack",
        platform.os,
        settings.custom_keymaps
      ),
    }),
    [settings.keymap_preset, settings.custom_keymaps, platform.os]
  );

  const mediaTitle =
    telemetry.media_title || basenameFromPath(telemetry.filename || telemetry.path) || t("app.name");
  const progressPct = formatProgressPercent(telemetry.time_pos, telemetry.duration);
  const isVolumeBoosted = !telemetry.mute && telemetry.volume > 100;
  const volumeSliderFillPct = telemetry.mute ? 0 : Math.min(100, Math.max(0, telemetry.volume));
  const showVolumeReadout = isAdjustingVolume || isVolumeBoosted;

  const hudGlassClass =
    settings.glass_mode === "native"
      ? "luna-cinema-hud luna-cinema-hud-native"
      : settings.glass_mode === "opaque"
        ? "luna-cinema-hud luna-cinema-hud-opaque"
        : platform.supports_backdrop_blur
          ? "luna-cinema-hud luna-cinema-hud-blur"
          : "luna-cinema-hud luna-cinema-hud-win";

  const drawerGlassClass =
    settings.glass_mode === "opaque"
      ? "luna-cinema-drawer luna-cinema-hud-opaque"
      : platform.supports_backdrop_blur
        ? "luna-cinema-drawer luna-cinema-drawer-blur"
        : "luna-cinema-drawer luna-cinema-hud-win";

  return (
    <div
      data-cinema-theme={theme}
      className="luna-cinema-context relative w-screen h-screen overflow-hidden select-none"
      onMouseMove={wakeHud}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Browser preview simulated cinema backdrop so Layer A visual audits verify real glass frost */}
      {!isTauriRuntime() && telemetry.video_width > 0 && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-0 pointer-events-none"
          style={{
            background:
              "radial-gradient(circle at 68% 30%, rgba(76, 124, 214, 0.34), transparent 46%), radial-gradient(circle at 24% 66%, rgba(34, 62, 112, 0.42), transparent 52%), linear-gradient(160deg, #060a14 0%, #0d1629 48%, #070b14 100%)",
          }}
        >
          <svg
            viewBox="0 0 1440 900"
            preserveAspectRatio="xMidYMid slice"
            className="w-full h-full opacity-75"
          >
            <defs>
              <radialGradient id="preview-moon" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#dbeafe" stopOpacity="0.92" />
                <stop offset="45%" stopColor="#8ab4f8" stopOpacity="0.34" />
                <stop offset="100%" stopColor="#8ab4f8" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="preview-ridge" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#1e2d4a" stopOpacity="0.72" />
                <stop offset="100%" stopColor="#050811" stopOpacity="0.96" />
              </linearGradient>
            </defs>
            <circle cx="980" cy="240" r="190" fill="url(#preview-moon)" />
            <circle cx="980" cy="240" r="54" fill="#eef4ff" opacity="0.88" />
            <path
              d="M0 640 Q 260 510 520 595 T 1040 545 T 1440 605 L 1440 900 L 0 900 Z"
              fill="url(#preview-ridge)"
            />
            <path
              d="M0 730 Q 380 650 760 720 T 1440 690 L 1440 900 L 0 900 Z"
              fill="#070b14"
              opacity="0.88"
            />
          </svg>
        </div>
      )}

      {/* Opaque black pre-frame cover while video_width === 0 (prevents Windows Single-HWND bleed-through) */}
      {telemetry.video_width === 0 && (
        <div
          data-testid="pre-frame-cover"
          className="fixed inset-0 z-10 bg-black flex flex-col items-center justify-center gap-2 pointer-events-none"
        >
          {Boolean(telemetry.path) && !telemetry.idle_active && (
            <span className="text-[13px] text-[var(--color-cinema-text-secondary)]">
              {t("stage.preFrameLoading")}
            </span>
          )}
        </div>
      )}

      {/* Transparent click/dblclick/context-menu hit area over native libmpv video */}
      <div
        role="presentation"
        data-testid="cinema-stage-surface"
        onClick={handleStageClick}
        onDoubleClick={handleStageDoubleClick}
        onContextMenu={handleStageContextMenu}
        className={cn(
          "fixed inset-0 z-10",
          hudVisible ? "cursor-default" : "cursor-none"
        )}
      />

      {/* Shift+I / Context-Menu Media Info & Live Playback Telemetry Overlay */}
      <MediaInfoOverlay
        open={statsOpen}
        telemetry={telemetry}
        canonicalSourceUrl={canonicalSourceUrl}
        shortcutLabel={shortcutLabels.toggleStats}
        onClose={() => onSetStatsOpen?.(false)}
      />

      {/* Custom Cinema Right-Click Context Menu */}
      <CinemaContextMenu
        position={contextMenuPos}
        paused={telemetry.pause}
        muted={telemetry.mute}
        speed={telemetry.speed}
        fullscreen={fullscreen}
        drawerOpen={drawerOpen}
        statsOpen={statsOpen}
        hasSource={Boolean(canonicalSourceUrl || telemetry.path)}
        hasPlaylistNav={playlist.items.length > 1}
        shortcuts={shortcutLabels}
        onClose={() => setContextMenuPos(null)}
        onReopen={(x, y) => setContextMenuPos({ x, y })}
        onTogglePlay={onTogglePlay}
        onToggleMute={onToggleMute}
        onSetSpeed={onSetSpeed}
        onPrevTrack={onPrevTrack}
        onNextTrack={onNextTrack}
        onOpenTracks={() => {
          onSetDrawerTab("tracks");
          onSetDrawerOpen(true);
        }}
        onPickSubtitle={onPickSubtitle}
        onScreenshot={onScreenshot}
        onToggleFullscreen={onToggleFullscreen}
        onToggleStats={() => onSetStatsOpen?.(!statsOpen)}
        onToggleDrawer={() => onSetDrawerOpen(!drawerOpen)}
        onCopySource={() => onCopySource?.()}
        onOpenSettings={() => onOpenSettings("general")}
        onReturnHome={onReturnHome}
      />

      {/* Plugin hud-overlay slot layer (pointer-events: none, above video, below HUD) */}
      <div
        data-testid="hud-overlay-layer"
        className="fixed inset-0 z-20 pointer-events-none overflow-hidden"
      >
        {hudOverlaySlots.map((slot) => (
          <PluginSlotMount
            key={slot.id}
            slot={slot}
            locale={locale}
            theme="dark"
            onBadgeChange={onSlotBadgeChange}
            className="absolute inset-0 pointer-events-none"
          />
        ))}
      </div>

      {/* Drag-and-drop translucent indicator */}
      {dragActive && (
        <div
          data-testid="stage-drag-overlay"
          className="fixed inset-0 z-40 pointer-events-none flex items-center justify-center bg-black/45"
        >
          <div className="luna-cinema-popover px-5 py-3 text-[13.5px] font-medium text-[var(--cinema-text-primary)]">
            {t("stage.dropSubtitleHint")}
          </div>
        </div>
      )}

      {/* Auto-hiding 44px Top Translucent Bar */}
      <header
        data-tauri-drag-region
        onMouseEnter={() => setIsHoveringHud(true)}
        onMouseLeave={() => setIsHoveringHud(false)}
        className={cn(
          "luna-cinema-topbar luna-hud-transition fixed top-0 inset-x-0 h-[44px] z-30 flex items-center justify-between pr-3",
          platform.os === "macos" && !fullscreen ? "pl-[92px]" : "pl-3",
          hudVisible ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-2 pointer-events-none"
        )}
      >
        <div className="flex items-center gap-2 min-w-0" data-tauri-drag-region="false">
          <Button
            variant="cinema"
            size="icon"
            onClick={onReturnHome}
            aria-label={t("stage.backHome")}
            title={t("stage.backHome")}
          >
            <ArrowLeft size={16} strokeWidth={1.75} />
          </Button>
          <span
            data-tauri-drag-region
            className="text-[13.5px] font-medium text-[var(--cinema-text-primary)] truncate max-w-[52vw]"
          >
            {mediaTitle}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0" data-tauri-drag-region="false">
          <Button
            variant="cinema"
            size="icon"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? t("titlebar.themeLight") : t("titlebar.themeDark")}
            title={theme === "dark" ? t("titlebar.themeLight") : t("titlebar.themeDark")}
          >
            {theme === "dark" ? (
              <Sun size={15} strokeWidth={1.75} />
            ) : (
              <Moon size={15} strokeWidth={1.75} />
            )}
          </Button>
          <Button
            variant="cinema"
            size="icon"
            onClick={() => onOpenSettings("general")}
            aria-label={t("titlebar.settings")}
            title={t("titlebar.settings")}
          >
            <Settings size={15} strokeWidth={1.75} />
          </Button>
          <WindowControls os={platform.os} cinema />
        </div>
      </header>

      {/* Bottom Centered Floating Lunar-Glass Pill HUD (uses CSS variables for zero drawer overlap) */}
      <div
        data-testid="cinema-hud-frame"
        data-drawer-open={drawerOpen ? "true" : "false"}
        className="luna-hud-frame fixed bottom-[10px] left-[var(--luna-drawer-gap)] z-30 flex justify-center pointer-events-none"
      >
        <div
          ref={hudRef}
          data-testid="cinema-hud"
          onMouseEnter={() => setIsHoveringHud(true)}
          onMouseLeave={() => {
            setIsHoveringHud(false);
            setHoverSeek(null);
          }}
          className={cn(
            hudGlassClass,
            "luna-hud-transition w-full max-w-[720px] min-w-0 px-3.5 py-2 flex flex-col gap-1.5",
            hudVisible
              ? "opacity-100 translate-y-0 pointer-events-auto"
              : "opacity-0 translate-y-3 pointer-events-none"
          )}
        >
          {/* Row 1: Interactive Seekbar + 160x90 Hover Thumbnail Preview + Tabular Timecodes */}
          <div className="flex items-center gap-3 min-w-0">
            <span className="luna-telemetry text-[var(--cinema-text-primary)] min-w-[44px] text-left shrink-0">
              {formatTimecode(telemetry.time_pos)}
            </span>

            <div
              ref={seekBarRef}
              role="slider"
              tabIndex={0}
              aria-label={t("stage.seek")}
              aria-valuemin={0}
              aria-valuemax={Math.round(telemetry.duration || 0)}
              aria-valuenow={Math.round(telemetry.time_pos || 0)}
              aria-valuetext={`${formatTimecode(telemetry.time_pos)} / ${formatTimecode(telemetry.duration)}`}
              onMouseMove={handleSeekBarMouseMove}
              onMouseLeave={() => setHoverSeek(null)}
              onClick={handleSeekBarClick}
              onKeyDown={handleSeekBarKeyDown}
              className="relative flex-1 min-w-0 h-5 flex items-center cursor-pointer group focus-visible:outline-2 focus-visible:outline-[var(--cinema-accent)] rounded"
            >
              {/* 160x90 Hover Thumbnail Preview Card */}
              {hoverSeek && (
                <div
                  data-testid="seek-thumbnail-preview"
                  className="pointer-events-none absolute bottom-7 -translate-x-1/2 z-40 flex flex-col items-center"
                  style={{ left: `${hoverSeek.leftPx}px` }}
                >
                  <div className="w-[160px] h-[90px] rounded-[var(--radius-md)] overflow-hidden border border-white/20 bg-[#0b101b] shadow-[0_14px_34px_rgba(0,0,0,0.62)] relative">
                    {hoverSeek.thumbSrc ? (
                      <img
                        src={hoverSeek.thumbSrc}
                        alt=""
                        className="w-full h-full object-cover block"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center bg-[#0f1625] text-[#94a3b8]">
                        <Film size={20} strokeWidth={1.5} />
                      </div>
                    )}
                    <div
                      className="absolute inset-x-0 bottom-0 px-2 py-1 flex items-center justify-between gap-1.5"
                      style={{
                        background:
                          "linear-gradient(to top, rgba(6, 10, 18, 0.88), rgba(6, 10, 18, 0))",
                      }}
                    >
                      <span className="luna-telemetry text-[11px] text-[#f8fafc]">
                        {formatTimecode(hoverSeek.time)}
                      </span>
                      {hoverSeek.chapterTitle && (
                        <span className="text-[10.5px] text-[#cbd5e1] truncate">
                          {hoverSeek.chapterTitle}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Seek Track */}
              <div className="relative w-full h-1.5 rounded-full bg-[var(--cinema-track-bg)] overflow-hidden">
                <div
                  className="h-full bg-[var(--cinema-accent)] rounded-full"
                  style={{ width: `${progressPct}%` }}
                />
                {telemetry.duration > 0 &&
                  chapters.map((ch) => {
                    const left = formatProgressPercent(ch.time, telemetry.duration);
                    if (left <= 0.5 || left >= 99.5) return null;
                    return (
                      <span
                        key={ch.index}
                        aria-hidden="true"
                        className="absolute top-0 bottom-0 w-[2px] bg-[var(--cinema-chapter-tick)]"
                        style={{ left: `${left}%` }}
                      />
                    );
                  })}
              </div>

              {/* Scrubber Handle */}
              <span
                aria-hidden="true"
                className="luna-fast-transition absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-[var(--cinema-thumb-bg)] shadow-[var(--cinema-thumb-shadow)] opacity-0 group-hover:opacity-100"
                style={{ left: `${progressPct}%` }}
              />
            </div>

            <span className="luna-telemetry text-[var(--cinema-text-secondary)] min-w-[44px] text-right shrink-0">
              {formatTimecode(telemetry.duration)}
            </span>
          </div>

          {/* Row 2: Balanced Transport & Controls */}
          <div className="flex items-center justify-between gap-2 min-w-0">
            {/* Left: Prev / Play-Pause / Next + Volume */}
            <div className="flex items-center gap-1.5 shrink-0">
              {playlist.items.length > 1 && onPrevTrack && (
                <Button
                  variant="cinema"
                  size="icon"
                  onClick={onPrevTrack}
                  aria-label={t("stage.prevTrack")}
                  title={
                    shortcutLabels.prevTrack
                      ? `${t("stage.prevTrack")} (${shortcutLabels.prevTrack})`
                      : t("stage.prevTrack")
                  }
                  className="w-7 h-8"
                >
                  <SkipBack size={14} strokeWidth={2} />
                </Button>
              )}

              <Button
                variant="cinema"
                size="icon"
                onClick={onTogglePlay}
                aria-label={telemetry.pause ? t("stage.play") : t("stage.pause")}
                title={telemetry.pause ? t("stage.play") : t("stage.pause")}
                className="w-9 h-8 bg-[var(--cinema-play-bg)] hover:bg-[var(--cinema-play-hover)]"
              >
                {telemetry.pause ? (
                  <Play size={16} strokeWidth={2} className="translate-x-[1px]" />
                ) : (
                  <Pause size={16} strokeWidth={2} />
                )}
              </Button>

              {playlist.items.length > 1 && onNextTrack && (
                <Button
                  variant="cinema"
                  size="icon"
                  onClick={onNextTrack}
                  aria-label={t("stage.nextTrack")}
                  title={
                    shortcutLabels.nextTrack
                      ? `${t("stage.nextTrack")} (${shortcutLabels.nextTrack})`
                      : t("stage.nextTrack")
                  }
                  className="w-7 h-8"
                >
                  <SkipForward size={14} strokeWidth={2} />
                </Button>
              )}

              <Button
                variant="cinema"
                size="icon"
                onClick={onToggleMute}
                aria-label={telemetry.mute ? t("stage.unmute") : t("stage.mute")}
                title={telemetry.mute ? t("stage.unmute") : t("stage.mute")}
              >
                {telemetry.mute || telemetry.volume <= 0 ? (
                  <VolumeX size={16} strokeWidth={1.75} />
                ) : (
                  <Volume2 size={16} strokeWidth={1.75} />
                )}
              </Button>

              <div className="flex items-center gap-2">
                <div className="relative w-[76px] h-4 flex items-center">
                  <div className="w-full h-1 rounded-full bg-[var(--cinema-track-bg)] overflow-hidden">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        isVolumeBoosted ? "bg-[var(--cinema-warning)]" : "bg-[var(--cinema-vol-fill)]"
                      )}
                      style={{ width: `${volumeSliderFillPct}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    aria-label={t("stage.volume")}
                    aria-valuetext={`${telemetry.mute ? 0 : Math.round(telemetry.volume)}%`}
                    min={0}
                    max={100}
                    step={1}
                    value={telemetry.mute ? 0 : Math.min(100, Math.round(telemetry.volume))}
                    onPointerDown={beginVolumeAdjust}
                    onPointerUp={endVolumeAdjust}
                    onBlur={endVolumeAdjust}
                    onChange={(e) => {
                      beginVolumeAdjust();
                      onSetVolume(Number(e.target.value));
                    }}
                    className="luna-range absolute inset-0 w-full h-full"
                  />
                </div>
                {showVolumeReadout && (
                  <span
                    data-testid="hud-volume-readout"
                    className={cn(
                      "luna-telemetry text-[11px] tabular-nums",
                      isVolumeBoosted
                        ? "px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--cinema-warning)]/18 text-[var(--cinema-warning)] font-semibold"
                        : "text-[var(--cinema-text-secondary)] w-8 text-right"
                    )}
                  >
                    {telemetry.mute ? "0%" : `${Math.round(telemetry.volume)}%`}
                  </span>
                )}
              </div>
            </div>

            {/* Right: Grouped controls [Speed|Tracks] | [Plugins] | [Screenshot|Drawer|Fullscreen] */}
            <div className="relative flex items-center gap-1 min-w-0 shrink">
              {/* Group 1: Speed & Audio/Subtitles */}
              <div className="relative shrink-0">
                <Button
                  variant="cinema"
                  size="sm"
                  active={activePopover === "speed" || Math.abs(telemetry.speed - 1) > 0.01}
                  onClick={() => setActivePopover((prev) => (prev === "speed" ? null : "speed"))}
                  aria-label={t("stage.speed")}
                  className="h-8 px-2 luna-telemetry"
                >
                  <Gauge size={14} strokeWidth={1.75} />
                  <span>{formatSpeed(telemetry.speed)}</span>
                </Button>

                {activePopover === "speed" && (
                  <div className="luna-cinema-popover absolute bottom-11 right-0 w-[132px] p-1.5 flex flex-col gap-0.5 z-50">
                    {SPEED_OPTIONS.map((spd) => {
                      const selected = Math.abs(telemetry.speed - spd) < 0.02;
                      return (
                        <button
                          key={spd}
                          type="button"
                          onClick={() => {
                            onSetSpeed(spd);
                            setActivePopover(null);
                          }}
                          className={cn(
                            "w-full flex items-center justify-between px-2.5 py-1.5 rounded-[var(--radius-sm)] text-[12.5px] luna-telemetry cursor-pointer border-0",
                            selected
                              ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                              : "bg-transparent text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
                          )}
                        >
                          <span>{formatSpeed(spd)}</span>
                          {selected && <Check size={13} />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="relative shrink-0">
                <Button
                  variant="cinema"
                  size="icon"
                  active={activePopover === "tracks"}
                  onClick={() => setActivePopover((prev) => (prev === "tracks" ? null : "tracks"))}
                  aria-label={t("stage.tracks")}
                  title={t("stage.tracks")}
                >
                  <Subtitles size={16} strokeWidth={1.75} />
                </Button>

                {activePopover === "tracks" && (
                  <div className="luna-cinema-popover absolute bottom-11 right-0 w-[290px] max-h-[380px] overflow-y-auto luna-scroll p-3 flex flex-col gap-3 z-50">
                    {/* Audio section */}
                    <div className="flex flex-col gap-1">
                      <div className="text-[11.5px] font-medium text-[var(--cinema-text-muted)] px-1">
                        {t("stage.audioTracks")}
                      </div>
                      {audioTracks.length === 0 ? (
                        <div className="text-[12px] text-[var(--cinema-text-muted)] px-1.5 py-1">
                          {t("stage.noAudioTracks")}
                        </div>
                      ) : (
                        audioTracks.map((tr) => (
                          <button
                            key={`audio-${tr.id}`}
                            type="button"
                            onClick={() => onSelectAudioTrack(tr.id)}
                            className={cn(
                              "w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                              tr.selected
                                ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                                : "bg-transparent text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
                            )}
                          >
                            <span className="truncate">
                              {tr.title || t("stage.audioTrackFallback", { id: tr.id })}
                              {tr.lang ? ` (${tr.lang})` : ""}
                            </span>
                            {tr.selected && <Check size={13} className="shrink-0" />}
                          </button>
                        ))
                      )}
                    </div>

                    {/* Subtitles section */}
                    <div className="flex flex-col gap-1 pt-2 border-t border-[var(--cinema-hairline-soft)]">
                      <div className="text-[11.5px] font-medium text-[var(--cinema-text-muted)] px-1">
                        {t("stage.subtitleTracks")}
                      </div>
                      <button
                        type="button"
                        onClick={() => onSelectSubtitleTrack("no")}
                        className={cn(
                          "w-full flex items-center justify-between px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                          subTracks.every((tr) => !tr.selected)
                            ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                            : "bg-transparent text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
                        )}
                      >
                        <span>{t("common.off")}</span>
                        {subTracks.every((tr) => !tr.selected) && <Check size={13} />}
                      </button>
                      {subTracks.map((tr) => (
                        <button
                          key={`sub-${tr.id}`}
                          type="button"
                          onClick={() => onSelectSubtitleTrack(tr.id)}
                          className={cn(
                            "w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                            tr.selected
                              ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                              : "bg-transparent text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
                          )}
                        >
                          <span className="truncate">
                            {tr.title || t("stage.subtitleTrackFallback", { id: tr.id })}
                            {tr.lang ? ` (${tr.lang})` : ""}
                          </span>
                          {tr.selected && <Check size={13} className="shrink-0" />}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => {
                          setActivePopover(null);
                          onPickSubtitle();
                        }}
                        className="mt-1 w-full flex items-center gap-1.5 px-2 py-1.5 rounded-[var(--radius-sm)] text-[12px] text-[var(--cinema-accent)] hover:bg-[var(--cinema-surface-hover)] cursor-pointer bg-transparent border-0"
                      >
                        <Plus size={13} />
                        <span>{t("stage.loadSubtitle")}</span>
                      </button>
                    </div>

                    {/* Delay & Scale quick adjustments */}
                    <div className="flex flex-col gap-2 pt-2 border-t border-[var(--cinema-hairline-soft)]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-[var(--cinema-text-secondary)]">{t("stage.subDelay")}</span>
                        <div className="flex items-center gap-1">
                          <Button variant="cinema" size="sm" onClick={() => onAdjustSubDelay(-0.1)}>
                            -0.1s
                          </Button>
                          <button
                            type="button"
                            onClick={onResetSubDelay}
                            className="luna-telemetry px-1.5 py-0.5 text-[var(--cinema-text-primary)] bg-[var(--cinema-surface-item)] rounded-[var(--radius-xs)] cursor-pointer border-0 min-w-[54px] text-center"
                          >
                            {formatOffsetSeconds(telemetry.sub_delay)}
                          </button>
                          <Button variant="cinema" size="sm" onClick={() => onAdjustSubDelay(0.1)}>
                            +0.1s
                          </Button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-[var(--cinema-text-secondary)]">{t("stage.subScale")}</span>
                        <div className="flex items-center gap-1">
                          <Button variant="cinema" size="sm" onClick={() => onAdjustSubScale(-0.1)}>
                            -
                          </Button>
                          <button
                            type="button"
                            onClick={onResetSubScale}
                            className="luna-telemetry px-1.5 py-0.5 text-[var(--cinema-text-primary)] bg-[var(--cinema-surface-item)] rounded-[var(--radius-xs)] cursor-pointer border-0 min-w-[54px] text-center"
                          >
                            {telemetry.sub_scale.toFixed(2)}x
                          </button>
                          <Button variant="cinema" size="sm" onClick={() => onAdjustSubScale(0.1)}>
                            +
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Group 2: Plugin toolbar-action slots */}
              {toolbarSlots.length > 0 && (
                <>
                  <span aria-hidden="true" className="w-[1px] h-4 bg-[var(--cinema-hairline)] mx-0.5 shrink-0" />
                  {toolbarSlots.map((slot) => {
                    const label = resolveSlotLabel(slot);
                    const isDrawerSelected =
                      drawerOpen &&
                      (activeDrawerTab === slot.pluginId ||
                        activePluginDrawerSlot?.pluginId === slot.pluginId);
                    const isSlotActive = Boolean(slot.active) || isDrawerSelected;
                    return (
                      <Button
                        key={slot.id}
                        variant="cinema"
                        size="icon"
                        active={isSlotActive}
                        aria-pressed={slot.active !== undefined ? Boolean(slot.active) : isDrawerSelected}
                        onClick={() => {
                          if (slot.onClick) {
                            void slot.onClick();
                          } else {
                            const matching = inspectorSlots.find(
                              (s) => s.pluginId === slot.pluginId
                            );
                            const targetTab = matching ? matching.id : slot.pluginId;
                            if (drawerOpen && activeDrawerTab === targetTab) {
                              onSetDrawerOpen(false);
                            } else {
                              onSetDrawerTab(targetTab);
                              onSetDrawerOpen(true);
                            }
                          }
                        }}
                        aria-label={label}
                        title={label}
                        className="relative shrink-0"
                      >
                        <PluginSlotIcon name={slot.icon} size={15} />
                        {(slot.badge || slot.active) && (
                          <span
                            aria-hidden="true"
                            className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[var(--cinema-accent)]"
                          />
                        )}
                      </Button>
                    );
                  })}
                </>
              )}

              {/* Group 3: Screenshot | Drawer | Fullscreen */}
              <span aria-hidden="true" className="w-[1px] h-4 bg-[var(--cinema-hairline)] mx-0.5 shrink-0" />

              <Button
                variant="cinema"
                size="icon"
                onClick={onScreenshot}
                aria-label={t("stage.screenshot")}
                title={t("stage.screenshot")}
                className="shrink-0"
              >
                <Camera size={15} strokeWidth={1.75} />
              </Button>

              <Button
                variant="cinema"
                size="icon"
                active={drawerOpen}
                onClick={() => onSetDrawerOpen(!drawerOpen)}
                aria-label={t("stage.drawer")}
                title={t("stage.drawer")}
                className="shrink-0"
              >
                <PanelRight size={15} strokeWidth={1.75} />
              </Button>

              <Button
                variant="cinema"
                size="icon"
                onClick={onToggleFullscreen}
                aria-label={fullscreen ? t("stage.exitFullscreen") : t("stage.fullscreen")}
                title={fullscreen ? t("stage.exitFullscreen") : t("stage.fullscreen")}
                className="shrink-0"
              >
                {fullscreen ? (
                  <Minimize2 size={15} strokeWidth={1.75} />
                ) : (
                  <Maximize2 size={15} strokeWidth={1.75} />
                )}
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Right-Side Floating Glass Inspector Sheet (320px, rests cleanly above centered HUD pill) */}
      {drawerOpen && (
        <aside
          data-testid="inspector-drawer"
          data-hud-visible={hudVisible ? "true" : "false"}
          aria-label={t("stage.drawer")}
          onMouseEnter={() => setIsHoveringHud(true)}
          onMouseLeave={() => setIsHoveringHud(false)}
          className={cn(
            drawerGlassClass,
            "luna-drawer-enter luna-drawer-sheet fixed top-[56px] right-[var(--luna-drawer-gap)] w-[var(--luna-drawer-w)] z-35 flex flex-col overflow-hidden"
          )}
        >
          {/* Single-Row Compact Tab Strip: Core text tabs + Plugin icon buttons with tooltips */}
          <div className="flex items-center justify-between gap-1.5 px-2.5 py-2 border-b border-[var(--cinema-hairline-soft)]">
            <div
              role="tablist"
              aria-label={t("stage.drawer")}
              onKeyDown={handleDrawerTabKeyDown}
              className="flex-1 flex items-center gap-1 min-w-0 flex-nowrap overflow-hidden"
            >
              <button
                ref={(el) => {
                  tabRefs.current.set("tracks", el);
                }}
                id="drawer-tab-tracks"
                type="button"
                role="tab"
                tabIndex={resolvedDrawerTabId === "tracks" ? 0 : -1}
                aria-selected={resolvedDrawerTabId === "tracks"}
                aria-controls="drawer-panel-tracks"
                onClick={() => onSetDrawerTab("tracks")}
                className={cn(
                  "px-2.5 py-1 rounded-[var(--radius-sm)] text-[12px] font-medium leading-[1.25] whitespace-nowrap cursor-pointer border-0 shrink-0 focus-visible:outline-2 focus-visible:outline-[var(--cinema-accent)]",
                  resolvedDrawerTabId === "tracks"
                    ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-text-primary)]"
                    : "bg-transparent text-[var(--cinema-text-secondary)] hover:bg-[var(--cinema-surface-hover)]"
                )}
              >
                {t("drawer.tracks")}
              </button>
              <button
                ref={(el) => {
                  tabRefs.current.set("playlist", el);
                }}
                id="drawer-tab-playlist"
                type="button"
                role="tab"
                tabIndex={resolvedDrawerTabId === "playlist" ? 0 : -1}
                aria-selected={resolvedDrawerTabId === "playlist"}
                aria-controls="drawer-panel-playlist"
                onClick={() => onSetDrawerTab("playlist")}
                className={cn(
                  "px-2.5 py-1 rounded-[var(--radius-sm)] text-[12px] font-medium leading-[1.25] whitespace-nowrap cursor-pointer border-0 shrink-0 focus-visible:outline-2 focus-visible:outline-[var(--cinema-accent)]",
                  resolvedDrawerTabId === "playlist"
                    ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-text-primary)]"
                    : "bg-transparent text-[var(--cinema-text-secondary)] hover:bg-[var(--cinema-surface-hover)]"
                )}
              >
                {t("drawer.playlist")}
              </button>

              {inspectorSlots.length > 0 && (
                <span aria-hidden="true" className="w-[1px] h-4 bg-[var(--cinema-hairline)] mx-0.5 shrink-0" />
              )}

              {inspectorSlots.map((slot) => {
                const isSelected = activePluginDrawerSlot?.id === slot.id;
                const label = resolveSlotLabel(slot);
                return (
                  <button
                    key={slot.id}
                    ref={(el) => {
                      tabRefs.current.set(slot.id, el);
                    }}
                    id={`drawer-tab-${slot.id}`}
                    type="button"
                    role="tab"
                    tabIndex={isSelected ? 0 : -1}
                    aria-selected={isSelected}
                    aria-controls={`drawer-panel-${slot.id}`}
                    aria-label={label}
                    title={label}
                    onClick={() => onSetDrawerTab(slot.id)}
                    className={cn(
                      "relative h-7 w-7 rounded-[var(--radius-sm)] flex items-center justify-center cursor-pointer border-0 shrink-0 focus-visible:outline-2 focus-visible:outline-[var(--cinema-accent)]",
                      isSelected
                        ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                        : "bg-transparent text-[var(--cinema-text-secondary)] hover:bg-[var(--cinema-surface-hover)] hover:text-[var(--cinema-text-primary)]"
                    )}
                  >
                    <PluginSlotIcon name={slot.icon} size={15} />
                    {slot.badge && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[var(--cinema-accent)]"
                      />
                    )}
                  </button>
                );
              })}
            </div>
            <Button
              variant="cinema"
              size="icon"
              onClick={() => onSetDrawerOpen(false)}
              aria-label={t("drawer.close")}
              className="h-7 w-7 shrink-0"
            >
              <X size={14} />
            </Button>
          </div>

          {/* Drawer Body with accessible tabpanel role */}
          <div
            role="tabpanel"
            id={`drawer-panel-${resolvedDrawerTabId}`}
            aria-labelledby={`drawer-tab-${resolvedDrawerTabId}`}
            className="flex-1 overflow-y-auto luna-scroll p-3.5"
          >
            {resolvedDrawerTabId === "tracks" && (
              <div className="flex flex-col gap-4">
                {/* Video Track Summary: clean 2-row key-value metadata */}
                <div className="flex flex-col gap-1.5">
                  <h3 className="m-0 text-[12px] font-medium text-[var(--cinema-text-muted)]">
                    {t("drawer.videoTrack")}
                  </h3>
                  {videoTracks.map((tr) => (
                    <div
                      key={`v-${tr.id}`}
                      className="px-3 py-2.5 rounded-[var(--radius-sm)] bg-[var(--cinema-surface-item)] border border-[var(--cinema-hairline-soft)] text-[12.5px] text-[var(--cinema-text-primary)] flex flex-col gap-2"
                    >
                      <span className="font-medium truncate">
                        {tr.title || t("stage.videoTrackFallback", { id: tr.id })}
                      </span>
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11.5px]">
                        <div className="flex flex-col gap-0.5 min-w-0">
                          <span className="text-[10.5px] text-[var(--cinema-text-muted)]">
                            {t("drawer.metaResolution")}
                          </span>
                          <span className="luna-telemetry text-[var(--cinema-text-primary)] truncate">
                            {telemetry.video_width}x{telemetry.video_height}
                          </span>
                        </div>
                        <div className="flex flex-col gap-0.5 min-w-0">
                          <span className="text-[10.5px] text-[var(--cinema-text-muted)]">
                            {t("drawer.metaRenderer")}
                          </span>
                          <span className="luna-telemetry text-[var(--cinema-text-primary)] truncate">
                            {telemetry.current_vo || "-"}
                          </span>
                        </div>
                        <div className="col-span-2 flex items-center justify-between gap-2 pt-1.5 border-t border-[var(--cinema-hairline-soft)]">
                          <span className="text-[10.5px] text-[var(--cinema-text-muted)]">
                            {t("drawer.metaHwdec")}
                          </span>
                          <span className="luna-telemetry text-[var(--cinema-text-secondary)] truncate">
                            {telemetry.hwdec_current || t("drawer.hwdecSoftware")}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Audio Tracks */}
                <div className="flex flex-col gap-1">
                  <h3 className="m-0 text-[12px] font-medium text-[var(--cinema-text-muted)]">
                    {t("drawer.audioTrack")}
                  </h3>
                  {audioTracks.length === 0 ? (
                    <div className="text-[12px] text-[var(--cinema-text-muted)]">{t("stage.noAudioTracks")}</div>
                  ) : (
                    audioTracks.map((tr) => (
                      <button
                        key={`da-${tr.id}`}
                        type="button"
                        onClick={() => onSelectAudioTrack(tr.id)}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                          tr.selected
                            ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                            : "bg-[var(--cinema-surface-subtle)] text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
                        )}
                      >
                        <span className="truncate">
                          {tr.title || t("stage.audioTrackFallback", { id: tr.id })}
                          {tr.lang ? ` (${tr.lang})` : ""}
                        </span>
                        {tr.selected && <Check size={13} className="shrink-0" />}
                      </button>
                    ))
                  )}
                </div>

                {/* Subtitle Tracks */}
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between">
                    <h3 className="m-0 text-[12px] font-medium text-[var(--cinema-text-muted)]">
                      {t("drawer.subtitleTrack")}
                    </h3>
                    <button
                      type="button"
                      onClick={onPickSubtitle}
                      className="text-[11.5px] text-[var(--cinema-accent)] hover:underline cursor-pointer bg-transparent border-0 p-0"
                    >
                      + {t("common.external")}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectSubtitleTrack("no")}
                    className={cn(
                      "w-full flex items-center justify-between px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                      subTracks.every((tr) => !tr.selected)
                        ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                        : "bg-[var(--cinema-surface-subtle)] text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
                    )}
                  >
                    <span>{t("common.off")}</span>
                    {subTracks.every((tr) => !tr.selected) && <Check size={13} />}
                  </button>
                  {subTracks.map((tr) => (
                    <button
                      key={`ds-${tr.id}`}
                      type="button"
                      onClick={() => onSelectSubtitleTrack(tr.id)}
                      className={cn(
                        "w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                        tr.selected
                          ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                          : "bg-[var(--cinema-surface-subtle)] text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
                      )}
                    >
                      <span className="truncate">
                        {tr.title || t("stage.subtitleTrackFallback", { id: tr.id })}
                        {tr.lang ? ` (${tr.lang})` : ""}
                      </span>
                      {tr.selected && <Check size={13} className="shrink-0" />}
                    </button>
                  ))}
                </div>

                {/* Chapters */}
                {chapters.length > 0 && (
                  <div className="flex flex-col gap-1">
                    <h3 className="m-0 text-[12px] font-medium text-[var(--cinema-text-muted)]">
                      {t("drawer.chapters")}
                    </h3>
                    {chapters.map((ch) => (
                      <button
                        key={`ch-${ch.index}`}
                        type="button"
                        onClick={() => onSeekTo(ch.time)}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-left text-[12.5px] bg-[var(--cinema-surface-subtle)] text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)] cursor-pointer border-0"
                      >
                        <span className="truncate">{ch.title}</span>
                        <span className="luna-telemetry text-[11.5px] text-[var(--cinema-text-muted)] shrink-0">
                          {formatTimecode(ch.time)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {resolvedDrawerTabId === "playlist" && (
              <div className="flex flex-col gap-3">
                {/* Action Toolbar: Multi-File, Folder, Clear */}
                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="cinema"
                      size="sm"
                      onClick={onAddPlaylistFile}
                      className="bg-[var(--cinema-surface-item)]"
                    >
                      <FolderPlus size={13} />
                      <span>{t("drawer.playlistAdd")}</span>
                    </Button>
                    {onAddPlaylistFolder && (
                      <Button
                        variant="cinema"
                        size="sm"
                        onClick={onAddPlaylistFolder}
                        className="bg-[var(--cinema-surface-subtle)]"
                      >
                        <FolderOpen size={13} />
                        <span>{t("drawer.playlistAddFolder")}</span>
                      </Button>
                    )}
                  </div>
                  {playlist.items.length > 0 && (
                    <Button variant="cinema" size="sm" onClick={onClearPlaylist}>
                      <Trash2 size={13} />
                      <span>{t("drawer.playlistClear")}</span>
                    </Button>
                  )}
                </div>

                {/* Inline Online URL Queue Input */}
                {onAddPlaylistUrl && (
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const clean = playlistUrlDraft.trim();
                      if (!clean) return;
                      onAddPlaylistUrl(clean);
                      setPlaylistUrlDraft("");
                    }}
                  >
                    <input
                      type="url"
                      value={playlistUrlDraft}
                      onChange={(e) => setPlaylistUrlDraft(e.target.value)}
                      placeholder={t("drawer.playlistAddUrlPlaceholder")}
                      className="flex-1 min-w-0 h-8 px-2.5 rounded-[var(--radius-sm)] bg-[var(--cinema-input-bg)] border border-[var(--cinema-input-border)] text-[12px] text-[var(--cinema-text-primary)] placeholder:text-[var(--cinema-text-muted)] focus:outline-none focus:border-[var(--cinema-accent)]"
                    />
                    <Button
                      variant="cinema"
                      size="sm"
                      type="submit"
                      disabled={!playlistUrlDraft.trim()}
                      className="h-8 px-2.5 bg-[var(--cinema-surface-item)] shrink-0"
                    >
                      <Link2 size={12} />
                      <span>{t("drawer.playlistAddUrlBtn")}</span>
                    </Button>
                  </form>
                )}

                {/* Auto-Play Next & Repeat Mode Strip */}
                <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] bg-[var(--cinema-surface-subtle)] border border-[var(--cinema-hairline-soft)]">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[12px] text-[var(--cinema-text-secondary)] truncate">
                      {t("drawer.playlistAutoNext")}
                    </span>
                    {onToggleAutoPlayNext && (
                      <Switch
                        checked={settings.auto_play_next ?? true}
                        ariaLabel={t("drawer.playlistAutoNext")}
                        onChange={onToggleAutoPlayNext}
                      />
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {onCycleRepeatMode && (
                      <Button
                        variant="cinema"
                        size="sm"
                        onClick={onCycleRepeatMode}
                        className={cn(
                          "h-6 px-2 text-[11px]",
                          playlist.repeat_mode && playlist.repeat_mode !== "off"
                            ? "bg-[var(--cinema-surface-active)] text-[var(--cinema-accent)]"
                            : "bg-[var(--cinema-surface-item)] text-[var(--cinema-text-secondary)]"
                        )}
                      >
                        {playlist.repeat_mode === "one" ? (
                          <Repeat1 size={12} />
                        ) : (
                          <Repeat size={12} />
                        )}
                        <span>
                          {playlist.repeat_mode === "one"
                            ? t("drawer.playlistRepeatOne")
                            : playlist.repeat_mode === "all"
                              ? t("drawer.playlistRepeatAll")
                              : t("drawer.playlistRepeatOff")}
                        </span>
                      </Button>
                    )}
                    {playlist.items.length > 0 && (
                      <span className="luna-telemetry text-[11px] text-[var(--cinema-text-muted)]">
                        {(playlist.current_index ?? 0) + 1}/{playlist.items.length}
                      </span>
                    )}
                  </div>
                </div>

                {playlist.items.length === 0 ? (
                  <div className="py-8 text-center text-[12.5px] text-[var(--cinema-text-muted)] flex flex-col items-center gap-2">
                    <ListVideo size={20} strokeWidth={1.5} />
                    <span>{t("drawer.playlistEmpty")}</span>
                  </div>
                ) : (
                  <ul className="m-0 p-0 list-none flex flex-col gap-1">
                    {playlist.items.map((item, idx) => {
                      const active =
                        playlist.current_index === idx ||
                        (playlist.current_index === null &&
                          (item.path === telemetry.path || item.path === canonicalSourceUrl));
                      const isOnlineItem = /^https?:\/\//i.test(item.path);
                      return (
                        <li
                          key={`${item.path}-${idx}`}
                          className={cn(
                            "group flex items-center gap-1 rounded-[var(--radius-sm)] pr-1",
                            active
                              ? "bg-[var(--cinema-surface-active)]"
                              : "bg-[var(--cinema-surface-subtle)] hover:bg-[var(--cinema-surface-hover)]"
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => onPlayPlaylistIndex(idx)}
                            title={item.title}
                            className={cn(
                              "flex-1 min-w-0 flex items-center justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0 bg-transparent",
                              active
                                ? "text-[var(--cinema-accent)] font-medium"
                                : "text-[var(--cinema-text-primary)]"
                            )}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <span className="luna-telemetry text-[11px] text-[var(--cinema-text-muted)] w-5 shrink-0">
                                {String(idx + 1).padStart(2, "0")}
                              </span>
                              <span className="truncate">{item.title}</span>
                              {isOnlineItem && (
                                <span className="text-[10px] px-1 py-0.2 rounded bg-[var(--cinema-surface-item)] text-[var(--cinema-text-muted)] shrink-0">
                                  URL
                                </span>
                              )}
                            </span>
                            {item.duration ? (
                              <span className="luna-telemetry text-[11px] text-[var(--cinema-text-muted)] shrink-0">
                                {formatTimecode(item.duration)}
                              </span>
                            ) : null}
                          </button>

                          <div className="flex items-center gap-0.5 opacity-60 group-hover:opacity-100 shrink-0">
                            {onMovePlaylistItem && idx > 0 && (
                              <button
                                type="button"
                                aria-label={t("drawer.playlistMoveUp")}
                                title={t("drawer.playlistMoveUp")}
                                onClick={() => onMovePlaylistItem(idx, idx - 1)}
                                className="w-6 h-6 rounded border-0 bg-transparent text-[var(--cinema-text-secondary)] hover:bg-[var(--cinema-surface-hover)] flex items-center justify-center cursor-pointer"
                              >
                                <ArrowUp size={11} />
                              </button>
                            )}
                            {onMovePlaylistItem && idx + 1 < playlist.items.length && (
                              <button
                                type="button"
                                aria-label={t("drawer.playlistMoveDown")}
                                title={t("drawer.playlistMoveDown")}
                                onClick={() => onMovePlaylistItem(idx, idx + 1)}
                                className="w-6 h-6 rounded border-0 bg-transparent text-[var(--cinema-text-secondary)] hover:bg-[var(--cinema-surface-hover)] flex items-center justify-center cursor-pointer"
                              >
                                <ArrowDown size={11} />
                              </button>
                            )}
                            {onRemovePlaylistItem && (
                              <button
                                type="button"
                                aria-label={t("drawer.playlistRemove")}
                                title={t("drawer.playlistRemove")}
                                onClick={() => onRemovePlaylistItem(idx)}
                                className="w-6 h-6 rounded border-0 bg-transparent text-[var(--cinema-text-secondary)] hover:bg-[var(--cinema-surface-hover)] hover:text-[var(--cinema-danger)] flex items-center justify-center cursor-pointer"
                              >
                                <X size={11} />
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            {activePluginDrawerSlot && (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--cinema-hairline-soft)]">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[var(--cinema-accent)] shrink-0">
                      <PluginSlotIcon name={activePluginDrawerSlot.icon} size={14} />
                    </span>
                    <span className="text-[13px] font-semibold text-[var(--cinema-text-primary)] truncate">
                      {resolveSlotLabel(activePluginDrawerSlot)}
                    </span>
                  </div>
                  {activePluginDrawerSlot.badge && (
                    <span className="luna-telemetry text-[10.5px] px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--cinema-surface-item)] text-[var(--cinema-accent)] shrink-0">
                      {activePluginDrawerSlot.badge}
                    </span>
                  )}
                </div>
                <PluginSlotMount
                  slot={activePluginDrawerSlot}
                  locale={locale}
                  theme={theme}
                  surface="cinema"
                  onBadgeChange={onSlotBadgeChange}
                />
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
