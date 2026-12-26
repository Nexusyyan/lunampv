import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderArchive,
  Info,
  Keyboard,
  Monitor,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Sliders,
  Trash2,
  X,
} from "lucide-react";
import { BrandLogo } from "../components/BrandLogo";
import {
  PluginSlotIcon,
  PluginSlotMount,
  resolvePluginDescription,
  resolvePluginName,
  resolveSlotLabel,
} from "../components/PluginSlotHost";
import { Button } from "../components/ui/Button";
import { SegmentedControl } from "../components/ui/SegmentedControl";
import { Switch } from "../components/ui/Switch";
import { cn } from "../lib/cn";
import { formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { ipc } from "../lib/ipc";
import {
  applyCustomKeymapOverride,
  countPresetKeymapOverrides,
  formatDisplayKey,
  formatKeyboardEventToCombo,
  getEffectiveKeymapBindings,
  isReservedSystemShortcut,
  resetPresetKeymapOverrides,
  resetSingleKeymapOverride,
  type KeymapAction,
} from "../lib/keymaps";
import { useTheme } from "../lib/theme";
import type {
  AppSettings,
  GlassMode,
  KeymapPresetId,
  LocalePreference,
  OverlayMode,
  PlatformInfo,
  PluginCapability,
  PluginRecord,
  SettingsPatch,
  ThemePreference,
  TrayClickAction,
  UpdateCheckResult,
  UpdaterProgressEvent,
} from "../types/ipc";
import type { RegisteredPluginSlot } from "../types/plugin";

export type CoreSettingsTabId = "general" | "playback" | "keymaps" | "plugins" | "about";
export type SettingsTabId = CoreSettingsTabId | `plugin:${string}`;

const NATIVE_ZH_LABEL = "\u7b80\u4f53\u4e2d\u6587";

export const BROWSER_BOOKMARKLET_CODE =
  "javascript:location.href='lunampv://weblink?url='+encodeURIComponent(location.href)";

interface SettingsModalProps {
  open: boolean;
  initialTab: SettingsTabId;
  settings: AppSettings;
  platform: PlatformInfo;
  plugins: PluginRecord[];
  pluginErrors: Record<string, string | undefined>;
  settingsSlots: RegisteredPluginSlot[];
  onClose: () => void;
  onUpdateSettings: (patch: SettingsPatch) => void;
  onTogglePlugin: (pluginId: string, enabled: boolean) => void;
  onTogglePluginCapability: (pluginId: string, cap: PluginCapability) => void;
  onInstallPlugin: () => void;
  onUninstallPlugin: (pluginId: string) => void;
  onShowToast: (message: string, tone?: "info" | "success" | "warning" | "danger") => void;
}

export function SettingsModal({
  open,
  initialTab,
  settings,
  platform,
  plugins,
  pluginErrors,
  settingsSlots,
  onClose,
  onUpdateSettings,
  onTogglePlugin,
  onTogglePluginCapability,
  onInstallPlugin,
  onUninstallPlugin,
  onShowToast,
}: SettingsModalProps) {
  const { t, locale, setPreference: setLocalePref } = useI18n();
  const { resolved: theme, setPreference: setThemePref } = useTheme();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const [customOptionsText, setCustomOptionsText] = useState(
    settings.custom_mpv_options.join("\n")
  );
  const [screenshotDirText, setScreenshotDirText] = useState(settings.screenshot_dir ?? "");
  const [copiedBookmarklet, setCopiedBookmarklet] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdaterProgressEvent | null>(null);
  const [recordingAction, setRecordingAction] = useState<KeymapAction | null>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, open]);

  // Automatically fall back to "plugins" if the currently viewed plugin settings-tab unmounts
  useEffect(() => {
    if (!activeTab.startsWith("plugin:")) return;
    const slotId = activeTab.slice("plugin:".length);
    const exists = settingsSlots.some((slot) => slot.id === slotId);
    if (!exists) {
      setActiveTab("plugins");
    }
  }, [activeTab, settingsSlots]);

  useEffect(() => {
    setCustomOptionsText(settings.custom_mpv_options.join("\n"));
    setScreenshotDirText(settings.screenshot_dir ?? "");
  }, [settings.custom_mpv_options, settings.screenshot_dir]);

  // Native <dialog> open/close synchronization + fallback outside-click light dismiss
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === "function") {
          dialog.showModal();
        } else {
          dialog.setAttribute("open", "true");
        }
        dialog.focus({ preventScroll: true });
      }
    } else if (dialog.open) {
      if (typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = "";
      onClose();
    };

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e) && dialog.open) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("close", handleClose);
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
    }
    return () => {
      dialog.removeEventListener("close", handleClose);
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, [onClose]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const handleCopyBookmarklet = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(BROWSER_BOOKMARKLET_CODE)
        .then(() => {
          setCopiedBookmarklet(true);
          if (copiedTimerRef.current !== null) {
            window.clearTimeout(copiedTimerRef.current);
          }
          copiedTimerRef.current = window.setTimeout(() => {
            setCopiedBookmarklet(false);
            copiedTimerRef.current = null;
          }, 1800);
          onShowToast(t("settings.general.bookmarkletCopiedToast"), "success");
        })
        .catch(() => {
          onShowToast(t("stage.toastCopyFailed"), "warning");
        });
    } else {
      onShowToast(t("stage.toastCopyFailed"), "warning");
    }
  };

  // Listen to updater progress events while modal is mounted
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void ipc.onUpdaterProgress((ev) => {
      setUpdateProgress(ev);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    setUpdateProgress(null);
    try {
      const result = await ipc.updaterCheck();
      setUpdateCheck(result);
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleApplyUpdate = async () => {
    setApplyingUpdate(true);
    try {
      const res = await ipc.updaterDownloadAndApply();
      if (res.success) {
        onShowToast(t("settings.about.updating"), "success");
      } else if (res.error) {
        onShowToast(res.error, "danger");
      }
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setApplyingUpdate(false);
    }
  };

  const handleCancelUpdate = async () => {
    try {
      await ipc.updaterCancel();
      onShowToast(t("settings.about.updateCancelled"), "info");
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : String(err), "danger");
    }
  };

  const coreTabs: { id: CoreSettingsTabId; label: string; icon: typeof Sliders }[] = [
    { id: "general", label: t("settings.tab.general"), icon: Sliders },
    { id: "playback", label: t("settings.tab.playback"), icon: Monitor },
    { id: "keymaps", label: t("settings.tab.keymaps"), icon: Keyboard },
    { id: "plugins", label: t("settings.tab.plugins"), icon: Puzzle },
    { id: "about", label: t("settings.tab.about"), icon: Info },
  ];

  // Platform-filtered hardware decode, GPU backend, and glass options
  const hwdecOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [
      { value: "auto-copy", label: t("settings.video.hwdecAutoCopy") },
    ];
    if (platform.os === "macos") {
      opts.push({ value: "videotoolbox-copy", label: "VideoToolbox" });
    } else if (platform.os === "windows") {
      opts.push({ value: "d3d11va-copy", label: "D3D11VA" });
    }
    opts.push({ value: "no", label: t("common.off") });
    return opts;
  }, [platform.os, t]);

  const gpuApiOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [
      { value: "auto", label: t("common.auto") },
      { value: "vulkan", label: "Vulkan" },
    ];
    if (platform.os === "windows") {
      opts.push({ value: "d3d11", label: "D3D11" });
    }
    return opts;
  }, [platform.os, t]);

  const glassModeOptions = useMemo(() => {
    const opts: { value: GlassMode; label: string }[] = [
      { value: "css", label: t("settings.video.glassCss") },
    ];
    if (platform.os === "macos") {
      opts.push({ value: "native", label: t("settings.video.glassNative") });
    }
    opts.push({ value: "opaque", label: t("settings.video.glassOpaque") });
    return opts;
  }, [platform.os, t]);

  const sortedPlugins = useMemo(() => {
    return [...plugins].sort((a, b) => {
      const nameA = resolvePluginName(a, locale);
      const nameB = resolvePluginName(b, locale);
      return nameA.localeCompare(nameB, locale);
    });
  }, [plugins, locale]);

  const sortedSettingsSlots = useMemo(() => {
    const rankByPluginId = new Map<string, number>();
    sortedPlugins.forEach((p, idx) => rankByPluginId.set(p.id, idx));
    return [...settingsSlots].sort((a, b) => {
      const rankA = rankByPluginId.get(a.pluginId) ?? Number.MAX_SAFE_INTEGER;
      const rankB = rankByPluginId.get(b.pluginId) ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      return resolveSlotLabel(a).localeCompare(resolveSlotLabel(b), locale);
    });
  }, [settingsSlots, sortedPlugins, locale]);

  const activePluginSlot = useMemo(() => {
    if (!activeTab.startsWith("plugin:")) return null;
    const slotId = activeTab.slice("plugin:".length);
    return sortedSettingsSlots.find((slot) => slot.id === slotId) ?? null;
  }, [activeTab, sortedSettingsSlots]);

  const activePluginRecord = useMemo(() => {
    if (!activePluginSlot) return null;
    return plugins.find((p) => p.id === activePluginSlot.pluginId) ?? null;
  }, [activePluginSlot, plugins]);

  const keymapBindings = useMemo(
    () => getEffectiveKeymapBindings(settings.keymap_preset, settings.custom_keymaps),
    [settings.keymap_preset, settings.custom_keymaps]
  );

  const customKeymapCount = useMemo(
    () => countPresetKeymapOverrides(settings.keymap_preset, settings.custom_keymaps),
    [settings.keymap_preset, settings.custom_keymaps]
  );

  useEffect(() => {
    if (!open || activeTab !== "keymaps") {
      setRecordingAction(null);
    }
  }, [open, activeTab]);

  useEffect(() => {
    if (!recordingAction) return;
    const handleKeyCapture = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Escape") {
        setRecordingAction(null);
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        const next = resetSingleKeymapOverride(
          settings.keymap_preset,
          recordingAction,
          settings.custom_keymaps
        );
        onUpdateSettings({ custom_keymaps: next });
        setRecordingAction(null);
        return;
      }
      const combo = formatKeyboardEventToCombo(e, platform.os);
      if (!combo) return;

      if (isReservedSystemShortcut(combo, platform.os)) {
        onShowToast(
          t("settings.keymaps.reserved", { key: formatDisplayKey(combo, platform.os) }),
          "warning"
        );
        return;
      }

      const { nextKeymaps, conflict } = applyCustomKeymapOverride(
        settings.keymap_preset,
        recordingAction,
        combo,
        e,
        settings.custom_keymaps
      );
      onUpdateSettings({ custom_keymaps: nextKeymaps });
      if (conflict) {
        onShowToast(
          t("settings.keymaps.conflict", { action: t(conflict.labelKey) }),
          "info"
        );
      }
      setRecordingAction(null);
    };
    window.addEventListener("keydown", handleKeyCapture, true);
    return () => window.removeEventListener("keydown", handleKeyCapture, true);
  }, [
    recordingAction,
    settings.keymap_preset,
    settings.custom_keymaps,
    platform.os,
    onUpdateSettings,
    onShowToast,
    t,
  ]);

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      data-theme={theme}
      aria-labelledby="luna-settings-title"
      {...({ closedby: "any" } as Record<string, string>)}
      className="luna-dialog"
    >
      {/* Compact Modal Header */}
      <header className="h-[48px] shrink-0 px-4 flex items-center justify-between border-b border-[var(--luna-border)]">
        <h1
          id="luna-settings-title"
          className="m-0 text-[15px] font-semibold tracking-[-0.01em] text-[var(--luna-text-primary)]"
        >
          {t("settings.title")}
        </h1>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label={t("common.close")}>
          <X size={15} strokeWidth={1.75} />
        </Button>
      </header>

      {/* Body: Compact Sidebar Nav + Grouped Content Pane */}
      <div className="flex-1 min-h-0 flex">
        <nav
          aria-label={t("settings.title")}
          className="w-[184px] shrink-0 p-2.5 border-r border-[var(--luna-border)] bg-[var(--luna-surface-subtle)] flex flex-col gap-0.5 overflow-y-auto luna-scroll"
        >
          {coreTabs.map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-[13px] font-medium cursor-pointer border-0 text-left",
                  selected
                    ? "bg-[var(--luna-surface)] text-[var(--luna-text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                    : "bg-transparent text-[var(--luna-text-secondary)] hover:bg-[var(--luna-surface-hover)] hover:text-[var(--luna-text-primary)]"
                )}
              >
                <Icon
                  size={15}
                  strokeWidth={1.75}
                  className={
                    selected ? "text-[var(--luna-accent)]" : "text-[var(--luna-text-muted)]"
                  }
                />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}

          {/* Dynamic Plugin Settings Sidebar Group (strictly driven by active settings-tab slots) */}
          {sortedSettingsSlots.length > 0 && (
            <div
              data-testid="settings-plugin-sidebar-group"
              className="mt-2.5 pt-2.5 border-t border-[var(--luna-border)] flex flex-col gap-0.5"
            >
              <div className="px-2.5 pb-1 text-[11px] font-medium text-[var(--luna-text-muted)]">
                {t("settings.plugins.sidebarGroup")}
              </div>
              {sortedSettingsSlots.map((slot) => {
                const tabId: SettingsTabId = `plugin:${slot.id}`;
                const selected = activeTab === tabId;
                const owner = plugins.find((p) => p.id === slot.pluginId);
                const label = owner ? resolvePluginName(owner, locale) : resolveSlotLabel(slot);
                return (
                  <button
                    key={slot.id}
                    type="button"
                    data-testid={`settings-sidebar-plugin-${slot.pluginId}`}
                    onClick={() => setActiveTab(tabId)}
                    className={cn(
                      "w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-[13px] font-medium cursor-pointer border-0 text-left",
                      selected
                        ? "bg-[var(--luna-surface)] text-[var(--luna-text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                        : "bg-transparent text-[var(--luna-text-secondary)] hover:bg-[var(--luna-surface-hover)] hover:text-[var(--luna-text-primary)]"
                    )}
                  >
                    <span
                      className={
                        selected ? "text-[var(--luna-accent)]" : "text-[var(--luna-text-muted)]"
                      }
                    >
                      <PluginSlotIcon name={slot.icon} size={15} />
                    </span>
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </nav>

        <div className="flex-1 min-w-0 p-5 overflow-y-auto luna-scroll flex flex-col gap-4">
          {/* GENERAL */}
          {activeTab === "general" && (
            <div className="flex flex-col gap-4">
              <SettingsGroup>
                <SettingRow title={t("settings.general.language")}>
                  <SegmentedControl<LocalePreference>
                    ariaLabel={t("settings.general.language")}
                    value={settings.locale}
                    options={[
                      { value: "auto", label: t("settings.general.localeAuto") },
                      { value: "en", label: t("settings.general.localeEn") },
                      { value: "zh-CN", label: NATIVE_ZH_LABEL },
                    ]}
                    onChange={(val) => {
                      setLocalePref(val);
                      onUpdateSettings({ locale: val });
                    }}
                  />
                </SettingRow>

                <SettingRow title={t("settings.appearance.theme")}>
                  <SegmentedControl<ThemePreference>
                    ariaLabel={t("settings.appearance.theme")}
                    value={settings.theme}
                    options={[
                      { value: "system", label: t("settings.appearance.system") },
                      { value: "light", label: t("settings.appearance.light") },
                      { value: "dark", label: t("settings.appearance.dark") },
                    ]}
                    onChange={(val) => {
                      setThemePref(val);
                      onUpdateSettings({ theme: val });
                    }}
                  />
                </SettingRow>
              </SettingsGroup>

              <SettingsGroup>
                <SettingRow title={t("settings.general.watchLater")}>
                  <Switch
                    ariaLabel={t("settings.general.watchLater")}
                    checked={settings.watch_later_enabled}
                    onChange={(checked) => onUpdateSettings({ watch_later_enabled: checked })}
                  />
                </SettingRow>

                <SettingRow title={t("settings.general.trayClick")}>
                  <SegmentedControl<TrayClickAction>
                    ariaLabel={t("settings.general.trayClick")}
                    value={settings.tray_click_action}
                    options={[
                      { value: "popover", label: t("settings.general.trayPopover") },
                      { value: "window", label: t("settings.general.trayWindow") },
                    ]}
                    onChange={(val) => onUpdateSettings({ tray_click_action: val })}
                  />
                </SettingRow>

                <SettingRow title={t("settings.general.autoHide")}>
                  <SegmentedControl<string>
                    ariaLabel={t("settings.general.autoHide")}
                    value={String(settings.auto_hide_ms)}
                    options={[
                      { value: "1200", label: "1.2s" },
                      { value: "2400", label: "2.4s" },
                      { value: "4000", label: "4.0s" },
                      { value: "0", label: t("settings.general.autoHideNever") },
                    ]}
                    onChange={(val) => onUpdateSettings({ auto_hide_ms: Number(val) })}
                  />
                </SettingRow>
              </SettingsGroup>

              <SettingsGroup>
                <div className="px-3.5 py-2.5 flex flex-col gap-2">
                  <label
                    htmlFor="luna-screenshot-dir"
                    className="text-[13px] font-medium text-[var(--luna-text-primary)]"
                  >
                    {t("settings.general.screenshotDir")}
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="luna-screenshot-dir"
                      type="text"
                      value={screenshotDirText}
                      onChange={(e) => setScreenshotDirText(e.target.value)}
                      placeholder={t("settings.general.screenshotDirPlaceholder")}
                      className="flex-1 h-8 px-2.5 rounded-[var(--radius-sm)] bg-[var(--luna-surface)] border border-[var(--luna-border)] text-[12.5px] text-[var(--luna-text-primary)]"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        onUpdateSettings({
                          screenshot_dir: screenshotDirText.trim() || null,
                        });
                        onShowToast(t("common.saved"), "success");
                      }}
                    >
                      {t("common.save")}
                    </Button>
                  </div>
                </div>
              </SettingsGroup>

              <SettingsGroup>
                <SettingRow title={t("settings.general.browserBookmarklet")}>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleCopyBookmarklet}
                    data-testid="copy-bookmarklet-btn"
                  >
                    {copiedBookmarklet ? <Check size={13} /> : <Copy size={13} />}
                    <span>
                      {copiedBookmarklet
                        ? t("settings.general.bookmarkletCopied")
                        : t("settings.general.copyBookmarklet")}
                    </span>
                  </Button>
                </SettingRow>
                <div className="px-3.5 py-2.5 flex flex-col gap-1.5">
                  <div className="text-[12px] text-[var(--luna-text-muted)]">
                    {t("settings.general.browserBookmarkletDesc")}
                  </div>
                  <code className="block px-2.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--luna-surface)] border border-[var(--luna-border)] luna-telemetry text-[11.5px] text-[var(--luna-text-secondary)] truncate select-all">
                    {BROWSER_BOOKMARKLET_CODE}
                  </code>
                </div>
              </SettingsGroup>
            </div>
          )}

          {/* PLAYBACK */}
          {activeTab === "playback" && (
            <div className="flex flex-col gap-4">
              <SettingsGroup>
                <SettingRow title={t("settings.video.hwdec")}>
                  <SegmentedControl<string>
                    ariaLabel={t("settings.video.hwdec")}
                    value={
                      hwdecOptions.some((o) => o.value === settings.hwdec)
                        ? settings.hwdec
                        : "auto-copy"
                    }
                    options={hwdecOptions}
                    onChange={(val) => onUpdateSettings({ hwdec: val })}
                  />
                </SettingRow>

                <SettingRow title={t("settings.video.gpuApi")}>
                  <SegmentedControl<string>
                    ariaLabel={t("settings.video.gpuApi")}
                    value={
                      gpuApiOptions.some((o) => o.value === settings.gpu_api)
                        ? settings.gpu_api
                        : "auto"
                    }
                    options={gpuApiOptions}
                    onChange={(val) => onUpdateSettings({ gpu_api: val })}
                  />
                </SettingRow>

                {platform.os === "windows" && (
                  <SettingRow title={t("settings.video.overlayMode")}>
                    <SegmentedControl<OverlayMode>
                      ariaLabel={t("settings.video.overlayMode")}
                      value={settings.overlay_mode}
                      options={[
                        { value: "single", label: t("settings.video.overlaySingle") },
                        { value: "owned", label: t("settings.video.overlayOwned") },
                      ]}
                      onChange={(val) => onUpdateSettings({ overlay_mode: val })}
                    />
                  </SettingRow>
                )}

                <SettingRow title={t("settings.video.glassMode")}>
                  <SegmentedControl<GlassMode>
                    ariaLabel={t("settings.video.glassMode")}
                    value={
                      glassModeOptions.some((o) => o.value === settings.glass_mode)
                        ? settings.glass_mode
                        : "css"
                    }
                    options={glassModeOptions}
                    onChange={(val) => onUpdateSettings({ glass_mode: val })}
                  />
                </SettingRow>

                <SettingRow title={t("settings.playback.keyframeSeek")}>
                  <Switch
                    checked={settings.keyframe_seek ?? true}
                    ariaLabel={t("settings.playback.keyframeSeek")}
                    onChange={(checked) => onUpdateSettings({ keyframe_seek: checked })}
                  />
                </SettingRow>

                <SettingRow title={t("settings.playback.autoPlayNext")}>
                  <Switch
                    checked={settings.auto_play_next ?? true}
                    ariaLabel={t("settings.playback.autoPlayNext")}
                    onChange={(checked) => onUpdateSettings({ auto_play_next: checked })}
                  />
                </SettingRow>

                <SettingRow title={t("settings.playback.autoScanFolder")}>
                  <Switch
                    checked={settings.auto_scan_folder ?? true}
                    ariaLabel={t("settings.playback.autoScanFolder")}
                    onChange={(checked) => onUpdateSettings({ auto_scan_folder: checked })}
                  />
                </SettingRow>
              </SettingsGroup>

              <SettingsGroup>
                <div className="px-3.5 py-3 flex flex-col gap-2">
                  <div className="flex flex-col gap-0.5">
                    <div className="text-[13px] font-medium text-[var(--luna-text-primary)]">
                      {t("settings.video.customOptions")}
                    </div>
                    <div className="text-[12px] text-[var(--luna-text-muted)]">
                      {t("settings.video.customOptionsDesc")}
                    </div>
                  </div>
                  <textarea
                    rows={3}
                    value={customOptionsText}
                    onChange={(e) => setCustomOptionsText(e.target.value)}
                    placeholder="deband=yes&#10;tone-mapping=bt.2446a"
                    className="w-full p-2.5 rounded-[var(--radius-sm)] bg-[var(--luna-surface)] border border-[var(--luna-border)] luna-telemetry text-[var(--luna-text-primary)] resize-y"
                  />
                  <div className="flex justify-end">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        const lines = customOptionsText
                          .split("\n")
                          .map((line) => line.trim())
                          .filter(Boolean);
                        onUpdateSettings({ custom_mpv_options: lines });
                        onShowToast(t("common.saved"), "success");
                      }}
                    >
                      {t("common.apply")}
                    </Button>
                  </div>
                </div>
              </SettingsGroup>
            </div>
          )}

          {/* KEYMAPS */}
          {activeTab === "keymaps" && (
            <div className="flex flex-col gap-3.5">
              <SettingsGroup>
                <SettingRow title={t("settings.keymaps.preset")}>
                  <SegmentedControl<KeymapPresetId>
                    ariaLabel={t("settings.keymaps.preset")}
                    value={settings.keymap_preset}
                    options={[
                      { value: "iina", label: t("settings.keymaps.iina") },
                      { value: "potplayer", label: t("settings.keymaps.potplayer") },
                    ]}
                    onChange={(val) => onUpdateSettings({ keymap_preset: val })}
                  />
                </SettingRow>
              </SettingsGroup>

              <div className="flex items-center justify-between gap-2 px-0.5">
                <span className="text-[12px] text-[var(--luna-text-muted)]">
                  {t("settings.keymaps.hint")}
                </span>
                {customKeymapCount > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setRecordingAction(null);
                      onUpdateSettings({
                        custom_keymaps: resetPresetKeymapOverrides(
                          settings.keymap_preset,
                          settings.custom_keymaps
                        ),
                      });
                    }}
                    className="h-7 px-2 text-[12px] shrink-0"
                  >
                    <RotateCcw size={12} />
                    <span>{t("settings.keymaps.resetAll")}</span>
                  </Button>
                )}
              </div>

              <div className="rounded-[var(--radius-md)] border border-[var(--luna-border)] overflow-hidden">
                <div className="grid grid-cols-[1fr_auto] px-3.5 py-2 bg-[var(--luna-surface-subtle)] text-[11.5px] font-medium text-[var(--luna-text-muted)] border-b border-[var(--luna-border)]">
                  <span>{t("settings.keymaps.action")}</span>
                  <span>{t("settings.keymaps.shortcut")}</span>
                </div>
                <div className="divide-y divide-[var(--luna-border)]">
                  {keymapBindings.map((spec) => {
                    const isRecording = recordingAction === spec.action;
                    return (
                      <div
                        key={`${settings.keymap_preset}-${spec.action}`}
                        className="grid grid-cols-[1fr_auto] items-center gap-2 px-3.5 py-1.5 text-[12.5px]"
                      >
                        <span className="text-[var(--luna-text-primary)] truncate">
                          {t(spec.labelKey)}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {spec.isCustom && !isRecording && (
                            <button
                              type="button"
                              aria-label={t("settings.keymaps.resetOne")}
                              title={t("settings.keymaps.resetOne")}
                              onClick={() => {
                                onUpdateSettings({
                                  custom_keymaps: resetSingleKeymapOverride(
                                    settings.keymap_preset,
                                    spec.action,
                                    settings.custom_keymaps
                                  ),
                                });
                              }}
                              className="w-6 h-6 rounded-[var(--radius-xs)] border-0 bg-transparent text-[var(--luna-text-muted)] hover:bg-[var(--luna-surface-hover)] hover:text-[var(--luna-text-primary)] flex items-center justify-center cursor-pointer"
                            >
                              <RotateCcw size={12} />
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`keymap-btn-${spec.action}`}
                            onClick={() =>
                              setRecordingAction((prev) =>
                                prev === spec.action ? null : spec.action
                              )
                            }
                            className={cn(
                              "luna-telemetry min-w-[64px] px-2.5 py-1 rounded-[var(--radius-xs)] border text-[12px] cursor-pointer text-center",
                              isRecording
                                ? "bg-[var(--luna-accent)]/15 border-[var(--luna-accent)] text-[var(--luna-accent)] font-semibold"
                                : spec.isUnbound
                                  ? "bg-[var(--luna-surface-subtle)] border-dashed border-[var(--luna-border-strong)] text-[var(--luna-text-muted)] italic"
                                  : spec.isCustom
                                    ? "bg-[var(--luna-accent)]/10 border-[var(--luna-accent)]/40 text-[var(--luna-accent)] hover:border-[var(--luna-accent)]"
                                    : "bg-[var(--luna-surface-subtle)] border-[var(--luna-border)] text-[var(--luna-text-secondary)] hover:border-[var(--luna-border-strong)] hover:text-[var(--luna-text-primary)]"
                            )}
                          >
                            {isRecording
                              ? t("settings.keymaps.pressKey")
                              : spec.isUnbound
                                ? t("settings.keymaps.unbound")
                                : formatDisplayKey(spec.displayKey, platform.os)}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* PLUGINS MANAGER */}
          {activeTab === "plugins" && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[13.5px] font-semibold text-[var(--luna-text-primary)]">
                  {t("settings.tab.plugins")} ({plugins.length})
                </div>
                <Button variant="primary" size="sm" onClick={onInstallPlugin}>
                  <FolderArchive size={14} />
                  <span>{t("settings.plugins.installBtn")}</span>
                </Button>
              </div>

              {sortedPlugins.length === 0 ? (
                <div className="py-6 text-[13px] text-[var(--luna-text-muted)]">
                  {t("settings.plugins.empty")}
                </div>
              ) : (
                <SettingsGroup>
                  {sortedPlugins.map((plugin) => {
                    const errMsg = pluginErrors[plugin.id];
                    const displayName = resolvePluginName(plugin, locale);
                    const displayDesc = resolvePluginDescription(plugin, locale);
                    const settingsSlot = plugin.enabled
                      ? sortedSettingsSlots.find((s) => s.pluginId === plugin.id)
                      : undefined;
                    return (
                      <div key={plugin.id} className="px-3.5 py-3 flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-[13.5px] font-semibold text-[var(--luna-text-primary)] truncate">
                                {displayName}
                              </span>
                              <span className="luna-telemetry text-[11px] text-[var(--luna-text-muted)] shrink-0">
                                v{plugin.version}
                              </span>
                              <span className="text-[11px] text-[var(--luna-text-muted)] shrink-0">
                                {plugin.builtin ? t("common.builtin") : t("common.custom")}
                              </span>
                            </div>
                            {displayDesc && (
                              <p className="m-0 text-[12px] text-[var(--luna-text-muted)] truncate">
                                {displayDesc}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            {settingsSlot && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setActiveTab(`plugin:${settingsSlot.id}`)}
                                className="h-7 px-2 text-[12px] text-[var(--luna-accent)]"
                              >
                                <span>{t("settings.plugins.openSettings")}</span>
                                <ChevronRight size={13} />
                              </Button>
                            )}
                            {!plugin.builtin && (
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => onUninstallPlugin(plugin.id)}
                                aria-label={t("common.uninstall")}
                                title={t("common.uninstall")}
                              >
                                <Trash2 size={14} />
                              </Button>
                            )}
                            <Switch
                              ariaLabel={displayName}
                              checked={plugin.enabled}
                              onChange={(checked) => onTogglePlugin(plugin.id, checked)}
                            />
                          </div>
                        </div>

                        {plugin.capabilities.length > 0 && (
                          <details className="text-[12px] text-[var(--luna-text-secondary)]">
                            <summary className="cursor-pointer select-none text-[11.5px] text-[var(--luna-text-muted)] hover:text-[var(--luna-text-primary)] w-fit">
                              {t("settings.plugins.permissionsSummary", {
                                count: plugin.capabilities.length,
                              })}
                            </summary>
                            <div className="pt-2 grid grid-cols-2 gap-1.5">
                              {plugin.capabilities.map((cap) => {
                                const granted = plugin.granted_capabilities.includes(cap);
                                return (
                                  <label
                                    key={`${plugin.id}-${cap}`}
                                    className="inline-flex items-center gap-2 cursor-pointer text-[12px] text-[var(--luna-text-primary)]"
                                  >
                                    <input
                                      type="checkbox"
                                      checked={granted}
                                      onChange={() => onTogglePluginCapability(plugin.id, cap)}
                                      className="rounded cursor-pointer"
                                    />
                                    <span className="truncate">
                                      {t(`settings.plugins.cap.${cap}`)}
                                    </span>
                                  </label>
                                );
                              })}
                            </div>
                          </details>
                        )}

                        {errMsg && (
                          <div className="text-[12px] text-[var(--luna-danger)]">{errMsg}</div>
                        )}
                      </div>
                    );
                  })}
                </SettingsGroup>
              )}
            </div>
          )}

          {/* DYNAMIC PLUGIN SETTINGS PANE */}
          {activePluginSlot && (
            <div
              data-testid={`settings-plugin-pane-${activePluginSlot.pluginId}`}
              className="flex flex-col gap-4"
            >
              <div className="flex items-center justify-between gap-3 pb-3 border-b border-[var(--luna-border)]">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-8 h-8 shrink-0 rounded-[var(--radius-sm)] bg-[var(--luna-surface-subtle)] text-[var(--luna-accent)] flex items-center justify-center">
                    <PluginSlotIcon name={activePluginSlot.icon} size={16} />
                  </span>
                  <div className="min-w-0 flex flex-col">
                    <span className="text-[14px] font-semibold text-[var(--luna-text-primary)] truncate">
                      {activePluginRecord
                        ? resolvePluginName(activePluginRecord, locale)
                        : resolveSlotLabel(activePluginSlot)}
                    </span>
                    {activePluginRecord && (
                      <span className="luna-telemetry text-[11.5px] text-[var(--luna-text-muted)]">
                        v{activePluginRecord.version} {"\u00b7"}{" "}
                        {activePluginRecord.builtin ? t("common.builtin") : t("common.custom")}
                      </span>
                    )}
                  </div>
                </div>
                {activePluginRecord && (
                  <Switch
                    ariaLabel={resolvePluginName(activePluginRecord, locale)}
                    checked={activePluginRecord.enabled}
                    onChange={(checked) => onTogglePlugin(activePluginRecord.id, checked)}
                  />
                )}
              </div>

              <div className="p-4 rounded-[var(--radius-md)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)]">
                <PluginSlotMount
                  key={activePluginSlot.id}
                  slot={activePluginSlot}
                  locale={locale}
                  theme={theme}
                  surface="settings"
                />
              </div>
            </div>
          )}

          {/* ABOUT */}
          {activeTab === "about" && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-4">
                <BrandLogo size={48} variant="tile" />
                <div className="flex flex-col gap-0.5">
                  <div className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--luna-text-primary)]">
                    {t("app.name")}
                  </div>
                  <div className="text-[12.5px] text-[var(--luna-text-secondary)] luna-tabular">
                    {t("settings.about.version", { version: platform.app_version })}
                  </div>
                  <div className="text-[12px] text-[var(--luna-text-muted)]">
                    {t("settings.about.engine")} / {t("settings.about.license")}
                  </div>
                </div>
              </div>

              <div className="p-3.5 rounded-[var(--radius-md)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)] flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={checkingUpdate || applyingUpdate}
                    onClick={() => void handleCheckUpdates()}
                  >
                    <RefreshCw size={13} className={checkingUpdate ? "animate-spin" : ""} />
                    <span>
                      {checkingUpdate
                        ? t("settings.about.checking")
                        : t("settings.about.checkUpdates")}
                    </span>
                  </Button>

                  <div className="flex items-center gap-2">
                    {updateCheck?.update_available && updateCheck.in_app_update_supported && (
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={applyingUpdate}
                        onClick={() => void handleApplyUpdate()}
                      >
                        <Download size={13} />
                        <span>
                          {applyingUpdate
                            ? t("settings.about.updating")
                            : t("settings.about.downloadApply")}
                        </span>
                      </Button>
                    )}

                    {applyingUpdate && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleCancelUpdate()}
                      >
                        <X size={13} />
                        <span>{t("settings.about.cancelDownload")}</span>
                      </Button>
                    )}
                  </div>
                </div>

                {updateCheck && (
                  <div className="flex flex-col gap-2 text-[12.5px]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-medium text-[var(--luna-text-primary)] luna-tabular">
                        <CheckCircle2 size={14} className="text-[var(--luna-success)] shrink-0" />
                        <span>
                          {updateCheck.no_release_yet
                            ? t("settings.about.noReleaseYet")
                            : updateCheck.update_available
                              ? t("settings.about.updateAvailable", {
                                  version: updateCheck.latest_version,
                                })
                              : t("settings.about.upToDate", {
                                  version: updateCheck.current_version,
                                })}
                        </span>
                      </div>
                      {updateCheck.checked_at && (
                        <span className="text-[11px] text-[var(--luna-text-muted)] luna-tabular">
                          {t("settings.about.lastChecked", {
                            time: formatCheckedAt(updateCheck.checked_at),
                          })}
                        </span>
                      )}
                    </div>

                    {updateCheck.update_available &&
                      !updateCheck.in_app_update_supported &&
                      updateCheck.unsupported_reason && (
                        <div className="px-2.5 py-2 rounded-[var(--radius-sm)] border border-[var(--luna-border)] bg-[var(--luna-surface)] text-[12px] text-[var(--luna-text-secondary)]">
                          {updateCheck.unsupported_reason}
                        </div>
                      )}

                    <StructuredReleaseNotesView
                      check={updateCheck}
                      emptyFallback={t("settings.about.notesFallback")}
                    />

                    {updateCheck.release_url && (
                      <a
                        href={updateCheck.release_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[12px] text-[var(--luna-accent)] hover:underline w-fit"
                      >
                        <span>{t("settings.about.releasePage")}</span>
                        <ExternalLink size={12} />
                      </a>
                    )}
                  </div>
                )}

                {updateProgress && updateProgress.stage !== "idle" && (
                  <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--luna-border)]">
                    <div className="flex items-center justify-between text-[12px] text-[var(--luna-text-secondary)] luna-tabular">
                      <span>{updateProgress.message || updateProgress.stage}</span>
                      <span>
                        {updateProgress.total_bytes
                          ? `${formatBytes(updateProgress.downloaded_bytes)} / ${formatBytes(updateProgress.total_bytes)}`
                          : formatBytes(updateProgress.downloaded_bytes)}
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[var(--luna-border)] overflow-hidden">
                      <div
                        className="h-full bg-[var(--luna-accent)] rounded-full"
                        style={{
                          width: `${Math.max(
                            4,
                            Math.min(
                              100,
                              updateProgress.percent ??
                                (updateProgress.total_bytes
                                  ? (updateProgress.downloaded_bytes / updateProgress.total_bytes) *
                                    100
                                  : 25)
                            )
                          )}%`,
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}

function formatCheckedAt(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    keyIdx += 1;
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <strong key={keyIdx} className="font-semibold text-[var(--luna-text-primary)]">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code
          key={keyIdx}
          className="px-1 py-0.5 rounded bg-[var(--luna-surface)] border border-[var(--luna-border)] luna-telemetry text-[11px] text-[var(--luna-text-primary)]"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx));
  }
  return parts;
}

