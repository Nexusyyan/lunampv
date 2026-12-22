import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FolderArchive,
  Keyboard,
  Monitor,
  Palette,
  Puzzle,
  RefreshCw,
  Sliders,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { BrandLogo } from "../components/BrandLogo";
import { Button } from "../components/ui/Button";
import { SegmentedControl } from "../components/ui/SegmentedControl";
import { Switch } from "../components/ui/Switch";
import { PluginSlotMount, resolveSlotLabel } from "../components/PluginSlotHost";
import { cn } from "../lib/cn";
import { formatBytes, formatSpeed } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { ipc } from "../lib/ipc";
import { getKeymapBindings } from "../lib/keymaps";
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

export type SettingsTabId =
  | "general"
  | "video"
  | "audio"
  | "keymaps"
  | "appearance"
  | "plugins"
  | "about";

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
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdaterProgressEvent | null>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, open]);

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
        // Keep focus inside the modal container instead of highlighting the close button on first paint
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
      const result = await ipc.updaterCheck(settings.update_proxy_enabled);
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
      const res = await ipc.updaterDownloadAndApply(settings.update_proxy_enabled);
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

  const tabs: { id: SettingsTabId; label: string; icon: typeof Sliders }[] = [
    { id: "general", label: t("settings.tab.general"), icon: Sliders },
    { id: "video", label: t("settings.tab.video"), icon: Monitor },
    { id: "audio", label: t("settings.tab.audio"), icon: Volume2 },
    { id: "keymaps", label: t("settings.tab.keymaps"), icon: Keyboard },
    { id: "appearance", label: t("settings.tab.appearance"), icon: Palette },
    { id: "plugins", label: t("settings.tab.plugins"), icon: Puzzle },
    { id: "about", label: t("settings.tab.about"), icon: RefreshCw },
  ];

  const keymapBindings = getKeymapBindings(settings.keymap_preset);

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      aria-labelledby="luna-settings-title"
      {...({ closedby: "any" } as Record<string, string>)}
      className="luna-dialog"
    >
      {/* Modal Header */}
      <header className="h-[52px] shrink-0 px-5 flex items-center justify-between border-b border-[var(--luna-border)]">
        <h1
          id="luna-settings-title"
          className="m-0 text-[16px] font-semibold tracking-[-0.01em] text-[var(--luna-text-primary)]"
        >
          {t("settings.title")}
        </h1>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label={t("common.close")}>
          <X size={16} strokeWidth={1.75} />
        </Button>
      </header>

      {/* Body: Sidebar Nav + Content */}
      <div className="flex-1 min-h-0 flex">
        <nav
          aria-label={t("settings.title")}
          className="w-[196px] shrink-0 p-3 border-r border-[var(--luna-border)] bg-[var(--luna-surface-subtle)] flex flex-col gap-1 overflow-y-auto luna-scroll"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "w-full flex items-center gap-2.5 px-3 py-2 rounded-[var(--radius-sm)] text-[13px] font-medium cursor-pointer border-0 text-left",
                  selected
                    ? "bg-[var(--luna-surface)] text-[var(--luna-text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                    : "bg-transparent text-[var(--luna-text-secondary)] hover:bg-[var(--luna-surface-hover)] hover:text-[var(--luna-text-primary)]"
                )}
              >
                <Icon
                  size={15}
                  strokeWidth={1.75}
                  className={selected ? "text-[var(--luna-accent)]" : "text-[var(--luna-text-muted)]"}
                />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="flex-1 min-w-0 p-6 overflow-y-auto luna-scroll flex flex-col gap-6">
          {/* GENERAL */}
          {activeTab === "general" && (
            <div className="flex flex-col gap-5">
              <SettingRow
                title={t("settings.general.language")}
                description={t("settings.general.languageDesc")}
              >
                <SegmentedControl<LocalePreference>
                  ariaLabel={t("settings.general.language")}
                  value={settings.locale}
                  options={[
                    { value: "auto", label: t("settings.general.localeAuto") },
                    { value: "en", label: t("settings.general.localeEn") },
                    { value: "zh-CN", label: t("settings.general.localeZh") },
                  ]}
                  onChange={(val) => {
                    setLocalePref(val);
                    onUpdateSettings({ locale: val });
                  }}
                />
              </SettingRow>

              <SettingRow
                title={t("settings.general.watchLater")}
                description={t("settings.general.watchLaterDesc")}
              >
                <Switch
                  ariaLabel={t("settings.general.watchLater")}
                  checked={settings.watch_later_enabled}
                  onChange={(checked) => onUpdateSettings({ watch_later_enabled: checked })}
                />
              </SettingRow>

              <SettingRow
                title={t("settings.general.trayClick")}
                description={t("settings.general.trayClickDesc")}
              >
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

              <SettingRow
                title={t("settings.general.autoHide")}
                description={t("settings.general.autoHideDesc")}
              >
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
            </div>
          )}

          {/* VIDEO & RENDERING */}
          {activeTab === "video" && (
            <div className="flex flex-col gap-5">
              <SettingRow
                title={t("settings.video.hwdec")}
                description={t("settings.video.hwdecDesc")}
              >
                <SegmentedControl<string>
                  ariaLabel={t("settings.video.hwdec")}
                  value={settings.hwdec}
                  options={[
                    { value: "auto-copy", label: "Auto Copy" },
                    { value: "videotoolbox-copy", label: "VideoToolbox" },
                    { value: "d3d11va-copy", label: "D3D11VA" },
                    { value: "no", label: t("common.off") },
                  ]}
                  onChange={(val) => onUpdateSettings({ hwdec: val })}
                />
              </SettingRow>

              <SettingRow
                title={t("settings.video.gpuApi")}
                description={t("settings.video.gpuApiDesc")}
              >
                <SegmentedControl<string>
                  ariaLabel={t("settings.video.gpuApi")}
                  value={settings.gpu_api}
                  options={[
                    { value: "auto", label: t("common.auto") },
                    { value: "vulkan", label: "Vulkan" },
                    { value: "d3d11", label: "D3D11" },
                  ]}
                  onChange={(val) => onUpdateSettings({ gpu_api: val })}
                />
              </SettingRow>

              <SettingRow
                title={t("settings.video.overlayMode")}
                description={t("settings.video.overlayModeDesc")}
              >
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

              <SettingRow
                title={t("settings.video.glassMode")}
                description={t("settings.video.glassModeDesc")}
              >
                <SegmentedControl<GlassMode>
                  ariaLabel={t("settings.video.glassMode")}
                  value={settings.glass_mode}
                  options={[
                    { value: "css", label: t("settings.video.glassCss") },
                    { value: "native", label: t("settings.video.glassNative") },
                    { value: "opaque", label: t("settings.video.glassOpaque") },
                  ]}
                  onChange={(val) => onUpdateSettings({ glass_mode: val })}
                />
              </SettingRow>

              <div className="flex flex-col gap-2 pt-2 border-t border-[var(--luna-border)]">
                <div className="text-[13.5px] font-medium text-[var(--luna-text-primary)]">
                  {t("settings.video.customOptions")}
                </div>
                <div className="text-[12.5px] text-[var(--luna-text-muted)]">
                  {t("settings.video.customOptionsDesc")}
                </div>
                <textarea
                  rows={4}
                  value={customOptionsText}
                  onChange={(e) => setCustomOptionsText(e.target.value)}
                  placeholder="deband=yes&#10;tone-mapping=bt.2446a"
                  className="w-full p-2.5 rounded-[var(--radius-md)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)] luna-telemetry text-[var(--luna-text-primary)] resize-y"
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
                      onShowToast(t("common.save"), "success");
                    }}
                  >
                    {t("common.apply")}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* AUDIO & SUBTITLES */}
          {activeTab === "audio" && (
            <div className="flex flex-col gap-5">
              <SettingRow title={t("settings.audio.defaultVolume")}>
                <div className="flex items-center gap-3 w-[200px]">
                  <input
                    type="range"
                    min={0}
                    max={150}
                    step={5}
                    value={Math.round(settings.volume)}
                    onChange={(e) => onUpdateSettings({ volume: Number(e.target.value) })}
                    className="flex-1"
                  />
                  <span className="luna-telemetry w-10 text-right text-[var(--luna-text-primary)]">
                    {Math.round(settings.volume)}%
                  </span>
                </div>
              </SettingRow>

              <SettingRow title={t("settings.audio.defaultSpeed")}>
                <SegmentedControl<string>
                  ariaLabel={t("settings.audio.defaultSpeed")}
                  value={String(settings.speed)}
                  options={[0.75, 1, 1.25, 1.5, 2].map((s) => ({
                    value: String(s),
                    label: formatSpeed(s),
                  }))}
                  onChange={(val) => onUpdateSettings({ speed: Number(val) })}
                />
              </SettingRow>

              <div className="flex flex-col gap-2 pt-2 border-t border-[var(--luna-border)]">
                <label
                  htmlFor="luna-screenshot-dir"
                  className="text-[13.5px] font-medium text-[var(--luna-text-primary)]"
                >
                  {t("settings.audio.screenshotDir")}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="luna-screenshot-dir"
                    type="text"
                    value={screenshotDirText}
                    onChange={(e) => setScreenshotDirText(e.target.value)}
                    placeholder={t("settings.audio.screenshotDirPlaceholder")}
                    className="flex-1 h-9 px-3 rounded-[var(--radius-md)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)] text-[13px] text-[var(--luna-text-primary)]"
                  />
                  <Button
                    variant="secondary"
                    size="md"
                    onClick={() => {
                      onUpdateSettings({
                        screenshot_dir: screenshotDirText.trim() || null,
                      });
                      onShowToast(t("common.save"), "success");
                    }}
                  >
                    {t("common.save")}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* KEYMAPS */}
          {activeTab === "keymaps" && (
            <div className="flex flex-col gap-5">
              <SettingRow
                title={t("settings.keymaps.preset")}
                description={t("settings.keymaps.presetDesc")}
              >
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

              <div className="rounded-[var(--radius-md)] border border-[var(--luna-border)] overflow-hidden">
                <div className="grid grid-cols-[1fr_auto] px-3.5 py-2 bg-[var(--luna-surface-subtle)] text-[12px] font-medium text-[var(--luna-text-muted)] border-b border-[var(--luna-border)]">
                  <span>{t("settings.keymaps.action")}</span>
                  <span>{t("settings.keymaps.shortcut")}</span>
                </div>
                <div className="divide-y divide-[var(--luna-border)]">
                  {keymapBindings.map((spec) => (
                    <div
                      key={`${settings.keymap_preset}-${spec.action}`}
                      className="grid grid-cols-[1fr_auto] items-center px-3.5 py-2 text-[13px]"
                    >
                      <span className="text-[var(--luna-text-primary)]">{t(spec.labelKey)}</span>
                      <kbd className="luna-telemetry px-2 py-0.5 rounded-[var(--radius-xs)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)] text-[var(--luna-text-secondary)]">
                        {spec.displayKey}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* APPEARANCE */}
          {activeTab === "appearance" && (
            <div className="flex flex-col gap-5">
              <SettingRow
                title={t("settings.appearance.theme")}
                description={t("settings.appearance.themeDesc")}
              >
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
            </div>
          )}

          {/* PLUGINS */}
          {activeTab === "plugins" && (
            <div className="flex flex-col gap-5">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[13.5px] font-medium text-[var(--luna-text-primary)]">
                  {t("settings.tab.plugins")} ({plugins.length})
                </div>
                <Button variant="primary" size="sm" onClick={onInstallPlugin}>
                  <FolderArchive size={14} />
                  <span>{t("settings.plugins.installBtn")}</span>
                </Button>
              </div>

              {plugins.length === 0 ? (
                <div className="py-6 text-[13px] text-[var(--luna-text-muted)]">
                  {t("settings.plugins.empty")}
                </div>
              ) : (
                <div className="flex flex-col divide-y divide-[var(--luna-border)] border-y border-[var(--luna-border)]">
                  {plugins.map((plugin) => {
                    const errMsg = pluginErrors[plugin.id];
                    return (
                      <div key={plugin.id} className="py-4 flex flex-col gap-2.5">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex flex-col gap-0.5">
                            <div className="flex items-center gap-2">
                              <span className="text-[14px] font-semibold text-[var(--luna-text-primary)]">
                                {plugin.name}
                              </span>
                              <span className="luna-telemetry text-[11.5px] text-[var(--luna-text-muted)]">
                                v{plugin.version}
                              </span>
                              <span className="text-[11.5px] text-[var(--luna-text-muted)]">
                                {plugin.builtin ? t("common.builtin") : t("common.custom")}
                              </span>
                            </div>
                            <p className="m-0 text-[12.5px] text-[var(--luna-text-muted)]">
                              {plugin.description}
                            </p>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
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
                              ariaLabel={plugin.name}
                              checked={plugin.enabled}
                              onChange={(checked) => onTogglePlugin(plugin.id, checked)}
                            />
                          </div>
                        </div>

                        {plugin.capabilities.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11.5px] text-[var(--luna-text-muted)] mr-1">
                              {t("settings.plugins.capabilities")}:
                            </span>
                            {plugin.capabilities.map((cap) => {
                              const granted = plugin.granted_capabilities.includes(cap);
                              return (
                                <button
                                  key={`${plugin.id}-${cap}`}
                                  type="button"
                                  onClick={() => onTogglePluginCapability(plugin.id, cap)}
                                  className={cn(
                                    "px-2 py-0.5 rounded-[var(--radius-xs)] text-[11.5px] font-medium border cursor-pointer",
                                    granted
                                      ? "bg-[var(--luna-surface-subtle)] border-[var(--luna-border-strong)] text-[var(--luna-text-primary)]"
                                      : "bg-transparent border-[var(--luna-border)] text-[var(--luna-text-muted)] line-through"
                                  )}
                                >
                                  {t(`settings.plugins.cap.${cap}`)}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {errMsg && (
                          <div className="text-[12px] text-[var(--luna-danger)]">{errMsg}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Mounted Plugin settings-tab Panes */}
              {settingsSlots.length > 0 && (
                <div className="flex flex-col gap-4 pt-1">
                  <h2 className="m-0 text-[14px] font-semibold text-[var(--luna-text-primary)]">
                    {t("settings.plugins.settingsPanes")}
                  </h2>
                  {settingsSlots.map((slot) => (
                    <div
                      key={slot.id}
                      className="p-4 rounded-[var(--radius-md)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)] flex flex-col gap-2.5"
                    >
                      <div className="text-[13px] font-semibold text-[var(--luna-text-primary)]">
                        {resolveSlotLabel(slot)}
                      </div>
                      <PluginSlotMount slot={slot} locale={locale} theme={theme} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* UPDATES & ABOUT */}
          {activeTab === "about" && (
            <div className="flex flex-col gap-5">
              <div className="flex items-center gap-4">
                <BrandLogo size={52} variant="tile" />
                <div className="flex flex-col gap-0.5">
                  <div className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--luna-text-primary)]">
                    {t("app.name")}
                  </div>
                  <div className="text-[13px] text-[var(--luna-text-secondary)] luna-tabular">
                    {t("settings.about.version", { version: platform.app_version })}
                  </div>
                  <div className="text-[12px] text-[var(--luna-text-muted)]">
                    {t("settings.about.engine")} / {t("settings.about.license")}
                  </div>
                </div>
              </div>

              <SettingRow
                title={t("settings.about.proxy")}
                description={t("settings.about.proxyDesc")}
              >
                <Switch
                  ariaLabel={t("settings.about.proxy")}
                  checked={settings.update_proxy_enabled}
                  onChange={(checked) => onUpdateSettings({ update_proxy_enabled: checked })}
                />
              </SettingRow>

              <div className="p-4 rounded-[var(--radius-md)] bg-[var(--luna-surface-subtle)] border border-[var(--luna-border)] flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    variant="secondary"
                    size="md"
                    disabled={checkingUpdate || applyingUpdate}
                    onClick={() => void handleCheckUpdates()}
                  >
                    <RefreshCw size={14} className={checkingUpdate ? "animate-spin" : ""} />
                    <span>
                      {checkingUpdate
                        ? t("settings.about.checking")
                        : t("settings.about.checkUpdates")}
                    </span>
                  </Button>

                  {updateCheck?.update_available && updateCheck.in_app_update_supported && (
                    <Button
                      variant="primary"
                      size="md"
                      disabled={applyingUpdate}
                      onClick={() => void handleApplyUpdate()}
                    >
                      <Download size={14} />
                      <span>
                        {applyingUpdate
                          ? t("settings.about.updating")
                          : t("settings.about.downloadApply")}
                      </span>
                    </Button>
                  )}
                </div>

                {updateCheck && (
                  <div className="flex flex-col gap-1.5 text-[13px]">
                    <div className="flex items-center gap-2 font-medium text-[var(--luna-text-primary)] luna-tabular">
                      <CheckCircle2 size={14} className="text-[var(--luna-success)] shrink-0" />
                      <span>
                        {updateCheck.update_available
                          ? t("settings.about.updateAvailable", {
                              version: updateCheck.latest_version,
                            })
                          : t("settings.about.upToDate", {
                              version: updateCheck.current_version,
                            })}
                      </span>
                    </div>
                    {updateCheck.release_notes && (
                      <p className="m-0 text-[12.5px] text-[var(--luna-text-secondary)] whitespace-pre-line">
                        {updateCheck.release_notes}
                      </p>
                    )}
                    {updateCheck.release_url && (
                      <a
                        href={updateCheck.release_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[12.5px] text-[var(--luna-accent)] hover:underline w-fit"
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

function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-[200px] flex-1 flex flex-col gap-0.5">
        <div className="text-[13.5px] font-medium text-[var(--luna-text-primary)]">{title}</div>
        {description && (
          <div className="text-[12.5px] text-[var(--luna-text-muted)]">{description}</div>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
