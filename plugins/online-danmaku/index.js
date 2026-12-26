// LunaMPV first-party plugin: Online Stream Resolver, 60fps Canvas Danmaku, and Bilibili QR Login.

import {
  clearCookiesFromKeychain,
  formatCookieHeader,
  generateBilibiliQr,
  loadCookiesFromKeychain,
  pollBilibiliQr,
  saveCookiesToKeychain,
  summarizeAuthState,
} from "./bilibili-auth.js";
import {
  DEFAULT_DANMAKU_CONFIG,
  DanmakuCanvasRenderer,
  DanmakuLayoutEngine,
  parseBilibiliXml,
} from "./danmaku-engine.js";
import { renderQrSvg } from "./qr-encoder.js";
import {
  DEFAULT_USER_AGENT,
  buildYtDlpArgs,
  fetchBilibiliCid,
  parseYtDlpJson,
  preferBilibiliOfficialCdns,
  resolveBilibiliViaApi,
  selectQualityTier,
  validateStreamUrl,
} from "./stream-resolver.js";

const STYLE_ID = "luna-plugin-style-online-danmaku";
const STORAGE_KEY = "online_danmaku_prefs";
const AREA_OPTIONS = [0.25, 0.5, 0.75, 1.0];

const PLAY_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M4.2 3.1a.9.9 0 0 1 1.35-.77l7.5 4.4a.9.9 0 0 1 0 1.54l-7.5 4.4A.9.9 0 0 1 4.2 11.9V3.1Z"/></svg>';

