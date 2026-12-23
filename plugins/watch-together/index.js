// LunaMPV first-party plugin: Watch Together (relay sync, HTTP Range share, chat, HUD reactions).

import {
  ClockSync,
  DEFAULT_RELAY_PLACEHOLDER,
  SyncGuard,
  VALID_REACTIONS,
  classifyShareUrl,
  computeDriftAction,
  decodeServerMessage,
  encodeChat,
  encodeJoin,
  encodePing,
  encodeReaction,
  encodeSetStream,
  encodeSync,
  encodeTransferHost,
  generateRoomCode,
  normalizeRoomCode,
  pickPreferredShareUrl,
  validateRelayUrl,
} from "./sync-engine.js";

const STYLE_ID = "luna-plugin-style-watch-together";
const STORAGE_KEY = "watch_together_prefs";

const REACTION_SVGS = Object.freeze({
  moon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M11.6 10.9A5.5 5.5 0 0 1 5.1 4.4a5.5 5.5 0 1 0 6.5 6.5Z"/></svg>',
  spark: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M8 1.5 9.7 6.3 14.5 8 9.7 9.7 8 14.5 6.3 9.7 1.5 8 6.3 6.3 8 1.5Z"/></svg>',
  laugh: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M5.5 9.2a2.8 2.8 0 0 0 5 0"/><path d="M5.5 6.2h1.2M9.3 6.2h1.2"/></svg>',
  wow: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="6"/><circle cx="8" cy="10" r="1.4" fill="currentColor"/><circle cx="5.8" cy="6.2" r="0.7" fill="currentColor"/><circle cx="10.2" cy="6.2" r="0.7" fill="currentColor"/></svg>',
  heart: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M8 13.7 2.8 8.7a3.3 3.3 0 0 1 4.7-4.6L8 4.6l.5-.5a3.3 3.3 0 0 1 4.7 4.6L8 13.7Z"/></svg>',
});

const CROWN_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M2 12.5h12l-1-7-3 2.5L8 3.5 6 8 3 5.5l-1 7Z"/></svg>';

