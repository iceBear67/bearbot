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

export function presetToRange(preset: DatePreset, today: string): LocalDateRange {
  switch (preset) {
    case "today":
      return { start: today, end: today };
    case "yesterday": {
      const y = shiftLocalDate(today, -1);
      return { start: y, end: y };
    }
    case "7d":
      return { start: shiftLocalDate(today, -6), end: today };
    case "14d":
      return { start: shiftLocalDate(today, -13), end: today };
    case "30d":
      return { start: shiftLocalDate(today, -29), end: today };
  }
}

export function detectPreset(range: LocalDateRange, today: string): DatePreset | "custom" {
  const presets: DatePreset[] = ["today", "yesterday", "7d", "14d", "30d"];
  for (const p of presets) {
    const r = presetToRange(p, today);
    if (r.start === range.start && r.end === range.end) {
      return p;
    }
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

export function describeRange(range: LocalDateRange, today: string): RangeCopy {
  const days = countDaysInclusive(range.start, range.end);
  const isSingleDay = days === 1;
  const preset = detectPreset(range, today);
  const shortStart = range.start.slice(5);
  const shortEnd = range.end.slice(5);

  if (preset === "today") {
    return {
      shortLabel: "今日",
      compactBadge: range.start,
      heroTitle: "今日 Token 与费用",
      pieTitle: "今日 Token 构成",
      trendTitle: "近 14 天用量趋势",
      trendSubtitle: "按本地日期汇总，点击柱条可切换查看单日明细",
      days,
      isSingleDay: true,
    };
  }
  if (preset === "yesterday") {
    return {
      shortLabel: "昨日",
      compactBadge: range.start,
      heroTitle: "昨日 Token 与费用",
      pieTitle: "昨日 Token 构成",
      trendTitle: "用量趋势（截至昨日 14 天）",
      trendSubtitle: "按本地日期汇总，点击柱条可切换查看单日明细",
      days,
      isSingleDay: true,
    };
  }
  if (isSingleDay) {
    return {
      shortLabel: shortStart,
      compactBadge: range.start,
      heroTitle: `${shortStart} Token 与费用`,
      pieTitle: `${shortStart} Token 构成`,
      trendTitle: `用量趋势（截至 ${shortStart} 的 14 天）`,
      trendSubtitle: "按本地日期汇总，点击柱条可切换查看单日明细",
      days,
      isSingleDay: true,
    };
  }
  const presetNames: Partial<Record<DatePreset, string>> = {
    "7d": "近 7 天",
    "14d": "近 14 天",
    "30d": "近 30 天",
  };
  const label = preset !== "custom" && presetNames[preset] ? presetNames[preset]! : `${shortStart} ~ ${shortEnd}`;
  return {
    shortLabel: label,
    compactBadge: `${range.start} ~ ${range.end}`,
    heroTitle: `${label} Token 与费用`,
    pieTitle: `${label} Token 构成`,
    trendTitle: `区间用量趋势（共 ${days} 天）`,
    trendSubtitle: `${range.start} 至 ${range.end} 每日汇总，点击柱条可切至单日`,
    days,
    isSingleDay: false,
  };
}
