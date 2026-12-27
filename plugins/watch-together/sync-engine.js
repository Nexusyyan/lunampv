// Watch Together pure logic: clock sync, drift hysteresis, echo suppression, and wire protocol.

export const DEFAULT_RELAY_PLACEHOLDER = "ws://127.0.0.1:8787/ws";

export const VALID_SYNC_ACTIONS = Object.freeze([
  "play",
  "pause",
  "seek",
  "rate",
  "state",
]);

export const VALID_REACTIONS = Object.freeze([
  "moon",
  "spark",
  "laugh",
  "wow",
  "heart",
]);

export const LEGACY_REACTION_TO_EMOJI = Object.freeze({
  moon: "\u{1F319}",
  spark: "\u{2728}",
  laugh: "\u{1F602}",
  wow: "\u{1F62E}",
  heart: "\u{2764}\u{FE0F}",
});

export const QUICK_REACTION_EMOJIS = Object.freeze([
  "\u{1F602}",
  "\u{2764}\u{FE0F}",
  "\u{1F525}",
  "\u{1F62E}",
  "\u{1F44F}",
]);

export const EMOJI_GROUPS = Object.freeze([
  {
    id: "popular",
    labelKey: "emoji.group.popular",
    items: Object.freeze([
      "\u{1F602}",
      "\u{2764}\u{FE0F}",
      "\u{1F525}",
      "\u{1F44D}",
      "\u{1F44F}",
      "\u{1F62E}",
      "\u{1F62D}",
      "\u{2728}",
      "\u{1F319}",
      "\u{1F389}",
      "\u{1F92F}",
      "\u{1F60E}",
    ]),
  },
  {
    id: "faces",
    labelKey: "emoji.group.faces",
    items: Object.freeze([
      "\u{1F604}",
      "\u{1F979}",
      "\u{1F923}",
      "\u{1F60D}",
      "\u{1F914}",
      "\u{1FAE3}",
      "\u{1FAE0}",
      "\u{1F631}",
      "\u{1F624}",
      "\u{1F973}",
      "\u{1F634}",
      "\u{1F921}",
    ]),
  },
  {
    id: "cinema",
    labelKey: "emoji.group.cinema",
    items: Object.freeze([
      "\u{1F3AC}",
      "\u{1F37F}",
      "\u{1F3B5}",
      "\u{1F4AF}",
      "\u{26A1}",
      "\u{1FAF6}",
      "\u{1F64F}",
      "\u{1F440}",
      "\u{1F480}",
      "\u{1F680}",
      "\u{1F31F}",
      "\u{1F4AB}",
    ]),
  },
]);

export function normalizeReactionEmoji(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const chars = Array.from(trimmed);
  if (chars.length === 0 || chars.length > 16) return null;
  for (const ch of chars) {
    const code = ch.codePointAt(0);
    if (code === undefined || code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return null;
    }
    if (/\s/.test(ch)) return null;
  }
  if (VALID_REACTIONS.includes(trimmed)) {
    return trimmed;
  }
  // Require at least one non-ASCII symbol so plain ASCII words are rejected.
  if (!/[^\x00-\x7F]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function displayReactionEmoji(raw) {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (clean in LEGACY_REACTION_TO_EMOJI) {
    return LEGACY_REACTION_TO_EMOJI[clean];
  }
  return clean || LEGACY_REACTION_TO_EMOJI.spark;
}

export function normalizeOnlineShareUrl(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "empty" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (/^BV[0-9A-Za-z]{8,14}$/i.test(trimmed)) {
    return {
      ok: true,
      url: `https://www.bilibili.com/video/${trimmed}`,
      kind: "bilibili",
    };
  }
  if (trimmed.length > 2048 || /[\x00-\x1F\x7F]/.test(trimmed)) {
    return { ok: false, reason: "syntax" };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: "protocol" };
    }
    const host = parsed.hostname.toLowerCase();
    const kind =
      host === "b23.tv" || host.endsWith(".bilibili.com") || host === "bilibili.com"
        ? "bilibili"
        : host === "youtu.be" || host.endsWith(".youtube.com") || host === "youtube.com"
          ? "youtube"
          : "online";
    return { ok: true, url: parsed.toString(), kind };
  } catch {
    return { ok: false, reason: "syntax" };
  }
}

export const LIVE_PRESETS = Object.freeze([
  Object.freeze({ id: "hd60", labelKey: "live.presetHd60", maxHeight: 1080, fps: 60, bitrateKbps: 12000 }),
  Object.freeze({ id: "hd30", labelKey: "live.presetHd30", maxHeight: 1080, fps: 30, bitrateKbps: 8000 }),
  Object.freeze({ id: "native60", labelKey: "live.presetNative60", maxHeight: 0, fps: 60, bitrateKbps: 16000 }),
]);

