import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Activity,
  Camera,
  Check,
  Copy,
  Home,
  Maximize2,
  Minimize2,
  PanelRight,
  Pause,
  Play,
  Plus,
  Settings,
  SkipBack,
  SkipForward,
  Subtitles,
  Volume2,
  VolumeX,
} from "lucide-react";
import { cn } from "../lib/cn";
import { formatSpeed } from "../lib/format";
import { useI18n } from "../lib/i18n";

const QUICK_SPEEDS = [0.5, 1.0, 1.25, 1.5, 2.0];

export interface CinemaContextMenuProps {
  position: { x: number; y: number } | null;
  paused: boolean;
  muted: boolean;
  speed: number;
  fullscreen: boolean;
  drawerOpen: boolean;
  statsOpen: boolean;
  hasSource: boolean;
  hasPlaylistNav?: boolean;
  shortcuts: {
    playPause: string;
    mute: string;
    screenshot: string;
    fullscreen: string;
    toggleStats: string;
    toggleDrawer: string;
    openSettings: string;
    prevTrack?: string;
    nextTrack?: string;
  };
  onClose: () => void;
  onReopen?: (x: number, y: number) => void;
  onTogglePlay: () => void;
  onToggleMute: () => void;
  onSetSpeed: (speed: number) => void;
  onPrevTrack?: () => void;
  onNextTrack?: () => void;
  onOpenTracks: () => void;
  onPickSubtitle: () => void;
  onScreenshot: () => void;
  onToggleFullscreen: () => void;
  onToggleStats: () => void;
  onToggleDrawer: () => void;
  onCopySource: () => void;
  onOpenSettings: () => void;
  onReturnHome: () => void;
}

