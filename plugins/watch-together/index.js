// LunaMPV first-party plugin: Watch Together (relay sync, online broadcast, HTTP Range share, chat, Emoji HUD reactions).

import {
  ClockSync,
  DEFAULT_RELAY_PLACEHOLDER,
  EMOJI_GROUPS,
  LIVE_PRESETS,
  QUICK_REACTION_EMOJIS,
  SyncGuard,
  classifyShareUrl,
  computeDriftAction,
  decodeServerMessage,
  displayReactionEmoji,
  encodeChat,
  encodeJoin,
  encodePing,
  encodeReaction,
  encodeSetStream,
  encodeSync,
  encodeTransferHost,
  generateRoomCode,
  isLiveStreamUrl,
  isLocalHttpShareUrl,
  normalizeOnlineShareUrl,
  normalizeReactionEmoji,
  normalizeRoomCode,
  pickPreferredShareUrl,
  validateRelayUrl,
} from "./sync-engine.js";

const STYLE_ID = "luna-plugin-style-watch-together";
const STORAGE_KEY = "watch_together_prefs";

const CROWN_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M2 12.5h12l-1-7-3 2.5L8 3.5 6 8 3 5.5l-1 7Z"/></svg>';

const SMILE_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.5 9.4a2.8 2.8 0 0 0 5 0"/><circle cx="6" cy="6.4" r="0.6" fill="currentColor" stroke="none"/><circle cx="10" cy="6.4" r="0.6" fill="currentColor" stroke="none"/></svg>';

const REFRESH_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6"/><path d="M13.5 2.75v2.9h-2.9"/></svg>';

const RADIO_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none"/><path d="M5.2 10.8a4 4 0 0 1 0-5.6"/><path d="M10.8 5.2a4 4 0 0 1 0 5.6"/><path d="M3.1 12.9a7 7 0 0 1 0-9.8"/><path d="M12.9 3.1a7 7 0 0 1 0 9.8"/></svg>';

const FOLDER_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z"/></svg>';

const LINK_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.7 9.3a3.2 3.2 0 0 0 4.5 0l1.9-1.9a3.2 3.2 0 0 0-4.5-4.5L7.5 4"/><path d="M9.3 6.7a3.2 3.2 0 0 0-4.5 0L2.9 8.6a3.2 3.2 0 0 0 4.5 4.5L8.5 12"/></svg>';

const FILM_SVG =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M2.5 9h4.5M2.5 15h4.5M17 9h4.5M17 15h4.5M10.5 9.5l4.2 2.5-4.2 2.5v-5Z"/></svg>';

const CLOCK_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>';

const PLAY_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M4.5 3.2 12.6 8l-8.1 4.8V3.2Z"/></svg>';

const MONITOR_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.8" y="2.5" width="12.4" height="8.5" rx="1.6"/><path d="M5.5 13.5h5M8 11v2.5"/></svg>';

const STOP_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.8"/></svg>';

