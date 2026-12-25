import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, setCurrentLocale } from "../src/i18n";
import {
  countDaysInclusive,
  describeRange,
  detectPreset,
  normalizeRange,
  parsePickerIsoValue,
  presetToRange,
  shiftLocalDate,
  shiftRangeWindow,
} from "../src/utils/dateRange";

describe("dateRange helpers", () => {
  const today = "2026-12-23";

  beforeEach(() => {
    setCurrentLocale(DEFAULT_LOCALE);
  });

  it("computes presets and detects them accurately", () => {
    expect(presetToRange("today", today)).toEqual({ start: "2026-12-23", end: "2026-12-23" });
    expect(presetToRange("yesterday", today)).toEqual({ start: "2026-12-22", end: "2026-12-22" });
    expect(presetToRange("7d", today)).toEqual({ start: "2026-12-17", end: "2026-12-23" });
    expect(presetToRange("14d", today)).toEqual({ start: "2026-12-10", end: "2026-12-23" });
    expect(presetToRange("30d", today)).toEqual({ start: "2026-11-24", end: "2026-12-23" });

    expect(detectPreset({ start: "2026-12-17", end: "2026-12-23" }, today)).toBe("7d");
    expect(detectPreset({ start: "2026-12-01", end: "2026-12-10" }, today)).toBe("custom");
  });

  it("shifts dates and windows while clamping upper bound", () => {
    expect(shiftLocalDate("2026-03-01", -1)).toBe("2026-02-28");
    expect(countDaysInclusive("2026-12-17", "2026-12-23")).toBe(7);

    expect(shiftRangeWindow({ start: "2026-12-17", end: "2026-12-23" }, -1, today)).toEqual({
      start: "2026-12-10",
      end: "2026-12-16",
    });
    expect(shiftRangeWindow({ start: "2026-12-15", end: "2026-12-21" }, 1, today)).toEqual({
      start: "2026-12-17",
      end: "2026-12-23",
    });
  });

  it("parses single and range ISO picker values and normalizes ordering", () => {
    expect(parsePickerIsoValue("2026-12-20")).toEqual({ start: "2026-12-20", end: "2026-12-20" });
    expect(parsePickerIsoValue("2026-12-20/2026-12-15")).toEqual({
      start: "2026-12-15",
      end: "2026-12-20",
    });
    expect(parsePickerIsoValue("not-a-date")).toBeNull();
    expect(normalizeRange("2026-12-25", "2026-12-20", today)).toEqual({
      start: "2026-12-20",
      end: "2026-12-23",
    });
  });

  it("generates clear copy for single day and multi-day ranges", () => {
    expect(describeRange({ start: today, end: today }, today).heroTitle).toBe("Token 与费用");
    expect(describeRange({ start: "2026-12-17", end: today }, today).heroTitle).toBe("Token 与费用");
    expect(describeRange({ start: "2026-12-01", end: "2026-12-05" }, today).trendTitle).toBe("区间用量趋势（共 5 天）");
  });
});
