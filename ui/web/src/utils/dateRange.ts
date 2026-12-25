export type DatePreset = "today" | "yesterday" | "7d" | "14d" | "30d";

export interface LocalDateRange {
  start: string;
  end: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function getTodayLocalDate(): string {
  return formatLocalDate(new Date());
}

export function parseLocalDate(raw: string): Date | null {
  const m = DATE_RE.exec(raw.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(y, mo - 1, day);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== day) {
    return null;
  }
  return dt;
}

export function shiftLocalDate(raw: string, deltaDays: number): string {
  const dt = parseLocalDate(raw);
  if (!dt) return raw;
  dt.setDate(dt.getDate() + deltaDays);
  return formatLocalDate(dt);
}

export function countDaysInclusive(start: string, end: string): number {
  const s = parseLocalDate(start);
  const e = parseLocalDate(end);
  if (!s || !e) return 1;
  const utcS = Date.UTC(s.getFullYear(), s.getMonth(), s.getDate());
  const utcE = Date.UTC(e.getFullYear(), e.getMonth(), e.getDate());
  return Math.max(1, Math.round((utcE - utcS) / 86_400_000) + 1);
}

export function normalizeRange(start: string, end: string, maxDate?: string): LocalDateRange {
  let s = parseLocalDate(start) ? start : maxDate || getTodayLocalDate();
  let e = parseLocalDate(end) ? end : s;
  if (s > e) {
    [s, e] = [e, s];
  }
  if (maxDate && e > maxDate) {
    e = maxDate;
    if (s > e) s = e;
  }
  return { start: s, end: e };
}

const PRESET_OFFSETS: Record<DatePreset, [number, number]> = {
  today: [0, 0],
  yesterday: [-1, -1],
  "7d": [-6, 0],
  "14d": [-13, 0],
  "30d": [-29, 0],
};

export function presetToRange(preset: DatePreset, today: string): LocalDateRange {
  const [sOff, eOff] = PRESET_OFFSETS[preset];
  return {
    start: sOff === 0 ? today : shiftLocalDate(today, sOff),
    end: eOff === 0 ? today : shiftLocalDate(today, eOff),
  };
}

export function detectPreset(range: LocalDateRange, today: string): DatePreset | "custom" {
  for (const p of Object.keys(PRESET_OFFSETS) as DatePreset[]) {
    const r = presetToRange(p, today);
    if (r.start === range.start && r.end === range.end) return p;
  }
  return "custom";
}

export function shiftRangeWindow(range: LocalDateRange, direction: -1 | 1, maxDate: string): LocalDateRange {
  const span = countDaysInclusive(range.start, range.end);
  const delta = direction * span;
  let nextStart = shiftLocalDate(range.start, delta);
  let nextEnd = shiftLocalDate(range.end, delta);
  if (direction > 0 && nextEnd > maxDate) {
    nextEnd = maxDate;
    nextStart = shiftLocalDate(maxDate, -(span - 1));
  }
  return { start: nextStart, end: nextEnd };
}

export function parsePickerIsoValue(raw: string): LocalDateRange | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split("/");
  if (parts.length === 1) {
    if (!parseLocalDate(parts[0])) return null;
    return { start: parts[0], end: parts[0] };
  }
  if (parts.length === 2) {
    const a = parts[0].trim();
    const b = parts[1].trim();
    if (!parseLocalDate(a) || !parseLocalDate(b)) return null;
    return a <= b ? { start: a, end: b } : { start: b, end: a };
  }
  return null;
}

export interface RangeCopy {
  shortLabel: string;
  compactBadge: string;
  heroTitle: string;
  pieTitle: string;
  trendTitle: string;
  trendSubtitle: string;
  days: number;
  isSingleDay: boolean;
}

import { tCurrent } from "../i18n";

const MULTI_DAY_LABEL_KEYS: Partial<Record<DatePreset, "range.7d" | "range.14d" | "range.30d">> = {
  "7d": "range.7d",
  "14d": "range.14d",
  "30d": "range.30d",
};

export function describeRange(range: LocalDateRange, today: string): RangeCopy {
  const days = countDaysInclusive(range.start, range.end);
  const isSingleDay = days === 1;
  const preset = detectPreset(range, today);
  const shortStart = range.start.slice(5);
  const shortEnd = range.end.slice(5);

  if (isSingleDay) {
    const shortLabel =
      preset === "today"
        ? tCurrent("range.today")
        : preset === "yesterday"
          ? tCurrent("range.yesterday")
          : shortStart;
    const trendTitle =
      preset === "today"
        ? tCurrent("range.trendTitleToday")
        : preset === "yesterday"
          ? tCurrent("range.trendTitleYesterday")
          : tCurrent("range.trendTitleUntil", { date: shortStart });
    return {
      shortLabel,
      compactBadge: range.start,
      heroTitle: tCurrent("range.heroTitle"),
      pieTitle: tCurrent("range.pieTitle", { label: shortLabel }),
      trendTitle,
      trendSubtitle: tCurrent("range.trendSubtitle"),
      days,
      isSingleDay: true,
    };
  }
  const presetKey = preset !== "custom" ? MULTI_DAY_LABEL_KEYS[preset] : undefined;
  const label = presetKey ? tCurrent(presetKey) : `${shortStart} ~ ${shortEnd}`;
  return {
    shortLabel: label,
    compactBadge: `${range.start} ~ ${range.end}`,
    heroTitle: tCurrent("range.heroTitle"),
    pieTitle: tCurrent("range.pieTitle", { label }),
    trendTitle: tCurrent("range.trendTitleRange", { days }),
    trendSubtitle: tCurrent("range.trendSubtitleRange", { start: range.start, end: range.end }),
    days,
    isSingleDay: false,
  };
}
