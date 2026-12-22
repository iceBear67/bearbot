import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  applyResolvedThemeToDocument,
  getChartPalette,
  getSystemTheme,
  nextThemeMode,
  readStoredThemeMode,
  resolveTheme,
  writeStoredThemeMode,
  type ChartPalette,
  type ResolvedTheme,
  type ThemeMode,
} from "./theme";

interface ThemeContextValue {
  mode: ThemeMode;
  systemTheme: ResolvedTheme;
  resolvedTheme: ResolvedTheme;
  chartPalette: ChartPalette;
  setMode: (mode: ThemeMode) => void;
  cycleMode: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [mode, setModeState] = useState<ThemeMode>(readStoredThemeMode);
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemTheme);

  const resolvedTheme = useMemo(() => resolveTheme(mode, systemTheme), [mode, systemTheme]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = (matches: boolean) => setSystemTheme(matches ? "dark" : "light");
    sync(mql.matches);
    const onChange = (ev: MediaQueryListEvent) => sync(ev.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    applyResolvedThemeToDocument(resolvedTheme);
  }, [resolvedTheme]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    writeStoredThemeMode(next);
  }, []);

  const cycleMode = useCallback(() => {
    setModeState((prev) => {
      const next = nextThemeMode(prev);
      writeStoredThemeMode(next);
      return next;
    });
  }, []);

  const chartPalette = useMemo(() => getChartPalette(resolvedTheme), [resolvedTheme]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      mode,
      systemTheme,
      resolvedTheme,
      chartPalette,
      setMode,
      cycleMode,
    }),
    [mode, systemTheme, resolvedTheme, chartPalette, setMode, cycleMode],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used within ThemeProvider");
  }
  return ctx;
}
