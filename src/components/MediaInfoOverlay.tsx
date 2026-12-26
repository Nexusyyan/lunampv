import { useEffect, useRef, useState } from "react";
import { Activity, X } from "lucide-react";
import { Button } from "./ui/Button";
import { basenameFromPath, formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { ipc } from "../lib/ipc";
import type { MpvMediaStats, MpvTelemetry } from "../types/ipc";

interface MediaInfoOverlayProps {
  open: boolean;
  telemetry: MpvTelemetry;
  canonicalSourceUrl?: string | null;
  shortcutLabel: string;
  onClose: () => void;
}

function formatBitrate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "--";
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function formatFps(fps: number): string {
  if (!Number.isFinite(fps) || fps <= 0) return "--";
  return fps.toFixed(2);
}

/**
 * Splits mpv `glsl-shaders` paths safely on both Windows (`;` / drive letters `C:\...`)
 * and Unix (`:`), returning clean shader basenames without breaking drive prefixes.
 */
export function parseShaderNames(raw: string): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  const isWindowsList = trimmed.includes(";") || /(?:^|;)[A-Za-z]:[\\/]/.test(trimmed);
  const parts = isWindowsList ? trimmed.split(";") : trimmed.split(":");
  return parts
    .map((s) => basenameFromPath(s.trim()))
    .filter(Boolean);
}

/**
 * Extracts a concise video filter summary from mpv's `vf` string.
 * Supports mpv length-prefixed `%len%payload` strings and Windows `D:\` / `D\:` paths.
 */
