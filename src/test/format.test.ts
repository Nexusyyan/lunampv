import { describe, expect, it } from "vitest";
import {
  basenameFromPath,
  formatBytes,
  formatOffsetSeconds,
  formatProgressPercent,
  formatSpeed,
  formatTimecode,
  isSubtitlePath,
} from "../lib/format";

describe("format utilities", () => {
  it("formats timecodes accurately with hours and edge inputs", () => {
    expect(formatTimecode(0)).toBe("00:00");
    expect(formatTimecode(65)).toBe("01:05");
    expect(formatTimecode(3661.8)).toBe("01:01:01");
    expect(formatTimecode(-10)).toBe("00:00");
    expect(formatTimecode(Number.NaN)).toBe("00:00");
  });

  it("formats subtitle offsets, speeds, and bytes", () => {
    expect(formatOffsetSeconds(0)).toBe("0.00s");
    expect(formatOffsetSeconds(0.1)).toBe("+0.10s");
    expect(formatOffsetSeconds(-0.25)).toBe("-0.25s");
    expect(formatSpeed(1)).toBe("1.0x");
    expect(formatSpeed(1.25)).toBe("1.25x");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(28_400_000)).toBe("27.1 MB");
  });

  it("clamps progress percentages and detects subtitles", () => {
    expect(formatProgressPercent(50, 200)).toBe(25);
    expect(formatProgressPercent(250, 200)).toBe(100);
    expect(formatProgressPercent(10, 0)).toBe(0);
    expect(basenameFromPath("C:\\Videos\\sample.mkv")).toBe("sample.mkv");
    expect(isSubtitlePath("/movies/sub.ass")).toBe(true);
    expect(isSubtitlePath("/movies/sub.SRT")).toBe(true);
    expect(isSubtitlePath("/movies/video.mkv")).toBe(false);
  });
});
