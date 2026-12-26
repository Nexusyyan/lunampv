import type { KeymapPresetId } from "../types/ipc";

export type KeymapAction =
  | "playPause"
  | "seekBack5"
  | "seekForward5"
  | "seekBack1"
  | "seekForward1"
  | "seekKeyframeBack"
  | "seekKeyframeForward"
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
  | "prevTrack"
  | "nextTrack"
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
  repeat?: boolean;
  target?: EventTarget | null;
}

const REPEATABLE_ACTIONS = new Set<KeymapAction>([
  "seekBack5",
  "seekForward5",
  "seekBack1",
  "seekForward1",
  "seekKeyframeBack",
  "seekKeyframeForward",
  "volumeUp",
  "volumeDown",
  "speedDown",
  "speedUp",
  "subDelayDown",
  "subDelayUp",
]);

export function isRepeatableAction(action: KeymapAction): boolean {
  return REPEATABLE_ACTIONS.has(action);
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

function onlyAlt(e: KeyboardEventLike): boolean {
  return Boolean(e.altKey) && !e.ctrlKey && !e.metaKey && !e.shiftKey;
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
    action: "seekKeyframeBack",
    labelKey: "keymap.seekKeyframeBack",
    displayKey: "Alt + Left",
    match: (e) => e.key === "ArrowLeft" && onlyAlt(e),
  },
  {
    action: "seekKeyframeForward",
    labelKey: "keymap.seekKeyframeForward",
    displayKey: "Alt + Right",
    match: (e) => e.key === "ArrowRight" && onlyAlt(e),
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
    action: "prevTrack",
    labelKey: "keymap.prevTrack",
    displayKey: "Shift + P",
    match: (e) => (keyLower(e) === "p" || e.code === "KeyP") && onlyShift(e),
  },
  {
    action: "nextTrack",
    labelKey: "keymap.nextTrack",
    displayKey: "Shift + N",
    match: (e) => (keyLower(e) === "n" || e.code === "KeyN") && onlyShift(e),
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
    match: (e) => (keyLower(e) === "i" || e.code === "KeyI") && onlyShift(e),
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
    action: "seekKeyframeBack",
    labelKey: "keymap.seekKeyframeBack",
    displayKey: "Alt + Left",
    match: (e) => e.key === "ArrowLeft" && onlyAlt(e),
  },
  {
    action: "seekKeyframeForward",
    labelKey: "keymap.seekKeyframeForward",
    displayKey: "Alt + Right",
    match: (e) => e.key === "ArrowRight" && onlyAlt(e),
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
    match: (e) =>
      (keyLower(e) === "h" || e.code === "KeyH") && Boolean(e.altKey) && !e.ctrlKey && !e.metaKey,
  },
  {
    action: "subDelayDown",
    labelKey: "keymap.subDelayDown",
    displayKey: "<",
    match: (e) =>
      (e.key === "<" || (e.key === "," && Boolean(e.shiftKey))) &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey,
  },
  {
    action: "subDelayUp",
    labelKey: "keymap.subDelayUp",
    displayKey: ">",
    match: (e) =>
      (e.key === ">" || (e.key === "." && Boolean(e.shiftKey))) &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey,
  },
  {
    action: "prevTrack",
    labelKey: "keymap.prevTrack",
    displayKey: "PageUp",
    match: (e) => e.key === "PageUp" && noMods(e),
  },
  {
    action: "nextTrack",
    labelKey: "keymap.nextTrack",
    displayKey: "PageDown",
    match: (e) => e.key === "PageDown" && noMods(e),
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
    match: (e) => (keyLower(e) === "i" || e.code === "KeyI") && onlyShift(e),
  },
];

export interface EffectiveKeyBinding extends KeyBindingSpec {
  defaultDisplayKey: string;
  isCustom: boolean;
  isUnbound: boolean;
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
  "+": "Plus",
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
  NumpadAdd: "NumPlus",
  NumpadSubtract: "NumMinus",
  NumpadMultiply: "NumMul",
  NumpadDivide: "NumDiv",
};

