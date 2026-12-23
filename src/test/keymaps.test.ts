import { describe, expect, it } from "vitest";
import {
  formatDisplayKey,
  formatKeyboardEventToCombo,
  getKeymapBindings,
  matchKeymapAction,
} from "../lib/keymaps";

describe("dual keymap engine", () => {
  it("matches modern IINA preset shortcuts", () => {
    expect(matchKeymapAction("iina", { key: " ", code: "Space" })).toBe("playPause");
    expect(matchKeymapAction("iina", { key: "ArrowLeft" })).toBe("seekBack5");
    expect(matchKeymapAction("iina", { key: "ArrowRight", shiftKey: true })).toBe("seekForward1");
    expect(matchKeymapAction("iina", { key: "ArrowUp" })).toBe("volumeUp");
    expect(matchKeymapAction("iina", { key: "f" })).toBe("fullscreen");
    expect(matchKeymapAction("iina", { key: "m" })).toBe("mute");
    expect(matchKeymapAction("iina", { key: "[" })).toBe("speedDown");
    expect(matchKeymapAction("iina", { key: "]" })).toBe("speedUp");
    expect(matchKeymapAction("iina", { key: "s" })).toBe("screenshot");
    expect(matchKeymapAction("iina", { key: "a" })).toBe("cycleAudio");
    expect(matchKeymapAction("iina", { key: "l" })).toBe("cycleSub");
    expect(matchKeymapAction("iina", { key: "z" })).toBe("subDelayDown");
    expect(matchKeymapAction("iina", { key: "x" })).toBe("subDelayUp");
    expect(matchKeymapAction("iina", { key: "o", metaKey: true })).toBe("openFile");
    expect(matchKeymapAction("iina", { key: ",", ctrlKey: true })).toBe("openSettings");
    expect(matchKeymapAction("iina", { key: "i" })).toBe("toggleDrawer");
    expect(matchKeymapAction("iina", { key: "I", shiftKey: true })).toBe("toggleStats");
  });

  it("matches classic PotPlayer preset shortcuts", () => {
    expect(matchKeymapAction("potplayer", { key: " ", code: "Space" })).toBe("playPause");
    expect(matchKeymapAction("potplayer", { key: "Enter" })).toBe("fullscreen");
    expect(matchKeymapAction("potplayer", { key: "ArrowLeft" })).toBe("seekBack5");
    expect(matchKeymapAction("potplayer", { key: "ArrowDown" })).toBe("volumeDown");
    expect(matchKeymapAction("potplayer", { key: "c" })).toBe("speedUp");
    expect(matchKeymapAction("potplayer", { key: "x" })).toBe("speedDown");
    expect(matchKeymapAction("potplayer", { key: "z" })).toBe("speedReset");
    expect(matchKeymapAction("potplayer", { key: "h", altKey: true })).toBe("toggleSub");
    expect(matchKeymapAction("potplayer", { key: "<", shiftKey: true })).toBe("subDelayDown");
    expect(matchKeymapAction("potplayer", { key: ">", shiftKey: true })).toBe("subDelayUp");
    expect(matchKeymapAction("potplayer", { key: "e", ctrlKey: true })).toBe("screenshot");
    expect(matchKeymapAction("potplayer", { key: "F5" })).toBe("openSettings");
    expect(matchKeymapAction("potplayer", { key: "F6" })).toBe("toggleDrawer");
  });

  it("ignores shortcuts when focus is inside input, textarea, or contenteditable", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");

    expect(matchKeymapAction("iina", { key: " ", code: "Space", target: input })).toBeNull();
    expect(matchKeymapAction("iina", { key: "f", target: textarea })).toBeNull();
    expect(matchKeymapAction("potplayer", { key: "Enter", target: editable })).toBeNull();
  });

  it("exposes structured cheatsheet bindings for both presets", () => {
    expect(getKeymapBindings("iina").length).toBeGreaterThanOrEqual(18);
    expect(getKeymapBindings("potplayer").length).toBeGreaterThanOrEqual(18);
  });

  it("formats macOS key symbols and normalizes Windows modifiers", () => {
    expect(formatDisplayKey("Space", "macos")).toBe("\u2423");
    expect(formatDisplayKey("Shift + Left", "macos")).toBe("\u21e7 \u2190");
    expect(formatDisplayKey("Cmd/Ctrl + O", "macos")).toBe("\u2318 O");
    expect(formatDisplayKey("Cmd/Ctrl + ,", "macos")).toBe("\u2318 ,");
    expect(formatDisplayKey("Alt + H", "macos")).toBe("\u2325 H");
    expect(formatDisplayKey("Cmd/Ctrl + O", "windows")).toBe("Ctrl + O");
    expect(formatDisplayKey("Space", "windows")).toBe("Space");
  });

  it("supports custom user keymap overrides and combo formatting", () => {
    expect(formatKeyboardEventToCombo({ key: "i", code: "KeyI", shiftKey: true })).toBe(
      "Shift + I"
    );
    expect(formatKeyboardEventToCombo({ key: "F2", code: "F2" })).toBe("F2");
    expect(formatKeyboardEventToCombo({ key: "Shift", shiftKey: true })).toBeNull();

    const custom = { toggleStats: "F2" };
    expect(matchKeymapAction("iina", { key: "F2", code: "F2" }, custom)).toBe("toggleStats");
    expect(matchKeymapAction("iina", { key: "I", shiftKey: true }, custom)).toBeNull();
  });
});
