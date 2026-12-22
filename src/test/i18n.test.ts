import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { interpolateMessage, translateKey } from "../lib/i18n";

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{([a-zA-Z0-9_]+)\}/g) ?? [];
  return [...new Set(matches)].sort();
}

describe("i18n bilingual parity", () => {
  it("keeps 100% identical key set between en.json and zh-CN.json", () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(80);
  });

  it("keeps identical interpolation placeholders across locales", () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(zhCN[key].trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(zhCN[key])).toEqual(extractPlaceholders(en[key]));
    }
  });

  it("keeps en.json pure 7-bit ASCII", () => {
    for (const [key, val] of Object.entries(en)) {
      for (let i = 0; i < val.length; i += 1) {
        expect(
          val.charCodeAt(i),
          `Non-ASCII character in en.json key "${key}" at index ${i}`
        ).toBeLessThan(128);
      }
    }
  });

  it("interpolates variables and falls back gracefully", () => {
    expect(interpolateMessage("Resume at {time}", { time: "02:15" })).toBe("Resume at 02:15");
    expect(translateKey("en", "home.resumeAt", { time: "01:00" })).toBe("Resume at 01:00");
    expect(translateKey("zh-CN", "home.resumeAt", { time: "01:00" })).toContain("01:00");
    expect(translateKey("en", "unknown.key")).toBe("unknown.key");
  });
});
