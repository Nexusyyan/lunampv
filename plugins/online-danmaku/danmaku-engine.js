// 60/120fps HTML5 Canvas danmaku engine with Bilibili XML parser, collision-free lane allocation,
// monotonic phase-locked clock (eliminating telemetry polling jitter), and offscreen sprite caching.

export const DEFAULT_DANMAKU_CONFIG = Object.freeze({
  enabled: true,
  opacity: 0.88,
  fontSize: 22,
  speed: 1.0,
  areaRatio: 0.5,
  maxDensity: 60,
  fixedDurationSec: 4.5,
  blocklistText: "",
});

const DANMAKU_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';

export function decodeXmlEntities(input) {
  if (typeof input !== "string") return "";
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function intColorToHex(colorInt) {
  const num = Number(colorInt);
  if (!Number.isFinite(num)) return "#ffffff";
  const clamped = Math.max(0, Math.min(0xffffff, Math.floor(num)));
  return `#${clamped.toString(16).padStart(6, "0")}`;
}

export function modeToKind(modeNum) {
  const mode = Number(modeNum);
  if (mode === 4) return "bottom";
  if (mode === 5) return "top";
  if (mode === 1 || mode === 2 || mode === 3) return "scroll";
  return null;
}

export function parseBilibiliXml(xmlText) {
  if (typeof xmlText !== "string" || xmlText.trim().length === 0) return [];
  const items = [];
  const tagRegex = /<d\s+[^>]*p=["']([^"']+)["'][^>]*>([\s\S]*?)<\/d>/gi;
  let match;
  let seq = 0;

  while ((match = tagRegex.exec(xmlText)) !== null) {
    const attrs = match[1].split(",");
    if (attrs.length < 4) continue;

    const time = parseFloat(attrs[0]);
    const mode = parseInt(attrs[1], 10);
    const size = parseInt(attrs[2], 10);
    const colorInt = parseInt(attrs[3], 10);
    const kind = modeToKind(mode);
    if (!Number.isFinite(time) || time < 0 || !kind) continue;

    const text = decodeXmlEntities(match[2]).replace(/[\r\n]+/g, " ").trim();
    if (!text) continue;

    items.push({
      id: attrs[7] ? String(attrs[7]) : `dm-${seq}`,
      seq: seq++,
      time,
      mode,
      kind,
      sourceSize: Number.isFinite(size) && size > 0 ? size : 25,
      color: intColorToHex(colorInt),
      text,
    });
  }

  items.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.seq - b.seq));
  return items;
}

export function compileBlocklist(rawText) {
  if (typeof rawText !== "string" || rawText.trim().length === 0) return [];
  const tokens = rawText
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  const matchers = [];
  for (const token of tokens) {
    if (token.length >= 3 && token.startsWith("/") && token.endsWith("/")) {
      try {
        const re = new RegExp(token.slice(1, -1), "i");
        matchers.push((text) => re.test(text));
        continue;
      } catch {
        // Fall back to literal substring match for invalid regex syntax.
      }
    }
    const needle = token.toLowerCase();
    matchers.push((text) => text.toLowerCase().includes(needle));
  }
  return matchers;
}

export function filterDanmakuItems(items, rawBlocklist) {
  if (!Array.isArray(items)) return [];
  const matchers = Array.isArray(rawBlocklist)
    ? rawBlocklist
    : compileBlocklist(rawBlocklist);
  if (matchers.length === 0) return [...items];
  return items.filter((item) => {
    if (!item || typeof item.text !== "string") return false;
    return !matchers.some((fn) => fn(item.text));
  });
}

export function estimateTextWidth(text, fontSize) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Wide CJK glyphs occupy roughly 1.0em, ASCII roughly 0.58em.
    units += code >= 0x2e80 ? 1.0 : 0.58;
  }
  return Math.ceil(units * fontSize);
}

