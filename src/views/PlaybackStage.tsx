import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ArrowLeft,
  Camera,
  Check,
  Film,
  FolderPlus,
  Gauge,
  ListVideo,
  Maximize2,
  Minimize2,
  PanelRight,
  Pause,
  Play,
  Plus,
  Settings,
  Subtitles,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { Button } from "../components/ui/Button";
import {
  PluginSlotIcon,
  PluginSlotMount,
  resolveSlotLabel,
} from "../components/PluginSlotHost";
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
import type {
  AppSettings,
  ChapterInfo,
  MpvTelemetry,
  PlatformInfo,
  PlaylistState,
  TrackInfo,
} from "../types/ipc";
import type { RegisteredPluginSlot } from "../types/plugin";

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
  hudOverlaySlots: RegisteredPluginSlot[];
  toolbarSlots: RegisteredPluginSlot[];
  inspectorSlots: RegisteredPluginSlot[];
  onSetDrawerOpen: (open: boolean) => void;
  onSetDrawerTab: (tab: string) => void;
  onReturnHome: () => void;
  onOpenSettings: (tab?: "general" | "plugins" | "keymaps") => void;
  onTogglePlay: () => void;
  onSeekTo: (seconds: number) => void;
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
  onDropSubtitleFile: (path: string) => void;
  onPlayPlaylistIndex: (index: number) => void;
  onAddPlaylistFile: () => void;
  onClearPlaylist: () => void;
  onSlotBadgeChange: (slotId: string, badge: string | undefined) => void;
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
  hudOverlaySlots,
  toolbarSlots,
  inspectorSlots,
  onSetDrawerOpen,
  onSetDrawerTab,
  onReturnHome,
  onOpenSettings,
  onTogglePlay,
  onSeekTo,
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
  onDropSubtitleFile,
  onPlayPlaylistIndex,
  onAddPlaylistFile,
  onClearPlaylist,
  onSlotBadgeChange,
}: PlaybackStageProps) {
  const { t, locale } = useI18n();
  const [hudVisible, setHudVisible] = useState(true);
  const [isHoveringHud, setIsHoveringHud] = useState(false);
  const [activePopover, setActivePopover] = useState<ActivePopover>(null);
  const [isDragOver, setIsDragOver] = useState(false);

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

  // Native glass rect sync ref
  const hudRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);

  const shouldStayVisible =
    telemetry.pause ||
    telemetry.video_width === 0 ||
    isHoveringHud ||
    drawerOpen ||
    activePopover !== null ||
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

  // Clear thumbnail cache whenever media path changes
  useEffect(() => {
    thumbCacheRef.current.clear();
  }, [telemetry.path]);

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
    const file = files[0] as File & { path?: string };
    const filePath = file.path || file.name;
    if (!filePath) return;
    if (isSubtitlePath(filePath)) {
      onDropSubtitleFile(filePath);
    } else {
      onDropMediaFile(filePath);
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

  const mediaTitle =
    telemetry.media_title || basenameFromPath(telemetry.filename || telemetry.path) || t("app.name");
  const progressPct = formatProgressPercent(telemetry.time_pos, telemetry.duration);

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
          <span className="text-[13px] text-[var(--color-cinema-text-secondary)]">
            {t("stage.preFrameLoading")}
          </span>
        </div>
      )}

      {/* Transparent click/dblclick hit area over native libmpv video */}
      <div
        role="presentation"
        onClick={handleStageClick}
        onDoubleClick={handleStageDoubleClick}
        className={cn(
          "fixed inset-0 z-10",
          hudVisible ? "cursor-default" : "cursor-none"
        )}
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
      {isDragOver && (
        <div className="fixed inset-0 z-40 pointer-events-none flex items-center justify-center bg-black/45">
          <div className="luna-cinema-popover px-5 py-3 text-[13.5px] font-medium text-[#f8fafc]">
            {t("stage.dropSubtitleHint")}
          </div>
        </div>
      )}

      {/* Auto-hiding 44px Top Translucent Scrim */}
      <header
        data-tauri-drag-region
        onMouseEnter={() => setIsHoveringHud(true)}
        onMouseLeave={() => setIsHoveringHud(false)}
        className={cn(
          "luna-hud-transition fixed top-0 inset-x-0 h-[44px] z-30 flex items-center justify-between pr-3",
          platform.os === "macos" ? "pl-[76px]" : "pl-3",
          hudVisible ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-2 pointer-events-none"
        )}
        style={{
          background: "linear-gradient(to bottom, rgba(8, 12, 20, 0.72), rgba(8, 12, 20, 0))",
        }}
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
            className="text-[13.5px] font-medium text-[#f8fafc] truncate max-w-[52vw]"
          >
            {mediaTitle}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0" data-tauri-drag-region="false">
          <button
            type="button"
            onClick={() => onOpenSettings("keymaps")}
            className="h-6 px-2 rounded-[var(--radius-xs)] bg-white/10 hover:bg-white/18 text-[11.5px] font-medium text-[#cbd5e1] cursor-pointer border-0"
          >
            {settings.keymap_preset === "potplayer" ? "PotPlayer" : "IINA"}
          </button>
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

      {/* Bottom Centered Floating Lunar-Glass Pill HUD (constrained to unobstructed stage width when drawer is open) */}
      <div
        data-testid="cinema-hud-frame"
        data-drawer-open={drawerOpen ? "true" : "false"}
        className={cn(
          "fixed bottom-[20px] left-4 z-30 flex justify-center pointer-events-none",
          drawerOpen ? "right-[332px]" : "right-4"
        )}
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
            "luna-hud-transition w-full max-w-[720px] px-4 py-3 flex flex-col gap-2.5",
            hudVisible
              ? "opacity-100 translate-y-0 pointer-events-auto"
              : "opacity-0 translate-y-3 pointer-events-none"
          )}
        >
        {/* Row 1: Interactive Seekbar + 160x90 Hover Thumbnail Preview + Tabular Timecodes */}
        <div className="flex items-center gap-3">
          <span className="luna-telemetry text-[#f8fafc] min-w-[44px] text-left">
            {formatTimecode(telemetry.time_pos)}
          </span>

          <div
            ref={seekBarRef}
            role="slider"
            tabIndex={0}
            aria-label={t("stage.play")}
            aria-valuemin={0}
            aria-valuemax={Math.round(telemetry.duration || 0)}
            aria-valuenow={Math.round(telemetry.time_pos || 0)}
            onMouseMove={handleSeekBarMouseMove}
            onMouseLeave={() => setHoverSeek(null)}
            onClick={handleSeekBarClick}
            className="relative flex-1 h-5 flex items-center cursor-pointer group"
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
            <div className="relative w-full h-1.5 rounded-full bg-[var(--color-cinema-track-bg)] overflow-hidden">
              <div
                className="h-full bg-[var(--color-dark-accent)] rounded-full"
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
                      className="absolute top-0 bottom-0 w-[2px] bg-white/55"
                      style={{ left: `${left}%` }}
                    />
                  );
                })}
            </div>

            {/* Scrubber Handle */}
            <span
              aria-hidden="true"
              className="luna-fast-transition absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-[#f8fafc] shadow-[0_1px_5px_rgba(0,0,0,0.55)] opacity-0 group-hover:opacity-100"
              style={{ left: `${progressPct}%` }}
            />
          </div>

          <span className="luna-telemetry text-[#cbd5e1] min-w-[44px] text-right">
            {formatTimecode(telemetry.duration)}
          </span>
        </div>

        {/* Row 2: Balanced Transport & Controls */}
        <div className="flex items-center justify-between gap-2">
          {/* Left: Play/Pause + Volume */}
          <div className="flex items-center gap-1.5">
            <Button
              variant="cinema"
              size="icon"
              onClick={onTogglePlay}
              aria-label={telemetry.pause ? t("stage.play") : t("stage.pause")}
              title={telemetry.pause ? t("stage.play") : t("stage.pause")}
              className="w-9 h-8 bg-white/12 hover:bg-white/20"
            >
              {telemetry.pause ? (
                <Play size={16} strokeWidth={2} className="translate-x-[1px]" />
              ) : (
                <Pause size={16} strokeWidth={2} />
              )}
            </Button>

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

            <div className="flex items-center gap-2 w-[92px]">
              <div className="relative flex-1 h-4 flex items-center">
                <div className="w-full h-1 rounded-full bg-[var(--color-cinema-track-bg)] overflow-hidden">
                  <div
                    className="h-full bg-[#f8fafc] rounded-full"
                    style={{
                      width: `${telemetry.mute ? 0 : Math.min(100, (telemetry.volume / 150) * 100)}%`,
                    }}
                  />
                </div>
                <input
                  type="range"
                  aria-label={t("stage.volume")}
                  min={0}
                  max={150}
                  step={1}
                  value={telemetry.mute ? 0 : Math.round(telemetry.volume)}
                  onChange={(e) => onSetVolume(Number(e.target.value))}
                  className="luna-range absolute inset-0 w-full h-full"
                />
              </div>
              <span className="luna-telemetry text-[11px] text-[#cbd5e1] w-7 text-right">
                {telemetry.mute ? "0" : Math.round(telemetry.volume)}
              </span>
            </div>
          </div>

          {/* Right: Speed, Audio/Subtitles, Plugin Toolbar Actions, Screenshot, Drawer, Fullscreen */}
          <div className="relative flex items-center gap-1">
            {/* Speed Popover */}
            <div className="relative">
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
                            ? "bg-white/16 text-[var(--color-dark-accent)]"
                            : "bg-transparent text-[#f8fafc] hover:bg-white/10"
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

            {/* Audio & Subtitles Quick Popover */}
            <div className="relative">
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
                    <div className="text-[11.5px] font-medium text-[#94a3b8] px-1">
                      {t("stage.audioTracks")}
                    </div>
                    {audioTracks.length === 0 ? (
                      <div className="text-[12px] text-[#94a3b8] px-1.5 py-1">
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
                              ? "bg-white/16 text-[var(--color-dark-accent)]"
                              : "bg-transparent text-[#f8fafc] hover:bg-white/10"
                          )}
                        >
                          <span className="truncate">
                            {tr.title || `Audio #${tr.id}`}
                            {tr.lang ? ` (${tr.lang})` : ""}
                          </span>
                          {tr.selected && <Check size={13} className="shrink-0" />}
                        </button>
                      ))
                    )}
                  </div>

                  {/* Subtitles section */}
                  <div className="flex flex-col gap-1 pt-2 border-t border-white/12">
                    <div className="text-[11.5px] font-medium text-[#94a3b8] px-1">
                      {t("stage.subtitleTracks")}
                    </div>
                    <button
                      type="button"
                      onClick={() => onSelectSubtitleTrack("no")}
                      className={cn(
                        "w-full flex items-center justify-between px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                        subTracks.every((tr) => !tr.selected)
                          ? "bg-white/16 text-[var(--color-dark-accent)]"
                          : "bg-transparent text-[#f8fafc] hover:bg-white/10"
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
                            ? "bg-white/16 text-[var(--color-dark-accent)]"
                            : "bg-transparent text-[#f8fafc] hover:bg-white/10"
                        )}
                      >
                        <span className="truncate">
                          {tr.title || `Sub #${tr.id}`}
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
                      className="mt-1 w-full flex items-center gap-1.5 px-2 py-1.5 rounded-[var(--radius-sm)] text-[12px] text-[var(--color-dark-accent)] hover:bg-white/10 cursor-pointer bg-transparent border-0"
                    >
                      <Plus size={13} />
                      <span>{t("stage.loadSubtitle")}</span>
                    </button>
                  </div>

                  {/* Delay & Scale quick adjustments */}
                  <div className="flex flex-col gap-2 pt-2 border-t border-white/12">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] text-[#cbd5e1]">{t("stage.subDelay")}</span>
                      <div className="flex items-center gap-1">
                        <Button variant="cinema" size="sm" onClick={() => onAdjustSubDelay(-0.1)}>
                          -0.1s
                        </Button>
                        <button
                          type="button"
                          onClick={onResetSubDelay}
                          className="luna-telemetry px-1.5 py-0.5 text-[#f8fafc] bg-white/8 rounded-[var(--radius-xs)] cursor-pointer border-0 min-w-[54px] text-center"
                        >
                          {formatOffsetSeconds(telemetry.sub_delay)}
                        </button>
                        <Button variant="cinema" size="sm" onClick={() => onAdjustSubDelay(0.1)}>
                          +0.1s
                        </Button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] text-[#cbd5e1]">{t("stage.subScale")}</span>
                      <div className="flex items-center gap-1">
                        <Button variant="cinema" size="sm" onClick={() => onAdjustSubScale(-0.1)}>
                          -
                        </Button>
                        <button
                          type="button"
                          onClick={onResetSubScale}
                          className="luna-telemetry px-1.5 py-0.5 text-[#f8fafc] bg-white/8 rounded-[var(--radius-xs)] cursor-pointer border-0 min-w-[54px] text-center"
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

            {/* Plugin toolbar-action slots */}
            {toolbarSlots.map((slot) => {
              const label = resolveSlotLabel(slot);
              const isSlotActive =
                drawerOpen &&
                (activeDrawerTab === slot.pluginId ||
                  activePluginDrawerSlot?.pluginId === slot.pluginId);
              return (
                <Button
                  key={slot.id}
                  variant="cinema"
                  size="icon"
                  active={isSlotActive}
                  onClick={() => {
                    if (slot.onClick) {
                      void slot.onClick();
                    } else {
                      const matching = inspectorSlots.find((s) => s.pluginId === slot.pluginId);
                      onSetDrawerTab(matching ? matching.id : slot.pluginId);
                      onSetDrawerOpen(true);
                    }
                  }}
                  aria-label={label}
                  title={label}
                  className="relative"
                >
                  <PluginSlotIcon name={slot.icon} size={15} />
                  {slot.badge && (
                    <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-[var(--color-dark-accent)]" />
                  )}
                </Button>
              );
            })}

            <Button
              variant="cinema"
              size="icon"
              onClick={onScreenshot}
              aria-label={t("stage.screenshot")}
              title={t("stage.screenshot")}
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
            >
              <PanelRight size={15} strokeWidth={1.75} />
            </Button>

            <Button
              variant="cinema"
              size="icon"
              onClick={onToggleFullscreen}
              aria-label={fullscreen ? t("stage.exitFullscreen") : t("stage.fullscreen")}
              title={fullscreen ? t("stage.exitFullscreen") : t("stage.fullscreen")}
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

      {/* Right-Side Slide-Over Glass Inspector Drawer (300px wide, mounted on demand for reliable WKWebView backdrop compositing) */}
      {drawerOpen && (
        <aside
          data-testid="inspector-drawer"
          aria-label={t("stage.drawer")}
          onMouseEnter={() => setIsHoveringHud(true)}
          onMouseLeave={() => setIsHoveringHud(false)}
          className={cn(
            drawerGlassClass,
            "luna-drawer-enter fixed top-[56px] right-[16px] bottom-[16px] w-[300px] z-35 flex flex-col overflow-hidden"
          )}
        >
        {/* Top Wrapped Compact Tab Strip */}
        <div className="flex items-start justify-between gap-1.5 p-2.5 border-b border-white/12">
          <div
            role="tablist"
            aria-label={t("stage.drawer")}
            className="flex-1 flex flex-wrap items-center gap-1 min-w-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeDrawerTab === "tracks"}
              onClick={() => onSetDrawerTab("tracks")}
              className={cn(
                "px-2 py-1 rounded-[var(--radius-sm)] text-[11.5px] font-medium leading-[1.25] whitespace-nowrap cursor-pointer border-0 focus-visible:outline-2 focus-visible:outline-[var(--color-dark-accent)]",
                activeDrawerTab === "tracks"
                  ? "bg-white/18 text-[#f8fafc]"
                  : "bg-transparent text-[#cbd5e1] hover:bg-white/8"
              )}
            >
              {t("drawer.tracks")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeDrawerTab === "playlist"}
              onClick={() => onSetDrawerTab("playlist")}
              className={cn(
                "px-2 py-1 rounded-[var(--radius-sm)] text-[11.5px] font-medium leading-[1.25] whitespace-nowrap cursor-pointer border-0 focus-visible:outline-2 focus-visible:outline-[var(--color-dark-accent)]",
                activeDrawerTab === "playlist"
                  ? "bg-white/18 text-[#f8fafc]"
                  : "bg-transparent text-[#cbd5e1] hover:bg-white/8"
              )}
            >
              {t("drawer.playlist")}
            </button>
            {inspectorSlots.map((slot) => {
              const isSelected = activePluginDrawerSlot?.id === slot.id;
              return (
                <button
                  key={slot.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => onSetDrawerTab(slot.id)}
                  className={cn(
                    "px-2 py-1 rounded-[var(--radius-sm)] text-[11.5px] font-medium leading-[1.25] whitespace-nowrap cursor-pointer border-0 flex items-center gap-1 focus-visible:outline-2 focus-visible:outline-[var(--color-dark-accent)]",
                    isSelected
                      ? "bg-white/18 text-[#f8fafc]"
                      : "bg-transparent text-[#cbd5e1] hover:bg-white/8"
                  )}
                >
                  <span>{resolveSlotLabel(slot)}</span>
                  {slot.badge && (
                    <span className="luna-telemetry text-[10px] px-1 rounded bg-white/15 text-[var(--color-dark-accent)]">
                      {slot.badge}
                    </span>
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

        {/* Drawer Body */}
        <div className="flex-1 overflow-y-auto luna-scroll p-3.5">
          {activeDrawerTab === "tracks" && (
            <div className="flex flex-col gap-4">
              {/* Video Track Summary */}
              <div className="flex flex-col gap-1.5">
                <h3 className="m-0 text-[12px] font-medium text-[#94a3b8]">
                  {t("drawer.videoTrack")}
                </h3>
                {videoTracks.map((tr) => (
                  <div
                    key={`v-${tr.id}`}
                    className="px-2.5 py-2 rounded-[var(--radius-sm)] bg-white/6 text-[12.5px] text-[#f8fafc] flex flex-col gap-0.5"
                  >
                    <span className="font-medium truncate">{tr.title || `Video #${tr.id}`}</span>
                    <span className="luna-telemetry text-[11.5px] text-[#94a3b8]">
                      {telemetry.video_width}x{telemetry.video_height} / {telemetry.current_vo} (
                      {telemetry.hwdec_current || "sw"})
                    </span>
                  </div>
                ))}
              </div>

              {/* Audio Tracks */}
              <div className="flex flex-col gap-1">
                <h3 className="m-0 text-[12px] font-medium text-[#94a3b8]">
                  {t("drawer.audioTrack")}
                </h3>
                {audioTracks.length === 0 ? (
                  <div className="text-[12px] text-[#94a3b8]">{t("stage.noAudioTracks")}</div>
                ) : (
                  audioTracks.map((tr) => (
                    <button
                      key={`da-${tr.id}`}
                      type="button"
                      onClick={() => onSelectAudioTrack(tr.id)}
                      className={cn(
                        "w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                        tr.selected
                          ? "bg-white/16 text-[var(--color-dark-accent)]"
                          : "bg-white/4 text-[#f8fafc] hover:bg-white/10"
                      )}
                    >
                      <span className="truncate">
                        {tr.title || `Audio #${tr.id}`}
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
                  <h3 className="m-0 text-[12px] font-medium text-[#94a3b8]">
                    {t("drawer.subtitleTrack")}
                  </h3>
                  <button
                    type="button"
                    onClick={onPickSubtitle}
                    className="text-[11.5px] text-[var(--color-dark-accent)] hover:underline cursor-pointer bg-transparent border-0 p-0"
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
                      ? "bg-white/16 text-[var(--color-dark-accent)]"
                      : "bg-white/4 text-[#f8fafc] hover:bg-white/10"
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
                        ? "bg-white/16 text-[var(--color-dark-accent)]"
                        : "bg-white/4 text-[#f8fafc] hover:bg-white/10"
                    )}
                  >
                    <span className="truncate">
                      {tr.title || `Sub #${tr.id}`}
                      {tr.lang ? ` (${tr.lang})` : ""}
                    </span>
                    {tr.selected && <Check size={13} className="shrink-0" />}
                  </button>
                ))}
              </div>

              {/* Chapters */}
              {chapters.length > 0 && (
                <div className="flex flex-col gap-1">
                  <h3 className="m-0 text-[12px] font-medium text-[#94a3b8]">
                    {t("drawer.chapters")}
                  </h3>
                  {chapters.map((ch) => (
                    <button
                      key={`ch-${ch.index}`}
                      type="button"
                      onClick={() => onSeekTo(ch.time)}
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-left text-[12.5px] bg-white/4 text-[#f8fafc] hover:bg-white/10 cursor-pointer border-0"
                    >
                      <span className="truncate">{ch.title}</span>
                      <span className="luna-telemetry text-[11.5px] text-[#94a3b8] shrink-0">
                        {formatTimecode(ch.time)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeDrawerTab === "playlist" && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <Button variant="cinema" size="sm" onClick={onAddPlaylistFile} className="bg-white/10">
                  <FolderPlus size={13} />
                  <span>{t("drawer.playlistAdd")}</span>
                </Button>
                {playlist.items.length > 0 && (
                  <Button variant="cinema" size="sm" onClick={onClearPlaylist}>
                    <Trash2 size={13} />
                    <span>{t("drawer.playlistClear")}</span>
                  </Button>
                )}
              </div>

              {playlist.items.length === 0 ? (
                <div className="py-8 text-center text-[12.5px] text-[#94a3b8] flex flex-col items-center gap-2">
                  <ListVideo size={20} strokeWidth={1.5} />
                  <span>{t("drawer.playlistEmpty")}</span>
                </div>
              ) : (
                <ul className="m-0 p-0 list-none flex flex-col gap-1">
                  {playlist.items.map((item, idx) => {
                    const active = playlist.current_index === idx || item.path === telemetry.path;
                    return (
                      <li key={`${item.path}-${idx}`}>
                        <button
                          type="button"
                          onClick={() => onPlayPlaylistIndex(idx)}
                          className={cn(
                            "w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-[12.5px] cursor-pointer border-0",
                            active
                              ? "bg-white/16 text-[var(--color-dark-accent)]"
                              : "bg-white/4 text-[#f8fafc] hover:bg-white/10"
                          )}
                        >
                          <span className="truncate">{item.title}</span>
                          {item.duration ? (
                            <span className="luna-telemetry text-[11.5px] text-[#94a3b8] shrink-0">
                              {formatTimecode(item.duration)}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {activePluginDrawerSlot && (
            <PluginSlotMount
              slot={activePluginDrawerSlot}
              locale={locale}
              theme="dark"
              onBadgeChange={onSlotBadgeChange}
            />
          )}
        </div>
        </aside>
      )}
    </div>
  );
}
