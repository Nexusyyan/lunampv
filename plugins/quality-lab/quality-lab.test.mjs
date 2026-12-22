import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { activate } from "./index.js";
import {
  SHADER_PRESETS,
  buildCustomShaderChain,
  buildVapourSynthVf,
  evaluateBenchmark,
  findVpyScriptForMode,
  formatResolutionFlow,
  mergeVpyScripts,
  moveChainItem,
  normalizeTelemetry,
  resolvePresetShaders,
  stripVapourSynthFilter,
} from "./presets.js";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

test("quality-lab manifest and bilingual locales are valid with 100% key parity", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"),
  );
  assert.equal(manifest.id, "quality-lab");
  assert.equal(manifest.apiVersion, "1.0");
  assert.equal(manifest.entry, "index.js");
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

test("resolvePresetShaders handles Baseline, complete presets, and missing shader hints", () => {
  assert.equal(SHADER_PRESETS.length, 7);

  const baseline = resolvePresetShaders("baseline", []);
  assert.equal(baseline.ready, true);
  assert.deepEqual(baseline.shaders, []);
  assert.deepEqual(baseline.missing, []);
  assert.equal(baseline.mpvScale.scale, "spline36");

  const missingAnime = resolvePresetShaders("anime4k-balanced", []);
  assert.equal(missingAnime.ready, false);
  assert.equal(missingAnime.missing.length, 3);

  const discovered = [
    { name: "Anime4K_Clamp_Highlights.glsl", path: "/shaders/Anime4K_Clamp_Highlights.glsl" },
    { name: "Anime4K_Restore_CNN_M.glsl", path: "/shaders/Anime4K_Restore_CNN_M.glsl" },
    { name: "Anime4K_Upscale_CNN_x2_M.glsl", path: "/shaders/Anime4K_Upscale_CNN_x2_M.glsl" },
    { name: "ArtCNN_C4F16.glsl", path: "/shaders/ArtCNN_C4F16.glsl" },
    { name: "KrigBilateral.glsl", path: "/shaders/KrigBilateral.glsl" },
    { name: "CAS-scaled.glsl", path: "/shaders/CAS-scaled.glsl" },
  ];

  const animeBalanced = resolvePresetShaders("anime4k-balanced", discovered);
  assert.equal(animeBalanced.ready, true);
  assert.equal(animeBalanced.shaders.length, 3);

  const artcnn16 = resolvePresetShaders("artcnn-c4f16", discovered);
  assert.equal(artcnn16.ready, true);
  assert.deepEqual(artcnn16.shaders, ["/shaders/ArtCNN_C4F16.glsl"]);

  const artcnn32 = resolvePresetShaders("artcnn-c4f32", discovered);
  assert.equal(artcnn32.ready, false);
  assert.deepEqual(artcnn32.missing, ["ArtCNN_C4F32.glsl"]);

  const krig = resolvePresetShaders("krig-bilateral", discovered);
  assert.equal(krig.ready, true);
  const cas = resolvePresetShaders("cas-sharpen", discovered);
  assert.equal(cas.ready, true);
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

test("VapourSynth VF builder escapes paths and preserves non-VS filters", () => {
  const vf1 = buildVapourSynthVf(
    "mvtools-60",
    "D:\\Media\\vs\\mvtools_60.vpy",
    "format=yuv420p",
  );
  assert.equal(
    vf1,
    "format=yuv420p,vapoursynth=file=D\\:/Media/vs/mvtools_60.vpy:buffered-frames=4:concurrent-frames=4",
  );

  // Replacing existing vapoursynth filter does not duplicate it.
  const vf2 = buildVapourSynthVf(
    "mvtools-display",
    "/opt/vs/mvtools_display.vpy",
    vf1,
  );
  assert.equal(
    vf2,
    "format=yuv420p,vapoursynth=file=/opt/vs/mvtools_display.vpy:buffered-frames=4:concurrent-frames=4",
  );

  // Turning off removes only vapoursynth filter.
  assert.equal(stripVapourSynthFilter(vf2), "format=yuv420p");
  assert.equal(buildVapourSynthVf("off", null, vf2), "format=yuv420p");

  const found = findVpyScriptForMode("mvtools-60", [
    { name: "mvtools_display.vpy", path: "/vs/mvtools_display.vpy" },
    { name: "mvtools_60.vpy", path: "/vs/mvtools_60.vpy" },
  ]);
  assert.equal(found, "/vs/mvtools_60.vpy");

  // Basename deduplication keeps user overrides over bundled templates without duplicate labels.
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

test("quality-lab activate(ctx) registers all 3 slots and cleans up cleanly", async () => {
  const registered = [];
  let openedTab = null;

  const ctx = {
    pluginId: "quality-lab",
    rootDir: PLUGIN_DIR,
    locale: "en",
    theme: "dark",
    t: (k) => k,
    mpv: {
      getCachedTelemetry: () => ({ current_vo: "gpu-next", glsl_shaders: [] }),
      subscribeTelemetry: () => () => {},
      setProperty: async () => {},
      runBenchmark: async () => ({ vo_drop_delta: 0, dec_drop_delta: 0, avg_fps: 60 }),
    },
    storage: {
      get: async () => null,
      set: async () => {},
    },
    fs: {
      listLocalFiles: async () => [],
    },
    ui: {
      showToast: () => {},
      openDrawerTab: (id) => {
        openedTab = id;
      },
      updateSlot: () => {},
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

  // Clicking toolbar when at baseline opens the inspector drawer tab.
  const toolbar = registered.find((r) => r.slotType === "toolbar-action");
  toolbar.descriptor.onClick();
  assert.equal(openedTab, "quality-lab-inspector");

  cleanup();
});
