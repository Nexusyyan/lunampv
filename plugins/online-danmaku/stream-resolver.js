// Online stream resolver for Bilibili, YouTube, HLS, and DASH via yt-dlp.

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

export const QUALITY_TIER_ORDER = Object.freeze([
  "4K",
  "1080P60",
  "1080P",
  "720P",
  "480P",
  "Best",
]);

export function detectSourceKind(rawUrl) {
  if (typeof rawUrl !== "string") return "generic";
  const trimmed = rawUrl.trim();
  if (/^BV[0-9A-Za-z]{10}$/.test(trimmed) || /^av\d+$/i.test(trimmed)) {
    return "bilibili";
  }
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname.toLowerCase();
    if (host.includes("bilibili.com") || host === "b23.tv") return "bilibili";
    if (host.includes("youtube.com") || host === "youtu.be") return "youtube";
    if (pathname.endsWith(".m3u8")) return "hls";
    if (pathname.endsWith(".mpd")) return "dash";
    return "generic";
  } catch {
    return "generic";
  }
}

export function normalizeInputUrl(rawInput) {
  if (typeof rawInput !== "string") return "";
  const trimmed = rawInput.trim();
  if (!trimmed) return "";
  if (/^BV[0-9A-Za-z]{10}$/.test(trimmed)) {
    return `https://www.bilibili.com/video/${trimmed}`;
  }
  if (/^av(\d+)$/i.test(trimmed)) {
    return `https://www.bilibili.com/video/${trimmed.toLowerCase()}`;
  }
  return trimmed;
}

export function validateStreamUrl(rawUrl) {
  const normalized = normalizeInputUrl(rawUrl);
  if (!normalized) return { ok: false, reason: "empty" };
  try {
    const u = new URL(normalized);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { ok: false, reason: "protocol" };
    }
    return { ok: true, url: u.toString(), kind: detectSourceKind(u.toString()) };
  } catch {
    return { ok: false, reason: "syntax" };
  }
}

export function extractBilibiliMeta(url, infoJson = null) {
  let bvid = null;
  let aid = null;
  let cid = null;
  let page = 1;

  const searchSources = [
    url || "",
    infoJson && typeof infoJson.webpage_url === "string" ? infoJson.webpage_url : "",
    infoJson && typeof infoJson.id === "string" ? infoJson.id : "",
    infoJson && typeof infoJson.display_id === "string" ? infoJson.display_id : "",
  ];

  for (const s of searchSources) {
    if (!bvid) {
      const bvMatch = s.match(/\b(BV[0-9A-Za-z]{10})\b/);
      if (bvMatch) bvid = bvMatch[1];
    }
    if (!aid) {
      const avMatch = s.match(/\bav(\d+)\b/i);
      if (avMatch) aid = avMatch[1];
    }
  }

  try {
    if (url) {
      const parsed = new URL(normalizeInputUrl(url));
      const pParam = Number(parsed.searchParams.get("p"));
      if (Number.isInteger(pParam) && pParam >= 1) page = pParam;
      const cidParam = parsed.searchParams.get("cid");
      if (cidParam && /^\d+$/.test(cidParam)) cid = cidParam;
    }
  } catch {
    // Ignore URL parse errors for shorthand IDs.
  }

  if (infoJson && typeof infoJson === "object") {
    if (!cid && (typeof infoJson.cid === "number" || typeof infoJson.cid === "string")) {
      const candidate = String(infoJson.cid).trim();
      if (/^\d+$/.test(candidate)) cid = candidate;
    }
    if (!cid && typeof infoJson.id === "string") {
      // yt-dlp Bilibili IDs often look like "BV1xx411c7mD_p1" or include numeric cid.
      const cidMatch = infoJson.id.match(/_cid(\d+)/i);
      if (cidMatch) cid = cidMatch[1];
    }
    if (!cid && Array.isArray(infoJson.formats)) {
      for (const fmt of infoJson.formats) {
        if (fmt && typeof fmt.url === "string") {
          const m = fmt.url.match(/\/(\d{6,12})-\d+-\d+\.m4s/i);
          if (m) {
            cid = m[1];
            break;
          }
        }
      }
    }
  }

  return { bvid, aid, cid, page };
}

