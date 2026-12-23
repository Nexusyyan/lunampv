import type { KeymapPresetId } from "../types/ipc";

export type KeymapAction =
  | "playPause"
  | "seekBack5"
  | "seekForward5"
  | "seekBack1"
  | "seekForward1"
  | "volumeUp"
  | "volumeDown"
  | "mute"
  | "fullscreen"
  | "speedDown"
  | "speedUp"
  | "speedReset"
  | "screenshot"
  | "cycleAudio"
  | "cycleSub"
  | "toggleSub"
  | "subDelayDown"
  | "subDelayUp"
  | "openFile"
  | "openSettings"
  | "toggleDrawer"
  | "toggleStats";

export interface KeyBindingSpec {
  action: KeymapAction;
  labelKey: string;
  displayKey: string;
  match: (event: KeyboardEventLike) => boolean;
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  target?: EventTarget | null;
}

function hasPrimaryMod(e: KeyboardEventLike): boolean {
  return Boolean(e.metaKey || e.ctrlKey);
}

function noMods(e: KeyboardEventLike): boolean {
  return !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

function onlyShift(e: KeyboardEventLike): boolean {
  return Boolean(e.shiftKey) && !e.ctrlKey && !e.metaKey && !e.altKey;
}

function keyLower(e: KeyboardEventLike): string {
  return e.key.toLowerCase();
}

export const IINA_BINDINGS: KeyBindingSpec[] = [
  {
    action: "playPause",
    labelKey: "keymap.playPause",
    displayKey: "Space",
    match: (e) => (e.code === "Space" || e.key === " ") && noMods(e),
  },
  {
    action: "seekBack5",
    labelKey: "keymap.seekBack5",
    displayKey: "Left",
    match: (e) => e.key === "ArrowLeft" && noMods(e),
  },
  {
    action: "seekForward5",
    labelKey: "keymap.seekForward5",
    displayKey: "Right",
    match: (e) => e.key === "ArrowRight" && noMods(e),
  },
  {
    action: "seekBack1",
    labelKey: "keymap.seekBack1",
    displayKey: "Shift + Left",
    match: (e) => e.key === "ArrowLeft" && onlyShift(e),
  },
  {
    action: "seekForward1",
    labelKey: "keymap.seekForward1",
    displayKey: "Shift + Right",
    match: (e) => e.key === "ArrowRight" && onlyShift(e),
  },
  {
    action: "volumeUp",
    labelKey: "keymap.volumeUp",
    displayKey: "Up",
    match: (e) => e.key === "ArrowUp" && noMods(e),
  },
  {
    action: "volumeDown",
    labelKey: "keymap.volumeDown",
    displayKey: "Down",
    match: (e) => e.key === "ArrowDown" && noMods(e),
  },
  {
    action: "fullscreen",
    labelKey: "keymap.fullscreen",
    displayKey: "F",
    match: (e) => keyLower(e) === "f" && noMods(e),
  },
  {
    action: "mute",
    labelKey: "keymap.mute",
    displayKey: "M",
    match: (e) => keyLower(e) === "m" && noMods(e),
  },
  {
    action: "speedDown",
    labelKey: "keymap.speedDown",
    displayKey: "[",
    match: (e) => e.key === "[" && !e.ctrlKey && !e.metaKey && !e.altKey,
  },
  {
    action: "speedUp",
    labelKey: "keymap.speedUp",
    displayKey: "]",
    match: (e) => e.key === "]" && !e.ctrlKey && !e.metaKey && !e.altKey,
  },
  {
    action: "speedReset",
    labelKey: "keymap.speedReset",
    displayKey: "\\",
    match: (e) => e.key === "\\" && !e.ctrlKey && !e.metaKey && !e.altKey,
  },
  {
    action: "screenshot",
    labelKey: "keymap.screenshot",
    displayKey: "S",
    match: (e) => keyLower(e) === "s" && noMods(e),
  },
  {
    action: "cycleAudio",
    labelKey: "keymap.cycleAudio",
    displayKey: "A",
    match: (e) => keyLower(e) === "a" && noMods(e),
  },
  {
    action: "cycleSub",
    labelKey: "keymap.cycleSub",
    displayKey: "L",
    match: (e) => keyLower(e) === "l" && noMods(e),
  },
  {
    action: "subDelayDown",
    labelKey: "keymap.subDelayDown",
    displayKey: "Z",
    match: (e) => keyLower(e) === "z" && noMods(e),
  },
  {
    action: "subDelayUp",
    labelKey: "keymap.subDelayUp",
    displayKey: "X",
    match: (e) => keyLower(e) === "x" && noMods(e),
  },
  {
    action: "openFile",
    labelKey: "keymap.openFile",
    displayKey: "Cmd/Ctrl + O",
    match: (e) => keyLower(e) === "o" && hasPrimaryMod(e) && !e.altKey && !e.shiftKey,
  },
  {
    action: "openSettings",
    labelKey: "keymap.openSettings",
    displayKey: "Cmd/Ctrl + ,",
    match: (e) => e.key === "," && hasPrimaryMod(e) && !e.altKey,
  },
  {
    action: "toggleDrawer",
    labelKey: "keymap.toggleDrawer",
    displayKey: "I",
    match: (e) => keyLower(e) === "i" && noMods(e),
  },
  {
    action: "toggleStats",
    labelKey: "keymap.toggleStats",
    displayKey: "Shift + I",
    match: (e) => keyLower(e) === "i" && onlyShift(e),
  },
];

export const POTPLAYER_BINDINGS: KeyBindingSpec[] = [
  {
    action: "playPause",
    labelKey: "keymap.playPause",
    displayKey: "Space",
    match: (e) => (e.code === "Space" || e.key === " ") && noMods(e),
  },
  {
    action: "fullscreen",
    labelKey: "keymap.fullscreen",
    displayKey: "Enter",
    match: (e) => e.key === "Enter" && noMods(e),
  },
  {
    action: "seekBack5",
    labelKey: "keymap.seekBack5",
    displayKey: "Left",
    match: (e) => e.key === "ArrowLeft" && noMods(e),
  },
  {
    action: "seekForward5",
    labelKey: "keymap.seekForward5",
    displayKey: "Right",
    match: (e) => e.key === "ArrowRight" && noMods(e),
  },
  {
    action: "seekBack1",
    labelKey: "keymap.seekBack1",
    displayKey: "Shift + Left",
    match: (e) => e.key === "ArrowLeft" && onlyShift(e),
  },
  {
    action: "seekForward1",
    labelKey: "keymap.seekForward1",
    displayKey: "Shift + Right",
    match: (e) => e.key === "ArrowRight" && onlyShift(e),
  },
  {
    action: "volumeUp",
    labelKey: "keymap.volumeUp",
    displayKey: "Up",
    match: (e) => e.key === "ArrowUp" && noMods(e),
  },
  {
    action: "volumeDown",
    labelKey: "keymap.volumeDown",
    displayKey: "Down",
    match: (e) => e.key === "ArrowDown" && noMods(e),
  },
  {
    action: "mute",
    labelKey: "keymap.mute",
    displayKey: "M",
    match: (e) => keyLower(e) === "m" && noMods(e),
  },
  {
    action: "speedUp",
    labelKey: "keymap.speedUp",
    displayKey: "C",
    match: (e) => keyLower(e) === "c" && noMods(e),
  },
  {
    action: "speedDown",
    labelKey: "keymap.speedDown",
    displayKey: "X",
    match: (e) => keyLower(e) === "x" && noMods(e),
  },
  {
    action: "speedReset",
    labelKey: "keymap.speedReset",
    displayKey: "Z",
    match: (e) => keyLower(e) === "z" && noMods(e),
  },
  {
    action: "toggleSub",
    labelKey: "keymap.toggleSub",
    displayKey: "Alt + H",
    match: (e) => keyLower(e) === "h" && Boolean(e.altKey) && !e.ctrlKey && !e.metaKey,
  },
  {
    action: "subDelayDown",
    labelKey: "keymap.subDelayDown",
    displayKey: "<",
    match: (e) => (e.key === "<" || (e.key === "," && Boolean(e.shiftKey))) && !e.ctrlKey && !e.metaKey && !e.altKey,
  },
  {
    action: "subDelayUp",
    labelKey: "keymap.subDelayUp",
    displayKey: ">",
    match: (e) => (e.key === ">" || (e.key === "." && Boolean(e.shiftKey))) && !e.ctrlKey && !e.metaKey && !e.altKey,
  },
  {
    action: "screenshot",
    labelKey: "keymap.screenshot",
    displayKey: "Ctrl + E",
    match: (e) => keyLower(e) === "e" && hasPrimaryMod(e) && !e.altKey && !e.shiftKey,
  },
  {
    action: "openFile",
    labelKey: "keymap.openFile",
    displayKey: "Ctrl + O",
    match: (e) => keyLower(e) === "o" && hasPrimaryMod(e) && !e.altKey && !e.shiftKey,
  },
  {
    action: "openSettings",
    labelKey: "keymap.openSettings",
    displayKey: "F5",
    match: (e) => e.key === "F5" && noMods(e),
  },
  {
    action: "toggleDrawer",
    labelKey: "keymap.toggleDrawer",
    displayKey: "F6",
    match: (e) => e.key === "F6" && noMods(e),
  },
  {
    action: "toggleStats",
    labelKey: "keymap.toggleStats",
    displayKey: "Shift + I",
    match: (e) => keyLower(e) === "i" && onlyShift(e),
  },
];

export interface EffectiveKeyBinding extends KeyBindingSpec {
  defaultDisplayKey: string;
  isCustom: boolean;
}

const MODIFIER_ONLY_KEYS = new Set(["Shift", "Control", "Meta", "Alt", "OS", "AltGraph"]);

const KEY_TO_TOKEN: Record<string, string> = {
  " ": "Space",
  Spacebar: "Space",
  Enter: "Enter",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Backspace: "Backspace",
  Tab: "Tab",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

const CODE_TO_KEY_TOKEN: Record<string, string> = {
  Space: "Space",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

function normalizeKeyTokenFromEvent(e: KeyboardEventLike): string | null {
  if (!e.key || MODIFIER_ONLY_KEYS.has(e.key) || e.key === "Escape") {
    return null;
  }
  if (e.code === "Space" || e.key === " ") return "Space";
  if (e.key in KEY_TO_TOKEN) return KEY_TO_TOKEN[e.key];
  if (/^F([1-9]|1[0-2])$/i.test(e.key)) return e.key.toUpperCase();
  if (e.code && /^Key([A-Z])$/.test(e.code)) {
    return e.code.slice(3).toUpperCase();
  }
  if (e.code && /^Digit([0-9])$/.test(e.code)) {
    return e.code.slice(5);
  }
  if (e.code && e.code in CODE_TO_KEY_TOKEN) {
    return CODE_TO_KEY_TOKEN[e.code];
  }
  if (e.key.length === 1) {
    return e.key.toUpperCase();
  }
  return e.key;
}

export function formatKeyboardEventToCombo(event: KeyboardEventLike): string | null {
  const keyToken = normalizeKeyTokenFromEvent(event);
  if (!keyToken) return null;
  const parts: string[] = [];
  if (event.metaKey || event.ctrlKey) parts.push("Cmd/Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(keyToken);
  return parts.join(" + ");
}

export function matchKeyCombo(combo: string, event: KeyboardEventLike): boolean {
  const trimmed = combo.trim();
  if (!trimmed) return false;
  const tokens = trimmed
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.length === 0) return false;

  let reqPrimary = false;
  let reqAlt = false;
  let reqShift = false;
  let keyToken = "";

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === "cmd/ctrl" || low === "cmd" || low === "ctrl" || low === "meta") {
      reqPrimary = true;
    } else if (low === "alt" || low === "option") {
      reqAlt = true;
    } else if (low === "shift") {
      reqShift = true;
    } else {
      keyToken = tok;
    }
  }
  if (!keyToken) return false;

  const hasPrimary = Boolean(event.metaKey || event.ctrlKey);
  const hasAlt = Boolean(event.altKey);
  const hasShift = Boolean(event.shiftKey);

  // Shifted punctuation characters (e.g. "<", ">", "?") inherently hold Shift on most layouts.
  const isShiftedPunct = keyToken.length === 1 && "<>?!@#$%^&*()_+{}|:\"~".includes(keyToken);
  if (hasPrimary !== reqPrimary || hasAlt !== reqAlt) return false;
  if (!isShiftedPunct && hasShift !== reqShift) return false;

  const eventToken = normalizeKeyTokenFromEvent(event);
  if (eventToken && eventToken.toLowerCase() === keyToken.toLowerCase()) {
    return true;
  }
  return event.key.toLowerCase() === keyToken.toLowerCase();
}

export function getKeymapBindings(preset: KeymapPresetId): KeyBindingSpec[] {
  return preset === "potplayer" ? POTPLAYER_BINDINGS : IINA_BINDINGS;
}

export function getEffectiveKeymapBindings(
  preset: KeymapPresetId,
  customKeymaps?: Record<string, string> | null
): EffectiveKeyBinding[] {
  const base = getKeymapBindings(preset);
  const overrides = customKeymaps ?? {};
  return base.map((spec) => {
    const customCombo = overrides[spec.action]?.trim();
    if (customCombo) {
      return {
        ...spec,
        displayKey: customCombo,
        defaultDisplayKey: spec.displayKey,
        isCustom: true,
        match: (ev) => matchKeyCombo(customCombo, ev),
      };
    }
    return {
      ...spec,
      defaultDisplayKey: spec.displayKey,
      isCustom: false,
    };
  });
}

export function getEffectiveShortcutLabel(
  preset: KeymapPresetId,
  action: KeymapAction,
  os: "macos" | "windows" | "linux",
  customKeymaps?: Record<string, string> | null
): string {
  const found = getEffectiveKeymapBindings(preset, customKeymaps).find((b) => b.action === action);
  return found ? formatDisplayKey(found.displayKey, os) : "";
}

const MAC_KEY_TOKENS: Record<string, string> = {
  Space: "\u2423",
  Enter: "\u21a9",
  Left: "\u2190",
  Right: "\u2192",
  Up: "\u2191",
  Down: "\u2193",
  Shift: "\u21e7",
  Alt: "\u2325",
  Ctrl: "\u2318",
  "Cmd/Ctrl": "\u2318",
};

export function formatDisplayKey(
  displayKey: string,
  os: "macos" | "windows" | "linux"
): string {
  if (os !== "macos") {
    return displayKey.replace("Cmd/Ctrl", "Ctrl");
  }
  const parts = displayKey.split(" + ").map((token) => MAC_KEY_TOKENS[token] ?? token);
  return parts.join(" ");
}

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (typeof el.getAttribute === "function" && el.getAttribute("contenteditable") === "true") {
    return true;
  }
  return false;
}

export function matchKeymapAction(
  preset: KeymapPresetId,
  event: KeyboardEventLike,
  customKeymaps?: Record<string, string> | null
): KeymapAction | null {
  if (isEditableTarget(event.target)) {
    return null;
  }
  const bindings = getEffectiveKeymapBindings(preset, customKeymaps);
  // Check customized bindings first so user overrides take priority over preset defaults.
  for (const spec of bindings) {
    if (spec.isCustom && spec.match(event)) {
      return spec.action;
    }
  }
  for (const spec of bindings) {
    if (!spec.isCustom && spec.match(event)) {
      return spec.action;
    }
  }
  return null;
}
