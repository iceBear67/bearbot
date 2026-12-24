import { describe, expect, it } from "vitest";
import { formatClockTime, formatNumber, formatShortTime } from "../src/api/client";

describe("formatNumber", () => {
  it("abbreviates thousands, millions and billions", () => {
    expect(formatNumber(0)).toBe("0");
    expect(formatNumber(999)).toBe("999");
    expect(formatNumber(1_000)).toBe("1K");
    expect(formatNumber(12_300)).toBe("12.3K");
    expect(formatNumber(100_000)).toBe("100K");
    expect(formatNumber(999_499)).toBe("999K");
    expect(formatNumber(999_500)).toBe("1M");
    expect(formatNumber(1_000_000)).toBe("1M");
    expect(formatNumber(12_345_678)).toBe("12.3M");
    expect(formatNumber(999_499_999)).toBe("999M");
    expect(formatNumber(999_500_000)).toBe("1B");
    expect(formatNumber(1_000_000_000)).toBe("1B");
    expect(formatNumber(2_500_000_000)).toBe("2.5B");
  });
});


describe("locale-aware time formatting", () => {
  const ts = new Date(2025, 7, 12, 20, 0, 0).getTime();

  it("formats short date/time without fixed-index slicing across locales", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const short = formatShortTime(ts, locale);
      expect(short).toContain("8/12");
      expect(short).toContain("20:00");
      expect(short).not.toContain("2025");
    }
  });

  it("formats clock time consistently across locales", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const clock = formatClockTime(ts, locale);
      expect(clock).toContain("20:00:00");
      expect(clock).not.toContain("2025");
    }
  });
});