function StructuredReleaseNotesView({
  check,
  emptyFallback,
}: {
  check: UpdateCheckResult;
  emptyFallback: string;
}) {
  const structured = check.release_notes_structured;
  if (structured && structured.has_changelog) {
    return (
      <div className="max-h-44 overflow-y-auto luna-scroll pr-1 flex flex-col gap-2 text-[12px] text-[var(--luna-text-secondary)]">
        {structured.summary && <p className="m-0">{renderInlineMarkdown(structured.summary)}</p>}
        {structured.sections.map((section) => (
          <div key={section.heading} className="flex flex-col gap-1">
            <div className="text-[11.5px] font-semibold text-[var(--luna-text-primary)]">
              {section.heading}
            </div>
            <ul className="m-0 pl-4 list-disc flex flex-col gap-0.5">
              {section.items.map((item, idx) => (
                <li key={`${section.heading}-${idx}`}>{renderInlineMarkdown(item)}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    );
  }
  if (check.release_notes) {
    return (
      <div className="max-h-44 overflow-y-auto luna-scroll pr-1 text-[12px] text-[var(--luna-text-secondary)] whitespace-pre-line">
        {check.release_notes}
      </div>
    );
  }
  if (!check.no_release_yet && check.update_available) {
    return <p className="m-0 text-[12px] text-[var(--luna-text-muted)]">{emptyFallback}</p>;
  }
  return null;
}

function SettingsGroup({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-[var(--radius-md)] border border-[var(--luna-border)] bg-[var(--luna-surface-subtle)]/50 divide-y divide-[var(--luna-border)]">
      {children}
    </div>
  );
}

function SettingRow({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-[44px] px-3.5 py-2 flex flex-wrap items-center justify-between gap-3">
      <div className="text-[13px] font-medium text-[var(--luna-text-primary)]">{title}</div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
