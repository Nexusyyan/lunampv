import { useState, type DragEvent, type FormEvent } from "react";
import {
  ChevronRight,
  Clock,
  FolderOpen,
  Link2,
  Moon,
  Play,
  Puzzle,
  Settings,
  Sun,
  Trash2,
} from "lucide-react";
import { BrandLogo } from "../components/BrandLogo";
import { Button } from "../components/ui/Button";
import {
  PluginSlotIcon,
  PluginSlotMount,
  resolveSlotDescription,
  resolveSlotLabel,
} from "../components/PluginSlotHost";
import { WindowControls } from "../components/WindowControls";
import { cn } from "../lib/cn";
import { formatProgressPercent, formatTimecode } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { isTauriRuntime } from "../lib/ipc";
import { useTheme } from "../lib/theme";
import type { HistoryEntry, KeymapPresetId, PlatformInfo } from "../types/ipc";
import type { RegisteredPluginSlot } from "../types/plugin";

interface LaunchHomeProps {
  platform: PlatformInfo;
  keymapPreset: KeymapPresetId;
  history: HistoryEntry[];
  pluginSlots: RegisteredPluginSlot[];
  onPickFile: () => void;
  onOpenFile: (path: string, startTime?: number) => void;
  onOpenUrl: (url: string) => void;
  onClearHistory: () => void;
  onOpenSettings: (tab?: "general" | "plugins" | "keymaps") => void;
  onInvokePluginSlot: (slot: RegisteredPluginSlot) => void;
}