export function buildYtDlpArgs(url, options = {}) {
  const args = ["-J", "--no-playlist", "--no-warnings"];
  const kind = detectSourceKind(url);

  if (kind === "bilibili") {
    args.push("--add-header", "Referer:https://www.bilibili.com/");
    args.push("--add-header", `User-Agent:${DEFAULT_USER_AGENT}`);
  }
  if (typeof options.cookieHeader === "string" && options.cookieHeader.trim().length > 0) {
    args.push("--add-header", `Cookie:${options.cookieHeader.trim()}`);
  }
  args.push("--", url);
  return args;
}

export function redactArgsForLog(args) {
  if (!Array.isArray(args)) return [];
  return args.map((arg) => {
    if (typeof arg !== "string") return "";
    if (/^cookie\s*:/i.test(arg) || /SESSDATA=/i.test(arg) || /bili_jct=/i.test(arg)) {
      return "Cookie:[REDACTED]";
    }
    return arg;
  });
}

function classifyTier(height, fps) {
  const h = Number(height) || 0;
  const f = Number(fps) || 0;
  if (h >= 2160) return "4K";
  if (h >= 1080 && f >= 48) return "1080P60";
  if (h >= 1080) return "1080P";
  if (h >= 720) return "720P";
  if (h >= 480) return "480P";
  return "Best";
}

function scoreFormat(fmt) {
  const tbr = Number(fmt.tbr) || Number(fmt.vbr) || Number(fmt.abr) || 0;
  const fps = Number(fmt.fps) || 0;
  const height = Number(fmt.height) || 0;
  // Slightly prefer widely compatible codecs (avc1/h264, hevc, av01) and higher bitrate.
  const codec = String(fmt.vcodec || "").toLowerCase();
  let codecBonus = 0;
  if (codec.includes("avc") || codec.includes("h264")) codecBonus = 15;
  else if (codec.includes("hev") || codec.includes("hvc") || codec.includes("h265")) codecBonus = 12;
  else if (codec.includes("av01")) codecBonus = 10;
  return height * 10 + fps * 2 + tbr * 0.05 + codecBonus;
}

function pickBestAudio(formats) {
  const audioOnly = formats.filter((f) => {
    if (!f || typeof f.url !== "string" || !f.url) return false;
    const vcodec = String(f.vcodec || "none").toLowerCase();
    const acodec = String(f.acodec || "none").toLowerCase();
    return vcodec === "none" && acodec !== "none";
  });
  if (audioOnly.length === 0) return null;
  audioOnly.sort((a, b) => {
    const aRate = Number(a.abr) || Number(a.tbr) || 0;
    const bRate = Number(b.abr) || Number(b.tbr) || 0;
    return bRate - aRate;
  });
  return audioOnly[0];
}

function extractHeaders(infoJson, fmt, sourceKind) {
  const headers = {};
  const merged = Object.assign(
    {},
    infoJson && typeof infoJson.http_headers === "object" ? infoJson.http_headers : {},
    fmt && typeof fmt.http_headers === "object" ? fmt.http_headers : {},
  );
  for (const [k, v] of Object.entries(merged)) {
    if (typeof v !== "string") continue;
    // Never forward Cookie header into mpv playback URL headers unless explicitly needed;
    // keep Referer and User-Agent which CDNs validate.
    const lower = k.toLowerCase();
    if (lower === "referer" || lower === "user-agent" || lower === "origin") {
      headers[k] = v;
    }
  }
  if (sourceKind === "bilibili") {
    if (!headers.Referer && !headers.referer) {
      headers.Referer = "https://www.bilibili.com/";
    }
    if (!headers["User-Agent"] && !headers["user-agent"]) {
      headers["User-Agent"] = DEFAULT_USER_AGENT;
    }
  }
  return headers;
}

