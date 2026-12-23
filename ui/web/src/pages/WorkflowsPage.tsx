import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, Code2, GitBranch, RefreshCw } from "lucide-react";
import { Button, LoadingIndicator } from "material/react";
import { apiRequest, formatMs, formatNumber, formatTime } from "../api/client";
import type { WorkflowEvent, WorkflowPhase, WorkflowRun, WorkflowSummary } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { iconHtml } from "../components/iconHtml";
import { TonalCard } from "../components/TonalCard";
import { useNowTick } from "../components/session/useNowTick";

const sortWorkflows = (items: WorkflowSummary[]): WorkflowSummary[] =>
  [...items].sort((a, b) => {
    const ar = a.status === "running";
    const br = b.status === "running";
    if (ar !== br) return ar ? -1 : 1;
    return (b.startedAt ?? 0) - (a.startedAt ?? 0);
  });

const statusLabel: Record<string, string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  timed_out: "超时",
  cancelled: "已取消",
};

function compareEvents(a: WorkflowEvent, b: WorkflowEvent): number {
  if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) return a.seq - b.seq;
  return a.ts - b.ts;
}

function applyWorkflowEvent(run: WorkflowRun, event: WorkflowEvent): WorkflowRun {
  const existingIdx = event.seq !== undefined ? run.events.findIndex((item) => item.seq === event.seq) : -1;
  const events =
    existingIdx >= 0
      ? run.events.map((item, idx) => (idx === existingIdx ? event : item))
      : [...run.events.slice(-499), event].sort(compareEvents);

  const phases: WorkflowPhase[] = run.phases.map((p) => ({ ...p, subagents: [...p.subagents] }));
  const upsertPhase = (): WorkflowPhase => {
    const key = event.phaseKey || event.phase || "phase";
    const name = event.phase || key;
    const found = phases.find((p) => p.key === key);
    if (found) return found;
    const created: WorkflowPhase = {
      key,
      name,
      index: event.phaseIndex ?? phases.length,
      status: "running",
      startedAt: event.ts || Date.now(),
      subagents: [],
    };
    phases.push(created);
    return created;
  };

  const next: WorkflowRun = {
    ...run,
    phases,
    events,
    lastEventAt: event.ts || Date.now(),
    eventCount: events.length,
  };

  if (event.name) next.name = event.name;
  if (event.origin) next.origin = event.origin;
  if (event.model) next.model = event.model;
  if (event.script) next.script = event.script;
  if (event.artifactPath && event.kind !== "subagent_linked") next.artifactPath = event.artifactPath;
  if (event.resumeCount !== undefined) next.resumeCount = event.resumeCount;
  if (event.timeoutMs !== undefined) next.timeoutMs = event.timeoutMs;
  if (event.maxSubagents !== undefined) next.maxSubagents = event.maxSubagents;
  if (event.subagentCount !== undefined) next.subagentCount = event.subagentCount;
  if (event.turns !== undefined) next.turns = event.turns;
  if (event.toolCalls !== undefined) next.toolCalls = event.toolCalls;
  if (event.totalTokens !== undefined) next.totalTokens = event.totalTokens;

  if (event.kind === "started" || event.kind === "resumed") {
    next.status = "running";
    next.endedAt = undefined;
    next.error = undefined;
    next.result = undefined;
    next.resumable = false;
    next.currentPhase = undefined;
    next.phases = [];
  } else if (event.kind === "phase_started") {
    const ph = upsertPhase();
    ph.status = "running";
    ph.endedAt = undefined;
    ph.error = undefined;
    next.currentPhase = ph.name;
  } else if (event.kind === "phase_completed") {
    const ph = upsertPhase();
    ph.status = "completed";
    ph.endedAt = event.ts || Date.now();
    if (event.phaseOutput) ph.output = event.phaseOutput;
    if (next.currentPhase === ph.name) next.currentPhase = undefined;
  } else if (event.kind === "phase_failed") {
    const ph = upsertPhase();
    ph.status = event.phaseStatus || "failed";
    ph.endedAt = event.ts || Date.now();
    if (event.error) ph.error = event.error;
    if (next.currentPhase === ph.name) next.currentPhase = undefined;
  } else if (event.kind === "subagent_linked") {
    const ph = upsertPhase();
    if (event.runId) {
      const idx = ph.subagents.findIndex((sa) => sa.runId === event.runId);
      if (idx >= 0) {
        const cur = ph.subagents[idx];
        ph.subagents[idx] = {
          ...cur,
          agent: event.agent || cur.agent,
          label: event.label ?? cur.label,
          status: event.subagentStatus || cur.status,
          artifactPath: event.artifactPath ?? cur.artifactPath,
          error: event.error ?? cur.error,
          updatedAt: event.ts || Date.now(),
        };
      } else {
        ph.subagents.push({
          runId: event.runId,
          agent: event.agent || "unknown",
          label: event.label,
          status: event.subagentStatus || "running",
          artifactPath: event.artifactPath,
          error: event.error,
          updatedAt: event.ts || Date.now(),
        });
      }
    }
  } else if (
    event.kind === "completed" ||
    event.kind === "failed" ||
    event.kind === "timed_out" ||
    event.kind === "cancelled"
  ) {
    next.status = event.kind;
    next.endedAt = event.ts || Date.now();
    next.currentPhase = undefined;
    next.resumable = event.resumable ?? event.kind !== "completed";
    if (event.result !== undefined) next.result = event.result;
    if (event.error !== undefined) next.error = event.error;
  }

  next.phaseCount = next.phases.length;
  next.completedPhases = next.phases.filter((p) => p.status === "completed").length;
  return next;
}

