import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, Loader2, RefreshCw, Timer } from "lucide-react";
import { apiRequest, formatMs, formatNumber, formatTime } from "../api/client";
import type { SubagentEvent, SubagentRun, SubagentSummary } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { AssistantMessageView } from "../components/session/AssistantMessageView";
import { MarkdownContent } from "../components/session/MarkdownContent";
import { UserMessageBubble } from "../components/session/UserMessageBubble";
import type { AssistantStep, ChatItem } from "../components/session/parseSession";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { useNowTick } from "../components/session/useNowTick";

const sortRuns = (items: SubagentSummary[]): SubagentSummary[] =>
  [...items].sort((a, b) => {
    const ar = a.status === "running";
    const br = b.status === "running";
    if (ar !== br) return ar ? -1 : 1;
    return (b.startedAt ?? 0) - (a.startedAt ?? 0);
  });

function compareEvents(a: SubagentEvent, b: SubagentEvent): number {
  if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) return a.seq - b.seq;
  return a.ts - b.ts;
}

function mergeEventList(events: SubagentEvent[], event: SubagentEvent): SubagentEvent[] {
  if (event.seq !== undefined) {
    const existing = events.findIndex((item) => item.seq === event.seq);
    if (existing >= 0) {
      const next = [...events];
      next[existing] = event;
      return next;
    }
    const last = events[events.length - 1];
    if (!last || compareEvents(last, event) <= 0) {
      return [...events.slice(-499), event];
    }
    return [...events.slice(-498), event].sort(compareEvents);
  }
  if (event.kind === "thinking" || event.kind === "text") {
    const last = events[events.length - 1];
    if (last && last.kind === event.kind) {
      return [...events.slice(0, -1), event];
    }
  }
  return [...events.slice(-499), event];
}

function applyEvent(run: SubagentRun, event: SubagentEvent): SubagentRun {
  const events = mergeEventList(run.events, event);
  const next: SubagentRun = { ...run, events, lastEventAt: event.ts || Date.now(), eventCount: events.length };
  if (event.kind === "started" || event.kind === "resumed") {
    next.agent = event.agent ?? next.agent;
    next.task = event.task ?? next.task;
    next.origin = event.origin ?? next.origin;
    next.provider = event.provider ?? next.provider;
    next.model = event.model ?? next.model;
    next.thinkingLevel = event.thinkingLevel ?? next.thinkingLevel;
    if (event.kind === "started") next.startedAt = event.ts || next.startedAt;
    next.status = "running";
    next.endedAt = undefined;
    next.currentTool = undefined;
    next.error = undefined;
    next.summary = undefined;
    next.resumable = false;
    if (event.resumeCount !== undefined) next.resumeCount = event.resumeCount;
  } else if (event.kind === "tool_start") {
    next.currentTool = event.toolName ?? "";
  } else if (event.kind === "tool_end") {
    if (!next.currentTool || next.currentTool === event.toolName) next.currentTool = undefined;
  } else if (event.kind === "completed" || event.kind === "failed" || event.kind === "timed_out" || event.kind === "stopped") {
    next.status = event.kind;
    next.endedAt = event.ts || Date.now();
    next.currentTool = undefined;
    next.resumable = event.resumable ?? event.kind !== "completed";
    if (event.summary !== undefined) next.summary = event.summary;
    if (event.error !== undefined) next.error = event.error;
  }
  if (event.sessionFile !== undefined) next.sessionFile = event.sessionFile;
  if (event.artifactPath !== undefined) next.artifactPath = event.artifactPath;
  if (event.resumeCount !== undefined) next.resumeCount = event.resumeCount;
  if (event.resumable !== undefined) next.resumable = event.resumable;
  if (event.timeoutMs !== undefined) next.timeoutMs = event.timeoutMs;
  if (event.turns !== undefined) next.turns = event.turns;
  if (event.toolCalls !== undefined) next.toolCalls = event.toolCalls;
  if (event.totalTokens !== undefined) next.totalTokens = event.totalTokens;
  return next;
}