const PLUGIN_CSS = `
.wt-root {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md, 12px);
  font-family: var(--font-body, -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: var(--text-body, 13.5px);
  line-height: var(--leading-body, 1.45);
  color: var(--color-cinema-text-primary, #f8fafc);
}
.wt-root[data-surface="settings"] {
  color: var(--color-dark-text-primary, #f1f5f9);
}
.wt-root[data-surface="settings"][data-theme="light"] {
  color: var(--color-light-text-primary, #0f172a);
}
.wt-section {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm, 8px);
  padding-bottom: var(--spacing-md, 12px);
  border-bottom: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
}
.wt-section:last-child {
  border-bottom: none;
  padding-bottom: 0;
}
.wt-root[data-surface="settings"] .wt-section {
  border-bottom-color: var(--color-dark-border, #263248);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-section {
  border-bottom-color: var(--color-light-border, #dce3ee);
}
.wt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.wt-title {
  margin: 0;
  font-size: var(--text-label, 12.5px);
  font-weight: 600;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-title {
  color: var(--color-light-text-secondary, #334155);
}
.wt-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.wt-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-label {
  color: var(--color-light-text-secondary, #334155);
}
.wt-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
  background: rgba(0, 0, 0, 0.28);
  color: var(--color-cinema-text-primary, #f8fafc);
  font-size: 12.5px;
}
.wt-input-mono {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 12px;
}
.wt-root[data-surface="settings"] .wt-input {
  background: var(--color-dark-canvas, #0c1018);
  border-color: var(--color-dark-border, #263248);
  color: var(--color-dark-text-primary, #f1f5f9);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-input {
  background: var(--color-light-surface, #ffffff);
  border-color: var(--color-light-border-strong, #c2cdde);
  color: var(--color-light-text-primary, #0f172a);
}
.wt-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.wt-row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.wt-btn {
  padding: 6px 10px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
  background: rgba(255, 255, 255, 0.06);
  color: var(--color-cinema-text-primary, #f8fafc);
  font-size: var(--text-label, 12.5px);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.wt-btn:hover {
  background: rgba(255, 255, 255, 0.12);
}
.wt-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.wt-btn-primary {
  background: var(--color-dark-accent, #8ab4f8);
  border-color: transparent;
  color: var(--color-dark-on-accent, #0b1220);
  font-weight: 600;
}
.wt-btn-primary:hover:not(:disabled) {
  background: var(--color-dark-accent-hover, #a8c7fa);
  color: var(--color-dark-on-accent, #0b1220);
}
.wt-btn-danger {
  background: rgba(248, 113, 113, 0.16);
  border-color: rgba(248, 113, 113, 0.4);
  color: var(--color-dark-danger, #f87171);
}
.wt-btn-danger:hover:not(:disabled) {
  background: rgba(248, 113, 113, 0.26);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-btn {
  background: var(--color-light-surface-subtle, #edf1f7);
  border-color: var(--color-light-border, #dce3ee);
  color: var(--color-light-text-primary, #0f172a);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-btn:hover:not(:disabled) {
  background: var(--color-light-surface-hover, #e4eaf3);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-btn-primary {
  background: var(--color-light-accent, #2563eb);
  border-color: transparent;
  color: var(--color-light-on-accent, #ffffff);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-btn-primary:hover:not(:disabled) {
  background: var(--color-light-accent-hover, #1d4ed8);
  color: var(--color-light-on-accent, #ffffff);
}
.wt-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-pill, 999px);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: rgba(255, 255, 255, 0.08);
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.wt-pill[data-tone="live"] {
  background: rgba(74, 222, 128, 0.16);
  color: var(--color-dark-success, #4ade80);
}
.wt-pill[data-tone="host"] {
  background: rgba(138, 180, 248, 0.18);
  color: var(--color-dark-accent, #8ab4f8);
}
.wt-telemetry {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--color-dark-text-muted, #94a3b8);
}
.wt-muted {
  font-size: 11.5px;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.wt-root[data-surface="settings"][data-theme="light"] .wt-muted {
  color: var(--color-light-text-muted, #475569);
}
.wt-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 150px;
  overflow-y: auto;
}
.wt-member {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px;
  border-radius: var(--radius-xs, 6px);
  background: rgba(255, 255, 255, 0.04);
  font-size: 12px;
}
.wt-crown {
  display: inline-flex;
  color: var(--color-dark-warning, #fbbf24);
}
.wt-url-choice {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-xs, 6px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.16));
  background: rgba(255, 255, 255, 0.04);
  color: var(--color-cinema-text-primary, #f8fafc);
  text-align: left;
  cursor: pointer;
}
.wt-url-choice[data-selected="true"] {
  border-color: var(--color-dark-accent, #8ab4f8);
  background: rgba(138, 180, 248, 0.14);
}
.wt-url-text {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-chat-feed {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 140px;
  overflow-y: auto;
  padding: 6px;
  border-radius: var(--radius-sm, 8px);
  background: rgba(12, 16, 24, 0.55);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.12));
}
.wt-chat-line {
  font-size: 12px;
  line-height: 1.35;
  word-break: break-word;
}
.wt-chat-author {
  font-weight: 600;
  color: var(--color-dark-accent, #8ab4f8);
  margin-right: 5px;
}
.wt-reactions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}
.wt-react-btn {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 6px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.16));
  background: rgba(255, 255, 255, 0.05);
  color: var(--color-cinema-text-primary, #f8fafc);
  cursor: pointer;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.wt-react-btn:hover {
  background: rgba(138, 180, 248, 0.2);
  transform: translateY(-1px);
}
.wt-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  cursor: pointer;
}
.wt-overlay-stage {
  position: relative;
  width: 100%;
  height: 100%;
  pointer-events: none;
  overflow: hidden;
}
.wt-bubble {
  position: absolute;
  bottom: 96px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-pill, 999px);
  background: var(--color-cinema-hud-bg, rgba(15, 20, 31, 0.64));
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.22));
  box-shadow: inset 0 1px 0 var(--color-cinema-specular, rgba(255, 255, 255, 0.16));
  color: var(--color-cinema-text-primary, #f8fafc);
  font-family: var(--font-label, -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: 12px;
  font-weight: 500;
  pointer-events: none;
  opacity: 0;
  transform: translate3d(0, 12px, 0) scale(0.94);
  animation: wt-float-up 2400ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
@keyframes wt-float-up {
  0% { opacity: 0; transform: translate3d(0, 14px, 0) scale(0.92); }
  14% { opacity: 1; transform: translate3d(0, 0px, 0) scale(1); }
  75% { opacity: 0.96; transform: translate3d(0, -110px, 0) scale(1); }
  100% { opacity: 0; transform: translate3d(0, -165px, 0) scale(0.96); }
}
@media (prefers-reduced-motion: reduce) {
  .wt-btn, .wt-react-btn { transition: none; }
  .wt-bubble {
    animation: none;
    opacity: 0.92;
    transform: translate3d(0, -32px, 0);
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
  const el = document.getElementById(STYLE_ID);
  if (el && el.parentNode) el.parentNode.removeChild(el);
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
  };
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
    autoLoadStream: false,
    status: "disconnected",
    connId: null,
    clientId: null,
    hostId: null,
    isHost: false,
    members: [],
    chat: [],
    chatDraft: "",
    lastDriftSec: 0,
    activeShare: null,
    selectedShareUrl: "",
    remoteStreamUrl: "",
    remoteMediaTitle: "",
    telemetry: readTelemetrySample(
      ctx.mpv && typeof ctx.mpv.getCachedTelemetry === "function"
        ? ctx.mpv.getCachedTelemetry()
        : null,
    ),
  };

  let pingTimer = null;
  let heartbeatTimer = null;
  let unsubWsMsg = null;
  let unsubWsClose = null;
  let overlayContainer = null;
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

  function updateTraySummary() {
    if (!ctx.ui || typeof ctx.ui.setTrayStatus !== "function") return;
    if (state.status === "connected") {
      const role = state.isHost ? tr("status.host") : tr("status.guest");
      ctx.ui.setTrayStatus({
        text: tr("tray.status", {
          plugin: tr("plugin.name"),
          room: tr("status.connected", { room: state.roomCode }),
          role,
          count: state.members.length,
        }),
        active: true,
      });
    } else {
      ctx.ui.setTrayStatus(null);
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
  }

  function spawnOverlayBubble(emoji, nickname) {
    if (!overlayContainer || typeof document === "undefined") return;
    const svg = REACTION_SVGS[emoji] || REACTION_SVGS.spark;
    const rightPct = 8 + Math.floor(Math.random() * 24);
    const bubble = el("div", { className: "wt-bubble" }, [
      el("span", { innerHTML: svg }),
      el("span", { textContent: nickname || tr(`reaction.${emoji}`) }),
    ]);
    bubble.style.right = `${rightPct}%`;
    overlayContainer.appendChild(bubble);

    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      if (bubble.parentNode) bubble.parentNode.removeChild(bubble);
    }, 2500);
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
    if (state.isHost || !ctx.mpv) return;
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

  async function loadSharedStream(streamUrl, mediaTitle) {
    if (!streamUrl || !ctx.mpv || typeof ctx.mpv.openUrl !== "function") return;
    await ctx.mpv.openUrl(streamUrl, {}, undefined, mediaTitle || undefined);
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(tr("share.loaded"), "success");
    }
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
          await applyRemotePlayback({
            position: msg.state.position,
            paused: msg.state.paused,
            rate: msg.state.rate,
            serverTsMs: msg.state.updated_at_ms,
          });
        }
        if (state.remoteStreamUrl && !state.isHost && state.autoLoadStream) {
          await loadSharedStream(state.remoteStreamUrl, state.remoteMediaTitle);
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
        notifyUI();
        break;
      }
      case "chat": {
        state.chat.push({
          fromId: msg.from_id || "",
          nickname: msg.nickname || "Peer",
          text: String(msg.text || ""),
          ts: msg.server_ts_ms || Date.now(),
        });
        if (state.chat.length > 80) state.chat.shift();
        notifyUI();
        break;
      }
      case "reaction": {
        if (VALID_REACTIONS.includes(msg.emoji)) {
          spawnOverlayBubble(msg.emoji, msg.nickname || "");
        }
        break;
      }
      case "stream_updated": {
        state.remoteStreamUrl = msg.stream_url || "";
        state.remoteMediaTitle = msg.media_title || "";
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
    state.lastDriftSec = 0;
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
    if (!silent && ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(tr("toast.left"), "info");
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
        if (state.status === "connected" && state.isHost && !state.telemetry.paused) {
          void wsSend(
            encodeSync({
              action: "state",
              position: state.telemetry.position,
              paused: state.telemetry.paused,
              rate: state.telemetry.rate,
              sentAtMs: Date.now(),
              mediaTitle: state.telemetry.mediaTitle,
              streamUrl: state.selectedShareUrl || undefined,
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

  async function startLocalShare() {
    const filePath = state.telemetry.path;
    if (!filePath || /^https?:\/\//i.test(filePath)) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("share.noFile"), "warning");
      }
      return;
    }
    if (!ctx.httpShare || typeof ctx.httpShare.start !== "function") return;
    try {
      if (state.activeShare && state.activeShare.share_id) {
        await ctx.httpShare.stop(state.activeShare.share_id);
      }
      const info = await ctx.httpShare.start(filePath);
      state.activeShare = info;
      const allUrls = Array.isArray(info.urls) ? [...info.urls] : [];
      if (info.local_url && !allUrls.includes(info.local_url)) {
        allUrls.push(info.local_url);
      }
      state.activeShare.allUrls = allUrls;
      state.selectedShareUrl = pickPreferredShareUrl(allUrls, "overlay");
      notifyUI();
      if (state.status === "connected" && state.isHost && state.selectedShareUrl) {
        await broadcastSelectedShare();
      }
    } catch (err) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(String((err && err.message) || err), "error");
      }
    }
  }

  async function stopLocalShare() {
    if (!state.activeShare) return;
    const shareId = state.activeShare.share_id || state.activeShare.shareId;
    state.activeShare = null;
    state.selectedShareUrl = "";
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

  function renderInspector(container) {
    const root = el("div", { className: "wt-root", "data-surface": "inspector" });
    const connected = state.status === "connected";
    const connecting = state.status === "connecting";

    // 1. Room Connection
    const statusPill = el("span", {
      className: "wt-pill",
      "data-tone": connected ? "live" : undefined,
      textContent: connected
        ? tr("status.connected", { room: state.roomCode })
        : connecting
          ? tr("status.connecting")
          : tr("status.disconnected"),
    });

    const connSection = el("div", { className: "wt-section" }, [
      el("div", { className: "wt-head" }, [
        el("h4", { className: "wt-title", textContent: tr("section.connection") }),
        statusPill,
      ]),
    ]);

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
        value: state.passcode,
        onInput: (e) => {
          state.passcode = e.target.value;
        },
      });
      const tokenInput = el("input", {
        type: "password",
        className: "wt-input wt-input-mono",
        value: state.serverToken,
        onInput: (e) => {
          state.serverToken = e.target.value;
        },
      });

      connSection.appendChild(
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.relayUrl") }),
          relayInput,
        ]),
      );
      connSection.appendChild(
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.nickname") }),
          nickInput,
        ]),
      );
      connSection.appendChild(
        el("div", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.roomCode") }),
          el("div", { className: "wt-row" }, [
            roomInput,
            el("button", {
              type: "button",
              className: "wt-btn",
              textContent: tr("btn.generate"),
              onClick: () => {
                state.roomCode = generateRoomCode(6);
                notifyUI();
              },
            }),
          ]),
        ]),
      );
      connSection.appendChild(
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.passcode") }),
          passInput,
        ]),
      );
      connSection.appendChild(
        el("label", { className: "wt-field" }, [
          el("span", { className: "wt-label", textContent: tr("field.serverToken") }),
          tokenInput,
        ]),
      );
      connSection.appendChild(
        el("button", {
          type: "button",
          className: "wt-btn wt-btn-primary",
          disabled: connecting ? "disabled" : null,
          textContent: connecting ? tr("btn.connecting") : tr("btn.connect"),
          onClick: () => {
            void connect();
          },
        }),
      );
    } else {
      connSection.appendChild(
        el("div", { className: "wt-row-between" }, [
          el("span", {
            className: "wt-pill",
            "data-tone": state.isHost ? "host" : undefined,
            textContent: state.isHost ? tr("status.host") : tr("status.guest"),
          }),
          el("span", {
            className: "wt-telemetry",
            textContent: tr("status.rtt", {
              rtt: Math.round(clockSync.getRttMs()),
              drift: state.lastDriftSec.toFixed(2),
            }),
          }),
        ]),
      );
      connSection.appendChild(
        el("button", {
          type: "button",
          className: "wt-btn wt-btn-danger",
          textContent: tr("btn.leave"),
          onClick: () => {
            void disconnect(false);
          },
        }),
      );
    }
    root.appendChild(connSection);

    // 2. Zero-Copy Local HTTP Range Media Share
    const shareSection = el("div", { className: "wt-section" }, [
      el("h4", { className: "wt-title", textContent: tr("section.share") }),
    ]);

    if (state.isHost || !connected) {
      if (!state.activeShare) {
        shareSection.appendChild(
          el("button", {
            type: "button",
            className: "wt-btn",
            textContent: tr("btn.shareCurrent"),
            onClick: () => {
              void startLocalShare();
            },
          }),
        );
      } else {
        shareSection.appendChild(
          el("div", {
            className: "wt-muted",
            textContent: tr("share.active", {
              name: state.activeShare.filename || "media",
            }),
          }),
        );
        const urls = state.activeShare.allUrls || [];
        if (urls.length > 0) {
          shareSection.appendChild(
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
          shareSection.appendChild(urlList);
        }
        shareSection.appendChild(
          el("div", { className: "wt-row" }, [
            el("button", {
              type: "button",
              className: "wt-btn wt-btn-primary",
              disabled: connected && state.isHost ? null : "disabled",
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
      }
    }

    if (connected && !state.isHost) {
      if (state.remoteStreamUrl) {
        shareSection.appendChild(
          el("div", {
            className: "wt-muted",
            textContent: tr("share.remoteReady", {
              title: state.remoteMediaTitle || state.remoteStreamUrl,
            }),
          }),
        );
        shareSection.appendChild(
          el("button", {
            type: "button",
            className: "wt-btn wt-btn-primary",
            textContent: tr("btn.loadShared"),
            onClick: () => {
              void loadSharedStream(state.remoteStreamUrl, state.remoteMediaTitle);
            },
          }),
        );
      } else {
        shareSection.appendChild(
          el("div", { className: "wt-muted", textContent: tr("share.none") }),
        );
      }
      shareSection.appendChild(
        el("label", { className: "wt-check" }, [
          el("input", {
            type: "checkbox",
            checked: state.autoLoadStream,
            onChange: (e) => {
              state.autoLoadStream = Boolean(e.target.checked);
              void savePrefs();
            },
          }),
          el("span", { textContent: tr("field.autoLoad") }),
        ]),
      );
    }
    root.appendChild(shareSection);

    // 3. Members
    const membersSection = el("div", { className: "wt-section" }, [
      el("h4", {
        className: "wt-title",
        textContent: `${tr("section.members")} (${state.members.length})`,
      }),
    ]);

    if (state.members.length === 0) {
      membersSection.appendChild(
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
                className: "wt-btn",
                textContent: tr("btn.makeHost"),
                onClick: () => {
                  const frame = encodeTransferHost(m.client_id);
                  if (frame) void wsSend(frame);
                },
              })
            : null;
        mList.appendChild(el("div", { className: "wt-member" }, [left, right]));
      }
      membersSection.appendChild(mList);
    }
    root.appendChild(membersSection);

    // 4. Chat & HUD Reactions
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
      disabled: connected ? null : "disabled",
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

    const reactionBar = el("div", { className: "wt-reactions" });
    for (const key of VALID_REACTIONS) {
      reactionBar.appendChild(
        el("button", {
          type: "button",
          className: "wt-react-btn",
          title: tr(`reaction.${key}`),
          disabled: connected ? null : "disabled",
          innerHTML: REACTION_SVGS[key],
          onClick: () => {
            const frame = encodeReaction(key);
            if (frame) void wsSend(frame);
          },
        }),
      );
    }

    const chatSection = el("div", { className: "wt-section" }, [
      el("h4", { className: "wt-title", textContent: tr("section.chat") }),
      reactionBar,
      chatFeed,
      el("div", { className: "wt-row" }, [
        chatInput,
        el("button", {
          type: "button",
          className: "wt-btn wt-btn-primary",
          disabled: connected ? null : "disabled",
          textContent: tr("btn.send"),
          onClick: sendChatMsg,
        }),
      ]),
    ]);
    root.appendChild(chatSection);

    container.textContent = "";
    container.appendChild(root);
    chatFeed.scrollTop = chatFeed.scrollHeight;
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
      value: state.serverToken,
    });
    const nickInput = el("input", {
      type: "text",
      className: "wt-input",
      value: state.nickname,
    });
    const autoCheck = el("input", {
      type: "checkbox",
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
          el("label", { className: "wt-field" }, [
            el("span", { className: "wt-label", textContent: tr("field.serverToken") }),
            tokenInput,
          ]),
          el("label", { className: "wt-field" }, [
            el("span", { className: "wt-label", textContent: tr("field.nickname") }),
            nickInput,
          ]),
          el("label", { className: "wt-check" }, [
            autoCheck,
            el("span", { textContent: tr("field.autoLoad") }),
          ]),
          el("div", { className: "wt-row-between" }, [
            el("span", { className: "wt-muted", textContent: DEFAULT_RELAY_PLACEHOLDER }),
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
          const sample = readTelemetrySample(raw);
          state.telemetry = sample;
          if (state.status === "connected" && state.isHost) {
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
                  streamUrl: state.selectedShareUrl || undefined,
                }),
              );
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
        if (!disposed) renderInspector(container);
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
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    uiListeners.clear();
    if (typeof unsubTelemetry === "function") unsubTelemetry();
    if (typeof unsubLocale === "function") unsubLocale();
    void stopLocalShare();
    void disconnect(true);
    removeStyle();
  };
}
