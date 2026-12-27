// Quality Lab pure logic: shader presets, VapourSynth VF builder, and telemetry helpers.

export const DEFAULT_SHADER_DIR = "~/.config/mpv/shaders";
export const DEFAULT_VPY_DIR = "~/.config/mpv/vs";

export const SHADER_EXTENSIONS = [".glsl", ".hook"];
export const VPY_EXTENSIONS = [".vpy"];

export const SHADER_PRESETS = Object.freeze([
  {
    id: "baseline",
    labelKey: "preset.baseline.title",
    descKey: "preset.baseline.desc",
    scale: "spline36",
    cscale: "spline36",
    dscale: "mitchell",
    slots: [],
  },
  {
    id: "anime4k-balanced",
    labelKey: "preset.anime4kBalanced.title",
    descKey: "preset.anime4kBalanced.desc",
    scale: "spline36",
    cscale: "spline36",
    dscale: "mitchell",
    slots: [
      {
        label: "Anime4K_Clamp_Highlights.glsl",
        candidates: ["anime4k_clamp_highlights.glsl"],
      },
      {
        label: "Anime4K_Restore_CNN_M.glsl",
        candidates: [
          "anime4k_restore_cnn_m.glsl",
          "anime4k_restore_cnn_soft_m.glsl",
        ],
      },
      {
        label: "Anime4K_Upscale_CNN_x2_M.glsl",
        candidates: [
          "anime4k_upscale_cnn_x2_m.glsl",
          "anime4k_upscale_denoise_cnn_x2_m.glsl",
        ],
      },
    ],
  },
  {
    id: "anime4k-high",
    labelKey: "preset.anime4kHigh.title",
    descKey: "preset.anime4kHigh.desc",
    scale: "spline36",
    cscale: "spline36",
    dscale: "mitchell",
    slots: [
      {
        label: "Anime4K_Clamp_Highlights.glsl",
        candidates: ["anime4k_clamp_highlights.glsl"],
      },
      {
        label: "Anime4K_Restore_CNN_VL.glsl",
        candidates: [
          "anime4k_restore_cnn_vl.glsl",
          "anime4k_restore_cnn_soft_vl.glsl",
          "anime4k_restore_cnn_l.glsl",
        ],
      },
      {
        label: "Anime4K_Upscale_CNN_x2_VL.glsl",
        candidates: [
          "anime4k_upscale_cnn_x2_vl.glsl",
          "anime4k_upscale_cnn_x2_l.glsl",
        ],
      },
      {
        label: "Anime4K_AutoDownscalePre_x2.glsl",
        candidates: ["anime4k_autodownscalepre_x2.glsl"],
      },
      {
        label: "Anime4K_Upscale_CNN_x2_M.glsl",
        candidates: ["anime4k_upscale_cnn_x2_m.glsl"],
      },
    ],
  },
  {
    id: "artcnn-c4f16",
    labelKey: "preset.artcnnC4F16.title",
    descKey: "preset.artcnnC4F16.desc",
    scale: "spline36",
    cscale: "spline36",
    dscale: "mitchell",
    slots: [
      {
        label: "ArtCNN_C4F16.glsl",
        candidates: [
          "artcnn_c4f16.glsl",
          "artcnn_c4f16_dn.glsl",
          "artcnn_c4f16_ds.glsl",
        ],
      },
    ],
  },
  {
    id: "artcnn-c4f32",
    labelKey: "preset.artcnnC4F32.title",
    descKey: "preset.artcnnC4F32.desc",
    scale: "spline36",
    cscale: "spline36",
    dscale: "mitchell",
    slots: [
      {
        label: "ArtCNN_C4F32.glsl",
        candidates: [
          "artcnn_c4f32.glsl",
          "artcnn_c4f32_dn.glsl",
          "artcnn_c4f32_ds.glsl",
        ],
      },
    ],
  },
  {
    id: "krig-bilateral",
    labelKey: "preset.krigBilateral.title",
    descKey: "preset.krigBilateral.desc",
    scale: "spline36",
    cscale: "spline36",
    dscale: "mitchell",
    slots: [
      {
        label: "KrigBilateral.glsl",
        candidates: ["krigbilateral.glsl"],
      },
    ],
  },
  {
    id: "cas-sharpen",
    labelKey: "preset.casSharpen.title",
    descKey: "preset.casSharpen.desc",
    scale: "spline36",
    cscale: "spline36",
    dscale: "mitchell",
    slots: [
      {
        label: "CAS-scaled.glsl",
        candidates: ["cas-scaled.glsl", "cas.glsl", "amd-fsr-cas.glsl"],
      },
    ],
  },
]);

