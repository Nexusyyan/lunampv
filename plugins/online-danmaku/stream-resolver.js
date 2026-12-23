// Online stream resolver for Bilibili (direct WBI API + yt-dlp fallback), YouTube, HLS, and DASH.

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const WBI_MIXIN_KEY_ENC_TAB = Object.freeze([
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]);

const BILIBILI_QN_META = Object.freeze({
  127: { id: "8K", label: "8K", rank: 12700 },
  126: { id: "Dolby", label: "Dolby", rank: 12600 },
  125: { id: "HDR", label: "HDR", rank: 12500 },
  120: { id: "4K", label: "4K", rank: 12000 },
  116: { id: "1080P60", label: "1080P60", rank: 11600 },
  112: { id: "1080P+", label: "1080P+", rank: 11200 },
  80: { id: "1080P", label: "1080P", rank: 8000 },
  74: { id: "720P60", label: "720P60", rank: 7400 },
  64: { id: "720P", label: "720P", rank: 6400 },
  32: { id: "480P", label: "480P", rank: 3200 },
  16: { id: "360P", label: "360P", rank: 1600 },
});

const WBI_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedWbiKey = { key: "", fetchedAt: 0 };

// Pure-JS RFC 1321 MD5 implementation (UTF-8 input -> 32-char lowercase hex).
const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0,
);

