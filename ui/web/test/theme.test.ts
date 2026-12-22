import { describe, expect, it } from "vitest";
import {
  getAppScheme,
  getChartPalette,
  nextThemeMode,
  parseStoredTheme,
  resolveTheme,
} from "../src/theme/theme";

describe("theme", () => {
  it("parses stored theme values and defaults to system", () => {
    expect(parseStoredTheme(null)).toBe("system");
    expect(parseStoredTheme("")).toBe("system");
    expect(parseStoredTheme("unknown")).toBe("system");
    expect(parseStoredTheme("system")).toBe("system");
    expect(parseStoredTheme("light")).toBe("light");
    expect(parseStoredTheme("dark")).toBe("dark");
  });

  it("resolves theme following system preference when mode is system", () => {
    expect(resolveTheme("system", "light")).toBe("light");
    expect(resolveTheme("system", "dark")).toBe("dark");
    expect(resolveTheme("light", "dark")).toBe("light");
    expect(resolveTheme("dark", "light")).toBe("dark");
  });

  it("cycles theme modes in order system -> light -> dark -> system", () => {
    expect(nextThemeMode("system")).toBe("light");
    expect(nextThemeMode("light")).toBe("dark");
    expect(nextThemeMode("dark")).toBe("system");
  });

  it("generates distinct 2025 Material Design 3 schemes and chart palettes", () => {
    const lightScheme = getAppScheme("light");
    const darkScheme = getAppScheme("dark");
    expect(lightScheme.isDark).toBe(false);
    expect(darkScheme.isDark).toBe(true);
    expect(lightScheme.surface).not.toBe(darkScheme.surface);

    const light = getChartPalette("light");
    const dark = getChartPalette("dark");
    expect(light.tooltipBg).not.toBe(dark.tooltipBg);
    expect(light.axisText).not.toBe(dark.axisText);
    expect(light.input).not.toBe(dark.input);
  });
});