function binarySearchTime(items, targetTime) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].time < targetTime) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export class DanmakuLayoutEngine {
  constructor(options = {}) {
    this.config = { ...DEFAULT_DANMAKU_CONFIG, ...(options.config || {}) };
    this.measureFn =
      typeof options.measureText === "function"
        ? options.measureText
        : estimateTextWidth;
    this.rawItems = [];
    this.items = [];
    this.active = [];
    this.cursor = 0;
    this.lastTime = 0;
  }

  setItems(items) {
    this.rawItems = Array.isArray(items) ? [...items] : [];
    this.rawItems.sort((a, b) => (a.time !== b.time ? a.time - b.time : (a.seq || 0) - (b.seq || 0)));
    this._rebuildFiltered();
    this.seek(this.lastTime);
  }

  setConfig(patch) {
    const prevBlock = this.config.blocklistText;
    this.config = { ...this.config, ...(patch || {}) };
    if (this.config.blocklistText !== prevBlock) {
      this._rebuildFiltered();
      this.seek(this.lastTime);
    }
  }

  _rebuildFiltered() {
    this.items = filterDanmakuItems(this.rawItems, this.config.blocklistText);
  }

  seek(timeSec) {
    const t = typeof timeSec === "number" && Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;
    this.active = [];
    this.cursor = binarySearchTime(this.items, Math.max(0, t - 0.15));
    this.lastTime = t;
  }

  clear() {
    this.active = [];
  }

  getActiveCount() {
    return this.active.length;
  }

  getTotalCount() {
    return this.items.length;
  }

  _laneGeometry(viewportHeight) {
    const fontSize = Math.max(12, Math.min(48, Number(this.config.fontSize) || 22));
    const laneHeight = Math.round(fontSize * 1.34);
    const areaRatio = Math.max(0.25, Math.min(1.0, Number(this.config.areaRatio) || 0.5));
    const topMargin = 10;
    const usableHeight = Math.max(laneHeight, Math.floor(viewportHeight * areaRatio) - topMargin);
    const maxLanes = Math.max(1, Math.floor(usableHeight / laneHeight));
    return { fontSize, laneHeight, maxLanes, topMargin };
  }

  _allocateScrollLane(currentTime, width, speedPx, viewportWidth, maxLanes) {
    const minGapPx = 22;
    const newTravelToLeft = viewportWidth / speedPx;

    for (let lane = 0; lane < maxLanes; lane++) {
      let conflict = false;
      for (let i = 0; i < this.active.length; i++) {
        const other = this.active[i];
        if (other.kind !== "scroll" || other.lane !== lane) continue;
        const elapsed = currentTime - other.spawnTime;
        const otherX = viewportWidth - elapsed * other.speedPx;
        const otherRight = otherX + other.width;

        // Condition 1: previous comment must have fully entered the right edge with gap.
        if (otherRight + minGapPx > viewportWidth) {
          conflict = true;
          break;
        }
        // Condition 2: new comment must not catch up to previous comment before previous exits.
        const otherRemaining = Math.max(0, otherRight / other.speedPx);
        if (speedPx > other.speedPx && newTravelToLeft < otherRemaining) {
          conflict = true;
          break;
        }
      }
      if (!conflict) return lane;
    }
    return -1;
  }

  _allocateFixedLane(kind, currentTime, maxLanes) {
    for (let lane = 0; lane < maxLanes; lane++) {
      let occupied = false;
      for (let i = 0; i < this.active.length; i++) {
        const other = this.active[i];
        if (other.kind === kind && other.lane === lane && other.endTime > currentTime) {
          occupied = true;
          break;
        }
      }
      if (!occupied) return lane;
    }
    return -1;
  }

  step(currentTime, viewportWidth, viewportHeight, playbackRate = 1.0) {
    if (!this.config.enabled || viewportWidth <= 0 || viewportHeight <= 0) {
      return [];
    }

    const t = Math.max(0, Number(currentTime) || 0);
    // Automatic seek resync if playback jumped backward or leaped forward by > 2.5s.
    if (t < this.lastTime - 0.5 || t > this.lastTime + 2.5) {
      this.seek(t);
    }
    this.lastTime = t;

    const rate = Math.max(0.25, Math.min(4.0, Number(playbackRate) || 1.0));
    const speedMult = Math.max(0.4, Math.min(2.5, Number(this.config.speed) || 1.0));
    const baseScrollSec = Math.max(3.0, 8.2 / (speedMult * Math.sqrt(rate)));
    const fixedSec = Math.max(2.0, (Number(this.config.fixedDurationSec) || 4.5) / Math.sqrt(rate));
    const maxDensity = Math.max(5, Math.min(300, Math.floor(this.config.maxDensity || 60)));
    const { fontSize, laneHeight, maxLanes, topMargin } = this._laneGeometry(viewportHeight);

    // 1. Prune expired comments.
    const nextActive = [];
    for (let i = 0; i < this.active.length; i++) {
      const c = this.active[i];
      if (t >= c.endTime || t < c.spawnTime - 0.2) continue;
      if (c.kind === "scroll") {
        c.x = viewportWidth - (t - c.spawnTime) * c.speedPx;
        if (c.x + c.width < -4) continue;
      } else {
        c.x = (viewportWidth - c.width) / 2;
      }
      nextActive.push(c);
    }
    this.active = nextActive;

    // 2. Spawn new comments up to currentTime.
    const staleCutoff = t - 1.25;
    while (this.cursor < this.items.length && this.items[this.cursor].time <= t) {
      const item = this.items[this.cursor++];
      if (item.time < staleCutoff) continue;
      if (this.active.length >= maxDensity) continue;

      const width = Math.max(12, this.measureFn(item.text, fontSize));

      if (item.kind === "scroll") {
        const totalDistance = viewportWidth + width;
        const speedPx = totalDistance / baseScrollSec;
        const lane = this._allocateScrollLane(t, width, speedPx, viewportWidth, maxLanes);
        if (lane < 0) continue;
        const y = topMargin + lane * laneHeight + fontSize;
        this.active.push({
          id: item.id,
          kind: "scroll",
          text: item.text,
          color: item.color,
          fontSize,
          width,
          lane,
          spawnTime: item.time,
          endTime: item.time + baseScrollSec,
          speedPx,
          x: viewportWidth - (t - item.time) * speedPx,
          y,
          _sprite: null,
        });
      } else if (item.kind === "top") {
        const lane = this._allocateFixedLane("top", t, maxLanes);
        if (lane < 0) continue;
        const y = topMargin + lane * laneHeight + fontSize;
        this.active.push({
          id: item.id,
          kind: "top",
          text: item.text,
          color: item.color,
          fontSize,
          width,
          lane,
          spawnTime: item.time,
          endTime: item.time + fixedSec,
          speedPx: 0,
          x: (viewportWidth - width) / 2,
          y,
          _sprite: null,
        });
      } else if (item.kind === "bottom") {
        const lane = this._allocateFixedLane("bottom", t, maxLanes);
        if (lane < 0) continue;
        // Reserve bottom HUD clearance (72px) and stack upward.
        const bottomBase = Math.max(topMargin + fontSize, viewportHeight - 72);
        const y = bottomBase - lane * laneHeight;
        if (y < topMargin + fontSize) continue;
        this.active.push({
          id: item.id,
          kind: "bottom",
          text: item.text,
          color: item.color,
          fontSize,
          width,
          lane,
          spawnTime: item.time,
          endTime: item.time + fixedSec,
          speedPx: 0,
          x: (viewportWidth - width) / 2,
          y,
          _sprite: null,
        });
      }
    }

    return this.active;
  }
}

