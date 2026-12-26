import { useState, type DragEvent } from "react";
import { ArrowLeft, Moon, Settings, Sun } from "lucide-react";
import {
  PluginSlotIcon,
  PluginSlotMount,
  resolvePluginName,
  resolveSlotLabel,
} from "../components/PluginSlotHost";
import { Button } from "../components/ui/Button";
import { WindowControls } from "../components/WindowControls";
import { cn } from "../lib/cn";
import { useI18n } from "../lib/i18n";
import { useTheme } from "../lib/theme";
import type { PlatformInfo, PluginRecord } from "../types/ipc";
import type { RegisteredPluginSlot } from "../types/plugin";
import type { SettingsTabId } from "./SettingsModal";

interface PluginWorkspaceViewProps {
  platform: PlatformInfo;
  slot: RegisteredPluginSlot;
  plugin?: PluginRecord | null;
  nativeDragOver?: boolean;
  onReturnHome: () => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onDropMediaPaths: (paths: string[]) => void;
  onOpenUrl: (url: string) => void;
  onSlotBadgeChange?: (slotId: string, badge: string | undefined) => void;
}

export function PluginWorkspaceView({
  platform,
  slot,
  plugin,
  nativeDragOver = false,
  onReturnHome,
  onOpenSettings,
  onDropMediaPaths,
  onOpenUrl,
  onSlotBadgeChange,
}: PluginWorkspaceViewProps) {
  const { t, locale } = useI18n();
  const { resolved: theme, toggleTheme } = useTheme();
  const [isDragOver, setIsDragOver] = useState(false);

  const isMac = platform.os === "macos";
  const dragActive = isDragOver || nativeDragOver;
  const workspaceTitle = plugin ? resolvePluginName(plugin, locale) : resolveSlotLabel(slot);
  const settingsTooltip = isMac
    ? `${t("titlebar.settings")} \u2318,`
    : `${t("titlebar.settings")} Ctrl+,`;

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
      const dropped: string[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const f = files[i] as File & { path?: string };
        const p = f.path || f.name;
        if (p) dropped.push(p);
      }
      if (dropped.length > 0) {
        onDropMediaPaths(dropped);
      }
      return;
    }
    const text =
      event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
    if (text && (text.startsWith("http://") || text.startsWith("https://"))) {
      onOpenUrl(text.trim());
    }
  };

  return (
    <div
      data-testid="plugin-workspace-view"
      data-drag-active={dragActive ? "true" : "false"}
      className="luna-desktop-shell relative flex flex-col w-full h-full overflow-hidden"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Native 44px Draggable Titlebar matching LaunchHome */}
      <header
        data-tauri-drag-region
        className={cn(
          "h-[44px] shrink-0 flex items-center justify-between pr-3 border-b border-[var(--luna-border)]",
          isMac ? "pl-[92px]" : "pl-3"
        )}
      >
        <div className="flex items-center gap-2 min-w-0" data-tauri-drag-region="false">
          <Button
            variant="ghost"
            size="sm"
            onClick={onReturnHome}
            aria-label={t("workspace.backHome")}
            className="h-7 px-2 text-[12.5px] text-[var(--luna-text-secondary)] hover:text-[var(--luna-text-primary)]"
          >
            <ArrowLeft size={14} strokeWidth={1.8} />
            <span>{t("workspace.backHome")}</span>
          </Button>
          <span aria-hidden="true" className="w-[1px] h-4 bg-[var(--luna-border)] shrink-0" />
          <span className="inline-flex items-center gap-1.5 min-w-0 text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--luna-text-primary)]">
            <span className="text-[var(--luna-accent)] shrink-0 inline-flex items-center">
              <PluginSlotIcon name={slot.icon} size={15} />
            </span>
            <span className="truncate">{workspaceTitle}</span>
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0" data-tauri-drag-region="false">
          <Button
            variant="ghost"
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
            variant="ghost"
            size="icon"
            onClick={() => onOpenSettings("general")}
            aria-label={t("titlebar.settings")}
            title={settingsTooltip}
          >
            <Settings size={15} strokeWidth={1.75} />
          </Button>
          <WindowControls os={platform.os} />
        </div>
      </header>

      {/* Full-Window Plugin Screening Room Workspace */}
      <main className="flex-1 min-h-0 overflow-y-auto luna-scroll px-5 py-4 flex flex-col items-center">
        <PluginSlotMount
          slot={slot}
          locale={locale}
          theme={theme}
          surface="workspace"
          onBadgeChange={onSlotBadgeChange}
          className="w-full max-w-[1440px] flex-1 min-h-0 flex flex-col"
        />
      </main>

      {/* Translucent Drop Feedback Overlay */}
      {dragActive && (
        <div
          data-testid="workspace-drag-overlay"
          className="fixed inset-0 z-40 pointer-events-none flex items-center justify-center bg-[var(--luna-canvas)]/70 backdrop-blur-[4px]"
        >
          <div className="luna-surface px-6 py-3.5 rounded-[var(--radius-lg)] border-[var(--luna-accent)] shadow-[var(--luna-popover-shadow)] text-[14px] font-semibold text-[var(--luna-text-primary)]">
            {t("workspace.dropActive")}
          </div>
        </div>
      )}
    </div>
  );
}
