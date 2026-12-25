import { DEFAULT_LOCALE, type Locale } from "./types";

export { DEFAULT_LOCALE, type Locale };
export const SUPPORTED_LOCALES: Locale[] = ["zh-CN", "en-US"];
export const LOCALE_STORAGE_KEY = "bearbot-ui-locale";

export const LOCALE_LABELS: Record<Locale, string> = {
  "zh-CN": "中文",
  "en-US": "EN",
};

export function parseStoredLocale(value: string | null | undefined): Locale | null {
  if (value === "zh-CN" || value === "en-US") return value;
  return null;
}

export function detectBrowserLocale(languages?: readonly string[]): Locale {
  const list =
    languages ??
    (typeof navigator !== "undefined"
      ? navigator.languages && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : []
      : []);
  for (const raw of list) {
    const lang = String(raw).toLowerCase();
    if (lang.startsWith("zh")) return "zh-CN";
    if (lang.length > 0) return "en-US";
  }
  return DEFAULT_LOCALE;
}

export function readStoredLocale(): Locale | null {
  if (typeof window === "undefined") return null;
  try {
    return parseStoredLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeStoredLocale(locale: Locale): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // 存储不可用时仅在当前会话生效。
  }
}

export function resolveInitialLocale(): Locale {
  return readStoredLocale() ?? detectBrowserLocale();
}

export function nextLocale(locale: Locale): Locale {
  return locale === "zh-CN" ? "en-US" : "zh-CN";
}
