export function formatTimecode(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "00:00";
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatOffsetSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || Math.abs(seconds) < 0.005) {
    return "0.00s";
  }
  const sign = seconds > 0 ? "+" : "-";
  return `${sign}${Math.abs(seconds).toFixed(2)}s`;
}

export function formatSpeed(speed: number): string {
  if (!Number.isFinite(speed) || speed <= 0) return "1.0x";
  const rounded = Math.round(speed * 100) / 100;
  return Number.isInteger(rounded) ? `${rounded.toFixed(1)}x` : `${rounded}x`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function formatProgressPercent(pos: number, duration: number): number {
  if (!Number.isFinite(pos) || !Number.isFinite(duration) || duration <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, (pos / duration) * 100));
}

export function basenameFromPath(filePath: string): string {
  if (!filePath) return "";
  const normalized = filePath.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const last = parts[parts.length - 1] || filePath;
  return last;
}

export function isSubtitlePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith(".srt") ||
    lower.endsWith(".ass") ||
    lower.endsWith(".ssa") ||
    lower.endsWith(".vtt") ||
    lower.endsWith(".sub") ||
    lower.endsWith(".sup")
  );
}
