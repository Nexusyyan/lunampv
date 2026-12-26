import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App, isNetworkMediaUrl } from "../App";
import {
  MediaInfoOverlay,
  formatShortAudioCodec,
  formatShortContainer,
  formatShortVideoCodec,
  formatVfSummary,
  parseShaderNames,
} from "../components/MediaInfoOverlay";
import { I18nProvider } from "../lib/i18n";
import { DEFAULT_SETTINGS, EMPTY_TELEMETRY, ipc, resetPreviewStoreForTest } from "../lib/ipc";
import { ThemeProvider } from "../lib/theme";
import type { PlatformInfo, PluginRecord } from "../types/ipc";
import type { RegisteredPluginSlot } from "../types/plugin";
import { LaunchHome } from "../views/LaunchHome";
import { PlaybackStage } from "../views/PlaybackStage";
import { PluginWorkspaceView } from "../views/PluginWorkspaceView";
import { BROWSER_BOOKMARKLET_CODE, SettingsModal } from "../views/SettingsModal";
import { TrayPopover } from "../views/TrayPopover";

const MAC_PLATFORM: PlatformInfo = {
  os: "macos",
  arch: "aarch64",
  app_version: "0.1.0",
  overlay_mode: "single",
  os_theme: "dark",
  supports_backdrop_blur: true,
};

const WIN_PLATFORM: PlatformInfo = {
  os: "windows",
  arch: "x86_64",
  app_version: "0.1.0",
  overlay_mode: "single",
  os_theme: "dark",
  supports_backdrop_blur: false,
};

function wrap(ui: React.ReactElement, locale: "en" | "zh-CN" = "en") {
  return (
    <I18nProvider initialPreference={locale}>
      <ThemeProvider initialPreference="dark">{ui}</ThemeProvider>
    </I18nProvider>
  );
}

