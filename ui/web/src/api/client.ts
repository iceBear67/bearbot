import { getCurrentLocale, tCurrent, type Locale } from "../i18n";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let unauthorizedListener: (() => void) | null = null;

export function onUnauthorized(fn: () => void): void {
  unauthorizedListener = fn;
}

function isUnauthenticatedAuthPath(path: string): boolean {
  const pathname = path.split("?")[0];
  return (
    pathname === "/auth/config" ||
    pathname === "/auth/me" ||
    pathname === "/auth/logout" ||
    pathname.startsWith("/auth/token/") ||
    pathname.startsWith("/auth/challenges/") ||
    pathname.startsWith("/auth/passkey/")
  );
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (method !== "GET" && method !== "HEAD") {
    headers["X-Bearbot-UI"] = "1";
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const base =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : "";
  const resp = await fetch(`${base}/ui/api/v1${path}`, {
    method,
    headers,
    body,
    credentials: "same-origin",
    signal: options.signal,
  });
  const text = await resp.text();
  let parsed: unknown = null;
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }
  if (!resp.ok) {
    if (resp.status === 401 && !isUnauthenticatedAuthPath(path)) {
      unauthorizedListener?.();
    }
    if (resp.status === 502 && parsed && typeof parsed === "object" && "code" in parsed && parsed.code === "daemon_response_too_large") {
      throw new ApiError(resp.status, tCurrent("error.daemonResponseTooLarge"));
    }
    const msg =
      typeof parsed === "object" && parsed !== null && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : tCurrent("error.http", { status: resp.status });
    throw new ApiError(resp.status, msg);
  }
  return parsed as T;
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
