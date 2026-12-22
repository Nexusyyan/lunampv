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
  if (!VALID_REACTIONS.includes(emoji)) {
    return null;
  }
  return JSON.stringify({
    type: "reaction",
    emoji,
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
