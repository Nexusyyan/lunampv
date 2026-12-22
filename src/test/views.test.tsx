import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { I18nProvider } from "../lib/i18n";
import { DEFAULT_SETTINGS, EMPTY_TELEMETRY, ipc, resetPreviewStoreForTest } from "../lib/ipc";
import { ThemeProvider } from "../lib/theme";
import type { PlatformInfo } from "../types/ipc";
import { LaunchHome } from "../views/LaunchHome";
import { PlaybackStage } from "../views/PlaybackStage";
import { SettingsModal } from "../views/SettingsModal";
import { TrayPopover } from "../views/TrayPopover";

const MAC_PLATFORM: PlatformInfo = {
  os: "macos",
  arch: "aarch64",
  app_version: "0.1.0",
  overlay_mode: "single",
  os_theme: "dark",
  supports_backdrop_blur: true,
};

function wrap(ui: React.ReactElement) {
  return (
    <I18nProvider initialPreference="en">
      <ThemeProvider initialPreference="dark">{ui}</ThemeProvider>
    </I18nProvider>
  );
}

describe("core UI views", () => {
  beforeEach(() => {
    resetPreviewStoreForTest();
  });

  it("renders LaunchHome with recent playback, plugin launchers, and instant ZH/EN toggle", () => {
    const onOpenFile = vi.fn();
    render(
      wrap(
        <LaunchHome
          platform={MAC_PLATFORM}
          keymapPreset="iina"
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
              description: "Sync playback",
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

    expect(screen.getByText("Drop a video to begin playback")).toBeInTheDocument();
    expect(screen.getByText("Sample Film")).toBeInTheDocument();
    expect(screen.getByText("Resume at 01:35")).toBeInTheDocument();
    expect(screen.getByText("Watch Together")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Sample Film"));
    expect(onOpenFile).toHaveBeenCalledWith("/demo/sample.mkv", 95);

    // Instant locale toggle switches UI to zh-CN
    fireEvent.click(screen.getByLabelText("Switch language"));
    expect(screen.queryByText("Drop a video to begin playback")).not.toBeInTheDocument();
  });

  it("renders PlaybackStage pre-frame cover while video_width === 0 and hides it once frames arrive", () => {
    const baseProps = {
      platform: MAC_PLATFORM,
      settings: DEFAULT_SETTINGS,
      tracks: [],
      chapters: [{ index: 0, title: "Intro", time: 0 }],
      playlist: { items: [], current_index: null },
      fullscreen: false,
      drawerOpen: true,
      activeDrawerTab: "tracks",
      hudOverlaySlots: [],
      toolbarSlots: [],
      inspectorSlots: [],
      onSetDrawerOpen: vi.fn(),
      onSetDrawerTab: vi.fn(),
      onReturnHome: vi.fn(),
      onOpenSettings: vi.fn(),
      onTogglePlay: vi.fn(),
      onSeekTo: vi.fn(),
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
    expect(screen.getByTestId("cinema-hud-frame")).toHaveClass("right-[332px]");
    expect(screen.getByTestId("inspector-drawer")).toBeInTheDocument();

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
            pause: false,
            media_title: "Nocturne Demo",
          }}
        />
      )
    );
    expect(screen.queryByTestId("pre-frame-cover")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inspector-drawer")).not.toBeInTheDocument();
    expect(screen.getByTestId("cinema-hud-frame")).toHaveClass("right-4");
    expect(screen.getByText("02:00")).toBeInTheDocument();
    expect(screen.getByText("10:00")).toBeInTheDocument();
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

  it("renders 308px TrayPopover cleanly with zero idle polling timers", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    render(wrap(<TrayPopover />));
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("LunaMPV")).toBeInTheDocument();
    expect(screen.getByText("Show window")).toBeInTheDocument();
    expect(screen.getByText("Open file")).toBeInTheDocument();
    expect(screen.getByText("Settings & Plugins")).toBeInTheDocument();
    expect(screen.getByText("Quit LunaMPV")).toBeInTheDocument();
    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
  });

  it("renders SettingsModal tabs including keymaps cheatsheet, plugins, and updates", () => {
    const onUpdateSettings = vi.fn();
    render(
      wrap(
        <SettingsModal
          open={true}
          initialTab="keymaps"
          settings={DEFAULT_SETTINGS}
          platform={MAC_PLATFORM}
          plugins={[
            {
              id: "quality-lab",
              name: "Quality Lab",
              version: "0.1.0",
              description: "Shaders and GPU telemetry",
              author: "LunaMPV",
              api_version: "1.0",
              entry: "index.js",
              slots: ["inspector-tab"],
              capabilities: ["mpv", "storage"],
              granted_capabilities: ["mpv", "storage"],
              enabled: true,
              builtin: true,
              root_dir: "plugins/quality-lab",
              bundled_files: ["index.js"],
              declared_locales: {},
            },
          ]}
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

    expect(screen.getByText("Keyboard shortcut preset")).toBeInTheDocument();
    fireEvent.click(screen.getByText("PotPlayer (Classic)"));
    expect(onUpdateSettings).toHaveBeenCalledWith({ keymap_preset: "potplayer" });

    fireEvent.click(screen.getByText("Plugins"));
    expect(screen.getByText("Quality Lab")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Updates & About"));
    expect(screen.getByText("Check for updates")).toBeInTheDocument();
  });
});
