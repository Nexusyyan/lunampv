import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { activate } from "./index.js";
import {
  DEFAULT_SHADER_DIR,
  DEFAULT_VPY_DIR,
  SHADER_PRESETS,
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
  normalizeTelemetry,
  resolveAbToggleTarget,
  resolveDefaultConcurrentFrames,
  resolvePresetShaders,
  resolveVpyScriptInfo,
  stripVapourSynthFilter,
} from "./presets.js";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.listeners = new Map();
    this.parentNode = null;
    this.className = "";
    this.value = "";
    this.innerHTML = "";
    this._text = "";
    this.open = false;
  }
  set textContent(val) {
    this._text = String(val ?? "");
    this.children = [];
    this.innerHTML = "";
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k === "open") this.open = true;
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this.attrs.has(k);
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type, evt = {}) {
    const list = this.listeners.get(type) || [];
    for (const fn of list) fn({ target: this, ...evt });
  }
  click() {
    if (this.hasAttribute("disabled")) return;
    this.dispatch("click");
  }
  findAll(predicate, out = []) {
    if (predicate(this)) out.push(this);
    for (const child of this.children) {
      if (child instanceof FakeElement) child.findAll(predicate, out);
    }
    return out;
  }
  findOne(predicate) {
    return this.findAll(predicate)[0] || null;
  }
}

function withFakeDocument(fn) {
  const prevDoc = globalThis.document;
  const head = new FakeElement("head");
  globalThis.document = {
    head,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
    getElementById: (id) =>
      head.findOne((n) => n.getAttribute("id") === id),
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    });
}

function makeLocaleTranslator(dict) {
  return (key, vars) => {
    const raw = dict[key] ?? key;
    if (!vars) return raw;
    return raw.replace(/\{(\w+)\}/g, (_, k) =>
      vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : `{${k}}`,
    );
  };
}

test("quality-lab manifest and bilingual locales are valid with 100% key parity and plugin metadata", () => {
  const manifestRaw = fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8");
  assert.ok(/^[\x09\x0A\x0D\x20-\x7E]+$/.test(manifestRaw), "plugin.json must be pure 7-bit ASCII");
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.id, "quality-lab");
  assert.equal(manifest.apiVersion, "1.0");
  assert.equal(manifest.entry, "index.js");
  assert.equal(manifest.description, "Shader presets, interpolation, GPU stats");
  assert.deepEqual(manifest.slots, [
    "inspector-tab",
    "toolbar-action",
    "settings-tab",
  ]);
  assert.deepEqual(manifest.capabilities, [
    "mpv",
    "storage",
    "fs-read-shaders",
  ]);
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.entry)));

  const en = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, manifest.locales.en), "utf8"),
  );
  const zh = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, manifest.locales["zh-CN"]), "utf8"),
  );
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.equal(en["plugin.name"], "Quality Lab");
  assert.equal(en["plugin.description"], "Shader presets, interpolation, GPU stats");
  assert.ok(zh["plugin.name"].length > 0 && zh["plugin.name"] !== en["plugin.name"]);
  assert.ok(
    zh["plugin.description"].length > 0 &&
      zh["plugin.description"] !== en["plugin.description"],
  );
  assert.equal(en["settings.desc"], undefined, "settings.desc must be removed");
  assert.equal(en["preset.anime4kBalanced.desc"], "Anime, mid GPU");
  assert.equal(en["preset.artcnnC4F16.desc"], "Line art, light");
  for (const [k, v] of Object.entries(en)) {
    assert.equal(typeof v, "string", `en.${k} must be string`);
    assert.ok(v.length > 0, `en.${k} must be non-empty`);
    assert.ok(/^[\x20-\x7E]+$/.test(v), `en.${k} must be pure 7-bit ASCII`);
  }
});

test("quality-lab ships pure ASCII VapourSynth reference templates", () => {
  for (const name of ["mvtools_60.vpy", "mvtools_display.vpy"]) {
    const filePath = path.join(PLUGIN_DIR, "templates", name);
    assert.ok(fs.existsSync(filePath), `Missing template ${name}`);
    const buf = fs.readFileSync(filePath);
    for (let i = 0; i < buf.length; i++) {
      assert.ok(buf[i] <= 127, `${name} contains non-ASCII byte at offset ${i}`);
    }
    const text = buf.toString("utf8");
    assert.match(text, /import vapoursynth as vs/);
    assert.match(text, /core\.mv\.BlockFPS/);
    assert.match(text, /clip\.set_output\(\)/);
  }
});