export function parseYtDlpJson(stdoutText, sourceUrl = "") {
  let info;
  try {
    info = typeof stdoutText === "string" ? JSON.parse(stdoutText) : stdoutText;
  } catch (err) {
    throw new Error(`Invalid yt-dlp JSON output: ${err.message}`);
  }
  if (!info || typeof info !== "object") {
    throw new Error("Empty yt-dlp metadata payload");
  }

  // Handle single-entry playlist wrapper gracefully.
  if (Array.isArray(info.entries) && info.entries.length > 0 && !info.formats && !info.url) {
    info = info.entries[0];
  }

  const effectiveUrl = sourceUrl || info.webpage_url || info.original_url || "";
  const sourceKind = detectSourceKind(effectiveUrl);
  const bili = sourceKind === "bilibili" ? extractBilibiliMeta(effectiveUrl, info) : { bvid: null, aid: null, cid: null, page: 1 };
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const bestAudio = pickBestAudio(formats);

  const tierMap = new Map();

  for (const fmt of formats) {
    if (!fmt || typeof fmt.url !== "string" || !fmt.url) continue;
    const vcodec = String(fmt.vcodec || "").toLowerCase();
    const acodec = String(fmt.acodec || "").toLowerCase();
    if (vcodec === "none") continue;
    const height = Number(fmt.height) || 0;
    const fps = Number(fmt.fps) || 0;
    const tierId = classifyTier(height, fps);
    const hasMuxedAudio = acodec && acodec !== "none";
    const audioUrl = hasMuxedAudio ? null : bestAudio ? bestAudio.url : null;

    const candidate = {
      id: tierId,
      label: tierId,
      formatId: String(fmt.format_id || ""),
      height,
      width: Number(fmt.width) || 0,
      fps: Math.round(fps),
      vcodec: String(fmt.vcodec || "unknown"),
      acodec: hasMuxedAudio ? String(fmt.acodec) : bestAudio ? String(bestAudio.acodec || "audio") : "none",
      videoUrl: fmt.url,
      audioUrl,
      headers: extractHeaders(info, fmt, sourceKind),
      bitrateKbps: Math.round(Number(fmt.tbr) || Number(fmt.vbr) || 0),
      _score: scoreFormat(fmt),
    };

    const existing = tierMap.get(tierId);
    if (!existing || candidate._score > existing._score) {
      tierMap.set(tierId, candidate);
    }
  }

  // Fallback for direct HLS/DASH/single URL responses without a formats array.
  if (tierMap.size === 0 && typeof info.url === "string" && info.url.length > 0) {
    tierMap.set("Best", {
      id: "Best",
      label: "Best",
      formatId: String(info.format_id || "best"),
      height: Number(info.height) || 0,
      width: Number(info.width) || 0,
      fps: Math.round(Number(info.fps) || 0),
      vcodec: String(info.vcodec || "auto"),
      acodec: String(info.acodec || "auto"),
      videoUrl: info.url,
      audioUrl: null,
      headers: extractHeaders(info, info, sourceKind),
      bitrateKbps: Math.round(Number(info.tbr) || 0),
      _score: 1,
    });
  }

  const tiers = [];
  for (const tierId of QUALITY_TIER_ORDER) {
    const item = tierMap.get(tierId);
    if (item) {
      const { _score, ...clean } = item;
      tiers.push(clean);
    }
  }

  return {
    title: String(info.title || effectiveUrl || "Online Stream"),
    uploader: String(info.uploader || info.channel || ""),
    duration: Number(info.duration) || 0,
    sourceKind,
    webpageUrl: String(info.webpage_url || effectiveUrl),
    bvid: bili.bvid,
    aid: bili.aid,
    cid: bili.cid,
    page: bili.page,
    tiers,
  };
}

export function selectQualityTier(resolved, preferredTierId = "1080P60") {
  if (!resolved || !Array.isArray(resolved.tiers) || resolved.tiers.length === 0) {
    return null;
  }
  const exact = resolved.tiers.find((t) => t.id === preferredTierId);
  if (exact) return exact;
  const prefIdx = QUALITY_TIER_ORDER.indexOf(preferredTierId);
  if (prefIdx >= 0) {
    for (let i = prefIdx + 1; i < QUALITY_TIER_ORDER.length; i++) {
      const lower = resolved.tiers.find((t) => t.id === QUALITY_TIER_ORDER[i]);
      if (lower) return lower;
    }
  }
  return resolved.tiers[0];
}

export async function fetchBilibiliCid(httpFetch, bvid, page = 1, cookieHeader = "") {
  if (!bvid || !httpFetch || typeof httpFetch.request !== "function") return null;
  const headers = {
    Referer: "https://www.bilibili.com/",
    "User-Agent": DEFAULT_USER_AGENT,
  };
  if (cookieHeader) headers.Cookie = cookieHeader;
  const resp = await httpFetch.request({
    url: `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
    method: "GET",
    headers,
  });
  const text = resp && (resp.body_text || resp.bodyText || "");
  if (!text) return null;
  const json = JSON.parse(text);
  if (json && json.code === 0 && json.data) {
    if (Array.isArray(json.data.pages) && json.data.pages.length > 0) {
      const target = json.data.pages[Math.max(0, page - 1)] || json.data.pages[0];
      if (target && target.cid) return String(target.cid);
    }
    if (json.data.cid) return String(json.data.cid);
  }
  return null;
}
