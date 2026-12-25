import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { Locale } from "./locales";
import { nextLocale, resolveInitialLocale, writeStoredLocale } from "./locales";
import type { MessageKey } from "./messages";
import { getCurrentLocale, setCurrentLocale, translate, type MessageParams } from "./translate";

export interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  t: (key: MessageKey, params?: MessageParams) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function applyLocaleToDocument(locale: Locale): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
  document.title = translate(locale, "app.title");
}

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<Locale>(() => {
    const initial = resolveInitialLocale();
    setCurrentLocale(initial);
    return initial;
  });

  useEffect(() => {
    setCurrentLocale(locale);
    applyLocaleToDocument(locale);
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setCurrentLocale(next);
    setLocaleState(next);
    writeStoredLocale(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next = nextLocale(prev);
      setCurrentLocale(next);
      writeStoredLocale(next);
      return next;
    });
  }, []);

  const t = useCallback(
    (key: MessageKey, params?: MessageParams) => translate(locale, key, params),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, toggleLocale, t }),
    [locale, setLocale, toggleLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

const fallbackContext: I18nContextValue = {
  get locale() {
    return getCurrentLocale();
  },
  setLocale: (next) => {
    setCurrentLocale(next);
    writeStoredLocale(next);
    applyLocaleToDocument(next);
  },
  toggleLocale: () => {
    const next = nextLocale(getCurrentLocale());
    setCurrentLocale(next);
    writeStoredLocale(next);
    applyLocaleToDocument(next);
  },
  t: (key, params) => translate(getCurrentLocale(), key, params),
};

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  return ctx ?? fallbackContext;
}