test("resolvePresetShaders and evaluateAndSortPresets sort ready presets before missing ones", () => {
  assert.equal(SHADER_PRESETS.length, 7);

  const baseline = resolvePresetShaders("baseline", []);
  assert.equal(baseline.ready, true);
  assert.deepEqual(baseline.shaders, []);
  assert.deepEqual(baseline.missing, []);
  assert.equal(baseline.mpvScale.scale, "spline36");

  const discovered = [
    { name: "ArtCNN_C4F16.glsl", path: "/shaders/ArtCNN_C4F16.glsl" },
    { name: "CAS-scaled.glsl", path: "/shaders/CAS-scaled.glsl" },
  ];

  const sorted = evaluateAndSortPresets(discovered);
  assert.deepEqual(
    sorted.map((item) => [item.preset.id, item.ready]),
    [
      ["baseline", true],
      ["artcnn-c4f16", true],
      ["cas-sharpen", true],
      ["anime4k-balanced", false],
      ["anime4k-high", false],
      ["artcnn-c4f32", false],
      ["krig-bilateral", false],
    ],
  );
  const animeMissing = sorted.find((i) => i.preset.id === "anime4k-balanced");
  assert.deepEqual(animeMissing.missing, [
    "Anime4K_Clamp_Highlights.glsl",
    "Anime4K_Restore_CNN_M.glsl",
    "Anime4K_Upscale_CNN_x2_M.glsl",
  ]);

  assert.equal(inferPresetIdFromShaders(["/shaders/ArtCNN_C4F16.glsl"]), "artcnn-c4f16");
  assert.equal(inferPresetIdFromShaders(["/shaders/Custom.glsl"]), "custom");
  assert.equal(inferPresetIdFromShaders([]), "baseline");
});

test("resolveAbToggleTarget picks baseline when enhanced, ready preset when at baseline, or disables when none ready", () => {
  const noShaders = resolveAbToggleTarget({
    activePresetId: "baseline",
    lastNonBaselinePresetId: "anime4k-balanced",
    customChain: [],
    discoveredShaders: [],
    telemetryShaders: [],
  });
  assert.equal(noShaders.canToggle, false);

  const discovered = [
    { name: "ArtCNN_C4F16.glsl", path: "/shaders/ArtCNN_C4F16.glsl" },
  ];
  // Preferred anime4k-balanced is not ready, so it cleanly falls back to ready artcnn-c4f16.
  const fallbackReady = resolveAbToggleTarget({
    activePresetId: "baseline",
    lastNonBaselinePresetId: "anime4k-balanced",
    customChain: [],
    discoveredShaders: discovered,
    telemetryShaders: [],
  });
  assert.equal(fallbackReady.canToggle, true);
  assert.equal(fallbackReady.targetKind, "preset");
  assert.equal(fallbackReady.targetPresetId, "artcnn-c4f16");

  // When enhanced, A/B toggles back to baseline.
  const toBaseline = resolveAbToggleTarget({
    activePresetId: "artcnn-c4f16",
    lastNonBaselinePresetId: "artcnn-c4f16",
    customChain: [],
    discoveredShaders: discovered,
    telemetryShaders: ["/shaders/ArtCNN_C4F16.glsl"],
  });
  assert.equal(toBaseline.canToggle, true);
  assert.equal(toBaseline.currentlyEnhanced, true);
  assert.equal(toBaseline.targetPresetId, "baseline");
});

test("custom shader chain deduplicates, validates extensions, and reorders", () => {
  const chain = buildCustomShaderChain([
    "/s/A.glsl",
    "/s/B.hook",
    "/s/A.glsl",
    "/s/README.txt",
    "   ",
  ]);
  assert.deepEqual(chain, ["/s/A.glsl", "/s/B.hook"]);

  const moved = moveChainItem(chain, 1, -1);
  assert.deepEqual(moved, ["/s/B.hook", "/s/A.glsl"]);
  assert.deepEqual(moveChainItem(moved, 0, -1), moved);
});