describe("core UI views", () => {
  beforeEach(() => {
    resetPreviewStoreForTest();
  });

  it("renders clean LaunchHome without redundant header clutter and hides Plugins card when empty", () => {
    const onOpenFile = vi.fn();
    const { rerender } = render(
      wrap(
        <LaunchHome
          platform={MAC_PLATFORM}
          history={[
            {
              path: "/demo/sample.mkv",
              title: "Sample Film",
              last_position: 95,
              duration: 600,
              updated_at: "2026-12-22T00:00:00Z",
            },
          ]}
          pluginSlots={[
            {
              id: "watch-together-launch",
              pluginId: "watch-together",
              slotType: "empty-state-action",
              title: "Watch Together",
              description: "Should not render truncated description on home",
              icon: "users",
              translate: (k) => k,
            },
          ]}
          onPickFile={vi.fn()}
          onOpenFile={onOpenFile}
          onOpenUrl={vi.fn()}
          onClearHistory={vi.fn()}
          onOpenSettings={vi.fn()}
          onInvokePluginSlot={vi.fn()}
        />
      )
    );

    expect(screen.getByText("Drop a video to play")).toBeInTheDocument();
    expect(screen.getByText("Sample Film")).toBeInTheDocument();
    expect(screen.getByText("Resume at 01:35")).toBeInTheDocument();
    expect(screen.getByText("Watch Together")).toBeInTheDocument();
    expect(screen.getByTestId("home-plugins-card")).toBeInTheDocument();

    // Redundant clutter is gone
    expect(screen.queryByText("Manage plugins")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Switch language")).not.toBeInTheDocument();
    expect(screen.queryByText("Hardware decode ready")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Should not render truncated description on home")
    ).not.toBeInTheDocument();

    // macOS keeps the titlebar traffic-light-only on the left (no logo/wordmark); Settings carries shortcut tooltip
    const banner = screen.getByRole("banner");
    const settingsBtn = screen.getByLabelText("Settings");
    expect(settingsBtn).toHaveAttribute("title", "Settings \u2318,");
    expect(banner).toHaveClass("pl-[92px]", "justify-end");
    expect(screen.queryByTestId("titlebar-brand")).not.toBeInTheDocument();
    expect(within(banner).queryByText("LunaMPV")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Sample Film"));
    expect(onOpenFile).toHaveBeenCalledWith("/demo/sample.mkv", 95);

    // When no plugin launchers exist, Plugins card disappears cleanly
    rerender(
      wrap(
        <LaunchHome
          platform={MAC_PLATFORM}
          history={[]}
          pluginSlots={[]}
          onPickFile={vi.fn()}
          onOpenFile={onOpenFile}
          onOpenUrl={vi.fn()}
          onClearHistory={vi.fn()}
          onOpenSettings={vi.fn()}
          onInvokePluginSlot={vi.fn()}
        />
      )
    );
    expect(screen.queryByTestId("home-plugins-card")).not.toBeInTheDocument();
    expect(screen.getByText("No recent videos")).toBeInTheDocument();

    // Windows frameless titlebar keeps the left-side brand logo/wordmark and window controls
    rerender(
      wrap(
        <LaunchHome
          platform={WIN_PLATFORM}
          history={[]}
          pluginSlots={[]}
          onPickFile={vi.fn()}
          onOpenFile={onOpenFile}
          onOpenUrl={vi.fn()}
          onClearHistory={vi.fn()}
          onOpenSettings={vi.fn()}
          onInvokePluginSlot={vi.fn()}
        />
      )
    );
    const winBanner = screen.getByRole("banner");
    expect(winBanner).toHaveClass("pl-4", "justify-between");
    expect(screen.getByTestId("titlebar-brand")).toBeInTheDocument();
    expect(within(winBanner).getByText("LunaMPV")).toBeInTheDocument();
    expect(screen.getByLabelText("Close window")).toBeInTheDocument();
  });

  it("renders PlaybackStage with CSS-var drawer offset, accessible seekbar/tabs, boost badge, and active toolbar slot", () => {
    const onSeekTo = vi.fn();
    const onSetDrawerTab = vi.fn();
    const baseProps = {
      platform: MAC_PLATFORM,
      settings: DEFAULT_SETTINGS,
      tracks: [
        {
          id: 1,
          type: "video",
          title: null,
          lang: null,
          codec: "hevc",
          selected: true,
          external: false,
          default: true,
        },
      ],
      chapters: [{ index: 0, title: "Intro", time: 0 }],
      playlist: { items: [], current_index: null },
      fullscreen: false,
      drawerOpen: true,
      activeDrawerTab: "tracks",
      hudOverlaySlots: [],
      toolbarSlots: [
        {
          id: "danmaku-toolbar",
          pluginId: "online-danmaku",
          slotType: "toolbar-action" as const,
          title: "Danmaku",
          icon: "message-square",
          active: true,
          translate: (k: string) => k,
        },
      ],
      inspectorSlots: [
        {
          id: "quality-lab-inspector",
          pluginId: "quality-lab",
          slotType: "inspector-tab" as const,
          title: "Quality Lab",
          icon: "sparkles",
          translate: (k: string) => k,
        },
      ],
      onSetDrawerOpen: vi.fn(),
      onSetDrawerTab,
      onReturnHome: vi.fn(),
      onOpenSettings: vi.fn(),
      onTogglePlay: vi.fn(),
      onSeekTo,
      onSetVolume: vi.fn(),
      onToggleMute: vi.fn(),
      onSetSpeed: vi.fn(),
      onSelectAudioTrack: vi.fn(),
      onSelectSubtitleTrack: vi.fn(),
      onPickSubtitle: vi.fn(),
      onAdjustSubDelay: vi.fn(),
      onResetSubDelay: vi.fn(),
      onAdjustSubScale: vi.fn(),
      onResetSubScale: vi.fn(),
      onScreenshot: vi.fn(),
      onToggleFullscreen: vi.fn(),
      onDropMediaFile: vi.fn(),
      onDropSubtitleFile: vi.fn(),
      onPlayPlaylistIndex: vi.fn(),
      onAddPlaylistFile: vi.fn(),
      onClearPlaylist: vi.fn(),
      onSlotBadgeChange: vi.fn(),
    };

    const { rerender } = render(
      wrap(<PlaybackStage {...baseProps} telemetry={{ ...EMPTY_TELEMETRY, video_width: 0 }} />)
    );
    expect(screen.getByTestId("pre-frame-cover")).toBeInTheDocument();
    expect(screen.getByTestId("cinema-hud")).toBeInTheDocument();
    expect(screen.getByTestId("cinema-hud-frame")).toHaveClass("luna-hud-frame");
    expect(screen.getByTestId("inspector-drawer")).toHaveClass("luna-drawer-sheet");
    expect(screen.getByTestId("inspector-drawer")).toHaveAttribute("data-hud-visible", "true");
    expect(screen.queryByText("IINA")).not.toBeInTheDocument();

    // Active toolbar slot reports aria-pressed="true"
    expect(screen.getByLabelText("Danmaku")).toHaveAttribute("aria-pressed", "true");

    // Drawer has accessible tabpanel and arrow-key tab navigation
    expect(screen.getByRole("tabpanel")).toBeInTheDocument();
    const tablist = screen.getByRole("tablist");
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(onSetDrawerTab).toHaveBeenCalledWith("playlist");

    // Re-render with active playback & boosted volume (>100%)
    rerender(
      wrap(
        <PlaybackStage
          {...baseProps}
          drawerOpen={false}
          telemetry={{
            ...EMPTY_TELEMETRY,
            video_width: 1920,
            video_height: 1080,
            time_pos: 120,
            duration: 600,
            volume: 125,
            pause: false,
            media_title: "Nocturne Demo",
          }}
        />
      )
    );
    expect(screen.queryByTestId("pre-frame-cover")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inspector-drawer")).not.toBeInTheDocument();
    expect(screen.getByTestId("cinema-hud-frame")).toHaveAttribute("data-drawer-open", "false");
    expect(screen.getByText("02:00")).toBeInTheDocument();
    expect(screen.getByText("10:00")).toBeInTheDocument();
    expect(screen.getByTestId("hud-volume-readout")).toHaveTextContent("125%");

    // Seekbar has proper accessible label, valuetext, and Left/Right arrow seek
    const seekbar = screen.getByRole("slider", { name: "Seek playback position" });
    expect(seekbar).toHaveAttribute("aria-valuetext", "02:00 / 10:00");
    fireEvent.keyDown(seekbar, { key: "ArrowRight" });
    expect(onSeekTo).toHaveBeenCalledWith(125);
  });

  it("invokes mpvAttachAndInit strictly once even when saved locale differs from default", async () => {
    const attachSpy = vi.spyOn(ipc, "mpvAttachAndInit");
    const settingsSpy = vi.spyOn(ipc, "settingsGet").mockResolvedValue({
      ...DEFAULT_SETTINGS,
      locale: "zh-CN",
    });

    render(<App />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(attachSpy).toHaveBeenCalledTimes(1);
    attachSpy.mockRestore();
    settingsSpy.mockRestore();
  });

  it("renders 308px TrayPopover cleanly, hides controls when idle, and uses zero idle timers", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    render(wrap(<TrayPopover />));
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("LunaMPV")).toBeInTheDocument();
    expect(screen.getByText("Show window")).toBeInTheDocument();
    expect(screen.getByText("Open file")).toBeInTheDocument();
    expect(screen.getByText("Settings")).toBeInTheDocument();
    expect(screen.queryByText("Settings & Plugins")).not.toBeInTheDocument();
    expect(screen.getByText("Quit LunaMPV")).toBeInTheDocument();
    // Idle state hides seekbar and transport controls
    expect(screen.getByText("No media loaded")).toBeInTheDocument();
    expect(screen.queryByLabelText("Seek playback position")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Back 10s")).not.toBeInTheDocument();
    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
  });

  it("renders compact SettingsModal with platform-filtered Playback options, macOS key symbols, and no mirror switch", () => {
    const onUpdateSettings = vi.fn();
    const { rerender } = render(
      wrap(
        <SettingsModal
          open={true}
          initialTab="general"
          settings={DEFAULT_SETTINGS}
          platform={MAC_PLATFORM}
          plugins={[]}
          pluginErrors={{}}
          settingsSlots={[]}
          onClose={vi.fn()}
          onUpdateSettings={onUpdateSettings}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={vi.fn()}
        />
      )
    );

    // Language selector always shows native Chinese label even in English UI
    expect(screen.getByText("\u7b80\u4f53\u4e2d\u6587")).toBeInTheDocument();
    // Removed legacy Appearance & Audio tabs
    expect(screen.queryByText("Appearance")).not.toBeInTheDocument();
    expect(screen.queryByText("Audio & Subtitles")).not.toBeInTheDocument();

    // Playback tab on macOS filters out Windows-only options
    fireEvent.click(screen.getByText("Playback"));
    expect(screen.getByText("VideoToolbox")).toBeInTheDocument();
    expect(screen.getByText("Native Material")).toBeInTheDocument();
    expect(screen.queryByText("D3D11VA")).not.toBeInTheDocument();
    expect(screen.queryByText("D3D11")).not.toBeInTheDocument();
    expect(screen.queryByText("Windows video overlay")).not.toBeInTheDocument();

    // Keymaps tab renders macOS symbols
    fireEvent.click(screen.getByText("Keymaps"));
    expect(screen.getByText("Shortcut preset")).toBeInTheDocument();
    expect(screen.getByText("Space")).toBeInTheDocument();
    expect(screen.getByText("\u2318 O")).toBeInTheDocument();
    fireEvent.click(screen.getByText("PotPlayer (Classic)"));
    expect(onUpdateSettings).toHaveBeenCalledWith({ keymap_preset: "potplayer" });

    // About tab has NO GitHub acceleration proxy switch
    fireEvent.click(screen.getByText("About"));
    expect(screen.getByText("Check for updates")).toBeInTheDocument();
    expect(screen.queryByText(/proxy/i)).not.toBeInTheDocument();

    // Playback tab on Windows shows D3D11VA, D3D11, Windows video overlay, and hides VideoToolbox / Native Material
    rerender(
      wrap(
        <SettingsModal
          open={true}
          initialTab="playback"
          settings={DEFAULT_SETTINGS}
          platform={WIN_PLATFORM}
          plugins={[]}
          pluginErrors={{}}
          settingsSlots={[]}
          onClose={vi.fn()}
          onUpdateSettings={onUpdateSettings}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={vi.fn()}
        />
      )
    );
    expect(screen.getByText("D3D11VA")).toBeInTheDocument();
    expect(screen.getByText("D3D11")).toBeInTheDocument();
    expect(screen.getByText("Windows video overlay")).toBeInTheDocument();
    expect(screen.queryByText("VideoToolbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Native Material")).not.toBeInTheDocument();
  });

  it("dynamically removes plugin sidebar entry and unmounts settings pane when plugin is disabled", () => {
    const cleanupSpy = vi.fn();
    const pluginRecord: PluginRecord = {
      id: "quality-lab",
      name: "Quality Lab",
      version: "0.1.0",
      description: "Shader presets, interpolation, GPU stats",
      author: "LunaMPV",
      api_version: "1.0",
      entry: "index.js",
      slots: ["settings-tab"],
      capabilities: ["mpv", "storage"],
      granted_capabilities: ["mpv", "storage"],
      enabled: true,
      builtin: true,
      root_dir: "plugins/quality-lab",
      bundled_files: ["index.js"],
      declared_locales: {},
      locales: {
        en: {
          "plugin.name": "Quality Lab",
          "plugin.description": "Shader presets, interpolation, GPU stats",
        },
        "zh-CN": {
          "plugin.name": "\u753b\u8d28\u5b9e\u9a8c\u5ba4",
          "plugin.description": "\u7740\u8272\u5668\u9884\u8bbe\u3001\u8865\u5e27\u4e0e GPU \u72b6\u6001",
        },
      },
    };

    const settingsSlot: RegisteredPluginSlot = {
      id: "quality-lab-settings",
      pluginId: "quality-lab",
      slotType: "settings-tab",
      title: "Quality Lab",
      icon: "sparkles",
      translate: (k) => k,
      mount(container) {
        const el = document.createElement("div");
        el.textContent = "Quality Lab Settings Body";
        container.appendChild(el);
        return cleanupSpy;
      },
    };

    const { rerender } = render(
      wrap(
        <SettingsModal
          open={true}
          initialTab="plugins"
          settings={DEFAULT_SETTINGS}
          platform={MAC_PLATFORM}
          plugins={[pluginRecord]}
          pluginErrors={{}}
          settingsSlots={[settingsSlot]}
          onClose={vi.fn()}
          onUpdateSettings={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={vi.fn()}
        />
      )
    );

    // Sidebar displays dynamic plugin settings entry
    const sidebarEntry = screen.getByTestId("settings-sidebar-plugin-quality-lab");
    expect(sidebarEntry).toBeInTheDocument();

    // Clicking sidebar entry mounts the plugin settings pane
    fireEvent.click(sidebarEntry);
    expect(screen.getByTestId("settings-plugin-pane-quality-lab")).toBeInTheDocument();
    expect(screen.getByText("Quality Lab Settings Body")).toBeInTheDocument();

    // Disabling the plugin removes its settings-tab slot -> sidebar item disappears,
    // pane unmounts (running cleanup), and active tab falls back to Plugins manager!
    rerender(
      wrap(
        <SettingsModal
          open={true}
          initialTab="plugins"
          settings={DEFAULT_SETTINGS}
          platform={MAC_PLATFORM}
          plugins={[{ ...pluginRecord, enabled: false }]}
          pluginErrors={{}}
          settingsSlots={[]}
          onClose={vi.fn()}
          onUpdateSettings={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={vi.fn()}
        />
      )
    );

    expect(screen.queryByTestId("settings-sidebar-plugin-quality-lab")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-plugin-pane-quality-lab")).not.toBeInTheDocument();
    expect(screen.queryByText("Quality Lab Settings Body")).not.toBeInTheDocument();
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Install...")).toBeInTheDocument();
  });

  it("keeps Plugins management list and dynamic sidebar items in identical sorted order", () => {
    const mkPlugin = (id: string, name: string): PluginRecord => ({
      id,
      name,
      version: "0.1.0",
      description: `${name} desc`,
      author: "LunaMPV",
      api_version: "1.0",
      entry: "index.js",
      slots: ["settings-tab"],
      capabilities: [],
      granted_capabilities: [],
      enabled: true,
      builtin: true,
      root_dir: `plugins/${id}`,
      bundled_files: ["index.js"],
      declared_locales: {},
    });
    const mkSlot = (pluginId: string, title: string, order: number): RegisteredPluginSlot => ({
      id: `${pluginId}-settings`,
      pluginId,
      slotType: "settings-tab",
      title,
      order,
      translate: (k) => k,
    });

    render(
      wrap(
        <SettingsModal
          open={true}
          initialTab="plugins"
          settings={DEFAULT_SETTINGS}
          platform={MAC_PLATFORM}
          plugins={[
            mkPlugin("watch-together", "Watch Together"),
            mkPlugin("online-danmaku", "Online & Danmaku"),
            mkPlugin("quality-lab", "Quality Lab"),
          ]}
          pluginErrors={{}}
          settingsSlots={[
            mkSlot("quality-lab", "Quality Lab", 10),
            mkSlot("watch-together", "Watch Together", 20),
            mkSlot("online-danmaku", "Online & Danmaku", 30),
          ]}
          onClose={vi.fn()}
          onUpdateSettings={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={vi.fn()}
        />
      )
    );

    const sidebarButtons = Array.from(
      screen.getByTestId("settings-plugin-sidebar-group").querySelectorAll("button")
    ).map((el) => el.textContent?.trim());
    expect(sidebarButtons).toEqual(["Online & Danmaku", "Quality Lab", "Watch Together"]);
  });

  it("re-fetches tracks automatically once libmpv demux finishes and deduplicates live volume toasts", async () => {
    let trackCallCount = 0;
    const tracksSpy = vi.spyOn(ipc, "mpvGetTracks").mockImplementation(async () => {
      trackCallCount += 1;
      if (trackCallCount <= 1) {
        return [];
      }
      return [
        {
          id: 1,
          type: "video",
          title: "1080p H.264",
          lang: null,
          codec: "h264",
          selected: true,
          external: false,
          default: true,
        },
        {
          id: 1,
          type: "audio",
          title: "Stereo AAC",
          lang: "eng",
          codec: "aac",
          selected: true,
          external: false,
          default: true,
        },
      ];
    });
    const pickSpy = vi.spyOn(ipc, "appPickMediaFile").mockResolvedValue("/demo/async_demux.mp4");

    render(<App />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    // Open media file (first track fetch returns [], mimicking async libmpv demux)
    fireEvent.click(screen.getByText("Open file"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });

    // Open drawer -> Tracks tab should now display auto-refetched video & audio tracks
    fireEvent.click(screen.getByLabelText("Inspector drawer"));
    expect(screen.getByText("1080p H.264")).toBeInTheDocument();
    expect(screen.getByText("Stereo AAC (eng)")).toBeInTheDocument();

    // Rapid volume key presses should show a single updated toast instead of stacking
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const volumeToasts = screen.getAllByText(/^Volume \d+%$/);
    expect(volumeToasts).toHaveLength(1);

    tracksSpy.mockRestore();
    pickSpy.mockRestore();
  });

  it("respects authoritative nativeOsTheme light mode in SettingsModal even when preference is system", () => {
    render(
      <I18nProvider initialPreference="en">
        <ThemeProvider initialPreference="system" nativeOsTheme="light" isCinema={true}>
          <SettingsModal
            open={true}
            initialTab="general"
            settings={{ ...DEFAULT_SETTINGS, theme: "system" }}
            platform={{ ...MAC_PLATFORM, os_theme: "light" }}
            plugins={[]}
            pluginErrors={{}}
            settingsSlots={[]}
            onClose={vi.fn()}
            onUpdateSettings={vi.fn()}
            onTogglePlugin={vi.fn()}
            onTogglePluginCapability={vi.fn()}
            onInstallPlugin={vi.fn()}
            onUninstallPlugin={vi.fn()}
            onShowToast={vi.fn()}
          />
        </ThemeProvider>
      </I18nProvider>
    );

    expect(document.documentElement.dataset.theme).toBe("light");
    const dialog = document.querySelector("dialog.luna-dialog");
    expect(dialog).toHaveAttribute("data-theme", "light");
  });

  it("opens home plugin cards in a focused theme-matched modal without jumping to black cinema stage, and toggles cinema toolbar drawers on second click", async () => {
    const pickSpy = vi.spyOn(ipc, "appPickMediaFile").mockResolvedValue("/demo/toggle_test.mp4");
    const settingsSpy = vi.spyOn(ipc, "settingsGet").mockResolvedValue({
      ...DEFAULT_SETTINGS,
      theme: "light",
      locale: "en",
    });

    render(<App />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    // 1. Clicking Watch Together on Launch Home opens centered Light modal instead of black Cinema stage.
    const pluginsCard = screen.getByTestId("home-plugins-card");
    const wtBtn = pluginsCard.querySelector("button");
    expect(wtBtn).not.toBeNull();
    fireEvent.click(wtBtn!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const pluginModal = screen.getByTestId("home-plugin-modal");
    expect(pluginModal).toHaveAttribute("open");
    expect(pluginModal).toHaveAttribute("data-theme", "light");
    expect(screen.queryByTestId("cinema-hud")).not.toBeInTheDocument();

    // Closing modal returns focus cleanly to Launch Home.
    fireEvent.click(pluginModal.querySelector('button[aria-label="Close"]')!);
    expect(pluginModal).not.toHaveAttribute("open");

    // 2. Enter Cinema stage via Open file, then verify Quality Lab toolbar button toggles drawer OPEN and CLOSED.
    fireEvent.click(screen.getByText("Open file"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(screen.getByTestId("cinema-hud")).toBeInTheDocument();

    const qualityLabToolbarBtn = screen.getByRole("button", { name: "Quality Lab" });
    fireEvent.click(qualityLabToolbarBtn);
    expect(screen.getByTestId("inspector-drawer")).toBeInTheDocument();

    // Second click on the same toolbar button closes the drawer cleanly!
    fireEvent.click(qualityLabToolbarBtn);
    expect(screen.queryByTestId("inspector-drawer")).not.toBeInTheDocument();

    // 3. Right-click opens custom CinemaContextMenu, toggles Media Info overlay, and Escape/shortcut closes it.
    fireEvent.contextMenu(screen.getByTestId("cinema-stage-surface"), {
      clientX: 240,
      clientY: 180,
    });
    expect(screen.getByTestId("cinema-context-menu")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /Media info/i }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(screen.getByTestId("media-info-overlay")).toBeInTheDocument();

    // Keyboard shortcut toggles Media Info overlay closed cleanly.
    fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
    expect(screen.queryByTestId("media-info-overlay")).not.toBeInTheDocument();

    pickSpy.mockRestore();
    settingsSpy.mockRestore();
  });

  it("allows recording and persisting custom shortcuts in Settings -> Keymaps", () => {
    const onUpdateSettings = vi.fn();
    render(
      wrap(
        <SettingsModal
          open={true}
          initialTab="keymaps"
          settings={DEFAULT_SETTINGS}
          platform={MAC_PLATFORM}
          plugins={[]}
          pluginErrors={{}}
          settingsSlots={[]}
          onClose={vi.fn()}
          onUpdateSettings={onUpdateSettings}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={vi.fn()}
        />
      )
    );

    const statsBtn = screen.getByTestId("keymap-btn-toggleStats");
    fireEvent.click(statsBtn);
    expect(statsBtn).toHaveTextContent("Press shortcut...");

    fireEvent.keyDown(window, { key: "F2", code: "F2" });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      custom_keymaps: { "iina:toggleStats": "F2" },
    });
  });

  it("renders concise video/audio codec, container, and Windows shader/VF paths cleanly", async () => {
    expect(formatShortVideoCodec("H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10")).toBe("H.264");
    expect(formatShortVideoCodec("H.265 / HEVC (High Efficiency Video Coding)")).toBe("HEVC");
    expect(formatShortVideoCodec("Alliance for Open Media AV1")).toBe("AV1");
    expect(formatShortAudioCodec("AAC (Advanced Audio Coding)")).toBe("AAC");
    expect(formatShortAudioCodec("ATSC A/52B (AC-3, E-AC-3)")).toBe("E-AC-3");
    expect(formatShortContainer("mov,mp4,m4a,3gp,3g2,mj2")).toBe("MP4/MOV");
    expect(formatShortContainer("matroska,webm")).toBe("MKV/WebM");

    // Windows drive-letter shader lists and %len% VF paths must never split at "C:" or "D:".
    expect(parseShaderNames("C:\\shaders\\a.glsl;D:\\shaders\\b.glsl")).toEqual([
      "a.glsl",
      "b.glsl",
    ]);
    expect(parseShaderNames("/Users/demo/.config/mpv/shaders/a.glsl:/tmp/b.glsl")).toEqual([
      "a.glsl",
      "b.glsl",
    ]);
    expect(
      formatVfSummary("vapoursynth=file=%20%D:\\vs\\mvtools_60.vpy:buffered-frames=4:concurrent-frames=8")
    ).toBe("mvtools_60.vpy");
    expect(
      formatVfSummary("vapoursynth=file=D\\:\\vs\\mvtools_display.vpy:buffered-frames=4")
    ).toBe("mvtools_display.vpy");

    const statsSpy = vi.spyOn(ipc, "mpvGetMediaStats").mockResolvedValue({
      file_format: "mov,mp4,m4a,3gp,3g2,mj2",
      file_size: 64_000_000,
      video_codec: "H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10",
      video_format: "h264",
      video_pixel_format: "nv12",
      video_width: 3840,
      video_height: 2160,
      osd_width: 2560,
      osd_height: 1440,
      container_fps: 30,
      estimated_vf_fps: 59.94,
      display_fps: 60,
      video_bitrate: 3_450_000,
      colormatrix: "bt.709",
      primaries: "bt.709",
      gamma: "bt.1886",
      sig_peak: 1,
      audio_codec: "AAC (Advanced Audio Coding)",
      audio_channels: 2,
      audio_sample_rate: 44100,
      audio_format: "floatp",
      audio_bitrate: 145_000,
      current_vo: "gpu-next",
      gpu_api: "vulkan",
      gpu_context: "macvk",
      hwdec_current: "videotoolbox-copy",
      video_sync: "audio",
      avsync: 0,
      vo_drop: 0,
      dec_drop: 0,
      vo_delayed: 0,
      mistimed_frames: 0,
      cache_duration: 57.5,
      cache_fw_bytes: 32 * 1024 * 1024,
      cache_buffering_state: 100,
      paused_for_cache: false,
      glsl_shaders: "",
      vf: "vapoursynth=file=%20%D:\\vs\\mvtools_60.vpy:buffered-frames=4:concurrent-frames=8",
    });

    const onClose = vi.fn();
    render(
      wrap(
        <MediaInfoOverlay
          open={true}
          telemetry={{
            ...EMPTY_TELEMETRY,
            media_title: "Sample 4K",
            path: "https://example.com/4k",
          }}
          canonicalSourceUrl="https://example.com/4k"
          shortcutLabel="Shift+I"
          onClose={onClose}
        />
      )
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const codecValue = screen.getByText("H.264 / nv12");
    expect(codecValue).toHaveAttribute(
      "title",
      "H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 / nv12"
    );
    const audioValue = screen.getByText("AAC / 2ch / 44.1 kHz / 145 kbps");
    expect(audioValue).toHaveAttribute(
      "title",
      "AAC (Advanced Audio Coding) / 2ch / 44.1 kHz / 145 kbps"
    );
    expect(screen.getByText("MP4/MOV")).toHaveAttribute("title", "mov,mp4,m4a,3gp,3g2,mj2");
    expect(screen.getByText("57.5s (32.0 MB)")).toBeInTheDocument();
    expect(screen.getByText("mvtools_60.vpy")).toBeInTheDocument();

    // Pressing Escape dismisses the Media Info overlay.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    statsSpy.mockRestore();
  });

  it("exposes browser bookmarklet copy control in Settings General tab", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onShowToast = vi.fn();

    render(
      wrap(
        <SettingsModal
          open={true}
          initialTab="general"
          settings={DEFAULT_SETTINGS}
          platform={MAC_PLATFORM}
          plugins={[]}
          pluginErrors={{}}
          settingsSlots={[]}
          onClose={vi.fn()}
          onUpdateSettings={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={onShowToast}
        />
      )
    );

    expect(screen.getByText(BROWSER_BOOKMARKLET_CODE)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("copy-bookmarklet-btn"));

    await act(async () => {
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(BROWSER_BOOKMARKLET_CODE);
    expect(onShowToast).toHaveBeenCalledWith(
      "Bookmarklet copied. Paste it as a browser bookmark URL.",
      "success"
    );
  });

  it("routes cold-start and hot lunampv:// network URLs through openMediaUrl and local files through openMediaFile", async () => {
    expect(isNetworkMediaUrl("https://www.bilibili.com/video/BV1xx411c7mD")).toBe(true);
    expect(isNetworkMediaUrl("rtsp://10.0.0.5:8554/stream")).toBe(true);
    expect(isNetworkMediaUrl("/Users/demo/movie.mkv")).toBe(false);
    expect(isNetworkMediaUrl("C:\\Videos\\demo.mp4")).toBe(false);

    let openMediaHandler:
      | ((payload: { path: string; start_time?: number; title?: string }) => void)
      | null = null;
    const onOpenMediaSpy = vi.spyOn(ipc, "onOpenMedia").mockImplementation(async (cb) => {
      openMediaHandler = cb;
      return () => {
        openMediaHandler = null;
      };
    });
    const pendingSpy = vi.spyOn(ipc, "appTakePendingOpenMedia").mockResolvedValue({
      path: "https://cdn.example.com/stream.m3u8",
      start_time: 42,
      title: "Live Feed",
    });
    const openUrlSpy = vi.spyOn(ipc, "mpvOpenUrl").mockResolvedValue(undefined);
    const openFileSpy = vi.spyOn(ipc, "mpvOpenFile").mockResolvedValue(undefined);

    render(<App />);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(pendingSpy).toHaveBeenCalledTimes(1);
    expect(openUrlSpy).toHaveBeenCalledWith(
      "https://cdn.example.com/stream.m3u8",
      undefined,
      undefined,
      "Live Feed",
      42
    );
    expect(openFileSpy).not.toHaveBeenCalled();

    // Hot local file open routes to mpvOpenFile while hot HTTP URL routes to mpvOpenUrl.
    expect(openMediaHandler).not.toBeNull();
    await act(async () => {
      openMediaHandler?.({ path: "/demo/local_episode.mkv", start_time: 10 });
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(openFileSpy).toHaveBeenCalledWith("/demo/local_episode.mkv", 10);

    await act(async () => {
      openMediaHandler?.({
        path: "https://cdn.example.com/second.mp4",
        start_time: 5,
        title: "Second Clip",
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(openUrlSpy).toHaveBeenCalledWith(
      "https://cdn.example.com/second.mp4",
      undefined,
      undefined,
      "Second Clip",
      5
    );

    onOpenMediaSpy.mockRestore();
    pendingSpy.mockRestore();
    openUrlSpy.mockRestore();
    openFileSpy.mockRestore();
  });

  it("renders LaunchHome active session banner and PluginWorkspaceView with macOS chrome and file drop", () => {
    const onOpenActiveSession = vi.fn();
    const session = {
      pluginId: "watch-together",
      slotId: "watch-together-inspector",
      title: "Screening Room DHJGPR",
      detail: "Host - 2 online",
      icon: "users",
      active: true,
    };

    const { unmount } = render(
      wrap(
        <LaunchHome
          platform={MAC_PLATFORM}
          history={[]}
          pluginSlots={[]}
          activeSession={session}
          onPickFile={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenUrl={vi.fn()}
          onClearHistory={vi.fn()}
          onOpenSettings={vi.fn()}
          onInvokePluginSlot={vi.fn()}
          onOpenActiveSession={onOpenActiveSession}
        />
      )
    );

    const banner = screen.getByTestId("home-active-session-banner");
    expect(within(banner).getByText("Screening Room DHJGPR")).toBeInTheDocument();
    fireEvent.click(within(banner).getByText("Return to room"));
    expect(onOpenActiveSession).toHaveBeenCalledWith(session);
    unmount();

    const onReturnHome = vi.fn();
    const onDropMediaPaths = vi.fn();
    let mountedSurface: string | undefined;
    const workspaceSlot: RegisteredPluginSlot = {
      id: "watch-together-inspector",
      pluginId: "watch-together",
      slotType: "inspector-tab",
      title: "Watch Together",
      icon: "users",
      translate: (k) => k,
      mount(container, api) {
        mountedSurface = api.getSurface?.();
        container.textContent = "Screening Room Ready";
      },
    };

    render(
      wrap(
        <PluginWorkspaceView
          platform={MAC_PLATFORM}
          slot={workspaceSlot}
          onReturnHome={onReturnHome}
          onOpenSettings={vi.fn()}
          onDropMediaPaths={onDropMediaPaths}
          onOpenUrl={vi.fn()}
        />
      )
    );

    expect(mountedSurface).toBe("workspace");
    expect(screen.getByText("Screening Room Ready")).toBeInTheDocument();
    const header = screen.getByRole("banner");
    expect(header).toHaveClass("pl-[92px]");
    fireEvent.click(screen.getByLabelText("Home"));
    expect(onReturnHome).toHaveBeenCalledTimes(1);

    const wsRoot = screen.getByTestId("plugin-workspace-view");
    fireEvent.drop(wsRoot, {
      dataTransfer: {
        files: [{ name: "movie.mkv", path: "/movies/movie.mkv" }],
        getData: () => "",
      },
    });
    expect(onDropMediaPaths).toHaveBeenCalledWith(["/movies/movie.mkv"]);
  });

  it("supports keyframe backward/forward shortcuts, exact 1s seeks, seekbar Alt bubbling, and Playback toggle", async () => {
    const onUpdateSettings = vi.fn();
    const { unmount } = render(
      wrap(
        <SettingsModal
          open
          initialTab="playback"
          settings={{ ...DEFAULT_SETTINGS, keyframe_seek: true }}
          platform={MAC_PLATFORM}
          plugins={[]}
          pluginErrors={{}}
          settingsSlots={[]}
          onClose={vi.fn()}
          onUpdateSettings={onUpdateSettings}
          onTogglePlugin={vi.fn()}
          onTogglePluginCapability={vi.fn()}
          onInstallPlugin={vi.fn()}
          onUninstallPlugin={vi.fn()}
          onShowToast={vi.fn()}
        />
      )
    );

    const kfSwitch = screen.getByRole("switch", { name: "Fast keyframe seek" });
    expect(kfSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(kfSwitch);
    expect(onUpdateSettings).toHaveBeenCalledWith({ keyframe_seek: false });

    fireEvent.click(screen.getByText("Keymaps"));
    expect(screen.getByText("Previous keyframe")).toBeInTheDocument();
    expect(screen.getByText("Next keyframe")).toBeInTheDocument();
    expect(screen.getByTestId("keymap-btn-seekKeyframeBack")).toHaveTextContent("\u2325 \u2190");
    expect(screen.getByTestId("keymap-btn-seekKeyframeForward")).toHaveTextContent("\u2325 \u2192");
    unmount();

    // Verify real App keyboard dispatch sends explicit mpv seek flags and bubbles Alt+Arrow from seekbar
    const cmdSpy = vi.spyOn(ipc, "mpvCommand");
    const settingsSpy = vi.spyOn(ipc, "settingsGet").mockResolvedValue({
      ...DEFAULT_SETTINGS,
      locale: "en",
      keyframe_seek: true,
    });
    const pendingSpy = vi.spyOn(ipc, "appTakePendingOpenMedia").mockResolvedValue({
      path: "/demo/keyframe_test.mkv",
      start_time: 12,
    });

    render(<App />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    cmdSpy.mockClear();

    // Playing state: 5s seek uses relative+keyframes, 1s uses relative+exact, Alt+Left uses playing nudge
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(cmdSpy).toHaveBeenLastCalledWith(["seek", "5", "relative+keyframes"]);

    fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(cmdSpy).toHaveBeenLastCalledWith(["seek", "-1", "relative+exact"]);

    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(cmdSpy).toHaveBeenLastCalledWith(["seek", "0.05", "relative+keyframes"]);
    expect(screen.getByText("Next keyframe")).toBeInTheDocument();

    // Seekbar must not swallow Alt+ArrowLeft when focused
    const seekbar = screen.getByRole("slider", { name: "Seek playback position" });
    fireEvent.keyDown(seekbar, { key: "ArrowLeft", altKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(cmdSpy).toHaveBeenLastCalledWith(["seek", "-0.5", "relative+keyframes"]);
    expect(screen.getByText("Previous keyframe")).toBeInTheDocument();

    // Pause playback, then Alt+ArrowLeft uses fine -0.05s keyframe step
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(cmdSpy).toHaveBeenLastCalledWith(["seek", "-0.05", "relative+keyframes"]);

    cmdSpy.mockRestore();
    settingsSpy.mockRestore();
    pendingSpy.mockRestore();
  });

  it("propagates Light theme to PlaybackStage chrome and plugin inspector tabs with topbar theme toggle", () => {
    let mountedPluginTheme: string | undefined;
    const themeProbeSlot: RegisteredPluginSlot = {
      id: "watch-together-inspector",
      pluginId: "watch-together",
      slotType: "inspector-tab",
      title: "Watch Together",
      icon: "users",
      translate: (k) => k,
      mount(container, api) {
        mountedPluginTheme = api.getTheme();
        container.textContent = `theme:${mountedPluginTheme}`;
      },
    };

    render(
      <I18nProvider initialPreference="en">
        <ThemeProvider initialPreference="light">
          <PlaybackStage
            platform={MAC_PLATFORM}
            settings={DEFAULT_SETTINGS}
            telemetry={{
              ...EMPTY_TELEMETRY,
              video_width: 1920,
              video_height: 1080,
              time_pos: 30,
              duration: 600,
              media_title: "Light Theme Demo",
            }}
            tracks={[]}
            chapters={[]}
            playlist={{ items: [], current_index: null }}
            fullscreen={false}
            drawerOpen
            activeDrawerTab="watch-together-inspector"
            hudOverlaySlots={[]}
            toolbarSlots={[]}
            inspectorSlots={[themeProbeSlot]}
            onSetDrawerOpen={vi.fn()}
            onSetDrawerTab={vi.fn()}
            onReturnHome={vi.fn()}
            onOpenSettings={vi.fn()}
            onTogglePlay={vi.fn()}
            onSeekTo={vi.fn()}
            onSetVolume={vi.fn()}
            onToggleMute={vi.fn()}
            onSetSpeed={vi.fn()}
            onSelectAudioTrack={vi.fn()}
            onSelectSubtitleTrack={vi.fn()}
            onPickSubtitle={vi.fn()}
            onAdjustSubDelay={vi.fn()}
            onResetSubDelay={vi.fn()}
            onAdjustSubScale={vi.fn()}
            onResetSubScale={vi.fn()}
            onScreenshot={vi.fn()}
            onToggleFullscreen={vi.fn()}
            onDropMediaFile={vi.fn()}
            onDropSubtitleFile={vi.fn()}
            onPlayPlaylistIndex={vi.fn()}
            onAddPlaylistFile={vi.fn()}
            onClearPlaylist={vi.fn()}
            onSlotBadgeChange={vi.fn()}
          />
        </ThemeProvider>
      </I18nProvider>
    );

    const stageRoot = screen.getByTestId("inspector-drawer").closest("[data-cinema-theme]");
    expect(stageRoot).toHaveAttribute("data-cinema-theme", "light");
    expect(mountedPluginTheme).toBe("light");

    // Topbar theme toggle switches PlaybackStage smoothly to dark
    fireEvent.click(screen.getByLabelText("Switch to dark theme"));
    expect(stageRoot).toHaveAttribute("data-cinema-theme", "dark");
  });
});
