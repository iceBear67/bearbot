import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowUpNarrowWide,
  Bot,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitBranch,
  ListChecks,
  Loader2,
  RefreshCw,
  Timer,
} from "lucide-react";
import { Button, ButtonGroup, ButtonGroupItem, LoadingIndicator } from "material/react";
import { TonalCard } from "../components/TonalCard";
import { apiRequest, formatMs, formatNumber, formatTime } from "../api/client";
import type { SubagentEvent, SubagentRun, SubagentSummary, WorkflowSummary } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { iconHtml } from "../components/iconHtml";
import { AssistantMessageView } from "../components/session/AssistantMessageView";
import { MarkdownContent } from "../components/session/MarkdownContent";
import { UserMessageBubble } from "../components/session/UserMessageBubble";
import type { AssistantStep, ChatItem } from "../components/session/parseSession";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { useNowTick } from "../components/session/useNowTick";

type SortBy = "status" | "time";
type SortDir = "asc" | "desc";

interface SortableEntry {
  id: string;
  status: string;
  startedAt: number;
  lastEventAt: number;
}

interface WorkflowGroupEntry extends SortableEntry {
  kind: "workflow";
  workflowId: string;
  name: string;
  workflow?: WorkflowSummary;
  runs: SubagentSummary[];
  endedAt?: number;
  totalTurns: number;
  totalToolCalls: number;
  totalTokens: number;
  statusCounts: {
    running: number;
    completed: number;
    failed: number;
    timed_out: number;
    stopped: number;
  };
  activeTools: string[];
}

type SubagentListEntry = { kind: "run"; run: SubagentSummary } | WorkflowGroupEntry;

const STATUS_RANK: Record<string, number> = {
  running: 0,
  failed: 1,
  timed_out: 2,
  stopped: 3,
  cancelled: 3,
  completed: 4,
};

function compareEntries(a: SortableEntry, b: SortableEntry, sortBy: SortBy, sortDir: SortDir): number {
  if (sortBy === "status") {
    const rankA = STATUS_RANK[a.status] ?? 5;
    const rankB = STATUS_RANK[b.status] ?? 5;
    if (rankA !== rankB) {
      return sortDir === "asc" ? rankA - rankB : rankB - rankA;
    }
    const startDiff = (b.startedAt || 0) - (a.startedAt || 0);
    if (startDiff !== 0) return startDiff;
    const lastDiff = (b.lastEventAt || 0) - (a.lastEventAt || 0);
    if (lastDiff !== 0) return lastDiff;
    return a.id.localeCompare(b.id);
  }
  const startDiff = (a.startedAt || 0) - (b.startedAt || 0);
  if (startDiff !== 0) {
    return sortDir === "asc" ? startDiff : -startDiff;
  }
  const lastDiff = (a.lastEventAt || 0) - (b.lastEventAt || 0);
  if (lastDiff !== 0) {
    return sortDir === "asc" ? lastDiff : -lastDiff;
  }
  return a.id.localeCompare(b.id);
}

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
  } else if (
    event.kind === "completed" ||
    event.kind === "failed" ||
    event.kind === "timed_out" ||
    event.kind === "stopped"
  ) {
    next.status = event.kind;
    next.endedAt = event.ts || Date.now();
    next.currentTool = undefined;
    next.resumable = event.resumable ?? true;
    if (event.summary !== undefined) next.summary = event.summary;
    if (event.error !== undefined) next.error = event.error;
  }
  if (event.sessionFile !== undefined) next.sessionFile = event.sessionFile;
  if (event.artifactPath !== undefined) next.artifactPath = event.artifactPath;
  if (event.resumeCount !== undefined) next.resumeCount = event.resumeCount;
  if (event.resumable !== undefined) next.resumable = event.resumable;
  if (event.timeoutMs !== undefined) next.timeoutMs = event.timeoutMs;
  if (event.workflowId !== undefined) next.workflowId = event.workflowId;
  if (event.workflowPhase !== undefined) next.workflowPhase = event.workflowPhase;
  if (event.turns !== undefined) next.turns = event.turns;
  if (event.toolCalls !== undefined) next.toolCalls = event.toolCalls;
  if (event.totalTokens !== undefined) next.totalTokens = event.totalTokens;
  return next;
}