function buildSteps(events: SubagentEvent[]): AssistantStep[] {
  const steps: AssistantStep[] = [];
  for (const event of events) {
    if (event.kind === "thinking") {
      const last = steps[steps.length - 1];
      if (last && last.kind === "thinking") last.text = event.text ?? "";
      else steps.push({ kind: "thinking", text: event.text ?? "" });
    } else if (event.kind === "text") {
      const last = steps[steps.length - 1];
      if (last && last.kind === "text") last.text = event.text ?? "";
      else steps.push({ kind: "text", text: event.text ?? "" });
    } else if (event.kind === "tool_start") {
      steps.push({
        kind: "tool",
        toolCallId: event.toolCallId ?? `tool-${event.ts}`,
        toolName: event.toolName ?? "tool",
        argsSummary: event.argsSummary,
        startedAt: event.ts,
        done: false,
      });
    } else if (event.kind === "tool_end") {
      let idx = -1;
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i];
        if (s.kind !== "tool") continue;
        if (event.toolCallId && s.toolCallId === event.toolCallId) { idx = i; break; }
        if (!event.toolCallId && !s.done && s.toolName === event.toolName) { idx = i; break; }
      }
      if (idx < 0) {
        steps.push({
          kind: "tool",
          toolCallId: event.toolCallId ?? `tool-${event.ts}`,
          toolName: event.toolName ?? "tool",
          resultText: event.resultPreview ?? "",
          isError: event.isError,
          durationMs: event.durationMs,
          startedAt: event.ts,
          done: true,
        });
      } else {
        const s = steps[idx];
        if (s.kind === "tool") {
          s.resultText = event.resultPreview ?? "";
          s.isError = event.isError;
          s.durationMs = event.durationMs;
          s.done = true;
        }
      }
    }
  }
  return steps;
}

const formatTimeoutLabel = (ms: number): string => {
  if (ms % 3600000 === 0) return `${ms / 3600000} 小时`;
  if (ms % 60000 === 0) return `${ms / 60000} 分钟`;
  if (ms % 1000 === 0) return `${ms / 1000} 秒`;
  return `${ms} ms`;
};

const statusLabel: Record<string, string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  timed_out: "超时",
  stopped: "已停止",
};

const resumableStatus = (run: Pick<SubagentSummary, "status" | "resumable">): boolean =>
  run.resumable === true || run.status === "failed" || run.status === "timed_out" || run.status === "stopped";

function computeAfterSeq(run: SubagentRun | null, id: string): number | null {
  if (!run || run.id !== id || run.events.length === 0) return null;
  let maxSeq = 0;
  let tailStreaming = false;
  for (const ev of run.events) {
    if (ev.seq !== undefined && ev.seq >= maxSeq) {
      maxSeq = ev.seq;
      tailStreaming = ev.kind === "thinking" || ev.kind === "text";
    }
  }
  if (maxSeq <= 0) return null;
  // 末尾是 thinking/text 时服务端会原地覆盖该 seq 的正文，回退 1 位确保拿到最新正文。
  return tailStreaming ? Math.max(0, maxSeq - 1) : maxSeq;
}