function utf8ToBytes(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str);
  }
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(++i);
      cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function md5Hex(input) {
  const bytes = utf8ToBytes(String(input || ""));
  const bitLen = bytes.length * 8;
  const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
  const totalLen = bytes.length + 1 + padLen + 8;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, bitLen >>> 0, true);
  view.setUint32(totalLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (F + A + MD5_K[i] + M[g]) >>> 0;
      const s = MD5_SHIFTS[i];
      const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);

  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += out[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function computeWbiMixinKey(imgUrl, subUrl) {
  const extract = (u) => {
    const s = String(u || "");
    const slash = s.lastIndexOf("/");
    const tail = slash >= 0 ? s.slice(slash + 1) : s;
    const dot = tail.indexOf(".");
    return dot >= 0 ? tail.slice(0, dot) : tail;
  };
  const raw = extract(imgUrl) + extract(subUrl);
  if (raw.length < 64) {
    throw new Error("Incomplete Bilibili WBI key material");
  }
  let out = "";
  for (let i = 0; i < 32; i++) {
    out += raw[WBI_MIXIN_KEY_ENC_TAB[i]];
  }
  return out;
}

export function signWbiParams(params, mixinKey, nowSec = Math.floor(Date.now() / 1000)) {
  const merged = { ...params, wts: String(Math.floor(nowSec)) };
  const keys = Object.keys(merged).sort();
  const pairs = [];
  for (const k of keys) {
    if (merged[k] === undefined || merged[k] === null) continue;
    const cleanVal = String(merged[k]).replace(/[!'()*]/g, "");
    pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(cleanVal)}`);
  }
  const query = pairs.join("&");
  const wRid = md5Hex(`${query}${mixinKey}`);
  return `${query}&w_rid=${wRid}`;
}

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

function classifyDynamicTier(fmt, sourceKind) {
  const h = Number(fmt.height) || 0;
  const f = Number(fmt.fps) || 0;
  const qn = Number(fmt.quality);

  if (sourceKind === "bilibili" && Number.isInteger(qn) && BILIBILI_QN_META[qn]) {
    const meta = BILIBILI_QN_META[qn];
    return { id: meta.id, label: meta.label, rank: meta.rank };
  }

  if (h >= 4320) {
    return { id: f >= 48 ? "8K60" : "8K", label: f >= 48 ? "8K60" : "8K", rank: 12700 + (f >= 48 ? 60 : 0) };
  }
  if (h >= 2160) {
    return { id: f >= 48 ? "4K60" : "4K", label: f >= 48 ? "4K60" : "4K", rank: 12000 + (f >= 48 ? 60 : 0) };
  }
  if (h >= 1440) {
    return { id: f >= 48 ? "2K60" : "2K", label: f >= 48 ? "2K60" : "2K", rank: 11800 + (f >= 48 ? 60 : 0) };
  }
  if (h > 0) {
    const suffix = f >= 48 ? "60" : "";
    const label = `${h}P${suffix}`;
    return { id: label, label, rank: h * 8 + (f >= 48 ? 600 : 0) };
  }

  return { id: "Best", label: "Best", rank: 1 };
}

function scoreFormat(fmt) {
  const tbr = Number(fmt.tbr) || Number(fmt.vbr) || Number(fmt.abr) || 0;
  const fps = Number(fmt.fps) || 0;
  const height = Number(fmt.height) || 0;
  // Prefer hardware-accelerated codecs (H.264/AVC and HEVC) while rewarding bitrate.
  const codec = String(fmt.vcodec || fmt.codecs || "").toLowerCase();
  let codecBonus = 0;
  if (codec.includes("avc") || codec.includes("h264")) codecBonus = 15;
  else if (codec.includes("hev") || codec.includes("hvc") || codec.includes("h265")) codecBonus = 12;
  else if (codec.includes("av01") || codec.includes("av1")) codecBonus = 8;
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

export function isBilibiliPcdnUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (
      host.endsWith(".edge.mountaintoys.cn") ||
      host.endsWith(".mcdn.bilivideo.cn") ||
      host.endsWith(".szbdyd.com") ||
      host.includes(".pcdn.")
    ) {
      return true;
    }
    const osParam = (u.searchParams.get("os") || "").toLowerCase();
    return osParam === "mcdn";
  } catch {
    return false;
  }
}

function normalizeCodecFamily(codec) {
  const c = String(codec || "").toLowerCase();
  if (c.includes("avc") || c.includes("h264")) return "avc";
  if (c.includes("hev") || c.includes("hvc") || c.includes("h265")) return "hevc";
  if (c.includes("av01") || c.includes("av1")) return "av1";
  return "";
}

function extractM4sFormatId(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const m = rawUrl.match(/-\d+-(\d+)\.m4s/i);
  return m ? m[1] : "";
}

function pickBestDashUrl(entry) {
  if (!entry || typeof entry !== "object") return null;
  const candidates = [];
  if (typeof entry.baseUrl === "string" && entry.baseUrl) candidates.push(entry.baseUrl);
  if (typeof entry.base_url === "string" && entry.base_url) candidates.push(entry.base_url);
  if (Array.isArray(entry.backupUrl)) {
    for (const u of entry.backupUrl) {
      if (typeof u === "string" && u) candidates.push(u);
    }
  }
  if (Array.isArray(entry.backup_url)) {
    for (const u of entry.backup_url) {
      if (typeof u === "string" && u) candidates.push(u);
    }
  }
  for (const u of candidates) {
    if (!isBilibiliPcdnUrl(u)) return u;
  }
  return candidates[0] || null;
}

function pickNonPcdnDashUrl(entry) {
  if (!entry || typeof entry !== "object") return null;
  const candidates = [];
  if (typeof entry.baseUrl === "string" && entry.baseUrl) candidates.push(entry.baseUrl);
  if (typeof entry.base_url === "string" && entry.base_url) candidates.push(entry.base_url);
  if (Array.isArray(entry.backupUrl)) {
    for (const u of entry.backupUrl) {
      if (typeof u === "string" && u) candidates.push(u);
    }
  }
  if (Array.isArray(entry.backup_url)) {
    for (const u of entry.backup_url) {
      if (typeof u === "string" && u) candidates.push(u);
    }
  }
  for (const u of candidates) {
    if (!isBilibiliPcdnUrl(u)) return u;
  }
  return null;
}

function parseFrameRate(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return 0;
  if (raw.includes("/")) {
    const [num, den] = raw.split("/").map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export function parseBilibiliPlayurl(playurlJson, meta = {}) {
  if (!playurlJson || playurlJson.code !== 0 || !playurlJson.data) {
    throw new Error(
      (playurlJson && playurlJson.message) || "Bilibili playurl returned no playable data",
    );
  }

  const data = playurlJson.data;
  const dash = data.dash;
  const supportMap = new Map();
  for (const sf of Array.isArray(data.support_formats) ? data.support_formats : []) {
    if (sf && sf.quality !== undefined) {
      supportMap.set(Number(sf.quality), {
        displayDesc: String(sf.display_desc || ""),
        newDesc: String(sf.new_description || ""),
      });
    }
  }

  const webpageUrl =
    meta.webpageUrl ||
    (meta.bvid ? `https://www.bilibili.com/video/${meta.bvid}` : "https://www.bilibili.com/");
  const streamHeaders = {
    Referer: webpageUrl,
    "User-Agent": DEFAULT_USER_AGENT,
  };

  // Pick highest-bandwidth standard AAC/FLAC audio stream on an official non-PCDN CDN.
  const audioCandidates = [];
  if (dash && Array.isArray(dash.audio)) {
    for (const a of dash.audio) {
      const url = pickBestDashUrl(a);
      if (!url) continue;
      audioCandidates.push({
        url,
        bw: Number(a.bandwidth) || 0,
        codec: String(a.codecs || "mp4a.40.2"),
      });
    }
  }
  audioCandidates.sort((a, b) => b.bw - a.bw);
  const bestAudio = audioCandidates[0] || null;

  const tierMap = new Map();
  if (dash && Array.isArray(dash.video)) {
    for (const v of dash.video) {
      const url = pickBestDashUrl(v);
      if (!url) continue;
      const qn = Number(v.id) || 0;
      const width = Number(v.width) || 0;
      const height = Number(v.height) || 0;
      const fps = Math.round(parseFrameRate(v.frameRate || v.frame_rate));
      const bitrateKbps = Math.round((Number(v.bandwidth) || 0) / 1000);
      const codec = String(v.codecs || "unknown");
      const sf = supportMap.get(qn);

      let tierSpec;
      if (BILIBILI_QN_META[qn]) {
        tierSpec = BILIBILI_QN_META[qn];
      } else if (sf && sf.displayDesc) {
        tierSpec = { id: sf.displayDesc, label: sf.displayDesc, rank: qn * 100 || height * 8 };
      } else {
        tierSpec = classifyDynamicTier({ height, fps }, "generic");
      }

      const fmtId = extractM4sFormatId(url) || String(qn);
      const candidate = {
        id: tierSpec.id,
        label: tierSpec.label,
        description: sf && sf.newDesc ? sf.newDesc : tierSpec.label,
        quality: qn,
        formatId: fmtId,
        height,
        width,
        fps,
        vcodec: codec,
        acodec: bestAudio ? bestAudio.codec : "none",
        videoUrl: url,
        audioUrl: bestAudio ? bestAudio.url : null,
        headers: { ...streamHeaders },
        bitrateKbps,
        _rank: tierSpec.rank,
        _score: scoreFormat({ height, fps, tbr: bitrateKbps, codecs: codec }),
      };

      const existing = tierMap.get(tierSpec.id);
      if (!existing || candidate._score > existing._score) {
        tierMap.set(tierSpec.id, candidate);
      }
    }
  }

  const tiers = Array.from(tierMap.values())
    .sort((a, b) => b._rank - a._rank || b.height - a.height || b.fps - a.fps || b.bitrateKbps - a.bitrateKbps)
    .map(({ _rank, _score, ...clean }) => clean);

  return {
    title: String(meta.title || webpageUrl || "Bilibili Video"),
    uploader: String(meta.uploader || ""),
    duration: Number(meta.duration) || Math.round((Number(data.timelength) || 0) / 1000),
    sourceKind: "bilibili",
    webpageUrl,
    bvid: meta.bvid || null,
    aid: meta.aid || null,
    cid: meta.cid ? String(meta.cid) : null,
    page: Number(meta.page) || 1,
    tiers,
  };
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
  const bili =
    sourceKind === "bilibili"
      ? extractBilibiliMeta(effectiveUrl, info)
      : { bvid: null, aid: null, cid: null, page: 1 };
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
    const tierSpec = classifyDynamicTier(fmt, sourceKind);
    const hasMuxedAudio = acodec && acodec !== "none";
    const audioUrl = hasMuxedAudio ? null : bestAudio ? bestAudio.url : null;
    const bitrateKbps = Math.round(Number(fmt.tbr) || Number(fmt.vbr) || 0);

    const candidate = {
      id: tierSpec.id,
      label: tierSpec.label,
      description: String(fmt.format_note || fmt.format || tierSpec.label),
      quality: Number.isFinite(Number(fmt.quality)) ? Number(fmt.quality) : 0,
      formatId: String(fmt.format_id || ""),
      height,
      width: Number(fmt.width) || 0,
      fps: Math.round(fps),
      vcodec: String(fmt.vcodec || "unknown"),
      acodec: hasMuxedAudio ? String(fmt.acodec) : bestAudio ? String(bestAudio.acodec || "audio") : "none",
      videoUrl: fmt.url,
      audioUrl,
      headers: extractHeaders(info, fmt, sourceKind),
      bitrateKbps,
      _rank: tierSpec.rank,
      _score: scoreFormat(fmt),
    };

    const existing = tierMap.get(tierSpec.id);
    if (!existing || candidate._score > existing._score) {
      tierMap.set(tierSpec.id, candidate);
    }
  }

  // Fallback for direct HLS/DASH/single URL responses without a formats array.
  if (tierMap.size === 0 && typeof info.url === "string" && info.url.length > 0) {
    const height = Number(info.height) || 0;
    const fps = Number(info.fps) || 0;
    const tierSpec = classifyDynamicTier({ height, fps }, sourceKind);
    tierMap.set(tierSpec.id, {
      id: tierSpec.id,
      label: tierSpec.label,
      description: tierSpec.label,
      quality: 0,
      formatId: String(info.format_id || "best"),
      height,
      width: Number(info.width) || 0,
      fps: Math.round(fps),
      vcodec: String(info.vcodec || "auto"),
      acodec: String(info.acodec || "auto"),
      videoUrl: info.url,
      audioUrl: null,
      headers: extractHeaders(info, info, sourceKind),
      bitrateKbps: Math.round(Number(info.tbr) || 0),
      _rank: tierSpec.rank,
      _score: 1,
    });
  }

  const tiers = Array.from(tierMap.values())
    .sort((a, b) => b._rank - a._rank || b.height - a.height || b.fps - a.fps || b.bitrateKbps - a.bitrateKbps)
    .map(({ _rank, _score, ...clean }) => clean);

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

function tierRankValue(tier) {
  if (!tier) return 0;
  if (typeof tier.quality === "number" && BILIBILI_QN_META[tier.quality]) {
    return BILIBILI_QN_META[tier.quality].rank;
  }
  const byId = Object.values(BILIBILI_QN_META).find((m) => m.id === tier.id);
  if (byId) return byId.rank;
  return (Number(tier.height) || 0) * 8 + ((Number(tier.fps) || 0) >= 48 ? 600 : 0);
}

export function selectQualityTier(resolved, preferredTierId = "auto") {
  if (!resolved || !Array.isArray(resolved.tiers) || resolved.tiers.length === 0) {
    return null;
  }
  const pref = String(preferredTierId || "auto").trim();
  if (!pref || pref.toLowerCase() === "auto" || pref.toLowerCase() === "best") {
    return resolved.tiers[0];
  }
  const exact = resolved.tiers.find((t) => t.id === pref);
  if (exact) return exact;

  // Fall back to the highest tier at or below the preferred tier rank.
  const prefMeta = Object.values(BILIBILI_QN_META).find((m) => m.id === pref);
  if (prefMeta) {
    const lowerOrEqual = resolved.tiers.find((t) => tierRankValue(t) <= prefMeta.rank);
    if (lowerOrEqual) return lowerOrEqual;
  }
  return resolved.tiers[0];
}

async function fetchWbiMixinKey(httpFetch, cookieHeader = "") {
  const now = Date.now();
  if (cachedWbiKey.key && now - cachedWbiKey.fetchedAt < WBI_CACHE_TTL_MS) {
    return cachedWbiKey.key;
  }
  const headers = {
    Referer: "https://www.bilibili.com/",
    "User-Agent": DEFAULT_USER_AGENT,
  };
  if (cookieHeader) headers.Cookie = cookieHeader;
  const resp = await httpFetch.request({
    url: "https://api.bilibili.com/x/web-interface/nav",
    method: "GET",
    headers,
  });
  const text = resp && (resp.body_text || resp.bodyText || "");
  if (!text) throw new Error("Empty response from Bilibili nav API");
  const json = JSON.parse(text);
  const wbiImg = json && json.data && json.data.wbi_img;
  if (!wbiImg || !wbiImg.img_url || !wbiImg.sub_url) {
    throw new Error("Missing WBI key fields in Bilibili nav response");
  }
  const key = computeWbiMixinKey(wbiImg.img_url, wbiImg.sub_url);
  cachedWbiKey = { key, fetchedAt: now };
  return key;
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

export async function resolveBilibiliViaApi(httpFetch, rawUrl, cookieHeader = "") {
  if (!httpFetch || typeof httpFetch.request !== "function") return null;
  const meta = extractBilibiliMeta(rawUrl);
  if (!meta.bvid && !meta.aid) return null;

  const baseHeaders = {
    Referer: "https://www.bilibili.com/",
    "User-Agent": DEFAULT_USER_AGENT,
  };
  if (cookieHeader) baseHeaders.Cookie = cookieHeader;

  const viewQuery = meta.bvid
    ? `bvid=${encodeURIComponent(meta.bvid)}`
    : `aid=${encodeURIComponent(meta.aid)}`;
  const viewResp = await httpFetch.request({
    url: `https://api.bilibili.com/x/web-interface/view?${viewQuery}`,
    method: "GET",
    headers: baseHeaders,
  });
  const viewText = viewResp && (viewResp.body_text || viewResp.bodyText || "");
  if (!viewText) return null;
  const viewJson = JSON.parse(viewText);
  if (!viewJson || viewJson.code !== 0 || !viewJson.data) return null;

  const vdata = viewJson.data;
  const bvid = String(vdata.bvid || meta.bvid || "");
  const aid = vdata.aid ? String(vdata.aid) : meta.aid;
  let cid = meta.cid;
  let duration = Number(vdata.duration) || 0;
  let pageTitle = "";
  if (Array.isArray(vdata.pages) && vdata.pages.length > 0) {
    const target = vdata.pages[Math.max(0, meta.page - 1)] || vdata.pages[0];
    if (target) {
      if (!cid && target.cid) cid = String(target.cid);
      if (target.duration) duration = Number(target.duration) || duration;
      if (vdata.pages.length > 1 && target.part) pageTitle = String(target.part);
    }
  }
  if (!cid && vdata.cid) cid = String(vdata.cid);
  if (!bvid || !cid) return null;

  const mixinKey = await fetchWbiMixinKey(httpFetch, cookieHeader);
  const params = {
    bvid,
    cid,
    qn: "127",
    fnval: "4048",
    fnver: "0",
    fourk: "1",
  };
  if (!cookieHeader) {
    params.try_look = "1";
  }
  const signedQuery = signWbiParams(params, mixinKey);
  const webpageUrl =
    meta.page > 1
      ? `https://www.bilibili.com/video/${bvid}?p=${meta.page}`
      : `https://www.bilibili.com/video/${bvid}`;
  const playResp = await httpFetch.request({
    url: `https://api.bilibili.com/x/player/wbi/playurl?${signedQuery}`,
    method: "GET",
    headers: {
      ...baseHeaders,
      Referer: webpageUrl,
    },
  });
  const playText = playResp && (playResp.body_text || playResp.bodyText || "");
  if (!playText) return null;
  const playJson = JSON.parse(playText);
  const fullTitle = pageTitle ? `${vdata.title} - ${pageTitle}` : String(vdata.title || bvid);

  const resolved = parseBilibiliPlayurl(playJson, {
    title: fullTitle,
    uploader: vdata.owner && vdata.owner.name ? String(vdata.owner.name) : "",
    duration,
    webpageUrl,
    bvid,
    aid,
    cid,
    page: meta.page,
  });
  return resolved.tiers.length > 0 ? resolved : null;
}

export function applyBilibiliOfficialCdns(resolved, playurlJson) {
  if (
    !resolved ||
    !Array.isArray(resolved.tiers) ||
    !playurlJson ||
    playurlJson.code !== 0 ||
    !playurlJson.data ||
    !playurlJson.data.dash
  ) {
    return resolved;
  }

  const dash = playurlJson.data.dash;
  const videoByFmt = new Map();
  const videoByHeightCodec = new Map();
  const videoByHeight = new Map();

  for (const v of Array.isArray(dash.video) ? dash.video : []) {
    const officialUrl = pickNonPcdnDashUrl(v);
    if (!officialUrl) continue;
    const bw = Number(v.bandwidth) || 0;
    const fmtId = extractM4sFormatId(officialUrl) || extractM4sFormatId(v.baseUrl || "");
    if (fmtId) {
      const prev = videoByFmt.get(fmtId);
      if (!prev || bw > prev.bw) videoByFmt.set(fmtId, { url: officialUrl, bw });
    }
    const h = Number(v.height) || 0;
    const fam = normalizeCodecFamily(v.codecs);
    if (h > 0 && fam) {
      const key = `${h}:${fam}`;
      const prev = videoByHeightCodec.get(key);
      if (!prev || bw > prev.bw) videoByHeightCodec.set(key, { url: officialUrl, bw });
    }
    if (h > 0) {
      const prev = videoByHeight.get(h);
      if (!prev || bw > prev.bw) videoByHeight.set(h, { url: officialUrl, bw });
    }
  }

  const audioByFmt = new Map();
  let bestOfficialAudio = null;
  for (const a of Array.isArray(dash.audio) ? dash.audio : []) {
    const officialUrl = pickNonPcdnDashUrl(a);
    if (!officialUrl) continue;
    const bw = Number(a.bandwidth) || 0;
    const fmtId =
      extractM4sFormatId(officialUrl) ||
      extractM4sFormatId(a.baseUrl || "") ||
      (a.id ? String(a.id) : "");
    if (fmtId) {
      const prev = audioByFmt.get(fmtId);
      if (!prev || bw > prev.bw) audioByFmt.set(fmtId, { url: officialUrl, bw });
    }
    if (!bestOfficialAudio || bw > bestOfficialAudio.bw) {
      bestOfficialAudio = { url: officialUrl, bw };
    }
  }

  const upgradedTiers = resolved.tiers.map((tier) => {
    let nextVideo = tier.videoUrl;
    let nextAudio = tier.audioUrl;

    if (isBilibiliPcdnUrl(tier.videoUrl)) {
      const fmtKey = tier.formatId || extractM4sFormatId(tier.videoUrl);
      const fam = normalizeCodecFamily(tier.vcodec);
      const match =
        (fmtKey && videoByFmt.get(fmtKey)) ||
        (tier.height && fam && videoByHeightCodec.get(`${tier.height}:${fam}`)) ||
        (tier.height && videoByHeight.get(tier.height));
      if (match && match.url) {
        nextVideo = match.url;
      }
    }

    if (tier.audioUrl && isBilibiliPcdnUrl(tier.audioUrl)) {
      const aFmtKey = extractM4sFormatId(tier.audioUrl);
      const match = (aFmtKey && audioByFmt.get(aFmtKey)) || bestOfficialAudio;
      if (match && match.url) {
        nextAudio = match.url;
      }
    }

    if (nextVideo === tier.videoUrl && nextAudio === tier.audioUrl) {
      return tier;
    }
    return { ...tier, videoUrl: nextVideo, audioUrl: nextAudio };
  });

  return { ...resolved, tiers: upgradedTiers };
}

export async function preferBilibiliOfficialCdns(httpFetch, resolved, cookieHeader = "") {
  if (
    !resolved ||
    resolved.sourceKind !== "bilibili" ||
    !resolved.bvid ||
    !resolved.cid ||
    !httpFetch ||
    typeof httpFetch.request !== "function"
  ) {
    return resolved;
  }
  const hasPcdn =
    Array.isArray(resolved.tiers) &&
    resolved.tiers.some((t) => isBilibiliPcdnUrl(t.videoUrl) || isBilibiliPcdnUrl(t.audioUrl));
  if (!hasPcdn) {
    return resolved;
  }

  const headers = {
    Referer: resolved.webpageUrl || "https://www.bilibili.com/",
    "User-Agent": DEFAULT_USER_AGENT,
  };
  if (cookieHeader) headers.Cookie = cookieHeader;

  const url =
    `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(resolved.bvid)}` +
    `&cid=${encodeURIComponent(resolved.cid)}&qn=127&fnval=4048&fourk=1`;
  const resp = await httpFetch.request({ url, method: "GET", headers });
  const text = resp && (resp.body_text || resp.bodyText || "");
  if (!text) return resolved;
  const json = JSON.parse(text);
  return applyBilibiliOfficialCdns(resolved, json);
}