export function buildSteps(events: SubagentEvent[]): AssistantStep[] {
  const steps: AssistantStep[] = [];
  let lastStreamKind: "thinking" | "text" | null = null;
  let lastStreamSeq: number | undefined;
  for (const event of events) {
    if (event.kind === "thinking" || event.kind === "text") {
      const last = steps[steps.length - 1];
      const sameUnsequenced = event.seq === undefined && lastStreamSeq === undefined && lastStreamKind === event.kind;
      const sameSequenced = event.seq !== undefined && lastStreamSeq === event.seq && lastStreamKind === event.kind;
      if (last && last.kind === event.kind && (sameUnsequenced || sameSequenced)) {
        last.text = event.text ?? "";
      } else {
        steps.push({ kind: event.kind, text: event.text ?? "" });
      }
      lastStreamKind = event.kind;
      lastStreamSeq = event.seq;
    } else if (event.kind === "tool_start") {
      lastStreamKind = null;
      lastStreamSeq = undefined;
      steps.push({
        kind: "tool",
        toolCallId: event.toolCallId ?? `tool-${event.ts}`,
        toolName: event.toolName ?? "tool",
        argsSummary: event.argsSummary,
        startedAt: event.ts,
        done: false,
      });
    } else if (event.kind === "tool_end") {
      lastStreamKind = null;
      lastStreamSeq = undefined;
      let idx = -1;
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i];
        if (s.kind !== "tool") continue;
        if (event.toolCallId && s.toolCallId === event.toolCallId) {
          idx = i;
          break;
        }
        if (!event.toolCallId && !s.done && s.toolName === event.toolName) {
          idx = i;
          break;
        }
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
    } else {
      lastStreamKind = null;
      lastStreamSeq = undefined;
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
  cancelled: "已取消",
};

const resumableStatus = (run: Pick<SubagentSummary, "status" | "resumable">): boolean =>
  run.resumable === true
  || run.status === "completed"
  || run.status === "failed"
  || run.status === "timed_out"
  || run.status === "stopped";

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
  return tailStreaming ? Math.max(0, maxSeq - 1) : maxSeq;
}

interface SubagentsPageProps {
  initialRunId?: string | null;
  onConsumedInitial?: () => void;
  onOpenWorkflow?: (workflowId: string) => void;
}

