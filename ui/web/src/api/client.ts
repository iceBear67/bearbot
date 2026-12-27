import { ApiError, createBearbotClient, type RequestOptions } from "@bearbot/ui-client/http";
import { getCurrentLocale, tCurrent, type Locale } from "../i18n";

export { ApiError };

const client = createBearbotClient({
  formatError({ status, code, serverMessage }) {
    if (status === 502 && code === "daemon_response_too_large") {
      return tCurrent("error.daemonResponseTooLarge");
    }
    if (serverMessage) {
      return serverMessage;
    }
    return tCurrent("error.http", { status });
  },
});

export function onUnauthorized(fn: () => void): void {
  client.setUnauthorizedHandler(fn);
}

export function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return client.request<T>(path, options);
}

export function formatNumber(n: number, locale: Locale = getCurrentLocale()): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  const scaled = (divisor: number, suffix: string): string => {
    const value = abs / divisor;
    const text = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
    return `${sign}${text.includes(".") ? text.replace(/\.?0+$/, "") : text}${suffix}`;
  };
  if (abs >= 999_500_000) return scaled(1_000_000_000, "B");
  if (abs >= 999_500) return scaled(1_000_000, "M");
  if (abs >= 999.5) return scaled(1_000, "K");
  return n.toLocaleString(locale);
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatDurationSec(sec: number): string {
  if (sec <= 0) return tCurrent("duration.zero");
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return tCurrent("duration.days", { d, h, m });
  if (h > 0) return tCurrent("duration.hours", { h, m });
  if (m > 0) return tCurrent("duration.minutes", { m, s });
  return tCurrent("duration.seconds", { s });
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function formatTime(ts: number | string | null | undefined, locale: Locale = getCurrentLocale()): string {
  if (!ts) return "—";
  const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString(locale, { hour12: false });
}

function toValidDate(ts: number | string | null | undefined): Date | string {
  if (!ts) return "—";
  const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d;
}

export function formatShortTime(ts: number | string | null | undefined, locale: Locale = getCurrentLocale()): string {
  const d = toValidDate(ts);
  if (typeof d === "string") return d;
  return d.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

export function formatClockTime(ts: number | string | null | undefined, locale: Locale = getCurrentLocale()): string {
  const d = toValidDate(ts);
  if (typeof d === "string") return d;
  return d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
