import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  Coins,
  Cpu,
  Layers,
  MessageSquare,
  RefreshCw,
  Server,
} from "lucide-react";
import { Button, ButtonGroup, ButtonGroupItem, Datepicker, IconButton, LoadingIndicator } from "material/react";
import { apiRequest, formatBytes, formatDurationSec, formatMs, formatNumber, formatTime } from "../api/client";
import type { DailyUsage, OverviewResponse, SysmonSample } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { AlertBanner } from "../components/AlertBanner";
import { StatusBadge } from "../components/Badges";
import { Gauge } from "../components/Gauge";
import { iconHtml } from "../components/iconHtml";
import { ResponsiveTable } from "../components/ResponsiveTable";
import { TonalCard } from "../components/TonalCard";
import { errMsg } from "../hooks/errMsg";
import { useI18n, type MessageKey } from "../i18n";
import { useTheme } from "../theme/ThemeProvider";
import {
  describeRange,
  detectPreset,
  getTodayLocalDate,
  normalizeRange,
  parsePickerIsoValue,
  presetToRange,
  shiftLocalDate,
  shiftRangeWindow,
  type DatePreset,
  type LocalDateRange,
} from "../utils/dateRange";

type DatepickerHost = HTMLElement & { show?: () => void; close?: () => void };

const LATENCY_PHASES: Array<[string, MessageKey]> = [
  ["total", "overview.latencyTotal"],
  ["model", "overview.latencyModel"],
  ["tool", "overview.latencyTool"],
  ["send", "overview.latencySend"],
];

const HERO_TONE = {
  primary: {
    colSpan: "md:col-span-6 xl:col-span-5",
    accentBg: "bg-md-primary text-md-on-primary",
    fg: "text-md-on-primary-container",
    fgMuted: "text-md-on-primary-container/70",
    topBadge: "font-mono tabular-nums",
    valSize: "text-[4rem] sm:text-[4.75rem] md:text-[3.75rem] lg:text-[4.75rem] xl:text-[5.25rem]",
    unitSize: "text-sm sm:text-base",
  },
  tertiary: {
    colSpan: "md:col-span-6 xl:col-span-4",
    accentBg: "bg-md-tertiary text-md-on-tertiary",
    fg: "text-md-on-tertiary-container",
    fgMuted: "text-md-on-tertiary-container/70",
    topBadge: "",
    valSize: "text-[3.5rem] sm:text-[4.25rem] md:text-[3.5rem] lg:text-[4.25rem] xl:text-[4.75rem]",
    unitSize: "text-xs sm:text-sm",
  },
} as const;

const TokenHeroCard: React.FC<{
  tone: keyof typeof HERO_TONE;
  icon: React.ReactNode;
  title: string;
  topBadge: string;
  tokens: number;
  costUsd: number;
  countLabel: string;
  extraChip?: string;
}> = ({ tone, icon, title, topBadge, tokens, costUsd, countLabel, extraChip }) => {
  const t = HERO_TONE[tone];
  return (
    <TonalCard
      tone={tone}
      padding="lg"
      className={`flex min-h-[228px] flex-col justify-between overflow-hidden rounded-[28px]! ${t.colSpan}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${t.accentBg}`}>{icon}</span>
          <span className={`truncate text-sm font-semibold tracking-tight ${t.fg}`}>{title}</span>
        </div>
        <span className={`shrink-0 whitespace-nowrap rounded-full bg-md-surface/70 px-2.5 py-1 text-[11px] font-medium text-md-on-surface ${t.topBadge}`}>
          {topBadge}
        </span>
      </div>
      <div className="my-4 flex flex-1 flex-col justify-center">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <span className={`font-extrabold leading-[0.9] tracking-[-0.04em] tabular-nums ${t.fg} ${t.valSize}`}>
            {formatNumber(tokens)}
          </span>
          <span className={`font-semibold uppercase tracking-wider ${t.fgMuted} ${t.unitSize}`}>tokens</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className={`rounded-full px-3 py-1 font-mono font-semibold tabular-nums ${t.accentBg}`}>
          ${costUsd.toFixed(4)}
        </span>
        <span className="rounded-full bg-md-surface/70 px-3 py-1 font-medium text-md-on-surface">{countLabel}</span>
        {extraChip && (
          <span className={`rounded-full bg-md-surface/55 px-3 py-1 font-mono tabular-nums ${t.fg}`}>{extraChip}</span>
        )}
      </div>
    </TonalCard>
  );
};