const PLUGIN_CSS = `
.od-root {
  --od-card-bg: rgba(255, 255, 255, 0.045);
  --od-card-border: rgba(226, 238, 255, 0.12);
  --od-input-bg: rgba(0, 0, 0, 0.28);
  --od-input-border: rgba(226, 238, 255, 0.16);
  --od-focus-ring: rgba(138, 180, 248, 0.24);
  --od-text: var(--color-cinema-text-primary, #f8fafc);
  --od-text-sub: var(--color-cinema-text-secondary, #cbd5e1);
  --od-text-muted: var(--color-dark-text-muted, #94a3b8);
  --od-accent: var(--color-dark-accent, #8ab4f8);
  --od-accent-hover: var(--color-dark-accent-hover, #a8c7fa);
  --od-on-accent: var(--color-dark-on-accent, #0b1220);
  --od-btn-bg: rgba(255, 255, 255, 0.07);
  --od-btn-hover: rgba(255, 255, 255, 0.13);
  --od-btn-border: rgba(226, 238, 255, 0.15);
  --od-track-bg: rgba(226, 238, 255, 0.18);
  --od-switch-off: rgba(148, 163, 184, 0.3);

  display: flex;
  flex-direction: column;
  gap: 12px;
  font-family: var(--font-body, -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: 13px;
  line-height: 1.45;
  color: var(--od-text);
}
.od-root[data-surface="settings"],
.od-root[data-surface="dialog"] {
  --od-card-bg: var(--color-dark-surface-elevated, #1a2233);
  --od-card-border: var(--color-dark-border, #263248);
  --od-input-bg: var(--color-dark-canvas, #0c1018);
  --od-input-border: var(--color-dark-border-strong, #364663);
  --od-text: var(--color-dark-text-primary, #f1f5f9);
  --od-text-sub: var(--color-dark-text-secondary, #cbd5e1);
  --od-text-muted: var(--color-dark-text-muted, #94a3b8);
  --od-btn-bg: rgba(255, 255, 255, 0.06);
  --od-btn-hover: rgba(255, 255, 255, 0.11);
  --od-btn-border: var(--color-dark-border, #263248);
  --od-track-bg: rgba(148, 163, 184, 0.25);
}
.od-root[data-surface="settings"][data-theme="light"],
.od-root[data-surface="dialog"][data-theme="light"],
.od-root[data-surface="inspector"][data-theme="light"] {
  --od-card-bg: rgba(15, 23, 42, 0.035);
  --od-card-border: rgba(15, 23, 42, 0.11);
  --od-input-bg: rgba(255, 255, 255, 0.92);
  --od-input-border: rgba(15, 23, 42, 0.16);
  --od-focus-ring: rgba(37, 99, 235, 0.15);
  --od-text: var(--color-light-text-primary, #0f172a);
  --od-text-sub: var(--color-light-text-secondary, #334155);
  --od-text-muted: var(--color-light-text-muted, #475569);
  --od-accent: var(--color-light-accent, #2563eb);
  --od-accent-hover: var(--color-light-accent-hover, #1d4ed8);
  --od-on-accent: var(--color-light-on-accent, #ffffff);
  --od-btn-bg: rgba(255, 255, 255, 0.92);
  --od-btn-hover: var(--color-light-surface-subtle, #edf1f7);
  --od-btn-border: rgba(15, 23, 42, 0.12);
  --od-track-bg: #cbd5e1;
  --od-switch-off: rgba(148, 163, 184, 0.44);
}
.od-root[data-surface="settings"][data-theme="light"],
.od-root[data-surface="dialog"][data-theme="light"] {
  --od-card-bg: var(--color-light-canvas, #f4f6fa);
  --od-card-border: var(--color-light-border, #dce3ee);
  --od-input-bg: var(--color-light-surface, #ffffff);
  --od-input-border: var(--color-light-border-strong, #c2cdde);
  --od-btn-bg: var(--color-light-surface, #ffffff);
  --od-btn-border: var(--color-light-border, #dce3ee);
}

.od-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 13px 14px;
  border-radius: 12px;
  background: var(--od-card-bg);
  border: 1px solid var(--od-card-border);
}
.od-root[data-surface="inspector"] .od-card {
  padding: 11px 12px;
  gap: 9px;
}
.od-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.od-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.od-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--od-text-sub);
}
.od-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--od-text-sub);
}
.od-muted {
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--od-text-muted);
}
.od-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.od-grid-2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px 14px;
}
.od-divider {
  height: 1px;
  background: var(--od-card-border);
  margin: 2px 0;
}

.od-input,
.od-textarea {
  width: 100%;
  box-sizing: border-box;
  border-radius: 9px;
  border: 1px solid var(--od-input-border);
  background: var(--od-input-bg);
  color: var(--od-text);
  font-size: 13px;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.od-input {
  height: 36px;
  padding: 0 11px;
}
.od-input-hero {
  height: 40px;
  padding: 0 12px;
  border-radius: 10px;
  font-size: 12.5px;
}
.od-root[data-surface="inspector"] .od-input {
  height: 32px;
  padding: 0 9px;
  border-radius: 8px;
  font-size: 12.5px;
}
.od-textarea {
  min-height: 54px;
  padding: 8px 10px;
  resize: vertical;
  font-size: 12px;
  font-family: var(--font-body, -apple-system, BlinkMacSystemFont, sans-serif);
}
.od-input::placeholder,
.od-textarea::placeholder {
  color: var(--od-text-muted);
  opacity: 0.72;
}
.od-input:focus,
.od-textarea:focus {
  outline: none;
  border-color: var(--od-accent);
  box-shadow: 0 0 0 3px var(--od-focus-ring);
}
.od-input-mono {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 12px;
}

.od-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.od-row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.od-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border-radius: 9px;
  border: 1px solid var(--od-btn-border);
  background: var(--od-btn-bg);
  color: var(--od-text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, transform 120ms ease, opacity 140ms ease;
}
.od-root[data-surface="inspector"] .od-btn {
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 12px;
}
.od-btn-sm {
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  font-size: 11.5px;
}
.od-btn-hero {
  height: 40px;
  padding: 0 16px;
  border-radius: 10px;
  font-size: 13px;
}
.od-btn:hover:not(:disabled) {
  background: var(--od-btn-hover);
}
.od-btn:active:not(:disabled) {
  transform: scale(0.985);
}
.od-btn:focus-visible {
  outline: 2px solid var(--od-accent);
  outline-offset: 2px;
}
.od-btn:disabled {
  opacity: 0.48;
  cursor: default;
}
.od-btn-primary {
  background: var(--od-accent);
  border-color: transparent;
  color: var(--od-on-accent);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12);
}
.od-btn-primary:hover:not(:disabled) {
  background: var(--od-accent-hover);
  color: var(--od-on-accent);
}
.od-btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--od-text-muted);
}
.od-btn-ghost:hover:not(:disabled) {
  background: var(--od-btn-hover);
  color: var(--od-text);
}

/* Custom accessible toggle switch */
.od-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
  user-select: none;
}
.od-switch {
  -webkit-appearance: none;
  appearance: none;
  position: relative;
  width: 34px;
  height: 20px;
  border-radius: 999px;
  background: var(--od-switch-off);
  border: none;
  cursor: pointer;
  flex-shrink: 0;
  margin: 0;
  transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
}
.od-switch::after {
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
.od-switch:checked {
  background: var(--od-accent);
}
.od-switch:checked::after {
  transform: translateX(14px);
}
.od-switch:focus-visible {
  outline: 2px solid var(--od-accent);
  outline-offset: 2px;
}

/* Custom slim hairline slider matching LunaMPV design tokens */
.od-slider {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 4px;
  margin: 6px 0;
  border-radius: 999px;
  background: linear-gradient(
    to right,
    var(--od-accent) 0%,
    var(--od-accent) var(--pct, 50%),
    var(--od-track-bg) var(--pct, 50%),
    var(--od-track-bg) 100%
  );
  cursor: pointer;
}
.od-slider:focus-visible {
  outline: 2px solid var(--od-accent);
  outline-offset: 4px;
}
.od-slider::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: 999px;
  background: transparent;
}
.od-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 14px;
  height: 14px;
  margin-top: -5px;
  border-radius: 999px;
  background: #ffffff;
  border: 1.5px solid var(--od-accent);
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.22);
  transition: transform 120ms ease;
}
.od-slider::-webkit-slider-thumb:hover {
  transform: scale(1.1);
}
.od-slider::-moz-range-track {
  height: 4px;
  border-radius: 999px;
  background: transparent;
}
.od-slider::-moz-range-thumb {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: #ffffff;
  border: 1.5px solid var(--od-accent);
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.22);
}

/* Accessible collapsible disclosure per Modern Web Guidance */
.od-disclosure {
  border-top: 1px solid var(--od-card-border);
  padding-top: 8px;
}
.od-disclosure > summary {
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--od-text-muted);
  cursor: pointer;
  user-select: none;
}
.od-disclosure > summary::-webkit-details-marker {
  display: none;
}
.od-disclosure > summary:hover {
  color: var(--od-text);
}
.od-disclosure > summary::before {
  content: "";
  width: 6px;
  height: 6px;
  border-right: 1.6px solid currentColor;
  border-bottom: 1.6px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 160ms ease;
  margin-right: 2px;
  flex-shrink: 0;
}
.od-disclosure[open] > summary::before {
  transform: rotate(45deg);
}
.od-disclosure-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 10px;
}

.od-tiers {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.od-tier-btn {
  padding: 4px 9px;
  border-radius: 7px;
  border: 1px solid var(--od-btn-border);
  background: var(--od-btn-bg);
  color: var(--od-text);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.od-tier-btn[data-active="true"] {
  background: var(--od-accent);
  color: var(--od-on-accent);
  border-color: transparent;
}

.od-seg {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 3px;
  padding: 3px;
  border-radius: 9px;
  background: var(--od-input-bg);
  border: 1px solid var(--od-card-border);
}
.od-seg-btn {
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--od-text-muted);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.od-seg-btn[data-active="true"] {
  background: var(--od-accent);
  color: var(--od-on-accent);
  font-weight: 600;
}

.od-tnum {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--od-text-muted);
}
.od-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: rgba(255, 255, 255, 0.08);
  color: var(--od-text-sub);
}
.od-root[data-theme="light"] .od-pill {
  background: var(--color-light-surface-hover, #e4eaf3);
  color: var(--color-light-text-secondary, #334155);
}
.od-pill[data-tone="ok"] {
  background: rgba(74, 222, 128, 0.16);
  color: var(--color-dark-success, #4ade80);
}
.od-root[data-theme="light"] .od-pill[data-tone="ok"] {
  background: rgba(21, 128, 61, 0.12);
  color: var(--color-light-success, #15803d);
}
.od-dot-ok {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
}
.od-qr-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
  padding: 12px;
  border-radius: 10px;
  background: var(--od-input-bg);
  border: 1px solid var(--od-card-border);
}
.od-qr-frame {
  padding: 8px;
  border-radius: 8px;
  background: #ffffff;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.08);
  line-height: 0;
}
.od-canvas-host {
  position: relative;
  width: 100%;
  height: 100%;
  pointer-events: none;
  overflow: hidden;
}
.od-canvas {
  display: block;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
@media (prefers-reduced-motion: reduce) {
  .od-btn, .od-switch, .od-switch::after, .od-slider::-webkit-slider-thumb, .od-disclosure > summary::before {
    transition: none;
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

function sliderPercent(value, min, max) {
  const pct = ((Number(value) - Number(min)) / (Number(max) - Number(min))) * 100;
  return `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
}