export const SubagentsPage: React.FC = () => {
  const nowMs = useNowTick(1000);
  const [runs, setRuns] = useState<SubagentSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SubagentRun | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadReqIdRef = useRef(0);
  const detailRef = useRef<SubagentRun | null>(null);
  detailRef.current = detail;

  const detailScroll = useAutoFollowScroll<HTMLDivElement>({
    threshold: 80,
    deps: [selectedId, detail?.events, detail?.status],
  });

  const loadList = useCallback(async () => {
    try {
      const res = await apiRequest<{ runs: SubagentSummary[] }>("/subagents");
      setRuns(sortRuns(res.runs ?? []));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const loadDetail = useCallback(async (id: string, silent = false, incremental = false) => {
    const reqId = ++loadReqIdRef.current;
    if (!silent) setLoadingDetail(true);
    try {
      const afterSeq = incremental ? computeAfterSeq(detailRef.current, id) : null;
      const query = afterSeq !== null ? `?afterSeq=${afterSeq}` : "";
      const res = await apiRequest<{ run: SubagentRun; reset?: boolean }>(
        `/subagents/${encodeURIComponent(id)}${query}`,
      );
      if (reqId !== loadReqIdRef.current) return;
      setDetail((prev) => {
        if (!res.run) return prev;
        const normalized: SubagentRun = { ...res.run, events: res.run.events ?? [] };
        if (!res.reset && prev && prev.id === normalized.id) {
          const keyOf = (ev: SubagentEvent) => ev.seq !== undefined
            ? `seq:${ev.seq}`
            : `${ev.ts}:${ev.kind}:${ev.toolCallId ?? ""}`;
          const merged = new Map<string, SubagentEvent>();
          for (const ev of prev.events) merged.set(keyOf(ev), ev);
          for (const ev of normalized.events) merged.set(keyOf(ev), ev);
          normalized.events = [...merged.values()].sort(compareEvents);
        }
        return normalized;
      });
      setError(null);
    } catch (e) {
      if (reqId !== loadReqIdRef.current) return;
      if (!silent) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!silent && reqId === loadReqIdRef.current) setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const { enableAutoFollow } = detailScroll;

  useEffect(() => {
    // 切换卡片或卸载时让在途请求失效，避免旧响应后到覆盖当前详情。
    if (!selectedId) {
      loadReqIdRef.current += 1;
      setDetail(null);
      setLoadingDetail(false);
      return;
    }
    enableAutoFollow();
    setDetail(null);
    void loadDetail(selectedId);
    return () => {
      loadReqIdRef.current += 1;
    };
  }, [selectedId, loadDetail, enableAutoFollow]);

  useWSReconnect(
    useCallback(() => {
      void loadList();
      if (selectedId) void loadDetail(selectedId, true, true);
    }, [loadList, loadDetail, selectedId]),
  );

  const onListEvent = useCallback((ev: WSEvent) => {
    const data = ev.data as { kind?: string; run?: SubagentSummary } | null;
    if (data?.kind === "update" && data.run) {
      const updated = data.run;
      setRuns((prev) => sortRuns(prev.some((r) => r.id === updated.id) ? prev.map((r) => (r.id === updated.id ? updated : r)) : [updated, ...prev]));
    }
  }, []);

  const onDetailEvent = useCallback(
    (ev: WSEvent) => {
      const data = ev.data as { kind?: string; event?: SubagentEvent } | null;
      if (data?.kind === "event" && data.event && data.event.runId === selectedId) {
        setDetail((prev) => (prev && prev.id === data.event!.runId ? applyEvent(prev, data.event!) : prev));
      }
    },
    [selectedId],
  );

  useWSTopic("subagents", onListEvent);
  useWSTopic(selectedId ? `subagent:${selectedId}` : null, onDetailEvent);

  const detailSteps = useMemo(() => (detail ? buildSteps(detail.events) : []), [detail]);
  const selected = useMemo(
    () => detail ?? runs.find((r) => r.id === selectedId) ?? null,
    [detail, runs, selectedId],
  );

  const formatElapsed = (run: SubagentSummary): string => {
    if (!run.startedAt) return "—";
    const end = run.endedAt || nowMs;
    return formatMs(Math.max(0, end - run.startedAt));
  };

  const assistantItem = useMemo<Extract<ChatItem, { kind: "assistant" }> | null>(() => {
    if (!detail) return null;
    return {
      id: detail.id,
      kind: "assistant",
      timestamp: detail.startedAt,
      provider: detail.provider,
      model: detail.model,
      steps: detailSteps,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: detail.totalTokens,
        costUsd: 0,
      },
      durationMs: detail.endedAt ? Math.max(0, detail.endedAt - detail.startedAt) : undefined,
      stopReason: detail.status === "failed" ? "error" : undefined,
      errorMessage: detail.status === "failed" ? detail.error : undefined,
    };
  }, [detail, detailSteps]);

  const taskItem = useMemo<Extract<ChatItem, { kind: "user" }> | null>(() => {
    if (!detail) return null;
    return {
      id: `task-${detail.id}`,
      kind: "user",
      timestamp: detail.startedAt,
      rawText: detail.task,
      parsedTurn: null,
      images: [],
    };
  }, [detail]);

  return (
    <div className="flex h-[calc(100vh-7.5rem)] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-2.5 dark:border-slate-800">
        {selectedId && selected ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回列表
            </button>
            <div className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-800 dark:bg-slate-800 dark:text-slate-100">
              <Bot className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              <span className="font-mono">{selected.agent}</span>
              {selected.thinkingLevel && selected.thinkingLevel !== "off" && (
                <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                  {selected.thinkingLevel}
                </span>
              )}
            </div>
            <StatusBadge value={selected.status} label={statusLabel[selected.status] ?? selected.status} />
            <span className="max-w-64 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400" title={selected.id}>
              {selected.id}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
              <Timer className="h-3 w-3" />
              {formatElapsed(selected)}
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Bot className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            <span className="text-sm font-semibold">后台子代理</span>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {runs.filter((r) => r.status === "running").length} 运行中 / {runs.length} 总计
            </span>
          </div>
        )}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => { void loadList(); if (selectedId) void loadDetail(selectedId, true, true); }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      {!selectedId ? (
        <div className="flex-1 overflow-y-auto p-4">
          {runs.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-slate-400 dark:text-slate-500">
              <Bot className="h-8 w-8 opacity-40" />
              <span>当前没有子代理运行记录</span>
              <span className="text-xs">主会话通过 subagent 派发后会在这里显示实时进度</span>
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {runs.map((run) => (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => setSelectedId(run.id)}
                  className="group flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-3.5 text-left transition hover:border-sky-300 hover:shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:hover:border-sky-700"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100">
                      <Bot className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                      <span className="truncate font-mono">{run.agent || "unknown"}</span>
                    </span>
                    <StatusBadge value={run.status} label={statusLabel[run.status] ?? run.status} />
                  </div>
                  <div className="line-clamp-2 text-xs leading-5 text-slate-600 dark:text-slate-300">{run.task}</div>
                  <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                    {run.status === "running" && run.currentTool && (
                      <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        {run.currentTool}
                      </span>
                    )}
                    {resumableStatus(run) && run.status !== "running" && (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">可恢复</span>
                    )}
                    {(run.resumeCount ?? 0) > 0 && <span>恢复 {run.resumeCount} 次</span>}
                    <span>{run.turns} 轮</span>
                    <span>{run.toolCalls} 工具</span>
                    <span>{formatNumber(run.totalTokens)} tokens</span>
                    <span className="ml-auto text-slate-400">{formatElapsed(run)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400 dark:text-slate-500">
                    <span className="truncate font-mono">{run.id}</span>
                    <span>{formatTime(run.startedAt)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Detail metadata strip */}
          {selected && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-200 bg-slate-50/70 px-4 py-2 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
              <span>
                模型：<span className="font-mono">{selected.provider && selected.model ? `${selected.provider}/${selected.model}` : selected.model || "—"}</span>
              </span>
              <span>来源：<span className="font-mono">{selected.origin || "—"}</span></span>
              <span>轮次：{selected.turns}</span>
              <span>工具调用：{selected.toolCalls}</span>
              <span>Tokens：{formatNumber(selected.totalTokens)}</span>
              {selected.currentTool && (
                <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {selected.currentTool}
                </span>
              )}
              {selected.endedAt && <span>结束：{formatTime(selected.endedAt)}</span>}
              {selected.timeoutMs && <span>超时：{formatTimeoutLabel(selected.timeoutMs)}</span>}
              {(selected.resumeCount ?? 0) > 0 && <span>恢复：{selected.resumeCount} 次</span>}
              {selected.artifactPath && <span>产物：<span className="font-mono">{selected.artifactPath}</span></span>}
              {selected.sessionFile && (
                <span title={selected.sessionFile}>会话：<span className="font-mono">{selected.id}</span></span>
              )}
            </div>
          )}

          <div ref={detailScroll.scrollRef} onScroll={detailScroll.onScroll} className="flex-1 overflow-y-auto px-4 py-4">
            {loadingDetail && !detail ? (
              <div className="flex h-full items-center justify-center gap-2 text-sm text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在加载子代理详情...
              </div>
            ) : detail ? (
              <div ref={detailScroll.contentRef} className="mx-auto max-w-4xl space-y-4">
                {taskItem && <UserMessageBubble item={taskItem} />}
                {assistantItem && (
                  <AssistantMessageView
                    item={assistantItem}
                    nowMs={nowMs}
                    streaming={detail.status === "running"}
                    streamingPhase={detail.currentTool ? "tool_running" : "thinking"}
                  />
                )}
                {detail.status === "completed" && detail.summary && detailSteps.every((s) => s.kind !== "text") && (
                  <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-900/60">
                    <MarkdownContent text={detail.summary} />
                  </div>
                )}
                {detail.status !== "completed" && detail.status !== "running" && detail.error && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300">
                    子代理{statusLabel[detail.status] ?? detail.status}：{detail.error}
                  </div>
                )}
                {resumableStatus(detail) && detail.status !== "running" && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-300">
                    可恢复：会话与上下文已保留，在主会话调用 <span className="font-mono">subagent_resume</span>（runId：<span className="font-mono">{detail.id}</span>）即可继续，不会重复已完成的步骤。
                  </div>
                )}
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-slate-400">没有找到该子代理记录</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