export function isLiveStreamUrl(url) {
  if (typeof url !== "string" || !url) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const liveParam = (parsed.searchParams.get("live") || "").toLowerCase();
    if (liveParam === "1" || liveParam === "true") {
      return true;
    }
    const pathLower = parsed.pathname.toLowerCase();
    return pathLower.includes("/live/") && pathLower.endsWith(".mkv");
  } catch {
    return false;
  }
}

export function isLocalHttpShareUrl(url) {
  if (typeof url !== "string" || !url) return false;
  if (isLiveStreamUrl(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.pathname.includes("/stream/") && parsed.searchParams.has("token");
  } catch {
    return false;
  }
}

const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateRoomCode(length = 6, rng = Math.random) {
  const safeLen = Math.max(3, Math.min(32, Math.floor(length)));
  let out = "";
  for (let i = 0; i < safeLen; i++) {
    const idx = Math.floor(rng() * ROOM_ALPHABET.length) % ROOM_ALPHABET.length;
    out += ROOM_ALPHABET[idx];
  }
  return out;
}

export function normalizeRoomCode(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 32);
}

export function validateRelayUrl(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "empty" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return { ok: false, reason: "protocol" };
    }
    if (!parsed.hostname) return { ok: false, reason: "host" };
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, reason: "syntax" };
  }
}

export function classifyShareUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
      return { kind: "loopback", label: "Localhost", host };
    }
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      // RFC 6598 Shared Address Space (CGNAT range commonly used by mesh overlays).
      if (a === 100 && b >= 64 && b <= 127) {
        return { kind: "overlay", label: "Overlay Mesh", host };
      }
      if (
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
      ) {
        return { kind: "lan", label: "LAN", host };
      }
    }
    return { kind: "direct", label: "Network", host };
  } catch {
    return { kind: "unknown", label: "Stream", host: "" };
  }
}

export function pickPreferredShareUrl(urls, preferKind = "overlay") {
  if (!Array.isArray(urls) || urls.length === 0) return "";
  const ranked = urls
    .filter((u) => typeof u === "string" && u.length > 0)
    .map((url) => ({ url, info: classifyShareUrl(url) }));
  if (ranked.length === 0) return "";
  const exact = ranked.find((item) => item.info.kind === preferKind);
  if (exact) return exact.url;
  const nonLoopback = ranked.find((item) => item.info.kind !== "loopback");
  return nonLoopback ? nonLoopback.url : ranked[0].url;
}

export class ClockSync {
  constructor(options = {}) {
    this.maxSamples =
      typeof options.maxSamples === "number" && options.maxSamples >= 1
        ? Math.floor(options.maxSamples)
        : 8;
    this.samples = [];
    this.offsetMs = 0;
    this.rttMs = 0;
  }

  recordPong({ clientTsMs, serverTsMs, receivedAtMs }) {
    if (
      typeof clientTsMs !== "number" ||
      typeof serverTsMs !== "number" ||
      typeof receivedAtMs !== "number"
    ) {
      return { offsetMs: this.offsetMs, rttMs: this.rttMs };
    }
    const rttMs = Math.max(0, receivedAtMs - clientTsMs);
    const sampleOffset = serverTsMs - (clientTsMs + rttMs / 2);

    this.samples.push({ rttMs, offsetMs: sampleOffset, receivedAtMs });
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }

    // Filter out latency spikes by keeping the lowest-RTT half and taking its median offset.
    const byRtt = [...this.samples].sort((a, b) => a.rttMs - b.rttMs);
    const keepCount = Math.max(1, Math.ceil(byRtt.length / 2));
    const best = byRtt.slice(0, keepCount);
    const offsets = best.map((s) => s.offsetMs).sort((a, b) => a - b);
    const mid = Math.floor(offsets.length / 2);
    this.offsetMs =
      offsets.length % 2 === 1
        ? offsets[mid]
        : (offsets[mid - 1] + offsets[mid]) / 2;
    this.rttMs = best[0].rttMs;

    return { offsetMs: this.offsetMs, rttMs: this.rttMs };
  }

  getOffsetMs() {
    return this.offsetMs;
  }

  getRttMs() {
    return this.rttMs;
  }

  getSampleCount() {
    return this.samples.length;
  }

  estimatedServerNow(localNowMs = Date.now()) {
    return localNowMs + this.offsetMs;
  }

  reset() {
    this.samples = [];
    this.offsetMs = 0;
    this.rttMs = 0;
  }
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function round3(val) {
  return Math.round(val * 1000) / 1000;
}

