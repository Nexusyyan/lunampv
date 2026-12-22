// LunaMPV first-party plugin: Quality Lab (shaders, VapourSynth, live GPU telemetry).

import {
  DEFAULT_SHADER_DIR,
  DEFAULT_VPY_DIR,
  SHADER_EXTENSIONS,
  SHADER_PRESETS,
  VAPOURSYNTH_MODES,
  VPY_EXTENSIONS,
  basenameOf,
  buildCustomShaderChain,
  buildVapourSynthVf,
  evaluateBenchmark,
  findVpyScriptForMode,
  formatResolutionFlow,
  mergeVpyScripts,
  moveChainItem,
  normalizeFileEntries,
  normalizeTelemetry,
  resolvePresetShaders,
} from "./presets.js";

const STYLE_ID = "luna-plugin-style-quality-lab";
const STORAGE_KEY = "quality_lab_prefs";

const PLUGIN_CSS = `
.ql-root {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md, 12px);
  font-family: var(--font-body, -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: var(--text-body, 13.5px);
  line-height: var(--leading-body, 1.45);
  color: var(--color-cinema-text-primary, #f8fafc);
}
.ql-root[data-surface="settings"] {
  color: var(--color-dark-text-primary, #f1f5f9);
}
.ql-root[data-surface="settings"][data-theme="light"] {
  color: var(--color-light-text-primary, #0f172a);
}
.ql-section {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm, 8px);
  padding-bottom: var(--spacing-md, 12px);
  border-bottom: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
}
.ql-section:last-child {
  border-bottom: none;
  padding-bottom: 0;
}
.ql-root[data-surface="settings"] .ql-section {
  border-bottom-color: var(--color-dark-border, #263248);
}
.ql-root[data-surface="settings"][data-theme="light"] .ql-section {
  border-bottom-color: var(--color-light-border, #dce3ee);
}
.ql-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-sm, 8px);
}
.ql-title {
  margin: 0;
  font-size: var(--text-label, 12.5px);
  font-weight: 600;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-root[data-surface="settings"][data-theme="light"] .ql-title {
  color: var(--color-light-text-secondary, #334155);
}
.ql-preset-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 6px;
}
.ql-preset-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
  background: rgba(255, 255, 255, 0.04);
  color: var(--color-cinema-text-primary, #f8fafc);
  text-align: left;
  cursor: pointer;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-preset-btn:hover {
  background: rgba(255, 255, 255, 0.09);
}
.ql-preset-btn[data-active="true"] {
  border-color: var(--color-dark-accent, #8ab4f8);
  background: rgba(138, 180, 248, 0.16);
}
.ql-preset-name {
  font-size: var(--text-label, 12.5px);
  font-weight: 600;
}
.ql-preset-desc {
  font-size: 11.5px;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-seg {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  padding: 3px;
  border-radius: var(--radius-md, 10px);
  background: rgba(0, 0, 0, 0.28);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
}
.ql-seg-btn {
  padding: 6px 4px;
  border: none;
  border-radius: var(--radius-xs, 6px);
  background: transparent;
  color: var(--color-cinema-text-secondary, #cbd5e1);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-seg-btn[data-active="true"] {
  background: var(--color-dark-accent, #8ab4f8);
  color: var(--color-dark-on-accent, #0b1220);
  font-weight: 600;
}
.ql-btn {
  padding: 6px 10px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
  background: rgba(255, 255, 255, 0.06);
  color: var(--color-cinema-text-primary, #f8fafc);
  font-size: var(--text-label, 12.5px);
  font-weight: 500;
  cursor: pointer;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-btn:hover {
  background: rgba(255, 255, 255, 0.12);
}
.ql-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.ql-btn-primary {
  background: var(--color-dark-accent, #8ab4f8);
  border-color: transparent;
  color: var(--color-dark-on-accent, #0b1220);
  font-weight: 600;
}
.ql-btn-primary:hover {
  background: var(--color-dark-accent-hover, #a8c7fa);
}
.ql-root[data-surface="settings"][data-theme="light"] .ql-btn {
  background: var(--color-light-surface-subtle, #edf1f7);
  border-color: var(--color-light-border, #dce3ee);
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-surface="settings"][data-theme="light"] .ql-btn-primary {
  background: var(--color-light-accent, #2563eb);
  border-color: transparent;
  color: var(--color-light-on-accent, #ffffff);
}
.ql-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
  background: rgba(0, 0, 0, 0.25);
  color: var(--color-cinema-text-primary, #f8fafc);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: var(--text-telemetry, 12px);
}
.ql-root[data-surface="settings"] .ql-input {
  background: var(--color-dark-canvas, #0c1018);
  border-color: var(--color-dark-border, #263248);
  color: var(--color-dark-text-primary, #f1f5f9);
}
.ql-root[data-surface="settings"][data-theme="light"] .ql-input {
  background: var(--color-light-surface, #ffffff);
  border-color: var(--color-light-border-strong, #c2cdde);
  color: var(--color-light-text-primary, #0f172a);
}
.ql-notice {
  padding: 8px 10px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid rgba(251, 191, 36, 0.35);
  background: rgba(251, 191, 36, 0.1);
  color: var(--color-dark-warning, #fbbf24);
  font-size: 11.5px;
  line-height: 1.4;
}
.ql-muted {
  font-size: 11.5px;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-root[data-surface="settings"][data-theme="light"] .ql-muted {
  color: var(--color-light-text-muted, #475569);
}
.ql-telemetry-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.ql-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-sm, 8px);
  background: rgba(12, 16, 24, 0.65);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.12));
}
.ql-metric-wide {
  grid-column: 1 / -1;
}
.ql-metric-label {
  font-size: 10.5px;
  color: var(--color-dark-text-muted, #94a3b8);
}
.ql-metric-val {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: var(--text-telemetry, 12px);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  color: var(--color-cinema-text-primary, #f8fafc);
  word-break: break-all;
}
.ql-metric-val[data-tone="ok"] {
  color: var(--color-dark-success, #4ade80);
}
.ql-metric-val[data-tone="warn"] {
  color: var(--color-dark-warning, #fbbf24);
}
.ql-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.ql-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 140px;
  overflow-y: auto;
}
.ql-list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px;
  border-radius: var(--radius-xs, 6px);
  background: rgba(255, 255, 255, 0.04);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11.5px;
}
.ql-list-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ql-icon-btn {
  padding: 2px 6px;
  border-radius: var(--radius-xs, 6px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.16));
  background: transparent;
  color: var(--color-cinema-text-primary, #f8fafc);
  font-size: 11px;
  cursor: pointer;
}
.ql-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--radius-pill, 999px);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.ql-badge[data-state="pass"] {
  background: rgba(74, 222, 128, 0.18);
  color: var(--color-dark-success, #4ade80);
}
.ql-badge[data-state="warn"] {
  background: rgba(251, 191, 36, 0.18);
  color: var(--color-dark-warning, #fbbf24);
}
.ql-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
@media (prefers-reduced-motion: reduce) {
  .ql-preset-btn, .ql-seg-btn, .ql-btn {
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
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k.startsWith("data-")) {
        node.setAttribute(k, String(v));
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

function joinPath(rootDir, rel) {
  if (!rootDir) return "";
  const cleaned = rootDir.replace(/[\\/]+$/, "");
  return `${cleaned}/${rel.replace(/^[\\/]+/, "")}`;
}

export function activate(ctx) {
  injectStyle();
  const tr = makeTranslator(ctx);

  const state = {
    shaderDir: DEFAULT_SHADER_DIR,
    vpyDir: DEFAULT_VPY_DIR,
    activePresetId: "baseline",
    lastNonBaselinePresetId: "anime4k-balanced",
    customChain: [],
    vsMode: "off",
    activeVpyPath: "",
    discoveredShaders: [],
    discoveredVpy: [],
    missingForPreset: [],
    benchmarking: false,
    lastBenchmark: null,
    telemetry: normalizeTelemetry(
      ctx.mpv && typeof ctx.mpv.getCachedTelemetry === "function"
        ? ctx.mpv.getCachedTelemetry()
        : null,
    ),
  };

  const listeners = new Set();
  const notifyUI = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // Keep plugin host resilient.
      }
    }
  };

  const telemetryPaintListeners = new Set();
  const notifyTelemetryUI = () => {
    for (const fn of telemetryPaintListeners) {
      try {
        fn();
      } catch {
        // Keep plugin host resilient.
      }
    }
  };

  function syncToolbarBadge() {
    if (!ctx.ui || typeof ctx.ui.updateSlot !== "function") return;
    const count =
      state.activePresetId === "custom"
        ? state.customChain.length
        : state.telemetry.glslShaders.length;
    const badge =
      count > 0
        ? String(count)
        : state.activePresetId !== "baseline"
          ? "ON"
          : undefined;
    ctx.ui.updateSlot("quality-lab-toolbar", {
      badge,
      title: count > 0 ? tr("toolbar.active") : tr("toolbar.baseline"),
    });
  }

  async function loadPrefs() {
    if (!ctx.storage || typeof ctx.storage.get !== "function") return;
    try {
      const saved = await ctx.storage.get(STORAGE_KEY);
      if (saved && typeof saved === "object") {
        if (typeof saved.shaderDir === "string" && saved.shaderDir.trim()) {
          state.shaderDir = saved.shaderDir.trim();
        }
        if (typeof saved.vpyDir === "string" && saved.vpyDir.trim()) {
          state.vpyDir = saved.vpyDir.trim();
        }
        if (Array.isArray(saved.customChain)) {
          state.customChain = buildCustomShaderChain(saved.customChain);
        }
      }
    } catch {
      // Fall back to default directories.
    }
  }

  async function savePrefs() {
    if (!ctx.storage || typeof ctx.storage.set !== "function") return;
    try {
      await ctx.storage.set(STORAGE_KEY, {
        shaderDir: state.shaderDir,
        vpyDir: state.vpyDir,
        customChain: state.customChain,
      });
    } catch {
      // Storage capability might be revoked.
    }
  }

  async function scanDirectories() {
    if (!ctx.fs || typeof ctx.fs.listLocalFiles !== "function") return;
    try {
      const rawShaders = await ctx.fs.listLocalFiles(
        state.shaderDir,
        SHADER_EXTENSIONS,
      );
      state.discoveredShaders = normalizeFileEntries(
        rawShaders,
        SHADER_EXTENSIONS,
      );
    } catch {
      state.discoveredShaders = [];
    }

    let userVpy = [];
    try {
      userVpy = await ctx.fs.listLocalFiles(state.vpyDir, VPY_EXTENSIONS);
    } catch {
      // User VPY folder may not exist yet.
    }

    let bundledVpy = [];
    if (ctx.rootDir) {
      try {
        const bundledDir = joinPath(ctx.rootDir, "templates");
        bundledVpy = await ctx.fs.listLocalFiles(bundledDir, VPY_EXTENSIONS);
      } catch {
        // Fallback if templates dir cannot be scanned directly.
      }
    }
    state.discoveredVpy = mergeVpyScripts(userVpy, bundledVpy);
    notifyUI();
  }

  async function applyShadersToMpv(shaderPaths, scaleOpts) {
    if (!ctx.mpv || typeof ctx.mpv.setProperty !== "function") return;
    if (scaleOpts) {
      await ctx.mpv.setProperty("scale", scaleOpts.scale);
      await ctx.mpv.setProperty("cscale", scaleOpts.cscale);
      await ctx.mpv.setProperty("dscale", scaleOpts.dscale);
    }
    if (!shaderPaths || shaderPaths.length === 0) {
      await ctx.mpv.setProperty("glsl-shaders", "");
    } else {
      await ctx.mpv.setProperty("glsl-shaders", shaderPaths);
    }
    state.telemetry = {
      ...state.telemetry,
      glslShaders: shaderPaths ? [...shaderPaths] : [],
    };
    syncToolbarBadge();
  }

  async function applyPreset(presetId) {
    if (state.discoveredShaders.length === 0 && presetId !== "baseline") {
      await scanDirectories();
    }
    const resolved = resolvePresetShaders(presetId, state.discoveredShaders);
    if (!resolved.ready) {
      state.missingForPreset = resolved.missing;
      notifyUI();
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(
          tr("shader.missingHint", { dir: state.shaderDir }),
          "warning",
        );
      }
      return false;
    }

    state.missingForPreset = [];
    state.activePresetId = resolved.preset.id;
    if (resolved.preset.id !== "baseline") {
      state.lastNonBaselinePresetId = resolved.preset.id;
    }
    await applyShadersToMpv(resolved.shaders, resolved.mpvScale);
    if (ctx.ui && ctx.ui.showToast) {
      const msg =
        resolved.preset.id === "baseline"
          ? tr("shader.cleared")
          : tr("shader.applied", { name: tr(resolved.preset.labelKey) });
      ctx.ui.showToast(msg, "success");
    }
    notifyUI();
    return true;
  }

  async function applyCustomChain() {
    const clean = buildCustomShaderChain(state.customChain);
    state.customChain = clean;
    state.activePresetId = clean.length > 0 ? "custom" : "baseline";
    state.missingForPreset = [];
    await applyShadersToMpv(clean, null);
    await savePrefs();
    if (ctx.ui && ctx.ui.showToast) {
      ctx.ui.showToast(
        clean.length > 0
          ? tr("shader.chainApplied", { count: clean.length })
          : tr("shader.cleared"),
        "success",
      );
    }
    notifyUI();
  }

  async function applyVapourSynthMode(modeId, explicitScriptPath = null) {
    const currentVf = state.telemetry.vf || "";
    if (modeId === "off") {
      const nextVf = buildVapourSynthVf("off", null, currentVf);
      if (ctx.mpv && ctx.mpv.setProperty) {
        await ctx.mpv.setProperty("vf", nextVf);
      }
      state.vsMode = "off";
      state.activeVpyPath = "";
      state.telemetry = { ...state.telemetry, vf: nextVf };
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("vs.disabled"), "info");
      }
      notifyUI();
      return;
    }

    if (!explicitScriptPath && state.discoveredVpy.length === 0) {
      await scanDirectories();
    }

    let scriptPath = explicitScriptPath || findVpyScriptForMode(modeId, state.discoveredVpy);
    if (!scriptPath && ctx.rootDir) {
      const modeDef = VAPOURSYNTH_MODES.find((m) => m.id === modeId);
      if (modeDef && modeDef.templateFile) {
        scriptPath = joinPath(ctx.rootDir, `templates/${modeDef.templateFile}`);
      }
    }

    if (!scriptPath) {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("vs.scriptMissing", { mode: modeId }), "warning");
      }
      return;
    }

    const nextVf = buildVapourSynthVf(modeId, scriptPath, currentVf);
    if (ctx.mpv && ctx.mpv.setProperty) {
      await ctx.mpv.setProperty("vf", nextVf);
    }
    state.vsMode = modeId;
    state.activeVpyPath = scriptPath;
    state.telemetry = { ...state.telemetry, vf: nextVf };
    if (ctx.ui && ctx.ui.showToast) {
      const modeObj = VAPOURSYNTH_MODES.find((m) => m.id === modeId);
      const label = modeObj ? tr(modeObj.labelKey) : basenameOf(scriptPath);
      ctx.ui.showToast(tr("vs.applied", { mode: label }), "success");
    }
    notifyUI();
  }

  async function runBenchmark15s() {
    if (state.benchmarking) return;
    if (!ctx.mpv || typeof ctx.mpv.runBenchmark !== "function") {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("benchmark.error"), "warning");
      }
      return;
    }
    state.benchmarking = true;
    notifyUI();
    try {
      const raw = await ctx.mpv.runBenchmark(15);
      state.lastBenchmark = evaluateBenchmark(raw);
    } catch {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("benchmark.error"), "error");
      }
    } finally {
      state.benchmarking = false;
      notifyUI();
    }
  }

  function renderInspector(container) {
    const root = el("div", { className: "ql-root", "data-surface": "inspector" });

    // 1. Upscaling & Compute Shader Presets
    const presetGrid = el("div", { className: "ql-preset-grid" });
    for (const preset of SHADER_PRESETS) {
      const btn = el(
        "button",
        {
          type: "button",
          className: "ql-preset-btn",
          "data-active": state.activePresetId === preset.id ? "true" : "false",
          onClick: () => {
            void applyPreset(preset.id);
          },
        },
        [
          el("span", {
            className: "ql-preset-name",
            textContent: tr(preset.labelKey),
          }),
          el("span", {
            className: "ql-preset-desc",
            textContent: tr(preset.descKey),
          }),
        ],
      );
      presetGrid.appendChild(btn);
    }

    const presetSection = el("div", { className: "ql-section" }, [
      el("div", { className: "ql-head" }, [
        el("h4", { className: "ql-title", textContent: tr("section.presets") }),
        el("button", {
          type: "button",
          className: "ql-btn",
          textContent: tr("shader.rescan"),
          onClick: () => {
            void scanDirectories();
          },
        }),
      ]),
      presetGrid,
    ]);

    if (state.missingForPreset.length > 0) {
      presetSection.appendChild(
        el("div", {
          className: "ql-notice",
          textContent: `${tr("shader.missingHint", { dir: state.shaderDir })} ${state.missingForPreset.join(", ")}`,
        }),
      );
    }
    root.appendChild(presetSection);

    // 2. Custom Shader Chain Builder
    const chainSection = el("div", { className: "ql-section" }, [
      el("div", { className: "ql-head" }, [
        el("h4", {
          className: "ql-title",
          textContent: tr("section.customChain"),
        }),
        el("div", { className: "ql-row" }, [
          el("button", {
            type: "button",
            className: "ql-btn",
            textContent: tr("shader.clear"),
            onClick: () => {
              state.customChain = [];
              void applyCustomChain();
            },
          }),
          el("button", {
            type: "button",
            className: "ql-btn ql-btn-primary",
            textContent: tr("shader.applyChain"),
            onClick: () => {
              void applyCustomChain();
            },
          }),
        ]),
      ]),
    ]);

    if (state.customChain.length === 0) {
      chainSection.appendChild(
        el("div", {
          className: "ql-muted",
          textContent: tr("shader.chainEmpty"),
        }),
      );
    } else {
      const activeList = el("div", { className: "ql-list" });
      state.customChain.forEach((shaderPath, idx) => {
        activeList.appendChild(
          el("div", { className: "ql-list-item" }, [
            el("span", {
              className: "ql-list-name",
              textContent: `${idx + 1}. ${basenameOf(shaderPath)}`,
              title: shaderPath,
            }),
            el("div", { className: "ql-row" }, [
              el("button", {
                type: "button",
                className: "ql-icon-btn",
                textContent: "^",
                onClick: () => {
                  state.customChain = moveChainItem(state.customChain, idx, -1);
                  notifyUI();
                },
              }),
              el("button", {
                type: "button",
                className: "ql-icon-btn",
                textContent: "v",
                onClick: () => {
                  state.customChain = moveChainItem(state.customChain, idx, 1);
                  notifyUI();
                },
              }),
              el("button", {
                type: "button",
                className: "ql-icon-btn",
                textContent: "x",
                onClick: () => {
                  state.customChain = state.customChain.filter((_, i) => i !== idx);
                  notifyUI();
                },
              }),
            ]),
          ]),
        );
      });
      chainSection.appendChild(activeList);
    }

    if (state.discoveredShaders.length === 0) {
      chainSection.appendChild(
        el("div", {
          className: "ql-muted",
          textContent: tr("shader.noneFound", { dir: state.shaderDir }),
        }),
      );
    } else {
      const discoveredList = el("div", { className: "ql-list" });
      for (const file of state.discoveredShaders) {
        const inChain = state.customChain.includes(file.path);
        discoveredList.appendChild(
          el("div", { className: "ql-list-item" }, [
            el("span", {
              className: "ql-list-name",
              textContent: file.name,
              title: file.path,
            }),
            el("button", {
              type: "button",
              className: "ql-icon-btn",
              textContent: inChain ? "-" : "+",
              onClick: () => {
                if (inChain) {
                  state.customChain = state.customChain.filter((p) => p !== file.path);
                } else {
                  state.customChain = buildCustomShaderChain([
                    ...state.customChain,
                    file.path,
                  ]);
                }
                notifyUI();
              },
            }),
          ]),
        );
      }
      chainSection.appendChild(discoveredList);
    }
    root.appendChild(chainSection);

    // 3. VapourSynth Interpolation Panel
    const seg = el("div", { className: "ql-seg" });
    for (const mode of VAPOURSYNTH_MODES) {
      seg.appendChild(
        el("button", {
          type: "button",
          className: "ql-seg-btn",
          "data-active": state.vsMode === mode.id ? "true" : "false",
          textContent: tr(mode.labelKey),
          onClick: () => {
            void applyVapourSynthMode(mode.id);
          },
        }),
      );
    }

    const vsSection = el("div", { className: "ql-section" }, [
      el("h4", {
        className: "ql-title",
        textContent: tr("section.vapoursynth"),
      }),
      seg,
    ]);

    if (state.discoveredVpy.length > 0) {
      const vpyList = el("div", { className: "ql-list" });
      for (const script of state.discoveredVpy) {
        const active = state.activeVpyPath === script.path;
        vpyList.appendChild(
          el("div", { className: "ql-list-item" }, [
            el("span", {
              className: "ql-list-name",
              textContent: script.name,
              title: script.path,
            }),
            el("button", {
              type: "button",
              className: "ql-icon-btn",
              textContent: active ? "ON" : "Use",
              onClick: () => {
                void applyVapourSynthMode("custom", script.path);
              },
            }),
          ]),
        );
      }
      vsSection.appendChild(vpyList);
    } else {
      vsSection.appendChild(
        el("div", { className: "ql-muted", textContent: tr("vs.noScripts") }),
      );
    }
    root.appendChild(vsSection);

    // 4. Real-Time GPU Telemetry & 15s Benchmark
    const metricValRefs = {};
    const metricCard = (key, label, wide = false) => {
      const valNode = el("span", { className: "ql-metric-val", textContent: "--" });
      metricValRefs[key] = valNode;
      return el("div", { className: wide ? "ql-metric ql-metric-wide" : "ql-metric" }, [
        el("span", { className: "ql-metric-label", textContent: label }),
        valNode,
      ]);
    };

    const telemetryGrid = el("div", { className: "ql-telemetry-grid" }, [
      metricCard("vo", tr("telemetry.vo")),
      metricCard("hwdec", tr("telemetry.hwdec")),
      metricCard("resolution", tr("telemetry.resolution"), true),
      metricCard("fps", tr("telemetry.fps")),
      metricCard("drops", tr("telemetry.drops")),
      metricCard("delayed", tr("telemetry.delayed")),
      metricCard("shaders", tr("telemetry.shaders")),
      metricCard("vf", tr("telemetry.vf"), true),
    ]);

    const updateTelemetryNodes = () => {
      const tel = state.telemetry;
      const drops = tel.voDrop + tel.decDrop;
      metricValRefs.vo.textContent = `${tel.currentVo} / ${tel.gpuContext}`;
      metricValRefs.hwdec.textContent = tel.hwdecCurrent || "none";
      metricValRefs.resolution.textContent = formatResolutionFlow(tel);
      metricValRefs.fps.textContent = `${tel.displayFps.toFixed(1)} / ${tel.estimatedVfFps.toFixed(2)}`;
      metricValRefs.drops.textContent = `${tel.voDrop} / ${tel.decDrop}`;
      metricValRefs.drops.setAttribute("data-tone", drops === 0 ? "ok" : "warn");
      metricValRefs.delayed.textContent = String(tel.voDelayed);
      metricValRefs.delayed.setAttribute("data-tone", tel.voDelayed === 0 ? "ok" : "warn");
      metricValRefs.shaders.textContent = String(tel.glslShaders.length);
      metricValRefs.vf.textContent = tel.vf || "--";
    };
    updateTelemetryNodes();

    const benchRow = el("div", { className: "ql-row" }, [
      el("button", {
        type: "button",
        className: "ql-btn ql-btn-primary",
        disabled: state.benchmarking ? "disabled" : null,
        textContent: state.benchmarking
          ? tr("benchmark.running")
          : tr("benchmark.run"),
        onClick: () => {
          void runBenchmark15s();
        },
      }),
    ]);

    if (state.lastBenchmark) {
      const b = state.lastBenchmark;
      const totalDrops = b.voDrop + b.decDrop;
      benchRow.appendChild(
        el("span", {
          className: "ql-badge",
          "data-state": b.passed ? "pass" : "warn",
          textContent: b.passed
            ? tr("benchmark.pass")
            : tr("benchmark.warn", { drops: totalDrops }),
        }),
      );
    }

    const telemetrySection = el("div", { className: "ql-section" }, [
      el("h4", { className: "ql-title", textContent: tr("section.telemetry") }),
      telemetryGrid,
      benchRow,
    ]);

    if (state.lastBenchmark) {
      const b = state.lastBenchmark;
      telemetrySection.appendChild(
        el("div", {
          className: "ql-muted",
          textContent: tr("benchmark.summary", {
            avg: b.avgFps.toFixed(2),
            min: b.minFps.toFixed(1),
            max: b.maxFps.toFixed(1),
            delayed: b.voDelayed,
          }),
        }),
      );
    }
    root.appendChild(telemetrySection);

    container.textContent = "";
    container.appendChild(root);
    return updateTelemetryNodes;
  }

  function renderSettings(container, theme) {
    const shaderInput = el("input", {
      type: "text",
      className: "ql-input",
      value: state.shaderDir,
    });
    const vpyInput = el("input", {
      type: "text",
      className: "ql-input",
      value: state.vpyDir,
    });

    const root = el(
      "div",
      {
        className: "ql-root",
        "data-surface": "settings",
        "data-theme": theme || "dark",
      },
      [
        el("div", { className: "ql-section" }, [
          el("h4", {
            className: "ql-title",
            textContent: tr("section.directories"),
          }),
          el("div", { className: "ql-muted", textContent: tr("settings.desc") }),
          el("label", { className: "ql-field" }, [
            el("span", {
              className: "ql-title",
              textContent: tr("shader.dirLabel"),
            }),
            shaderInput,
          ]),
          el("label", { className: "ql-field" }, [
            el("span", {
              className: "ql-title",
              textContent: tr("vs.dirLabel"),
            }),
            vpyInput,
          ]),
          el("div", { className: "ql-row" }, [
            el("span", {
              className: "ql-muted",
              textContent: `${state.discoveredShaders.length} shaders, ${state.discoveredVpy.length} .vpy`,
            }),
            el("button", {
              type: "button",
              className: "ql-btn ql-btn-primary",
              textContent: tr("settings.save"),
              onClick: async () => {
                state.shaderDir = shaderInput.value.trim() || DEFAULT_SHADER_DIR;
                state.vpyDir = vpyInput.value.trim() || DEFAULT_VPY_DIR;
                await savePrefs();
                await scanDirectories();
                if (ctx.ui && ctx.ui.showToast) {
                  ctx.ui.showToast(tr("settings.saved"), "success");
                }
              },
            }),
          ]),
        ]),
      ],
    );

    container.textContent = "";
    container.appendChild(root);
  }

  // Register slots with LunaMPV Plugin SDK v1.
  ctx.ui.registerSlot("inspector-tab", {
    id: "quality-lab-inspector",
    title: tr("title"),
    titleKey: "title",
    icon: "sparkles",
    order: 10,
    mount(container, api) {
      let disposed = false;
      let updateTelemetryInPlace = null;
      const paint = () => {
        if (!disposed) {
          updateTelemetryInPlace = renderInspector(container);
        }
      };
      const paintTel = () => {
        if (!disposed && typeof updateTelemetryInPlace === "function") {
          updateTelemetryInPlace();
        }
      };
      listeners.add(paint);
      telemetryPaintListeners.add(paintTel);
      const unsubTel =
        ctx.mpv && typeof ctx.mpv.subscribeTelemetry === "function"
          ? ctx.mpv.subscribeTelemetry((raw) => {
              state.telemetry = normalizeTelemetry(raw);
              syncToolbarBadge();
              notifyTelemetryUI();
            })
          : null;
      const unsubUpdate =
        api && typeof api.onUpdate === "function" ? api.onUpdate(paint) : null;

      paint();
      void scanDirectories();

      return () => {
        disposed = true;
        listeners.delete(paint);
        telemetryPaintListeners.delete(paintTel);
        if (typeof unsubTel === "function") unsubTel();
        if (typeof unsubUpdate === "function") unsubUpdate();
        container.textContent = "";
      };
    },
  });

  ctx.ui.registerSlot("toolbar-action", {
    id: "quality-lab-toolbar",
    title: tr("toolbar.tooltip"),
    titleKey: "toolbar.tooltip",
    icon: "sparkles",
    order: 10,
    onClick() {
      if (state.activePresetId !== "baseline") {
        void applyPreset("baseline");
      } else if (ctx.ui && typeof ctx.ui.openDrawerTab === "function") {
        ctx.ui.openDrawerTab("quality-lab-inspector");
      }
    },
  });

  ctx.ui.registerSlot("settings-tab", {
    id: "quality-lab-settings",
    title: tr("title"),
    titleKey: "title",
    icon: "sparkles",
    order: 10,
    mount(container, api) {
      let disposed = false;
      const paint = () => {
        if (disposed) return;
        const theme =
          api && typeof api.getTheme === "function" ? api.getTheme() : ctx.theme;
        renderSettings(container, theme);
      };
      listeners.add(paint);
      const unsubUpdate =
        api && typeof api.onUpdate === "function" ? api.onUpdate(paint) : null;
      paint();
      return () => {
        disposed = true;
        listeners.delete(paint);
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

  void loadPrefs().then(() => scanDirectories());

  return () => {
    listeners.clear();
    telemetryPaintListeners.clear();
    if (typeof unsubLocale === "function") unsubLocale();
    removeStyle();
  };
}
