import React, { useCallback, useEffect, useMemo, useState } from "react";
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
import { apiRequest, formatNumber, formatTime } from "../api/client";
import type { SubagentEvent, SubagentRun, SubagentSummary, WorkflowSummary } from "../api/types";
import { useWSTopic, type WSEvent } from "../api/ws";
import { AlertBanner } from "../components/AlertBanner";
import { STATE_LABEL_KEYS, StatusBadge } from "../components/Badges";
import { iconHtml } from "../components/iconHtml";
import { AssistantMessageView } from "../components/session/AssistantMessageView";
import { MarkdownContent } from "../components/session/MarkdownContent";
import { UserMessageBubble } from "../components/session/UserMessageBubble";
import type { AssistantStep, ChatItem } from "../components/session/parseSession";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { useNowTick } from "../components/session/useNowTick";
import { TonalCard } from "../components/TonalCard";
import { errMsg } from "../hooks/errMsg";
import { cardActivateProps, compareSeqEvents, formatElapsed, useRunDetailStream } from "../hooks/useRunDetailStream";
import { tCurrent, useI18n, type MessageKey } from "../i18n";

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

export function compareEntries(a: SortableEntry, b: SortableEntry, sortBy: SortBy, sortDir: SortDir): number {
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

const GROUP_STATUS_PILLS: Array<{ key: keyof WorkflowGroupEntry["statusCounts"]; labelKey: MessageKey; cls: string }> = [
  { key: "running", labelKey: "state.running", cls: "bg-md-info-container text-md-on-info-container" },
  { key: "completed", labelKey: "state.completed", cls: "bg-md-success-container text-md-on-success-container" },
  { key: "failed", labelKey: "state.failed", cls: "bg-md-error-container text-md-on-error-container" },
  { key: "timed_out", labelKey: "state.timed_out", cls: "bg-md-warning-container text-md-on-warning-container" },
  { key: "stopped", labelKey: "state.stopped", cls: "bg-md-error-container text-md-on-error-container" },
];

const SUBAGENT_META_KEYS = [
  "sessionFile", "artifactPath", "resumeCount", "resumable", "timeoutMs",
  "workflowId", "workflowPhase", "turns", "toolCalls", "totalTokens",
] as const;

export function mergeEventList(events: SubagentEvent[], event: SubagentEvent): SubagentEvent[] {
  if (event.seq !== undefined) {
    const existing = events.findIndex((item) => item.seq === event.seq);
    if (existing >= 0) {
      const next = [...events];
      next[existing] = event;
      return next;
    }
    const last = events[events.length - 1];
    if (!last || compareSeqEvents(last, event) <= 0) return [...events.slice(-499), event];
    return [...events.slice(-498), event].sort(compareSeqEvents);
  }
  if ((event.kind === "thinking" || event.kind === "text") && events[events.length - 1]?.kind === event.kind) {
    return [...events.slice(0, -1), event];
  }
  return [...events.slice(-499), event];
}

export function applyEvent(run: SubagentRun, event: SubagentEvent): SubagentRun {
  const events = mergeEventList(run.events, event);
  const next: SubagentRun = { ...run, events, lastEventAt: event.ts || Date.now(), eventCount: events.length };
  if (event.kind === "started" || event.kind === "resumed") {
    for (const k of ["agent", "task", "origin", "provider", "model", "thinkingLevel"] as const) {
      if (event[k] !== undefined) next[k] = event[k];
    }
    if (event.kind === "started") next.startedAt = event.ts || next.startedAt;
    Object.assign(next, { status: "running", endedAt: undefined, currentTool: undefined, error: undefined, summary: undefined, resumable: false });
  } else if (event.kind === "tool_start") {
    next.currentTool = event.toolName ?? "";
  } else if (event.kind === "tool_end") {
    if (!next.currentTool || next.currentTool === event.toolName) next.currentTool = undefined;
  } else if (event.kind === "completed" || event.kind === "failed" || event.kind === "timed_out" || event.kind === "stopped") {
    Object.assign(next, { status: event.kind, endedAt: event.ts || Date.now(), currentTool: undefined, resumable: event.resumable ?? true });
    if (event.summary !== undefined) next.summary = event.summary;
    if (event.error !== undefined) next.error = event.error;
  }
  for (const k of SUBAGENT_META_KEYS) {
    if (event[k] !== undefined) (next as unknown as Record<string, unknown>)[k] = event[k];
  }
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

export const formatTimeoutLabel = (ms: number): string => {
  if (ms % 3600000 === 0) return tCurrent("subagent.timeout.hours", { count: ms / 3600000 });
  if (ms % 60000 === 0) return tCurrent("subagent.timeout.minutes", { count: ms / 60000 });
  if (ms % 1000 === 0) return tCurrent("subagent.timeout.seconds", { count: ms / 1000 });
  return `${ms} ms`;
};

export const resumableStatus = (run: Pick<SubagentSummary, "status" | "resumable">): boolean =>
  run.resumable === true
  || run.status === "completed"
  || run.status === "failed"
  || run.status === "timed_out"
  || run.status === "stopped";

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
  const { t } = useI18n();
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
  const [error, setError] = useState<string | null>(null);

  const sortDir = sortDirByMode[sortBy];

  const toggleSortDir = useCallback(() => {
    setSortDirByMode((prev) => ({ ...prev, [sortBy]: prev[sortBy] === "asc" ? "desc" : "asc" }));
  }, [sortBy]);

  const toggleWorkflowExpanded = useCallback((workflowId: string) => {
    setExpandedWorkflows((prev) => ({ ...prev, [workflowId]: !prev[workflowId] }));
  }, []);

  const loadList = useCallback(async () => {
    try {
      const [subRes, wfRes] = await Promise.all([
        apiRequest<{ runs: SubagentSummary[] }>("/subagents"),
        apiRequest<{ runs: WorkflowSummary[] }>("/workflows"),
      ]);
      setRuns(subRes.runs ?? []);
      setWorkflowsById(Object.fromEntries((wfRes.runs ?? []).map((wf) => [wf.id, wf])));
      setError(null);
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);

  const enableAutoFollowRef = React.useRef<() => void>(() => {});
  const { detail, loadingDetail, loadDetail } = useRunDetailStream<SubagentRun, SubagentEvent>({
    selectedId,
    endpointBase: "/subagents",
    wsPrefix: "subagent",
    eventRunId: (ev) => ev.runId,
    eventKey: (ev) => (ev.seq !== undefined ? `seq:${ev.seq}` : `${ev.ts}:${ev.kind}:${ev.toolCallId ?? ""}`),
    normalize: (run) => ({ ...run, events: run.events ?? [] }),
    applyEvent,
    tailStreamingKinds: ["thinking", "text"],
    onListRefresh: () => void loadList(),
    onSelectChange: (id) => {
      if (id) enableAutoFollowRef.current();
    },
    onError: setError,
  });

  const detailScroll = useAutoFollowScroll<HTMLDivElement>({
    threshold: 80,
    deps: [selectedId, detail?.events, detail?.status],
  });
  enableAutoFollowRef.current = detailScroll.enableAutoFollow;

  useEffect(() => {
    if (initialRunId) {
      setSelectedId(initialRunId);
      onConsumedInitial?.();
    }
  }, [initialRunId, onConsumedInitial]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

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

  useWSTopic("subagents", onListEvent);
  useWSTopic("workflows", onWorkflowEvent);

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
        if (r.status in statusCounts) statusCounts[r.status as keyof typeof statusCounts] += 1;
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
        ? t("subagent.sort.statusAsc")
        : t("subagent.sort.statusDesc")
      : sortDir === "desc"
        ? t("subagent.sort.timeDesc")
        : t("subagent.sort.timeAsc");

  const renderRunCard = (run: SubagentSummary, inWorkflowGroup = false) => {
    const wfName = run.workflowId ? workflowsById[run.workflowId]?.name : undefined;
    return (
      <TonalCard
        key={run.id}
        tone={inWorkflowGroup ? "low" : "container"}
        interactive
        {...cardActivateProps(() => setSelectedId(run.id))}
        className="w-full"
      >
        <div className="flex h-full flex-col gap-2.5 text-left">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-md-on-surface">
              <Bot className="h-4 w-4 shrink-0 text-md-primary" />
              <span className="truncate font-mono">{run.agent || "unknown"}</span>
            </span>
            <StatusBadge value={run.status} />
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
                {run.status === "completed" ? t("subagent.canContinue") : t("subagent.resumable")}
              </span>
            )}
            {(run.resumeCount ?? 0) > 0 && <span>{t("subagent.resumedTimes", { count: run.resumeCount ?? 0 })}</span>}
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
                    {wfName ? t("subagent.workflowNamed", { name: wfName }) : t("subagent.workflow")}
                    {run.workflowPhase ? ` / ${run.workflowPhase}` : ""}
                  </span>
                )}
            <span>{t("subagent.turns", { count: run.turns })}</span>
            <span>{t("subagent.tools", { count: run.toolCalls })}</span>
            <span>{formatNumber(run.totalTokens)} tokens</span>
            <span className="ml-auto font-mono opacity-80">{formatElapsed(run, nowMs)}</span>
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
              {t("workflow.back")}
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
            <StatusBadge value={selected.status} />
            <span
              className="max-w-44 truncate font-mono text-[11px] text-md-on-surface-variant sm:max-w-64"
              title={selected.id}
            >
              {selected.id}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-md-on-surface-variant">
              <Timer className="h-3 w-3" />
              {formatElapsed(selected, nowMs)}
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Bot className="h-4 w-4 text-md-primary" />
            <span className="text-sm font-semibold text-md-on-surface">{t("subagent.title")}</span>
            <span className="rounded-full bg-md-surface-container-high px-2.5 py-0.5 text-[11px] font-medium text-md-on-surface-variant">
              {t("subagent.summary", { running: runs.filter((r) => r.status === "running").length, total: runs.length })}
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
                ariaLabel={t("subagent.sortAria")}
                value={sortBy}
                onChange={(e) => {
                  const next = e.detail.value;
                  if (next === "status" || next === "time") setSortBy(next);
                }}
              >
                <ButtonGroupItem value="status" label={t("subagent.sortStatus")} icon={iconHtml(ListChecks, 14)} />
                <ButtonGroupItem value="time" label={t("subagent.sortTime")} icon={iconHtml(Clock, 14)} />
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
                {t("subagent.groupByWorkflow")}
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
            {t("common.refresh")}
          </Button>
        </div>
      </div>

      {error && <AlertBanner className="mx-4 mt-3 px-3.5">{error}</AlertBanner>}

      {!selectedId ? (
        <div className="flex-1 overflow-y-auto p-3 sm:p-4">
          {runs.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-sm text-md-on-surface-variant">
              <div className="flex h-14 w-14 items-center justify-center rounded-3xl bg-md-surface-container-high text-md-on-surface-variant">
                <Bot className="h-7 w-7 opacity-70" />
              </div>
              <span className="mt-1 font-medium text-md-on-surface">{t("subagent.emptyTitle")}</span>
              <span className="text-xs">{t("subagent.emptyDesc")}</span>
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
                    className="col-span-full overflow-hidden"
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
                          <StatusBadge value={entry.status} />
                          <span className="rounded-full bg-md-primary-container px-2 py-0.5 text-[11px] font-medium text-md-on-primary-container">
                            {t("subagent.count", { count: entry.runs.length })}
                          </span>
                          {GROUP_STATUS_PILLS.map((pill) =>
                            statusCounts[pill.key] > 0 ? (
                              <span key={pill.key} className={`rounded-full px-2 py-0.5 text-[11px] ${pill.cls}`}>
                                {statusCounts[pill.key]} {t(pill.labelKey)}
                              </span>
                            ) : null,
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-8 text-[11px] text-md-on-surface-variant">
                          {entry.workflow?.currentPhase && (
                            <span className="rounded-full bg-md-surface-container-high px-2 py-0.5 text-md-on-surface">
                              {t("subagent.currentPhase", { phase: entry.workflow.currentPhase })}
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
                          <span>{t("subagent.turns", { count: entry.totalTurns })}</span>
                          <span>{t("subagent.tools", { count: entry.totalToolCalls })}</span>
                          <span>{formatNumber(entry.totalTokens)} tokens</span>
                          <span className="font-mono opacity-80">{formatElapsed(entry, nowMs)}</span>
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
                          {t("subagent.workflowDetails")}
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
                {t("subagent.model")}
                <span className="font-mono text-md-on-surface">
                  {selected.provider && selected.model ? `${selected.provider}/${selected.model}` : selected.model || "—"}
                </span>
              </span>
              <span>
                {t("subagent.origin")}<span className="font-mono">{selected.origin || "—"}</span>
              </span>
              <span>{t("subagent.turnsLabel")}{selected.turns}</span>
              <span>{t("subagent.toolCallsLabel")}{selected.toolCalls}</span>
              <span>{t("subagent.tokens")}{formatNumber(selected.totalTokens)}</span>
              {selected.workflowId && (
                <button
                  type="button"
                  onClick={() => onOpenWorkflow?.(selected.workflowId!)}
                  className="inline-flex items-center gap-1 rounded-full bg-md-primary-container px-2.5 py-0.5 font-mono text-md-on-primary-container transition hover:opacity-85"
                >
                  {t("subagent.workflowLabel")}{selected.workflowId}{selected.workflowPhase ? ` / ${selected.workflowPhase}` : ""}
                </button>
              )}
              {selected.currentTool && (
                <span className="inline-flex items-center gap-1 rounded-full bg-md-warning-container px-2 py-0.5 font-mono text-md-on-warning-container">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {selected.currentTool}
                </span>
              )}
              {selected.endedAt && <span>{t("subagent.ended")}{formatTime(selected.endedAt)}</span>}
              {selected.timeoutMs && <span>{t("subagent.timeout")}{formatTimeoutLabel(selected.timeoutMs)}</span>}
              {(selected.resumeCount ?? 0) > 0 && <span>{t("subagent.resumed", { count: selected.resumeCount ?? 0 })}</span>}
              {selected.artifactPath && (
                <span className="break-all">
                  {t("subagent.artifact")}<span className="font-mono">{selected.artifactPath}</span>
                </span>
              )}
              {selected.sessionFile && (
                <span title={selected.sessionFile}>
                  {t("subagent.session")}<span className="font-mono">{selected.id}</span>
                </span>
              )}
            </div>
          )}

          <div ref={detailScroll.scrollRef} onScroll={detailScroll.onScroll} className="flex-1 overflow-y-auto px-3 py-4 sm:px-5">
            {loadingDetail && !detail ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-md-on-surface-variant">
                <LoadingIndicator />
                <span>{t("subagent.loadingDetail")}</span>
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
                  <TonalCard tone="container" className="w-full">
                    <MarkdownContent text={detail.summary} />
                  </TonalCard>
                )}
                {detail.status !== "completed" && detail.status !== "running" && detail.error && (
                  <AlertBanner className="py-3">
                    {t("subagent.errorBadge", { state: STATE_LABEL_KEYS[detail.status] ? t(STATE_LABEL_KEYS[detail.status]) : detail.status, error: detail.error })}
                  </AlertBanner>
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
                        {t("subagent.resumeContinue.before")}<span className="font-mono font-semibold">subagent_resume</span>
                        {t("subagent.resumeContinue.mid")}<span className="font-mono font-semibold">{detail.id}</span>{t("subagent.resumeContinue.between")}
                        <span className="font-mono font-semibold">instruction</span>{t("subagent.resumeContinue.after")}
                      </>
                    ) : (
                      <>
                        {t("subagent.resumeRetry.before")}<span className="font-mono font-semibold">subagent_resume</span>
                        {t("subagent.resumeRetry.mid")}<span className="font-mono font-semibold">{detail.id}</span>{t("subagent.resumeRetry.after")}
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-md-on-surface-variant">
                {t("subagent.notFound")}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