export const SubagentsPage: React.FC<SubagentsPageProps> = ({
  initialRunId,
  onConsumedInitial,
  onOpenWorkflow,
}) => {
  const nowMs = useNowTick(1000);
  const [runs, setRuns] = useState<SubagentSummary[]>([]);
  const [workflowsById, setWorkflowsById] = useState<Record<string, WorkflowSummary>>({});
  const [sortBy, setSortBy] = useState<SortBy>("status");
  const [sortDirByMode, setSortDirByMode] = useState<Record<SortBy, SortDir>>({
    status: "asc",
    time: "desc",
  });
  const [groupByWorkflow, setGroupByWorkflow] = useState(false);
  const [expandedWorkflows, setExpandedWorkflows] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<string | null>(initialRunId ?? null);
  const [detail, setDetail] = useState<SubagentRun | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadReqIdRef = useRef(0);
  const detailRef = useRef<SubagentRun | null>(null);
  detailRef.current = detail;

  const sortDir = sortDirByMode[sortBy];

  const toggleSortDir = useCallback(() => {
    setSortDirByMode((prev) => ({
      ...prev,
      [sortBy]: prev[sortBy] === "asc" ? "desc" : "asc",
    }));
  }, [sortBy]);

  const toggleWorkflowExpanded = useCallback((workflowId: string) => {
    setExpandedWorkflows((prev) => ({ ...prev, [workflowId]: !prev[workflowId] }));
  }, []);

  const detailScroll = useAutoFollowScroll<HTMLDivElement>({
    threshold: 80,
    deps: [selectedId, detail?.events, detail?.status],
  });

  const loadList = useCallback(async () => {
    try {
      const [subRes, wfRes] = await Promise.all([
        apiRequest<{ runs: SubagentSummary[] }>("/subagents"),
        apiRequest<{ runs: WorkflowSummary[] }>("/workflows"),
      ]);
      setRuns(subRes.runs ?? []);
      const nextWorkflows: Record<string, WorkflowSummary> = {};
      for (const wf of wfRes.runs ?? []) {
        nextWorkflows[wf.id] = wf;
      }
      setWorkflowsById(nextWorkflows);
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
          const keyOf = (ev: SubagentEvent) =>
            ev.seq !== undefined ? `seq:${ev.seq}` : `${ev.ts}:${ev.kind}:${ev.toolCallId ?? ""}`;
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
    if (initialRunId) {
      setSelectedId(initialRunId);
      onConsumedInitial?.();
    }
  }, [initialRunId, onConsumedInitial]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const { enableAutoFollow } = detailScroll;

  useEffect(() => {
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
      setRuns((prev) =>
        prev.some((r) => r.id === updated.id)
          ? prev.map((r) => (r.id === updated.id ? updated : r))
          : [updated, ...prev],
      );
    }
  }, []);

  const onWorkflowEvent = useCallback((ev: WSEvent) => {
    const data = ev.data as { kind?: string; run?: WorkflowSummary } | null;
    if (data?.kind === "update" && data.run) {
      const updated = data.run;
      setWorkflowsById((prev) => ({ ...prev, [updated.id]: updated }));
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
  useWSTopic("workflows", onWorkflowEvent);
  useWSTopic(selectedId ? `subagent:${selectedId}` : null, onDetailEvent);

  const listEntries = useMemo<SubagentListEntry[]>(() => {
    if (!groupByWorkflow) {
      return [...runs]
        .sort((a, b) => compareEntries(a, b, sortBy, sortDir))
        .map((run) => ({ kind: "run", run }));
    }

    const grouped = new Map<string, SubagentSummary[]>();
    const standalone: SubagentListEntry[] = [];
    for (const run of runs) {
      if (run.workflowId) {
        const bucket = grouped.get(run.workflowId);
        if (bucket) {
          bucket.push(run);
        } else {
          grouped.set(run.workflowId, [run]);
        }
      } else {
        standalone.push({ kind: "run", run });
      }
    }

    const entries: SubagentListEntry[] = [...standalone];
    for (const [workflowId, memberRuns] of grouped.entries()) {
      const sortedMembers = [...memberRuns].sort((a, b) => compareEntries(a, b, sortBy, sortDir));
      const workflow = workflowsById[workflowId];
      const statusCounts = {
        running: 0,
        completed: 0,
        failed: 0,
        timed_out: 0,
        stopped: 0,
      };
      let totalTurns = 0;
      let totalToolCalls = 0;
      let totalTokens = 0;
      let minMemberStart = Infinity;
      let maxMemberEnd = 0;
      let maxMemberLastEvent = 0;
      const activeTools: string[] = [];

      for (const r of sortedMembers) {
        if (r.status === "running") statusCounts.running += 1;
        else if (r.status === "completed") statusCounts.completed += 1;
        else if (r.status === "failed") statusCounts.failed += 1;
        else if (r.status === "timed_out") statusCounts.timed_out += 1;
        else if (r.status === "stopped") statusCounts.stopped += 1;

        totalTurns += r.turns;
        totalToolCalls += r.toolCalls;
        totalTokens += r.totalTokens;
        if (r.startedAt > 0 && r.startedAt < minMemberStart) minMemberStart = r.startedAt;
        if (r.endedAt && r.endedAt > maxMemberEnd) maxMemberEnd = r.endedAt;
        if (r.lastEventAt > maxMemberLastEvent) maxMemberLastEvent = r.lastEventAt;
        if (r.status === "running" && r.currentTool) activeTools.push(r.currentTool);
      }

      const status =
        workflow?.status === "running" || statusCounts.running > 0
          ? "running"
          : workflow?.status
            ? workflow.status
            : statusCounts.failed > 0
              ? "failed"
              : statusCounts.timed_out > 0
                ? "timed_out"
                : statusCounts.stopped > 0
                  ? "stopped"
                  : "completed";

      const startedAt = workflow?.startedAt || (Number.isFinite(minMemberStart) ? minMemberStart : 0);
      const endedAt = status === "running" ? undefined : workflow?.endedAt || (maxMemberEnd > 0 ? maxMemberEnd : undefined);
      const lastEventAt = Math.max(workflow?.lastEventAt ?? 0, maxMemberLastEvent);

      entries.push({
        kind: "workflow",
        id: workflowId,
        workflowId,
        name: workflow?.name || workflowId,
        workflow,
        status,
        startedAt,
        endedAt,
        lastEventAt,
        runs: sortedMembers,
        totalTurns,
        totalToolCalls,
        totalTokens,
        statusCounts,
        activeTools,
      });
    }

    entries.sort((a, b) =>
      compareEntries(
        a.kind === "run" ? a.run : a,
        b.kind === "run" ? b.run : b,
        sortBy,
        sortDir,
      ),
    );
    return entries;
  }, [runs, workflowsById, groupByWorkflow, sortBy, sortDir]);

  const detailSteps = useMemo(() => (detail ? buildSteps(detail.events) : []), [detail]);
  const selected = useMemo(
    () => detail ?? runs.find((r) => r.id === selectedId) ?? null,
    [detail, runs, selectedId],
  );

  const formatElapsed = (run: Pick<SubagentSummary, "startedAt" | "endedAt">): string => {
    if (!run.startedAt) return "—";
    const end = run.endedAt || nowMs;
    return formatMs(Math.max(0, end - run.startedAt));
  };

  const streamingPhase = useMemo(() => {
    if (!detail) return "thinking";
    if (detail.currentTool) return "tool_running";
    const lastStep = detailSteps[detailSteps.length - 1];
    if (lastStep?.kind === "text") return "responding";
    if (lastStep?.kind === "tool" && !lastStep.done) return "tool_running";
    return "thinking";
  }, [detail, detailSteps]);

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

  const sortDirLabel =
    sortBy === "status"
      ? sortDir === "asc"
        ? "未完成优先"
        : "已完成优先"
      : sortDir === "desc"
        ? "最新优先"
        : "最早优先";

  const renderRunCard = (run: SubagentSummary, inWorkflowGroup = false) => {
    const wfName = run.workflowId ? workflowsById[run.workflowId]?.name : undefined;
    return (
      <TonalCard
        key={run.id}
        tone={inWorkflowGroup ? "low" : "container"}
        interactive
        role="button"
        tabIndex={0}
        onClick={() => setSelectedId(run.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setSelectedId(run.id);
          }
        }}
        className="w-full rounded-[24px]!"
      >
        <div className="flex h-full flex-col gap-2.5 text-left">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-md-on-surface">
              <Bot className="h-4 w-4 shrink-0 text-md-primary" />
              <span className="truncate font-mono">{run.agent || "unknown"}</span>
            </span>
            <StatusBadge value={run.status} label={statusLabel[run.status] ?? run.status} />
          </div>
          <div className="line-clamp-2 text-xs leading-5 text-md-on-surface-variant">{run.task}</div>
          <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-md-on-surface-variant">
            {run.status === "running" && run.currentTool && (
              <span className="inline-flex items-center gap-1 rounded-full bg-md-warning-container px-2 py-0.5 font-mono text-md-on-warning-container">
                <Loader2 className="h-3 w-3 animate-spin" />
                {run.currentTool}
              </span>
            )}
            {resumableStatus(run) && run.status !== "running" && (
              <span
                className={
                  run.status === "completed"
                    ? "rounded-full bg-md-secondary-container px-2 py-0.5 text-md-on-secondary-container"
                    : "rounded-full bg-md-warning-container px-2 py-0.5 text-md-on-warning-container"
                }
              >
                {run.status === "completed" ? "可继续" : "可恢复"}
              </span>
            )}
            {(run.resumeCount ?? 0) > 0 && <span>恢复 {run.resumeCount} 次</span>}
            {inWorkflowGroup
              ? run.workflowPhase && (
                  <span className="rounded-full bg-md-primary-container px-2 py-0.5 font-mono text-md-on-primary-container">
                    {run.workflowPhase}
                  </span>
                )
              : run.workflowId && (
                  <span
                    className="max-w-full truncate rounded-full bg-md-primary-container px-2 py-0.5 font-mono text-md-on-primary-container"
                    title={wfName ? `${wfName} (${run.workflowId})` : run.workflowId}
                  >
                    {wfName ? `工作流 · ${wfName}` : "工作流"}
                    {run.workflowPhase ? ` / ${run.workflowPhase}` : ""}
                  </span>
                )}
            <span>{run.turns} 轮</span>
            <span>{run.toolCalls} 工具</span>
            <span>{formatNumber(run.totalTokens)} tokens</span>
            <span className="ml-auto font-mono opacity-80">{formatElapsed(run)}</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-[10px] text-md-on-surface-variant/75">
            <span className="truncate font-mono">{run.id}</span>
            <span className="shrink-0 font-mono">{formatTime(run.startedAt)}</span>
          </div>
        </div>
      </TonalCard>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-[24px] bg-md-surface-container-low">
      <div className="flex flex-wrap items-center justify-between gap-2.5 bg-md-surface-container px-3 py-2.5 sm:px-4">
        {selectedId && selected ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Button variant="tonal" size="xs" icon={iconHtml(ArrowLeft, 14)} onClick={() => setSelectedId(null)}>
              返回列表
            </Button>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-md-surface-container-high px-3 py-1 text-xs font-semibold text-md-on-surface">
              <Bot className="h-3.5 w-3.5 text-md-primary" />
              <span className="font-mono">{selected.agent}</span>
              {selected.thinkingLevel && selected.thinkingLevel !== "off" && (
                <span className="rounded-full bg-md-tertiary-container px-1.5 py-0.5 font-mono text-[10px] text-md-on-tertiary-container">
                  {selected.thinkingLevel}
                </span>
              )}
            </div>
            <StatusBadge value={selected.status} label={statusLabel[selected.status] ?? selected.status} />
            <span
              className="max-w-44 truncate font-mono text-[11px] text-md-on-surface-variant sm:max-w-64"
              title={selected.id}
            >
              {selected.id}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-md-on-surface-variant">
              <Timer className="h-3 w-3" />
              {formatElapsed(selected)}
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Bot className="h-4 w-4 text-md-primary" />
            <span className="text-sm font-semibold text-md-on-surface">后台子代理</span>
            <span className="rounded-full bg-md-surface-container-high px-2.5 py-0.5 text-[11px] font-medium text-md-on-surface-variant">
              {runs.filter((r) => r.status === "running").length} 运行中 / {runs.length} 总计
            </span>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {!selectedId && (
            <>
              <ButtonGroup
                kind="connected"
                variant="tonal"
                selection="single"
                required
                size="xs"
                ariaLabel="子代理排序方式"
                value={sortBy}
                onChange={(e) => {
                  const next = e.detail.value;
                  if (next === "status" || next === "time") setSortBy(next);
                }}
              >
                <ButtonGroupItem value="status" label="按完成状态" icon={iconHtml(ListChecks, 14)} />
                <ButtonGroupItem value="time" label="按时间" icon={iconHtml(Clock, 14)} />
              </ButtonGroup>
              <Button
                variant="tonal"
                size="xs"
                icon={iconHtml(sortDir === "desc" ? ArrowDownWideNarrow : ArrowUpNarrowWide, 14)}
                onClick={toggleSortDir}
              >
                {sortDirLabel}
              </Button>
              <Button
                variant={groupByWorkflow ? "filled" : "tonal"}
                size="xs"
                icon={iconHtml(GitBranch, 14)}
                aria-pressed={groupByWorkflow}
                onClick={() => setGroupByWorkflow((prev) => !prev)}
              >
                按工作流合并
              </Button>
            </>
          )}
          <Button
            variant="tonal"
            size="xs"
            icon={iconHtml(RefreshCw, 14)}
            onClick={() => {
              void loadList();
              if (selectedId) void loadDetail(selectedId, true, true);
            }}
          >
            刷新
          </Button>
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 rounded-2xl bg-md-error-container px-3.5 py-2.5 text-xs text-md-on-error-container">
          {error}
        </div>
      )}

      {!selectedId ? (
        <div className="flex-1 overflow-y-auto p-3 sm:p-4">
          {runs.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-sm text-md-on-surface-variant">
              <div className="flex h-14 w-14 items-center justify-center rounded-3xl bg-md-surface-container-high text-md-on-surface-variant">
                <Bot className="h-7 w-7 opacity-70" />
              </div>
              <span className="mt-1 font-medium text-md-on-surface">当前没有子代理运行记录</span>
              <span className="text-xs">主会话通过 subagent 派发后会在这里显示实时进度</span>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {listEntries.map((entry) => {
                if (entry.kind === "run") {
                  return renderRunCard(entry.run, false);
                }
                const expanded = Boolean(expandedWorkflows[entry.workflowId]);
                const { statusCounts } = entry;
                return (
                  <TonalCard
                    key={`workflow:${entry.workflowId}`}
                    tone="container"
                    padding="none"
                    className="col-span-full overflow-hidden rounded-[24px]!"
                  >
                    <div className="flex flex-wrap items-center gap-2 p-3.5 sm:p-4">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => toggleWorkflowExpanded(entry.workflowId)}
                        className="flex min-w-0 flex-1 flex-col gap-2 text-left transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-md-primary"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-md-surface-container-high text-md-on-surface-variant">
                            {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                          </span>
                          <GitBranch className="h-4 w-4 shrink-0 text-md-primary" />
                          <span className="truncate text-sm font-semibold text-md-on-surface">{entry.name}</span>
                          <StatusBadge value={entry.status} label={statusLabel[entry.status] ?? entry.status} />
                          <span className="rounded-full bg-md-primary-container px-2 py-0.5 text-[11px] font-medium text-md-on-primary-container">
                            {entry.runs.length} 个子代理
                          </span>
                          {statusCounts.running > 0 && (
                            <span className="rounded-full bg-md-info-container px-2 py-0.5 text-[11px] text-md-on-info-container">
                              {statusCounts.running} 运行中
                            </span>
                          )}
                          {statusCounts.completed > 0 && (
                            <span className="rounded-full bg-md-success-container px-2 py-0.5 text-[11px] text-md-on-success-container">
                              {statusCounts.completed} 已完成
                            </span>
                          )}
                          {statusCounts.failed > 0 && (
                            <span className="rounded-full bg-md-error-container px-2 py-0.5 text-[11px] text-md-on-error-container">
                              {statusCounts.failed} 失败
                            </span>
                          )}
                          {statusCounts.timed_out > 0 && (
                            <span className="rounded-full bg-md-warning-container px-2 py-0.5 text-[11px] text-md-on-warning-container">
                              {statusCounts.timed_out} 超时
                            </span>
                          )}
                          {statusCounts.stopped > 0 && (
                            <span className="rounded-full bg-md-error-container px-2 py-0.5 text-[11px] text-md-on-error-container">
                              {statusCounts.stopped} 已停止
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-8 text-[11px] text-md-on-surface-variant">
                          {entry.workflow?.currentPhase && (
                            <span className="rounded-full bg-md-surface-container-high px-2 py-0.5 text-md-on-surface">
                              当前阶段：{entry.workflow.currentPhase}
                            </span>
                          )}
                          {entry.activeTools.slice(0, 2).map((tool, idx) => (
                            <span
                              key={`${tool}-${idx}`}
                              className="inline-flex items-center gap-1 rounded-full bg-md-warning-container px-2 py-0.5 font-mono text-md-on-warning-container"
                            >
                              <Loader2 className="h-3 w-3 animate-spin" />
                              {tool}
                            </span>
                          ))}
                          {entry.activeTools.length > 2 && (
                            <span className="rounded-full bg-md-warning-container px-2 py-0.5 font-mono text-md-on-warning-container">
                              +{entry.activeTools.length - 2}
                            </span>
                          )}
                          <span>{entry.totalTurns} 轮</span>
                          <span>{entry.totalToolCalls} 工具</span>
                          <span>{formatNumber(entry.totalTokens)} tokens</span>
                          <span className="font-mono opacity-80">{formatElapsed(entry)}</span>
                          <span className="truncate font-mono opacity-75">{entry.workflowId}</span>
                          <span className="font-mono opacity-75">{formatTime(entry.startedAt)}</span>
                        </div>
                      </button>
                      {onOpenWorkflow && (
                        <Button
                          variant="tonal"
                          size="xs"
                          icon={iconHtml(ExternalLink, 13)}
                          onClick={() => onOpenWorkflow(entry.workflowId)}
                        >
                          工作流详情
                        </Button>
                      )}
                    </div>
                    {expanded && (
                      <div className="grid grid-cols-1 gap-2.5 border-t border-md-outline-variant/40 p-3 md:grid-cols-2 xl:grid-cols-3">
                        {entry.runs.map((run) => renderRunCard(run, true))}
                      </div>
                    )}
                  </TonalCard>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Detail metadata strip */}
          {selected && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 bg-md-surface-container-high/60 px-4 py-2.5 text-[11px] text-md-on-surface-variant">
              <span>
                模型：
                <span className="font-mono text-md-on-surface">
                  {selected.provider && selected.model ? `${selected.provider}/${selected.model}` : selected.model || "—"}
                </span>
              </span>
              <span>
                来源：<span className="font-mono">{selected.origin || "—"}</span>
              </span>
              <span>轮次：{selected.turns}</span>
              <span>工具调用：{selected.toolCalls}</span>
              <span>Tokens：{formatNumber(selected.totalTokens)}</span>
              {selected.workflowId && (
                <button
                  type="button"
                  onClick={() => onOpenWorkflow?.(selected.workflowId!)}
                  className="inline-flex items-center gap-1 rounded-full bg-md-primary-container px-2.5 py-0.5 font-mono text-md-on-primary-container transition hover:opacity-85"
                >
                  工作流：{selected.workflowId}{selected.workflowPhase ? ` / ${selected.workflowPhase}` : ""}
                </button>
              )}
              {selected.currentTool && (
                <span className="inline-flex items-center gap-1 rounded-full bg-md-warning-container px-2 py-0.5 font-mono text-md-on-warning-container">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {selected.currentTool}
                </span>
              )}
              {selected.endedAt && <span>结束：{formatTime(selected.endedAt)}</span>}
              {selected.timeoutMs && <span>超时：{formatTimeoutLabel(selected.timeoutMs)}</span>}
              {(selected.resumeCount ?? 0) > 0 && <span>恢复：{selected.resumeCount} 次</span>}
              {selected.artifactPath && (
                <span className="break-all">
                  产物：<span className="font-mono">{selected.artifactPath}</span>
                </span>
              )}
              {selected.sessionFile && (
                <span title={selected.sessionFile}>
                  会话：<span className="font-mono">{selected.id}</span>
                </span>
              )}
            </div>
          )}

          <div ref={detailScroll.scrollRef} onScroll={detailScroll.onScroll} className="flex-1 overflow-y-auto px-3 py-4 sm:px-5">
            {loadingDetail && !detail ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-md-on-surface-variant">
                <LoadingIndicator />
                <span>正在加载子代理详情...</span>
              </div>
            ) : detail ? (
              <div ref={detailScroll.contentRef} className="mx-auto max-w-4xl space-y-4">
                {taskItem && <UserMessageBubble item={taskItem} />}
                {assistantItem && (
                  <AssistantMessageView
                    item={assistantItem}
                    nowMs={nowMs}
                    streaming={detail.status === "running"}
                    streamingPhase={streamingPhase}
                  />
                )}
                {detail.status === "completed" && detail.summary && detailSteps.every((s) => s.kind !== "text") && (
                  <TonalCard tone="container" className="w-full rounded-[24px]!">
                    <MarkdownContent text={detail.summary} />
                  </TonalCard>
                )}
                {detail.status !== "completed" && detail.status !== "running" && detail.error && (
                  <div className="rounded-2xl bg-md-error-container px-4 py-3 text-xs text-md-on-error-container">
                    子代理{statusLabel[detail.status] ?? detail.status}：{detail.error}
                  </div>
                )}
                {resumableStatus(detail) && detail.status !== "running" && (
                  <div
                    className={
                      detail.status === "completed"
                        ? "rounded-2xl bg-md-secondary-container px-4 py-3 text-xs text-md-on-secondary-container"
                        : "rounded-2xl bg-md-warning-container px-4 py-3 text-xs text-md-on-warning-container"
                    }
                  >
                    {detail.status === "completed" ? (
                      <>
                        可继续：会话与上下文已保留，在主会话调用 <span className="font-mono font-semibold">subagent_resume</span>
                        （runId：<span className="font-mono font-semibold">{detail.id}</span>，并传入{" "}
                        <span className="font-mono font-semibold">instruction</span>）即可继承上下文继续执行。
                      </>
                    ) : (
                      <>
                        可恢复：会话与上下文已保留，在主会话调用 <span className="font-mono font-semibold">subagent_resume</span>
                        （runId：<span className="font-mono font-semibold">{detail.id}</span>）即可继续，不会重复已完成的步骤。
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-md-on-surface-variant">
                没有找到该子代理记录
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