test("VapourSynth VF builder, parser, and origin resolver work across Windows and POSIX paths", () => {
  assert.equal(resolveDefaultConcurrentFrames(2), 4);
  assert.equal(resolveDefaultConcurrentFrames(4), 4);
  assert.equal(resolveDefaultConcurrentFrames(6), 6);
  assert.equal(resolveDefaultConcurrentFrames(10), 8);

  const expectedConcurrent = resolveDefaultConcurrentFrames();
  const vf1 = buildVapourSynthVf(
    "mvtools-60",
    "D:\\Media\\vs\\mvtools_60.vpy",
    "format=yuv420p",
  );
  assert.equal(
    vf1,
    `format=yuv420p,vapoursynth=file=%26%D:/Media/vs/mvtools_60.vpy:buffered-frames=4:concurrent-frames=${expectedConcurrent}`,
  );

  const parsedWin = extractVapourSynthScript(vf1);
  assert.equal(parsedWin.active, true);
  assert.equal(parsedWin.path, "D:/Media/vs/mvtools_60.vpy");
  assert.equal(parsedWin.name, "mvtools_60.vpy");

  // Windows path with spaces, comma, and multi-byte UTF-8 segment must frame by UTF-8 byte length
  // and round-trip cleanly through both splitVfEntries and extractVapourSynthScript.
  const unicodeWinPath = "D:\\Media\\My \u5c0f\u660e,Lab\\vs\\mvtools_60.vpy";
  const vfUnicode = buildVapourSynthVf("mvtools-60", unicodeWinPath, "format=yuv420p", {
    concurrentFrames: 4,
  });
  assert.equal(
    vfUnicode,
    `format=yuv420p,vapoursynth=file=%40%D:/Media/My \u5c0f\u660e,Lab/vs/mvtools_60.vpy:buffered-frames=4:concurrent-frames=4`,
  );
  assert.equal(
    extractVapourSynthScript(vfUnicode).path,
    "D:/Media/My \u5c0f\u660e,Lab/vs/mvtools_60.vpy",
  );
  assert.equal(stripVapourSynthFilter(vfUnicode), "format=yuv420p");

  // mpv-normalized POSIX length-prefixed path reported back in telemetry must unwrap cleanly.
  const parsedMpvPosix = extractVapourSynthScript(
    "vapoursynth=file=%38%/opt/mpv/.config/mpv/vs/mvtools_60.vpy:buffered-frames=4:concurrent-frames=8",
  );
  assert.equal(parsedMpvPosix.active, true);
  assert.equal(parsedMpvPosix.path, "/opt/mpv/.config/mpv/vs/mvtools_60.vpy");
  assert.equal(parsedMpvPosix.name, "mvtools_60.vpy");

  const vf2 = buildVapourSynthVf(
    "mvtools-display",
    "/opt/vs/mvtools_display.vpy",
    vf1,
    { concurrentFrames: 8 },
  );
  assert.equal(
    vf2,
    "format=yuv420p,vapoursynth=file=/opt/vs/mvtools_display.vpy:buffered-frames=4:concurrent-frames=8",
  );

  const winTelemetry = normalizeTelemetry({
    glsl_shaders: "C:\\shaders\\a.glsl;D:\\shaders\\b.glsl",
  });
  assert.deepEqual(winTelemetry.glslShaders, [
    "C:\\shaders\\a.glsl",
    "D:\\shaders\\b.glsl",
  ]);

  assert.equal(stripVapourSynthFilter(vf2), "format=yuv420p");
  assert.equal(buildVapourSynthVf("off", null, vf2), "format=yuv420p");
  assert.equal(extractVapourSynthScript("format=yuv420p").active, false);

  const found = findVpyScriptForMode("mvtools-60", [
    { name: "mvtools_display.vpy", path: "/vs/mvtools_display.vpy" },
    { name: "mvtools_60.vpy", path: "/vs/mvtools_60.vpy" },
  ]);
  assert.equal(found, "/vs/mvtools_60.vpy");

  const merged = mergeVpyScripts(
    [
      { name: "mvtools_60.vpy", path: "/user-vs/mvtools_60.vpy" },
      { name: "custom_svp.vpy", path: "/user-vs/custom_svp.vpy" },
    ],
    [
      { name: "mvtools_60.vpy", path: "/bundled/templates/mvtools_60.vpy" },
      { name: "mvtools_display.vpy", path: "/bundled/templates/mvtools_display.vpy" },
    ],
  );
  assert.deepEqual(
    merged.map((m) => [m.name, m.path, m.origin]),
    [
      ["custom_svp.vpy", "/user-vs/custom_svp.vpy", "user"],
      ["mvtools_60.vpy", "/user-vs/mvtools_60.vpy", "user"],
      ["mvtools_display.vpy", "/bundled/templates/mvtools_display.vpy", "bundled"],
    ],
  );

  const userInfo = resolveVpyScriptInfo("mvtools-60", "/user-vs/mvtools_60.vpy", merged, "/bundled");
  assert.equal(userInfo.origin, "user");
  const bundledInfo = resolveVpyScriptInfo("mvtools-display", "", merged, "/bundled");
  assert.equal(bundledInfo.origin, "bundled");
  assert.equal(bundledInfo.name, "mvtools_display.vpy");
});