function normalizeKeyTokenFromEvent(e: KeyboardEventLike): string | null {
  if (!e.key || MODIFIER_ONLY_KEYS.has(e.key) || e.key === "Escape") {
    return null;
  }
  if (e.code === "Space" || e.key === " ") return "Space";
  if (e.code && e.code.startsWith("Numpad") && e.code in CODE_TO_KEY_TOKEN) {
    return CODE_TO_KEY_TOKEN[e.code];
  }
  if (e.key in KEY_TO_TOKEN) return KEY_TO_TOKEN[e.key];
  if (/^F([1-9]|1[0-2])$/i.test(e.key)) return e.key.toUpperCase();

  // Prefer layout-aware ASCII e.key (supports AZERTY/QWERTZ), falling back to e.code
  // when Alt/Option dead-key composition produces non-ASCII glyphs (e.g. macOS Option+H).
  if (e.key.length === 1 && !e.altKey) {
    const ch = e.key;
    if (/^[a-zA-Z0-9]$/.test(ch)) return ch.toUpperCase();
    if (ch === "+") return "Plus";
    if (/^[\[\]\\;',./\-=`<>?!@#$%^&*()_{}|:"~]$/.test(ch)) {
      if (e.code && e.code in CODE_TO_KEY_TOKEN && e.shiftKey) {
        return CODE_TO_KEY_TOKEN[e.code];
      }
      return ch;
    }
  }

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

export function formatKeyboardEventToCombo(
  event: KeyboardEventLike,
  os: "macos" | "windows" | "linux" = "windows"
): string | null {
  const keyToken = normalizeKeyTokenFromEvent(event);
  if (!keyToken) return null;
  const parts: string[] = [];
  if (os === "macos") {
    if (event.metaKey) parts.push("Cmd");
    if (event.ctrlKey) parts.push("Ctrl");
  } else if (event.metaKey || event.ctrlKey) {
    parts.push("Cmd/Ctrl");
  }
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(keyToken);
  return parts.join(" + ");
}

const MAC_RESERVED_COMBOS = new Set(["cmd + q", "cmd + w", "cmd + h", "cmd + m"]);

export function isReservedSystemShortcut(
  combo: string,
  os: "macos" | "windows" | "linux"
): boolean {
  if (os !== "macos") return false;
  return MAC_RESERVED_COMBOS.has(combo.trim().toLowerCase());
}

export function splitComboTokens(combo: string): string[] {
  const trimmed = combo.trim();
  if (!trimmed) return [];
  if (trimmed === "+") return ["Plus"];
  return trimmed
    .split(" + ")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function matchKeyCombo(combo: string, event: KeyboardEventLike): boolean {
  const tokens = splitComboTokens(combo);
  if (tokens.length === 0) return false;

  let reqPrimaryAny = false;
  let reqMeta = false;
  let reqCtrl = false;
  let reqAlt = false;
  let reqShift = false;
  let keyToken = "";

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === "cmd/ctrl") {
      reqPrimaryAny = true;
    } else if (low === "cmd" || low === "meta") {
      reqMeta = true;
    } else if (low === "ctrl") {
      reqCtrl = true;
    } else if (low === "alt" || low === "option") {
      reqAlt = true;
    } else if (low === "shift") {
      reqShift = true;
    } else {
      keyToken = tok;
    }
  }
  if (!keyToken) return false;

  const hasMeta = Boolean(event.metaKey);
  const hasCtrl = Boolean(event.ctrlKey);
  const hasAlt = Boolean(event.altKey);
  const hasShift = Boolean(event.shiftKey);

  if (reqPrimaryAny) {
    if (!(hasMeta || hasCtrl)) return false;
  } else {
    if (hasMeta !== reqMeta || hasCtrl !== reqCtrl) return false;
  }
  if (hasAlt !== reqAlt) return false;

  const isShiftedPunct = keyToken.length === 1 && "<>?!@#$%^&*()_+{}|:\"~".includes(keyToken);
  if (!isShiftedPunct && keyToken !== "Plus" && hasShift !== reqShift) return false;

  const eventToken = normalizeKeyTokenFromEvent(event);
  if (eventToken && eventToken.toLowerCase() === keyToken.toLowerCase()) {
    return true;
  }
  if (keyToken === "Plus" && (event.key === "+" || event.code === "NumpadAdd")) {
    return true;
  }
  return event.key.toLowerCase() === keyToken.toLowerCase();
}

export function getKeymapBindings(preset: KeymapPresetId): KeyBindingSpec[] {
  return preset === "potplayer" ? POTPLAYER_BINDINGS : IINA_BINDINGS;
}

export function getScopedKeymapKey(preset: KeymapPresetId, action: KeymapAction): string {
  return `${preset}:${action}`;
}

function resolveOverrideEntry(
  preset: KeymapPresetId,
  action: KeymapAction,
  overrides: Record<string, string>
): { hasOverride: boolean; value: string } {
  const scoped = getScopedKeymapKey(preset, action);
  if (Object.prototype.hasOwnProperty.call(overrides, scoped)) {
    return { hasOverride: true, value: overrides[scoped].trim() };
  }
  if (Object.prototype.hasOwnProperty.call(overrides, action)) {
    return { hasOverride: true, value: overrides[action].trim() };
  }
  return { hasOverride: false, value: "" };
}

export function getEffectiveKeymapBindings(
  preset: KeymapPresetId,
  customKeymaps?: Record<string, string> | null
): EffectiveKeyBinding[] {
  const base = getKeymapBindings(preset);
  const overrides = customKeymaps ?? {};
  return base.map((spec) => {
    const entry = resolveOverrideEntry(preset, spec.action, overrides);
    if (entry.hasOverride) {
      if (entry.value === "") {
        return {
          ...spec,
          displayKey: "",
          defaultDisplayKey: spec.displayKey,
          isCustom: true,
          isUnbound: true,
          match: () => false,
        };
      }
      const combo = entry.value;
      return {
        ...spec,
        displayKey: combo,
        defaultDisplayKey: spec.displayKey,
        isCustom: true,
        isUnbound: false,
        match: (ev) => matchKeyCombo(combo, ev),
      };
    }
    return {
      ...spec,
      defaultDisplayKey: spec.displayKey,
      isCustom: false,
      isUnbound: false,
    };
  });
}

export function applyCustomKeymapOverride(
  preset: KeymapPresetId,
  action: KeymapAction,
  combo: string,
  event: KeyboardEventLike,
  customKeymaps?: Record<string, string> | null
): {
  nextKeymaps: Record<string, string>;
  conflict: EffectiveKeyBinding | null;
} {
  const effective = getEffectiveKeymapBindings(preset, customKeymaps);
  const baseSpecs = getKeymapBindings(preset);
  const next = { ...(customKeymaps ?? {}) };

  const conflict =
    effective.find((b) => b.action !== action && !b.isUnbound && b.match(event)) ?? null;

  if (conflict) {
    // Explicitly unbind the displaced action so a preset default never remains ghost-bound.
    delete next[conflict.action];
    next[getScopedKeymapKey(preset, conflict.action)] = "";
  }

  delete next[action];
  const baseSpec = baseSpecs.find((b) => b.action === action);
  const matchesDefault = Boolean(baseSpec && baseSpec.match(event));
  if (matchesDefault) {
    delete next[getScopedKeymapKey(preset, action)];
  } else {
    next[getScopedKeymapKey(preset, action)] = combo;
  }

  return { nextKeymaps: next, conflict };
}

export function resetSingleKeymapOverride(
  preset: KeymapPresetId,
  action: KeymapAction,
  customKeymaps?: Record<string, string> | null
): Record<string, string> {
  const next = { ...(customKeymaps ?? {}) };
  delete next[getScopedKeymapKey(preset, action)];
  delete next[action];
  return next;
}

export function resetPresetKeymapOverrides(
  preset: KeymapPresetId,
  customKeymaps?: Record<string, string> | null
): Record<string, string> {
  const next = { ...(customKeymaps ?? {}) };
  const actions = new Set<string>(getKeymapBindings(preset).map((b) => b.action));
  for (const key of Object.keys(next)) {
    if (key.startsWith(`${preset}:`) || actions.has(key)) {
      delete next[key];
    }
  }
  return next;
}

export function countPresetKeymapOverrides(
  preset: KeymapPresetId,
  customKeymaps?: Record<string, string> | null
): number {
  return getEffectiveKeymapBindings(preset, customKeymaps).filter((b) => b.isCustom).length;
}

export function getEffectiveShortcutLabel(
  preset: KeymapPresetId,
  action: KeymapAction,
  os: "macos" | "windows" | "linux",
  customKeymaps?: Record<string, string> | null
): string {
  const found = getEffectiveKeymapBindings(preset, customKeymaps).find((b) => b.action === action);
  if (!found || found.isUnbound || !found.displayKey) return "";
  return formatDisplayKey(found.displayKey, os);
}

const MAC_KEY_TOKENS: Record<string, string> = {
  Space: "Space",
  Enter: "\u21a9",
  Left: "\u2190",
  Right: "\u2192",
  Up: "\u2191",
  Down: "\u2193",
  Shift: "\u21e7",
  Alt: "\u2325",
  Ctrl: "\u2303",
  Cmd: "\u2318",
  "Cmd/Ctrl": "\u2318",
  Plus: "+",
  NumPlus: "Num+",
  NumMinus: "Num-",
  NumMul: "Num*",
  NumDiv: "Num/",
};

const WIN_KEY_TOKENS: Record<string, string> = {
  "Cmd/Ctrl": "Ctrl",
  Cmd: "Win",
  Plus: "+",
  NumPlus: "Num+",
  NumMinus: "Num-",
  NumMul: "Num*",
  NumDiv: "Num/",
};

export function formatDisplayKey(
  displayKey: string,
  os: "macos" | "windows" | "linux"
): string {
  if (!displayKey) return "";
  const tokens = splitComboTokens(displayKey);
  if (os !== "macos") {
    return tokens.map((token) => WIN_KEY_TOKENS[token] ?? token).join(" + ");
  }
  return tokens.map((token) => MAC_KEY_TOKENS[token] ?? token).join(" ");
}

const TEXT_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "url",
  "number",
  "password",
  "email",
  "tel",
]);

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (tag === "INPUT") {
    const rawType =
      typeof (el as HTMLInputElement).type === "string"
        ? (el as HTMLInputElement).type.toLowerCase()
        : typeof el.getAttribute === "function"
          ? (el.getAttribute("type") ?? "").toLowerCase()
          : "";
    return TEXT_INPUT_TYPES.has(rawType);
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
    if (spec.isCustom && !spec.isUnbound && spec.match(event)) {
      return spec.action;
    }
  }
  for (const spec of bindings) {
    if (!spec.isCustom && !spec.isUnbound && spec.match(event)) {
      return spec.action;
    }
  }
  return null;
}
