import React, { useCallback, useEffect, useRef, useState } from "react";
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
import { Cpu, Coins, Layers, MessageSquare, RefreshCw, Server } from "lucide-react";
import { apiRequest, formatBytes, formatDurationSec, formatMs, formatNumber } from "../api/client";
import type { OverviewResponse, SysmonSample } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { Gauge } from "../components/Gauge";

const PIE_COLORS = ["#0284c7", "#8b5cf6", "#10b981", "#f59e0b"];

export const OverviewPage: React.FC<{ onAgentState?: (state: string) => void }> = ({ onAgentState }) => {
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [metric, setMetric] = useState<"tokens" | "cost" | "messages">("tokens");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const refreshTimerRef = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiRequest<OverviewResponse>("/overview");
      setData(res);
      setError(null);
      if (res.agent?.state) onAgentState?.(res.agent.state);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [onAgentState]);

  const scheduleLoad = useCallback(() => {
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void load();
    }, 500);
  }, [load]);

  useEffect(() => {
    void load();
    return () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [load]);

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
      } else if (payload.kind === "telemetry_updated" || payload.kind === "turn_recorded" || payload.kind === "agent_state" || payload.kind === "session_meta") {
        scheduleLoad();
      }
    },
    [scheduleLoad],
  );

  useWSTopic("overview", onOverviewEvent);

  if (loading && !data) {
    return <div className="py-12 text-center text-sm text-slate-500">正在加载运行总览...</div>;
  }

  const today = data?.telemetry?.today;
  const total = data?.telemetry?.total;
  const daily = data?.telemetry?.daily ?? [];
  const latencies = data?.telemetry?.latencies;
  const sys = data?.sysmon?.latest;

  const pieData = [
    { name: "输入", value: today?.inputTokens ?? 0 },
    { name: "输出", value: today?.outputTokens ?? 0 },
    { name: "缓存命中", value: today?.cacheReadTokens ?? 0 },
    { name: "缓存写入", value: today?.cacheWriteTokens ?? 0 },
  ].filter((d) => d.value > 0);

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex items-center justify-between rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-300">
          <span>{error}</span>
          <button type="button" onClick={load} className="inline-flex items-center gap-1 font-medium underline">
            <RefreshCw className="h-3.5 w-3.5" />
            重试
          </button>
        </div>
      )}

      {/* Top 4 KPI cards */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>今日 Token 与费用</span>
            <Coins className="h-4 w-4 text-sky-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums">{formatNumber(today?.totalTokens ?? 0)}</div>
          <div className="mt-1 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-mono tabular-nums">${(today?.costUsd ?? 0).toFixed(4)}</span>
            <span>{today?.messages ?? 0} 条助手消息</span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>累计 Token 与消息数</span>
            <Layers className="h-4 w-4 text-violet-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums">{formatNumber(total?.totalTokens ?? 0)}</div>
          <div className="mt-1 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-mono tabular-nums">${(total?.costUsd ?? 0).toFixed(4)}</span>
            <span>共 {total?.messages ?? 0} 条</span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>当前模型与思考等级</span>
            <Cpu className="h-4 w-4 text-emerald-500" />
          </div>
          <div className="mt-2 truncate font-mono text-base font-bold" title={data?.live?.modelId || "—"}>
            {data?.live?.modelId || "尚未上报"}
          </div>
          <div className="mt-1.5 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>提供方：{data?.live?.provider || "—"}</span>
            <span>思考：{data?.live?.thinkingLevel || "off"}</span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>讨论串与消息统计</span>
            <MessageSquare className="h-4 w-4 text-amber-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums">{data?.threads?.totalThreads ?? 0}</div>
          <div className="mt-1 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>入站 {data?.threads?.totalInbound ?? 0}</span>
            <span>出站 {data?.threads?.totalOutbound ?? 0}</span>
          </div>
        </div>
      </div>

      {/* 14-day Trend + Today Pie */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs xl:col-span-2 dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">近 14 天用量趋势</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">按本地日期汇总模型调用明细</p>
            </div>
            <div className="flex rounded-lg border border-slate-200 p-0.5 text-xs dark:border-slate-700">
              {(
                [
                  ["tokens", "Token"],
                  ["cost", "费用"],
                  ["messages", "消息数"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setMetric(id)}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    metric === id ? "bg-sky-600 text-white" : "text-slate-600 dark:text-slate-400"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={daily} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                <XAxis dataKey="date" tickFormatter={(v: string) => v.slice(5)} tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                {metric === "tokens" && (
                  <>
                    <Bar dataKey="inputTokens" name="输入" stackId="a" fill="#0284c7" />
                    <Bar dataKey="outputTokens" name="输出" stackId="a" fill="#8b5cf6" />
                    <Bar dataKey="cacheReadTokens" name="缓存命中" stackId="a" fill="#10b981" />
                    <Bar dataKey="cacheWriteTokens" name="缓存写入" stackId="a" fill="#f59e0b" />
                  </>
                )}
                {metric === "cost" && <Bar dataKey="costUsd" name="费用 (USD)" fill="#0284c7" radius={[4, 4, 0, 0]} />}
                {metric === "messages" && <Bar dataKey="messages" name="消息数" fill="#8b5cf6" radius={[4, 4, 0, 0]} />}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-sm font-semibold">今日 Token 构成</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">输入 / 输出 / 缓存占比</p>
          <div className="mt-3 h-60 w-full">
            {pieData.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-slate-400">今日暂无 Token 消耗记录</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={pieData} dataKey="value" nameKey="name" innerRadius={52} outerRadius={80} paddingAngle={2}>
                    {pieData.map((_, i) => (
                      <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(value: number) => formatNumber(value)} />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                </PieChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      {/* Latency Distribution + Server Resources */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold">响应耗时分布（p50 / p90）</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                最近 {latencies?.sampleCount ?? 0} 个回合的 7 项阶段耗时（毫秒）
              </p>
            </div>
          </div>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={latencies?.phases ?? []} layout="vertical" margin={{ top: 4, right: 20, left: 20, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                <XAxis type="number" tick={{ fontSize: 11 }} tickFormatter={(v: number) => formatMs(v)} />
                <YAxis type="category" dataKey="label" width={72} tick={{ fontSize: 12 }} />
                <Tooltip formatter={(value: number) => formatMs(value)} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="p50Ms" name="p50" fill="#0284c7" radius={[0, 4, 4, 0]} />
                <Bar dataKey="p90Ms" name="p90" fill="#f59e0b" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-sky-500" />
              <div>
                <h2 className="text-sm font-semibold">服务器与进程资源</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  系统已运行 {formatDurationSec(sys?.uptimeSec ?? 0)} · 每 2 秒实时推送
                </p>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3">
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

          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                  <th className="py-2 font-medium">进程</th>
                  <th className="py-2 font-medium">状态</th>
                  <th className="py-2 font-medium">PID</th>
                  <th className="py-2 font-medium">RSS 内存</th>
                  <th className="py-2 font-medium">运行时长</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {(sys?.processes ?? []).map((p) => (
                  <tr key={p.name}>
                    <td className="py-2 font-mono font-medium">{p.name}</td>
                    <td className="py-2">
                      <StatusBadge value={p.status} />
                    </td>
                    <td className="py-2 font-mono tabular-nums">{p.pid ?? "—"}</td>
                    <td className="py-2 font-mono tabular-nums">{p.rssBytes > 0 ? formatBytes(p.rssBytes) : "—"}</td>
                    <td className="py-2 font-mono tabular-nums">{p.uptimeSec > 0 ? formatDurationSec(p.uptimeSec) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Platform status strip */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
        <h2 className="mb-3 text-sm font-semibold">Gateway 与接入平台状态</h2>
        <div className="flex flex-wrap gap-3">
          {(data?.platforms ?? []).length === 0 ? (
            <span className="text-xs text-slate-500">没有启用的平台</span>
          ) : (
            (data?.platforms ?? []).map((p) => (
              <div
                key={p.name}
                className="flex max-w-full flex-col gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs dark:border-slate-800"
              >
                <div className="flex items-center gap-2">
                  <span className="font-medium">{p.name}</span>
                  <StatusBadge value={p.state} />
                </div>
                {p.lastError && (
                  <div className="break-words text-rose-600 dark:text-rose-400">
                    {p.lastError}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