test("telemetry normalizer and benchmark evaluator handle snake_case and PASS/WARN badges", () => {
  const tel = normalizeTelemetry({
    current_vo: "gpu-next",
    gpu_context: "macvk",
    hwdec_current: "videotoolbox-copy",
    video_width: 1920,
    video_height: 1080,
    osd_width: 2940,
    osd_height: 1846,
    display_fps: 60.0,
    estimated_vf_fps: 59.94,
    vo_drop: 0,
    dec_drop: 0,
    vo_delayed: 1,
    glsl_shaders: ["/s/ArtCNN_C4F16.glsl"],
    vf: "vapoursynth=file=/vs/mvtools_60.vpy",
  });
  assert.equal(formatResolutionFlow(tel), "1920x1080 -> 2940x1846");
  assert.equal(tel.glslShaders.length, 1);

  const pass = evaluateBenchmark({
    vo_drop_delta: 0,
    dec_drop_delta: 0,
    vo_delayed_delta: 0,
    avg_fps: 59.95,
    min_fps: 59.1,
    max_fps: 60.2,
    duration_secs: 15,
  });
  assert.equal(pass.badge, "PASS");
  assert.equal(pass.passed, true);

  const warn = evaluateBenchmark({
    vo_drop_delta: 3,
    dec_drop_delta: 0,
    vo_delayed_delta: 4,
    avg_fps: 54.2,
    min_fps: 42.0,
    max_fps: 60.0,
    duration_secs: 15,
  });
  assert.equal(warn.badge, "WARN");
  assert.equal(warn.passed, false);
});