const PLUGIN_CSS = `
.wt-root {
  --wt-card-bg: rgba(255, 255, 255, 0.045);
  --wt-card-border: rgba(226, 238, 255, 0.12);
  --wt-input-bg: rgba(0, 0, 0, 0.28);
  --wt-input-border: rgba(226, 238, 255, 0.16);
  --wt-focus-ring: rgba(138, 180, 248, 0.24);
  --wt-text: var(--color-cinema-text-primary, #f8fafc);
  --wt-text-sub: var(--color-cinema-text-secondary, #cbd5e1);
  --wt-text-muted: var(--color-dark-text-muted, #94a3b8);
  --wt-accent: var(--color-dark-accent, #8ab4f8);
  --wt-accent-hover: var(--color-dark-accent-hover, #a8c7fa);
  --wt-on-accent: var(--color-dark-on-accent, #0b1220);
  --wt-btn-bg: rgba(255, 255, 255, 0.07);
  --wt-btn-hover: rgba(255, 255, 255, 0.13);
  --wt-btn-border: rgba(226, 238, 255, 0.15);
  --wt-switch-off: rgba(148, 163, 184, 0.28);

  display: flex;
  flex-direction: column;
  gap: 12px;
  font-family: var(--font-body, -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: 13px;
  line-height: 1.45;
  color: var(--wt-text);
}
.wt-root[data-surface="settings"],
.wt-root[data-surface="dialog"],
.wt-root[data-surface="workspace"] {
  --wt-card-bg: var(--color-dark-surface-elevated, #1a2233);
  --wt-card-border: var(--color-dark-border, #263248);
  --wt-input-bg: var(--color-dark-canvas, #0c1018);
  --wt-input-border: var(--color-dark-border-strong, #364663);
  --wt-text: var(--color-dark-text-primary, #f1f5f9);
  --wt-text-sub: var(--color-dark-text-secondary, #cbd5e1);
  --wt-text-muted: var(--color-dark-text-muted, #94a3b8);
  --wt-btn-bg: rgba(255, 255, 255, 0.06);
  --wt-btn-hover: rgba(255, 255, 255, 0.11);
  --wt-btn-border: var(--color-dark-border, #263248);
}
.wt-root[data-surface="workspace"] {
  --wt-card-bg: var(--luna-surface, #131926);
  --wt-card-border: var(--luna-border, #263248);
  --wt-input-bg: var(--luna-canvas, #0c1018);
  --wt-input-border: var(--luna-border-strong, #364663);
  flex: 1;
  min-height: 0;
  gap: 14px;
}
.wt-root[data-theme="light"] {
  --wt-card-bg: rgba(15, 23, 42, 0.035);
  --wt-card-border: rgba(15, 23, 42, 0.11);
  --wt-input-bg: rgba(255, 255, 255, 0.92);
  --wt-input-border: rgba(15, 23, 42, 0.16);
  --wt-focus-ring: rgba(37, 99, 235, 0.15);
  --wt-text: var(--color-light-text-primary, #0f172a);
  --wt-text-sub: var(--color-light-text-secondary, #334155);
  --wt-text-muted: var(--color-light-text-muted, #475569);
  --wt-accent: var(--color-light-accent, #2563eb);
  --wt-accent-hover: var(--color-light-accent-hover, #1d4ed8);
  --wt-on-accent: var(--color-light-on-accent, #ffffff);
  --wt-btn-bg: rgba(255, 255, 255, 0.92);
  --wt-btn-hover: var(--color-light-surface-subtle, #edf1f7);
  --wt-btn-border: rgba(15, 23, 42, 0.12);
  --wt-switch-off: rgba(148, 163, 184, 0.42);
}
.wt-root[data-surface="settings"][data-theme="light"],
.wt-root[data-surface="dialog"][data-theme="light"] {
  --wt-card-bg: var(--color-light-canvas, #f4f6fa);
  --wt-card-border: var(--color-light-border, #dce3ee);
  --wt-input-bg: var(--color-light-surface, #ffffff);
  --wt-input-border: var(--color-light-border-strong, #c2cdde);
  --wt-btn-bg: var(--color-light-surface, #ffffff);
  --wt-btn-border: var(--color-light-border, #dce3ee);
}
.wt-root[data-surface="workspace"][data-theme="light"] {
  --wt-card-bg: var(--color-light-surface, #ffffff);
  --wt-card-border: var(--color-light-border, #dce3ee);
  --wt-input-bg: var(--color-light-canvas, #f4f6fa);
  --wt-input-border: var(--color-light-border-strong, #c2cdde);
  --wt-btn-bg: var(--color-light-surface, #ffffff);
  --wt-btn-border: var(--color-light-border, #dce3ee);
}

.wt-card {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 13px 14px;
  border-radius: 12px;
  background: var(--wt-card-bg);
  border: 1px solid var(--wt-card-border);
}
.wt-root[data-surface="inspector"] .wt-card {
  padding: 11px 12px;
  gap: 9px;
}
.wt-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.wt-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -0.005em;
  color: var(--wt-text-sub);
}
.wt-grid-2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
}
.wt-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.wt-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--wt-text-sub);
}
.wt-input {
  width: 100%;
  height: 36px;
  box-sizing: border-box;
  padding: 0 11px;
  border-radius: 9px;
  border: 1px solid var(--wt-input-border);
  background: var(--wt-input-bg);
  color: var(--wt-text);
  font-size: 13px;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.wt-root[data-surface="inspector"] .wt-input {
  height: 32px;
  padding: 0 9px;
  font-size: 12.5px;
  border-radius: 8px;
}
.wt-input::placeholder {
  color: var(--wt-text-muted);
  opacity: 0.72;
}
.wt-input:focus {
  outline: none;
  border-color: var(--wt-accent);
  box-shadow: 0 0 0 3px var(--wt-focus-ring);
}
.wt-input-mono {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 12px;
}
.wt-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.wt-row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.wt-divider {
  height: 1px;
  background: var(--wt-card-border);
  margin: 1px 0;
}

.wt-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 34px;
  padding: 0 12px;
  border-radius: 9px;
  border: 1px solid var(--wt-btn-border);
  background: var(--wt-btn-bg);
  color: var(--wt-text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, border-color 140ms ease, transform 120ms ease, opacity 140ms ease;
}
.wt-root[data-surface="inspector"] .wt-btn {
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 12px;
}
.wt-btn-sm {
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  font-size: 11.5px;
}
.wt-btn-icon {
  width: 36px;
  height: 36px;
  padding: 0;
  flex-shrink: 0;
}
.wt-root[data-surface="inspector"] .wt-btn-icon {
  width: 32px;
  height: 32px;
}
.wt-btn:hover:not(:disabled) {
  background: var(--wt-btn-hover);
}
.wt-btn:active:not(:disabled) {
  transform: scale(0.985);
}
.wt-btn:focus-visible {
  outline: 2px solid var(--wt-accent);
  outline-offset: 2px;
}
.wt-btn:disabled {
  opacity: 0.48;
  cursor: default;
}
.wt-btn-primary {
  background: var(--wt-accent);
  border-color: transparent;
  color: var(--wt-on-accent);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12);
}
.wt-btn-primary:hover:not(:disabled) {
  background: var(--wt-accent-hover);
  color: var(--wt-on-accent);
}
.wt-btn-cta {
  height: 38px;
  padding: 0 18px;
  border-radius: 10px;
  font-size: 13px;
}
.wt-btn-danger {
  background: rgba(248, 113, 113, 0.14);
  border-color: rgba(248, 113, 113, 0.34);
  color: var(--color-dark-danger, #f87171);
}
.wt-btn-danger:hover:not(:disabled) {
  background: rgba(248, 113, 113, 0.24);
}
.wt-root[data-theme="light"] .wt-btn-danger {
  background: rgba(220, 38, 38, 0.08);
  border-color: rgba(220, 38, 38, 0.24);
  color: var(--color-light-danger, #dc2626);
}
.wt-root[data-theme="light"] .wt-btn-danger:hover:not(:disabled) {
  background: rgba(220, 38, 38, 0.14);
}

.wt-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 2px;
}
.wt-status-inline {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--wt-text-muted);
}
.wt-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--wt-text-muted);
  opacity: 0.55;
  flex-shrink: 0;
}
.wt-dot[data-tone="live"] {
  background: var(--color-dark-success, #4ade80);
  opacity: 1;
  box-shadow: 0 0 0 3px rgba(74, 222, 128, 0.18);
}
.wt-root[data-theme="light"] .wt-dot[data-tone="live"] {
  background: var(--color-light-success, #15803d);
  box-shadow: 0 0 0 3px rgba(21, 128, 61, 0.14);
}

/* Custom accessible toggle switch matching LunaMPV Switch */
.wt-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
  user-select: none;
  font-size: 12.5px;
  color: var(--wt-text-sub);
}
.wt-switch {
  -webkit-appearance: none;
  appearance: none;
  position: relative;
  width: 34px;
  height: 20px;
  border-radius: 999px;
  background: var(--wt-switch-off);
  border: none;
  cursor: pointer;
  flex-shrink: 0;
  margin: 0;
  transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
}
.wt-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
  transition: transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
}
.wt-switch:checked {
  background: var(--wt-accent);
}
.wt-switch:checked::after {
  transform: translateX(14px);
}
.wt-switch:focus-visible {
  outline: 2px solid var(--wt-accent);
  outline-offset: 2px;
}

.wt-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: none;
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: rgba(255, 255, 255, 0.08);
  color: var(--wt-text-sub);
}
.wt-pill-clickable {
  cursor: pointer;
}
.wt-pill-clickable:hover {
  opacity: 0.86;
}
.wt-root[data-theme="light"] .wt-pill {
  background: var(--color-light-surface-hover, #e4eaf3);
  color: var(--color-light-text-secondary, #334155);
}
.wt-pill[data-tone="live"] {
  background: rgba(74, 222, 128, 0.16);
  color: var(--color-dark-success, #4ade80);
}
.wt-root[data-theme="light"] .wt-pill[data-tone="live"] {
  background: rgba(21, 128, 61, 0.12);
  color: var(--color-light-success, #15803d);
}
.wt-pill[data-tone="host"] {
  background: rgba(138, 180, 248, 0.18);
  color: var(--color-dark-accent, #8ab4f8);
}
.wt-root[data-theme="light"] .wt-pill[data-tone="host"] {
  background: rgba(37, 99, 235, 0.12);
  color: var(--color-light-accent, #2563eb);
}

.wt-telemetry {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--wt-text-muted);
}
.wt-muted {
  font-size: 12px;
  color: var(--wt-text-muted);
}
.wt-online-banner {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: 9px;
  background: rgba(138, 180, 248, 0.1);
  border: 1px solid rgba(138, 180, 248, 0.24);
}
.wt-root[data-theme="light"] .wt-online-banner {
  background: rgba(37, 99, 235, 0.06);
  border-color: rgba(37, 99, 235, 0.2);
}
.wt-online-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--wt-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 136px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.wt-member {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.04);
  font-size: 12px;
}
.wt-root[data-theme="light"] .wt-member {
  background: rgba(255, 255, 255, 0.88);
  border: 1px solid var(--color-light-border, #dce3ee);
}
.wt-crown {
  display: inline-flex;
  color: var(--color-dark-warning, #fbbf24);
}
.wt-root[data-theme="light"] .wt-crown {
  color: var(--color-light-warning, #b45309);
}
.wt-url-choice {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--wt-card-border);
  background: rgba(255, 255, 255, 0.03);
  color: var(--wt-text);
  text-align: left;
  cursor: pointer;
}
.wt-url-choice[data-selected="true"] {
  border-color: var(--wt-accent);
  background: rgba(138, 180, 248, 0.12);
}
.wt-root[data-theme="light"] .wt-url-choice {
  background: rgba(255, 255, 255, 0.88);
}
.wt-root[data-theme="light"] .wt-url-choice[data-selected="true"] {
  background: rgba(37, 99, 235, 0.08);
}
.wt-url-text {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 10.5px;
  color: var(--wt-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wt-chat-feed {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 132px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 8px 9px;
  border-radius: 9px;
  background: var(--wt-input-bg);
  border: 1px solid var(--wt-card-border);
}
.wt-chat-line {
  font-size: 12px;
  line-height: 1.4;
  word-break: break-word;
}
.wt-chat-author {
  font-weight: 600;
  color: var(--wt-accent);
  margin-right: 5px;
}

/* Quick colorful emoji strip + collapsible grouped Emoji Picker */
.wt-reactions {
  display: flex;
  align-items: center;
  gap: 4px;
}
.wt-react-btn {
  flex: 1;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  border: 1px solid var(--wt-btn-border);
  background: var(--wt-btn-bg);
  color: var(--wt-text);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  transition: background-color 120ms ease, transform 120ms ease, border-color 120ms ease;
}
.wt-react-btn:hover:not(:disabled) {
  background: var(--wt-btn-hover);
  transform: translateY(-1px);
}
.wt-react-btn[data-active="true"] {
  border-color: var(--wt-accent);
  background: rgba(138, 180, 248, 0.16);
}
.wt-root[data-surface="dialog"][data-theme="light"] .wt-react-btn[data-active="true"],
.wt-root[data-surface="workspace"][data-theme="light"] .wt-react-btn[data-active="true"] {
  background: rgba(37, 99, 235, 0.1);
}
.wt-react-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.wt-emoji-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px;
  border-radius: 10px;
  background: var(--wt-input-bg);
  border: 1px solid var(--wt-card-border);
}
.wt-emoji-seg {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 2px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid var(--wt-card-border);
}
.wt-root[data-surface="dialog"][data-theme="light"] .wt-emoji-seg,
.wt-root[data-surface="workspace"][data-theme="light"] .wt-emoji-seg {
  background: var(--color-light-surface-subtle, #edf1f7);
}
.wt-emoji-seg-btn {
  height: 25px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--wt-text-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.wt-emoji-seg-btn[data-active="true"] {
  background: var(--wt-accent);
  color: var(--wt-on-accent);
  font-weight: 600;
}
.wt-emoji-cats {
  display: flex;
  align-items: center;
  gap: 4px;
}
.wt-emoji-cat-btn {
  padding: 3px 8px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--wt-text-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.wt-emoji-cat-btn[data-active="true"] {
  background: var(--wt-btn-hover);
  color: var(--wt-text);
  font-weight: 600;
}
.wt-emoji-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 4px;
}
.wt-emoji-cell {
  height: 30px;
  border: none;
  border-radius: 7px;
  background: transparent;
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background-color 110ms ease, transform 110ms ease;
}
.wt-emoji-cell:hover {
  background: var(--wt-btn-hover);
  transform: scale(1.14);
}

/* Full-Window Native Screening Room Workspace Layout */
.wt-ws-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 14px;
  background: var(--wt-card-bg);
  border: 1px solid var(--wt-card-border);
  flex-shrink: 0;
}
.wt-ws-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(320px, 0.95fr);
  gap: 16px;
  flex: 1;
  min-height: 0;
}
@media (max-width: 780px) {
  .wt-ws-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.wt-ws-stage {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  min-height: 0;
}
.wt-ws-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 12px;
  padding: 28px 24px;
  border-radius: 14px;
  background: var(--wt-card-bg);
  border: 1px solid var(--wt-card-border);
  flex: 1;
  min-height: 220px;
}
.wt-ws-icon-tile {
  width: 52px;
  height: 52px;
  border-radius: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(138, 180, 248, 0.14);
  border: 1px solid rgba(138, 180, 248, 0.24);
  color: var(--wt-accent);
}
.wt-root[data-surface="workspace"][data-theme="light"] .wt-ws-icon-tile {
  background: rgba(37, 99, 235, 0.08);
  border-color: rgba(37, 99, 235, 0.18);
}
.wt-ws-hero-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.02em;
  color: var(--wt-text);
}
.wt-ws-hero-desc {
  margin: 0;
  max-width: 480px;
  font-size: 13px;
  color: var(--wt-text-muted);
  text-wrap: balance;
}
.wt-ws-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding-top: 2px;
}
.wt-ws-url-form {
  width: 100%;
  max-width: 480px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 4px;
}
.wt-ws-hero-foot {
  width: 100%;
  max-width: 480px;
  padding-top: 10px;
  margin-top: 4px;
  border-top: 1px solid var(--wt-card-border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.wt-live-panel {
  width: 100%;
  max-width: 620px;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  border-radius: 14px;
  background: var(--wt-input-bg);
  border: 1px solid var(--wt-card-border);
}
.wt-live-panel .wt-list {
  max-height: 196px;
}
.wt-live-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: var(--wt-card-bg);
  border: 1px solid var(--wt-card-border);
}
.wt-live-tab {
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--wt-text-muted);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.wt-live-tab[data-active="true"] {
  background: var(--wt-accent);
  color: var(--wt-on-accent);
  font-weight: 600;
}
.wt-live-sources {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 204px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding-right: 2px;
}
.wt-live-source-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--wt-card-border);
  background: var(--wt-card-bg);
  color: var(--wt-text);
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.wt-live-source-item:hover {
  border-color: var(--wt-accent);
}
.wt-live-source-item[data-selected="true"] {
  border-color: var(--wt-accent);
  box-shadow: 0 0 0 2px var(--wt-focus-ring);
}
.wt-live-source-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.wt-live-source-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--wt-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-live-source-sub {
  font-size: 11px;
  color: var(--wt-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-live-source-res {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--wt-text-muted);
  flex-shrink: 0;
}
.wt-select {
  width: 100%;
  height: 34px;
  box-sizing: border-box;
  padding: 0 10px;
  border-radius: 9px;
  border: 1px solid var(--wt-input-border);
  background: var(--wt-card-bg);
  color: var(--wt-text);
  font-size: 12.5px;
}
.wt-select:focus {
  outline: none;
  border-color: var(--wt-accent);
  box-shadow: 0 0 0 3px var(--wt-focus-ring);
}
.wt-live-tip {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--wt-text-muted);
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--wt-card-bg);
  border: 1px dashed var(--wt-card-border);
}
.wt-live-error {
  font-size: 12px;
  line-height: 1.45;
  color: #f87171;
  padding: 9px 11px;
  border-radius: 9px;
  background: rgba(239, 68, 68, 0.1);
  border: 1px solid rgba(239, 68, 68, 0.28);
}
.wt-root[data-theme="light"] .wt-live-error {
  color: #b91c1c;
  background: rgba(239, 68, 68, 0.08);
  border-color: rgba(220, 38, 38, 0.26);
}
.wt-live-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  background: rgba(239, 68, 68, 0.16);
  color: #fca5a5;
  border: 1px solid rgba(239, 68, 68, 0.34);
}
.wt-root[data-theme="light"] .wt-live-pill {
  background: rgba(220, 38, 38, 0.1);
  color: #b91c1c;
  border-color: rgba(220, 38, 38, 0.28);
}
.wt-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #ef4444;
  flex-shrink: 0;
}
.wt-live-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.wt-live-chip {
  display: inline-flex;
  align-items: center;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--wt-card-bg);
  border: 1px solid var(--wt-card-border);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--wt-text-sub);
}
.wt-ws-recent {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 14px;
  background: var(--wt-card-bg);
  border: 1px solid var(--wt-card-border);
  flex-shrink: 0;
}
.wt-ws-recent-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 600px) {
  .wt-ws-recent-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.wt-ws-recent-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--wt-card-border);
  background: var(--wt-input-bg);
  color: var(--wt-text);
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.wt-ws-recent-item:hover {
  border-color: var(--wt-accent);
  background: var(--wt-btn-hover);
}
.wt-ws-recent-title {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--wt-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-ws-recent-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--wt-text-muted);
}
.wt-ws-recent-play {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--wt-accent);
  font-family: var(--font-body, sans-serif);
  font-weight: 600;
  font-size: 11.5px;
  flex-shrink: 0;
}
.wt-ws-progress {
  width: 100%;
  height: 2px;
  border-radius: 999px;
  background: var(--wt-card-border);
  overflow: hidden;
}
.wt-ws-progress-fill {
  height: 100%;
  background: var(--wt-accent);
  border-radius: 999px;
}
.wt-ws-side {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: 14px;
  background: var(--wt-card-bg);
  border: 1px solid var(--wt-card-border);
  min-width: 0;
  min-height: 360px;
}
.wt-ws-members-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.wt-ws-member-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--wt-input-bg);
  border: 1px solid var(--wt-card-border);
  font-size: 12px;
  color: var(--wt-text);
}
.wt-ws-chat-feed {
  flex: 1;
  min-height: 150px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px;
  border-radius: 10px;
  background: var(--wt-input-bg);
  border: 1px solid var(--wt-card-border);
}
.wt-ws-bubble-wrap {
  display: flex;
  flex-direction: column;
  gap: 2px;
  align-items: flex-start;
}
.wt-ws-bubble-wrap[data-self="true"] {
  align-items: flex-end;
}
.wt-ws-bubble-author {
  font-size: 11px;
  color: var(--wt-text-muted);
  padding: 0 4px;
}
.wt-ws-bubble {
  max-width: 88%;
  padding: 7px 10px;
  border-radius: 12px;
  border-top-left-radius: 4px;
  background: var(--wt-btn-bg);
  border: 1px solid var(--wt-card-border);
  color: var(--wt-text);
  font-size: 12.5px;
  line-height: 1.4;
  word-break: break-word;
}
.wt-ws-bubble-wrap[data-self="true"] .wt-ws-bubble {
  border-top-left-radius: 12px;
  border-top-right-radius: 4px;
  background: var(--wt-accent);
  border-color: transparent;
  color: var(--wt-on-accent);
}

.wt-overlay-stage {
  position: relative;
  width: 100%;
  height: 100%;
  pointer-events: none;
  overflow: hidden;
}
.wt-dm-item {
  position: absolute;
  left: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
  pointer-events: none;
  will-change: transform;
  transform: translate3d(var(--wt-dm-from, 102vw), 0, 0);
  animation: wt-dm-scroll var(--wt-dm-dur, 8.2s) linear forwards;
}
.wt-dm-chat {
  font-family: var(--font-body, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif);
  font-size: 19px;
  font-weight: 600;
  color: #ffffff;
  text-shadow:
    0 1px 2px rgba(0, 0, 0, 0.92),
    0 0 6px rgba(0, 0, 0, 0.72),
    1px 1px 0 rgba(0, 0, 0, 0.85),
    -1px -1px 0 rgba(0, 0, 0, 0.85);
}
.wt-dm-author {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(15, 20, 31, 0.62);
  border: 1px solid rgba(226, 238, 255, 0.24);
  font-size: 12px;
  font-weight: 600;
  color: #e2e8f0;
  text-shadow: none;
}
.wt-dm-author[data-self="true"] {
  background: rgba(37, 99, 235, 0.72);
  border-color: rgba(168, 199, 250, 0.55);
  color: #ffffff;
}
.wt-dm-reaction {
  padding: 4px 12px;
  border-radius: 999px;
  background: rgba(15, 20, 31, 0.64);
  border: 1px solid rgba(226, 238, 255, 0.22);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.16),
    0 6px 20px rgba(0, 0, 0, 0.34);
  color: #f8fafc;
  font-size: 13px;
  font-weight: 600;
}
.wt-dm-emoji {
  font-size: 22px;
  line-height: 1;
}
@keyframes wt-dm-scroll {
  0% { transform: translate3d(var(--wt-dm-from, 102vw), 0, 0); }
  100% { transform: translate3d(var(--wt-dm-to, -120%), 0, 0); }
}
@media (prefers-reduced-motion: reduce) {
  .wt-btn, .wt-react-btn, .wt-emoji-cell, .wt-switch, .wt-switch::after { transition: none; }
  .wt-dm-item {
    animation: none;
    left: auto;
    right: 24px;
    transform: none;
  }
}
`;

function injectStyle() {
  if (typeof document === "undefined" || !document.head) return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = PLUGIN_CSS;
  document.head.appendChild(style);
}

function removeStyle() {
  if (typeof document === "undefined") return;
  const elNode = document.getElementById(STYLE_ID);
  if (elNode && elNode.parentNode) elNode.parentNode.removeChild(elNode);
}

function formatVars(template, vars) {
  if (typeof template !== "string" || !vars) return String(template || "");
  return template.replace(/\{(\w+)\}/g, (_, k) =>
    vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : `{${k}}`,
  );
}

function makeTranslator(ctx) {
  return (key, vars) => {
    const raw = typeof ctx.t === "function" ? ctx.t(key, vars) : key;
    return formatVars(raw, vars);
  };
}

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue;
      if (k === "className") node.className = v;
      else if (k === "textContent") node.textContent = v;
      else if (k === "innerHTML") node.innerHTML = v;
      else if (k === "checked") node.checked = Boolean(v);
      else if (k === "value") node.value = String(v);
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  if (Array.isArray(children)) {
    for (const child of children) {
      if (child === null || child === undefined) continue;
      node.appendChild(
        typeof child === "string" ? document.createTextNode(child) : child,
      );
    }
  }
  return node;
}

function readTelemetrySample(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    position: Number(src.time_pos !== undefined ? src.time_pos : src.timePos) || 0,
    paused: Boolean(src.pause !== undefined ? src.pause : src.paused),
    rate: Number(src.speed !== undefined ? src.speed : src.rate) || 1.0,
    path: String(src.path || ""),
    mediaTitle: String(src.media_title || src.mediaTitle || src.filename || ""),
    idleActive: Boolean(src.idle_active !== undefined ? src.idle_active : !src.path),
  };
}

