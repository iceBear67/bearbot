import { applyScheme, createScheme, tonalSpot, type DynamicScheme } from "material/theme/2025";

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "bearbot-ui-theme";
export const THEME_SEED_COLOR = "#1A73E8";

function hexFromArgb(argb: number): string {
  return "#" + (argb & 0xffffff).toString(16).padStart(6, "0");
}

const cachedSchemes: Record<ResolvedTheme, DynamicScheme> = {
  light: createScheme(THEME_SEED_COLOR, { mode: "light", variant: tonalSpot }),
  dark: createScheme(THEME_SEED_COLOR, { mode: "dark", variant: tonalSpot }),
};

export function getAppScheme(resolved: ResolvedTheme): DynamicScheme {
  return cachedSchemes[resolved];
}

export function parseStoredTheme(value: string | null): ThemeMode {
  if (value === "light" || value === "dark" || value === "system") {
    return value;
  }
  return "system";
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || !window.matchMedia) {
    return "light";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveTheme(mode: ThemeMode, systemTheme: ResolvedTheme): ResolvedTheme {
  return mode === "system" ? systemTheme : mode;
}

export function nextThemeMode(mode: ThemeMode): ThemeMode {
  if (mode === "system") return "light";
  if (mode === "light") return "dark";
  return "system";
}

export function readStoredThemeMode(): ThemeMode {
  if (typeof window === "undefined") return "system";
  try {
    return parseStoredTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function writeStoredThemeMode(mode: ThemeMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // 存储不可用时仅在当前会话生效。
  }
}

export function applyResolvedThemeToDocument(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const dark = resolved === "dark";
  const root = document.documentElement;
  const scheme = getAppScheme(resolved);

  applyScheme(scheme, root);
  root.classList.toggle("dark", dark);
  root.classList.toggle("dark-theme", dark);
  root.setAttribute("data-theme-mode", resolved);
  root.style.colorScheme = resolved;

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", hexFromArgb(scheme.surface));
  }
}

export interface ChartPalette {
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  cost: string;
  messages: string;
  p50: string;
  p90: string;
  grid: string;
  axisText: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  tooltipMuted: string;
}

export function getChartPalette(resolved: ResolvedTheme): ChartPalette {
  const scheme = getAppScheme(resolved);
  const primary = hexFromArgb(scheme.primary);
  const tertiary = hexFromArgb(scheme.tertiary);
  const grid = hexFromArgb(scheme.outlineVariant);
  const axisText = hexFromArgb(scheme.onSurfaceVariant);
  const tooltipBg = hexFromArgb(
    resolved === "dark" ? scheme.surfaceContainerHigh : scheme.surfaceContainerLowest,
  );
  const tooltipText = hexFromArgb(scheme.onSurface);

  if (resolved === "dark") {
    return {
      input: primary,
      output: tertiary,
      cacheRead: "#6DD58C",
      cacheWrite: "#FFB951",
      cost: primary,
      messages: tertiary,
      p50: primary,
      p90: "#FFB951",
      grid,
      axisText,
      tooltipBg,
      tooltipBorder: "transparent",
      tooltipText,
      tooltipMuted: axisText,
    };
  }
  return {
    input: primary,
    output: tertiary,
    cacheRead: "#146C2E",
    cacheWrite: "#C77700",
    cost: primary,
    messages: tertiary,
    p50: primary,
    p90: "#C77700",
    grid,
    axisText,
    tooltipBg,
    tooltipBorder: "transparent",
    tooltipText,
    tooltipMuted: axisText,
  };
}
