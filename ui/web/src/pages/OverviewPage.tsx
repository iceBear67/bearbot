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
import { StatusBadge } from "../components/Badges";
import { Gauge } from "../components/Gauge";
import { iconHtml } from "../components/iconHtml";
import { TonalCard } from "../components/TonalCard";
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

export const OverviewPage: React.FC<{ onAgentState?: (state: string) => void }> = ({ onAgentState }) => {
  const { chartPalette } = useTheme();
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
  const rangeCopy = useMemo(() => describeRange(range, today), [range, today]);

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
        setError(e instanceof Error ? e.message : String(e));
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
        <span>正在加载运行总览...</span>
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
  const latencySummaryPills = [
    { key: "total", label: "总耗时", p50: phaseMap.get("total")?.p50Ms ?? 0, p90: phaseMap.get("total")?.p90Ms ?? 0 },
    { key: "model", label: "模型", p50: phaseMap.get("model")?.p50Ms ?? 0, p90: phaseMap.get("model")?.p90Ms ?? 0 },
    { key: "tool", label: "工具", p50: phaseMap.get("tool")?.p50Ms ?? 0, p90: phaseMap.get("tool")?.p90Ms ?? 0 },
    { key: "send", label: "发送", p50: phaseMap.get("send")?.p50Ms ?? 0, p90: phaseMap.get("send")?.p90Ms ?? 0 },
  ];

  const selectedTotalTokens = selected?.totalTokens ?? 0;
  const cumulativeTotalTokens = total?.totalTokens ?? 0;
  const cacheHitPct =
    selectedTotalTokens > 0 ? Math.round(((selected?.cacheReadTokens ?? 0) / selectedTotalTokens) * 100) : 0;
  const periodSharePct =
    cumulativeTotalTokens > 0 ? Math.min(100, Math.round((selectedTotalTokens / cumulativeTotalTokens) * 100)) : 0;

  const pieCategories = [
    { key: "input", name: "输入", value: selected?.inputTokens ?? 0, color: chartPalette.input },
    { key: "output", name: "输出", value: selected?.outputTokens ?? 0, color: chartPalette.output },
    { key: "cacheRead", name: "缓存命中", value: selected?.cacheReadTokens ?? 0, color: chartPalette.cacheRead },
    { key: "cacheWrite", name: "缓存写入", value: selected?.cacheWriteTokens ?? 0, color: chartPalette.cacheWrite },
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
        <div className="flex items-center justify-between gap-3 rounded-[24px] bg-md-error-container px-4 py-3 text-sm text-md-on-error-container">
          <span className="min-w-0 break-words">{error}</span>
          <Button variant="text" size="xs" icon={iconHtml(RefreshCw, 14)} onClick={() => void load()}>
            重试
          </Button>
        </div>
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
              ariaLabel="快捷日期预设"
              value={activePreset === "custom" ? "" : activePreset}
              onChange={(e) => handlePresetChange(e.detail.value)}
            >
              <ButtonGroupItem value="today" label="今日" />
              <ButtonGroupItem value="yesterday" label="昨日" />
              <ButtonGroupItem value="7d" label="近 7 天" />
              <ButtonGroupItem value="14d" label="近 14 天" />
              <ButtonGroupItem value="30d" label="近 30 天" />
            </ButtonGroup>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 lg:justify-end">
            <div className="flex items-center gap-1 rounded-full bg-md-surface-container px-1.5 py-1">
              <IconButton
                variant="standard"
                size="xs"
                icon={iconHtml(ChevronLeft, 18)}
                ariaLabel="上一时段"
                title="上一时段"
                onClick={() => handleStep(-1)}
              />
              <span className="px-1.5 font-mono text-xs font-medium tabular-nums text-md-on-surface">
                {rangeCopy.compactBadge}
              </span>
              <IconButton
                variant="standard"
                size="xs"
                icon={iconHtml(ChevronRight, 18)}
                ariaLabel="下一时段"
                title="下一时段"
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
                选择日期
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
            locale="zh-CN"
            dateFormat="YYYY-MM-DD"
            label="选择日期或区间"
            ariaLabel="选择统计日期或区间"
            min={minSelectableDate}
            max={today}
            value={`${range.start}/${range.end}`}
            onChange={(e) => handlePickerChange(e.detail.value)}
          />
        </div>
      </TonalCard>

      {/* Material 3 Expressive Bento Hero Grid */}
      <div className={`grid grid-cols-1 gap-4 transition-opacity md:grid-cols-12 ${refreshing ? "opacity-80" : "opacity-100"}`}>
        {/* Hero 1: Selected Period Token & Cost (~2/3 giant colored display metric) */}
        <TonalCard
          tone="primary"
          padding="lg"
          className="flex min-h-[228px] flex-col justify-between overflow-hidden rounded-[28px]! md:col-span-6 xl:col-span-5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-md-primary text-md-on-primary">
                <Coins className="h-4 w-4" />
              </span>
              <span className="truncate text-sm font-semibold tracking-tight text-md-on-primary-container">
                {rangeCopy.heroTitle}
              </span>
            </div>
            <span className="shrink-0 whitespace-nowrap rounded-full bg-md-surface/70 px-2.5 py-1 font-mono text-[11px] font-medium tabular-nums text-md-on-surface">
              {rangeCopy.shortLabel}
            </span>
          </div>

          <div className="my-4 flex flex-1 flex-col justify-center">
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <span className="text-[4rem] font-extrabold leading-[0.9] tracking-[-0.04em] tabular-nums text-md-on-primary-container sm:text-[4.75rem] md:text-[3.75rem] lg:text-[4.75rem] xl:text-[5.25rem]">
                {formatNumber(selectedTotalTokens)}
              </span>
              <span className="text-sm font-semibold uppercase tracking-wider text-md-on-primary-container/70 sm:text-base">
                tokens
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-md-primary px-3 py-1 font-mono font-semibold tabular-nums text-md-on-primary">
              ${(selected?.costUsd ?? 0).toFixed(4)}
            </span>
            <span className="rounded-full bg-md-surface/70 px-3 py-1 font-medium text-md-on-surface">
              {selected?.messages ?? 0} 条助手消息
            </span>
            {selectedTotalTokens > 0 && (
              <span className="rounded-full bg-md-surface/55 px-3 py-1 font-mono tabular-nums text-md-on-primary-container">
                缓存命中 {cacheHitPct}%
              </span>
            )}
          </div>
        </TonalCard>

        {/* Hero 2: Cumulative Token & Cost (~2/3 giant colored display metric) */}
        <TonalCard
          tone="tertiary"
          padding="lg"
          className="flex min-h-[228px] flex-col justify-between overflow-hidden rounded-[28px]! md:col-span-6 xl:col-span-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-md-tertiary text-md-on-tertiary">
                <Layers className="h-4 w-4" />
              </span>
              <span className="truncate text-sm font-semibold tracking-tight text-md-on-tertiary-container">
                累计 Token 与费用
              </span>
            </div>
            <span className="shrink-0 whitespace-nowrap rounded-full bg-md-surface/70 px-2.5 py-1 text-[11px] font-medium text-md-on-surface">
              近 90 天留存
            </span>
          </div>

          <div className="my-4 flex flex-1 flex-col justify-center">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="text-[3.5rem] font-extrabold leading-[0.9] tracking-[-0.04em] tabular-nums text-md-on-tertiary-container sm:text-[4.25rem] md:text-[3.5rem] lg:text-[4.25rem] xl:text-[4.75rem]">
                {formatNumber(cumulativeTotalTokens)}
              </span>
              <span className="text-xs font-semibold uppercase tracking-wider text-md-on-tertiary-container/70 sm:text-sm">
                tokens
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-md-tertiary px-3 py-1 font-mono font-semibold tabular-nums text-md-on-tertiary">
              ${(total?.costUsd ?? 0).toFixed(4)}
            </span>
            <span className="rounded-full bg-md-surface/70 px-3 py-1 font-medium text-md-on-surface">
              共 {total?.messages ?? 0} 条
            </span>
            {cumulativeTotalTokens > 0 && (
              <span className="rounded-full bg-md-surface/55 px-3 py-1 font-mono tabular-nums text-md-on-tertiary-container">
                当前占 {periodSharePct}%
              </span>
            )}
          </div>
        </TonalCard>

        {/* Side Expressive Stack: Threads + Active Model */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:col-span-12 xl:col-span-3 xl:grid-cols-1">
          <TonalCard
            tone="secondary"
            padding="md"
            className="flex min-h-[106px] flex-col justify-between rounded-[28px]!"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-md-on-secondary-container/85">讨论串与消息</span>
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
                  入站 {data?.threads?.totalInbound ?? 0}
                </span>
                <span className="rounded-full bg-md-surface/70 px-2.5 py-0.5 font-mono tabular-nums text-md-on-surface">
                  出站 {data?.threads?.totalOutbound ?? 0}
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
              <span className="text-xs font-semibold text-md-on-surface-variant">当前模型与思考等级</span>
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-md-success-container text-md-on-success-container">
                <Cpu className="h-3.5 w-3.5" />
              </span>
            </div>
            <div
              className="mt-2 truncate font-mono text-base font-bold text-md-on-surface"
              title={data?.live?.modelId || "尚未上报"}
            >
              {data?.live?.modelId || "尚未上报"}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="max-w-full truncate rounded-full bg-md-surface-container-highest px-2.5 py-0.5 text-md-on-surface">
                {data?.live?.provider || "未上报提供方"}
              </span>
              <span className="rounded-full bg-md-primary-container px-2.5 py-0.5 font-medium text-md-on-primary-container">
                思考：{data?.live?.thinkingLevel || "off"}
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
              ariaLabel="趋势指标"
              value={metric}
              onChange={(e) => {
                const next = e.detail.value;
                if (next === "tokens" || next === "cost" || next === "messages") {
                  setMetric(next);
                }
              }}
            >
              <ButtonGroupItem value="tokens" label="Token" />
              <ButtonGroupItem value="cost" label="费用" />
              <ButtonGroupItem value="messages" label="消息数" />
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
                        : v.toLocaleString("zh-CN")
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
                    return [value.toLocaleString("zh-CN"), name];
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 12, color: chartPalette.axisText }} />
                {metric === "tokens" && (
                  <Bar dataKey="inputTokens" name="输入" stackId="a" fill={chartPalette.input} onClick={handleBarClick} className="cursor-pointer" />
                )}
                {metric === "tokens" && (
                  <Bar dataKey="outputTokens" name="输出" stackId="a" fill={chartPalette.output} onClick={handleBarClick} className="cursor-pointer" />
                )}
                {metric === "tokens" && (
                  <Bar dataKey="cacheReadTokens" name="缓存命中" stackId="a" fill={chartPalette.cacheRead} onClick={handleBarClick} className="cursor-pointer" />
                )}
                {metric === "tokens" && (
                  <Bar
                    dataKey="cacheWriteTokens"
                    name="缓存写入"
                    stackId="a"
                    fill={chartPalette.cacheWrite}
                    radius={[6, 6, 0, 0]}
                    onClick={handleBarClick}
                    className="cursor-pointer"
                  />
                )}
                {metric === "cost" && (
                  <Bar dataKey="costUsd" name="费用 (USD)" fill={chartPalette.cost} radius={[8, 8, 0, 0]} onClick={handleBarClick} className="cursor-pointer">
                    {daily.map((d) => (
                      <Cell
                        key={d.date}
                        fill={chartPalette.cost}
                        fillOpacity={rangeCopy.isSingleDay && d.date !== range.end ? 0.45 : 1}
                      />
                    ))}
                  </Bar>
                )}
                {metric === "messages" && (
                  <Bar dataKey="messages" name="消息数" fill={chartPalette.messages} radius={[8, 8, 0, 0]} onClick={handleBarClick} className="cursor-pointer">
                    {daily.map((d) => (
                      <Cell
                        key={d.date}
                        fill={chartPalette.messages}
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
            <p className="mt-0.5 text-xs text-md-on-surface-variant">输入 / 输出 / 缓存分量占比</p>
          </div>

          <div className="relative my-2 h-48 w-full sm:h-52">
            {pieData.length === 0 ? (
              <div className="flex h-full items-center justify-center rounded-[22px] bg-md-surface-container text-xs text-md-on-surface-variant">
                {rangeCopy.shortLabel}暂无 Token 消耗记录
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
                  <span className="text-[11px] text-md-on-surface-variant">总计</span>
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
              <h2 className="text-base font-semibold tracking-tight text-md-on-surface">最近回合处理耗时</h2>
              <p className="mt-0.5 text-xs text-md-on-surface-variant">
                {rangeCopy.shortLabel}共 {latencies?.sampleCount ?? 0} 个回合
                {recentTurnChartData.length > 0 ? ` · 展示最近 ${recentTurnChartData.length} 轮阶段拆分` : ""}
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
                {rangeCopy.shortLabel}暂无回合耗时记录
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
                      return `${row.fullTime} · 总计 ${formatMs(row.totalMs)}${row.toolCalls > 0 ? ` · ${row.toolCalls} 次工具` : ""}`;
                    }}
                    formatter={(value: number) => formatMs(value)}
                  />
                  <Legend wrapperStyle={{ fontSize: 12, color: chartPalette.axisText }} />
                  <Bar dataKey="modelMs" name="模型生成" stackId="turn" fill={chartPalette.input} />
                  <Bar dataKey="toolMs" name="工具调用" stackId="turn" fill={chartPalette.output} />
                  <Bar dataKey="sendMs" name="发送消息" stackId="turn" fill={chartPalette.cacheRead} />
                  <Bar dataKey="otherMs" name="其他阶段" stackId="turn" fill={chartPalette.cacheWrite} radius={[6, 6, 0, 0]} />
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
              <h2 className="text-base font-semibold tracking-tight text-md-on-surface">服务器与进程资源</h2>
              <p className="text-xs text-md-on-surface-variant">
                系统已运行 {formatDurationSec(sys?.uptimeSec ?? 0)} · 每 2 秒实时推送
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Gauge
              label="内存"
              percent={sys?.memory.percent ?? 0}
              detail={`${formatBytes(sys?.memory.usedBytes ?? 0)} / ${formatBytes(sys?.memory.totalBytes ?? 0)}`}
              subDetail={sys?.memory.source === "cgroup" ? "容器限额" : "主机内存"}
            />
            <Gauge
              label="根分区磁盘"
              percent={sys?.disk.percent ?? 0}
              detail={`${formatBytes(sys?.disk.usedBytes ?? 0)} / ${formatBytes(sys?.disk.totalBytes ?? 0)}`}
              subDetail="/"
            />
            <Gauge
              label="CPU"
              percent={sys?.cpu.usagePercent ?? 0}
              detail={`负载 ${(sys?.cpu.load1 ?? 0).toFixed(2)} / ${(sys?.cpu.load5 ?? 0).toFixed(2)}`}
              subDetail={`${sys?.cpu.cores ?? 0} 核心`}
            />
          </div>

          {/* Mobile process cards */}
          <div className="mt-4 space-y-2 md:hidden">
            {(sys?.processes ?? []).map((p) => (
              <div
                key={p.name}
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-md-surface-container px-3.5 py-2.5 text-xs"
              >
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
            ))}
          </div>

          {/* Desktop process table */}
          <div className="mt-4 hidden overflow-x-auto rounded-2xl bg-md-surface-container px-4 py-2 md:block">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-md-on-surface-variant">
                  <th className="py-2 font-medium">进程</th>
                  <th className="py-2 font-medium">状态</th>
                  <th className="py-2 font-medium">PID</th>
                  <th className="py-2 font-medium">RSS 内存</th>
                  <th className="py-2 font-medium">运行时长</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-md-outline-variant/25">
                {(sys?.processes ?? []).map((p) => (
                  <tr key={p.name}>
                    <td className="py-2.5 font-mono font-medium text-md-on-surface">{p.name}</td>
                    <td className="py-2.5">
                      <StatusBadge value={p.status} />
                    </td>
                    <td className="py-2.5 font-mono tabular-nums text-md-on-surface-variant">{p.pid ?? "—"}</td>
                    <td className="py-2.5 font-mono tabular-nums text-md-on-surface-variant">
                      {p.rssBytes > 0 ? formatBytes(p.rssBytes) : "—"}
                    </td>
                    <td className="py-2.5 font-mono tabular-nums text-md-on-surface-variant">
                      {p.uptimeSec > 0 ? formatDurationSec(p.uptimeSec) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </TonalCard>
      </div>

      {/* Platform status strip */}
      <TonalCard tone="low" padding="lg" className="rounded-[28px]!">
        <h2 className="mb-3 text-base font-semibold tracking-tight text-md-on-surface">Gateway 与接入平台状态</h2>
        <div className="flex flex-wrap gap-2.5">
          {(data?.platforms ?? []).length === 0 ? (
            <span className="text-xs text-md-on-surface-variant">没有启用的平台</span>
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
                          ? `上次错误（${formatTime(p.lastErrorAt)}，当前已恢复）：`
                          : "上次错误（当前已恢复）："
                        : p.lastErrorAt
                          ? `最近错误（${formatTime(p.lastErrorAt)}）：`
                          : "最近错误："}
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