export function computeDriftAction({
  remote,
  local,
  nowMs,
  clockOffsetMs = 0,
  config = {},
}) {
  const ignoreSec =
    typeof config.ignoreSec === "number" ? config.ignoreSec : 0.35;
  const hardSeekSec =
    typeof config.hardSeekSec === "number" ? config.hardSeekSec : 1.5;
  const maxNudgeRatio =
    typeof config.maxNudgeRatio === "number" ? config.maxNudgeRatio : 0.08;
  const maxProjectionSec =
    typeof config.maxProjectionSec === "number" ? config.maxProjectionSec : 15;

  const remoteRate =
    typeof remote.rate === "number" && remote.rate > 0 ? remote.rate : 1.0;
  const localRate =
    typeof local.rate === "number" && local.rate > 0 ? local.rate : 1.0;
  const remotePos =
    typeof remote.position === "number" && Number.isFinite(remote.position)
      ? Math.max(0, remote.position)
      : 0;
  const localPos =
    typeof local.position === "number" && Number.isFinite(local.position)
      ? Math.max(0, local.position)
      : 0;
  const remotePaused = Boolean(remote.paused);
  const localPaused = Boolean(local.paused);

  let elapsedSec = 0;
  if (!remotePaused) {
    if (typeof remote.serverTsMs === "number" && remote.serverTsMs > 0) {
      const serverNow = nowMs + clockOffsetMs;
      elapsedSec = clamp((serverNow - remote.serverTsMs) / 1000, 0, maxProjectionSec);
    } else if (typeof remote.sentAtMs === "number" && remote.sentAtMs > 0) {
      elapsedSec = clamp((nowMs - remote.sentAtMs) / 1000, 0, maxProjectionSec);
    }
  }

  const expectedPos = remotePaused
    ? remotePos
    : Math.max(0, remotePos + elapsedSec * remoteRate);
  const drift = expectedPos - localPos;
  const absDrift = Math.abs(drift);

  if (remotePaused !== localPaused) {
    return {
      kind: remotePaused ? "pause" : "play",
      drift,
      expectedPos,
      targetPaused: remotePaused,
      targetPosition: absDrift >= ignoreSec ? expectedPos : null,
      targetRate: remoteRate,
    };
  }

  if (remotePaused) {
    if (absDrift >= ignoreSec) {
      return {
        kind: "seek",
        drift,
        expectedPos,
        targetPaused: true,
        targetPosition: expectedPos,
        targetRate: remoteRate,
      };
    }
    return {
      kind: "none",
      drift,
      expectedPos,
      targetPaused: true,
      targetPosition: null,
      targetRate: remoteRate,
      restoreRate: Math.abs(localRate - remoteRate) > 0.005,
    };
  }

  if (absDrift < ignoreSec) {
    return {
      kind: "none",
      drift,
      expectedPos,
      targetPaused: false,
      targetPosition: null,
      targetRate: remoteRate,
      restoreRate: Math.abs(localRate - remoteRate) > 0.005,
    };
  }

  if (absDrift <= hardSeekSec) {
    // Gentle speed adjustment proportional to drift within +/-maxNudgeRatio.
    const ratio = clamp((drift / hardSeekSec) * maxNudgeRatio, -maxNudgeRatio, maxNudgeRatio);
    const nudgedRate = round3(clamp(remoteRate * (1 + ratio), 0.25, 4.0));
    return {
      kind: "nudge",
      drift,
      expectedPos,
      targetPaused: false,
      targetPosition: null,
      targetRate: nudgedRate,
    };
  }

  return {
    kind: "seek",
    drift,
    expectedPos,
    targetPaused: false,
    targetPosition: expectedPos,
    targetRate: remoteRate,
  };
}

export class SyncGuard {
  constructor(options = {}) {
    this.suppressWindowMs =
      typeof options.suppressWindowMs === "number"
        ? options.suppressWindowMs
        : 900;
    this.seekThresholdSec =
      typeof options.seekThresholdSec === "number"
        ? options.seekThresholdSec
        : 1.2;
    this.suppressLocalUntil = 0;
    this.lastSnapshot = null;
  }

  markRemoteApplied(nowMs, snapshot = null) {
    this.suppressLocalUntil = Math.max(
      this.suppressLocalUntil,
      nowMs + this.suppressWindowMs,
    );
    if (snapshot) {
      this.lastSnapshot = {
        position: snapshot.position,
        paused: Boolean(snapshot.paused),
        rate: snapshot.rate || 1.0,
        timestampMs: nowMs,
      };
    }
  }

