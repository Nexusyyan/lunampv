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
  evaluateAndSortPresets,
  evaluateBenchmark,
  extractVapourSynthScript,
  findVpyScriptForMode,
  formatResolutionFlow,
  inferPresetIdFromShaders,
  mergeVpyScripts,
  moveChainItem,
  normalizeFileEntries,
  normalizeTelemetry,
  resolveAbToggleTarget,
  resolvePresetShaders,
  resolveVpyScriptInfo,
} from "./presets.js";

const STYLE_ID = "luna-plugin-style-quality-lab";
const STORAGE_KEY = "quality_lab_prefs";

const ICON_CHEVRON =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';
const ICON_ARROW_UP =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12V4"/><path d="M4.5 7.5 8 4l3.5 3.5"/></svg>';
const ICON_ARROW_DOWN =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 4v8"/><path d="M4.5 8.5 8 12l3.5-3.5"/></svg>';
const ICON_REMOVE =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
const ICON_PLUS =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>';
const ICON_MINUS =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9"/></svg>';
const ICON_REFRESH =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.3-3.4"/><path d="M13 3.5v3h-3"/></svg>';

const PLUGIN_CSS = `
.ql-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-family: var(--font-body, -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: var(--text-body, 13px);
  line-height: var(--leading-body, 1.45);
  color: var(--color-cinema-text-primary, #f8fafc);
}
.ql-root[data-surface="settings"] {
  color: var(--color-dark-text-primary, #f1f5f9);
}
.ql-root[data-theme="light"] {
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-theme="light"] .ql-pipeline-card {
  border-color: rgba(15, 23, 42, 0.11);
  background: rgba(15, 23, 42, 0.035);
}
.ql-root[data-theme="light"] .ql-pipeline-card[data-enhanced="true"] {
  border-color: rgba(37, 99, 235, 0.32);
  background: rgba(37, 99, 235, 0.06);
}
.ql-root[data-theme="light"] .ql-status-dot[data-active="true"] {
  background: var(--color-light-success, #15803d);
  box-shadow: 0 0 0 3px rgba(21, 128, 61, 0.14);
}
.ql-root[data-theme="light"] .ql-pipeline-title,
.ql-root[data-theme="light"] .ql-preset-btn,
.ql-root[data-theme="light"] .ql-vs-script-name,
.ql-root[data-theme="light"] .ql-metric-val {
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-theme="light"] .ql-pipeline-label,
.ql-root[data-theme="light"] .ql-source-count,
.ql-root[data-theme="light"] .ql-metric-label {
  color: var(--color-light-text-muted, #475569);
}
.ql-root[data-theme="light"] .ql-ab-btn {
  border-color: rgba(15, 23, 42, 0.14);
  background: rgba(255, 255, 255, 0.88);
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-theme="light"] .ql-ab-btn:hover:not(:disabled) {
  background: var(--color-light-surface-subtle, #edf1f7);
}
.ql-root[data-theme="light"] .ql-ab-btn[data-active="true"] {
  background: var(--color-light-accent, #2563eb);
  border-color: transparent;
  color: #ffffff;
}
.ql-root[data-theme="light"] .ql-ab-btn[data-active="true"]:hover:not(:disabled) {
  background: var(--color-light-accent-hover, #1d4ed8);
  color: #ffffff;
}
.ql-root[data-theme="light"] .ql-shader-pill {
  background: rgba(255, 255, 255, 0.86);
  border-color: rgba(15, 23, 42, 0.1);
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-theme="light"] .ql-pipeline-vf-row {
  border-top-color: rgba(15, 23, 42, 0.08);
}
.ql-root[data-theme="light"] .ql-vf-pill {
  background: rgba(15, 23, 42, 0.06);
  color: var(--color-light-text-secondary, #334155);
}
.ql-root[data-theme="light"] .ql-vf-pill[data-active="true"] {
  background: rgba(21, 128, 61, 0.12);
  color: var(--color-light-success, #15803d);
}
.ql-root[data-theme="light"] .ql-source-bar {
  border-color: rgba(15, 23, 42, 0.11);
  background: rgba(15, 23, 42, 0.025);
}
.ql-root[data-theme="light"] .ql-source-path,
.ql-root[data-theme="light"] .ql-onboarding-step,
.ql-root[data-theme="light"] .ql-preset-desc,
.ql-root[data-theme="light"] .ql-missing-file,
.ql-root[data-theme="light"] .ql-details-chevron,
.ql-root[data-theme="light"] .ql-muted {
  color: var(--color-light-text-secondary, #334155);
}
.ql-root[data-theme="light"] .ql-onboarding {
  border-color: rgba(37, 99, 235, 0.32);
  background: rgba(37, 99, 235, 0.05);
}
.ql-root[data-theme="light"] .ql-onboarding-title {
  color: var(--color-light-accent, #2563eb);
}
.ql-root[data-theme="light"] .ql-section {
  border-bottom-color: rgba(15, 23, 42, 0.1);
}
.ql-root[data-theme="light"] .ql-title {
  color: var(--color-light-text-secondary, #334155);
}
.ql-root[data-theme="light"] .ql-preset-card {
  border-color: rgba(15, 23, 42, 0.11);
  background: rgba(255, 255, 255, 0.72);
}
.ql-root[data-theme="light"] .ql-preset-card[data-active="true"] {
  border-color: var(--color-light-accent, #2563eb);
  background: rgba(37, 99, 235, 0.08);
}
.ql-root[data-theme="light"] .ql-preset-card[data-availability="missing"] {
  background: rgba(15, 23, 42, 0.025);
}
.ql-root[data-theme="light"] .ql-preset-card[data-availability="ready"] .ql-preset-btn:hover {
  background: rgba(15, 23, 42, 0.04);
}
.ql-root[data-theme="light"] .ql-status-pill[data-tone="ready"] {
  background: rgba(21, 128, 61, 0.12);
  color: var(--color-light-success, #15803d);
}
.ql-root[data-theme="light"] .ql-status-pill[data-tone="missing"],
.ql-root[data-theme="light"] .ql-status-pill[data-tone="neutral"] {
  background: rgba(15, 23, 42, 0.07);
  color: var(--color-light-text-secondary, #334155);
}
.ql-root[data-theme="light"] .ql-ready-dot {
  background: var(--color-light-success, #15803d);
}
.ql-root[data-theme="light"] .ql-missing-panel {
  border-top-color: rgba(15, 23, 42, 0.08);
  background: rgba(15, 23, 42, 0.03);
}
.ql-root[data-theme="light"] .ql-missing-caption {
  color: var(--color-light-warning, #b45309);
}
.ql-root[data-theme="light"] .ql-seg {
  background: rgba(15, 23, 42, 0.06);
  border-color: rgba(15, 23, 42, 0.1);
}
.ql-root[data-theme="light"] .ql-seg-btn {
  color: var(--color-light-text-secondary, #334155);
}
.ql-root[data-theme="light"] .ql-seg-btn[data-active="true"] {
  background: var(--color-light-accent, #2563eb);
  color: #ffffff;
}
.ql-root[data-theme="light"] .ql-vs-info {
  background: rgba(21, 128, 61, 0.08);
  border-color: rgba(21, 128, 61, 0.22);
}
.ql-root[data-theme="light"] .ql-origin-tag {
  background: rgba(15, 23, 42, 0.07);
  color: var(--color-light-text-secondary, #334155);
}
.ql-root[data-theme="light"] .ql-origin-tag[data-origin="user"] {
  background: rgba(37, 99, 235, 0.12);
  color: var(--color-light-accent, #2563eb);
}
.ql-root[data-theme="light"] .ql-details {
  border-color: rgba(15, 23, 42, 0.11);
  background: rgba(255, 255, 255, 0.56);
}
.ql-root[data-theme="light"] .ql-details-body {
  border-top-color: rgba(15, 23, 42, 0.08);
}
.ql-root[data-theme="light"] .ql-btn {
  background: rgba(255, 255, 255, 0.9);
  border-color: rgba(15, 23, 42, 0.14);
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-theme="light"] .ql-btn:hover:not(:disabled) {
  background: var(--color-light-surface-subtle, #edf1f7);
}
.ql-root[data-theme="light"] .ql-btn-primary {
  background: var(--color-light-accent, #2563eb);
  border-color: transparent;
  color: #ffffff;
}
.ql-root[data-theme="light"] .ql-btn-primary:hover:not(:disabled) {
  background: var(--color-light-accent-hover, #1d4ed8);
}
.ql-root[data-theme="light"] .ql-input {
  background: var(--color-light-surface, #ffffff);
  border-color: var(--color-light-border-strong, #c2cdde);
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-theme="light"] .ql-metric {
  background: rgba(255, 255, 255, 0.82);
  border-color: rgba(15, 23, 42, 0.1);
}
.ql-root[data-theme="light"] .ql-metric-val[data-tone="ok"],
.ql-root[data-theme="light"] .ql-badge[data-state="pass"] {
  color: var(--color-light-success, #15803d);
}
.ql-root[data-theme="light"] .ql-badge[data-state="pass"] {
  background: rgba(21, 128, 61, 0.12);
}
.ql-root[data-theme="light"] .ql-metric-val[data-tone="warn"],
.ql-root[data-theme="light"] .ql-badge[data-state="warn"] {
  color: var(--color-light-warning, #b45309);
}
.ql-root[data-theme="light"] .ql-badge[data-state="warn"] {
  background: rgba(180, 83, 9, 0.12);
}
.ql-root[data-theme="light"] .ql-list-item {
  background: rgba(15, 23, 42, 0.04);
}
.ql-root[data-theme="light"] .ql-icon-btn {
  border-color: rgba(15, 23, 42, 0.14);
  color: var(--color-light-text-primary, #0f172a);
}
.ql-root[data-theme="light"] .ql-icon-btn:hover:not(:disabled) {
  background: rgba(15, 23, 42, 0.07);
}
.ql-root[data-theme="light"] .ql-icon-btn[data-active="true"] {
  border-color: rgba(21, 128, 61, 0.35);
  background: rgba(21, 128, 61, 0.12);
  color: var(--color-light-success, #15803d);
}
.ql-pipeline-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
  background: rgba(12, 16, 24, 0.56);
}
.ql-pipeline-card[data-enhanced="true"] {
  border-color: rgba(138, 180, 248, 0.45);
  background: rgba(138, 180, 248, 0.1);
}
.ql-pipeline-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ql-pipeline-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}
.ql-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  background: rgba(148, 163, 184, 0.55);
}
.ql-status-dot[data-active="true"] {
  background: var(--color-dark-success, #4ade80);
  box-shadow: 0 0 0 3px rgba(74, 222, 128, 0.16);
}
.ql-pipeline-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--color-cinema-text-primary, #f8fafc);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ql-ab-btn {
  padding: 3px 9px;
  border-radius: var(--radius-pill, 999px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.22));
  background: rgba(255, 255, 255, 0.08);
  color: var(--color-cinema-text-primary, #f8fafc);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
  cursor: pointer;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-ab-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.16);
}
.ql-ab-btn[data-active="true"] {
  background: var(--color-dark-accent, #8ab4f8);
  border-color: transparent;
  color: var(--color-dark-on-accent, #0b1220);
}
.ql-ab-btn[data-active="true"]:hover:not(:disabled) {
  background: var(--color-dark-accent-hover, #a8c7fa);
  color: var(--color-dark-on-accent, #0b1220);
}
.ql-ab-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.ql-pipeline-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ql-pipeline-label {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--color-dark-text-muted, #94a3b8);
}
.ql-shader-pills {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ql-shader-pill {
  padding: 3px 7px;
  border-radius: var(--radius-xs, 6px);
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(226, 238, 255, 0.1);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  color: var(--color-cinema-text-primary, #f8fafc);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ql-pipeline-vf-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid rgba(226, 238, 255, 0.1);
}
.ql-vf-pill {
  padding: 2px 7px;
  border-radius: var(--radius-pill, 999px);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 500;
  background: rgba(255, 255, 255, 0.06);
  color: var(--color-cinema-text-secondary, #cbd5e1);
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ql-vf-pill[data-active="true"] {
  background: rgba(74, 222, 128, 0.16);
  color: var(--color-dark-success, #4ade80);
}
.ql-source-bar {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 9px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.14));
  background: rgba(255, 255, 255, 0.03);
}
.ql-source-path {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  color: var(--color-cinema-text-secondary, #cbd5e1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ql-source-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.ql-source-count {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: var(--color-dark-text-muted, #94a3b8);
  flex-shrink: 0;
}
.ql-onboarding {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 10px;
  border-radius: var(--radius-sm, 8px);
  border: 1px dashed rgba(138, 180, 248, 0.35);
  background: rgba(138, 180, 248, 0.07);
}
.ql-onboarding-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-dark-accent, #8ab4f8);
}
.ql-onboarding-step {
  font-size: 11.5px;
  color: var(--color-cinema-text-secondary, #cbd5e1);
  line-height: 1.4;
  word-break: break-word;
}
.ql-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.14));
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
  gap: 8px;
}
.ql-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-root[data-surface="settings"][data-theme="light"] .ql-title {
  color: var(--color-light-text-secondary, #334155);
}
.ql-preset-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ql-preset-card {
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.16));
  background: rgba(255, 255, 255, 0.04);
  overflow: hidden;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), border-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-preset-card[data-active="true"] {
  border-color: var(--color-dark-accent, #8ab4f8);
  background: rgba(138, 180, 248, 0.15);
}
.ql-preset-card[data-availability="missing"] {
  opacity: 0.72;
  background: rgba(255, 255, 255, 0.02);
}
.ql-preset-card[data-availability="missing"]:hover {
  opacity: 0.92;
}
.ql-preset-btn {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  background: transparent;
  color: var(--color-cinema-text-primary, #f8fafc);
  text-align: left;
  cursor: pointer;
}
.ql-preset-card[data-availability="ready"] .ql-preset-btn:hover {
  background: rgba(255, 255, 255, 0.06);
}
.ql-preset-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.ql-preset-name {
  font-size: 12.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ql-preset-desc {
  font-size: 11px;
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: var(--radius-pill, 999px);
  font-size: 10.5px;
  font-weight: 600;
  flex-shrink: 0;
  white-space: nowrap;
}
.ql-status-pill[data-tone="ready"] {
  background: rgba(74, 222, 128, 0.15);
  color: var(--color-dark-success, #4ade80);
}
.ql-status-pill[data-tone="missing"] {
  background: rgba(148, 163, 184, 0.14);
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-status-pill[data-tone="neutral"] {
  background: rgba(255, 255, 255, 0.07);
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-ready-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--color-dark-success, #4ade80);
}
.ql-chevron-inline {
  display: inline-flex;
  align-items: center;
  transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-chevron-inline[data-open="true"] {
  transform: rotate(90deg);
}
.ql-missing-panel {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 10px 8px;
  border-top: 1px solid rgba(226, 238, 255, 0.1);
  background: rgba(12, 16, 24, 0.45);
}
.ql-missing-caption {
  font-size: 10.5px;
  color: var(--color-dark-warning, #fbbf24);
  word-break: break-all;
}
.ql-missing-file {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  color: var(--color-cinema-text-secondary, #cbd5e1);
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.04);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ql-seg {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  padding: 3px;
  border-radius: var(--radius-md, 10px);
  background: rgba(0, 0, 0, 0.28);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.16));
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
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-seg-btn[data-active="true"] {
  background: var(--color-dark-accent, #8ab4f8);
  color: var(--color-dark-on-accent, #0b1220);
  font-weight: 600;
}
.ql-vs-info {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-radius: var(--radius-xs, 6px);
  background: rgba(74, 222, 128, 0.08);
  border: 1px solid rgba(74, 222, 128, 0.22);
}
.ql-vs-script-name {
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
  color: var(--color-cinema-text-primary, #f8fafc);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.ql-origin-tag {
  padding: 1px 6px;
  border-radius: var(--radius-pill, 999px);
  font-size: 10px;
  font-weight: 500;
  flex-shrink: 0;
  white-space: nowrap;
  background: rgba(255, 255, 255, 0.08);
  color: var(--color-cinema-text-secondary, #cbd5e1);
}
.ql-origin-tag[data-origin="user"] {
  background: rgba(138, 180, 248, 0.16);
  color: var(--color-dark-accent, #8ab4f8);
}
.ql-details {
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.14));
  background: rgba(255, 255, 255, 0.025);
  overflow: hidden;
}
.ql-details-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  list-style: none;
  cursor: pointer;
  user-select: none;
}
.ql-details-summary::-webkit-details-marker {
  display: none;
}
.ql-details-left {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ql-details-chevron {
  display: inline-flex;
  align-items: center;
  color: var(--color-cinema-text-secondary, #cbd5e1);
  transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-details[open] > .ql-details-summary .ql-details-chevron {
  transform: rotate(90deg);
}
.ql-details-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0 10px 10px;
  border-top: 1px solid rgba(226, 238, 255, 0.1);
  padding-top: 8px;
}
.ql-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 10px;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.18));
  background: rgba(255, 255, 255, 0.06);
  color: var(--color-cinema-text-primary, #f8fafc);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.12);
}
.ql-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.ql-btn-xs {
  padding: 3px 8px;
  font-size: 11px;
  border-radius: var(--radius-xs, 6px);
}
.ql-btn-primary {
  background: var(--color-dark-accent, #8ab4f8);
  border-color: transparent;
  color: var(--color-dark-on-accent, #0b1220);
  font-weight: 600;
}
.ql-btn-primary:hover:not(:disabled) {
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
  overflow-wrap: anywhere;
  word-break: normal;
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
.ql-row-inline {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.ql-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 150px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.ql-list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 7px;
  border-radius: var(--radius-xs, 6px);
  background: rgba(255, 255, 255, 0.04);
  font-family: var(--font-telemetry, ui-monospace, monospace);
  font-size: 11px;
}
.ql-list-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.ql-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 22px;
  padding: 0 5px;
  border-radius: var(--radius-xs, 6px);
  border: 1px solid var(--color-cinema-hairline, rgba(226, 238, 255, 0.16));
  background: transparent;
  color: var(--color-cinema-text-primary, #f8fafc);
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ql-icon-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.12);
}
.ql-icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.ql-icon-btn[data-active="true"] {
  border-color: rgba(74, 222, 128, 0.45);
  background: rgba(74, 222, 128, 0.16);
  color: var(--color-dark-success, #4ade80);
  font-weight: 600;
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
  .ql-preset-card, .ql-seg-btn, .ql-btn, .ql-ab-btn, .ql-icon-btn, .ql-details-chevron, .ql-chevron-inline {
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
      else if (k === "value") node.value = String(v);
      else if (k === "open") {
        if (v) node.setAttribute("open", "");
      } else if (k === "disabled") {
        if (v) node.setAttribute("disabled", "");
      } else if (k.startsWith("on") && typeof v === "function") {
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

function joinPath(rootDir, rel) {
  if (!rootDir) return "";
  const cleaned = rootDir.replace(/[\\/]+$/, "");
  return `${cleaned}/${rel.replace(/^[\\/]+/, "")}`;
}

function formatDisplayPath(dirPath, maxChars = 38) {
  const raw = String(dirPath || "");
  if (raw.length <= maxChars) return raw;
  const keepTail = Math.max(12, Math.floor((maxChars - 3) * 0.55));
  const keepHead = Math.max(8, maxChars - 3 - keepTail);
  return `${raw.slice(0, keepHead)}...${raw.slice(raw.length - keepTail)}`;
}

export function activate(ctx) {
  injectStyle();
  const tr = makeTranslator(ctx);

  const initialTelemetry = normalizeTelemetry(
    ctx.mpv && typeof ctx.mpv.getCachedTelemetry === "function"
      ? ctx.mpv.getCachedTelemetry()
      : null,
  );
  const initialPreset = inferPresetIdFromShaders(initialTelemetry.glslShaders);
  const initialVf = extractVapourSynthScript(initialTelemetry.vf);

  const state = {
    shaderDir: DEFAULT_SHADER_DIR,
    vpyDir: DEFAULT_VPY_DIR,
    activePresetId: initialPreset,
    lastNonBaselinePresetId:
      initialPreset !== "baseline" ? initialPreset : "anime4k-balanced",
    customChain: [],
    vsMode: initialVf.active
      ? initialVf.name.toLowerCase().includes("mvtools_60")
        ? "mvtools-60"
        : initialVf.name.toLowerCase().includes("mvtools_display")
          ? "mvtools-display"
          : "custom"
      : "off",
    activeVpyPath: initialVf.path || "",
    discoveredShaders: [],
    discoveredVpy: [],
    missingForPreset: [],
    expandedMissingPresetIds: new Set(),
    customChainOpen: false,
    diagnosticsOpen: false,
    benchmarking: false,
    lastBenchmark: null,
    telemetry: initialTelemetry,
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

  function getEffectivePresetId() {
    if (
      state.activePresetId === "baseline" &&
      state.telemetry.glslShaders.length > 0
    ) {
      return inferPresetIdFromShaders(state.telemetry.glslShaders);
    }
    return state.activePresetId;
  }

  function getPresetDisplayName(presetId) {
    if (presetId === "custom") return tr("pipeline.custom");
    const found = SHADER_PRESETS.find((p) => p.id === presetId);
    return found ? tr(found.labelKey) : tr("preset.baseline.title");
  }

  function getActiveVfInfo() {
    const parsed = extractVapourSynthScript(state.telemetry.vf);
    const activePath = state.activeVpyPath || parsed.path || "";
    const active = state.vsMode !== "off" || parsed.active;
    if (!active) {
      return { active: false, name: "", path: "", origin: "" };
    }
    const info = resolveVpyScriptInfo(
      state.vsMode,
      activePath,
      state.discoveredVpy,
      ctx.rootDir || "",
    );
    return {
      active: true,
      name: (info && info.name) || parsed.name || basenameOf(activePath) || "VapourSynth",
      path: (info && info.path) || activePath,
      origin: (info && info.origin) || "",
    };
  }

  function getActiveShaderCount() {
    if (state.telemetry.glslShaders.length > 0) {
      return state.telemetry.glslShaders.length;
    }
    if (state.activePresetId === "custom") {
      return state.customChain.length;
    }
    return 0;
  }

  function syncToolbarBadge() {
    if (!ctx.ui || typeof ctx.ui.updateSlot !== "function") return;
    const count = getActiveShaderCount();
    const vfInfo = getActiveVfInfo();
    const enhanced = count > 0 || state.vsMode !== "off" || vfInfo.active;
    const badge =
      count > 0 ? String(count) : vfInfo.active ? "VS" : undefined;
    ctx.ui.updateSlot("quality-lab-toolbar", {
      badge,
      active: enhanced,
      title: enhanced ? tr("toolbar.active") : tr("toolbar.baseline"),
    });
  }

  function syncTrayStatus() {
    if (!ctx.ui || typeof ctx.ui.setTrayStatus !== "function") return;
    const count = getActiveShaderCount();
    const vfInfo = getActiveVfInfo();
    const effectivePresetId = getEffectivePresetId();
    const parts = [];

    if (count > 0 || effectivePresetId !== "baseline") {
      const presetLabel = getPresetDisplayName(effectivePresetId);
      parts.push(
        effectivePresetId === "custom" && count > 0
          ? `${presetLabel} (${count})`
          : presetLabel,
      );
    }

    if (vfInfo.active) {
      const modeDef = VAPOURSYNTH_MODES.find((m) => m.id === state.vsMode);
      parts.push(modeDef && modeDef.id !== "off" ? tr(modeDef.labelKey) : vfInfo.name);
    }

    if (parts.length === 0) {
      ctx.ui.setTrayStatus(null);
      return;
    }

    ctx.ui.setTrayStatus({
      text: tr("tray.status", {
        plugin: tr("plugin.name"),
        detail: parts.join(" + "),
      }),
      active: true,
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

    // Collapse any missing-file disclosure for presets that are now ready.
    for (const id of Array.from(state.expandedMissingPresetIds)) {
      if (resolvePresetShaders(id, state.discoveredShaders).ready) {
        state.expandedMissingPresetIds.delete(id);
      }
    }

    syncToolbarBadge();
    syncTrayStatus();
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
    syncTrayStatus();
  }

  async function applyPreset(presetId) {
    if (state.discoveredShaders.length === 0 && presetId !== "baseline") {
      await scanDirectories();
    }
    const resolved = resolvePresetShaders(presetId, state.discoveredShaders);
    if (!resolved.ready) {
      state.missingForPreset = resolved.missing;
      state.expandedMissingPresetIds.add(resolved.preset.id);
      notifyUI();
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
    if (clean.length > 0) {
      state.lastNonBaselinePresetId = "custom";
    }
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

  async function toggleAbCompare() {
    const effectivePresetId = getEffectivePresetId();
    const target = resolveAbToggleTarget({
      activePresetId: effectivePresetId,
      lastNonBaselinePresetId: state.lastNonBaselinePresetId,
      customChain: state.customChain,
      discoveredShaders: state.discoveredShaders,
      telemetryShaders: state.telemetry.glslShaders,
    });
    if (!target.canToggle) return false;

    if (target.targetKind === "baseline") {
      if (effectivePresetId !== "baseline") {
        state.lastNonBaselinePresetId = effectivePresetId;
        if (
          effectivePresetId === "custom" &&
          state.customChain.length === 0 &&
          state.telemetry.glslShaders.length > 0
        ) {
          state.customChain = buildCustomShaderChain(state.telemetry.glslShaders);
        }
      }
      return applyPreset("baseline");
    }

    if (target.targetKind === "custom") {
      await applyCustomChain();
      return true;
    }

    return applyPreset(target.targetPresetId);
  }

  async function applyVapourSynthMode(modeId, explicitScriptPath = null) {
    const currentVf = state.telemetry.vf || "";
    try {
      if (modeId === "off") {
        const nextVf = buildVapourSynthVf("off", null, currentVf);
        if (ctx.mpv && ctx.mpv.setProperty) {
          await ctx.mpv.setProperty("vf", nextVf);
          if (state.savedVsSync) {
            try {
              if (state.savedVsSync.videoSync !== null) {
                await ctx.mpv.setProperty("video-sync", state.savedVsSync.videoSync);
              }
              if (state.savedVsSync.interpolation !== null) {
                await ctx.mpv.setProperty("interpolation", state.savedVsSync.interpolation);
              }
            } catch {
              // Best-effort restore of previous sync properties.
            }
            state.savedVsSync = null;
          }
        }
        state.vsMode = "off";
        state.activeVpyPath = "";
        state.telemetry = { ...state.telemetry, vf: nextVf };
        syncToolbarBadge();
        syncTrayStatus();
        if (ctx.ui && ctx.ui.showToast) {
          ctx.ui.showToast(tr("vs.disabled"), "info");
        }
        notifyUI();
        return true;
      }

      if (!explicitScriptPath && state.discoveredVpy.length === 0) {
        await scanDirectories();
      }

      let scriptPath =
        explicitScriptPath || findVpyScriptForMode(modeId, state.discoveredVpy);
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
        return false;
      }

      const nextVf = buildVapourSynthVf(modeId, scriptPath, currentVf);
      if (ctx.mpv && ctx.mpv.setProperty) {
        // Save prior sync/interpolation properties once before overriding for VapourSynth.
        if (!state.savedVsSync && typeof ctx.mpv.getProperty === "function") {
          try {
            const prevSync = await ctx.mpv.getProperty("video-sync");
            const prevInterp = await ctx.mpv.getProperty("interpolation");
            state.savedVsSync = {
              videoSync: typeof prevSync === "string" ? prevSync : null,
              interpolation: typeof prevInterp === "boolean" ? prevInterp : null,
            };
          } catch {
            state.savedVsSync = null;
          }
        }
        // Align with 0-drop VapourSynth pipeline: lock audio sync and disable built-in interpolation
        // so display-resample never fights MVTools frame pacing.
        try {
          await ctx.mpv.setProperty("video-sync", "audio");
          await ctx.mpv.setProperty("interpolation", false);
        } catch {
          // Best-effort sync hygiene on runtimes where properties may be read-only.
        }
        try {
          await ctx.mpv.setProperty("vf", nextVf);
        } catch (vfErr) {
          if (state.savedVsSync) {
            try {
              if (state.savedVsSync.videoSync !== null) {
                await ctx.mpv.setProperty("video-sync", state.savedVsSync.videoSync);
              }
              if (state.savedVsSync.interpolation !== null) {
                await ctx.mpv.setProperty("interpolation", state.savedVsSync.interpolation);
              }
            } catch {
              // Ignore restore error.
            }
            state.savedVsSync = null;
          }
          throw vfErr;
        }
      }
      state.vsMode = modeId;
      state.activeVpyPath = scriptPath;
      state.telemetry = { ...state.telemetry, vf: nextVf };
      syncToolbarBadge();
      syncTrayStatus();
      if (ctx.ui && ctx.ui.showToast) {
        const modeObj = VAPOURSYNTH_MODES.find((m) => m.id === modeId);
        const label = modeObj ? tr(modeObj.labelKey) : basenameOf(scriptPath);
        ctx.ui.showToast(tr("vs.applied", { mode: label }), "success");
      }
      notifyUI();
      return true;
    } catch {
      if (ctx.ui && ctx.ui.showToast) {
        ctx.ui.showToast(tr("vs.unavailable"), "error");
      }
      notifyUI();
      return false;
    }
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

  function renderInspector(container, theme = "dark") {
    const root = el("div", {
      className: "ql-root",
      "data-surface": "inspector",
      "data-theme": theme || "dark",
    });
    const effectivePresetId = getEffectivePresetId();
    const activeShaders = state.telemetry.glslShaders;
    const vfInfo = getActiveVfInfo();
    const enhanced =
      effectivePresetId !== "baseline" || activeShaders.length > 0 || vfInfo.active;

    // 1. Top Active Pipeline Status Card (always first, zero scrolling)
    const activeName = getPresetDisplayName(effectivePresetId);
    const shaderCountLabel =
      activeShaders.length === 1
        ? tr("pipeline.shaderCountOne")
        : tr("pipeline.shaderCountMany", { count: activeShaders.length });
    const pipelineTitle = tr("pipeline.active", { name: activeName });

    const abTarget = resolveAbToggleTarget({
      activePresetId: effectivePresetId,
      lastNonBaselinePresetId: state.lastNonBaselinePresetId,
      customChain: state.customChain,
      discoveredShaders: state.discoveredShaders,
      telemetryShaders: activeShaders,
    });
    const abTitle = !abTarget.canToggle
      ? tr("pipeline.abUnavailable")
      : abTarget.currentlyEnhanced
        ? tr("pipeline.abToBaseline")
        : tr("pipeline.abToPreset", {
            name: getPresetDisplayName(abTarget.targetPresetId),
          });

    const shaderListNode = el("div", { className: "ql-shader-pills" });
    if (activeShaders.length === 0) {
      shaderListNode.appendChild(
        el("span", {
          className: "ql-muted",
          textContent: tr("pipeline.noShaders"),
        }),
      );
    } else {
      for (const shaderPath of activeShaders) {
        shaderListNode.appendChild(
          el("div", {
            className: "ql-shader-pill",
            "data-role": "active-shader-pill",
            textContent: basenameOf(shaderPath) || shaderPath,
            title: shaderPath,
          }),
        );
      }
    }

    const pipelineCard = el(
      "div",
      {
        className: "ql-pipeline-card",
        "data-role": "active-pipeline",
        "data-enhanced": enhanced ? "true" : "false",
      },
      [
        el("div", { className: "ql-pipeline-head" }, [
          el("div", { className: "ql-pipeline-title-wrap" }, [
            el("span", {
              className: "ql-status-dot",
              "data-active": enhanced ? "true" : "false",
            }),
            el("span", {
              className: "ql-pipeline-title",
              "data-role": "active-pipeline-title",
              textContent: pipelineTitle,
              title: pipelineTitle,
            }),
          ]),
          el("button", {
            type: "button",
            className: "ql-ab-btn",
            "data-role": "ab-toggle",
            "data-active": abTarget.currentlyEnhanced ? "true" : "false",
            disabled: !abTarget.canToggle,
            title: abTitle,
            "aria-label": abTitle,
            textContent: tr("pipeline.abToggle"),
            onClick: () => {
              void toggleAbCompare();
            },
          }),
        ]),
        el("div", { className: "ql-pipeline-block" }, [
          el("div", { className: "ql-row" }, [
            el("span", {
              className: "ql-pipeline-label",
              textContent: tr("pipeline.shadersLabel"),
            }),
            activeShaders.length > 0
              ? el("span", {
                  className: "ql-status-pill",
                  "data-tone": "ready",
                  "data-role": "active-shader-count",
                  textContent: shaderCountLabel,
                })
              : null,
          ]),
          shaderListNode,
        ]),
        el("div", { className: "ql-pipeline-vf-row" }, [
          el("span", {
            className: "ql-pipeline-label",
            textContent: tr("pipeline.vfLabel"),
          }),
          el("span", {
            className: "ql-vf-pill",
            "data-role": "active-vf-status",
            "data-active": vfInfo.active ? "true" : "false",
            textContent: vfInfo.active ? vfInfo.name : tr("vs.mode.off"),
            title: vfInfo.path || undefined,
          }),
        ]),
      ],
    );
    root.appendChild(pipelineCard);

    // 2. Compact Shader Source Block (full-width path row + count/rescan row)
    const fileCountText =
      state.discoveredShaders.length === 1
        ? tr("shader.sourceCountOne")
        : tr("shader.sourceCountMany", {
            count: state.discoveredShaders.length,
          });
    const sourceBar = el(
      "div",
      { className: "ql-source-bar", "data-role": "shader-source-row" },
      [
        el("span", {
          className: "ql-source-path",
          "data-role": "shader-source-path",
          textContent: formatDisplayPath(state.shaderDir),
          title: state.shaderDir,
        }),
        el("div", { className: "ql-source-actions" }, [
          el("span", {
            className: "ql-source-count",
            "data-role": "shader-source-count",
            textContent: fileCountText,
          }),
          el(
            "button",
            {
              type: "button",
              className: "ql-btn ql-btn-xs",
              "data-role": "rescan-btn",
              onClick: () => {
                void scanDirectories();
              },
            },
            [
              el("span", { innerHTML: ICON_REFRESH }),
              el("span", { textContent: tr("shader.rescan") }),
            ],
          ),
        ]),
      ],
    );
    root.appendChild(sourceBar);

    // Zero-shaders 3-step onboarding guide
    if (state.discoveredShaders.length === 0) {
      root.appendChild(
        el(
          "div",
          { className: "ql-onboarding", "data-role": "zero-shader-onboarding" },
          [
            el("span", {
              className: "ql-onboarding-title",
              textContent: tr("onboarding.title"),
            }),
            el("span", {
              className: "ql-onboarding-step",
              textContent: tr("onboarding.step1"),
            }),
            el("span", {
              className: "ql-onboarding-step",
              textContent: tr("onboarding.step2", { dir: state.shaderDir }),
            }),
            el("span", {
              className: "ql-onboarding-step",
              textContent: tr("onboarding.step3"),
            }),
          ],
        ),
      );
    }

    // 3. Presets with Instant Availability Badges & Missing-File Disclosure
    const evaluatedPresets = evaluateAndSortPresets(state.discoveredShaders);
    const readyCount = evaluatedPresets.filter((item) => item.ready).length;
    const presetGrid = el("div", {
      className: "ql-preset-grid",
      "data-role": "preset-list",
    });

    for (const item of evaluatedPresets) {
      const { preset, ready, missing } = item;
      const isActive = effectivePresetId === preset.id;
      const isExpanded = !ready && state.expandedMissingPresetIds.has(preset.id);

      const statusBadge = ready
        ? el(
            "span",
            { className: "ql-status-pill", "data-tone": "ready" },
            [
              el("span", { className: "ql-ready-dot" }),
              el("span", { textContent: tr("preset.ready") }),
            ],
          )
        : el(
            "span",
            { className: "ql-status-pill", "data-tone": "missing" },
            [
              el("span", {
                textContent:
                  missing.length === 1
                    ? tr("preset.missingOne")
                    : tr("preset.missingMany", { count: missing.length }),
              }),
              el("span", {
                className: "ql-chevron-inline",
                "data-open": isExpanded ? "true" : "false",
                innerHTML: ICON_CHEVRON,
              }),
            ],
          );

      const cardChildren = [
        el(
          "button",
          {
            type: "button",
            className: "ql-preset-btn",
            "aria-expanded": !ready ? String(isExpanded) : undefined,
            onClick: () => {
              if (ready) {
                void applyPreset(preset.id);
              } else {
                if (state.expandedMissingPresetIds.has(preset.id)) {
                  state.expandedMissingPresetIds.delete(preset.id);
                } else {
                  state.expandedMissingPresetIds.add(preset.id);
                }
                notifyUI();
              }
            },
          },
          [
            el("div", { className: "ql-preset-top" }, [
              el("span", {
                className: "ql-preset-name",
                textContent: tr(preset.labelKey),
              }),
              statusBadge,
            ]),
            el("span", {
              className: "ql-preset-desc",
              textContent: tr(preset.descKey),
            }),
          ],
        ),
      ];

      if (isExpanded && missing.length > 0) {
        cardChildren.push(
          el(
            "div",
            { className: "ql-missing-panel", "data-role": "missing-files" },
            [
              el("span", {
                className: "ql-missing-caption",
                textContent: tr("preset.missingFilesTitle", {
                  dir: state.shaderDir,
                }),
              }),
              ...missing.map((fileName) =>
                el("span", {
                  className: "ql-missing-file",
                  textContent: fileName,
                  title: fileName,
                }),
              ),
            ],
          ),
        );
      }

      presetGrid.appendChild(
        el(
          "div",
          {
            className: "ql-preset-card",
            "data-preset-id": preset.id,
            "data-availability": ready ? "ready" : "missing",
            "data-active": isActive ? "true" : "false",
          },
          cardChildren,
        ),
      );
    }

    root.appendChild(
      el("div", { className: "ql-section" }, [
        el("div", { className: "ql-head" }, [
          el("h4", { className: "ql-title", textContent: tr("section.presets") }),
          el("span", {
            className: "ql-status-pill",
            "data-tone": "neutral",
            textContent: tr("preset.readySummary", {
              ready: readyCount,
              total: evaluatedPresets.length,
            }),
          }),
        ]),
        presetGrid,
      ]),
    );

    // 4. VapourSynth Interpolation Section
    const seg = el("div", { className: "ql-seg", role: "group" });
    for (const mode of VAPOURSYNTH_MODES) {
      seg.appendChild(
        el("button", {
          type: "button",
          className: "ql-seg-btn",
          "data-vs-mode": mode.id,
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

    if (vfInfo.active) {
      const originLabel =
        vfInfo.origin === "user"
          ? tr("vs.origin.user")
          : tr("vs.origin.bundled");
      vsSection.appendChild(
        el("div", { className: "ql-vs-info", "data-role": "vs-active-info" }, [
          el("span", {
            className: "ql-vs-script-name",
            textContent: tr("vs.activeScript", { name: vfInfo.name }),
            title: vfInfo.path || vfInfo.name,
          }),
          el("span", {
            className: "ql-origin-tag",
            "data-origin": vfInfo.origin || "bundled",
            textContent: originLabel,
          }),
        ]),
      );
    }

    if (state.discoveredVpy.length > 0) {
      const vpyList = el("div", { className: "ql-list" });
      for (const script of state.discoveredVpy) {
        const active =
          vfInfo.active &&
          (state.activeVpyPath === script.path ||
            (vfInfo.path && vfInfo.path === script.path));
        const originLabel =
          script.origin === "user"
            ? tr("vs.origin.user")
            : tr("vs.origin.bundled");
        vpyList.appendChild(
          el("div", { className: "ql-list-item" }, [
            el("div", { className: "ql-row-inline" }, [
              el("span", {
                className: "ql-list-name",
                textContent: script.name,
                title: script.path,
              }),
              el("span", {
                className: "ql-origin-tag",
                "data-origin": script.origin || "bundled",
                textContent: originLabel,
              }),
            ]),
            el("button", {
              type: "button",
              className: "ql-icon-btn",
              "data-active": active ? "true" : "false",
              textContent: active ? tr("vs.btnActive") : tr("vs.btnUse"),
              onClick: () => {
                if (active) {
                  void applyVapourSynthMode("off");
                } else {
                  void applyVapourSynthMode("custom", script.path);
                }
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

    // 5. Advanced Collapsible: Custom Shader Chain (<details>, collapsed by default)
    const chainBody = el("div", { className: "ql-details-body" }, [
      el("div", { className: "ql-row" }, [
        el("button", {
          type: "button",
          className: "ql-btn ql-btn-xs",
          textContent: tr("shader.clear"),
          onClick: () => {
            state.customChain = [];
            void applyCustomChain();
          },
        }),
        el("button", {
          type: "button",
          className: "ql-btn ql-btn-xs ql-btn-primary",
          textContent: tr("shader.applyChain"),
          onClick: () => {
            void applyCustomChain();
          },
        }),
      ]),
    ]);

    if (state.customChain.length === 0) {
      chainBody.appendChild(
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
            el("div", { className: "ql-row-inline" }, [
              el("button", {
                type: "button",
                className: "ql-icon-btn",
                disabled: idx === 0,
                "aria-label": tr("chain.moveUp"),
                title: tr("chain.moveUp"),
                innerHTML: ICON_ARROW_UP,
                onClick: () => {
                  state.customChain = moveChainItem(state.customChain, idx, -1);
                  notifyUI();
                },
              }),
              el("button", {
                type: "button",
                className: "ql-icon-btn",
                disabled: idx === state.customChain.length - 1,
                "aria-label": tr("chain.moveDown"),
                title: tr("chain.moveDown"),
                innerHTML: ICON_ARROW_DOWN,
                onClick: () => {
                  state.customChain = moveChainItem(state.customChain, idx, 1);
                  notifyUI();
                },
              }),
              el("button", {
                type: "button",
                className: "ql-icon-btn",
                "aria-label": tr("chain.remove"),
                title: tr("chain.remove"),
                innerHTML: ICON_REMOVE,
                onClick: () => {
                  state.customChain = state.customChain.filter(
                    (_, i) => i !== idx,
                  );
                  notifyUI();
                },
              }),
            ]),
          ]),
        );
      });
      chainBody.appendChild(activeList);
    }

    if (state.discoveredShaders.length === 0) {
      chainBody.appendChild(
        el("div", {
          className: "ql-muted",
          textContent: tr("shader.noneFound", { dir: state.shaderDir }),
        }),
      );
    } else {
      const discoveredList = el("div", { className: "ql-list" });
      for (const file of state.discoveredShaders) {
        const inChain = state.customChain.includes(file.path);
        const actionLabel = inChain ? tr("chain.remove") : tr("chain.add");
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
              "data-active": inChain ? "true" : "false",
              "aria-label": actionLabel,
              title: actionLabel,
              innerHTML: inChain ? ICON_MINUS : ICON_PLUS,
              onClick: () => {
                if (inChain) {
                  state.customChain = state.customChain.filter(
                    (p) => p !== file.path,
                  );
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
      chainBody.appendChild(discoveredList);
    }

    const customChainDetails = el(
      "details",
      {
        className: "ql-details",
        "data-section": "custom-chain",
        open: state.customChainOpen,
      },
      [
        el("summary", { className: "ql-details-summary" }, [
          el("span", { className: "ql-details-left" }, [
            el("span", {
              className: "ql-details-chevron",
              innerHTML: ICON_CHEVRON,
            }),
            el("span", {
              className: "ql-title",
              textContent: tr("section.customChain"),
            }),
          ]),
          state.customChain.length > 0
            ? el("span", {
                className: "ql-status-pill",
                "data-tone": "neutral",
                textContent: String(state.customChain.length),
              })
            : null,
        ]),
        chainBody,
      ],
    );
    customChainDetails.addEventListener("toggle", () => {
      state.customChainOpen = Boolean(customChainDetails.open);
    });
    root.appendChild(customChainDetails);

    // 6. Advanced Collapsible: Diagnostics (Live Telemetry + 15s Benchmark, collapsed by default)
    const metricValRefs = {};
    const metricCard = (key, label, wide = false) => {
      const valNode = el("span", {
        className: "ql-metric-val",
        textContent: "--",
      });
      metricValRefs[key] = valNode;
      return el(
        "div",
        { className: wide ? "ql-metric ql-metric-wide" : "ql-metric" },
        [
          el("span", { className: "ql-metric-label", textContent: label }),
          valNode,
        ],
      );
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

    const diagSummaryPill = el("span", {
      className: "ql-status-pill",
      "data-tone": "neutral",
      textContent: "",
    });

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
      metricValRefs.delayed.setAttribute(
        "data-tone",
        tel.voDelayed === 0 ? "ok" : "warn",
      );
      metricValRefs.shaders.textContent = String(tel.glslShaders.length);
      metricValRefs.vf.textContent = tel.vf || "--";

      if (state.lastBenchmark) {
        diagSummaryPill.textContent = state.lastBenchmark.badge;
        diagSummaryPill.setAttribute(
          "data-tone",
          state.lastBenchmark.passed ? "ready" : "missing",
        );
      } else {
        diagSummaryPill.textContent = tr("diagnostics.drops", { drops });
        diagSummaryPill.setAttribute("data-tone", drops === 0 ? "ready" : "missing");
      }
    };
    updateTelemetryNodes();

    const benchRow = el("div", { className: "ql-row" }, [
      el("button", {
        type: "button",
        className: "ql-btn ql-btn-primary",
        disabled: state.benchmarking,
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

    const diagBody = el("div", { className: "ql-details-body" }, [
      telemetryGrid,
      benchRow,
    ]);

    if (state.lastBenchmark) {
      const b = state.lastBenchmark;
      diagBody.appendChild(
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

    const diagnosticsDetails = el(
      "details",
      {
        className: "ql-details",
        "data-section": "diagnostics",
        open: state.diagnosticsOpen,
      },
      [
        el("summary", { className: "ql-details-summary" }, [
          el("span", { className: "ql-details-left" }, [
            el("span", {
              className: "ql-details-chevron",
              innerHTML: ICON_CHEVRON,
            }),
            el("span", {
              className: "ql-title",
              textContent: tr("section.diagnostics"),
            }),
          ]),
          diagSummaryPill,
        ]),
        diagBody,
      ],
    );
    diagnosticsDetails.addEventListener("toggle", () => {
      state.diagnosticsOpen = Boolean(diagnosticsDetails.open);
    });
    root.appendChild(diagnosticsDetails);

    container.textContent = "";
    container.appendChild(root);
    return updateTelemetryNodes;
  }

  function renderSettings(container, theme) {
    const shaderInput = el("input", {
      type: "text",
      className: "ql-input",
      "data-field": "shader-dir",
      value: state.shaderDir,
    });
    const vpyInput = el("input", {
      type: "text",
      className: "ql-input",
      "data-field": "vpy-dir",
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
              "data-role": "settings-summary",
              textContent: tr("settings.summary", {
                shaders: state.discoveredShaders.length,
                scripts: state.discoveredVpy.length,
              }),
            }),
            el("div", { className: "ql-row-inline" }, [
              el("button", {
                type: "button",
                className: "ql-btn",
                "data-role": "reset-defaults",
                textContent: tr("settings.resetDefaults"),
                onClick: async () => {
                  state.shaderDir = DEFAULT_SHADER_DIR;
                  state.vpyDir = DEFAULT_VPY_DIR;
                  shaderInput.value = DEFAULT_SHADER_DIR;
                  vpyInput.value = DEFAULT_VPY_DIR;
                  await savePrefs();
                  await scanDirectories();
                  if (ctx.ui && ctx.ui.showToast) {
                    ctx.ui.showToast(tr("settings.resetDone"), "info");
                  }
                },
              }),
              el("button", {
                type: "button",
                className: "ql-btn ql-btn-primary",
                "data-role": "save-paths",
                textContent: tr("settings.save"),
                onClick: async () => {
                  state.shaderDir =
                    shaderInput.value.trim() || DEFAULT_SHADER_DIR;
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
          const theme =
            api && typeof api.getTheme === "function" ? api.getTheme() : ctx.theme;
          updateTelemetryInPlace = renderInspector(container, theme);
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
              const prevShadersKey = state.telemetry.glslShaders.join("\n");
              const prevVf = state.telemetry.vf;
              const nextTel = normalizeTelemetry(raw);
              state.telemetry = nextTel;

              const nextShadersKey = nextTel.glslShaders.join("\n");
              const pipelineChanged =
                prevShadersKey !== nextShadersKey || prevVf !== nextTel.vf;

              if (pipelineChanged) {
                if (
                  state.activePresetId === "baseline" &&
                  nextTel.glslShaders.length > 0
                ) {
                  const inferred = inferPresetIdFromShaders(nextTel.glslShaders);
                  state.activePresetId = inferred;
                  if (inferred !== "baseline" && inferred !== "custom") {
                    state.lastNonBaselinePresetId = inferred;
                  }
                }
                const parsedVf = extractVapourSynthScript(nextTel.vf);
                if (state.vsMode === "off" && parsedVf.active) {
                  state.activeVpyPath = parsedVf.path;
                  state.vsMode = parsedVf.name.toLowerCase().includes("mvtools_60")
                    ? "mvtools-60"
                    : parsedVf.name.toLowerCase().includes("mvtools_display")
                      ? "mvtools-display"
                      : "custom";
                }
                syncToolbarBadge();
                syncTrayStatus();
                notifyUI();
              } else {
                notifyTelemetryUI();
              }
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

  const initialEnhanced =
    getActiveShaderCount() > 0 || state.vsMode !== "off" || initialVf.active;
  ctx.ui.registerSlot("toolbar-action", {
    id: "quality-lab-toolbar",
    title: initialEnhanced ? tr("toolbar.active") : tr("toolbar.baseline"),
    icon: "sparkles",
    active: initialEnhanced,
    badge:
      getActiveShaderCount() > 0
        ? String(getActiveShaderCount())
        : initialVf.active
          ? "VS"
          : undefined,
    order: 10,
    onClick() {
      if (ctx.ui && typeof ctx.ui.openDrawerTab === "function") {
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
          syncTrayStatus();
          notifyUI();
        })
      : null;

  syncToolbarBadge();
  syncTrayStatus();
  void loadPrefs().then(() => scanDirectories());

  return () => {
    listeners.clear();
    telemetryPaintListeners.clear();
    if (typeof unsubLocale === "function") unsubLocale();
    if (ctx.ui && typeof ctx.ui.setTrayStatus === "function") {
      ctx.ui.setTrayStatus(null);
    }
    removeStyle();
  };
}