function createSpriteCanvas(pixelW, pixelH) {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const c = document.createElement("canvas");
    c.width = pixelW;
    c.height = pixelH;
    return c;
  }
  if (typeof OffscreenCanvas === "function") {
    return new OffscreenCanvas(pixelW, pixelH);
  }
  return null;
}

export class DanmakuCanvasRenderer {
  constructor(canvas, engine, options = {}) {
    this.canvas = canvas;
    this.ctx2d = canvas ? canvas.getContext("2d") : null;
    this.engine = engine;
    this.rafId = null;
    this.paused = true;
    this.buffering = false;
    this.playbackRate = 1.0;
    this.rateCorrection = 1.0;
    this.clockInitialized = false;
    this.mediaTime = 0;
    this.lastClockMs = 0;
    this.lastTelemetryPos = null;
    this.stallPolls = 0;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.wasEmpty = true;
    this.lastDirtyBottom = 0;
    this.nowFn = typeof options.now === "function" ? options.now : () => performance.now();

    if (this.ctx2d) {
      this.engine.measureFn = (text, fontSize) => {
        this.ctx2d.font = `600 ${fontSize}px ${DANMAKU_FONT_FAMILY}`;
        return Math.ceil(this.ctx2d.measureText(text).width);
      };
    }
  }