export const VAPOURSYNTH_MODES = Object.freeze([
  { id: "off", labelKey: "vs.mode.off", templateFile: null },
  {
    id: "mvtools-60",
    labelKey: "vs.mode.mvtools60",
    templateFile: "mvtools_60.vpy",
  },
  {
    id: "mvtools-display",
    labelKey: "vs.mode.mvtoolsDisplay",
    templateFile: "mvtools_display.vpy",
  },
]);

export function basenameOf(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return "";
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function extnameOf(filePath) {
  const base = basenameOf(filePath);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function normalizeFileEntries(entries, allowedExtensions = null) {
  if (!Array.isArray(entries)) return [];
  const allowSet = Array.isArray(allowedExtensions)
    ? new Set(allowedExtensions.map((e) => e.toLowerCase()))
    : null;
  const seen = new Set();
  const result = [];
  for (const raw of entries) {
    const filePath = typeof raw === "string" ? raw : raw && typeof raw.path === "string" ? raw.path : "";
    if (!filePath) continue;
    const ext = extnameOf(filePath);
    if (allowSet && !allowSet.has(ext)) continue;
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    const name =
      raw && typeof raw === "object" && typeof raw.name === "string" && raw.name.length > 0
        ? raw.name
        : basenameOf(filePath);
    const size = raw && typeof raw === "object" && typeof raw.size === "number" ? raw.size : null;
    result.push({ name, path: filePath, ext, size });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export function mergeVpyScripts(userEntries, bundledEntries) {
  const seenNames = new Set();
  const merged = [];
  const append = (rawList, origin) => {
    for (const item of normalizeFileEntries(rawList, VPY_EXTENSIONS)) {
      const key = item.name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      merged.push({ ...item, origin });
    }
  };
  append(userEntries, "user");
  append(bundledEntries, "bundled");
  return merged.sort((a, b) => a.name.localeCompare(b.name));
}

export function resolvePresetShaders(presetId, discoveredFiles) {
  const preset = SHADER_PRESETS.find((p) => p.id === presetId) || SHADER_PRESETS[0];
  const files = normalizeFileEntries(discoveredFiles, SHADER_EXTENSIONS);
  const byLowerName = new Map();
  for (const f of files) {
    const key = f.name.toLowerCase();
    if (!byLowerName.has(key)) byLowerName.set(key, f.path);
  }

  const matched = [];
  const missing = [];

  for (const slot of preset.slots) {
    let foundPath = null;
    for (const candidate of slot.candidates) {
      const exact = byLowerName.get(candidate.toLowerCase());
      if (exact) {
        foundPath = exact;
        break;
      }
    }
    if (!foundPath) {
      const stem = slot.label.replace(/\.[^.]+$/, "").toLowerCase();
      for (const f of files) {
        if (f.name.toLowerCase().includes(stem)) {
          foundPath = f.path;
          break;
        }
      }
    }
    if (foundPath) {
      matched.push(foundPath);
    } else {
      missing.push(slot.label);
    }
  }

  return {
    preset,
    ready: missing.length === 0,
    shaders: matched,
    missing,
    mpvScale: {
      scale: preset.scale,
      cscale: preset.cscale,
      dscale: preset.dscale,
    },
  };
}

export function evaluateAndSortPresets(discoveredFiles) {
  const evaluated = SHADER_PRESETS.map((preset) =>
    resolvePresetShaders(preset.id, discoveredFiles),
  );
  const readyItems = [];
  const missingItems = [];
  for (const item of evaluated) {
    if (item.ready) {
      readyItems.push(item);
    } else {
      missingItems.push(item);
    }
  }
  return [...readyItems, ...missingItems];
}

export function inferPresetIdFromShaders(activeShaderPaths) {
  if (!Array.isArray(activeShaderPaths) || activeShaderPaths.length === 0) {
    return "baseline";
  }
  const activeNames = activeShaderPaths
    .map((p) => basenameOf(String(p || "")).toLowerCase())
    .filter(Boolean);
  if (activeNames.length === 0) return "baseline";

  for (const preset of SHADER_PRESETS) {
    if (preset.id === "baseline" || preset.slots.length !== activeNames.length) {
      continue;
    }
    let allMatch = true;
    for (let i = 0; i < preset.slots.length; i++) {
      const slot = preset.slots[i];
      const name = activeNames[i];
      const stem = slot.label.replace(/\.[^.]+$/, "").toLowerCase();
      const matched =
        slot.candidates.some((c) => c.toLowerCase() === name) ||
        name.includes(stem);
      if (!matched) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return preset.id;
  }

  return "custom";
}

export function resolveAbToggleTarget(options) {
  const opts = options && typeof options === "object" ? options : {};
  const activePresetId = opts.activePresetId || "baseline";
  const lastNonBaselinePresetId = opts.lastNonBaselinePresetId || "";
  const customChain = Array.isArray(opts.customChain) ? opts.customChain : [];
  const discoveredShaders = Array.isArray(opts.discoveredShaders)
    ? opts.discoveredShaders
    : [];
  const telemetryShaders = Array.isArray(opts.telemetryShaders)
    ? opts.telemetryShaders
    : [];

  const currentlyEnhanced =
    activePresetId !== "baseline" || telemetryShaders.length > 0;
  if (currentlyEnhanced) {
    return {
      canToggle: true,
      currentlyEnhanced: true,
      targetKind: "baseline",
      targetPresetId: "baseline",
    };
  }

  if (lastNonBaselinePresetId === "custom" && customChain.length > 0) {
    return {
      canToggle: true,
      currentlyEnhanced: false,
      targetKind: "custom",
      targetPresetId: "custom",
    };
  }

  if (
    lastNonBaselinePresetId &&
    lastNonBaselinePresetId !== "baseline" &&
    lastNonBaselinePresetId !== "custom"
  ) {
    const preferred = resolvePresetShaders(
      lastNonBaselinePresetId,
      discoveredShaders,
    );
    if (preferred.ready) {
      return {
        canToggle: true,
        currentlyEnhanced: false,
        targetKind: "preset",
        targetPresetId: preferred.preset.id,
      };
    }
  }

  for (const preset of SHADER_PRESETS) {
    if (preset.id === "baseline") continue;
    const candidate = resolvePresetShaders(preset.id, discoveredShaders);
    if (candidate.ready) {
      return {
        canToggle: true,
        currentlyEnhanced: false,
        targetKind: "preset",
        targetPresetId: candidate.preset.id,
      };
    }
  }

  if (customChain.length > 0) {
    return {
      canToggle: true,
      currentlyEnhanced: false,
      targetKind: "custom",
      targetPresetId: "custom",
    };
  }

  return {
    canToggle: false,
    currentlyEnhanced: false,
    targetKind: null,
    targetPresetId: null,
  };
}

export function buildCustomShaderChain(paths) {
  if (!Array.isArray(paths)) return [];
  const seen = new Set();
  const chain = [];
  for (const raw of paths) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ext = extnameOf(trimmed);
    if (!SHADER_EXTENSIONS.includes(ext)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    chain.push(trimmed);
  }
  return chain;
}

export function moveChainItem(chain, index, delta) {
  if (!Array.isArray(chain)) return [];
  const target = index + delta;
  if (index < 0 || index >= chain.length || target < 0 || target >= chain.length) {
    return [...chain];
  }
  const next = [...chain];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  return next;
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  let bytes = 0;
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i);
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  return bytes;
}

function readMpvLengthPrefixed(str, startIdx) {
  if (str[startIdx] !== "%") return null;
  const match = /^%(\d+)%/.exec(str.slice(startIdx));
  if (!match) return null;
  const targetBytes = Number(match[1]);
  if (!Number.isFinite(targetBytes) || targetBytes < 0) return null;
  const bodyStart = startIdx + match[0].length;
  let pos = bodyStart;
  let seenBytes = 0;
  while (pos < str.length && seenBytes < targetBytes) {
    const cp = str.codePointAt(pos);
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (seenBytes + charBytes > targetBytes) break;
    seenBytes += charBytes;
    pos += cp > 0xffff ? 2 : 1;
  }
  return {
    value: str.slice(bodyStart, pos),
    nextIndex: pos,
  };
}

export function escapeMpvFilterPath(filePath) {
  if (typeof filePath !== "string") return "";
  // Normalize Windows backslashes to forward slashes (accepted by libmpv and VapourSynth on Windows).
  // mpv's obj-settings filter parser does not recognize backslash-escaped colons (e.g. C\:/... returns
  // MPV_ERROR_OPTION_ERROR), so frame paths containing delimiters, quotes, spaces, or '%' with mpv's
  // native %<utf8-byte-length>% syntax.
  const normalized = filePath.trim().replace(/\\/g, "/");
  if (!normalized) return "";
  if (/[:,='"%\[\]\s]/.test(normalized)) {
    return `%${utf8ByteLength(normalized)}%${normalized}`;
  }
  return normalized;
}

function splitEscaped(str, delimiter) {
  const parts = [];
  let current = "";
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "%") {
      const framed = readMpvLengthPrefixed(str, i);
      if (framed) {
        current += str.slice(i, framed.nextIndex);
        i = framed.nextIndex - 1;
        continue;
      }
    }
    if (ch === delimiter) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function splitVfEntries(vfString) {
  if (typeof vfString !== "string" || vfString.trim().length === 0) return [];
  return splitEscaped(vfString, ",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function stripVapourSynthFilter(currentVf) {
  const entries = splitVfEntries(currentVf);
  const kept = entries.filter((item) => !/^vapoursynth(?==|$)/i.test(item));
  return kept.join(",");
}

export function resolveDefaultConcurrentFrames(hwCoresOverride) {
  const hwCores =
    typeof hwCoresOverride === "number" && hwCoresOverride > 0
      ? Math.round(hwCoresOverride)
      : typeof navigator !== "undefined" &&
          typeof navigator.hardwareConcurrency === "number" &&
          navigator.hardwareConcurrency > 0
        ? Math.round(navigator.hardwareConcurrency)
        : 8;
  return Math.min(8, Math.max(4, hwCores));
}

export function buildVapourSynthVf(mode, scriptPath, currentVf = "", options = {}) {
  const cleaned = stripVapourSynthFilter(currentVf);
  if (!mode || mode === "off") {
    return cleaned;
  }
  if (typeof scriptPath !== "string" || scriptPath.trim().length === 0) {
    return cleaned;
  }
  const bufferedFrames =
    typeof options.bufferedFrames === "number" && options.bufferedFrames >= 1
      ? Math.round(options.bufferedFrames)
      : 4;
  const defaultConcurrent = resolveDefaultConcurrentFrames();
  const concurrentFrames =
    typeof options.concurrentFrames === "number" && options.concurrentFrames >= 1
      ? Math.round(options.concurrentFrames)
      : defaultConcurrent;
  const escaped = escapeMpvFilterPath(scriptPath);
  const vsFilter = `vapoursynth=file=${escaped}:buffered-frames=${bufferedFrames}:concurrent-frames=${concurrentFrames}`;
  return cleaned.length > 0 ? `${cleaned},${vsFilter}` : vsFilter;
}

export function findVpyScriptForMode(mode, discoveredScripts) {
  const entry = VAPOURSYNTH_MODES.find((m) => m.id === mode);
  if (!entry || !entry.templateFile) return null;
  const target = entry.templateFile.toLowerCase();
  const files = normalizeFileEntries(discoveredScripts, VPY_EXTENSIONS);
  const exact = files.find((f) => f.name.toLowerCase() === target);
  if (exact) return exact.path;
  const stem = target.replace(/\.vpy$/, "");
  const fuzzy = files.find((f) => f.name.toLowerCase().includes(stem));
  return fuzzy ? fuzzy.path : null;
}

export function extractVapourSynthScript(vfString) {
  const entries = splitVfEntries(vfString);
  const vsEntry = entries.find((item) => /^vapoursynth(?==|$)/i.test(item));
  if (!vsEntry) {
    return { active: false, path: "", name: "" };
  }
  const eqIdx = vsEntry.indexOf("=");
  if (eqIdx < 0) {
    return { active: true, path: "", name: "vapoursynth" };
  }
  const body = vsEntry.slice(eqIdx + 1);
  const params = splitEscaped(body, ":");
  let rawPath = "";
  for (const param of params) {
    const trimmed = param.trim();
    if (/^file=/i.test(trimmed)) {
      rawPath = trimmed.slice(5);
      break;
    }
  }
  if (!rawPath && params.length > 0 && !params[0].includes("=")) {
    rawPath = params[0].trim();
  }
  const trimmedRaw = rawPath.trim();
  const framed = readMpvLengthPrefixed(trimmedRaw, 0);
  const unescaped =
    framed && framed.nextIndex === trimmedRaw.length
      ? framed.value.trim()
      : trimmedRaw
          .replace(/\\([:,='"])/g, "$1")
          .replace(/^['"]|['"]$/g, "")
          .trim();
  return {
    active: true,
    path: unescaped,
    name: basenameOf(unescaped) || "vapoursynth",
  };
}

export function resolveVpyScriptInfo(modeId, activePath, discoveredScripts, rootDir = "") {
  const list = Array.isArray(discoveredScripts) ? discoveredScripts : [];
  const norm = (p) => (typeof p === "string" ? p.replace(/\\/g, "/") : "");
  const cleanRoot = norm(rootDir).replace(/\/+$/, "");
  const templatesPrefix = cleanRoot ? `${cleanRoot}/templates/` : "";

  const inferOrigin = (scriptPath, fallback = "user") => {
    const nPath = norm(scriptPath);
    if (!nPath) return fallback;
    const matchByPath = list.find((s) => s && norm(s.path) === nPath);
    if (matchByPath && (matchByPath.origin === "user" || matchByPath.origin === "bundled")) {
      return matchByPath.origin;
    }
    if (templatesPrefix && nPath.startsWith(templatesPrefix)) {
      return "bundled";
    }
    const base = basenameOf(nPath).toLowerCase();
    const matchByName = list.find(
      (s) => s && typeof s.name === "string" && s.name.toLowerCase() === base,
    );
    if (matchByName && (matchByName.origin === "user" || matchByName.origin === "bundled")) {
      return matchByName.origin;
    }
    return fallback;
  };

  if (typeof activePath === "string" && activePath.trim().length > 0) {
    const trimmed = activePath.trim();
    return {
      path: trimmed,
      name: basenameOf(trimmed),
      origin: inferOrigin(trimmed, "user"),
    };
  }

  if (modeId && modeId !== "off") {
    const matchedPath = findVpyScriptForMode(modeId, list);
    if (matchedPath) {
      return {
        path: matchedPath,
        name: basenameOf(matchedPath),
        origin: inferOrigin(matchedPath, "user"),
      };
    }
    const modeDef = VAPOURSYNTH_MODES.find((m) => m.id === modeId);
    if (modeDef && modeDef.templateFile && cleanRoot) {
      const bundledPath = `${cleanRoot}/templates/${modeDef.templateFile}`;
      return {
        path: bundledPath,
        name: modeDef.templateFile,
        origin: "bundled",
      };
    }
  }

  return null;
}

function readNum(obj, snake, camel, fallback = 0) {
  if (!obj || typeof obj !== "object") return fallback;
  const val = obj[snake] !== undefined ? obj[snake] : obj[camel];
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function readStr(obj, snake, camel, fallback = "") {
  if (!obj || typeof obj !== "object") return fallback;
  const val = obj[snake] !== undefined ? obj[snake] : obj[camel];
  return typeof val === "string" ? val : fallback;
}

export function normalizeTelemetry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const shadersRaw = src.glsl_shaders !== undefined ? src.glsl_shaders : src.glslShaders;
  let shaderList = [];
  if (Array.isArray(shadersRaw)) {
    shaderList = shadersRaw.filter((s) => typeof s === "string" && s.trim().length > 0);
  } else if (typeof shadersRaw === "string" && shadersRaw.trim().length > 0) {
    const trimmed = shadersRaw.trim();
    const isWindowsList = trimmed.includes(";") || /(?:^|;)[A-Za-z]:[\\/]/.test(trimmed);
    shaderList = (isWindowsList ? trimmed.split(";") : trimmed.split(":"))
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return {
    currentVo: readStr(src, "current_vo", "currentVo", "--"),
    gpuContext: readStr(src, "gpu_context", "gpuContext", "--"),
    hwdecCurrent: readStr(src, "hwdec_current", "hwdecCurrent", "none"),
    videoWidth: readNum(src, "video_width", "videoWidth", 0),
    videoHeight: readNum(src, "video_height", "videoHeight", 0),
    osdWidth: readNum(src, "osd_width", "osdWidth", 0),
    osdHeight: readNum(src, "osd_height", "osdHeight", 0),
    displayFps: readNum(src, "display_fps", "displayFps", 0),
    estimatedVfFps: readNum(src, "estimated_vf_fps", "estimatedVfFps", 0),
    voDrop: readNum(src, "vo_drop", "voDrop", 0),
    decDrop: readNum(src, "dec_drop", "decDrop", 0),
    voDelayed: readNum(src, "vo_delayed", "voDelayed", 0),
    glslShaders: shaderList,
    vf: readStr(src, "vf", "vf", ""),
    timePos: readNum(src, "time_pos", "timePos", 0),
    duration: readNum(src, "duration", "duration", 0),
    paused: Boolean(src.pause !== undefined ? src.pause : src.paused),
    path: readStr(src, "path", "path", ""),
    mediaTitle: readStr(src, "media_title", "mediaTitle", ""),
  };
}

export function formatResolutionFlow(telemetry) {
  const t = telemetry || {};
  const vw = t.videoWidth || 0;
  const vh = t.videoHeight || 0;
  const ow = t.osdWidth || 0;
  const oh = t.osdHeight || 0;
  if (vw <= 0 || vh <= 0) return "--";
  const srcPart = `${vw}x${vh}`;
  if (ow <= 0 || oh <= 0) return srcPart;
  return `${srcPart} -> ${ow}x${oh}`;
}

export function evaluateBenchmark(report) {
  const src = report && typeof report === "object" ? report : {};
  const voDrop = readNum(
    src,
    "vo_drop_delta",
    "voDropDelta",
    readNum(src, "vo_drop", "voDrop", 0),
  );
  const decDrop = readNum(
    src,
    "dec_drop_delta",
    "decDropDelta",
    readNum(src, "dec_drop", "decDrop", 0),
  );
  const voDelayed = readNum(
    src,
    "vo_delayed_delta",
    "voDelayedDelta",
    readNum(src, "vo_delayed", "voDelayed", 0),
  );
  const avgFps = readNum(src, "avg_fps", "avgFps", 0);
  const minFps = readNum(src, "min_fps", "minFps", 0);
  const maxFps = readNum(src, "max_fps", "maxFps", 0);
  const durationSecs = readNum(src, "duration_secs", "durationSecs", 15);
  const passed = voDrop === 0 && decDrop === 0;

  return {
    badge: passed ? "PASS" : "WARN",
    passed,
    voDrop,
    decDrop,
    voDelayed,
    avgFps,
    minFps,
    maxFps,
    durationSecs,
  };
}
