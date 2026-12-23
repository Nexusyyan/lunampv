import { useEffect, useState } from "react";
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

function parseShaderNames(raw: string): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[;:]/)
    .map((s) => basenameFromPath(s.trim()))
    .filter(Boolean);
}

function formatVfSummary(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const vpyMatch = raw.match(/file=(?:%\d+%)*([^:,]+)/i);
  if (vpyMatch && vpyMatch[1]) {
    return basenameFromPath(vpyMatch[1].replace(/\\([:,='"])/g, "$1"));
  }
  return raw.trim();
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

  useEffect(() => {
    if (!open) return;
    let active = true;
    const fetchStats = async () => {
      try {
        const next = await ipc.mpvGetMediaStats();
        if (active) setStats(next);
      } catch {
        // Fallback to live telemetry snapshot if extended query is temporarily unavailable.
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
  }, [open]);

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

  const cacheText =
    stats && (stats.cache_duration > 0 || stats.cache_fw_bytes > 0)
      ? `${stats.cache_duration.toFixed(1)}s${stats.cache_fw_bytes > 0 ? ` (${formatBytes(stats.cache_fw_bytes)})` : ""}`
      : stats && stats.file_size > 0
        ? formatBytes(stats.file_size)
        : "--";

  return (
    <section
      data-testid="media-info-overlay"
      aria-label={t("stats.title")}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="luna-cinema-popover luna-cinema-drawer-blur fixed top-[56px] left-[16px] z-35 w-[min(396px,calc(100vw-32px))] max-h-[calc(100vh-140px)] overflow-y-auto luna-scroll p-3.5 flex flex-col gap-3 text-[#f8fafc]"
    >
      <header className="flex items-center justify-between gap-2 pb-2 border-b border-white/12">
        <div className="flex items-center gap-2 min-w-0">
          <Activity size={14} strokeWidth={1.8} className="text-[var(--color-dark-accent)] shrink-0" />
          <h2 className="m-0 text-[13px] font-semibold tracking-[-0.01em] truncate">
            {t("stats.title")}
          </h2>
          <kbd className="luna-telemetry text-[10.5px] px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-white/10 text-[#cbd5e1] shrink-0">
            {shortcutLabel}
          </kbd>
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
        <div className="text-[12.5px] font-medium text-[#f8fafc] truncate" title={titleDisplay}>
          {titleDisplay}
        </div>
        <div className="luna-telemetry text-[11px] text-[#94a3b8] truncate" title={sourceDisplay}>
          {sourceDisplay}
        </div>
      </div>

      {/* Video & Renderer */}
      <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
        <div className="text-[11px] font-semibold text-[#94a3b8]">{t("stats.section.video")}</div>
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
      <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
        <div className="text-[11px] font-semibold text-[#94a3b8]">{t("stats.section.audio")}</div>
        <StatRow
          label={t("stats.audioStream")}
          value={audioParts.join(" / ") || "--"}
          title={audioRawParts.join(" / ") || "--"}
        />
      </div>

      {/* Sync, Cache & Pipeline */}
      <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
        <div className="text-[11px] font-semibold text-[#94a3b8]">{t("stats.section.pipeline")}</div>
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
        <StatRow
          label={stats && stats.cache_duration > 0 ? t("stats.cache") : t("stats.fileSize")}
          value={[shortContainer, cacheText].filter((v) => v && v !== "--").join(" / ") || "--"}
          title={
            [stats?.file_format, cacheText].filter((v) => v && v !== "--").join(" / ") || "--"
          }
        />
        <StatRow
          label={t("stats.shaders")}
          value={shaders.length > 0 ? `${shaders.length} (${shaders.join(", ")})` : t("common.none")}
        />
        <StatRow label={t("stats.vf")} value={vfName || t("common.none")} />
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
      <span className="text-[#94a3b8] shrink-0">{label}</span>
      <span
        title={title ?? value}
        className={
          tone === "warn"
            ? "luna-telemetry text-[11.5px] text-[var(--color-dark-warning)] text-right truncate"
            : tone === "ok"
              ? "luna-telemetry text-[11.5px] text-[var(--color-dark-success)] text-right truncate"
              : "luna-telemetry text-[11.5px] text-[#f1f5f9] text-right truncate"
        }
      >
        {value}
      </span>
    </div>
  );
}