test("quality-lab inspector UI: active pipeline, preset availability, A/B toggle, non-destructive toolbar, VS errors, and settings reset", async () => {
  const en = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, "locales/en.json"), "utf8"),
  );
  const zh = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, "locales/zh-CN.json"), "utf8"),
  );

  await withFakeDocument(async () => {
    const registered = [];
    const slotPatches = [];
    const toasts = [];
    const mpvProps = [];
    const openedTabs = [];
    const trayStatuses = [];
    let currentDict = en;
    let localeListener = null;
    let shouldFailVf = false;
    let shaderFiles = [];
    let savedPrefs = { shaderDir: "/custom/shaders", vpyDir: "/custom/vs" };

    const ctx = {
      pluginId: "quality-lab",
      rootDir: PLUGIN_DIR,
      locale: "en",
      theme: "dark",
      t: (k, vars) => makeLocaleTranslator(currentDict)(k, vars),
      onLocaleChange: (cb) => {
        localeListener = cb;
        return () => {
          localeListener = null;
        };
      },
      mpv: {
        getCachedTelemetry: () => ({ current_vo: "gpu-next", glsl_shaders: [], vf: "" }),
        subscribeTelemetry: () => () => {},
        setProperty: async (name, value) => {
          if (name === "vf" && shouldFailVf) {
            throw new Error("vapoursynth filter not compiled in");
          }
          mpvProps.push({ name, value });
        },
        runBenchmark: async () => ({ vo_drop_delta: 0, dec_drop_delta: 0, avg_fps: 60 }),
      },
      storage: {
        get: async () => savedPrefs,
        set: async (_k, v) => {
          savedPrefs = v;
        },
      },
      fs: {
        listLocalFiles: async (dir, exts) => {
          if (exts && exts.includes(".glsl")) return shaderFiles;
          if (String(dir).includes("templates")) {
            return [
              { name: "mvtools_60.vpy", path: `${PLUGIN_DIR}/templates/mvtools_60.vpy` },
            ];
          }
          return [];
        },
      },
      ui: {
        showToast: (msg, tone) => toasts.push({ msg, tone }),
        openDrawerTab: (id) => openedTabs.push(id),
        setTrayStatus: (status) => trayStatuses.push(status),
        updateSlot: (id, patch) => slotPatches.push({ id, patch }),
        registerSlot: (slotType, descriptor) => {
          registered.push({ slotType, descriptor });
        },
      },
    };

    const cleanup = activate(ctx);
    assert.deepEqual(
      registered.map((r) => r.slotType),
      ["inspector-tab", "toolbar-action", "settings-tab"],
    );

    const inspectorSlot = registered.find((r) => r.slotType === "inspector-tab");
    const toolbarSlot = registered.find((r) => r.slotType === "toolbar-action");
    const settingsSlot = registered.find((r) => r.slotType === "settings-tab");

    const inspectorEl = new FakeElement("div");
    const unmountInspector = inspectorSlot.descriptor.mount(inspectorEl, {
      getLocale: () => "en",
      getTheme: () => "dark",
      t: ctx.t,
      onUpdate: () => () => {},
      setBadge: () => {},
    });

    await new Promise((r) => setTimeout(r, 15));

    // 1. Zero-shaders state shows onboarding guide, disabled A/B toggle, and collapsed <details>.
    assert.ok(inspectorEl.findOne((n) => n.getAttribute("data-role") === "active-pipeline"));
    assert.ok(inspectorEl.findOne((n) => n.getAttribute("data-role") === "zero-shader-onboarding"));
    const abDisabled = inspectorEl.findOne((n) => n.getAttribute("data-role") === "ab-toggle");
    assert.equal(abDisabled.hasAttribute("disabled"), true);

    const detailsEls = inspectorEl.findAll((n) => n.tagName === "DETAILS");
    assert.equal(detailsEls.length, 2);
    assert.equal(detailsEls[0].hasAttribute("open"), false);
    assert.equal(detailsEls[1].hasAttribute("open"), false);

    // 2. Clicking an unavailable preset reveals exact missing filenames WITHOUT firing a warning toast!
    const missingCard = inspectorEl.findOne(
      (n) => n.getAttribute("data-preset-id") === "artcnn-c4f16",
    );
    assert.equal(missingCard.getAttribute("data-availability"), "missing");
    const toastsBeforeMissingClick = toasts.length;
    missingCard.findOne((n) => n.tagName === "BUTTON").click();
    assert.equal(toasts.length, toastsBeforeMissingClick, "Must not pop surprise toast on missing preset click");
    const missingPanel = inspectorEl.findOne(
      (n) => n.getAttribute("data-role") === "missing-files",
    );
    assert.ok(missingPanel);
    assert.match(missingPanel.textContent, /ArtCNN_C4F16\.glsl/);

    // 3. Populate shaders on disk and click Rescan -> onboarding vanishes, ArtCNN C4F16 sorted into Ready group!
    shaderFiles = [
      { name: "ArtCNN_C4F16.glsl", path: "/shaders/ArtCNN_C4F16.glsl" },
    ];
    inspectorEl.findOne((n) => n.getAttribute("data-role") === "rescan-btn").click();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(
      inspectorEl.findOne((n) => n.getAttribute("data-role") === "zero-shader-onboarding"),
      null,
    );
    const presetCards = inspectorEl.findAll((n) => n.getAttribute("data-preset-id") !== null);
    assert.equal(presetCards[0].getAttribute("data-preset-id"), "baseline");
    assert.equal(presetCards[1].getAttribute("data-preset-id"), "artcnn-c4f16");
    assert.equal(presetCards[1].getAttribute("data-availability"), "ready");

    // 4. Apply ArtCNN C4F16 in 1 click -> Active Pipeline lists ArtCNN_C4F16.glsl, toolbar active=true, tray localized!
    presetCards[1].findOne((n) => n.tagName === "BUTTON").click();
    await new Promise((r) => setTimeout(r, 15));

    const shaderPills = inspectorEl.findAll(
      (n) => n.getAttribute("data-role") === "active-shader-pill",
    );
    assert.deepEqual(
      shaderPills.map((p) => p.textContent),
      ["ArtCNN_C4F16.glsl"],
    );
    assert.equal(
      inspectorEl.findOne((n) => n.getAttribute("data-role") === "active-pipeline-title")
        .textContent,
      "Active: ArtCNN C4F16",
    );
    assert.equal(
      inspectorEl.findOne((n) => n.getAttribute("data-role") === "active-shader-count")
        .textContent,
      "1 shader",
    );
    assert.equal(slotPatches.at(-1).patch.active, true);
    assert.equal(trayStatuses.at(-1).text, "Quality Lab: ArtCNN C4F16");

    // 5. Toolbar click is NON-DESTRUCTIVE: opens inspector drawer and keeps active shaders intact!
    const propsCountBeforeToolbar = mpvProps.length;
    toolbarSlot.descriptor.onClick();
    assert.equal(openedTabs.at(-1), "quality-lab-inspector");
    assert.equal(
      mpvProps.length,
      propsCountBeforeToolbar,
      "Toolbar click must never destructively reset shaders to baseline",
    );

    // 6. A/B Toggle switches to Baseline and back to ArtCNN C4F16 in 1 click each!
    const abActive = inspectorEl.findOne((n) => n.getAttribute("data-role") === "ab-toggle");
    assert.equal(abActive.hasAttribute("disabled"), false);
    abActive.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      inspectorEl.findAll((n) => n.getAttribute("data-role") === "active-shader-pill").length,
      0,
    );
    assert.equal(slotPatches.at(-1).patch.active, false);

    inspectorEl.findOne((n) => n.getAttribute("data-role") === "ab-toggle").click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      inspectorEl.findAll((n) => n.getAttribute("data-role") === "active-shader-pill").length,
      1,
    );

    // 7. Locale change to zh-CN immediately re-localizes tray status!
    currentDict = zh;
    localeListener("zh-CN");
    const expectedZhTray = zh["tray.status"]
      .replace("{plugin}", zh["plugin.name"])
      .replace("{detail}", "ArtCNN C4F16");
    assert.equal(trayStatuses.at(-1).text, expectedZhTray);
    assert.notEqual(trayStatuses.at(-1).text, "Quality Lab: ArtCNN C4F16");
    currentDict = en;
    localeListener("en");

    // 8. VapourSynth error handling catches mpv.setProperty errors cleanly and shows localized toast.
    shouldFailVf = true;
    const vs60Btn = inspectorEl.findOne(
      (n) => n.getAttribute("data-vs-mode") === "mvtools-60",
    );
    vs60Btn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(toasts.at(-1).msg, en["vs.unavailable"]);
    assert.equal(toasts.at(-1).tone, "error");
    assert.equal(
      inspectorEl.findOne((n) => n.getAttribute("data-role") === "active-vf-status").textContent,
      "Off",
    );

    // When mpv accepts VapourSynth, active script & origin ("Built-in template") appear!
    shouldFailVf = false;
    inspectorEl.findOne((n) => n.getAttribute("data-vs-mode") === "mvtools-60").click();
    await new Promise((r) => setTimeout(r, 15));
    const vsInfo = inspectorEl.findOne((n) => n.getAttribute("data-role") === "vs-active-info");
    assert.ok(vsInfo);
    assert.match(vsInfo.textContent, /mvtools_60\.vpy/);
    assert.match(vsInfo.textContent, /Built-in template/);

    // 9. Custom chain buttons use inline SVG icons with localized aria-label (zero raw ^ v x + -).
    const chainAddBtn = inspectorEl.findOne(
      (n) => n.getAttribute("aria-label") === en["chain.add"],
    );
    assert.ok(chainAddBtn);
    assert.match(chainAddBtn.innerHTML, /^<svg /);
    assert.equal(chainAddBtn.textContent, "");

    // 10. Settings tab has localized summary, NO settings.desc, and working Reset defaults button.
    const settingsEl = new FakeElement("div");
    const unmountSettings = settingsSlot.descriptor.mount(settingsEl, {
      getLocale: () => "en",
      getTheme: () => "dark",
      t: ctx.t,
      onUpdate: () => () => {},
      setBadge: () => {},
    });
    assert.match(
      settingsEl.findOne((n) => n.getAttribute("data-role") === "settings-summary").textContent,
      /1 shaders, 1 \.vpy/,
    );
    settingsEl.findOne((n) => n.getAttribute("data-role") === "reset-defaults").click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(savedPrefs.shaderDir, DEFAULT_SHADER_DIR);
    assert.equal(savedPrefs.vpyDir, DEFAULT_VPY_DIR);

    unmountSettings();
    unmountInspector();
    cleanup();
    assert.equal(trayStatuses.at(-1), null);
  });
});