  resize(cssWidth, cssHeight, dpr = 1) {
    if (!this.canvas || !this.ctx2d) return;
    const safeW = Math.max(0, Math.floor(cssWidth));
    const safeH = Math.max(0, Math.floor(cssHeight));
    const safeDpr = Math.max(1, Math.min(2, Number(dpr) || 1));
    if (safeW === this.width && safeH === this.height && safeDpr === this.dpr) return;
    this.width = safeW;
    this.height = safeH;
    this.dpr = safeDpr;
    this.canvas.width = Math.floor(safeW * safeDpr);
    this.canvas.height = Math.floor(safeH * safeDpr);
    this.canvas.style.width = `${safeW}px`;
    this.canvas.style.height = `${safeH}px`;
    this.canvas.style.willChange = "transform";
    this.ctx2d.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
    this.wasEmpty = true;
    this.lastDirtyBottom = 0;
    if (this.paused || this.buffering) {
      this.renderOnce(this.mediaTime);
    }
  }

  _advanceClockTo(nowMs) {
    if (!this.clockInitialized) {
      this.lastClockMs = nowMs;
      return this.mediaTime;
    }
    if (this.paused || this.buffering || this.lastClockMs <= 0) {
      this.lastClockMs = nowMs;
      return this.mediaTime;
    }
    const rawDt = (nowMs - this.lastClockMs) / 1000;
    this.lastClockMs = nowMs;
    if (rawDt > 0) {
      // Clamp dt to 100ms so background tab sleep never teleports comments.
      const dt = Math.min(rawDt, 0.1);
      this.mediaTime += dt * this.playbackRate * this.rateCorrection;
    }
    return this.mediaTime;
  }

  syncPlayback({ timePos, paused, rate, idle, eof, capturedAtMs = 0 }) {
    const now = this.nowFn();
    const prevClock = this.getInterpolatedTime(now);
    const nextPos =
      typeof timePos === "number" && Number.isFinite(timePos) ? Math.max(0, timePos) : prevClock;
    const nextPaused = Boolean(paused || idle || eof);
    const nextRate = typeof rate === "number" && rate > 0 ? rate : 1.0;

    if (!this.clockInitialized) {
      this.clockInitialized = true;
      this.mediaTime = nextPos;
      this.lastClockMs = 0;
      this.paused = nextPaused;
      this.buffering = false;
      this.playbackRate = nextRate;
      this.rateCorrection = 1.0;
      this.lastTelemetryPos = nextPos;
      this.stallPolls = 0;
      this._updateLoopState();
      if (this.paused) this.renderOnce(nextPos);
      return;
    }

    // Detect real seek jumps (backward or forward > 1.2s).
    const rawDelta = Math.abs(nextPos - prevClock);
    if (rawDelta > 1.2) {
      this.engine.seek(nextPos);
      this.mediaTime = nextPos;
      this.lastClockMs = 0;
      this.rateCorrection = 1.0;
      this.buffering = false;
      this.stallPolls = 0;
      this.paused = nextPaused;
      this.playbackRate = nextRate;
      this.lastTelemetryPos = nextPos;
      this._updateLoopState();
      if (this.paused) this.renderOnce(nextPos);
      return;
    }

    if (nextPaused) {
      this.mediaTime = nextPos;
      this.lastClockMs = 0;
      this.paused = true;
      this.buffering = false;
      this.playbackRate = nextRate;
      this.rateCorrection = 1.0;
      this.stallPolls = 0;
      this.lastTelemetryPos = nextPos;
      this._updateLoopState();
      this.renderOnce(nextPos);
      return;
    }

    const wasPaused = this.paused;
    this.paused = false;
    this.playbackRate = nextRate;

    if (wasPaused) {
      this.mediaTime = nextPos;
      this.lastClockMs = 0;
      this.buffering = false;
      this.rateCorrection = 1.0;
      this.stallPolls = 0;
      this.lastTelemetryPos = nextPos;
      this._updateLoopState();
      return;
    }

    // Detect genuine network buffering / decoder stall (unchanged time_pos across >= 2 polls).
    const prevTel = this.lastTelemetryPos;
    this.lastTelemetryPos = nextPos;
    if (prevTel !== null && Math.abs(nextPos - prevTel) < 0.005) {
      this.stallPolls += 1;
      if (this.stallPolls >= 2) {
        this.buffering = true;
        this.lastClockMs = 0;
        this.rateCorrection = 1.0;
        this._updateLoopState();
        return;
      }
    } else {
      const wasBuffering = this.buffering;
      this.stallPolls = 0;
      this.buffering = false;
      if (wasBuffering) {
        this.mediaTime = nextPos;
        this.lastClockMs = 0;
        this.rateCorrection = 1.0;
        this._updateLoopState();
        return;
      }
    }

    // Phase-locked loop with deadband: extrapolate true position using telemetry capturedAtMs
    // when available so variable snapshot latency never causes periodic PLL rate jitter.
    const capturedMs = Number(capturedAtMs) || 0;
    const sampleAgeSec =
      capturedMs > 0
        ? Math.max(0, Math.min(0.4, (Date.now() - capturedMs) / 1000))
        : 0.05;
    const estimatedLivePos = nextPos + sampleAgeSec * nextRate;
    const err = estimatedLivePos - prevClock;
    if (Math.abs(err) <= 0.18) {
      this.rateCorrection = 1.0;
    } else {
      this.rateCorrection = Math.max(0.92, Math.min(1.08, 1.0 + err * 0.18));
    }

    this._updateLoopState();
  }