export function activate(ctx) {
  injectStyle();
  const tr = makeTranslator(ctx);
  const engine = new DanmakuLayoutEngine({ config: DEFAULT_DANMAKU_CONFIG });

  const state = {
    inputUrl: "",
    resolving: false,
    resolved: null,
    selectedTierId: "auto",
    preferredTierId: "auto",
    cidInput: "",
    danmakuCount: 0,
    dialogDanmakuExpanded: false,
    config: { ...DEFAULT_DANMAKU_CONFIG },
    authSummary: { loggedIn: false, userIdMasked: "" },
    qrSession: null, // { svg, qrcodeKey, status, errorMsg }
  };

  let renderer = null;
  let resizeObserver = null;
  let qrPollTimer = null;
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

  function syncTrayStatus() {
    if (!ctx.ui || typeof ctx.ui.setTrayStatus !== "function") return;
    if (state.config.enabled && state.danmakuCount > 0) {
      ctx.ui.setTrayStatus({
        text: tr("tray.status", {
          plugin: tr("plugin.name"),
          count: state.danmakuCount,
        }),
        active: true,
      });
    } else {
      ctx.ui.setTrayStatus(null);
    }
  }

  function syncToolbarBadge() {
    const on = Boolean(state.config.enabled);
    if (ctx.ui && typeof ctx.ui.updateSlot === "function") {
      ctx.ui.updateSlot("online-danmaku-toolbar", {
        badge: on && state.danmakuCount > 0 ? String(state.danmakuCount) : undefined,
        active: on,
        title: on ? tr("toolbar.on") : tr("toolbar.off"),
      });
    }
    syncTrayStatus();
  }

  function stopQrPolling() {
    if (qrPollTimer !== null) {
      clearInterval(qrPollTimer);
      qrPollTimer = null;
    }
  }

  async function loadPrefsAndAuth() {
    if (ctx.storage && typeof ctx.storage.get === "function") {
      try {
        const saved = await ctx.storage.get(STORAGE_KEY);
        if (saved && typeof saved === "object") {
          state.config = { ...DEFAULT_DANMAKU_CONFIG, ...saved };
          engine.setConfig(state.config);
        }
      } catch {
        // Use defaults.
      }
    }
    if (ctx.keychain && typeof ctx.keychain.get === "function") {
      const cookies = await loadCookiesFromKeychain(ctx.keychain);
      state.authSummary = summarizeAuthState(cookies);
    }
    syncToolbarBadge();
    notifyUI();
  }

  async function saveDanmakuConfig(shouldNotify = true) {
    engine.setConfig(state.config);
    state.danmakuCount = engine.getTotalCount();
    if (renderer) renderer.refreshLoop();
    syncToolbarBadge();
    if (ctx.storage && typeof ctx.storage.set === "function") {
      try {
        await ctx.storage.set(STORAGE_KEY, state.config);
      } catch {
        // Ignore storage write error.
      }
    }
    if (shouldNotify) notifyUI();
  }

  async function loadBilibiliDanmakuByCid(cid) {
    const cleanCid = String(cid || "").trim();
    if (!/^\d+$/.test(cleanCid) || !ctx.httpFetch || !ctx.httpFetch.request) {
      return;
    }
    try {
      const resp = await ctx.httpFetch.request({
        url: `https://comment.bilibili.com/${cleanCid}.xml`,
        method: "GET",
        headers: {
          Referer: "https://www.bilibili.com/",
          "User-Agent": DEFAULT_USER_AGENT,
        },
      });
      const xml = resp && (resp.body_text || resp.bodyText || "");
      const parsed = parseBilibiliXml(xml);
      engine.setItems(parsed);
      state.danmakuCount = engine.getTotalCount();
      if (renderer) renderer.refreshLoop();
      syncToolbarBadge();
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(
          tr("toast.danmakuFetched", { count: state.danmakuCount }),
          "success",
        );
      }
      notifyUI();
    } catch (err) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(
          tr("toast.danmakuError", {
            msg: String((err && err.message) || err),
          }),
          "warning",
        );
      }
    }
  }

  function loadDanmakuXmlText(xmlText) {
    const parsed = parseBilibiliXml(xmlText);
    engine.setItems(parsed);
    state.danmakuCount = engine.getTotalCount();
    if (renderer) renderer.refreshLoop();
    syncToolbarBadge();
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(
        tr("toast.danmakuFetched", { count: state.danmakuCount }),
        "success",
      );
    }
    notifyUI();
  }

  async function playResolvedTier(tier, userChosen = false, startTime = undefined) {
    if (!tier || !ctx.mpv || typeof ctx.mpv.openUrl !== "function") return;
    state.selectedTierId = tier.id;
    if (userChosen) {
      state.preferredTierId = tier.id;
    }
    const title = state.resolved ? state.resolved.title : undefined;
    const sourceUrl = state.resolved ? state.resolved.webpageUrl : undefined;
    const openOpts = {};
    if (sourceUrl) openOpts.sourceUrl = sourceUrl;
    if (typeof startTime === "number" && Number.isFinite(startTime) && startTime > 0) {
      openOpts.startTime = startTime;
    }
    await ctx.mpv.openUrl(
      tier.videoUrl,
      tier.headers || {},
      tier.audioUrl || undefined,
      title,
      Object.keys(openOpts).length > 0 ? openOpts : undefined,
    );
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(
        tr("toast.resolved", { title: title || "Stream", tier: tier.label }),
        "success",
      );
    }
    notifyUI();
  }

  async function resolveAndPlay(options = {}) {
    if (state.resolving) return;
    const targetInput =
      typeof options.urlOverride === "string" && options.urlOverride.trim()
        ? options.urlOverride.trim()
        : state.inputUrl;
    if (typeof options.urlOverride === "string" && options.urlOverride.trim()) {
      state.inputUrl = options.urlOverride.trim();
    }
    const check = validateStreamUrl(targetInput);
    if (!check.ok) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("toast.invalidUrl"), "warning");
      }
      return;
    }

    state.resolving = true;
    notifyUI();

    try {
      let cookieHeader = "";
      if (check.kind === "bilibili" && ctx.keychain) {
        const cookies = await loadCookiesFromKeychain(ctx.keychain);
        cookieHeader = formatCookieHeader(cookies);
      }

      let resolved = null;
      if (check.kind === "bilibili" && cookieHeader && ctx.httpFetch) {
        try {
          resolved = await resolveBilibiliViaApi(ctx.httpFetch, check.url, cookieHeader);
        } catch {
          resolved = null;
        }
      }

      if (!resolved || resolved.tiers.length === 0) {
        const args = buildYtDlpArgs(check.url, { cookieHeader });
        const res = await ctx.subprocess.run("yt-dlp", args, 45000);
        const exitCode =
          res && res.exit_code !== undefined ? res.exit_code : res ? res.code : 1;
        if (exitCode !== 0 || !res.stdout) {
          throw new Error(
            (res && res.stderr ? res.stderr.trim().slice(0, 180) : "") ||
              `yt-dlp exited with code ${exitCode}`,
          );
        }

        resolved = parseYtDlpJson(res.stdout, check.url);
        if (resolved.sourceKind === "bilibili" && !resolved.cid && resolved.bvid && ctx.httpFetch) {
          try {
            resolved.cid = await fetchBilibiliCid(
              ctx.httpFetch,
              resolved.bvid,
              resolved.page,
              cookieHeader,
            );
          } catch {
            // Non-fatal: user can still play video without auto danmaku.
          }
        }
        if (resolved.sourceKind === "bilibili" && resolved.bvid && resolved.cid && ctx.httpFetch) {
          try {
            resolved = await preferBilibiliOfficialCdns(ctx.httpFetch, resolved, cookieHeader);
          } catch {
            // Non-fatal: fall back to yt-dlp returned stream URLs.
          }
        }
      }

      state.resolved = resolved;
      if (resolved.cid) state.cidInput = resolved.cid;

      const tier = selectQualityTier(resolved, state.preferredTierId);
      if (!tier) {
        throw new Error("No playable stream formats returned");
      }

      await playResolvedTier(tier, false, options.startTime);
      if (resolved.cid) {
        void loadBilibiliDanmakuByCid(resolved.cid);
      }
    } catch (err) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(
          tr("toast.resolveError", {
            msg: String((err && err.message) || err),
          }),
          "error",
        );
      }
    } finally {
      state.resolving = false;
      notifyUI();
    }
  }

  async function startQrLogin() {
    if (!ctx.httpFetch || !ctx.keychain) return;
    stopQrPolling();
    try {
      const qr = await generateBilibiliQr(ctx.httpFetch);
      state.qrSession = {
        qrcodeKey: qr.qrcodeKey,
        svg: renderQrSvg(qr.url, { sizePx: 164 }),
        status: "waiting",
        errorMsg: "",
      };
      notifyUI();

      qrPollTimer = setInterval(async () => {
        if (!state.qrSession) {
          stopQrPolling();
          return;
        }
        try {
          const result = await pollBilibiliQr(
            ctx.httpFetch,
            state.qrSession.qrcodeKey,
          );
          if (!state.qrSession) return;
          state.qrSession.status = result.status;

          if (result.status === "confirmed" && result.cookies) {
            stopQrPolling();
            state.authSummary = await saveCookiesToKeychain(
              ctx.keychain,
              result.cookies,
            );
            state.qrSession = null;
            if (ctx.ui && ctx.ui.showToast) {
              ctx.ui.showToast(tr("qr.confirmed"), "success");
            }
          } else if (result.status === "expired" || result.status === "error") {
            stopQrPolling();
            state.qrSession.errorMsg = result.message || "";
          }
          notifyUI();
        } catch (err) {
          stopQrPolling();
          if (state.qrSession) {
            state.qrSession.status = "error";
            state.qrSession.errorMsg = String((err && err.message) || err);
          }
          notifyUI();
        }
      }, 2500);
    } catch (err) {
      state.qrSession = {
        qrcodeKey: "",
        svg: "",
        status: "error",
        errorMsg: String((err && err.message) || err),
      };
      notifyUI();
    }
  }

  async function logoutBilibili() {
    stopQrPolling();
    state.qrSession = null;
    if (ctx.keychain && typeof ctx.keychain.delete === "function") {
      await clearCookiesFromKeychain(ctx.keychain);
    }
    state.authSummary = { loggedIn: false, userIdMasked: "" };
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(tr("toast.loggedOut"), "info");
    }
    notifyUI();
  }

  function makeSliderField({ label, min, max, step, value, formatValue, onUpdate }) {
    const valEl = el("span", {
      className: "od-tnum",
      textContent: formatValue(value),
    });
    const slider = el("input", {
      type: "range",
      className: "od-slider",
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(value),
      onInput: (e) => {
        const nextVal = Number(e.target.value);
        valEl.textContent = formatValue(nextVal);
        slider.style.setProperty("--pct", sliderPercent(nextVal, min, max));
        onUpdate(nextVal, false);
      },
      onChange: (e) => {
        const nextVal = Number(e.target.value);
        valEl.textContent = formatValue(nextVal);
        slider.style.setProperty("--pct", sliderPercent(nextVal, min, max));
        onUpdate(nextVal, true);
      },
    });
    slider.style.setProperty("--pct", sliderPercent(value, min, max));

    return el("label", { className: "od-field" }, [
      el("div", { className: "od-row-between" }, [
        el("span", { className: "od-label", textContent: label }),
        valEl,
      ]),
      slider,
    ]);
  }

  function renderAuthCard(compact = false) {
    const card = el("div", { className: compact ? "od-card" : "od-section" });

    if (state.authSummary.loggedIn) {
      card.appendChild(
        el("div", { className: "od-row-between" }, [
          el("div", { className: "od-row" }, [
            el("h4", { className: "od-title", textContent: tr("section.account") }),
            el("span", { className: "od-pill", "data-tone": "ok" }, [
              el("span", { className: "od-dot-ok" }),
              el("span", {
                textContent: tr("status.loggedIn", {
                  uid: state.authSummary.userIdMasked,
                }),
              }),
            ]),
          ]),
          el("button", {
            type: "button",
            className: "od-btn od-btn-ghost od-btn-sm",
            textContent: tr("btn.logout"),
            onClick: () => {
              void logoutBilibili();
            },
          }),
        ]),
      );
      return card;
    }

    if (state.qrSession) {
      card.appendChild(
        el("div", { className: "od-head" }, [
          el("h4", { className: "od-title", textContent: tr("section.account") }),
        ]),
      );
      const qrBox = el("div", { className: "od-qr-box" });
      if (state.qrSession.svg) {
        qrBox.appendChild(
          el("div", {
            className: "od-qr-frame",
            innerHTML: state.qrSession.svg,
          }),
        );
      }
      const statusText =
        state.qrSession.status === "scanned"
          ? tr("qr.scanned")
          : state.qrSession.status === "expired"
            ? tr("qr.expired")
            : state.qrSession.status === "error"
              ? tr("qr.error", { msg: state.qrSession.errorMsg || "unknown" })
              : tr("qr.waiting");
      qrBox.appendChild(
        el("div", { className: "od-muted", textContent: statusText }),
      );
      qrBox.appendChild(
        el("div", { className: "od-row" }, [
          el("button", {
            type: "button",
            className: "od-btn od-btn-primary od-btn-sm",
            textContent: tr("btn.qrRefresh"),
            onClick: () => {
              void startQrLogin();
            },
          }),
          el("button", {
            type: "button",
            className: "od-btn od-btn-sm",
            textContent: tr("btn.qrCancel"),
            onClick: () => {
              stopQrPolling();
              state.qrSession = null;
              notifyUI();
            },
          }),
        ]),
      );
      card.appendChild(qrBox);
      return card;
    }

    card.appendChild(
      el("div", { className: "od-row-between" }, [
        el("div", { className: "od-field", style: "gap: 2px;" }, [
          el("h4", { className: "od-title", textContent: tr("section.account") }),
          el("span", { className: "od-muted", textContent: tr("status.loggedOut") }),
        ]),
        el("button", {
          type: "button",
          className: "od-btn od-btn-sm",
          textContent: tr("btn.qrStart"),
          onClick: () => {
            void startQrLogin();
          },
        }),
      ]),
    );
    return card;
  }

  function renderDanmakuControls(isDialog) {
    const fileInput = el("input", {
      type: "file",
      accept: ".xml,text/xml,application/xml",
      style: "display:none",
    });
    fileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") {
          loadDanmakuXmlText(reader.result);
        }
      };
      reader.readAsText(file);
    });

    const cidInput = el("input", {
      type: "text",
      className: "od-input od-input-mono",
      placeholder: tr("field.cid"),
      value: state.cidInput,
      onInput: (e) => {
        state.cidInput = e.target.value;
      },
    });

    const areaSeg = el("div", { className: "od-seg" });
    for (const ratio of AREA_OPTIONS) {
      areaSeg.appendChild(
        el("button", {
          type: "button",
          className: "od-seg-btn",
          "data-active": Math.abs(state.config.areaRatio - ratio) < 0.01 ? "true" : "false",
          textContent: `${Math.round(ratio * 100)}%`,
          onClick: () => {
            state.config.areaRatio = ratio;
            void saveDanmakuConfig(true);
          },
        }),
      );
    }

    const opacitySlider = makeSliderField({
      label: tr("field.opacity"),
      min: 0.15,
      max: 1,
      step: 0.05,
      value: state.config.opacity,
      formatValue: (v) => `${Math.round(v * 100)}%`,
      onUpdate: (v, commit) => {
        state.config.opacity = v;
        if (commit) void saveDanmakuConfig(false);
        else engine.setConfig(state.config);
      },
    });

    const fontSlider = makeSliderField({
      label: tr("field.fontSize"),
      min: 14,
      max: 40,
      step: 1,
      value: state.config.fontSize,
      formatValue: (v) => `${v}px`,
      onUpdate: (v, commit) => {
        state.config.fontSize = v;
        if (commit) void saveDanmakuConfig(false);
        else engine.setConfig(state.config);
      },
    });

    const speedSlider = makeSliderField({
      label: tr("field.speed"),
      min: 0.5,
      max: 2.0,
      step: 0.1,
      value: state.config.speed,
      formatValue: (v) => `${Number(v).toFixed(1)}x`,
      onUpdate: (v, commit) => {
        state.config.speed = v;
        if (commit) void saveDanmakuConfig(false);
        else engine.setConfig(state.config);
      },
    });

    const densitySlider = makeSliderField({
      label: tr("field.density"),
      min: 10,
      max: 180,
      step: 10,
      value: state.config.maxDensity,
      formatValue: (v) => String(v),
      onUpdate: (v, commit) => {
        state.config.maxDensity = v;
        if (commit) void saveDanmakuConfig(false);
        else engine.setConfig(state.config);
      },
    });

    const slidersContainer = isDialog
      ? el("div", { className: "od-grid-2" }, [
          opacitySlider,
          fontSlider,
          speedSlider,
          densitySlider,
        ])
      : el("div", { className: "od-section" }, [
          opacitySlider,
          fontSlider,
          speedSlider,
          densitySlider,
        ]);

    const manualRow = el("div", { className: "od-row" }, [
      cidInput,
      el("button", {
        type: "button",
        className: "od-btn",
        textContent: tr("btn.fetchDanmaku"),
        onClick: () => {
          void loadBilibiliDanmakuByCid(state.cidInput);
        },
      }),
      fileInput,
      el("button", {
        type: "button",
        className: "od-btn",
        textContent: tr("btn.loadXml"),
        onClick: () => fileInput.click(),
      }),
      state.danmakuCount > 0
        ? el("button", {
            type: "button",
            className: "od-btn od-btn-ghost",
            textContent: tr("btn.clearDanmaku"),
            onClick: () => {
              engine.setItems([]);
              state.danmakuCount = 0;
              if (renderer) renderer.clearCanvas();
              syncToolbarBadge();
              notifyUI();
            },
          })
        : null,
    ]);

    const areaField = el("div", { className: "od-field" }, [
      el("span", { className: "od-label", textContent: tr("field.area") }),
      areaSeg,
    ]);

    const blocklistField = el("label", { className: "od-field" }, [
      el("span", { className: "od-label", textContent: tr("field.blocklist") }),
      el("textarea", {
        className: "od-textarea",
        placeholder: tr("field.blocklistPlaceholder"),
        value: state.config.blocklistText,
        onChange: (e) => {
          state.config.blocklistText = e.target.value;
          void saveDanmakuConfig(false);
        },
      }),
    ]);

    return [slidersContainer, areaField, manualRow, blocklistField];
  }

  function renderInspector(container, surface = "inspector", theme = "dark") {
    const isDialog = surface === "dialog";
    const root = el("div", {
      className: "od-root",
      "data-surface": isDialog ? "dialog" : "inspector",
      "data-theme": theme || "dark",
    });

    // 1. Stream Launcher Card (Hero Focal Point)
    const urlInput = el("input", {
      id: "od-stream-url-input",
      type: "text",
      className: isDialog ? "od-input od-input-hero od-input-mono" : "od-input od-input-mono",
      placeholder: tr("field.urlPlaceholder"),
      value: state.inputUrl,
      onInput: (e) => {
        state.inputUrl = e.target.value;
      },
    });
    urlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void resolveAndPlay();
      }
    });

    const resolveBtn = el(
      "button",
      {
        type: "button",
        className: isDialog
          ? "od-btn od-btn-primary od-btn-hero"
          : "od-btn od-btn-primary",
        disabled: state.resolving ? "disabled" : null,
        onClick: () => {
          void resolveAndPlay();
        },
      },
      [
        !state.resolving ? el("span", { innerHTML: PLAY_SVG }) : null,
        el("span", {
          textContent: state.resolving ? tr("btn.resolving") : tr("btn.resolve"),
        }),
      ],
    );

    const streamCard = el("div", { className: "od-card" }, [
      !isDialog
        ? el("h4", { className: "od-title", textContent: tr("section.stream") })
        : null,
      el("div", { className: "od-field" }, [
        el("label", {
          for: "od-stream-url-input",
          className: "od-label",
          textContent: tr("field.url"),
        }),
        isDialog
          ? el("div", { className: "od-row" }, [urlInput, resolveBtn])
          : urlInput,
      ]),
      !isDialog ? resolveBtn : null,
      isDialog
        ? el("div", {
            className: "od-muted",
            textContent: tr("hint.supportedSources"),
          })
        : null,
    ]);

    if (state.resolved && state.resolved.tiers.length > 0) {
      streamCard.appendChild(
        el("div", { className: "od-muted", textContent: state.resolved.title }),
      );
      const tierWrap = el("div", { className: "od-tiers" });
      for (const tier of state.resolved.tiers) {
        const parts = [];
        if (tier.description && tier.description !== tier.label) parts.push(tier.description);
        if (tier.width && tier.height) parts.push(`${tier.width}x${tier.height}`);
        if (tier.fps) parts.push(`${tier.fps}fps`);
        if (tier.vcodec && tier.vcodec !== "unknown") parts.push(tier.vcodec.split(".")[0]);
        if (tier.bitrateKbps > 0) {
          parts.push(
            tier.bitrateKbps >= 1000
              ? `${(tier.bitrateKbps / 1000).toFixed(1)} Mbps`
              : `${tier.bitrateKbps} kbps`,
          );
        }
        tierWrap.appendChild(
          el("button", {
            type: "button",
            className: "od-tier-btn",
            "data-active": state.selectedTierId === tier.id ? "true" : "false",
            title: parts.join(" / ") || tier.label,
            textContent: tier.label,
            onClick: () => {
              void playResolvedTier(tier, true);
            },
          }),
        );
      }
      streamCard.appendChild(tierWrap);
    }
    root.appendChild(streamCard);

    // 2. Danmaku Card (Compact + Collapsible on Launch Home, Always Expanded in Cinema Drawer)
    const danmakuHeaderRow = el("label", { className: "od-switch-row" }, [
      el("div", { className: "od-row" }, [
        el("span", { className: "od-title", textContent: tr("section.danmaku") }),
        el("span", {
          className: "od-pill",
          textContent:
            state.danmakuCount > 0
              ? tr("status.loadedCount", { count: state.danmakuCount })
              : tr("status.noDanmaku"),
        }),
      ]),
      el("input", {
        type: "checkbox",
        role: "switch",
        className: "od-switch",
        "aria-label": tr("field.enabled"),
        checked: state.config.enabled,
        onChange: (e) => {
          state.config.enabled = Boolean(e.target.checked);
          void saveDanmakuConfig(true);
        },
      }),
    ]);

    const danmakuCard = el("div", { className: "od-card" }, [danmakuHeaderRow]);
    const controls = renderDanmakuControls(isDialog);

    if (isDialog) {
      const disclosure = el("details", {
        className: "od-disclosure",
        open: state.dialogDanmakuExpanded ? "open" : null,
      }, [
        el("summary", { textContent: tr("section.danmakuAdvanced") }),
        el("div", { className: "od-disclosure-body" }, controls),
      ]);
      disclosure.addEventListener("toggle", () => {
        state.dialogDanmakuExpanded = Boolean(disclosure.open);
      });
      danmakuCard.appendChild(disclosure);
    } else {
      for (const node of controls) {
        danmakuCard.appendChild(node);
      }
    }
    root.appendChild(danmakuCard);

    // 3. Bilibili Account Card
    root.appendChild(renderAuthCard(true));

    container.textContent = "";
    container.appendChild(root);
  }

  function renderSettings(container, theme) {
    const root = el(
      "div",
      {
        className: "od-root",
        "data-surface": "settings",
        "data-theme": theme || "dark",
      },
      [renderAuthCard(false)],
    );
    container.textContent = "";
    container.appendChild(root);
  }

  // Subscribe to mpv telemetry for instant danmaku sync & pause zero-CPU halt.
  const unsubTelemetry =
    ctx.mpv && typeof ctx.mpv.subscribeTelemetry === "function"
      ? ctx.mpv.subscribeTelemetry((raw) => {
          if (!renderer || !raw || typeof raw !== "object") return;
          const timePos =
            raw.time_pos !== undefined ? Number(raw.time_pos) : Number(raw.timePos);
          const paused = Boolean(raw.pause !== undefined ? raw.pause : raw.paused);
          const rate = Number(raw.speed !== undefined ? raw.speed : raw.rate) || 1.0;
          const idle = Boolean(raw.idle_active !== undefined ? raw.idle_active : raw.idleActive);
          const eof = Boolean(raw.eof_reached !== undefined ? raw.eof_reached : raw.eofReached);
          const capturedAtMs =
            raw.captured_at_ms !== undefined
              ? Number(raw.captured_at_ms)
              : Number(raw.capturedAtMs);
          renderer.syncPlayback({
            timePos: Number.isFinite(timePos) ? timePos : 0,
            paused,
            rate,
            idle,
            eof,
            capturedAtMs: Number.isFinite(capturedAtMs) && capturedAtMs > 0 ? capturedAtMs : 0,
          });
        })
      : null;

  // Register URL resolver so clicking Bilibili/YouTube entries in Recent Playback, Open URL,
  // or Watch Together room broadcasts automatically resolves optimal streams & fetches danmaku.
  const unsubUrlResolver =
    ctx.mpv && typeof ctx.mpv.registerUrlResolver === "function"
      ? ctx.mpv.registerUrlResolver(async (url, opts) => {
          const check = validateStreamUrl(url);
          if (!check.ok || (check.kind !== "bilibili" && check.kind !== "youtube")) {
            return false;
          }
          await resolveAndPlay({ urlOverride: check.url, startTime: opts && opts.startTime });
          return true;
        })
      : null;

  // Register all 5 slots.
  ctx.ui.registerSlot("hud-overlay", {
    id: "online-danmaku-overlay",
    title: tr("title"),
    order: 10,
    mount(container) {
      const host = el("div", { className: "od-canvas-host" });
      const canvas = el("canvas", { className: "od-canvas" });
      host.appendChild(canvas);
      container.textContent = "";
      container.appendChild(host);

      renderer = new DanmakuCanvasRenderer(canvas, engine);
      const syncSize = () => {
        const rect = host.getBoundingClientRect
          ? host.getBoundingClientRect()
          : { width: 1280, height: 720 };
        const dpr =
          typeof window !== "undefined" && window.devicePixelRatio
            ? window.devicePixelRatio
            : 1;
        renderer.resize(rect.width || 1280, rect.height || 720, dpr);
      };
      syncSize();

      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(syncSize);
        resizeObserver.observe(host);
      }

      if (ctx.mpv && typeof ctx.mpv.getCachedTelemetry === "function") {
        const cur = ctx.mpv.getCachedTelemetry();
        if (cur) {
          renderer.syncPlayback({
            timePos: Number(cur.time_pos || 0),
            paused: Boolean(cur.pause !== undefined ? cur.pause : true),
            rate: Number(cur.speed || 1.0),
          });
        }
      }

      return () => {
        if (resizeObserver) {
          resizeObserver.disconnect();
          resizeObserver = null;
        }
        if (renderer) {
          renderer.destroy();
          renderer = null;
        }
        container.textContent = "";
      };
    },
  });

  ctx.ui.registerSlot("inspector-tab", {
    id: "online-danmaku-inspector",
    title: tr("title"),
    titleKey: "title",
    icon: "message-square",
    order: 30,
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
    id: "online-danmaku-empty",
    title: tr("title"),
    titleKey: "title",
    description: tr("empty.desc"),
    descriptionKey: "empty.desc",
    icon: "globe",
    order: 30,
    onClick() {
      if (ctx.ui && typeof ctx.ui.openDrawerTab === "function") {
        ctx.ui.openDrawerTab("online-danmaku-inspector");
      }
    },
  });

  ctx.ui.registerSlot("toolbar-action", {
    id: "online-danmaku-toolbar",
    title: state.config.enabled ? tr("toolbar.on") : tr("toolbar.off"),
    icon: "message-square",
    active: Boolean(state.config.enabled),
    order: 30,
    onClick() {
      state.config.enabled = !state.config.enabled;
      void saveDanmakuConfig(true);
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(
          state.config.enabled ? tr("toolbar.on") : tr("toolbar.off"),
          "info",
        );
      }
    },
  });

  ctx.ui.registerSlot("settings-tab", {
    id: "online-danmaku-settings",
    title: tr("title"),
    titleKey: "title",
    icon: "message-square",
    order: 30,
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
          syncToolbarBadge();
          notifyUI();
        })
      : null;

  void loadPrefsAndAuth();

  return () => {
    stopQrPolling();
    uiListeners.clear();
    if (typeof unsubTelemetry === "function") unsubTelemetry();
    if (typeof unsubUrlResolver === "function") unsubUrlResolver();
    if (typeof unsubLocale === "function") unsubLocale();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (renderer) {
      renderer.destroy();
      renderer = null;
    }
    if (ctx.ui && typeof ctx.ui.setTrayStatus === "function") {
      ctx.ui.setTrayStatus(null);
    }
    removeStyle();
  };
}
