import { DEFAULT_LOCALE, type Locale } from "./locales";
import { enUSMessages, zhCNMessages, type MessageKey } from "./messages";

export type MessageParams = Record<string, string | number>;

export const MESSAGES: Record<Locale, Record<MessageKey, string>> = {
  "zh-CN": zhCNMessages,
  "en-US": enUSMessages,
};

let currentLocale: Locale = DEFAULT_LOCALE;

export function getCurrentLocale(): Locale {
  return currentLocale;
}

export function setCurrentLocale(locale: Locale): void {
  currentLocale = locale;
}

export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) return String(params[key]);
    return match;
  });
}

export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const table = MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
  const template = table[key] ?? MESSAGES[DEFAULT_LOCALE][key] ?? key;
  return formatMessage(template, params);
}

export function tCurrent(key: MessageKey, params?: MessageParams): string {
  return translate(currentLocale, key, params);
}