  getInterpolatedTime(nowMs = this.nowFn()) {
    if (!this.clockInitialized || this.paused || this.buffering || this.lastClockMs <= 0) {
      return this.mediaTime;
    }
    const elapsedSec = Math.min(0.1, Math.max(0, (nowMs - this.lastClockMs) / 1000));
    return this.mediaTime + elapsedSec * this.playbackRate * this.rateCorrection;
  }

  refreshLoop() {
    this._updateLoopState();
    if (!this.engine.config.enabled) {
      this.clearCanvas();
    } else if (this.paused || this.buffering) {
      this.renderOnce(this.mediaTime);
    }
  }

  _shouldRunLoop() {
    return (
      Boolean(this.canvas && this.ctx2d) &&
      Boolean(this.engine.config.enabled) &&
      !this.paused &&
      !this.buffering &&
      this.engine.getTotalCount() > 0 &&
      this.width > 0 &&
      this.height > 0
    );
  }

  _updateLoopState() {
    if (this._shouldRunLoop()) {
      if (this.rafId === null && typeof requestAnimationFrame === "function") {
        this.lastClockMs = 0;
        const tick = (rafTs) => {
          this.rafId = null;
          if (!this._shouldRunLoop()) return;
          const now = typeof rafTs === "number" && Number.isFinite(rafTs) ? rafTs : this.nowFn();
          const t = this._advanceClockTo(now);
          this.renderOnce(t);
          this.rafId = requestAnimationFrame(tick);
        };
        this.rafId = requestAnimationFrame(tick);
      }
    } else if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  clearCanvas() {
    if (!this.ctx2d) return;
    if (this.wasEmpty) return;
    const clearH = this.lastDirtyBottom > 0 ? Math.min(this.height, this.lastDirtyBottom) : this.height;
    this.ctx2d.clearRect(0, 0, this.width, clearH);
    this.wasEmpty = true;
    this.lastDirtyBottom = 0;
  }

  _getOrBuildSprite(comment, fontSize) {
    const existing = comment._sprite;
    if (
      existing &&
      existing.fontSize === fontSize &&
      existing.dpr === this.dpr &&
      existing.color === comment.color
    ) {
      return existing;
    }

    const strokeW = Math.max(2, Math.round(fontSize * 0.13));
    const padX = Math.ceil(strokeW + 2);
    const padTop = Math.ceil(fontSize * 0.25 + strokeW);
    const padBottom = Math.ceil(fontSize * 0.35 + strokeW);
    const cssW = Math.max(16, Math.ceil(comment.width) + padX * 2);
    const cssH = Math.ceil(fontSize + padTop + padBottom);
    const pixelW = Math.max(1, Math.ceil(cssW * this.dpr));
    const pixelH = Math.max(1, Math.ceil(cssH * this.dpr));

    const offscreen = createSpriteCanvas(pixelW, pixelH);
    if (!offscreen) return null;
    const octx = offscreen.getContext("2d");
    if (!octx) return null;

    octx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    octx.font = `600 ${fontSize}px ${DANMAKU_FONT_FAMILY}`;
    octx.textBaseline = "alphabetic";
    octx.lineJoin = "round";
    octx.lineWidth = strokeW;
    octx.strokeStyle = "rgba(0, 0, 0, 0.78)";
    octx.fillStyle = comment.color;

    const baselineY = fontSize + padTop;
    octx.strokeText(comment.text, padX, baselineY);
    octx.fillText(comment.text, padX, baselineY);

    const sprite = {
      canvas: offscreen,
      cssW,
      cssH,
      padX,
      baselineY,
      fontSize,
      dpr: this.dpr,
      color: comment.color,
    };
    comment._sprite = sprite;
    return sprite;
  }

  renderOnce(mediaTime) {
    if (!this.ctx2d || this.width <= 0 || this.height <= 0) return;
    if (!this.engine.config.enabled) {
      this.clearCanvas();
      return;
    }

    const comments = this.engine.step(mediaTime, this.width, this.height, this.playbackRate);
    if (comments.length === 0) {
      this.clearCanvas();
      return;
    }

    // Clear only the previous dirty vertical span rather than dirtying the whole Retina backing store.
    if (!this.wasEmpty) {
      const clearH =
        this.lastDirtyBottom > 0 ? Math.min(this.height, this.lastDirtyBottom) : this.height;
      this.ctx2d.clearRect(0, 0, this.width, clearH);
    }

    const opacity = Math.max(0.1, Math.min(1.0, Number(this.engine.config.opacity) || 0.88));
    const fontSize = Math.max(12, Math.min(48, Number(this.engine.config.fontSize) || 22));
    const dpr = this.dpr || 1;
    let maxBottom = 0;

    this.ctx2d.save();
    this.ctx2d.globalAlpha = opacity;

    let fallbackConfigured = false;
    for (let i = 0; i < comments.length; i++) {
      const c = comments[i];
      const sprite = this._getOrBuildSprite(c, fontSize);
      if (sprite) {
        // Snap to physical Retina pixels (1/dpr) instead of coarse 1px CSS steps.
        const drawX = Math.round((c.x - sprite.padX) * dpr) / dpr;
        const drawY = Math.round((c.y - sprite.baselineY) * dpr) / dpr;
        this.ctx2d.drawImage(sprite.canvas, drawX, drawY, sprite.cssW, sprite.cssH);
        const bottom = Math.ceil(drawY + sprite.cssH + 2);
        if (bottom > maxBottom) maxBottom = bottom;
      } else {
        if (!fallbackConfigured) {
          this.ctx2d.font = `600 ${fontSize}px ${DANMAKU_FONT_FAMILY}`;
          this.ctx2d.textBaseline = "alphabetic";
          this.ctx2d.lineJoin = "round";
          this.ctx2d.lineWidth = Math.max(2, Math.round(fontSize * 0.13));
          this.ctx2d.strokeStyle = "rgba(0, 0, 0, 0.78)";
          fallbackConfigured = true;
        }
        const rx = Math.round(c.x * dpr) / dpr;
        const ry = Math.round(c.y * dpr) / dpr;
        this.ctx2d.strokeText(c.text, rx, ry);
        this.ctx2d.fillStyle = c.color;
        this.ctx2d.fillText(c.text, rx, ry);
        const bottom = Math.ceil(ry + fontSize * 0.5 + 4);
        if (bottom > maxBottom) maxBottom = bottom;
      }
    }
    this.ctx2d.restore();
    this.wasEmpty = false;
    this.lastDirtyBottom = Math.min(this.height, maxBottom);
  }

  destroy() {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.clearCanvas();
  }
}