  isSuppressed(nowMs) {
    return nowMs < this.suppressLocalUntil;
  }

  detectLocalChange(nextSnapshot, nowMs) {
    const current = {
      position:
        typeof nextSnapshot.position === "number" && Number.isFinite(nextSnapshot.position)
          ? nextSnapshot.position
          : 0,
      paused: Boolean(nextSnapshot.paused),
      rate:
        typeof nextSnapshot.rate === "number" && nextSnapshot.rate > 0
          ? nextSnapshot.rate
          : 1.0,
      timestampMs: nowMs,
    };

    if (this.isSuppressed(nowMs)) {
      this.lastSnapshot = current;
      return null;
    }

    const prev = this.lastSnapshot;
    this.lastSnapshot = current;
    if (!prev) return null;

    if (prev.paused !== current.paused) {
      return {
        action: current.paused ? "pause" : "play",
        position: current.position,
        paused: current.paused,
        rate: current.rate,
      };
    }

    if (Math.abs(prev.rate - current.rate) > 0.01) {
      return {
        action: "rate",
        position: current.position,
        paused: current.paused,
        rate: current.rate,
      };
    }

    const dtSec = Math.max(0, (nowMs - prev.timestampMs) / 1000);
    const expected = prev.paused
      ? prev.position
      : prev.position + dtSec * prev.rate;
    if (Math.abs(current.position - expected) > this.seekThresholdSec) {
      return {
        action: "seek",
        position: current.position,
        paused: current.paused,
        rate: current.rate,
      };
    }

    return null;
  }

  reset() {
    this.suppressLocalUntil = 0;
    this.lastSnapshot = null;
  }
}

// Wire protocol encoders/decoders aligned with crates/lunampv-relay.

export function encodeJoin({ room, nickname, passcode, serverToken }) {
  const payload = {
    type: "join",
    room: normalizeRoomCode(room),
    nickname: String(nickname || "Guest").trim().slice(0, 32) || "Guest",
  };
  if (typeof passcode === "string" && passcode.trim().length > 0) {
    payload.passcode = passcode.trim();
  }
  if (typeof serverToken === "string" && serverToken.trim().length > 0) {
    payload.server_token = serverToken.trim();
  }
  return JSON.stringify(payload);
}

export function encodeSync({
  action,
  position,
  paused,
  rate,
  sentAtMs = Date.now(),
  mediaTitle,
  streamUrl,
}) {
  const safeAction = VALID_SYNC_ACTIONS.includes(action) ? action : "state";
  const payload = {
    type: "sync",
    action: safeAction,
    position: typeof position === "number" && Number.isFinite(position) ? Math.max(0, position) : 0,
    paused: Boolean(paused),
    rate: typeof rate === "number" && rate > 0 ? rate : 1.0,
    sent_at_ms: Math.floor(sentAtMs),
  };
  if (typeof mediaTitle === "string" && mediaTitle.length > 0) {
    payload.media_title = mediaTitle;
  }
  if (typeof streamUrl === "string" && streamUrl.length > 0) {
    payload.stream_url = streamUrl;
  }
  return JSON.stringify(payload);
}

export function encodePing(clientTsMs = Date.now()) {
  return JSON.stringify({
    type: "ping",
    client_ts_ms: Math.floor(clientTsMs),
  });
}

export function encodeChat(text) {
  const clean = String(text || "").trim().slice(0, 500);
  if (!clean) return null;
  return JSON.stringify({
    type: "chat",
    text: clean,
  });
}

export function encodeReaction(emoji) {
  const valid = normalizeReactionEmoji(emoji);
  if (!valid) {
    return null;
  }
  return JSON.stringify({
    type: "reaction",
    emoji: valid,
  });
}

export function encodeSetStream({ streamUrl, mediaTitle }) {
  return JSON.stringify({
    type: "set_stream",
    stream_url: typeof streamUrl === "string" ? streamUrl.trim() : "",
    media_title: typeof mediaTitle === "string" ? mediaTitle.trim() : "",
  });
}

export function encodeTransferHost(targetId) {
  const target = String(targetId || "").trim();
  if (!target) return null;
  return JSON.stringify({
    type: "transfer_host",
    target_id: target,
  });
}

export function decodeServerMessage(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { type: "invalid", error: "Malformed JSON frame" };
    }
  }
  if (!obj || typeof obj !== "object" || typeof obj.type !== "string") {
    return { type: "invalid", error: "Missing message type" };
  }
  return obj;
}