export function CinemaContextMenu({
  position,
  paused,
  muted,
  speed,
  fullscreen,
  drawerOpen,
  statsOpen,
  hasSource,
  hasPlaylistNav = false,
  shortcuts,
  onClose,
  onReopen,
  onTogglePlay,
  onToggleMute,
  onSetSpeed,
  onPrevTrack,
  onNextTrack,
  onOpenTracks,
  onPickSubtitle,
  onScreenshot,
  onToggleFullscreen,
  onToggleStats,
  onToggleDrawer,
  onCopySource,
  onOpenSettings,
  onReturnHome,
}: CinemaContextMenuProps) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!position) {
      setCoords(null);
      return;
    }
    const pad = 12;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 720;
    const rect = menuRef.current?.getBoundingClientRect();
    const w = rect && rect.width > 0 ? rect.width : 252;
    const h = rect && rect.height > 0 ? rect.height : 390;
    const left = Math.max(pad, Math.min(position.x, vw - w - pad));
    // Prefer staying above the bottom HUD bar (~96px) when there is enough vertical room.
    const bottomClearance = vh - h - 96 >= pad ? 96 : pad;
    const top = Math.max(pad, Math.min(position.y, vh - h - bottomClearance));
    setCoords({ left, top });
  }, [position]);

  useEffect(() => {
    if (!position) return;

    // Move focus into the menu for keyboard accessibility.
    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    firstItem?.focus({ preventScroll: true });

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
        );
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx = 0;
        if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = items.length - 1;
        else if (e.key === "ArrowDown") nextIdx = activeIdx >= 0 ? (activeIdx + 1) % items.length : 0;
        else nextIdx = activeIdx >= 0 ? (activeIdx - 1 + items.length) % items.length : items.length - 1;
        items[nextIdx]?.focus();
      }
    };
    const handleWindowChange = () => onCloseRef.current();
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("resize", handleWindowChange);
    window.addEventListener("blur", handleWindowChange);
    return () => {
      window.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("resize", handleWindowChange);
      window.removeEventListener("blur", handleWindowChange);
    };
  }, [position]);

  if (!position) return null;

  const run = (fn: () => void) => {
    onClose();
    fn();
  };

  return (
    <div
      data-testid="cinema-context-backdrop"
      className="fixed inset-0 z-50"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && e.button === 0) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.target === e.currentTarget && onReopen) {
          onReopen(e.clientX, e.clientY);
        } else {
          onClose();
        }
      }}
    >
      <div
        ref={menuRef}
        role="menu"
        data-testid="cinema-context-menu"
        aria-label={t("context.menuLabel")}
        style={{
          left: `${coords ? coords.left : position.x}px`,
          top: `${coords ? coords.top : position.y}px`,
        }}
        className="luna-cinema-popover luna-cinema-drawer-blur fixed min-w-[248px] max-h-[calc(100vh-24px)] overflow-y-auto luna-scroll p-1.5 flex flex-col gap-0.5 text-[var(--cinema-text-primary)] select-none"
      >
        <MenuItem
          icon={paused ? <Play size={14} /> : <Pause size={14} />}
          label={paused ? t("stage.play") : t("stage.pause")}
          shortcut={shortcuts.playPause}
          onClick={() => run(onTogglePlay)}
        />
        <MenuItem
          icon={muted ? <Volume2 size={14} /> : <VolumeX size={14} />}
          label={muted ? t("stage.unmute") : t("stage.mute")}
          shortcut={shortcuts.mute}
          onClick={() => run(onToggleMute)}
        />

        {hasPlaylistNav && onPrevTrack && onNextTrack && (
          <>
            <MenuItem
              icon={<SkipBack size={14} />}
              label={t("stage.prevTrack")}
              shortcut={shortcuts.prevTrack}
              onClick={() => run(onPrevTrack)}
            />
            <MenuItem
              icon={<SkipForward size={14} />}
              label={t("stage.nextTrack")}
              shortcut={shortcuts.nextTrack}
              onClick={() => run(onNextTrack)}
            />
          </>
        )}

        {/* Inline compact speed selector row */}
        <div className="px-2 py-1.5 flex flex-col gap-1">
          <div className="text-[11px] font-medium text-[var(--cinema-text-muted)]">{t("stage.speed")}</div>
          <div className="grid grid-cols-5 gap-1">
            {QUICK_SPEEDS.map((spd) => {
              const selected = Math.abs(speed - spd) < 0.02;
              return (
                <button
                  key={spd}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() => run(() => onSetSpeed(spd))}
                  className={cn(
                    "h-6 rounded-[var(--radius-xs)] border-0 luna-telemetry text-[11px] cursor-pointer",
                    selected
                      ? "bg-[var(--cinema-accent)] text-[var(--cinema-on-accent)] font-semibold"
                      : "bg-[var(--cinema-surface-item)] text-[var(--cinema-text-secondary)] hover:bg-[var(--cinema-surface-hover)] hover:text-[var(--cinema-text-primary)]"
                  )}
                >
                  {formatSpeed(spd)}
                </button>
              );
            })}
          </div>
        </div>

        <MenuDivider />

        <MenuItem
          icon={<Subtitles size={14} />}
          label={t("stage.tracks")}
          onClick={() => run(onOpenTracks)}
        />
        <MenuItem
          icon={<Plus size={14} />}
          label={t("stage.loadSubtitle")}
          onClick={() => run(onPickSubtitle)}
        />
        <MenuItem
          icon={<Camera size={14} />}
          label={t("stage.screenshot")}
          shortcut={shortcuts.screenshot}
          onClick={() => run(onScreenshot)}
        />
        <MenuItem
          icon={fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          label={fullscreen ? t("stage.exitFullscreen") : t("stage.fullscreen")}
          shortcut={shortcuts.fullscreen}
          onClick={() => run(onToggleFullscreen)}
        />

        <MenuDivider />

        <MenuItem
          icon={<Activity size={14} />}
          label={t("context.mediaInfo")}
          shortcut={shortcuts.toggleStats}
          checked={statsOpen}
          onClick={() => run(onToggleStats)}
        />
        <MenuItem
          icon={<PanelRight size={14} />}
          label={t("stage.drawer")}
          shortcut={shortcuts.toggleDrawer}
          checked={drawerOpen}
          onClick={() => run(onToggleDrawer)}
        />

        <MenuDivider />

        {hasSource && (
          <MenuItem
            icon={<Copy size={14} />}
            label={t("context.copySource")}
            onClick={() => run(onCopySource)}
          />
        )}
        <MenuItem
          icon={<Settings size={14} />}
          label={t("titlebar.settings")}
          shortcut={shortcuts.openSettings}
          onClick={() => run(onOpenSettings)}
        />
        <MenuItem
          icon={<Home size={14} />}
          label={t("stage.backHome")}
          onClick={() => run(onReturnHome)}
        />
      </div>
    </div>
  );
}

function MenuDivider() {
  return <div role="separator" className="my-1 h-[1px] bg-[var(--cinema-hairline-soft)]" />;
}

function MenuItem({
  icon,
  label,
  shortcut,
  checked,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  checked?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={cn(
        "w-full h-8 px-2.5 rounded-[var(--radius-sm)] border-0 bg-transparent flex items-center justify-between gap-3 text-[12.5px] text-left cursor-pointer focus-visible:outline-none focus-visible:bg-[var(--cinema-surface-hover)]",
        checked
          ? "text-[var(--cinema-accent)] bg-[var(--cinema-surface-active)] hover:bg-[var(--cinema-surface-hover)]"
          : "text-[var(--cinema-text-primary)] hover:bg-[var(--cinema-surface-hover)]"
      )}
    >
      <span className="flex items-center gap-2 min-w-0">
        <span className="text-[var(--cinema-text-muted)] shrink-0 flex items-center">{icon}</span>
        <span className="truncate">{label}</span>
      </span>
      <span className="flex items-center gap-1.5 shrink-0">
        {checked && <Check size={13} className="text-[var(--cinema-accent)]" />}
        {shortcut && (
          <kbd className="luna-telemetry text-[11px] text-[var(--cinema-text-muted)]">{shortcut}</kbd>
        )}
      </span>
    </button>
  );
}
