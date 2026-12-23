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

  const audioParts: string[] = [];
  if (stats?.audio_codec) audioParts.push(stats.audio_codec);
  if (stats && stats.audio_channels > 0) audioParts.push(`${stats.audio_channels}ch`);
  if (stats && stats.audio_sample_rate > 0) {
    audioParts.push(`${(stats.audio_sample_rate / 1000).toFixed(1)} kHz`);
  }
  if (stats && stats.audio_bitrate > 0) audioParts.push(formatBitrate(stats.audio_bitrate));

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
          value={
            [stats?.video_codec || stats?.video_format, stats?.video_pixel_format]
              .filter(Boolean)
              .join(" / ") || "--"
          }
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
        <StatRow label={t("stats.audioStream")} value={audioParts.join(" / ") || "--"} />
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
          value={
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
  tone,
}: {
  label: string;
  value: string;
  tone?: "ok" | "warn";
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-[11.5px] min-w-0">
      <span className="text-[#94a3b8] shrink-0">{label}</span>
      <span
        title={value}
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