interface WorkflowsPageProps {
  initialWorkflowId?: string | null;
  onConsumedInitial?: () => void;
  onOpenSubagent?: (runId: string) => void;
}

export const WorkflowsPage: React.FC<WorkflowsPageProps> = ({
  initialWorkflowId,
  onConsumedInitial,
  onOpenSubagent,
}) => {
  const nowMs = useNowTick(1000);
  const [runs, setRuns] = useState<WorkflowSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialWorkflowId ?? null);
  const [detail, setDetail] = useState<WorkflowRun | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [showScript, setShowScript] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadReqIdRef = useRef(0);
  const detailRef = useRef<WorkflowRun | null>(null);
  detailRef.current = detail;

  useEffect(() => {
    if (initialWorkflowId) {
      setSelectedId(initialWorkflowId);
      onConsumedInitial?.();
    }
  }, [initialWorkflowId, onConsumedInitial]);

  const loadList = useCallback(async () => {
    try {
      const res = await apiRequest<{ runs: WorkflowSummary[] }>("/workflows");
      setRuns(sortWorkflows(res.runs ?? []));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const loadDetail = useCallback(async (id: string, silent = false, incremental = false) => {
    const reqId = ++loadReqIdRef.current;
    if (!silent) setLoadingDetail(true);
    try {
      const current = detailRef.current;
      let afterSeq: number | null = null;
      if (incremental && current && current.id === id && current.events.length > 0) {
        const lastSeq = current.events.reduce((max, ev) => (ev.seq !== undefined && ev.seq > max ? ev.seq : max), 0);
        if (lastSeq > 0) afterSeq = lastSeq;
      }
      const query = afterSeq !== null ? `?afterSeq=${afterSeq}` : "";
      const res = await apiRequest<{ run: WorkflowRun; reset?: boolean }>(
        `/workflows/${encodeURIComponent(id)}${query}`,
      );
      if (reqId !== loadReqIdRef.current) return;
      setDetail((prev) => {
        if (!res.run) return prev;
        const normalized: WorkflowRun = {
          ...res.run,
          phases: res.run.phases ?? [],
          events: res.run.events ?? [],
        };
        if (!res.reset && prev && prev.id === normalized.id) {
          const bySeq = new Map<string, WorkflowEvent>();
          for (const ev of prev.events) bySeq.set(ev.seq !== undefined ? `seq:${ev.seq}` : `${ev.ts}:${ev.kind}`, ev);
          for (const ev of normalized.events) bySeq.set(ev.seq !== undefined ? `seq:${ev.seq}` : `${ev.ts}:${ev.kind}`, ev);
          normalized.events = [...bySeq.values()].sort(compareEvents);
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

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setShowScript(false);
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const onListEvent = useCallback((ev: WSEvent) => {
    const payload = ev.data as { kind?: string; run?: WorkflowSummary } | null;
    if (payload?.kind !== "update" || !payload.run) return;
    const updated = payload.run;
    setRuns((prev) => {
      const idx = prev.findIndex((item) => item.id === updated.id);
      if (idx < 0) return sortWorkflows([updated, ...prev]);
      const next = [...prev];
      next[idx] = updated;
      return sortWorkflows(next);
    });
  }, []);

  const onDetailEvent = useCallback((ev: WSEvent) => {
    const payload = ev.data as { kind?: string; event?: WorkflowEvent } | null;
    if (payload?.kind !== "event" || !payload.event) return;
    const item = payload.event;
    setDetail((prev) => {
      if (!prev || prev.id !== item.workflowId) return prev;
      return applyWorkflowEvent(prev, item);
    });
  }, []);

  useWSTopic("workflows", onListEvent);
  useWSTopic(selectedId ? `workflow:${selectedId}` : null, onDetailEvent);
  useWSReconnect(
    useCallback(() => {
      void loadList();
      if (selectedId) void loadDetail(selectedId, true, true);
    }, [loadList, loadDetail, selectedId]),
  );

  const selected = useMemo<WorkflowSummary | null>(() => {
    if (!selectedId) return null;
    if (detail && detail.id === selectedId) return detail;
    return runs.find((r) => r.id === selectedId) ?? null;
  }, [selectedId, detail, runs]);

  const logEvents = useMemo(
    () => (detail?.events ?? []).filter((ev) => ev.kind === "log"),
    [detail?.events],
  );

  const formatElapsed = (run: WorkflowSummary): string => {
    if (!run.startedAt) return "—";
    const end = run.endedAt && run.endedAt > 0 ? run.endedAt : nowMs;
    return formatMs(Math.max(0, end - run.startedAt));
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-md-surface">
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-md-outline-variant/60 bg-md-surface-container-low px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {selectedId && (
            <Button
              variant="text"
              size="sm"
              icon={iconHtml(ArrowLeft, 15)}
              onClick={() => setSelectedId(null)}
            >
              返回列表
            </Button>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <GitBranch className="h-4 w-4 shrink-0 text-md-primary" />
              <h2 className="truncate text-sm font-semibold text-md-on-surface">
                {selected ? `${selected.name}（${selected.id}）` : "工作流"}
              </h2>
              {selected && <StatusBadge value={selected.status} label={statusLabel[selected.status] ?? selected.status} />}
            </div>
            {!selected && (
              <p className="mt-0.5 text-xs text-md-on-surface-variant">
                由主会话通过 workflow_run 提交的多阶段子代理编排任务（只读查看）
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {detail?.script && (
            <Button
              variant="tonal"
              size="sm"
              icon={iconHtml(Code2, 14)}
              onClick={() => setShowScript((v) => !v)}
            >
              {showScript ? "收起脚本" : "查看脚本"}
            </Button>
          )}
          <Button
            variant="tonal"
            size="sm"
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
                <GitBranch className="h-7 w-7 opacity-70" />
              </div>
              <span className="mt-1 font-medium text-md-on-surface">当前没有工作流运行记录</span>
              <span className="text-xs">主会话通过 workflow_run 启动多阶段编排后会在这里实时展示</span>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {runs.map((run) => (
                <TonalCard
                  key={run.id}
                  tone="container"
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
                        <GitBranch className="h-4 w-4 shrink-0 text-md-primary" />
                        <span className="truncate">{run.name || run.id}</span>
                      </span>
                      <StatusBadge value={run.status} label={statusLabel[run.status] ?? run.status} />
                    </div>
                    <div className="text-xs text-md-on-surface-variant">
                      {run.currentPhase
                        ? `当前阶段：${run.currentPhase}（已完成 ${run.completedPhases}/${run.phaseCount}）`
                        : `阶段进度：${run.completedPhases}/${run.phaseCount}`}
                    </div>
                    <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-md-on-surface-variant">
                      <span>子代理 {run.subagentCount}{run.maxSubagents ? `/${run.maxSubagents}` : ""}</span>
                      <span>{run.turns} 轮</span>
                      <span>{run.toolCalls} 工具</span>
                      <span>{formatNumber(run.totalTokens)} tokens</span>
                      {run.resumable && run.status !== "running" && (
                        <span className="rounded-full bg-md-warning-container px-2 py-0.5 text-md-on-warning-container">
                          可恢复
                        </span>
                      )}
                      <span className="ml-auto font-mono opacity-80">{formatElapsed(run)}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[10px] text-md-on-surface-variant/75">
                      <span className="truncate font-mono">{run.id}</span>
                      <span className="shrink-0 font-mono">{formatTime(run.startedAt)}</span>
                    </div>
                  </div>
                </TonalCard>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {selected && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 bg-md-surface-container-high/60 px-4 py-2.5 text-[11px] text-md-on-surface-variant">
              <span>
                来源：<span className="font-mono text-md-on-surface">{selected.origin || "—"}</span>
              </span>
              {selected.model && (
                <span>
                  默认模型：<span className="font-mono text-md-on-surface">{selected.model}</span>
                </span>
              )}
              <span>
                阶段：{selected.completedPhases}/{selected.phaseCount}
              </span>
              <span>
                子代理：{selected.subagentCount}{selected.maxSubagents ? `/${selected.maxSubagents}` : ""}
              </span>
              <span>轮次：{selected.turns}</span>
              <span>工具：{selected.toolCalls}</span>
              <span>Tokens：{formatNumber(selected.totalTokens)}</span>
              <span>耗时：{formatElapsed(selected)}</span>
              {(selected.resumeCount ?? 0) > 0 && <span>恢复次数：{selected.resumeCount}</span>}
              {selected.artifactPath && (
                <span>
                  产物：<span className="font-mono text-md-on-surface">{selected.artifactPath}</span>
                </span>
              )}
            </div>
          )}

          {loadingDetail && !detail ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-md-on-surface-variant">
              <LoadingIndicator />
              <span>正在加载工作流详情...</span>
            </div>
          ) : (
            <div className="flex-1 space-y-4 overflow-y-auto p-4">
              {showScript && detail?.script && (
                <TonalCard tone="low" padding="md" className="rounded-2xl!">
                  <div className="mb-2 text-xs font-semibold text-md-on-surface">编排脚本</div>
                  <pre className="max-h-72 overflow-auto rounded-xl bg-md-surface-container-highest/60 p-3 font-mono text-xs leading-relaxed text-md-on-surface">
                    {detail.script}
                  </pre>
                </TonalCard>
              )}

              {detail?.error && (
                <div className="rounded-2xl bg-md-error-container px-4 py-3 text-xs text-md-on-error-container">
                  <div className="font-semibold">错误信息</div>
                  <div className="mt-1 whitespace-pre-wrap break-words font-mono">{detail.error}</div>
                  {detail.resumable && (
                    <div className="mt-2 opacity-90">
                      可在主会话调用 <code className="font-mono">workflow_resume</code>（workflowId：<code className="font-mono">{detail.id}</code>）基于已完成阶段检查点继续。
                    </div>
                  )}
                </div>
              )}

              {detail?.status === "completed" && detail.result && (
                <TonalCard tone="low" padding="md" className="rounded-2xl!">
                  <div className="mb-2 text-xs font-semibold text-md-on-surface">最终结果</div>
                  <pre className="max-h-72 overflow-auto rounded-xl bg-md-surface-container-highest/60 p-3 font-mono text-xs leading-relaxed text-md-on-surface">
                    {detail.result}
                  </pre>
                </TonalCard>
              )}

              <div className="space-y-3">
                <div className="text-xs font-semibold text-md-on-surface-variant">
                  阶段时间线（{detail?.phases.length ?? 0}）
                </div>
                {(detail?.phases.length ?? 0) === 0 ? (
                  <div className="rounded-2xl bg-md-surface-container-low p-4 text-xs text-md-on-surface-variant">
                    尚未进入任何阶段
                  </div>
                ) : (
                  detail!.phases.map((phase) => (
                    <TonalCard key={phase.key} tone="container" padding="md" className="rounded-2xl!">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-md-on-surface">
                            {phase.index + 1}. {phase.name}
                          </span>
                          {phase.key !== phase.name && (
                            <span className="font-mono text-[11px] text-md-on-surface-variant">({phase.key})</span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-md-on-surface-variant">
                            {phase.startedAt ? formatTime(phase.startedAt) : "—"}
                          </span>
                          <StatusBadge value={phase.status} label={statusLabel[phase.status] ?? phase.status} />
                        </div>
                      </div>

                      {phase.subagents.length > 0 && (
                        <div className="mt-3 space-y-1.5">
                          <div className="text-[11px] font-medium text-md-on-surface-variant">关联子代理</div>
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            {phase.subagents.map((sa) => (
                              <button
                                key={sa.runId}
                                type="button"
                                onClick={() => onOpenSubagent?.(sa.runId)}
                                className="flex items-center justify-between gap-2 rounded-xl border border-md-outline-variant/60 bg-md-surface-container-low px-3 py-2 text-left transition hover:bg-md-surface-container-high"
                              >
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 text-xs font-medium text-md-on-surface">
                                    <Bot className="h-3.5 w-3.5 shrink-0 text-md-primary" />
                                    <span className="truncate font-mono">{sa.agent}</span>
                                    {sa.label && (
                                      <span className="truncate rounded bg-md-surface-container-highest px-1.5 py-0.5 text-[10px] text-md-on-surface-variant">
                                        {sa.label}
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 truncate font-mono text-[10px] text-md-on-surface-variant">
                                    {sa.runId}
                                  </div>
                                </div>
                                <StatusBadge value={sa.status} />
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {phase.error && (
                        <div className="mt-3 rounded-xl bg-md-error-container/80 px-3 py-2 font-mono text-xs text-md-on-error-container">
                          {phase.error}
                        </div>
                      )}

                      {phase.output && (
                        <div className="mt-3">
                          <div className="mb-1 text-[11px] font-medium text-md-on-surface-variant">阶段产出</div>
                          <pre className="max-h-48 overflow-auto rounded-xl bg-md-surface-container-highest/50 p-2.5 font-mono text-[11px] leading-relaxed text-md-on-surface">
                            {phase.output}
                          </pre>
                        </div>
                      )}
                    </TonalCard>
                  ))
                )}
              </div>

              {logEvents.length > 0 && (
                <TonalCard tone="low" padding="md" className="rounded-2xl!">
                  <div className="mb-2 text-xs font-semibold text-md-on-surface">工作流日志（{logEvents.length}）</div>
                  <div className="max-h-60 space-y-1 overflow-y-auto font-mono text-[11px]">
                    {logEvents.map((ev, idx) => (
                      <div key={ev.seq ?? idx} className="flex gap-2 text-md-on-surface-variant">
                        <span className="shrink-0 opacity-70">{formatTime(ev.ts)}</span>
                        {ev.phase && <span className="shrink-0 text-md-primary">[{ev.phase}]</span>}
                        <span className="break-words text-md-on-surface">{ev.message}</span>
                      </div>
                    ))}
                  </div>
                </TonalCard>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