function formatClock(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function captureFocusedInput(container) {
  if (typeof document === "undefined" || !container) return null;
  const active = document.activeElement;
  if (!active || !container.contains(active)) return null;
  const key = active.getAttribute && active.getAttribute("data-wt-focus");
  if (!key) return null;
  return {
    key,
    start: typeof active.selectionStart === "number" ? active.selectionStart : null,
    end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
  };
}

function restoreFocusedInput(container, saved) {
  if (!saved || !container) return;
  const target = container.querySelector(`[data-wt-focus="${saved.key}"]`);
  if (!target || typeof target.focus !== "function") return;
  target.focus({ preventScroll: true });
  if (saved.start !== null && typeof target.setSelectionRange === "function") {
    try {
      target.setSelectionRange(saved.start, saved.end !== null ? saved.end : saved.start);
    } catch {
      // Ignore selection range errors on unsupported input types.
    }
  }
}

export function activate(ctx) {
  injectStyle();
  const tr = makeTranslator(ctx);
  const clockSync = new ClockSync({ maxSamples: 8 });
  const syncGuard = new SyncGuard({ suppressWindowMs: 900, seekThresholdSec: 1.2 });

  const state = {
    relayUrl: DEFAULT_RELAY_PLACEHOLDER,
    serverToken: "",
    nickname: "Viewer",
    roomCode: generateRoomCode(6),
    passcode: "",
    autoLoadStream: true,
    autoShareOnSwitch: true,
    showRoomDanmaku: false,
    status: "disconnected",
    connId: null,
    clientId: null,
    hostId: null,
    isHost: false,
    members: [],
    chat: [],
    chatDraft: "",
    recentHistory: [],
    workspaceUrlOpen: false,
    workspaceLiveOpen: false,
    liveSources: [],
    liveSourcesLoading: false,
    liveSourcesError: "",
    liveTab: "window",
    selectedSourceId: "",
    livePresetId: "hd60",
    liveAudioMode: "process",
    liveStarting: false,
    activeLive: null,
    selectedLiveUrl: "",
    emojiPickerOpen: false,
    emojiMode: "reaction", // "reaction" | "chat"
    emojiGroupId: "popular",
    lastDriftSec: 0,
    activeShare: null,
    selectedShareUrl: "",
    preferredShareHost: "",
    broadcastedStreamUrl: "",
    lastAutoSharedKey: "",
    onlineUrlDraft: "",
    remoteStreamUrl: "",
    remoteMediaTitle: "",
    lastLoadedRemoteUrl: "",
    lastRemoteSync: null,
    telemetry: readTelemetrySample(
      ctx.mpv && typeof ctx.mpv.getCachedTelemetry === "function"
        ? ctx.mpv.getCachedTelemetry()
        : null,
    ),
  };

  let pingTimer = null;
  let heartbeatTimer = null;
  let liveStatusTimer = null;
  let unsubWsMsg = null;
  let unsubWsClose = null;
  let overlayContainer = null;
  let autoShareInFlight = false;
  const danmakuLaneFreeAt = new Array(8).fill(0);
  const activeTimers = new Set();
  const uiListeners = new Set();

  function notifyUI() {
    for (const fn of uiListeners) {
      try {
        fn();
      } catch {
        // Keep plugin host resilient.
      }
    }
  }

  function getCurrentOnlineSource() {
    let url = "";
    if (ctx.mpv && typeof ctx.mpv.getCanonicalSourceUrl === "function") {
      url = ctx.mpv.getCanonicalSourceUrl() || "";
    }
    if (!url && state.telemetry.path && /^https?:\/\//i.test(state.telemetry.path)) {
      url = state.telemetry.path;
    }
    if (!url || isLocalHttpShareUrl(url)) {
      return null;
    }
    const parsed = normalizeOnlineShareUrl(url);
    if (!parsed.ok) return null;
    return {
      url: parsed.url,
      kind: parsed.kind,
      title: state.telemetry.mediaTitle || parsed.url,
    };
  }

  function updateTraySummary() {
    if (!ctx.ui) return;
    if (state.status === "connected") {
      const role = state.isHost ? tr("status.host") : tr("status.guest");
      if (typeof ctx.ui.setTrayStatus === "function") {
        ctx.ui.setTrayStatus({
          text: tr("tray.status", {
            plugin: tr("plugin.name"),
            room: tr("status.connected", { room: state.roomCode }),
            role,
            count: state.members.length,
          }),
          active: true,
        });
      }
      if (typeof ctx.ui.setActiveSession === "function") {
        ctx.ui.setActiveSession({
          slotId: "watch-together-inspector",
          title: tr("session.title", { room: state.roomCode }),
          detail: tr("session.detail", { role, count: state.members.length }),
          icon: "users",
          active: true,
        });
      }
      if (typeof ctx.ui.updateSlot === "function") {
        ctx.ui.updateSlot("watch-together-empty", { badge: tr("badge.inRoom") });
      }
    } else {
      if (typeof ctx.ui.setTrayStatus === "function") {
        ctx.ui.setTrayStatus(null);
      }
      if (typeof ctx.ui.setActiveSession === "function") {
        ctx.ui.setActiveSession(null);
      }
      if (typeof ctx.ui.updateSlot === "function") {
        ctx.ui.updateSlot("watch-together-empty", { badge: undefined });
      }
    }
  }

  async function refreshRecentHistory() {
    if (!ctx.mpv || typeof ctx.mpv.getRecentHistory !== "function") return;
    try {
      const items = await ctx.mpv.getRecentHistory();
      if (Array.isArray(items)) {
        state.recentHistory = items.slice(0, 6);
        notifyUI();
      }
    } catch {
      // Ignore history read failure.
    }
  }

  async function openAndShareLocalFile(filePath, startTime = 0) {
    if (!filePath || !ctx.mpv) return;
    const targetKey = `local:${filePath}`;
    const prevKey = state.lastAutoSharedKey;
    // Mark key ahead of openLocalFile so telemetry's auto-share watcher does not double-share.
    state.lastAutoSharedKey = targetKey;
    try {
      if (typeof ctx.mpv.openLocalFile === "function") {
        await ctx.mpv.openLocalFile(filePath, startTime > 0 ? startTime : undefined);
      } else if (typeof ctx.mpv.openFile === "function") {
        await ctx.mpv.openFile(filePath, startTime > 0 ? startTime : undefined);
      }
      if (state.status === "connected" && state.isHost) {
        await startLocalShare(false, filePath);
        if (startTime > 1) {
          await wsSend(
            encodeSync({
              action: "seek",
              position: startTime,
              paused: false,
              rate: 1.0,
              sentAtMs: Date.now(),
              mediaTitle: state.telemetry.mediaTitle || undefined,
              streamUrl: state.broadcastedStreamUrl || state.selectedShareUrl || undefined,
            }),
          );
        }
      }
    } catch (err) {
      if (state.lastAutoSharedKey === targetKey) {
        state.lastAutoSharedKey = prevKey;
      }
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(String((err && err.message) || err || "Open failed"), "error");
      }
    }
  }

  async function pickAndScreenLocalFile() {
    if (!ctx.mpv || typeof ctx.mpv.pickMediaFile !== "function") return;
    try {
      const picked = await ctx.mpv.pickMediaFile();
      if (!picked) return;
      await openAndShareLocalFile(picked, 0);
    } catch (err) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(String((err && err.message) || err || "File pick failed"), "error");
      }
    }
  }

  function clearWsTimers() {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (liveStatusTimer !== null) {
      clearInterval(liveStatusTimer);
      liveStatusTimer = null;
    }
  }

  function clearLiveStatusTimer() {
    if (liveStatusTimer !== null) {
      clearInterval(liveStatusTimer);
      liveStatusTimer = null;
    }
  }

  function audioModeBadgeLabel(mode) {
    if (mode === "process") return tr("live.audioBadgeProcess");
    if (mode === "system") return tr("live.audioBadgeSystem");
    return tr("live.audioBadgeNone");
  }

  async function refreshCaptureSources() {
    if (!ctx.capture || typeof ctx.capture.listSources !== "function") {
      state.liveSources = [];
      state.liveSourcesError = tr("live.unsupported");
      notifyUI();
      return;
    }
    state.liveSourcesLoading = true;
    state.liveSourcesError = "";
    notifyUI();
    try {
      const list = await ctx.capture.listSources();
      state.liveSources = Array.isArray(list) ? list : [];
      const tabItems = state.liveSources.filter((s) => s.kind === state.liveTab);
      if (tabItems.length === 0 && state.liveSources.length > 0) {
        state.liveTab = state.liveSources[0].kind === "display" ? "display" : "window";
      }
      const visible = state.liveSources.filter((s) => s.kind === state.liveTab);
      if (!visible.some((s) => s.id === state.selectedSourceId)) {
        state.selectedSourceId = visible[0] ? visible[0].id : "";
      }
    } catch (err) {
      state.liveSources = [];
      state.liveSourcesError = String((err && err.message) || err || "Failed to list sources");
    } finally {
      state.liveSourcesLoading = false;
      notifyUI();
    }
  }

  async function stopLiveCapture(silent = false) {
    clearLiveStatusTimer();
    const active = state.activeLive;
    if (!active) return;
    state.activeLive = null;
    state.selectedLiveUrl = "";
    if (isLiveStreamUrl(state.broadcastedStreamUrl)) {
      state.broadcastedStreamUrl = "";
    }
    if (ctx.capture && typeof ctx.capture.stopLive === "function") {
      try {
        await ctx.capture.stopLive(active.share_id);
      } catch {
        // Ignore stop errors on already-closed sessions.
      }
    }
    if (state.status === "connected" && state.isHost) {
      await wsSend(encodeSetStream({ streamUrl: "", mediaTitle: "" }));
    }
    if (!silent && ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(tr("live.stoppedToast"), "info");
    }
    notifyUI();
  }

  async function startLiveCapture() {
    if (!ctx.capture || typeof ctx.capture.startLive !== "function") {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("live.unsupported"), "warning");
      }
      return;
    }
    if (!state.selectedSourceId) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("live.selectSourceFirst"), "warning");
      }
      return;
    }

    state.liveStarting = true;
    state.liveSourcesError = "";
    notifyUI();

    try {
      // Release any previous local file share before starting hardware live capture.
      if (state.activeShare) {
        await stopLocalShare();
      }
      const preset =
        LIVE_PRESETS.find((p) => p.id === state.livePresetId) || LIVE_PRESETS[0];
      const info = await ctx.capture.startLive({
        source_id: state.selectedSourceId,
        max_height: preset.maxHeight,
        fps: preset.fps,
        bitrate_kbps: preset.bitrateKbps,
        audio_mode: state.liveAudioMode,
      });

      const allUrls = Array.isArray(info.urls) ? [...info.urls] : [];
      if (info.local_url && !allUrls.includes(info.local_url)) {
        allUrls.push(info.local_url);
      }
      state.activeLive = { ...info, allUrls };
      state.workspaceLiveOpen = false;
      const preferredMatch = state.preferredShareHost
        ? allUrls.find((u) => classifyShareUrl(u).host === state.preferredShareHost)
        : "";
      state.selectedLiveUrl = preferredMatch || pickPreferredShareUrl(allUrls, "overlay");

      if (state.status === "connected" && state.isHost && state.selectedLiveUrl) {
        state.broadcastedStreamUrl = state.selectedLiveUrl;
        const liveTitle = `[LIVE] ${info.source_title || info.app_name || "Screen"}`;
        await wsSend(
          encodeSetStream({
            streamUrl: state.selectedLiveUrl,
            mediaTitle: liveTitle,
          }),
        );
      }

      clearLiveStatusTimer();
      liveStatusTimer = setInterval(() => {
        if (!state.activeLive || !ctx.capture || typeof ctx.capture.getStatus !== "function") {
          clearLiveStatusTimer();
          return;
        }
        void ctx.capture
          .getStatus()
          .then((fresh) => {
            if (!fresh) {
              if (state.activeLive) {
                void stopLiveCapture(true);
              }
              return;
            }
            const prevClients = state.activeLive ? state.activeLive.clients : -1;
            const prevUrls = state.activeLive ? state.activeLive.allUrls : [];
            state.activeLive = { ...fresh, allUrls: prevUrls };
            if (prevClients !== fresh.clients) {
              notifyUI();
            }
          })
          .catch(() => {});
      }, 3000);

      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(
          tr("live.startedToast", { title: info.source_title || info.app_name || "Screen" }),
          "success",
        );
      }
    } catch (err) {
      state.liveSourcesError = String((err && err.message) || err || "Failed to start broadcast");
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(state.liveSourcesError, "error");
      }
    } finally {
      state.liveStarting = false;
      notifyUI();
    }
  }

  async function rebroadcastLiveUrl() {
    if (!state.activeLive || !state.selectedLiveUrl || state.status !== "connected" || !state.isHost) {
      return;
    }
    state.broadcastedStreamUrl = state.selectedLiveUrl;
    const liveTitle = `[LIVE] ${state.activeLive.source_title || state.activeLive.app_name || "Screen"}`;
    await wsSend(
      encodeSetStream({
        streamUrl: state.selectedLiveUrl,
        mediaTitle: liveTitle,
      }),
    );
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(tr("share.broadcasted"), "success");
    }
  }

  function pickDanmakuLane(holdMs) {
    const now = Date.now();
    let bestIdx = 0;
    let bestTime = Infinity;
    for (let i = 0; i < danmakuLaneFreeAt.length; i++) {
      if (danmakuLaneFreeAt[i] <= now) {
        danmakuLaneFreeAt[i] = now + holdMs;
        return i;
      }
      if (danmakuLaneFreeAt[i] < bestTime) {
        bestTime = danmakuLaneFreeAt[i];
        bestIdx = i;
      }
    }
    danmakuLaneFreeAt[bestIdx] = Math.max(now, bestTime) + holdMs;
    return bestIdx;
  }

  function spawnRoomDanmaku({ kind, nickname, text, emoji, isSelf }) {
    if (!state.showRoomDanmaku || !overlayContainer || typeof document === "undefined") {
      return;
    }
    const isReaction = kind === "reaction";
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const rawText = String(text || "").trim();
    const displayText =
      rawText.length > 60 ? `${rawText.slice(0, 60).trimEnd()}\u2026` : rawText;

    let item;
    if (isReaction) {
      const glyph = displayReactionEmoji(emoji);
      item = el("div", { className: "wt-dm-item wt-dm-reaction" }, [
        el("span", { className: "wt-dm-emoji", textContent: glyph }),
        nickname ? el("span", { textContent: nickname }) : null,
      ]);
    } else {
      item = el("div", { className: "wt-dm-item wt-dm-chat" }, [
        nickname
          ? el("span", {
              className: "wt-dm-author",
              "data-self": isSelf ? "true" : "false",
              textContent: nickname,
            })
          : null,
        el("span", { textContent: displayText }),
      ]);
    }

    const stageWidth =
      (overlayContainer && overlayContainer.clientWidth) ||
      (typeof window !== "undefined" ? window.innerWidth : 1280) ||
      1280;
    // Measure item width cleanly for constant-speed scrolling & collision-free lane release.
    const estimatedWidth = isReaction
      ? 68 + String(nickname || "").length * 9
      : 48 + String(nickname || "").length * 9 + displayText.length * 16;

    overlayContainer.appendChild(item);
    const measuredWidth = item.offsetWidth > 0 ? item.offsetWidth : estimatedWidth;
    const speedPxPerSec = isReaction ? 185 : 165;
    const travelPx = stageWidth + measuredWidth + 56;
    const durationMs = reducedMotion
      ? 4500
      : Math.max(4200, Math.round((travelPx / speedPxPerSec) * 1000));
    const holdMs = reducedMotion
      ? durationMs + 250
      : Math.max(1200, Math.ceil(((measuredWidth + 64) / speedPxPerSec) * 1000));

    const lane = pickDanmakuLane(holdMs);
    const topPx = 56 + lane * 42;

    item.style.top = `${topPx}px`;
    item.style.setProperty("--wt-dm-from", `${stageWidth + 24}px`);
    item.style.setProperty("--wt-dm-to", `${-(measuredWidth + 32)}px`);
    item.style.setProperty("--wt-dm-dur", `${(durationMs / 1000).toFixed(2)}s`);

    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      if (item.parentNode) item.parentNode.removeChild(item);
    }, durationMs + 300);
    activeTimers.add(timer);
  }

  async function loadPrefs() {
    if (!ctx.storage || typeof ctx.storage.get !== "function") return;
    try {
      const saved = await ctx.storage.get(STORAGE_KEY);
      if (saved && typeof saved === "object") {
        if (typeof saved.relayUrl === "string" && saved.relayUrl.trim()) {
          state.relayUrl = saved.relayUrl.trim();
        }
        if (typeof saved.serverToken === "string") {
          state.serverToken = saved.serverToken;
        }
        if (typeof saved.nickname === "string" && saved.nickname.trim()) {
          state.nickname = saved.nickname.trim();
        }
        if (typeof saved.autoLoadStream === "boolean") {
          state.autoLoadStream = saved.autoLoadStream;
        }
        if (typeof saved.autoShareOnSwitch === "boolean") {
          state.autoShareOnSwitch = saved.autoShareOnSwitch;
        }
        if (typeof saved.preferredShareHost === "string") {
          state.preferredShareHost = saved.preferredShareHost;
        }
      }
    } catch {
      // Ignore storage errors.
    }
    notifyUI();
  }

  async function savePrefs() {
    if (!ctx.storage || typeof ctx.storage.set !== "function") return;
    try {
      await ctx.storage.set(STORAGE_KEY, {
        relayUrl: state.relayUrl,
        serverToken: state.serverToken,
        nickname: state.nickname,
        autoLoadStream: state.autoLoadStream,
        autoShareOnSwitch: state.autoShareOnSwitch,
        preferredShareHost: state.preferredShareHost,
      });
    } catch {
      // Ignore storage errors.
    }
  }

  async function wsSend(payload) {
    if (!payload || !state.connId || !ctx.ws || typeof ctx.ws.send !== "function") {
      return;
    }
    await ctx.ws.send(state.connId, payload);
  }

  async function applyRemotePlayback(remoteState) {
    if (state.isHost || !ctx.mpv || !remoteState) return;
    if (isLiveStreamUrl(state.remoteStreamUrl) || isLiveStreamUrl(state.telemetry.path)) {
      return;
    }
    state.lastRemoteSync = remoteState;
    const now = Date.now();
    const action = computeDriftAction({
      remote: remoteState,
      local: state.telemetry,
      nowMs: now,
      clockOffsetMs: clockSync.getOffsetMs(),
    });
    state.lastDriftSec = action.drift;

    if (action.kind === "none") {
      if (action.restoreRate && ctx.mpv.setProperty) {
        syncGuard.markRemoteApplied(now, {
          ...state.telemetry,
          rate: action.targetRate,
        });
        await ctx.mpv.setProperty("speed", action.targetRate);
      }
      return;
    }

    const applied = {
      position:
        action.targetPosition !== null
          ? action.targetPosition
          : state.telemetry.position,
      paused: action.targetPaused,
      rate: action.targetRate,
    };
    syncGuard.markRemoteApplied(now, applied);

    if (action.kind === "pause" || action.kind === "play") {
      if (ctx.mpv.setProperty) {
        await ctx.mpv.setProperty("pause", action.targetPaused);
        await ctx.mpv.setProperty("speed", action.targetRate);
      }
      if (action.targetPosition !== null && ctx.mpv.command) {
        await ctx.mpv.command([
          "seek",
          action.targetPosition.toFixed(3),
          "absolute",
        ]);
      }
    } else if (action.kind === "nudge") {
      if (ctx.mpv.setProperty) {
        await ctx.mpv.setProperty("speed", action.targetRate);
      }
    } else if (action.kind === "seek") {
      if (ctx.mpv.command && action.targetPosition !== null) {
        await ctx.mpv.command([
          "seek",
          action.targetPosition.toFixed(3),
          "absolute",
        ]);
      }
      if (ctx.mpv.setProperty) {
        await ctx.mpv.setProperty("speed", action.targetRate);
      }
    }
    notifyUI();
  }

  async function loadSharedStream(streamUrl, mediaTitle, force = false) {
    if (!streamUrl || !ctx.mpv) return;
    const cleanUrl = String(streamUrl).trim();
    // Client-side defense-in-depth: strictly allow http(s) streams only (block file:// or UNC paths).
    if (!/^https?:\/\//i.test(cleanUrl) || /[\u0000-\u001f]/.test(cleanUrl)) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("toast.invalidOnlineUrl"), "warning");
      }
      return;
    }
    if (!force && state.lastLoadedRemoteUrl === cleanUrl) return;

    const isLive = isLiveStreamUrl(cleanUrl);
    const onlineCheck = normalizeOnlineShareUrl(cleanUrl);
    const isResolvableOnline =
      !isLive &&
      onlineCheck.ok &&
      !isLocalHttpShareUrl(onlineCheck.url) &&
      (onlineCheck.kind === "bilibili" || onlineCheck.kind === "youtube");

    if (isResolvableOnline && ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(tr("share.resolving"), "info");
    }

    try {
      if (typeof ctx.mpv.openMedia === "function") {
        await ctx.mpv.openMedia(cleanUrl, { title: mediaTitle || undefined });
      } else if (typeof ctx.mpv.openUrl === "function") {
        await ctx.mpv.openUrl(cleanUrl, {}, undefined, mediaTitle || undefined);
      }
      // Record dedup marker strictly AFTER successful open so failed loads can be retried cleanly.
      state.lastLoadedRemoteUrl = cleanUrl;

      if (!isResolvableOnline && ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("share.loaded"), "success");
      }

      // Re-align guest to the latest host timeline once online resolution finishes (VOD only).
      if (!isLive && !state.isHost && state.lastRemoteSync) {
        const syncTimer = setTimeout(() => {
          activeTimers.delete(syncTimer);
          if (!state.isHost && state.lastRemoteSync && !isLiveStreamUrl(state.remoteStreamUrl)) {
            void applyRemotePlayback(state.lastRemoteSync);
          }
        }, 650);
        activeTimers.add(syncTimer);
      }
    } catch (err) {
      state.lastLoadedRemoteUrl = "";
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(
          tr("toast.loadSharedFailed", {
            message: String((err && err.message) || err || "Unknown error"),
          }),
          "error",
        );
      }
    }
  }

  async function broadcastOnlineVideo(
    rawUrl,
    explicitTitle = "",
    alsoOpenOnHost = false,
    isAutoFollow = false,
  ) {
    if (state.status !== "connected" || !state.isHost) return;
    const check = normalizeOnlineShareUrl(rawUrl);
    if (!check.ok) {
      if (!isAutoFollow && ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("toast.invalidOnlineUrl"), "warning");
      }
      return;
    }

    if (state.activeLive) {
      await stopLiveCapture(true);
    }

    const title = explicitTitle || check.url;
    state.broadcastedStreamUrl = check.url;
    state.lastAutoSharedKey = `online:${check.url}`;
    if (!isAutoFollow) {
      state.onlineUrlDraft = "";
    }
    await wsSend(encodeSetStream({ streamUrl: check.url, mediaTitle: title }));
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(
        isAutoFollow
          ? tr("share.autoShared", { title })
          : tr("share.onlineBroadcasted"),
        isAutoFollow ? "info" : "success",
      );
    }

    if (alsoOpenOnHost && ctx.mpv) {
      if (typeof ctx.mpv.openMedia === "function") {
        await ctx.mpv.openMedia(check.url, { title: explicitTitle || undefined });
      } else if (typeof ctx.mpv.openUrl === "function") {
        await ctx.mpv.openUrl(check.url, {}, undefined, explicitTitle || undefined);
      }
    }
    notifyUI();
  }

  async function handleServerFrame(raw) {
    const text =
      typeof raw === "string"
        ? raw
        : raw && typeof raw.data === "string"
          ? raw.data
          : raw && typeof raw.payload === "string"
            ? raw.payload
            : "";
    const msg = decodeServerMessage(text);

    switch (msg.type) {
      case "welcome": {
        state.status = "connected";
        state.clientId = msg.client_id || null;
        state.hostId = msg.host_id || null;
        state.isHost = Boolean(msg.is_host);
        state.roomCode = msg.room || state.roomCode;
        state.members = Array.isArray(msg.members) ? msg.members : [];
        state.remoteStreamUrl = msg.stream_url || "";
        state.remoteMediaTitle = msg.media_title || "";
        updateTraySummary();
        if (ctx.ui && ctx.ui.showToast) {
          ctx.ui.showToast(tr("toast.joined", { room: state.roomCode }), "success");
        }
        await wsSend(encodePing(Date.now()));
        if (msg.state && !state.isHost) {
          state.lastRemoteSync = {
            position: msg.state.position,
            paused: msg.state.paused,
            rate: msg.state.rate,
            serverTsMs: msg.state.updated_at_ms,
          };
        }
        if (state.remoteStreamUrl && !state.isHost && state.autoLoadStream) {
          await loadSharedStream(state.remoteStreamUrl, state.remoteMediaTitle);
        } else if (state.lastRemoteSync && !state.isHost) {
          await applyRemotePlayback(state.lastRemoteSync);
        } else if (state.isHost && state.autoShareOnSwitch && !state.remoteStreamUrl) {
          void maybeAutoShareCurrentMedia();
        }
        void refreshRecentHistory();
        const hasActiveMedia = Boolean(state.telemetry.path && !state.telemetry.idleActive);
        const guestWillAutoOpen = Boolean(
          state.remoteStreamUrl && !state.isHost && state.autoLoadStream,
        );
        if (
          !hasActiveMedia &&
          !guestWillAutoOpen &&
          ctx.ui &&
          typeof ctx.ui.openWorkspace === "function"
        ) {
          ctx.ui.openWorkspace("watch-together-inspector");
        }
        notifyUI();
        break;
      }
      case "member_joined": {
        if (Array.isArray(msg.members)) state.members = msg.members;
        updateTraySummary();
        notifyUI();
        break;
      }
      case "member_left": {
        if (Array.isArray(msg.members)) state.members = msg.members;
        if (msg.host_id) {
          state.hostId = msg.host_id;
          state.isHost = state.clientId !== null && msg.host_id === state.clientId;
        }
        updateTraySummary();
        notifyUI();
        break;
      }
      case "host_changed": {
        if (Array.isArray(msg.members)) state.members = msg.members;
        state.hostId = msg.host_id || null;
        state.isHost = state.clientId !== null && state.hostId === state.clientId;
        updateTraySummary();
        if (ctx.ui && ctx.ui.showToast) {
          ctx.ui.showToast(tr("toast.hostTransferred"), "info");
        }
        notifyUI();
        break;
      }
      case "sync": {
        if (!state.isHost) {
          await applyRemotePlayback({
            position: msg.position,
            paused: msg.paused,
            rate: msg.rate,
            sentAtMs: msg.sent_at_ms,
            serverTsMs: msg.server_ts_ms,
          });
        }
        break;
      }
      case "pong": {
        clockSync.recordPong({
          clientTsMs: msg.client_ts_ms,
          serverTsMs: msg.server_ts_ms,
          receivedAtMs: Date.now(),
        });
        const rttLabel = tr("status.rtt", {
          rtt: Math.round(clockSync.getRttMs()),
          drift: state.lastDriftSec.toFixed(2),
        });
        if (typeof document !== "undefined") {
          for (const node of document.querySelectorAll('[data-wt-role="rtt"]')) {
            node.textContent = rttLabel;
          }
        }
        break;
      }
      case "chat": {
        const senderName = msg.nickname || "Peer";
        const chatText = String(msg.text || "");
        state.chat.push({
          fromId: msg.from_id || "",
          nickname: senderName,
          text: chatText,
          ts: msg.server_ts_ms || Date.now(),
        });
        if (state.chat.length > 80) state.chat.shift();
        spawnRoomDanmaku({
          kind: "chat",
          nickname: senderName,
          text: chatText,
          isSelf: Boolean(state.clientId && msg.from_id === state.clientId),
        });
        notifyUI();
        break;
      }
      case "reaction": {
        if (normalizeReactionEmoji(msg.emoji)) {
          spawnRoomDanmaku({
            kind: "reaction",
            nickname: msg.nickname || "",
            emoji: msg.emoji,
            isSelf: Boolean(state.clientId && msg.from_id === state.clientId),
          });
        }
        break;
      }
      case "stream_updated": {
        state.remoteStreamUrl = msg.stream_url || "";
        state.remoteMediaTitle = msg.media_title || "";
        if (!state.remoteStreamUrl) {
          state.lastLoadedRemoteUrl = "";
        }
        notifyUI();
        if (state.remoteStreamUrl && !state.isHost && state.autoLoadStream) {
          await loadSharedStream(state.remoteStreamUrl, state.remoteMediaTitle);
        }
        break;
      }
      case "error": {
        if (ctx.ui && ctx.ui.showToast) {
          ctx.ui.showToast(msg.message || msg.code || "Relay error", "error");
        }
        break;
      }
      default:
        break;
    }
  }

  async function disconnect(silent = false) {
    clearWsTimers();
    if (typeof unsubWsMsg === "function") {
      unsubWsMsg();
      unsubWsMsg = null;
    }
    if (typeof unsubWsClose === "function") {
      unsubWsClose();
      unsubWsClose = null;
    }
    const prevConn = state.connId;
    state.connId = null;
    state.status = "disconnected";
    state.clientId = null;
    state.hostId = null;
    state.isHost = false;
    state.members = [];
    state.remoteStreamUrl = "";
    state.remoteMediaTitle = "";
    state.broadcastedStreamUrl = "";
    state.lastAutoSharedKey = "";
    state.lastLoadedRemoteUrl = "";
    state.lastRemoteSync = null;
    state.lastDriftSec = 0;
    state.emojiPickerOpen = false;
    clockSync.reset();
    syncGuard.reset();
    updateTraySummary();

    if (prevConn && ctx.ws && typeof ctx.ws.close === "function") {
      try {
        await ctx.ws.close(prevConn);
      } catch {
        // Ignore close error on already-closed socket.
      }
    }
    if (!silent) {
      void stopLocalShare();
      void stopLiveCapture(true);
      if (ctx.ui && typeof ctx.ui.closeWorkspace === "function") {
        ctx.ui.closeWorkspace();
      }
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("toast.left"), "info");
      }
    }
    notifyUI();
  }

  async function connect() {
    const checkUrl = validateRelayUrl(state.relayUrl);
    if (!checkUrl.ok) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("toast.invalidUrl"), "warning");
      }
      return;
    }
    const room = normalizeRoomCode(state.roomCode);
    if (room.length < 3) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("toast.invalidRoom"), "warning");
      }
      return;
    }

    await disconnect(true);
    state.roomCode = room;
    state.status = "connecting";
    notifyUI();
    await savePrefs();

    try {
      const connId = await ctx.ws.connect(checkUrl.url);
      state.connId = connId;

      unsubWsMsg = ctx.ws.onMessage(connId, (payload) => {
        void handleServerFrame(payload);
      });
      unsubWsClose = ctx.ws.onClose(connId, () => {
        void disconnect(true);
      });

      await wsSend(
        encodeJoin({
          room: state.roomCode,
          nickname: state.nickname,
          passcode: state.passcode,
          serverToken: state.serverToken,
        }),
      );

      pingTimer = setInterval(() => {
        if (state.status === "connected") {
          void wsSend(encodePing(Date.now()));
        }
      }, 10000);

      heartbeatTimer = setInterval(() => {
        if (
          state.status === "connected" &&
          state.isHost &&
          !state.activeLive &&
          !isLiveStreamUrl(state.broadcastedStreamUrl) &&
          !state.telemetry.paused
        ) {
          void wsSend(
            encodeSync({
              action: "state",
              position: state.telemetry.position,
              paused: state.telemetry.paused,
              rate: state.telemetry.rate,
              sentAtMs: Date.now(),
              mediaTitle: state.telemetry.mediaTitle,
              streamUrl:
                state.broadcastedStreamUrl || state.selectedShareUrl || undefined,
            }),
          );
        }
      }, 5000);
    } catch (err) {
      state.status = "disconnected";
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(String((err && err.message) || err || "Connect failed"), "error");
      }
      notifyUI();
    }
  }

  async function startLocalShare(isAutoFollow = false, explicitPath = "") {
    const filePath = explicitPath || state.telemetry.path;
    if (!filePath || /^https?:\/\//i.test(filePath)) {
      if (!isAutoFollow && ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("share.noFile"), "warning");
      }
      return;
    }
    if (!ctx.httpShare || typeof ctx.httpShare.start !== "function") return;
    try {
      if (state.activeLive) {
        await stopLiveCapture(true);
      }
      if (state.activeShare && state.activeShare.share_id) {
        await ctx.httpShare.stop(state.activeShare.share_id);
      }
      const info = await ctx.httpShare.start(filePath);
      state.activeShare = info;
      state.lastAutoSharedKey = `local:${filePath}`;
      const allUrls = Array.isArray(info.urls) ? [...info.urls] : [];
      if (info.local_url && !allUrls.includes(info.local_url)) {
        allUrls.push(info.local_url);
      }
      state.activeShare.allUrls = allUrls;
      const preferredMatch = state.preferredShareHost
        ? allUrls.find((u) => classifyShareUrl(u).host === state.preferredShareHost)
        : "";
      state.selectedShareUrl = preferredMatch || pickPreferredShareUrl(allUrls, "overlay");
      notifyUI();
      if (state.status === "connected" && state.isHost && state.selectedShareUrl) {
        state.broadcastedStreamUrl = state.selectedShareUrl;
        const shareTitle =
          state.telemetry.mediaTitle ||
          (state.activeShare && state.activeShare.filename) ||
          "";
        await wsSend(
          encodeSetStream({
            streamUrl: state.selectedShareUrl,
            mediaTitle: shareTitle,
          }),
        );
        if (ctx.ui && ctx.ui.showToast) {
          ctx.ui.showToast(
            isAutoFollow
              ? tr("share.autoShared", { title: shareTitle || "video" })
              : tr("share.broadcasted"),
            isAutoFollow ? "info" : "success",
          );
        }
      }
    } catch (err) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(String((err && err.message) || err), "error");
      }
    }
  }

  async function maybeAutoShareCurrentMedia() {
    if (
      state.status !== "connected" ||
      !state.isHost ||
      !state.autoShareOnSwitch ||
      state.activeLive ||
      autoShareInFlight
    ) {
      return;
    }
    const currentOnline = getCurrentOnlineSource();
    if (currentOnline) {
      const key = `online:${currentOnline.url}`;
      if (key === state.lastAutoSharedKey || currentOnline.url === state.broadcastedStreamUrl) {
        return;
      }
      autoShareInFlight = true;
      try {
        await broadcastOnlineVideo(currentOnline.url, currentOnline.title, false, true);
      } finally {
        autoShareInFlight = false;
      }
      return;
    }

    const filePath = state.telemetry.path;
    if (filePath && !/^https?:\/\//i.test(filePath)) {
      const key = `local:${filePath}`;
      if (key === state.lastAutoSharedKey) {
        return;
      }
      autoShareInFlight = true;
      try {
        await startLocalShare(true);
      } finally {
        autoShareInFlight = false;
      }
    }
  }

  async function stopLocalShare() {
    if (!state.activeShare) return;
    const shareId = state.activeShare.share_id || state.activeShare.shareId;
    state.activeShare = null;
    state.selectedShareUrl = "";
    state.broadcastedStreamUrl = "";
    if (shareId && ctx.httpShare && typeof ctx.httpShare.stop === "function") {
      try {
        await ctx.httpShare.stop(shareId);
      } catch {
        // Ignore stop error.
      }
    }
    if (state.status === "connected" && state.isHost) {
      await wsSend(encodeSetStream({ streamUrl: "", mediaTitle: "" }));
    }
    notifyUI();
  }

  async function broadcastSelectedShare() {
    if (!state.selectedShareUrl || state.status !== "connected" || !state.isHost) {
      return;
    }
    const title =
      (state.activeShare && state.activeShare.filename) ||
      state.telemetry.mediaTitle ||
      "Shared video";
    state.broadcastedStreamUrl = state.selectedShareUrl;
    await wsSend(
      encodeSetStream({
        streamUrl: state.selectedShareUrl,
        mediaTitle: title,
      }),
    );
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(tr("share.broadcasted"), "success");
    }
  }

  function buildRoomBadge() {
    return el(
      "button",
      {
        type: "button",
        className: "wt-pill wt-pill-clickable",
        "data-tone": "live",
        title: tr("room.copyHint"),
        onClick: () => {
          if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
            void navigator.clipboard.writeText(state.roomCode).then(() => {
              if (ctx.ui && ctx.ui.showToast) {
                ctx.ui.showToast(tr("toast.copiedRoom", { room: state.roomCode }), "info");
              }
            }).catch(() => {});
          }
        },
      },
      [
        el("span", { className: "wt-dot", "data-tone": "live" }),
        el("span", { textContent: tr("status.connected", { room: state.roomCode }) }),
      ],
    );
  }

  function renderWorkspace(container, theme = "dark") {
    const savedFocus = captureFocusedInput(container);
    const root = el("div", {
      className: "wt-root",
      "data-surface": "workspace",
      "data-theme": theme || "dark",
      "data-testid": "watch-together-workspace",
    });

    // 1. Top Screening Room Status Strip
    const roomBadge = buildRoomBadge();
    const rolePill = el("span", {
      className: "wt-pill",
      "data-tone": state.isHost ? "host" : undefined,
      textContent: state.isHost ? tr("status.host") : tr("status.guest"),
    });
    const rttText = el("span", {
      className: "wt-telemetry",
      "data-wt-role": "rtt",
      textContent: tr("status.rtt", {
        rtt: Math.round(clockSync.getRttMs()),
        drift: state.lastDriftSec.toFixed(2),
      }),
    });

    const barRightChildren = [];
    if (state.isHost && state.preferredShareHost) {
      barRightChildren.push(
        el("span", {
          className: "wt-pill",
          textContent: tr("room.preferredNic", { host: state.preferredShareHost }),
        }),
      );
    }
    barRightChildren.push(
      el("button", {
        type: "button",
        className: "wt-btn wt-btn-danger wt-btn-sm",
        textContent: tr("room.leaveRoom"),
        onClick: () => {
          void disconnect(false);
        },
      }),
    );

    const topBar = el("div", { className: "wt-ws-bar" }, [
      el("div", { className: "wt-row" }, [roomBadge, rolePill, rttText]),
      el("div", { className: "wt-row" }, barRightChildren),
    ]);
    root.appendChild(topBar);

    // 2. Left Stage Column (Host Picker OR Guest Waiting Room)
    const stageCol = el("div", { className: "wt-ws-stage" });

    if (state.isHost) {
      const showUrlInput = state.workspaceUrlOpen || Boolean(state.onlineUrlDraft.trim());
      const onlineInput = el("input", {
        type: "text",
        className: "wt-input wt-input-mono",
        "data-wt-focus": "ws-online-url",
        placeholder: tr("field.onlineUrlPlaceholder"),
        value: state.onlineUrlDraft,
        onInput: (e) => {
          state.onlineUrlDraft = e.target.value;
        },
      });
      const triggerOnline = () => {
        void broadcastOnlineVideo(onlineInput.value, "", true);
      };
      onlineInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          triggerOnline();
        }
      });

      const buildLivePickerPanel = () => {
        const filtered = state.liveSources.filter((s) => s.kind === state.liveTab);
        const tabWinCount = state.liveSources.filter((s) => s.kind === "window").length;
        const tabDispCount = state.liveSources.filter((s) => s.kind === "display").length;

        const sourceList = el("div", { className: "wt-live-sources" });
        if (state.liveSourcesLoading) {
          sourceList.appendChild(
            el("div", { className: "wt-muted", textContent: tr("live.loading") }),
          );
        } else if (filtered.length === 0) {
          sourceList.appendChild(
            el("div", {
              className: "wt-muted",
              textContent:
                state.liveTab === "display"
                  ? tr("live.emptyDisplays")
                  : tr("live.emptyWindows"),
            }),
          );
        } else {
          for (const src of filtered) {
            sourceList.appendChild(
              el(
                "button",
                {
                  type: "button",
                  className: "wt-live-source-item",
                  "data-selected": state.selectedSourceId === src.id ? "true" : "false",
                  onClick: () => {
                    state.selectedSourceId = src.id;
                    notifyUI();
                  },
                },
                [
                  el("div", { className: "wt-live-source-main" }, [
                    el("span", {
                      className: "wt-live-source-title",
                      title: src.title,
                      textContent: src.title,
                    }),
                    el("span", {
                      className: "wt-live-source-sub",
                      textContent: src.app_name || src.kind,
                    }),
                  ]),
                  el("span", {
                    className: "wt-live-source-res",
                    textContent: `${src.width}x${src.height}`,
                  }),
                ],
              ),
            );
          }
        }

        const presetSelect = el(
          "select",
          {
            className: "wt-select",
            onChange: (e) => {
              state.livePresetId = e.target.value;
            },
          },
          LIVE_PRESETS.map((p) => {
            const opt = el("option", { value: p.id, textContent: tr(p.labelKey) });
            if (p.id === state.livePresetId) opt.selected = true;
            return opt;
          }),
        );

        const audioOptions = [
          { value: "process", label: tr("live.audioProcess") },
          { value: "system", label: tr("live.audioSystem") },
          { value: "none", label: tr("live.audioNone") },
        ];
        const audioSelect = el(
          "select",
          {
            className: "wt-select",
            onChange: (e) => {
              state.liveAudioMode = e.target.value;
            },
          },
          audioOptions.map((a) => {
            const opt = el("option", { value: a.value, textContent: a.label });
            if (a.value === state.liveAudioMode) opt.selected = true;
            return opt;
          }),
        );

        return el("div", { className: "wt-live-panel", "data-testid": "wt-live-picker" }, [
          el("div", { className: "wt-row-between" }, [
            el("h3", { className: "wt-title", textContent: tr("live.pickerTitle") }),
            el("div", { className: "wt-row" }, [
              el(
                "button",
                {
                  type: "button",
                  className: "wt-btn wt-btn-sm",
                  onClick: () => {
                    void refreshCaptureSources();
                  },
                },
                [
                  el("span", { innerHTML: REFRESH_SVG }),
                  el("span", { textContent: tr("live.refresh") }),
                ],
              ),
              el("button", {
                type: "button",
                className: "wt-btn wt-btn-sm",
                textContent: tr("live.closePicker"),
                onClick: () => {
                  state.workspaceLiveOpen = false;
                  notifyUI();
                },
              }),
            ]),
          ]),
          el("div", { className: "wt-live-tabs", role: "tablist" }, [
            el("button", {
              type: "button",
              className: "wt-live-tab",
              role: "tab",
              "data-active": state.liveTab === "window" ? "true" : "false",
              textContent: `${tr("live.tabWindows")} (${tabWinCount})`,
              onClick: () => {
                state.liveTab = "window";
                const first = state.liveSources.find((s) => s.kind === "window");
                if (first) state.selectedSourceId = first.id;
                notifyUI();
              },
            }),
            el("button", {
              type: "button",
              className: "wt-live-tab",
              role: "tab",
              "data-active": state.liveTab === "display" ? "true" : "false",
              textContent: `${tr("live.tabDisplays")} (${tabDispCount})`,
              onClick: () => {
                state.liveTab = "display";
                const first = state.liveSources.find((s) => s.kind === "display");
                if (first) state.selectedSourceId = first.id;
                notifyUI();
              },
            }),
          ]),
          state.liveSourcesError
            ? el("div", { className: "wt-live-error", textContent: state.liveSourcesError })
            : null,
          sourceList,
          el("div", { className: "wt-grid-2" }, [
            el("label", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("live.presetLabel") }),
              presetSelect,
            ]),
            el("label", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("live.audioLabel") }),
              audioSelect,
            ]),
          ]),
          el("div", { className: "wt-live-tip", textContent: tr("live.drmTip") }),
          el("div", { className: "wt-row-between" }, [
            el("span", { className: "wt-muted" }),
            el(
              "button",
              {
                type: "button",
                className: "wt-btn wt-btn-primary",
                disabled: state.liveStarting || !state.selectedSourceId ? "disabled" : null,
                onClick: () => {
                  void startLiveCapture();
                },
              },
              [
                el("span", { innerHTML: RADIO_SVG }),
                el("span", {
                  textContent: state.liveStarting
                    ? tr("live.startingBtn")
                    : tr("live.startBtn"),
                }),
              ],
            ),
          ]),
        ]);
      };

      const buildActiveLiveCard = () => {
        const live = state.activeLive;
        const urls = (live && live.allUrls) || [];
        const nicList =
          urls.length > 1
            ? el(
                "div",
                { className: "wt-list" },
                urls.map((url) => {
                  const cls = classifyShareUrl(url);
                  return el(
                    "button",
                    {
                      type: "button",
                      className: "wt-url-choice",
                      "data-selected": state.selectedLiveUrl === url ? "true" : "false",
                      onClick: () => {
                        state.selectedLiveUrl = url;
                        state.preferredShareHost = cls.host || "";
                        void savePrefs();
                        notifyUI();
                      },
                    },
                    [
                      el("span", {
                        className: "wt-label",
                        textContent: `${cls.label} (${cls.host})`,
                      }),
                      el("span", { className: "wt-url-text", textContent: url }),
                    ],
                  );
                }),
              )
            : null;

        return el("div", { className: "wt-live-panel", "data-testid": "wt-live-active" }, [
          el("div", { className: "wt-row-between" }, [
            el("span", { className: "wt-live-pill" }, [
              el("span", { className: "wt-live-dot" }),
              el("span", { textContent: tr("live.badge") }),
            ]),
            el("span", {
              className: "wt-live-chip",
              textContent: tr("live.viewersCount", { count: live.clients || 0 }),
            }),
          ]),
          el("h3", {
            className: "wt-ws-hero-title",
            style: "font-size:16px;",
            textContent: `${tr("live.activeTitle")}: ${live.source_title || live.app_name}`,
          }),
          el("div", { className: "wt-live-meta-row" }, [
            el("span", {
              className: "wt-live-chip",
              textContent: `${live.width}x${live.height} ${live.fps}fps`,
            }),
            el("span", {
              className: "wt-live-chip",
              textContent: `${(live.bitrate_kbps / 1000).toFixed(0)} Mbps`,
            }),
            el("span", { className: "wt-live-chip", textContent: live.encoder }),
            el("span", {
              className: "wt-live-chip",
              textContent: audioModeBadgeLabel(live.audio_mode),
            }),
          ]),
          el("div", { className: "wt-muted", textContent: tr("live.hostLocalHint") }),
          nicList,
          el("div", { className: "wt-row", style: "flex-wrap:wrap;" }, [
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              textContent: tr("live.rebroadcastBtn"),
              onClick: () => {
                void rebroadcastLiveUrl();
              },
            }),
            el("button", {
              type: "button",
              className: "wt-btn",
              textContent: tr("live.switchSourceBtn"),
              onClick: () => {
                state.workspaceLiveOpen = true;
                void refreshCaptureSources();
                notifyUI();
              },
            }),
            el(
              "button",
              {
                type: "button",
                className: "wt-btn wt-btn-danger",
                onClick: () => {
                  void stopLiveCapture(false);
                },
              },
              [
                el("span", { innerHTML: STOP_SVG }),
                el("span", { textContent: tr("live.stopBtn") }),
              ],
            ),
          ]),
        ]);
      };

      const heroChildren = state.workspaceLiveOpen
        ? [buildLivePickerPanel()]
        : state.activeLive
          ? [buildActiveLiveCard()]
          : [
              el("div", { className: "wt-ws-icon-tile", innerHTML: FILM_SVG }),
              el("h2", { className: "wt-ws-hero-title", textContent: tr("room.hostHeroTitle") }),
              el("p", { className: "wt-ws-hero-desc", textContent: tr("room.hostHeroDesc") }),
              el("div", { className: "wt-ws-actions" }, [
                el(
                  "button",
                  {
                    type: "button",
                    className: "wt-btn wt-btn-primary wt-btn-cta",
                    onClick: () => {
                      void pickAndScreenLocalFile();
                    },
                  },
                  [
                    el("span", { innerHTML: FOLDER_SVG }),
                    el("span", { textContent: tr("room.openLocalFile") }),
                  ],
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: "wt-btn wt-btn-cta",
                    onClick: () => {
                      state.workspaceUrlOpen = !state.workspaceUrlOpen;
                      notifyUI();
                      if (state.workspaceUrlOpen) {
                        const inp = container.querySelector('[data-wt-focus="ws-online-url"]');
                        if (inp && typeof inp.focus === "function") inp.focus();
                      }
                    },
                  },
                  [
                    el("span", { innerHTML: LINK_SVG }),
                    el("span", { textContent: tr("room.openOnlineUrl") }),
                  ],
                ),
                ctx.capture
                  ? el(
                      "button",
                      {
                        type: "button",
                        className: "wt-btn wt-btn-cta",
                        "data-testid": "wt-open-live-picker",
                        onClick: () => {
                          state.workspaceLiveOpen = true;
                          state.workspaceUrlOpen = false;
                          void refreshCaptureSources();
                          notifyUI();
                        },
                      },
                      [
                        el("span", { innerHTML: MONITOR_SVG }),
                        el("span", { textContent: tr("room.shareScreen") }),
                      ],
                    )
                  : null,
              ]),
            ];

      if (!state.workspaceLiveOpen && !state.activeLive && showUrlInput) {
        heroChildren.push(
          el("div", { className: "wt-ws-url-form" }, [
            onlineInput,
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              textContent: tr("btn.broadcastOnlinePlay"),
              onClick: triggerOnline,
            }),
          ]),
        );
      }

      if (!state.workspaceLiveOpen && !state.activeLive) {
        heroChildren.push(
          el("div", { className: "wt-ws-hero-foot" }, [
            el("label", { className: "wt-switch-row", style: "flex:1;" }, [
              el("span", { textContent: tr("field.autoShareOnSwitch") }),
              el("input", {
                type: "checkbox",
                role: "switch",
                className: "wt-switch",
                checked: state.autoShareOnSwitch,
                onChange: (e) => {
                  state.autoShareOnSwitch = Boolean(e.target.checked);
                  void savePrefs();
                  notifyUI();
                },
              }),
            ]),
          ]),
        );
      }

      stageCol.appendChild(el("section", { className: "wt-ws-hero" }, heroChildren));

      // Recent Playback Quick-Resume Strip
      const recentCard = el("section", { className: "wt-ws-recent" }, [
        el("div", { className: "wt-head" }, [
          el("div", { className: "wt-row" }, [
            el("span", { className: "wt-muted", innerHTML: CLOCK_SVG }),
            el("h3", { className: "wt-title", textContent: tr("room.recentTitle") }),
          ]),
        ]),
      ]);

      if (state.recentHistory.length === 0) {
        recentCard.appendChild(
          el("div", { className: "wt-muted", textContent: tr("room.recentEmpty") }),
        );
      } else {
        const recentGrid = el("div", { className: "wt-ws-recent-grid" });
        for (const entry of state.recentHistory.slice(0, 4)) {
          const dur = Number(entry.duration) || 0;
          const pos = Number(entry.last_position) || 0;
          const pct = dur > 0 ? Math.min(100, Math.max(0, (pos / dur) * 100)) : 0;
          const hasResume = pos > 1 && pct < 95;
          const isOnline = /^https?:\/\//i.test(String(entry.path || ""));
          recentGrid.appendChild(
            el(
              "button",
              {
                type: "button",
                className: "wt-ws-recent-item",
                title: entry.title || entry.path,
                onClick: () => {
                  if (isOnline) {
                    void broadcastOnlineVideo(entry.path, entry.title || "", true, false);
                  } else {
                    void openAndShareLocalFile(entry.path, hasResume ? pos : 0);
                  }
                },
              },
              [
                el("div", { className: "wt-row-between" }, [
                  el("span", {
                    className: "wt-ws-recent-title",
                    textContent: entry.title || entry.path,
                  }),
                  el("span", { className: "wt-ws-recent-play" }, [
                    el("span", { innerHTML: PLAY_SVG }),
                    el("span", { textContent: tr("room.screenNow") }),
                  ]),
                ]),
                el("div", { className: "wt-ws-recent-meta" }, [
                  el("span", {
                    textContent: hasResume
                      ? tr("room.resumeAt", { time: formatClock(pos) })
                      : tr("room.completed"),
                  }),
                  dur > 0 ? el("span", { textContent: formatClock(dur) }) : null,
                ]),
                hasResume
                  ? el("div", { className: "wt-ws-progress" }, [
                      el("div", {
                        className: "wt-ws-progress-fill",
                        style: `width:${pct.toFixed(1)}%`,
                      }),
                    ])
                  : null,
              ],
            ),
          );
        }
        recentCard.appendChild(recentGrid);
      }
      stageCol.appendChild(recentCard);
    } else {
      const hostMember = state.members.find((m) => m.is_host);
      const hostName = (hostMember && hostMember.nickname) || tr("room.guestHostFallback");
      const remoteIsLive = isLiveStreamUrl(state.remoteStreamUrl);

      const guestChildren = [
        remoteIsLive
          ? el("span", { className: "wt-live-pill" }, [
              el("span", { className: "wt-live-dot" }),
              el("span", { textContent: tr("live.badge") }),
            ])
          : el("div", { className: "wt-ws-icon-tile", innerHTML: FILM_SVG }),
        el("h2", {
          className: "wt-ws-hero-title",
          textContent: state.remoteStreamUrl
            ? remoteIsLive
              ? tr("live.activeTitle")
              : tr("room.guestNowScreening")
            : tr("room.guestWaitingTitle", { host: hostName }),
        }),
        el("p", {
          className: "wt-ws-hero-desc",
          textContent: state.remoteStreamUrl
            ? state.remoteMediaTitle || state.remoteStreamUrl
            : tr("room.guestWaitingDesc"),
        }),
      ];

      if (state.remoteStreamUrl) {
        guestChildren.push(
          el("div", { className: "wt-ws-actions" }, [
            el(
              "button",
              {
                type: "button",
                className: "wt-btn wt-btn-primary wt-btn-cta",
                onClick: () => {
                  void loadSharedStream(state.remoteStreamUrl, state.remoteMediaTitle, true);
                },
              },
              [
                el("span", { innerHTML: PLAY_SVG }),
                el("span", {
                  textContent: remoteIsLive
                    ? tr("live.guestJoinBtn")
                    : tr("room.guestReturnPlayback"),
                }),
              ],
            ),
          ]),
        );
      } else if (state.autoLoadStream) {
        guestChildren.push(
          el("span", { className: "wt-pill", "data-tone": "live" }, [
            el("span", { className: "wt-dot", "data-tone": "live" }),
            el("span", { textContent: tr("room.guestAutoReady") }),
          ]),
        );
      }

      guestChildren.push(
        el("div", { className: "wt-ws-hero-foot" }, [
          el("label", { className: "wt-switch-row", style: "flex:1;" }, [
            el("span", { textContent: tr("field.autoLoad") }),
            el("input", {
              type: "checkbox",
              role: "switch",
              className: "wt-switch",
              checked: state.autoLoadStream,
              onChange: (e) => {
                state.autoLoadStream = Boolean(e.target.checked);
                void savePrefs();
                notifyUI();
              },
            }),
          ]),
        ]),
      );

      stageCol.appendChild(el("section", { className: "wt-ws-hero" }, guestChildren));
    }

    // 3. Right Side Column: Seated Members + Full-Height Pre-Movie Chat
    const memberStrip = el("div", { className: "wt-ws-members-strip" });
    for (const m of state.members) {
      const chipChildren = [
        m.is_host ? el("span", { className: "wt-crown", innerHTML: CROWN_SVG }) : null,
        el("span", {
          textContent:
            m.client_id === state.clientId
              ? tr("member.you", { name: m.nickname })
              : m.nickname,
        }),
      ];
      if (state.isHost && m.client_id !== state.clientId) {
        chipChildren.push(
          el("button", {
            type: "button",
            className: "wt-btn wt-btn-sm",
            style: "height:20px;padding:0 6px;font-size:10.5px;",
            textContent: tr("btn.makeHost"),
            onClick: () => {
              const frame = encodeTransferHost(m.client_id);
              if (frame) void wsSend(frame);
            },
          }),
        );
      }
      memberStrip.appendChild(el("span", { className: "wt-ws-member-chip" }, chipChildren));
    }

    const chatFeed = el("div", { className: "wt-ws-chat-feed" });
    if (state.chat.length === 0) {
      chatFeed.appendChild(
        el("div", { className: "wt-muted", textContent: tr("chat.empty") }),
      );
    } else {
      for (const line of state.chat) {
        const isSelf = Boolean(state.clientId && line.fromId === state.clientId);
        chatFeed.appendChild(
          el("div", { className: "wt-ws-bubble-wrap", "data-self": isSelf ? "true" : "false" }, [
            !isSelf
              ? el("span", { className: "wt-ws-bubble-author", textContent: line.nickname })
              : null,
            el("div", { className: "wt-ws-bubble", textContent: line.text }),
          ]),
        );
      }
    }

    const chatInput = el("input", {
      type: "text",
      className: "wt-input",
      "data-wt-focus": "ws-chat-input",
      placeholder: tr("chat.placeholder"),
      value: state.chatDraft,
      onInput: (e) => {
        state.chatDraft = e.target.value;
      },
    });
    const sendChatMsg = () => {
      const frame = encodeChat(chatInput.value);
      if (frame) {
        chatInput.value = "";
        state.chatDraft = "";
        void wsSend(frame);
      }
    };
    chatInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        sendChatMsg();
      }
    });

    const sideCol = el("aside", { className: "wt-ws-side" }, [
      el("div", { className: "wt-head" }, [
        el("h3", { className: "wt-title", textContent: tr("room.chatTitle") }),
        el("span", {
          className: "wt-muted",
          textContent: tr("room.membersOnline", { count: state.members.length }),
        }),
      ]),
      memberStrip,
      el("div", { className: "wt-divider" }),
      chatFeed,
      el("div", { className: "wt-row" }, [
        chatInput,
        el("button", {
          type: "button",
          className: "wt-btn wt-btn-primary",
          textContent: tr("btn.send"),
          onClick: sendChatMsg,
        }),
      ]),
    ]);

    root.appendChild(el("div", { className: "wt-ws-grid" }, [stageCol, sideCol]));

    container.textContent = "";
    container.appendChild(root);
    chatFeed.scrollTop = chatFeed.scrollHeight;
    restoreFocusedInput(container, savedFocus);
  }

  function renderInspector(container, surface = "inspector", theme = "dark") {
    const connected = state.status === "connected";
    if (surface === "workspace" && connected) {
      renderWorkspace(container, theme);
      return;
    }

    const savedFocus = captureFocusedInput(container);
    const isDialog = surface === "dialog" || surface === "workspace";
    const root = el("div", {
      className: "wt-root",
      "data-surface": isDialog ? "dialog" : "inspector",
      "data-theme": theme || "dark",
    });
    const connecting = state.status === "connecting";

    // 1. Focused Disconnected Connection Form (Compact Grouped Cards)
    if (!connected) {
      const relayInput = el("input", {
        type: "text",
        className: "wt-input wt-input-mono",
        placeholder: DEFAULT_RELAY_PLACEHOLDER,
        value: state.relayUrl,
        onInput: (e) => {
          state.relayUrl = e.target.value;
        },
      });
      const nickInput = el("input", {
        type: "text",
        className: "wt-input",
        value: state.nickname,
        onInput: (e) => {
          state.nickname = e.target.value;
        },
      });
      const roomInput = el("input", {
        type: "text",
        className: "wt-input wt-input-mono",
        value: state.roomCode,
        onInput: (e) => {
          state.roomCode = normalizeRoomCode(e.target.value);
        },
      });
      const passInput = el("input", {
        type: "password",
        className: "wt-input",
        placeholder: tr("field.passcodePlaceholder"),
        value: state.passcode,
        onInput: (e) => {
          state.passcode = e.target.value;
        },
      });
      const tokenInput = el("input", {
        type: "password",
        className: "wt-input wt-input-mono",
        placeholder: tr("field.serverTokenPlaceholder"),
        value: state.serverToken,
        onInput: (e) => {
          state.serverToken = e.target.value;
        },
      });

      const handleEnter = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void connect();
        }
      };
      for (const inp of [relayInput, nickInput, roomInput, passInput, tokenInput]) {
        inp.addEventListener("keydown", handleEnter);
      }

      const roomGenBtn = el("button", {
        type: "button",
        className: isDialog ? "wt-btn wt-btn-icon" : "wt-btn",
        title: tr("btn.generate"),
        "aria-label": tr("btn.generate"),
        innerHTML: isDialog ? REFRESH_SVG : undefined,
        textContent: isDialog ? undefined : tr("btn.generate"),
        onClick: () => {
          state.roomCode = generateRoomCode(6);
          notifyUI();
        },
      });

      if (isDialog) {
        const primaryCard = el("div", { className: "wt-card" }, [
          el("label", { className: "wt-field" }, [
            el("span", { className: "wt-label", textContent: tr("field.relayUrl") }),
            relayInput,
          ]),
          el("div", { className: "wt-grid-2" }, [
            el("label", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("field.nickname") }),
              nickInput,
            ]),
            el("div", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("field.roomCode") }),
              el("div", { className: "wt-row" }, [roomInput, roomGenBtn]),
            ]),
          ]),
        ]);

        const optionsCard = el("div", { className: "wt-card" }, [
          el("div", { className: "wt-grid-2" }, [
            el("label", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("field.passcode") }),
              passInput,
            ]),
            el("label", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("field.serverToken") }),
              tokenInput,
            ]),
          ]),
          el("div", { className: "wt-divider" }),
          el("label", { className: "wt-switch-row" }, [
            el("span", { textContent: tr("field.autoLoad") }),
            el("input", {
              type: "checkbox",
              role: "switch",
              className: "wt-switch",
              checked: state.autoLoadStream,
              onChange: (e) => {
                state.autoLoadStream = Boolean(e.target.checked);
                void savePrefs();
              },
            }),
          ]),
        ]);

        const footer = el("div", { className: "wt-footer" }, [
          el("span", { className: "wt-status-inline" }, [
            el("span", { className: "wt-dot" }),
            el("span", {
              textContent: connecting ? tr("status.connecting") : tr("status.disconnected"),
            }),
          ]),
          el("button", {
            type: "button",
            className: "wt-btn wt-btn-primary wt-btn-cta",
            disabled: connecting ? "disabled" : null,
            textContent: connecting ? tr("btn.connecting") : tr("btn.connect"),
            onClick: () => {
              void connect();
            },
          }),
        ]);

        root.appendChild(primaryCard);
        root.appendChild(optionsCard);
        root.appendChild(footer);
        container.textContent = "";
        container.appendChild(root);
        return;
      }

      // Inspector sidebar disconnected card (compact 320px width)
      const connCard = el("div", { className: "wt-card" }, [
        el("div", { className: "wt-head" }, [
          el("h4", { className: "wt-title", textContent: tr("section.connection") }),
          el("span", {
            className: "wt-pill",
            textContent: connecting ? tr("status.connecting") : tr("status.disconnected"),
          }),
        ]),
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.relayUrl") }),
          relayInput,
        ]),
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.nickname") }),
          nickInput,
        ]),
        el("div", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.roomCode") }),
          el("div", { className: "wt-row" }, [roomInput, roomGenBtn]),
        ]),
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.passcode") }),
          passInput,
        ]),
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.serverToken") }),
          tokenInput,
        ]),
        el("button", {
          type: "button",
          className: "wt-btn wt-btn-primary",
          disabled: connecting ? "disabled" : null,
          textContent: connecting ? tr("btn.connecting") : tr("btn.connect"),
          onClick: () => {
            void connect();
          },
        }),
      ]);
      root.appendChild(connCard);
      container.textContent = "";
      container.appendChild(root);
      return;
    }

    // 2. Connected Room Header Card
    const roomBadge = el(
      "button",
      {
        type: "button",
        className: "wt-pill wt-pill-clickable",
        "data-tone": "live",
        title: state.roomCode,
        onClick: () => {
          if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
            void navigator.clipboard.writeText(state.roomCode).then(() => {
              if (ctx.ui && ctx.ui.showToast) {
                ctx.ui.showToast(tr("toast.copiedRoom", { room: state.roomCode }), "info");
              }
            }).catch(() => {});
          }
        },
      },
      [
        el("span", { className: "wt-dot", "data-tone": "live" }),
        el("span", { textContent: tr("status.connected", { room: state.roomCode }) }),
      ],
    );

    const statusCard = el("div", { className: "wt-card" }, [
      el("div", { className: "wt-row-between" }, [
        el("div", { className: "wt-row" }, [
          roomBadge,
          el("span", {
            className: "wt-pill",
            "data-tone": state.isHost ? "host" : undefined,
            textContent: state.isHost ? tr("status.host") : tr("status.guest"),
          }),
        ]),
        el("button", {
          type: "button",
          className: "wt-btn wt-btn-danger wt-btn-sm",
          textContent: tr("btn.leave"),
          onClick: () => {
            void disconnect(false);
          },
        }),
      ]),
      el("div", {
        className: "wt-telemetry",
        "data-wt-role": "rtt",
        textContent: tr("status.rtt", {
          rtt: Math.round(clockSync.getRttMs()),
          drift: state.lastDriftSec.toFixed(2),
        }),
      }),
    ]);
    root.appendChild(statusCard);

    // 3. Shared Video Card (Online 1-Click Broadcast + Local HTTP Range Share)
    const shareCard = el("div", { className: "wt-card" }, [
      el("h4", { className: "wt-title", textContent: tr("section.share") }),
    ]);

    if (state.isHost) {
      const currentOnline = getCurrentOnlineSource();
      if (currentOnline) {
        shareCard.appendChild(
          el("div", { className: "wt-online-banner" }, [
            el("div", { className: "wt-row-between" }, [
              el("span", { className: "wt-label", textContent: tr("share.onlineDetected") }),
              el("span", {
                className: "wt-pill",
                textContent: currentOnline.kind.toUpperCase(),
              }),
            ]),
            el("div", {
              className: "wt-online-title",
              title: currentOnline.url,
              textContent: currentOnline.title,
            }),
            el(
              "button",
              {
                type: "button",
                className: "wt-btn wt-btn-primary",
                onClick: () => {
                  void broadcastOnlineVideo(currentOnline.url, currentOnline.title, false);
                },
              },
              [
                el("span", { innerHTML: RADIO_SVG }),
                el("span", { textContent: tr("btn.broadcastOnline") }),
              ],
            ),
          ]),
        );
      }

      const onlineInput = el("input", {
        type: "text",
        className: "wt-input wt-input-mono",
        placeholder: tr("field.onlineUrlPlaceholder"),
        value: state.onlineUrlDraft,
        onInput: (e) => {
          state.onlineUrlDraft = e.target.value;
        },
      });
      const triggerOnlineBroadcast = () => {
        void broadcastOnlineVideo(onlineInput.value, "", true);
      };
      onlineInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          triggerOnlineBroadcast();
        }
      });

      shareCard.appendChild(
        el("label", { className: "wt-switch-row" }, [
          el("span", { textContent: tr("field.autoShareOnSwitch") }),
          el("input", {
            type: "checkbox",
            role: "switch",
            className: "wt-switch",
            checked: state.autoShareOnSwitch,
            onChange: (e) => {
              state.autoShareOnSwitch = Boolean(e.target.checked);
              void savePrefs();
              if (state.autoShareOnSwitch) {
                void maybeAutoShareCurrentMedia();
              }
              notifyUI();
            },
          }),
        ]),
      );

      shareCard.appendChild(
        el("div", { className: "wt-row" }, [
          onlineInput,
          el("button", {
            type: "button",
            className: currentOnline ? "wt-btn" : "wt-btn wt-btn-primary",
            textContent: tr("btn.broadcastOnlinePlay"),
            onClick: triggerOnlineBroadcast,
          }),
        ]),
      );

      const hasLocalFile = Boolean(
        state.telemetry.path && !/^https?:\/\//i.test(state.telemetry.path),
      );
      if (state.activeLive) {
        shareCard.appendChild(el("div", { className: "wt-divider" }));
        shareCard.appendChild(
          el("div", { className: "wt-row-between" }, [
            el("span", { className: "wt-live-pill" }, [
              el("span", { className: "wt-live-dot" }),
              el("span", { textContent: tr("live.badge") }),
            ]),
            el("span", {
              className: "wt-live-chip",
              textContent: tr("live.viewersCount", { count: state.activeLive.clients || 0 }),
            }),
          ]),
        );
        shareCard.appendChild(
          el("div", {
            className: "wt-online-title",
            title: state.activeLive.source_title,
            textContent: state.activeLive.source_title || state.activeLive.app_name,
          }),
        );
        shareCard.appendChild(
          el("div", { className: "wt-live-meta-row" }, [
            el("span", {
              className: "wt-live-chip",
              textContent: `${state.activeLive.width}x${state.activeLive.height} ${state.activeLive.fps}fps`,
            }),
            el("span", {
              className: "wt-live-chip",
              textContent: audioModeBadgeLabel(state.activeLive.audio_mode),
            }),
          ]),
        );
        shareCard.appendChild(
          el("div", { className: "wt-row" }, [
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              textContent: tr("live.rebroadcastBtn"),
              onClick: () => {
                void rebroadcastLiveUrl();
              },
            }),
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-danger",
              textContent: tr("live.stopBtn"),
              onClick: () => {
                void stopLiveCapture(false);
              },
            }),
          ]),
        );
      } else if (state.activeShare) {
        shareCard.appendChild(el("div", { className: "wt-divider" }));
        shareCard.appendChild(
          el("div", {
            className: "wt-muted",
            textContent: tr("share.active", {
              name: state.activeShare.filename || "media",
            }),
          }),
        );
        const urls = state.activeShare.allUrls || [];
        if (urls.length > 0) {
          shareCard.appendChild(
            el("span", {
              className: "wt-label",
              textContent: tr("share.interfaceLabel"),
            }),
          );
          const urlList = el("div", { className: "wt-list" });
          for (const url of urls) {
            const cls = classifyShareUrl(url);
            urlList.appendChild(
              el(
                "button",
                {
                  type: "button",
                  className: "wt-url-choice",
                  "data-selected": state.selectedShareUrl === url ? "true" : "false",
                  onClick: () => {
                    state.selectedShareUrl = url;
                    state.preferredShareHost = cls.host || "";
                    void savePrefs();
                    notifyUI();
                  },
                },
                [
                  el("span", {
                    className: "wt-label",
                    textContent: `${cls.label} (${cls.host})`,
                  }),
                  el("span", { className: "wt-url-text", textContent: url }),
                ],
              ),
            );
          }
          shareCard.appendChild(urlList);
        }
        shareCard.appendChild(
          el("div", { className: "wt-row" }, [
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              textContent: tr("btn.broadcastUrl"),
              onClick: () => {
                void broadcastSelectedShare();
              },
            }),
            el("button", {
              type: "button",
              className: "wt-btn",
              textContent: tr("btn.stopShare"),
              onClick: () => {
                void stopLocalShare();
              },
            }),
          ]),
        );
      } else if (hasLocalFile) {
        shareCard.appendChild(el("div", { className: "wt-divider" }));
        shareCard.appendChild(
          el("button", {
            type: "button",
            className: "wt-btn",
            textContent: tr("btn.shareCurrent"),
            onClick: () => {
              void startLocalShare();
            },
          }),
        );
      } else if (isDialog) {
        shareCard.appendChild(el("div", { className: "wt-divider" }));
        shareCard.appendChild(
          el("div", { className: "wt-row" }, [
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              textContent: tr("room.openLocalFile"),
              onClick: () => {
                void pickAndScreenLocalFile();
              },
            }),
            ctx.ui && typeof ctx.ui.openWorkspace === "function"
              ? el("button", {
                  type: "button",
                  className: "wt-btn",
                  textContent: tr("room.openWorkspace"),
                  onClick: () => {
                    ctx.ui.openWorkspace("watch-together-inspector");
                  },
                })
              : null,
          ]),
        );
      }
      if (!state.activeLive && ctx.capture) {
        shareCard.appendChild(el("div", { className: "wt-divider" }));
        shareCard.appendChild(
          el(
            "button",
            {
              type: "button",
              className: "wt-btn",
              onClick: () => {
                state.workspaceLiveOpen = true;
                state.workspaceUrlOpen = false;
                void refreshCaptureSources();
                if (ctx.ui && typeof ctx.ui.openWorkspace === "function") {
                  ctx.ui.openWorkspace("watch-together-inspector");
                }
                notifyUI();
              },
            },
            [
              el("span", { innerHTML: MONITOR_SVG }),
              el("span", { textContent: tr("room.shareScreen") }),
            ],
          ),
        );
      }
    } else {
      if (state.remoteStreamUrl) {
        const remoteIsLive = isLiveStreamUrl(state.remoteStreamUrl);
        shareCard.appendChild(
          el("div", { className: "wt-online-banner" }, [
            remoteIsLive
              ? el("span", { className: "wt-live-pill", style: "align-self:flex-start;" }, [
                  el("span", { className: "wt-live-dot" }),
                  el("span", { textContent: tr("live.badge") }),
                ])
              : null,
            el("div", {
              className: "wt-online-title",
              title: state.remoteStreamUrl,
              textContent: remoteIsLive
                ? tr("live.guestLiveBanner", {
                    title: state.remoteMediaTitle || state.remoteStreamUrl,
                  })
                : tr("share.remoteReady", {
                    title: state.remoteMediaTitle || state.remoteStreamUrl,
                  }),
            }),
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              textContent: remoteIsLive ? tr("live.guestJoinBtn") : tr("btn.loadShared"),
              onClick: () => {
                void loadSharedStream(state.remoteStreamUrl, state.remoteMediaTitle, true);
              },
            }),
          ]),
        );
      } else {
        shareCard.appendChild(
          el("div", { className: "wt-muted", textContent: tr("share.none") }),
        );
      }
      shareCard.appendChild(
        el("label", { className: "wt-switch-row" }, [
          el("span", { textContent: tr("field.autoLoad") }),
          el("input", {
            type: "checkbox",
            role: "switch",
            className: "wt-switch",
            checked: state.autoLoadStream,
            onChange: (e) => {
              state.autoLoadStream = Boolean(e.target.checked);
              void savePrefs();
            },
          }),
        ]),
      );
    }
    root.appendChild(shareCard);

    // 4. Members Card
    const membersCard = el("div", { className: "wt-card" }, [
      el("h4", {
        className: "wt-title",
        textContent: `${tr("section.members")} (${state.members.length})`,
      }),
    ]);

    if (state.members.length === 0) {
      membersCard.appendChild(
        el("div", { className: "wt-muted", textContent: tr("members.empty") }),
      );
    } else {
      const mList = el("div", { className: "wt-list" });
      for (const m of state.members) {
        const left = el("div", { className: "wt-row" }, [
          m.is_host
            ? el("span", { className: "wt-crown", innerHTML: CROWN_SVG })
            : null,
          el("span", {
            textContent:
              m.client_id === state.clientId
                ? tr("member.you", { name: m.nickname })
                : m.nickname,
          }),
        ]);
        const right =
          state.isHost && m.client_id !== state.clientId
            ? el("button", {
                type: "button",
                className: "wt-btn wt-btn-sm",
                textContent: tr("btn.makeHost"),
                onClick: () => {
                  const frame = encodeTransferHost(m.client_id);
                  if (frame) void wsSend(frame);
                },
              })
            : null;
        mList.appendChild(el("div", { className: "wt-member" }, [left, right]));
      }
      membersCard.appendChild(mList);
    }
    root.appendChild(membersCard);

    // 5. Chat & Collapsible Grouped Emoji Panel (Reactions + Chat Insert)
    const chatFeed = el("div", { className: "wt-chat-feed" });
    if (state.chat.length === 0) {
      chatFeed.appendChild(
        el("div", { className: "wt-muted", textContent: tr("chat.empty") }),
      );
    } else {
      for (const line of state.chat) {
        chatFeed.appendChild(
          el("div", { className: "wt-chat-line" }, [
            el("span", {
              className: "wt-chat-author",
              textContent: `${line.nickname}:`,
            }),
            el("span", { textContent: line.text }),
          ]),
        );
      }
    }

    const chatInput = el("input", {
      type: "text",
      className: "wt-input",
      placeholder: tr("chat.placeholder"),
      value: state.chatDraft,
      onInput: (e) => {
        state.chatDraft = e.target.value;
      },
    });

    const sendChatMsg = () => {
      const frame = encodeChat(chatInput.value);
      if (frame) {
        chatInput.value = "";
        state.chatDraft = "";
        void wsSend(frame);
      }
    };
    chatInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        sendChatMsg();
      }
    });

    const chatCard = el("div", { className: "wt-card" }, [
      el("div", { className: "wt-head" }, [
        el("h4", { className: "wt-title", textContent: tr("section.chat") }),
      ]),
      chatFeed,
      el("div", { className: "wt-row" }, [
        chatInput,
        el("button", {
          type: "button",
          className: "wt-btn wt-btn-primary",
          textContent: tr("btn.send"),
          onClick: sendChatMsg,
        }),
      ]),
    ]);
    root.appendChild(chatCard);

    container.textContent = "";
    container.appendChild(root);
    chatFeed.scrollTop = chatFeed.scrollHeight;
    restoreFocusedInput(container, savedFocus);
  }

  function renderSettings(container, theme) {
    const relayInput = el("input", {
      type: "text",
      className: "wt-input wt-input-mono",
      placeholder: DEFAULT_RELAY_PLACEHOLDER,
      value: state.relayUrl,
    });
    const tokenInput = el("input", {
      type: "password",
      className: "wt-input wt-input-mono",
      placeholder: tr("field.serverTokenPlaceholder"),
      value: state.serverToken,
    });
    const nickInput = el("input", {
      type: "text",
      className: "wt-input",
      value: state.nickname,
    });
    const autoCheck = el("input", {
      type: "checkbox",
      role: "switch",
      className: "wt-switch",
      checked: state.autoLoadStream,
    });

    const root = el(
      "div",
      {
        className: "wt-root",
        "data-surface": "settings",
        "data-theme": theme || "dark",
      },
      [
        el("div", { className: "wt-section" }, [
          el("h4", { className: "wt-title", textContent: tr("section.defaults") }),
          el("label", { className: "wt-field" }, [
            el("span", { className: "wt-label", textContent: tr("field.relayUrl") }),
            relayInput,
          ]),
          el("div", { className: "wt-grid-2" }, [
            el("label", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("field.nickname") }),
              nickInput,
            ]),
            el("label", { className: "wt-field" }, [
              el("span", { className: "wt-label", textContent: tr("field.serverToken") }),
              tokenInput,
            ]),
          ]),
          el("label", { className: "wt-switch-row" }, [
            el("span", { textContent: tr("field.autoLoad") }),
            autoCheck,
          ]),
          el("div", { className: "wt-row-between" }, [
            el("span", { className: "wt-telemetry", textContent: DEFAULT_RELAY_PLACEHOLDER }),
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              textContent: tr("btn.saveDefaults"),
              onClick: async () => {
                state.relayUrl = relayInput.value.trim() || DEFAULT_RELAY_PLACEHOLDER;
                state.serverToken = tokenInput.value;
                state.nickname = nickInput.value.trim() || "Viewer";
                state.autoLoadStream = Boolean(autoCheck.checked);
                await savePrefs();
                if (ctx.ui && ctx.ui.showToast) {
                  ctx.ui.showToast(tr("toast.defaultsSaved"), "success");
                }
                notifyUI();
              },
            }),
          ]),
        ]),
      ],
    );

    container.textContent = "";
    container.appendChild(root);
  }

  // Subscribe to telemetry for host change detection & guest drift tracking.
  const unsubTelemetry =
    ctx.mpv && typeof ctx.mpv.subscribeTelemetry === "function"
      ? ctx.mpv.subscribeTelemetry((raw) => {
          const prevPath = state.telemetry.path;
          const sample = readTelemetrySample(raw);
          state.telemetry = sample;
          if (state.status === "connected" && state.isHost) {
            if (prevPath !== sample.path) {
              notifyUI();
              if (sample.path) {
                void maybeAutoShareCurrentMedia();
              }
            }
            if (!state.activeLive && !isLiveStreamUrl(state.broadcastedStreamUrl)) {
              const change = syncGuard.detectLocalChange(sample, Date.now());
              if (change) {
                void wsSend(
                  encodeSync({
                    action: change.action,
                    position: change.position,
                    paused: change.paused,
                    rate: change.rate,
                    sentAtMs: Date.now(),
                    mediaTitle: sample.mediaTitle,
                    streamUrl:
                      state.broadcastedStreamUrl || state.selectedShareUrl || undefined,
                  }),
                );
              }
            }
          }
        })
      : null;

  // Register all 4 slots.
  ctx.ui.registerSlot("inspector-tab", {
    id: "watch-together-inspector",
    title: tr("title"),
    titleKey: "title",
    icon: "users",
    order: 20,
    mount(container, api) {
      let disposed = false;
      const paint = () => {
        if (disposed) return;
        const surface =
          api && typeof api.getSurface === "function" ? api.getSurface() : "inspector";
        const theme =
          api && typeof api.getTheme === "function" ? api.getTheme() : ctx.theme;
        renderInspector(container, surface, theme);
      };
      uiListeners.add(paint);
      const unsubUpdate =
        api && typeof api.onUpdate === "function" ? api.onUpdate(paint) : null;
      const initialSurface =
        api && typeof api.getSurface === "function" ? api.getSurface() : "inspector";
      if (initialSurface === "workspace" && state.status === "connected") {
        void refreshRecentHistory();
      }
      paint();
      return () => {
        disposed = true;
        uiListeners.delete(paint);
        if (typeof unsubUpdate === "function") unsubUpdate();
        container.textContent = "";
      };
    },
  });

  ctx.ui.registerSlot("empty-state-action", {
    id: "watch-together-empty",
    title: tr("title"),
    titleKey: "title",
    description: tr("empty.desc"),
    descriptionKey: "empty.desc",
    icon: "users",
    order: 20,
    onClick() {
      if (ctx.ui && typeof ctx.ui.openDrawerTab === "function") {
        ctx.ui.openDrawerTab("watch-together-inspector");
      }
    },
  });

  ctx.ui.registerSlot("hud-overlay", {
    id: "watch-together-overlay",
    title: tr("title"),
    order: 20,
    mount(container) {
      const stage = el("div", { className: "wt-overlay-stage" });
      container.textContent = "";
      container.appendChild(stage);
      overlayContainer = stage;
      return () => {
        if (overlayContainer === stage) overlayContainer = null;
        container.textContent = "";
      };
    },
  });

  ctx.ui.registerSlot("settings-tab", {
    id: "watch-together-settings",
    title: tr("title"),
    titleKey: "title",
    icon: "users",
    order: 20,
    mount(container, api) {
      let disposed = false;
      const paint = () => {
        if (disposed) return;
        const theme =
          api && typeof api.getTheme === "function" ? api.getTheme() : ctx.theme;
        renderSettings(container, theme);
      };
      uiListeners.add(paint);
      const unsubUpdate =
        api && typeof api.onUpdate === "function" ? api.onUpdate(paint) : null;
      paint();
      return () => {
        disposed = true;
        uiListeners.delete(paint);
        if (typeof unsubUpdate === "function") unsubUpdate();
        container.textContent = "";
      };
    },
  });

  const unsubLocale =
    typeof ctx.onLocaleChange === "function"
      ? ctx.onLocaleChange(() => {
          updateTraySummary();
          notifyUI();
        })
      : null;

  void loadPrefs();

  return () => {
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
    uiListeners.clear();
    if (typeof unsubTelemetry === "function") unsubTelemetry();
    if (typeof unsubLocale === "function") unsubLocale();
    void stopLocalShare();
    void stopLiveCapture(true);
    void disconnect(true);
    removeStyle();
  };
}