export function LaunchHome({
  platform,
  keymapPreset,
  history,
  pluginSlots,
  onPickFile,
  onOpenFile,
  onOpenUrl,
  onClearHistory,
  onOpenSettings,
  onInvokePluginSlot,
}: LaunchHomeProps) {
  const { t, locale, toggleLocale } = useI18n();
  const { resolved: theme, toggleTheme } = useTheme();
  const [isDragOver, setIsDragOver] = useState(false);
  const [showUrlBar, setShowUrlBar] = useState(false);
  const [urlInput, setUrlInput] = useState("");

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    const files = event.dataTransfer.files;
    if (files && files.length > 0) {
      const file = files[0] as File & { path?: string };
      const filePath = file.path || file.name;
      if (filePath) {
        onOpenFile(filePath);
      }
      return;
    }
    const text = event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
    if (text && (text.startsWith("http://") || text.startsWith("https://"))) {
      onOpenUrl(text.trim());
    }
  };

  const handleUrlSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) return;
    onOpenUrl(trimmed);
    setUrlInput("");
    setShowUrlBar(false);
  };

  return (
    <div
      className="luna-desktop-shell flex flex-col w-full h-full overflow-hidden"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* 44px Draggable Titlebar */}
      <header
        data-tauri-drag-region
        className={cn(
          "h-[44px] shrink-0 flex items-center justify-between pr-3 border-b border-[var(--luna-border)]",
          platform.os === "macos" ? "pl-[76px]" : "pl-4"
        )}
      >
        <div className="flex items-center gap-2 pointer-events-none">
          <BrandLogo size={18} variant="mono" className="text-[var(--luna-text-primary)]" />
          <span className="text-[14px] font-semibold tracking-[-0.02em] text-[var(--luna-text-primary)]">
            {t("app.name")}
          </span>
        </div>

        <div className="flex items-center gap-1" data-tauri-drag-region="false">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpenSettings("plugins")}
            aria-label={t("titlebar.plugins")}
          >
            <Puzzle size={14} strokeWidth={1.75} />
            <span>{t("titlebar.plugins")}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpenSettings("general")}
            aria-label={t("titlebar.settings")}
          >
            <Settings size={14} strokeWidth={1.75} />
            <span>{t("titlebar.settings")}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? t("titlebar.themeLight") : t("titlebar.themeDark")}
            title={theme === "dark" ? t("titlebar.themeLight") : t("titlebar.themeDark")}
          >
            {theme === "dark" ? <Sun size={15} strokeWidth={1.75} /> : <Moon size={15} strokeWidth={1.75} />}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={toggleLocale}
            aria-label={t("titlebar.localeToggle")}
            className="luna-tabular min-w-[44px] font-medium"
          >
            {locale === "zh-CN" ? "EN" : "ZH"}
          </Button>
          <WindowControls os={platform.os} />
        </div>
      </header>

      {/* Main Focal Workspace */}
      <main className="flex-1 overflow-y-auto luna-scroll px-6 py-8 flex flex-col items-center justify-center">
        <div className="w-full max-w-[760px] flex flex-col gap-5">
          {/* Centered Drag-and-Drop Viewport */}
          <section
            aria-label={t("home.dropTitle")}
            className={cn(
              "luna-surface rounded-[var(--radius-lg)] px-8 py-9 flex flex-col items-center text-center gap-4",
              isDragOver && "border-[var(--luna-accent)] bg-[var(--luna-surface-hover)]"
            )}
          >
            <BrandLogo size={52} variant="tile" />

            <div className="flex flex-col gap-1 max-w-[460px]">
              <h1 className="m-0 text-[20px] font-semibold leading-[1.25] tracking-[-0.02em] text-[var(--luna-text-primary)]">
                {isDragOver ? t("home.dropActive") : t("home.dropTitle")}
              </h1>
              <p className="m-0 text-[13.5px] leading-[1.45] text-[var(--luna-text-muted)]">
                {t("home.dropSubtitle")}
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              <Button variant="primary" size="md" onClick={onPickFile}>
                <FolderOpen size={15} strokeWidth={1.85} />
                <span>{t("home.openFile")}</span>
              </Button>
              <Button
                variant="secondary"
                size="md"
                onClick={() => setShowUrlBar((prev) => !prev)}
                aria-expanded={showUrlBar}
              >
                <Link2 size={15} strokeWidth={1.85} />
                <span>{t("home.openUrl")}</span>
              </Button>
            </div>

            {showUrlBar && (
              <form
                onSubmit={handleUrlSubmit}
                className="w-full max-w-[520px] flex items-center gap-2 pt-2"
              >
                <input
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder={t("home.urlPlaceholder")}
                  autoFocus
                  className="flex-1 h-9 px-3 rounded-[var(--radius-md)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)] text-[13.5px] text-[var(--luna-text-primary)] placeholder:text-[var(--luna-text-muted)] focus:outline-2 focus:outline-[var(--luna-accent)]"
                />
                <Button type="submit" variant="primary" size="md">
                  {t("home.urlPlay")}
                </Button>
              </form>
            )}

            <div className="flex items-center gap-4 pt-2 text-[12.5px] text-[var(--luna-text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="w-1.5 h-1.5 rounded-full bg-[var(--luna-success)]"
                />
                <span>{isTauriRuntime() ? t("home.engineReady") : t("home.enginePreview")}</span>
              </span>
              <span aria-hidden="true">/</span>
              <button
                type="button"
                onClick={() => onOpenSettings("keymaps")}
                className="text-[12.5px] text-[var(--luna-text-muted)] hover:text-[var(--luna-text-primary)] cursor-pointer bg-transparent border-0 p-0"
              >
                {keymapPreset === "potplayer"
                  ? t("settings.keymaps.potplayer")
                  : t("settings.keymaps.iina")}
              </button>
            </div>
          </section>

          {/* Two-Column Bottom Strip: Recent Playback & Active Plugin Launchers */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Recent Playback */}
            <section
              aria-labelledby="home-recent-heading"
              className="luna-surface rounded-[var(--radius-lg)] p-4 flex flex-col gap-3 min-h-[208px]"
            >
              <div className="flex items-center justify-between gap-2">
                <h2
                  id="home-recent-heading"
                  className="m-0 text-[14px] font-semibold text-[var(--luna-text-primary)] flex items-center gap-2"
                >
                  <Clock size={14} strokeWidth={1.75} className="text-[var(--luna-text-muted)]" />
                  <span>{t("home.recentTitle")}</span>
                </h2>
                {history.length > 0 && (
                  <button
                    type="button"
                    onClick={onClearHistory}
                    className="inline-flex items-center gap-1 text-[12px] text-[var(--luna-text-muted)] hover:text-[var(--luna-danger)] cursor-pointer bg-transparent border-0 p-1 rounded-[var(--radius-xs)]"
                  >
                    <Trash2 size={12} />
                    <span>{t("home.recentClear")}</span>
                  </button>
                )}
              </div>

              {history.length === 0 ? (
                <div className="flex-1 flex items-center justify-center px-3 py-6 text-center text-[13px] text-[var(--luna-text-muted)]">
                  {t("home.recentEmpty")}
                </div>
              ) : (
                <ul className="m-0 p-0 list-none flex flex-col gap-1">
                  {history.slice(0, 5).map((entry) => {
                    const pct = formatProgressPercent(entry.last_position, entry.duration);
                    const hasResume = entry.last_position > 1 && pct < 95;
                    return (
                      <li key={entry.path}>
                        <button
                          type="button"
                          onClick={() => onOpenFile(entry.path, hasResume ? entry.last_position : 0)}
                          className="w-full text-left px-2.5 py-2 rounded-[var(--radius-sm)] hover:bg-[var(--luna-surface-hover)] cursor-pointer bg-transparent border-0 flex flex-col gap-1.5 group"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13px] font-medium text-[var(--luna-text-primary)] truncate">
                              {entry.title}
                            </span>
                            <Play
                              size={13}
                              className="shrink-0 text-[var(--luna-accent)] opacity-0 group-hover:opacity-100 luna-fast-transition"
                            />
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--luna-text-muted)] luna-tabular">
                            <span>
                              {hasResume
                                ? t("home.resumeAt", { time: formatTimecode(entry.last_position) })
                                : t("home.completed")}
                            </span>
                            <span>{formatTimecode(entry.duration)}</span>
                          </div>
                          {hasResume && (
                            <div className="w-full h-[2px] rounded-full bg-[var(--luna-surface-subtle)] overflow-hidden">
                              <div
                                className="h-full bg-[var(--luna-accent)] rounded-full"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* Active Plugin Launchers (empty-state-action slots) */}
            <section
              aria-labelledby="home-plugins-heading"
              className="luna-surface rounded-[var(--radius-lg)] p-4 flex flex-col gap-3 min-h-[208px]"
            >
              <div className="flex items-center justify-between gap-2">
                <h2
                  id="home-plugins-heading"
                  className="m-0 text-[14px] font-semibold text-[var(--luna-text-primary)] flex items-center gap-2"
                >
                  <Puzzle size={14} strokeWidth={1.75} className="text-[var(--luna-text-muted)]" />
                  <span>{t("home.pluginsTitle")}</span>
                </h2>
                <button
                  type="button"
                  onClick={() => onOpenSettings("plugins")}
                  className="text-[12px] text-[var(--luna-accent)] hover:underline cursor-pointer bg-transparent border-0 p-1"
                >
                  {t("home.managePlugins")}
                </button>
              </div>

              {pluginSlots.length === 0 ? (
                <div className="flex-1 flex items-center justify-center px-3 py-6 text-center text-[13px] text-[var(--luna-text-muted)]">
                  {t("home.pluginsEmpty")}
                </div>
              ) : (
                <ul className="m-0 p-0 list-none flex flex-col gap-1">
                  {pluginSlots.map((slot) => {
                    const label = resolveSlotLabel(slot);
                    const desc = resolveSlotDescription(slot);
                    if (slot.mount && !slot.onClick) {
                      return (
                        <li key={slot.id} className="px-2 py-1.5 rounded-[var(--radius-sm)]">
                          <PluginSlotMount slot={slot} locale={locale} theme={theme} />
                        </li>
                      );
                    }
                    return (
                      <li key={slot.id}>
                        <button
                          type="button"
                          onClick={() => onInvokePluginSlot(slot)}
                          className="w-full text-left px-2.5 py-2 rounded-[var(--radius-sm)] hover:bg-[var(--luna-surface-hover)] cursor-pointer bg-transparent border-0 flex items-center gap-3"
                        >
                          <span className="w-8 h-8 shrink-0 rounded-[var(--radius-sm)] bg-[var(--luna-surface-subtle)] text-[var(--luna-accent)] flex items-center justify-center">
                            <PluginSlotIcon name={slot.icon} size={16} />
                          </span>
                          <span className="flex-1 min-w-0 flex flex-col">
                            <span className="text-[13px] font-medium text-[var(--luna-text-primary)] truncate">
                              {label}
                            </span>
                            {desc && (
                              <span className="text-[12px] text-[var(--luna-text-muted)] truncate">
                                {desc}
                              </span>
                            )}
                          </span>
                          {slot.badge && (
                            <span className="luna-telemetry px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--luna-surface-subtle)] text-[var(--luna-accent)]">
                              {slot.badge}
                            </span>
                          )}
                          <ChevronRight size={14} className="shrink-0 text-[var(--luna-text-muted)]" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}