export const OverviewPage: React.FC<{ onAgentState?: (state: string) => void }> = ({ onAgentState }) => {
  const { chartPalette } = useTheme();
  const { t, locale } = useI18n();
  const [today, setToday] = useState<string>(() => getTodayLocalDate());
  const [range, setRange] = useState<LocalDateRange>(() => {
    const t = getTodayLocalDate();
    return { start: t, end: t };
  });
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [metric, setMetric] = useState<"tokens" | "cost" | "messages">("tokens");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const refreshTimerRef = useRef<number | null>(null);
  const reqSeqRef = useRef(0);
  const rangePickerRef = useRef<DatepickerHost | null>(null);

  const minSelectableDate = useMemo(() => shiftLocalDate(today, -89), [today]);
  const activePreset = useMemo(() => detectPreset(range, today), [range, today]);
  const rangeCopy = useMemo(() => describeRange(range, today), [range, today, locale]);

  const load = useCallback(
    async (targetRange: LocalDateRange = range) => {
      const seq = ++reqSeqRef.current;
      const currentToday = getTodayLocalDate();
      setToday((prev) => (prev === currentToday ? prev : currentToday));
      setRefreshing(true);
      try {
        const params = new URLSearchParams({ start: targetRange.start, end: targetRange.end });
        const res = await apiRequest<OverviewResponse>(`/overview?${params.toString()}`);
        if (seq !== reqSeqRef.current) return;
        setData(res);
        setError(null);
        if (res.agent?.state) onAgentState?.(res.agent.state);
      } catch (e) {
        if (seq !== reqSeqRef.current) return;
        setError(errMsg(e));
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [onAgentState, range],
  );

  const scheduleLoad = useCallback(() => {
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void load();
    }, 500);
  }, [load]);

  useEffect(() => {
    void load(range);
    return () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [load, range]);

  useWSReconnect(load);

  const onOverviewEvent = useCallback(
    (ev: WSEvent) => {
      const payload = ev.data as { kind?: string; sample?: SysmonSample; state?: string } | null;
      if (!payload) return;
      if (payload.kind === "sysmon" && payload.sample) {
        const sample = payload.sample;
        setData((prev) => {
          if (!prev) return prev;
          const prevHist = prev.sysmon?.history ?? [];
          const nextHist = [...prevHist.slice(-59), sample];
          return { ...prev, sysmon: { latest: sample, history: nextHist } };
        });
      } else if (
        payload.kind === "telemetry_updated" ||
        payload.kind === "turn_recorded" ||
        payload.kind === "agent_state" ||
        payload.kind === "session_meta"
      ) {
        scheduleLoad();
      }
    },
    [scheduleLoad],
  );

  useWSTopic("overview", onOverviewEvent);

  const handlePresetChange = (value: unknown) => {
    if (value === "today" || value === "yesterday" || value === "7d" || value === "14d" || value === "30d") {
      setRange(presetToRange(value as DatePreset, today));
    }
  };

  const handleStep = (direction: -1 | 1) => {
    setRange((prev) => shiftRangeWindow(prev, direction, today));
  };

  const handlePickerChange = (raw: string | null | undefined) => {
    if (!raw) return;
    const parsed = parsePickerIsoValue(raw);
    if (!parsed) return;
    setRange(normalizeRange(parsed.start, parsed.end, today));
  };

  const handleBarClick = (entry: unknown) => {
    const row =
      entry && typeof entry === "object" && "payload" in entry
        ? (entry as { payload?: DailyUsage }).payload
        : (entry as DailyUsage | undefined);
    if (row?.date) {
      setRange({ start: row.date, end: row.date });
    }
  };

  if (loading && !data) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-md-on-surface-variant">
        <LoadingIndicator />
        <span>{t("overview.loading")}</span>
      </div>
    );
  }

  const selected = data?.telemetry?.selected ?? data?.telemetry?.today;
  const total = data?.telemetry?.total;
  const daily = data?.telemetry?.daily ?? [];
  const latencies = data?.telemetry?.latencies;
  const recentTurns = data?.telemetry?.recentTurns ?? [];
  const sys = data?.sysmon?.latest;

  const recentTurnChartData = recentTurns.map((t, idx) => {
    const dt = new Date(t.ts);
    const hh = String(dt.getHours()).padStart(2, "0");
    const mm = String(dt.getMinutes()).padStart(2, "0");
    const ss = String(dt.getSeconds()).padStart(2, "0");
    const otherMs = Math.max(0, t.queueWaitMs + t.classifierMs + t.settleMs);
    return {
      key: `${t.id || idx}`,
      label: `${hh}:${mm}`,
      fullTime: `${hh}:${mm}:${ss}`,
      ts: t.ts,
      totalMs: t.totalMs,
      modelMs: t.modelMs,
      toolMs: t.toolMs,
      sendMs: t.sendMs,
      otherMs,
      toolCalls: t.toolCalls,
      status: t.status,
    };
  });

  const phaseMap = new Map((latencies?.phases ?? []).map((p) => [p.phase, p]));
  const latencySummaryPills = LATENCY_PHASES.map(([key, labelKey]) => ({
    key,
    label: t(labelKey),
    p50: phaseMap.get(key)?.p50Ms ?? 0,
    p90: phaseMap.get(key)?.p90Ms ?? 0,
  }));

  const selectedTotalTokens = selected?.totalTokens ?? 0;
  const cumulativeTotalTokens = total?.totalTokens ?? 0;
  const cacheHitPct =
    selectedTotalTokens > 0 ? Math.round(((selected?.cacheReadTokens ?? 0) / selectedTotalTokens) * 100) : 0;
  const periodSharePct =
    cumulativeTotalTokens > 0 ? Math.min(100, Math.round((selectedTotalTokens / cumulativeTotalTokens) * 100)) : 0;

  const pieCategories = [
    { key: "input", name: t("overview.pieInput"), value: selected?.inputTokens ?? 0, color: chartPalette.input },
    { key: "output", name: t("overview.pieOutput"), value: selected?.outputTokens ?? 0, color: chartPalette.output },
    { key: "cacheRead", name: t("overview.pieCacheRead"), value: selected?.cacheReadTokens ?? 0, color: chartPalette.cacheRead },
    { key: "cacheWrite", name: t("overview.pieCacheWrite"), value: selected?.cacheWriteTokens ?? 0, color: chartPalette.cacheWrite },
  ];
  const pieData = pieCategories.filter((d) => d.value > 0);

  const tooltipStyle: React.CSSProperties = {
    backgroundColor: chartPalette.tooltipBg,
    border: "none",
    borderRadius: "16px",
    color: chartPalette.tooltipText,
    fontSize: "12px",
    boxShadow: "none",
  };

  const canStepNext = range.end < today;

  return (
    <div className="space-y-4 sm:space-y-5">
      {error && (
        <AlertBanner
          className="rounded-[24px] py-3 text-sm"
          action={
            <Button variant="text" size="xs" icon={iconHtml(RefreshCw, 14)} onClick={() => void load()}>
              {t("common.retry")}
            </Button>
          }
        >
          <span className="break-words">{error}</span>
        </AlertBanner>
      )}

      {/* Expressive Date & Range Control Strip */}
      <TonalCard tone="low" padding="sm" className="rounded-[28px]!">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
            <ButtonGroup
              kind="connected"
              variant="tonal"
              selection="single"
              size="xs"
              ariaLabel={t("overview.quickPresets")}
              value={activePreset === "custom" ? "" : activePreset}
              onChange={(e) => handlePresetChange(e.detail.value)}
            >
              <ButtonGroupItem value="today" label={t("range.today")} />
              <ButtonGroupItem value="yesterday" label={t("range.yesterday")} />
              <ButtonGroupItem value="7d" label={t("range.7d")} />
              <ButtonGroupItem value="14d" label={t("range.14d")} />
              <ButtonGroupItem value="30d" label={t("range.30d")} />
            </ButtonGroup>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 lg:justify-end">
            <div className="flex items-center gap-1 rounded-full bg-md-surface-container px-1.5 py-1">
              <IconButton
                variant="standard"
                size="xs"
                icon={iconHtml(ChevronLeft, 18)}
                ariaLabel={t("overview.prevPeriod")}
                title={t("overview.prevPeriod")}
                onClick={() => handleStep(-1)}
              />
              <span className="px-1.5 font-mono text-xs font-medium tabular-nums text-md-on-surface">
                {rangeCopy.compactBadge}
              </span>
              <IconButton
                variant="standard"
                size="xs"
                icon={iconHtml(ChevronRight, 18)}
                ariaLabel={t("overview.nextPeriod")}
                title={t("overview.nextPeriod")}
                disabled={!canStepNext}
                onClick={() => handleStep(1)}
              />
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                variant="tonal"
                size="xs"
                icon={iconHtml(CalendarRange, 14)}
                onClick={() => rangePickerRef.current?.show?.()}
              >
                {t("overview.selectDate")}
              </Button>
            </div>
          </div>
        </div>

        {/* Native Material Design 3 modal range datepicker (click same day twice for a single day) */}
        <div className="sr-only">
          <Datepicker
            ref={(el) => {
              rangePickerRef.current = el as DatepickerHost | null;
            }}
            variant="modal"
            selectionMode="range"
            locale={locale}
            dateFormat="YYYY-MM-DD"
            label={t("overview.pickerLabel")}
            ariaLabel={t("overview.pickerAria")}
            min={minSelectableDate}
            max={today}
            value={`${range.start}/${range.end}`}
            onChange={(e) => handlePickerChange(e.detail.value)}
          />
        </div>
      </TonalCard>

      {/* Material 3 Expressive Bento Hero Grid */}
      <div className={`grid grid-cols-1 gap-4 transition-opacity md:grid-cols-12 ${refreshing ? "opacity-80" : "opacity-100"}`}>
        <TokenHeroCard
          tone="primary"
          icon={<Coins className="h-4 w-4" />}
          title={rangeCopy.heroTitle}
          topBadge={rangeCopy.shortLabel}
          tokens={selectedTotalTokens}
          costUsd={selected?.costUsd ?? 0}
          countLabel={t("overview.assistantMessages", { count: selected?.messages ?? 0 })}
          extraChip={selectedTotalTokens > 0 ? t("overview.cacheHit", { pct: cacheHitPct }) : undefined}
        />

        <TokenHeroCard
          tone="tertiary"
          icon={<Layers className="h-4 w-4" />}
          title={t("overview.cumulativeTitle")}
          topBadge={t("overview.last90")}
          tokens={cumulativeTotalTokens}
          costUsd={total?.costUsd ?? 0}
          countLabel={t("overview.totalCount", { count: total?.messages ?? 0 })}
          extraChip={cumulativeTotalTokens > 0 ? t("overview.periodShare", { pct: periodSharePct }) : undefined}
        />

        {/* Side Expressive Stack: Threads + Active Model */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:col-span-12 xl:col-span-3 xl:grid-cols-1">
          <TonalCard
            tone="secondary"
            padding="md"
            className="flex min-h-[106px] flex-col justify-between rounded-[28px]!"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-md-on-secondary-container/85">{t("overview.threadsAndMessages")}</span>
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-md-secondary text-md-on-secondary">
                <MessageSquare className="h-3.5 w-3.5" />
              </span>
            </div>
            <div className="mt-2 flex items-end justify-between gap-3">
              <span className="text-4xl font-extrabold leading-none tracking-tight tabular-nums text-md-on-secondary-container">
                {data?.threads?.totalThreads ?? 0}
              </span>
              <div className="flex flex-wrap items-center justify-end gap-1.5 text-[11px]">
                <span className="rounded-full bg-md-surface/70 px-2.5 py-0.5 font-mono tabular-nums text-md-on-surface">
                  {t("overview.inbound", { count: data?.threads?.totalInbound ?? 0 })}
                </span>
                <span className="rounded-full bg-md-surface/70 px-2.5 py-0.5 font-mono tabular-nums text-md-on-surface">
                  {t("overview.outbound", { count: data?.threads?.totalOutbound ?? 0 })}
                </span>
              </div>
            </div>
          </TonalCard>

          <TonalCard
            tone="container"
            padding="md"
            className="flex min-h-[106px] flex-col justify-between rounded-[28px]!"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-md-on-surface-variant">{t("overview.currentModel")}</span>
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-md-success-container text-md-on-success-container">
                <Cpu className="h-3.5 w-3.5" />
              </span>
            </div>
            <div
              className="mt-2 truncate font-mono text-base font-bold text-md-on-surface"
              title={data?.live?.modelId || t("overview.notReported")}
            >
              {data?.live?.modelId || t("overview.notReported")}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="max-w-full truncate rounded-full bg-md-surface-container-highest px-2.5 py-0.5 text-md-on-surface">
                {data?.live?.provider || t("overview.noProvider")}
              </span>
              <span className="rounded-full bg-md-primary-container px-2.5 py-0.5 font-medium text-md-on-primary-container">
                {t("overview.thinking", { level: data?.live?.thinkingLevel || "off" })}
              </span>
            </div>
          </TonalCard>
        </div>
      </div>

      {/* Trend Chart + Token Composition */}
      <div className="grid grid-cols-1 gap-4 sm:gap-5 xl:grid-cols-3">
        <TonalCard tone="low" padding="lg" className="rounded-[28px]! xl:col-span-2">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight text-md-on-surface">{rangeCopy.trendTitle}</h2>
              <p className="mt-0.5 text-xs text-md-on-surface-variant">{rangeCopy.trendSubtitle}</p>
            </div>
            <ButtonGroup
              kind="connected"
              variant="tonal"
              selection="single"
              required
              size="xs"
              ariaLabel={t("overview.trendMetrics")}
              value={metric}
              onChange={(e) => {
                const next = e.detail.value;
                if (next === "tokens" || next === "cost" || next === "messages") {
                  setMetric(next);
                }
              }}
            >
              <ButtonGroupItem value="tokens" label="Token" />
              <ButtonGroupItem value="cost" label={t("overview.metricCost")} />
              <ButtonGroupItem value="messages" label={t("overview.metricMessages")} />
            </ButtonGroup>
          </div>
          <div className="h-64 w-full sm:h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={daily} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={chartPalette.grid} strokeOpacity={0.35} vertical={false} />
                <XAxis
                  dataKey="date"
                  tickFormatter={(v: string) => v.slice(5)}
                  tick={{ fontSize: 11, fill: chartPalette.axisText }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fontSize: 11, fill: chartPalette.axisText }}
                  tickFormatter={(v: number) =>
                    metric === "tokens"
                      ? formatNumber(v)
                      : metric === "cost"
                        ? v === 0
                          ? "$0"
                          : `$${v.toFixed(v < 0.1 ? 3 : 2)}`
                        : v.toLocaleString(locale)
                  }
                  axisLine={false}
                  tickLine={false}
                  width={56}
                />
                <Tooltip
                  contentStyle={tooltipStyle}
                  labelStyle={{ color: chartPalette.tooltipMuted, marginBottom: 4 }}
                  formatter={(value: number, name: string) => {
                    if (metric === "tokens") return [formatNumber(value), name];
                    if (metric === "cost") return [`$${value.toFixed(4)}`, name];
                    return [value.toLocaleString(locale), name];
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 12, color: chartPalette.axisText }} />
                {metric === "tokens" ? (
                  (
                    [
                      ["inputTokens", t("overview.pieInput"), chartPalette.input],
                      ["outputTokens", t("overview.pieOutput"), chartPalette.output],
                      ["cacheReadTokens", t("overview.pieCacheRead"), chartPalette.cacheRead],
                      ["cacheWriteTokens", t("overview.pieCacheWrite"), chartPalette.cacheWrite, [6, 6, 0, 0]],
                    ] as const
                  ).map(([dataKey, name, fill, radius]) => (
                    <Bar
                      key={dataKey}
                      dataKey={dataKey}
                      name={name}
                      stackId="a"
                      fill={fill}
                      radius={radius ? [...radius] : undefined}
                      onClick={handleBarClick}
                      className="cursor-pointer"
                    />
                  ))
                ) : (
                  <Bar
                    dataKey={metric === "cost" ? "costUsd" : "messages"}
                    name={metric === "cost" ? t("overview.costUsd") : t("overview.metricMessages")}
                    fill={metric === "cost" ? chartPalette.cost : chartPalette.messages}
                    radius={[8, 8, 0, 0]}
                    onClick={handleBarClick}
                    className="cursor-pointer"
                  >
                    {daily.map((d) => (
                      <Cell
                        key={d.date}
                        fill={metric === "cost" ? chartPalette.cost : chartPalette.messages}
                        fillOpacity={rangeCopy.isSingleDay && d.date !== range.end ? 0.45 : 1}
                      />
                    ))}
                  </Bar>
                )}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </TonalCard>

        <TonalCard tone="low" padding="lg" className="flex flex-col justify-between rounded-[28px]!">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-md-on-surface">{rangeCopy.pieTitle}</h2>
            <p className="mt-0.5 text-xs text-md-on-surface-variant">{t("overview.pieSubtitle")}</p>
          </div>

          <div className="relative my-2 h-48 w-full sm:h-52">
            {pieData.length === 0 ? (
              <div className="flex h-full items-center justify-center rounded-[22px] bg-md-surface-container text-xs text-md-on-surface-variant">
                {t("overview.noTokenRecords", { label: rangeCopy.shortLabel })}
              </div>
            ) : (
              <>
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie data={pieData} dataKey="value" nameKey="name" innerRadius={56} outerRadius={82} paddingAngle={3} stroke="none">
                      {pieData.map((entry) => (
                        <Cell key={entry.key} fill={entry.color} />
                      ))}
                    </Pie>
                    <Tooltip contentStyle={tooltipStyle} formatter={(value: number) => formatNumber(value)} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span className="text-xl font-extrabold tracking-tight tabular-nums text-md-on-surface">
                    {formatNumber(selectedTotalTokens)}
                  </span>
                  <span className="text-[11px] text-md-on-surface-variant">{t("overview.total")}</span>
                </div>
              </>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2">
            {pieCategories.map((item) => {
              const pct = selectedTotalTokens > 0 ? Math.round((item.value / selectedTotalTokens) * 100) : 0;
              return (
                <div
                  key={item.key}
                  className="flex items-center justify-between gap-2 rounded-2xl bg-md-surface-container px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                    <span className="truncate text-md-on-surface-variant">{item.name}</span>
                  </div>
                  <span className="shrink-0 font-mono font-semibold tabular-nums text-md-on-surface">
                    {selectedTotalTokens > 0 ? `${pct}%` : "0%"}
                  </span>
                </div>
              );
            })}
          </div>
        </TonalCard>
      </div>

      {/* Recent Turns Latency + Server Resources */}
      <div className="grid grid-cols-1 gap-4 sm:gap-5 xl:grid-cols-2">
        <TonalCard tone="low" padding="lg" className="flex flex-col rounded-[28px]!">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold tracking-tight text-md-on-surface">{t("overview.recentTurns")}</h2>
              <p className="mt-0.5 text-xs text-md-on-surface-variant">
                {t("overview.recentTurnsSummary", { label: rangeCopy.shortLabel, count: latencies?.sampleCount ?? 0 })}
                {recentTurnChartData.length > 0 ? t("overview.recentTurnsShown", { count: recentTurnChartData.length }) : ""}
              </p>
            </div>
          </div>

          {(latencies?.sampleCount ?? 0) > 0 && (
            <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {latencySummaryPills.map((item) => (
                <div key={item.key} className="rounded-2xl bg-md-surface-container px-3 py-2 text-xs">
                  <div className="text-[11px] text-md-on-surface-variant">{item.label}</div>
                  <div className="mt-1 flex items-baseline gap-1.5 font-mono tabular-nums">
                    <span className="font-semibold text-md-on-surface">{formatMs(item.p50)}</span>
                    <span className="text-[10px] text-md-on-surface-variant">p50</span>
                  </div>
                  <div className="font-mono text-[11px] tabular-nums text-md-on-surface-variant">
                    {formatMs(item.p90)} <span className="text-[10px] opacity-75">p90</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="min-h-64 w-full flex-1">
            {recentTurnChartData.length === 0 ? (
              <div className="flex h-full min-h-64 items-center justify-center rounded-[22px] bg-md-surface-container text-xs text-md-on-surface-variant">
                {t("overview.noTurnRecords", { label: rangeCopy.shortLabel })}
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={recentTurnChartData} margin={{ top: 8, right: 8, left: -4, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={chartPalette.grid} strokeOpacity={0.35} vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: chartPalette.axisText }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: chartPalette.axisText }}
                    tickFormatter={(v: number) => formatMs(v)}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    labelStyle={{ color: chartPalette.tooltipMuted, marginBottom: 4 }}
                    labelFormatter={(_label, payload) => {
                      const row = payload?.[0]?.payload as (typeof recentTurnChartData)[number] | undefined;
                      if (!row) return "";
                      return `${t("overview.tooltipTotal", { time: row.fullTime, total: formatMs(row.totalMs) })}${row.toolCalls > 0 ? t("overview.tooltipTools", { count: row.toolCalls }) : ""}`;
                    }}
                    formatter={(value: number) => formatMs(value)}
                  />
                  <Legend wrapperStyle={{ fontSize: 12, color: chartPalette.axisText }} />
                  {(
                    [
                      ["modelMs", t("overview.chartModel"), chartPalette.input],
                      ["toolMs", t("overview.chartTool"), chartPalette.output],
                      ["sendMs", t("overview.chartSend"), chartPalette.cacheRead],
                      ["otherMs", t("overview.chartOther"), chartPalette.cacheWrite, [6, 6, 0, 0]],
                    ] as const
                  ).map(([dataKey, name, fill, radius]) => (
                    <Bar
                      key={dataKey}
                      dataKey={dataKey}
                      name={name}
                      stackId="turn"
                      fill={fill}
                      radius={radius ? [...radius] : undefined}
                    />
                  ))}
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </TonalCard>

        <TonalCard tone="low" padding="lg" className="rounded-[28px]!">
          <div className="mb-4 flex items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-md-primary-container text-md-on-primary-container">
              <Server className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold tracking-tight text-md-on-surface">{t("overview.serverResources")}</h2>
              <p className="text-xs text-md-on-surface-variant">
                {t("overview.uptime", { duration: formatDurationSec(sys?.uptimeSec ?? 0) })}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Gauge
              label={t("overview.memory")}
              percent={sys?.memory.percent ?? 0}
              detail={`${formatBytes(sys?.memory.usedBytes ?? 0)} / ${formatBytes(sys?.memory.totalBytes ?? 0)}`}
              subDetail={sys?.memory.source === "cgroup" ? t("overview.containerLimit") : t("overview.hostMemory")}
            />
            <Gauge
              label={t("overview.disk")}
              percent={sys?.disk.percent ?? 0}
              detail={`${formatBytes(sys?.disk.usedBytes ?? 0)} / ${formatBytes(sys?.disk.totalBytes ?? 0)}`}
              subDetail="/"
            />
            <Gauge
              label="CPU"
              percent={sys?.cpu.usagePercent ?? 0}
              detail={t("overview.load", { load1: (sys?.cpu.load1 ?? 0).toFixed(2), load5: (sys?.cpu.load5 ?? 0).toFixed(2) })}
              subDetail={t("overview.cores", { count: sys?.cpu.cores ?? 0 })}
            />
          </div>

          <ResponsiveTable
            rows={sys?.processes ?? []}
            rowKey={(p) => p.name}
            layout="inset"
            tableRowClassName=""
            tableBodyDivideClassName="divide-y divide-md-outline-variant/25"
            renderCard={(p) => (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-md-surface-container px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-mono font-semibold text-md-on-surface">{p.name}</span>
                  <StatusBadge value={p.status} />
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] tabular-nums text-md-on-surface-variant">
                  <span>PID {p.pid ?? "—"}</span>
                  <span>{p.rssBytes > 0 ? formatBytes(p.rssBytes) : "—"}</span>
                  <span>{p.uptimeSec > 0 ? formatDurationSec(p.uptimeSec) : "—"}</span>
                </div>
              </div>
            )}
            columns={[
              { header: t("overview.col.process"), tdClassName: "font-mono font-medium text-md-on-surface", render: (p) => p.name },
              { header: t("overview.col.status"), render: (p) => <StatusBadge value={p.status} /> },
              { header: "PID", tdClassName: "font-mono tabular-nums text-md-on-surface-variant", render: (p) => p.pid ?? "—" },
              { header: t("overview.col.rss"), tdClassName: "font-mono tabular-nums text-md-on-surface-variant", render: (p) => (p.rssBytes > 0 ? formatBytes(p.rssBytes) : "—") },
              { header: t("overview.col.uptime"), tdClassName: "font-mono tabular-nums text-md-on-surface-variant", render: (p) => (p.uptimeSec > 0 ? formatDurationSec(p.uptimeSec) : "—") },
            ]}
          />
        </TonalCard>
      </div>

      {/* Platform status strip */}
      <TonalCard tone="low" padding="lg" className="rounded-[28px]!">
        <h2 className="mb-3 text-base font-semibold tracking-tight text-md-on-surface">{t("overview.gateway")}</h2>
        <div className="flex flex-wrap gap-2.5">
          {(data?.platforms ?? []).length === 0 ? (
            <span className="text-xs text-md-on-surface-variant">{t("overview.noPlatforms")}</span>
          ) : (
            (data?.platforms ?? []).map((p) => (
              <div
                key={p.name}
                className="flex max-w-full flex-col gap-1.5 rounded-2xl bg-md-surface-container px-4 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2">
                  <span className="font-medium text-md-on-surface">{p.name}</span>
                  <StatusBadge value={p.state} />
                </div>
                {p.lastError && (
                  <div
                    className={`break-words text-[11px] leading-relaxed ${
                      p.state === "connected" ? "text-md-on-surface-variant" : "text-md-error"
                    }`}
                  >
                    <span className="font-medium">
                      {p.state === "connected"
                        ? p.lastErrorAt
                          ? t("overview.lastErrorRecovered", { time: formatTime(p.lastErrorAt) })
                          : t("overview.lastErrorRecoveredNoTime")
                        : p.lastErrorAt
                          ? t("overview.lastErrorTime", { time: formatTime(p.lastErrorAt) })
                          : t("overview.lastErrorNoTime")}
                    </span>
                    {p.lastError}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </TonalCard>
    </div>
  );
};
