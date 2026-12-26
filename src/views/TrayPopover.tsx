import {
  useCallback,
  useEffect,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  AppWindow,
  FolderOpen,
  Pause,
  Play,
  Power,
  RotateCcw,
  RotateCw,
  Settings,
} from "lucide-react";
import { BrandLogo } from "../components/BrandLogo";
import { PluginSlotIcon } from "../components/PluginSlotHost";
import { Button } from "../components/ui/Button";
import { cn } from "../lib/cn";
import { formatProgressPercent, formatTimecode } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { createEmptyTrayState, ipc, isTauriRuntime } from "../lib/ipc";
import { useTheme } from "../lib/theme";
import type { TraySyncState } from "../types/ipc";

export function TrayPopover() {
  const { t, setPreference: setLocalePref } = useI18n();
  const { setPreference: setThemePref } = useTheme();
  const [state, setState] = useState<TraySyncState>(() =>
    isTauriRuntime() ? createEmptyTrayState() : ipc.getPreviewTrayState()
  );

  const refreshOnDemand = useCallback(async () => {
    try {
      const [tel, settings] = await Promise.all([ipc.mpvGetTelemetry(), ipc.settingsGet()]);
      const hasMedia = !tel.idle_active && Boolean(tel.path || tel.media_title || tel.filename);
      setState((prev) => ({
        ...prev,
        playing: hasMedia && !tel.pause,
        has_media: hasMedia,
        title: hasMedia ? tel.media_title || tel.filename : "",
        time_pos: tel.time_pos,
        duration: tel.duration,
        theme:
          settings.theme === "light" || settings.theme === "dark" ? settings.theme : prev.theme,
        locale:
          settings.locale === "zh-CN" || settings.locale === "en" ? settings.locale : prev.locale,
      }));
    } catch {
      // Keep last known pushed state cleanly
    }
  }, []);

  // Zero idle polling timers: listen strictly to backend push events & visibility/focus wakeups.
  useEffect(() => {
    void refreshOnDemand();

    let unlisten: (() => void) | null = null;
    void ipc.onTrayStateUpdate((next) => {
      setState(next);
      if (next.theme === "light" || next.theme === "dark") {
        setThemePref(next.theme);
      }
      if (next.locale === "en" || next.locale === "zh-CN") {
        setLocalePref(next.locale);
      }
    }).then((fn) => {
      unlisten = fn;
    });

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void refreshOnDemand();
      }
    };
    const handleFocus = () => {
      void refreshOnDemand();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void ipc.trayHidePopover();
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      if (unlisten) unlisten();
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [refreshOnDemand, setLocalePref, setThemePref]);

  const handleTogglePlay = async () => {
    if (!state.has_media) return;
    await ipc.mpvCommand(["cycle", "pause"]);
    setState((prev) => ({ ...prev, playing: !prev.playing }));
  };

  const handleSeekRelative = async (delta: number) => {
    if (!state.has_media) return;
    await ipc.mpvCommand(["seek", String(delta), "relative+keyframes"]);
    setState((prev) => ({
      ...prev,
      time_pos: Math.max(0, Math.min(prev.duration || 0, prev.time_pos + delta)),
    }));
  };

  const handleSeekInput = async (event: ChangeEvent<HTMLInputElement>) => {
    const nextPos = Number(event.target.value);
    if (!Number.isFinite(nextPos)) return;
    setState((prev) => ({ ...prev, time_pos: nextPos }));
    await ipc.mpvCommand(["seek", String(Math.max(0, nextPos)), "absolute+keyframes"]);
  };

  const handleSeekKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (!state.has_media || state.duration <= 0) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      void handleSeekRelative(-5);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      void handleSeekRelative(5);
    }
  };

  const handleShowMain = async (options?: { openSettings?: boolean; openPlugins?: boolean }) => {
    await ipc.trayHidePopover();
    await ipc.windowShowMain(options);
  };

  const handleOpenFile = async () => {
    await ipc.trayHidePopover();
    await ipc.windowShowMain();
    const picked = await ipc.appPickMediaFile();
    if (picked) {
      await ipc.mpvOpenFile(picked);
    }
  };

  const handleQuit = async () => {
    await ipc.trayHidePopover();
    await ipc.appQuit();
  };

  const isNative = isTauriRuntime();
  const progressPct = formatProgressPercent(state.time_pos, state.duration);
  const statusLabel = state.warning
    ? t("tray.statusWarning")
    : !state.has_media
      ? t("tray.statusIdle")
      : state.playing
        ? t("tray.statusPlaying")
        : t("tray.statusPaused");

  const statusDotClass = state.warning
    ? "bg-[var(--luna-danger)]"
    : !state.has_media
      ? "bg-[var(--luna-text-muted)]"
      : state.playing
        ? "bg-[var(--luna-success)]"
        : "bg-[var(--luna-warning)]";

  return (
    <div
      className={cn(
        "w-full min-h-full flex items-start justify-center",
        !isNative && "p-4 luna-desktop-shell min-h-screen items-center"
      )}
    >
      <section
        aria-label={t("app.name")}
        className={cn(
          "w-[308px] max-h-[460px] luna-surface rounded-[var(--radius-lg)] p-3 flex flex-col gap-3 overflow-hidden",
          !isNative && "shadow-[var(--luna-popover-shadow)]"
        )}
      >
        {/* Compact Brand Header + Playback State Dot */}
        <header className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--luna-border)]">
          <div className="flex items-center gap-2">
            <BrandLogo size={16} variant="mono" className="text-[var(--luna-text-primary)]" />
            <span className="text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--luna-text-primary)]">
              {t("app.name")}
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--luna-text-secondary)]">
            <span aria-hidden="true" className={cn("w-2 h-2 rounded-full", statusDotClass)} />
            <span>{statusLabel}</span>
          </div>
        </header>

        {/* Active Media & Transport (seekbar & transport hidden cleanly when idle) */}
        {state.has_media ? (
          <div className="flex flex-col gap-2.5">
            <div className="text-[13px] font-medium text-[var(--luna-text-primary)] truncate">
              {state.title || t("app.name")}
            </div>

            {/* Slim Seek Bar */}
            <div className="flex flex-col gap-1">
              <div className="relative h-4 flex items-center">
                <div className="w-full h-1 rounded-full bg-[var(--luna-surface-subtle)] overflow-hidden">
                  <div
                    className="h-full bg-[var(--luna-accent)] rounded-full"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <input
                  type="range"
                  aria-label={t("stage.seek")}
                  aria-valuetext={`${formatTimecode(state.time_pos)} / ${formatTimecode(state.duration)}`}
                  min={0}
                  max={Math.max(1, state.duration || 1)}
                  step={0.5}
                  value={Math.min(state.time_pos, Math.max(1, state.duration || 1))}
                  disabled={state.duration <= 0}
                  onChange={(e) => void handleSeekInput(e)}
                  onKeyDown={handleSeekKeyDown}
                  className="luna-range absolute inset-0 w-full h-full opacity-0 hover:opacity-100 focus-visible:opacity-100"
                />
              </div>
              <div className="flex items-center justify-between text-[11.5px] text-[var(--luna-text-muted)] luna-telemetry">
                <span>{formatTimecode(state.time_pos)}</span>
                <span>{formatTimecode(state.duration)}</span>
              </div>
            </div>

            {/* -10s / Play-Pause / +10s Controls */}
            <div className="flex items-center justify-center gap-2">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void handleSeekRelative(-10)}
                aria-label={t("tray.seekBack")}
                title={t("tray.seekBack")}
              >
                <RotateCcw size={15} strokeWidth={1.75} />
              </Button>
              <Button
                variant="primary"
                size="md"
                onClick={() => void handleTogglePlay()}
                aria-label={state.playing ? t("stage.pause") : t("stage.play")}
                className="h-9 w-12 rounded-[var(--radius-pill)] p-0"
              >
                {state.playing ? (
                  <Pause size={16} strokeWidth={2} />
                ) : (
                  <Play size={16} strokeWidth={2} className="translate-x-[1px]" />
                )}
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void handleSeekRelative(10)}
                aria-label={t("tray.seekForward")}
                title={t("tray.seekForward")}
              >
                <RotateCw size={15} strokeWidth={1.75} />
              </Button>
            </div>
          </div>
        ) : (
          <div className="py-2 text-[12.5px] text-[var(--luna-text-muted)] text-center">
            {t("tray.noMedia")}
          </div>
        )}

        {/* Active Plugin Status Strip */}
        {state.plugin_status && (
          <div className="px-2.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--luna-surface-subtle)] flex items-center gap-2 text-[12px] text-[var(--luna-text-secondary)]">
            <span className="shrink-0 text-[var(--luna-accent)] flex items-center">
              <PluginSlotIcon name={state.plugin_icon ?? undefined} size={13} />
            </span>
            <span className="truncate">{state.plugin_status}</span>
          </div>
        )}

        {/* Quick Actions: Show Window / Open File */}
        <div className="grid grid-cols-2 gap-2 pt-1 border-t border-[var(--luna-border)]">
          <Button variant="secondary" size="sm" onClick={() => void handleShowMain()}>
            <AppWindow size={13} strokeWidth={1.75} />
            <span className="truncate">{t("tray.showWindow")}</span>
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void handleOpenFile()}>
            <FolderOpen size={13} strokeWidth={1.75} />
            <span className="truncate">{t("tray.openFile")}</span>
          </Button>
        </div>

        {/* Footer: Settings / Quit LunaMPV */}
        <footer className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--luna-border)]">
          <button
            type="button"
            onClick={() => void handleShowMain({ openSettings: true })}
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--luna-text-secondary)] hover:text-[var(--luna-text-primary)] cursor-pointer bg-transparent border-0 px-1.5 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--luna-surface-hover)]"
          >
            <Settings size={13} strokeWidth={1.75} />
            <span>{t("tray.settingsPlugins")}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleQuit()}
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--luna-text-muted)] hover:text-[var(--luna-danger)] cursor-pointer bg-transparent border-0 px-1.5 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--luna-surface-hover)]"
          >
            <Power size={13} strokeWidth={1.75} />
            <span>{t("tray.quit")}</span>
          </button>
        </footer>
      </section>
    </div>
  );
}
