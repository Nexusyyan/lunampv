import { describe, expect, it } from "vitest";
import {
  applyCustomKeymapOverride,
  countPresetKeymapOverrides,
  formatDisplayKey,
  formatKeyboardEventToCombo,
  getEffectiveKeymapBindings,
  getKeymapBindings,
  isEditableTarget,
  isRepeatableAction,
  isReservedSystemShortcut,
  matchKeymapAction,
  resetPresetKeymapOverrides,
} from "../lib/keymaps";

describe("dual keymap engine", () => {
  it("matches modern IINA preset shortcuts", () => {
    expect(matchKeymapAction("iina", { key: " ", code: "Space" })).toBe("playPause");
    expect(matchKeymapAction("iina", { key: "ArrowLeft" })).toBe("seekBack5");
    expect(matchKeymapAction("iina", { key: "ArrowRight", shiftKey: true })).toBe("seekForward1");
    expect(matchKeymapAction("iina", { key: "ArrowLeft", altKey: true })).toBe("seekKeyframeBack");
    expect(matchKeymapAction("iina", { key: "ArrowRight", altKey: true })).toBe(
      "seekKeyframeForward"
    );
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
    expect(matchKeymapAction("iina", { key: "P", code: "KeyP", shiftKey: true })).toBe("prevTrack");
    expect(matchKeymapAction("iina", { key: "N", code: "KeyN", shiftKey: true })).toBe("nextTrack");
    expect(matchKeymapAction("iina", { key: "o", metaKey: true })).toBe("openFile");
    expect(matchKeymapAction("iina", { key: ",", ctrlKey: true })).toBe("openSettings");
    expect(matchKeymapAction("iina", { key: "i" })).toBe("toggleDrawer");
    expect(matchKeymapAction("iina", { key: "I", shiftKey: true })).toBe("toggleStats");
  });

  it("matches classic PotPlayer preset shortcuts including macOS Option+H", () => {
    expect(matchKeymapAction("potplayer", { key: " ", code: "Space" })).toBe("playPause");
    expect(matchKeymapAction("potplayer", { key: "Enter" })).toBe("fullscreen");
    expect(matchKeymapAction("potplayer", { key: "ArrowLeft" })).toBe("seekBack5");
    expect(matchKeymapAction("potplayer", { key: "ArrowLeft", altKey: true })).toBe(
      "seekKeyframeBack"
    );
    expect(matchKeymapAction("potplayer", { key: "ArrowRight", altKey: true })).toBe(
      "seekKeyframeForward"
    );
    expect(matchKeymapAction("potplayer", { key: "ArrowDown" })).toBe("volumeDown");
    expect(matchKeymapAction("potplayer", { key: "c" })).toBe("speedUp");
    expect(matchKeymapAction("potplayer", { key: "x" })).toBe("speedDown");
    expect(matchKeymapAction("potplayer", { key: "z" })).toBe("speedReset");
    expect(matchKeymapAction("potplayer", { key: "h", altKey: true })).toBe("toggleSub");
    expect(matchKeymapAction("potplayer", { key: "\u02d9", code: "KeyH", altKey: true })).toBe(
      "toggleSub"
    );
    expect(matchKeymapAction("potplayer", { key: "<", shiftKey: true })).toBe("subDelayDown");
    expect(matchKeymapAction("potplayer", { key: ">", shiftKey: true })).toBe("subDelayUp");
    expect(matchKeymapAction("potplayer", { key: "PageUp" })).toBe("prevTrack");
    expect(matchKeymapAction("potplayer", { key: "PageDown" })).toBe("nextTrack");
    expect(matchKeymapAction("potplayer", { key: "e", ctrlKey: true })).toBe("screenshot");
    expect(matchKeymapAction("potplayer", { key: "F5" })).toBe("openSettings");
    expect(matchKeymapAction("potplayer", { key: "F6" })).toBe("toggleDrawer");
  });

  it("treats only text inputs as editable targets and blocks non-text range/checkbox inputs", () => {
    const textInput = document.createElement("input");
    textInput.type = "text";
    const rangeInput = document.createElement("input");
    rangeInput.type = "range";
    const checkboxInput = document.createElement("input");
    checkboxInput.type = "checkbox";
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");

    expect(isEditableTarget(textInput)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(editable)).toBe(true);
    expect(isEditableTarget(rangeInput)).toBe(false);
    expect(isEditableTarget(checkboxInput)).toBe(false);

    expect(matchKeymapAction("iina", { key: " ", code: "Space", target: textInput })).toBeNull();
    expect(matchKeymapAction("iina", { key: "f", target: textarea })).toBeNull();
    expect(matchKeymapAction("potplayer", { key: "Enter", target: editable })).toBeNull();
  });

  it("exposes structured cheatsheet bindings for both presets", () => {
    expect(getKeymapBindings("iina").length).toBeGreaterThanOrEqual(20);
    expect(getKeymapBindings("potplayer").length).toBeGreaterThanOrEqual(20);
  });

  it("formats macOS key symbols cleanly and distinguishes Cmd vs Ctrl", () => {
    expect(formatDisplayKey("Space", "macos")).toBe("Space");
    expect(formatDisplayKey("Shift + Left", "macos")).toBe("\u21e7 \u2190");
    expect(formatDisplayKey("Cmd/Ctrl + O", "macos")).toBe("\u2318 O");
    expect(formatDisplayKey("Cmd + I", "macos")).toBe("\u2318 I");
    expect(formatDisplayKey("Ctrl + I", "macos")).toBe("\u2303 I");
    expect(formatDisplayKey("Cmd/Ctrl + ,", "macos")).toBe("\u2318 ,");
    expect(formatDisplayKey("Alt + H", "macos")).toBe("\u2325 H");
    expect(formatDisplayKey("Alt + Left", "macos")).toBe("\u2325 \u2190");
    expect(formatDisplayKey("Alt + Right", "windows")).toBe("Alt + Right");
    expect(formatDisplayKey("NumPlus", "macos")).toBe("Num+");
    expect(formatDisplayKey("Cmd/Ctrl + O", "windows")).toBe("Ctrl + O");
    expect(formatDisplayKey("Space", "windows")).toBe("Space");
  });

  it("handles preset-scoped overrides, explicit unbinding on conflict, Numpad+, and reserved macOS keys", () => {
    expect(formatKeyboardEventToCombo({ key: "i", code: "KeyI", shiftKey: true }, "macos")).toBe(
      "Shift + I"
    );
    expect(formatKeyboardEventToCombo({ key: "F2", code: "F2" }, "windows")).toBe("F2");
    expect(formatKeyboardEventToCombo({ key: "+", code: "NumpadAdd" }, "windows")).toBe("NumPlus");
    expect(formatKeyboardEventToCombo({ key: "Shift", shiftKey: true }, "macos")).toBeNull();
    expect(isReservedSystemShortcut("Cmd + Q", "macos")).toBe(true);
    expect(isReservedSystemShortcut("Cmd + Q", "windows")).toBe(false);
    expect(isRepeatableAction("screenshot")).toBe(false);
    expect(isRepeatableAction("seekForward5")).toBe(true);
    expect(isRepeatableAction("seekKeyframeBack")).toBe(true);
    expect(isRepeatableAction("seekKeyframeForward")).toBe(true);
    expect(
      formatKeyboardEventToCombo({ key: "ArrowLeft", altKey: true }, "macos")
    ).toBe("Alt + Left");

    // Rebinding "mute" to "F" in IINA explicitly unbinds "fullscreen" instead of leaving a ghost binding.
    const fEvent = { key: "f", code: "KeyF" };
    const { nextKeymaps, conflict } = applyCustomKeymapOverride("iina", "mute", "F", fEvent, {});
    expect(conflict?.action).toBe("fullscreen");
    expect(nextKeymaps["iina:mute"]).toBe("F");
    expect(nextKeymaps["iina:fullscreen"]).toBe("");

    const iinaBindings = getEffectiveKeymapBindings("iina", nextKeymaps);
    const fsBinding = iinaBindings.find((b) => b.action === "fullscreen");
    expect(fsBinding?.isUnbound).toBe(true);
    expect(matchKeymapAction("iina", fEvent, nextKeymaps)).toBe("mute");

    // PotPlayer preset remains completely isolated from IINA overrides.
    expect(countPresetKeymapOverrides("iina", nextKeymaps)).toBe(2);
    expect(countPresetKeymapOverrides("potplayer", nextKeymaps)).toBe(0);
    expect(matchKeymapAction("potplayer", { key: "Enter" }, nextKeymaps)).toBe("fullscreen");

    // Resetting IINA clears only IINA overrides.
    const cleared = resetPresetKeymapOverrides("iina", nextKeymaps);
    expect(countPresetKeymapOverrides("iina", cleared)).toBe(0);
    expect(matchKeymapAction("iina", fEvent, cleared)).toBe("fullscreen");

    // NumpadAdd custom shortcut matches cleanly without breaking on "+".
    const numpadMap = { "iina:volumeUp": "NumPlus" };
    expect(matchKeymapAction("iina", { key: "+", code: "NumpadAdd" }, numpadMap)).toBe("volumeUp");
  });
});