export function formatVfSummary(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const trimmed = raw.trim();

  // Exact mpv length-prefixed syntax: file=%41%C:\Users\...\mvtools_60.vpy:buffered-frames=4
  const lenPrefixMatch = trimmed.match(/file=%(\d+)%/i);
  if (lenPrefixMatch && lenPrefixMatch.index !== undefined) {
    const byteLen = Number.parseInt(lenPrefixMatch[1], 10);
    const payloadStart = lenPrefixMatch.index + lenPrefixMatch[0].length;
    if (Number.isFinite(byteLen) && byteLen > 0) {
      // Slice by UTF-8 byte length for full accuracy with non-ASCII paths.
      const rest = trimmed.slice(payloadStart);
      if (typeof TextEncoder !== "undefined") {
        const enc = new TextEncoder();
        let accBytes = 0;
        let endIdx = 0;
        for (const ch of rest) {
          const chBytes = enc.encode(ch).length;
          if (accBytes + chBytes > byteLen) break;
          accBytes += chBytes;
          endIdx += ch.length;
        }
        const extracted = rest.slice(0, endIdx).trim();
        if (extracted) return basenameFromPath(extracted);
      } else {
        const extracted = rest.slice(0, byteLen).trim();
        if (extracted) return basenameFromPath(extracted);
      }
    }
  }

  // Fallback for escaped Windows drive colons (file=D\:\vs\mvtools_60.vpy:...) or unescaped file=...
  const fileMatch = trimmed.match(/file=((?:[A-Za-z]\\?:)?(?:\\:|[^:,])+)/i);
  if (fileMatch && fileMatch[1]) {
    const cleaned = fileMatch[1].replace(/\\([:,='"])/g, "$1").trim();
    if (cleaned) return basenameFromPath(cleaned);
  }

  return trimmed;
}

export function formatShortVideoCodec(codec?: string, fallbackFormat?: string): string {
  const raw = (codec || fallbackFormat || "").trim();
  if (!raw) return "";
  if (/\b(h\.?264|avc1?)\b/i.test(raw)) return "H.264";
  if (/\b(h\.?265|hevc|hvc1|hev1)\b/i.test(raw)) return "HEVC";
  if (/\bav1\b/i.test(raw)) return "AV1";
  if (/\bvp9\b/i.test(raw)) return "VP9";
  if (/\bvp8\b/i.test(raw)) return "VP8";
  if (/\bprores\b/i.test(raw)) return "ProRes";
  if (/\bmpeg-?4\b/i.test(raw)) return "MPEG-4";
  if (/\bmpeg-?2\b/i.test(raw)) return "MPEG-2";
  const cleaned = raw.replace(/\s*\([^)]*\)/g, "").split(/\s*\/\s*/)[0]?.trim() || raw;
  return cleaned;
}

export function formatShortAudioCodec(codec?: string): string {
  const raw = (codec || "").trim();
  if (!raw) return "";
  if (/\be-?ac-?3\b|enhanced.*ac-?3/i.test(raw)) return "E-AC-3";
  if (/\bac-?3\b/i.test(raw)) return "AC-3";
  if (/\btruehd\b/i.test(raw)) return "TrueHD";
  if (/\bdts\b|\bdca\b/i.test(raw)) return "DTS";
  if (/\baac\b/i.test(raw)) return "AAC";
  if (/\bopus\b/i.test(raw)) return "Opus";
  if (/\bflac\b/i.test(raw)) return "FLAC";
  if (/\balac\b/i.test(raw)) return "ALAC";
  if (/\bmp3\b|mpeg audio layer 3/i.test(raw)) return "MP3";
  if (/\bvorbis\b/i.test(raw)) return "Vorbis";
  if (/\bpcm\b/i.test(raw)) return "PCM";
  const cleaned = raw.replace(/\s*\([^)]*\)/g, "").split(/\s*\/\s*/)[0]?.trim() || raw;
  return cleaned;
}

export function formatShortContainer(format?: string): string {
  const raw = (format || "").trim();
  if (!raw) return "";
  if (/\bmp4\b/i.test(raw) && /\bmov\b/i.test(raw)) return "MP4/MOV";
  if (/\bmatroska\b/i.test(raw) && /\bwebm\b/i.test(raw)) return "MKV/WebM";
  if (/\bmatroska\b/i.test(raw)) return "MKV";
  if (/\bwebm\b/i.test(raw)) return "WebM";
  if (/\bmpegts\b/i.test(raw)) return "MPEG-TS";
  if (/\bhls\b/i.test(raw)) return "HLS";
  if (/\bdash\b/i.test(raw)) return "DASH";
  if (/\bflv\b/i.test(raw)) return "FLV";
  if (/\bavi\b/i.test(raw)) return "AVI";
  if (/\bogg\b/i.test(raw)) return "OGG";
  const first = raw.split(",")[0]?.trim() || raw;
  return first.toUpperCase();
}

export function MediaInfoOverlay({
  open,
  telemetry,
  canonicalSourceUrl,
  shortcutLabel,
  onClose,
}: MediaInfoOverlayProps) {
  const { t } = useI18n();
  const [stats, setStats] = useState<MpvMediaStats | null>(null);
  const inFlightRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Clear stale stats whenever overlay closes or media path changes.
  useEffect(() => {
    setStats(null);
  }, [open, telemetry.path]);

  // Allow dismissing Media Info overlay with Escape.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const fetchStats = async () => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        const next = await ipc.mpvGetMediaStats();
        if (active) setStats(next);
      } catch {
        if (active) setStats(null);
      } finally {
        inFlightRef.current = false;
      }
    };
    void fetchStats();
    const timer = window.setInterval(() => {
      void fetchStats();
    }, 500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [open, telemetry.path]);

  if (!open) return null;

  const vw = stats?.video_width || telemetry.video_width;
  const vh = stats?.video_height || telemetry.video_height;
  const ow = stats?.osd_width || telemetry.osd_width;
  const oh = stats?.osd_height || telemetry.osd_height;
  const resText =
    vw > 0 && vh > 0 ? (ow > 0 && oh > 0 ? `${vw}x${vh} -> ${ow}x${oh}` : `${vw}x${vh}`) : "--";

  const srcFps = stats?.container_fps || 0;
  const vfFps = stats?.estimated_vf_fps || telemetry.estimated_vf_fps || 0;
  const dispFps = stats?.display_fps || telemetry.display_fps || 0;
  const fpsText = `${srcFps > 0 ? `${formatFps(srcFps)} -> ` : ""}${formatFps(vfFps)} fps / ${dispFps > 0 ? `${dispFps.toFixed(1)} Hz` : "--"}`;

  const voDrop = stats ? stats.vo_drop : telemetry.vo_drop;
  const decDrop = stats ? stats.dec_drop : telemetry.dec_drop;
  const voDelayed = stats ? stats.vo_delayed : telemetry.vo_delayed;
  const hasDrops = voDrop > 0 || decDrop > 0;

  const shaders = parseShaderNames(stats?.glsl_shaders ?? telemetry.glsl_shaders);
  const vfName = formatVfSummary(stats?.vf ?? telemetry.vf);

  const colorParts = [stats?.colormatrix, stats?.primaries, stats?.gamma].filter(
    (v): v is string => Boolean(v && v.trim())
  );
  if (stats && stats.sig_peak > 1.05) {
    colorParts.push(`HDR ${stats.sig_peak.toFixed(1)}x`);
  }

  const shortVideoCodec = formatShortVideoCodec(stats?.video_codec, stats?.video_format);
  const videoCodecDisplay =
    [shortVideoCodec, stats?.video_pixel_format].filter(Boolean).join(" / ") || "--";
  const videoCodecRawTitle =
    [stats?.video_codec || stats?.video_format, stats?.video_pixel_format]
      .filter(Boolean)
      .join(" / ") || "--";

  const audioParts: string[] = [];
  const audioRawParts: string[] = [];
  const shortAudioCodec = formatShortAudioCodec(stats?.audio_codec);
  if (shortAudioCodec) audioParts.push(shortAudioCodec);
  if (stats?.audio_codec) audioRawParts.push(stats.audio_codec);
  if (stats && stats.audio_channels > 0) {
    audioParts.push(`${stats.audio_channels}ch`);
    audioRawParts.push(`${stats.audio_channels}ch`);
  }
  if (stats && stats.audio_sample_rate > 0) {
    const khz = `${(stats.audio_sample_rate / 1000).toFixed(1)} kHz`;
    audioParts.push(khz);
    audioRawParts.push(khz);
  }
  if (stats && stats.audio_bitrate > 0) {
    const br = formatBitrate(stats.audio_bitrate);
    audioParts.push(br);
    audioRawParts.push(br);
  }

  const shortContainer = formatShortContainer(stats?.file_format);

  const sourceDisplay =
    canonicalSourceUrl || telemetry.path || telemetry.filename || t("common.none");
  const titleDisplay =
    telemetry.media_title || basenameFromPath(telemetry.filename || sourceDisplay);

  const hasStreamCache = Boolean(stats && (stats.cache_duration > 0 || stats.cache_fw_bytes > 0));
  const cacheText = hasStreamCache
    ? `${(stats?.cache_duration ?? 0).toFixed(1)}s${stats && stats.cache_fw_bytes > 0 ? ` (${formatBytes(stats.cache_fw_bytes)})` : ""}`
    : stats && stats.file_size > 0
      ? formatBytes(stats.file_size)
      : "--";

  return (
    <section
      data-testid="media-info-overlay"
      aria-label={t("stats.title")}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="luna-cinema-popover luna-cinema-drawer-blur fixed top-[56px] left-[16px] z-35 w-[min(396px,calc(100vw-32px))] max-h-[calc(100vh-140px)] overflow-y-auto luna-scroll p-3.5 flex flex-col gap-3 text-[var(--cinema-text-primary)]"
    >
      <header className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--cinema-hairline-soft)]">
        <div className="flex items-center gap-2 min-w-0">
          <Activity size={14} strokeWidth={1.8} className="text-[var(--cinema-accent)] shrink-0" />
          <h2 className="m-0 text-[13px] font-semibold tracking-[-0.01em] truncate">
            {t("stats.title")}
          </h2>
          {shortcutLabel && (
            <kbd className="luna-telemetry text-[10.5px] px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--cinema-surface-item)] text-[var(--cinema-text-secondary)] shrink-0">
              {shortcutLabel}
            </kbd>
          )}
        </div>
        <Button
          variant="cinema"
          size="icon"
          onClick={onClose}
          aria-label={t("common.close")}
          className="h-6 w-6 shrink-0"
        >
          <X size={13} />
        </Button>
      </header>

      <div className="flex flex-col gap-1 min-w-0">
        <div className="text-[12.5px] font-medium text-[var(--cinema-text-primary)] truncate" title={titleDisplay}>
          {titleDisplay}
        </div>
        <div className="luna-telemetry text-[11px] text-[var(--cinema-text-muted)] truncate" title={sourceDisplay}>
          {sourceDisplay}
        </div>
      </div>

      {/* Video & Renderer */}
      <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--cinema-hairline-soft)]">
        <div className="text-[11px] font-semibold text-[var(--cinema-text-muted)]">{t("stats.section.video")}</div>
        <StatRow
          label={t("stats.codec")}
          value={videoCodecDisplay}
          title={videoCodecRawTitle}
        />
        <StatRow label={t("stats.resolution")} value={resText} />
        <StatRow label={t("stats.fps")} value={fpsText} />
        <StatRow label={t("stats.bitrate")} value={formatBitrate(stats?.video_bitrate ?? 0)} />
        {colorParts.length > 0 && (
          <StatRow label={t("stats.color")} value={colorParts.join(" / ")} />
        )}
        <StatRow
          label={t("stats.renderer")}
          value={
            [stats?.current_vo || telemetry.current_vo, stats?.gpu_context || telemetry.gpu_context]
              .filter(Boolean)
              .join(" / ") || "--"
          }
        />
        <StatRow
          label={t("stats.hwdec")}
          value={stats?.hwdec_current || telemetry.hwdec_current || t("drawer.hwdecSoftware")}
        />
      </div>

      {/* Audio */}
      <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--cinema-hairline-soft)]">
        <div className="text-[11px] font-semibold text-[var(--cinema-text-muted)]">{t("stats.section.audio")}</div>
        <StatRow
          label={t("stats.audioStream")}
          value={audioParts.join(" / ") || "--"}
          title={audioRawParts.join(" / ") || "--"}
        />
      </div>

      {/* Sync, Cache & Pipeline */}
      <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--cinema-hairline-soft)]">
        <div className="text-[11px] font-semibold text-[var(--cinema-text-muted)]">{t("stats.section.pipeline")}</div>
        <StatRow
          label={t("stats.drops")}
          value={t("stats.dropsValue", { vo: voDrop, dec: decDrop, delayed: voDelayed })}
          tone={hasDrops ? "warn" : "ok"}
        />
        <StatRow
          label={t("stats.avSync")}
          value={
            stats
              ? `${stats.avsync >= 0 ? "+" : ""}${(stats.avsync * 1000).toFixed(1)} ms`
              : "--"
          }
        />
        {shortContainer && (
          <StatRow
            label={t("stats.container")}
            value={shortContainer}
            title={stats?.file_format || shortContainer}
          />
        )}
        <StatRow
          label={hasStreamCache ? t("stats.cache") : t("stats.fileSize")}
          value={cacheText}
        />
        <StatRow
          label={t("stats.shaders")}
          value={shaders.length > 0 ? `${shaders.length} (${shaders.join(", ")})` : t("common.none")}
        />
        <StatRow label={t("stats.vf")} value={vfName || t("common.none")} title={stats?.vf || telemetry.vf || undefined} />
      </div>
    </section>
  );
}

function StatRow({
  label,
  value,
  title,
  tone,
}: {
  label: string;
  value: string;
  title?: string;
  tone?: "ok" | "warn";
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-[11.5px] min-w-0">
      <span className="text-[var(--cinema-text-muted)] shrink-0">{label}</span>
      <span
        title={title ?? value}
        className={
          tone === "warn"
            ? "luna-telemetry text-[11.5px] text-[var(--cinema-warning)] text-right truncate"
            : tone === "ok"
              ? "luna-telemetry text-[11.5px] text-[var(--cinema-success)] text-right truncate"
              : "luna-telemetry text-[11.5px] text-[var(--cinema-text-primary)] text-right truncate"
        }
      >
        {value}
      </span>
    </div>
  );
}
