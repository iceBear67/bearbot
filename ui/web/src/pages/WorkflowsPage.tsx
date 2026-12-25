import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Bot, Code2, GitBranch, MessageCircleQuestion, RefreshCw, Send, XCircle } from "lucide-react";
import { Button, LoadingIndicator } from "material/react";
import { apiRequest, formatMs, formatNumber, formatTime } from "../api/client";
import type { WorkflowAskRecord, WorkflowEvent, WorkflowPhase, WorkflowRun, WorkflowSummary } from "../api/types";
import { useWSTopic, type WSEvent } from "../api/ws";
import { AlertBanner } from "../components/AlertBanner";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { iconHtml } from "../components/iconHtml";
import { useNowTick } from "../components/session/useNowTick";
import { TonalCard } from "../components/TonalCard";
import { errMsg } from "../hooks/errMsg";
import { cardActivateProps, compareSeqEvents, formatElapsed, useRunDetailStream } from "../hooks/useRunDetailStream";
import { useI18n } from "../i18n";

const statusRank = (status: WorkflowSummary["status"]): number =>
  status === "waiting" ? 0 : status === "running" ? 1 : 2;

export const sortWorkflows = (items: WorkflowSummary[]): WorkflowSummary[] =>
  [...items].sort((a, b) => {
    const diff = statusRank(a.status) - statusRank(b.status);
    if (diff !== 0) return diff;
    return (b.startedAt ?? 0) - (a.startedAt ?? 0);
  });

const WF_TRUTHY_KEYS = ["name", "origin", "model", "script"] as const;
const WF_DEFINED_KEYS = ["resumeCount", "timeoutMs", "maxSubagents", "subagentCount", "turns", "toolCalls", "totalTokens"] as const;

export function applyWorkflowEvent(run: WorkflowRun, event: WorkflowEvent): WorkflowRun {
  const existingIdx = event.seq !== undefined ? run.events.findIndex((item) => item.seq === event.seq) : -1;
  const events =
    existingIdx >= 0
      ? run.events.map((item, idx) => (idx === existingIdx ? event : item))
      : [...run.events.slice(-499), event].sort(compareSeqEvents);

  const phases: WorkflowPhase[] = run.phases.map((p) => ({ ...p, subagents: [...p.subagents] }));
  const asks: WorkflowAskRecord[] = [...(run.asks ?? [])];
  const upsertPhase = (): WorkflowPhase => {
    const key = event.phaseKey || event.phase || "phase";
    const found = phases.find((p) => p.key === key);
    if (found) return found;
    const created: WorkflowPhase = {
      key,
      name: event.phase || key,
      index: event.phaseIndex ?? phases.length,
      status: "running",
      startedAt: event.ts || Date.now(),
      subagents: [],
    };
    phases.push(created);
    return created;
  };

  const next: WorkflowRun = { ...run, phases, asks, events, lastEventAt: event.ts || Date.now(), eventCount: events.length };
  for (const k of WF_TRUTHY_KEYS) {
    if (event[k]) next[k] = event[k];
  }
  if (event.artifactPath && event.kind !== "subagent_linked") next.artifactPath = event.artifactPath;
  for (const k of WF_DEFINED_KEYS) {
    if (event[k] !== undefined) (next as unknown as Record<string, unknown>)[k] = event[k];
  }

  if (event.kind === "started" || event.kind === "resumed") {
    Object.assign(next, {
      status: "running",
      endedAt: undefined,
      error: undefined,
      result: undefined,
      resumable: false,
      currentPhase: undefined,
      pendingAsk: undefined,
      phases: [],
    });
  } else if (event.kind === "phase_started") {
    const ph = upsertPhase();
    Object.assign(ph, { status: "running", endedAt: undefined, error: undefined });
    next.currentPhase = ph.name;
  } else if (event.kind === "phase_completed" || event.kind === "phase_failed") {
    const ph = upsertPhase();
    ph.status = event.kind === "phase_completed" ? "completed" : event.phaseStatus || "failed";
    ph.endedAt = event.ts || Date.now();
    if (event.kind === "phase_completed" && event.phaseOutput) ph.output = event.phaseOutput;
    if (event.kind === "phase_failed" && event.error) ph.error = event.error;
    if (next.currentPhase === ph.name) next.currentPhase = undefined;
  } else if (event.kind === "subagent_linked" && event.runId) {
    const ph = upsertPhase();
    const idx = ph.subagents.findIndex((sa) => sa.runId === event.runId);
    const cur = idx >= 0 ? ph.subagents[idx] : undefined;
    const rec = {
      runId: event.runId,
      agent: event.agent || cur?.agent || "unknown",
      label: event.label ?? cur?.label,
      status: event.subagentStatus || cur?.status || "running",
      artifactPath: event.artifactPath ?? cur?.artifactPath,
      error: event.error ?? cur?.error,
      updatedAt: event.ts || Date.now(),
    };
    if (idx >= 0) ph.subagents[idx] = rec;
    else ph.subagents.push(rec);
  } else if (event.kind === "ask_created") {
    next.status = "waiting";
    next.pendingAsk = {
      askId: event.askId || "",
      askKey: event.askKey,
      phase: event.phase,
      phaseKey: event.phaseKey,
      question: event.question || "",
      options: event.options ? [...event.options] : [],
      context: event.context,
      allowFreeText: event.allowFreeText !== false,
      askedAt: event.askedAt || event.ts || Date.now(),
      expiresAt: event.expiresAt,
    };
  } else if (event.kind === "ask_resolved") {
    const prevPending = next.pendingAsk;
    if (prevPending && (!event.askId || prevPending.askId === event.askId)) {
      next.pendingAsk = undefined;
    }
    if (next.status === "waiting") next.status = "running";
    if (event.askId) {
      const rec: WorkflowAskRecord = {
        askId: event.askId,
        askKey: event.askKey,
        phase: event.phase ?? prevPending?.phase,
        phaseKey: event.phaseKey ?? prevPending?.phaseKey,
        question: event.question || prevPending?.question || "",
        status: event.askStatus || "answered",
        askedAt: prevPending?.askedAt,
        answeredAt: event.ts || Date.now(),
        answer: event.answer,
        selectedOption: event.selectedOption,
        note: event.note,
        answeredBy: event.answeredBy,
        source: event.answerSource,
      };
      const existingAskIdx = asks.findIndex((a) => a.askId === rec.askId);
      if (existingAskIdx >= 0) asks[existingAskIdx] = rec;
      else asks.push(rec);
      if (asks.length > 50) asks.splice(0, asks.length - 50);
    }
  } else if (event.kind === "completed" || event.kind === "failed" || event.kind === "timed_out" || event.kind === "cancelled") {
    Object.assign(next, {
      status: event.kind,
      endedAt: event.ts || Date.now(),
      currentPhase: undefined,
      pendingAsk: undefined,
      resumable: event.resumable ?? event.kind !== "completed",
    });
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
  const { t } = useI18n();
  const nowMs = useNowTick(1000);
  const [runs, setRuns] = useState<WorkflowSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialWorkflowId ?? null);
  const [showScript, setShowScript] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [submittingReply, setSubmittingReply] = useState(false);
  const [replyErr, setReplyErr] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const selectWorkflow = useCallback((id: string | null) => {
    setSelectedId(id);
    const targetUrl = id ? `/ui/workflows/${encodeURIComponent(id)}` : "/ui/workflows";
    if (window.location.pathname !== targetUrl) {
      window.history.replaceState(null, "", targetUrl);
    }
  }, []);

  useEffect(() => {
    if (initialWorkflowId) {
      selectWorkflow(initialWorkflowId);
      onConsumedInitial?.();
    }
  }, [initialWorkflowId, onConsumedInitial, selectWorkflow]);

  const loadList = useCallback(async () => {
    try {
      const res = await apiRequest<{ runs: WorkflowSummary[] }>("/workflows");
      setRuns(sortWorkflows(res.runs ?? []));
      setError(null);
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);

  const { detail, loadingDetail, loadDetail } = useRunDetailStream<WorkflowRun, WorkflowEvent>({
    selectedId,
    endpointBase: "/workflows",
    wsPrefix: "workflow",
    eventRunId: (ev) => ev.workflowId,
    eventKey: (ev) => (ev.seq !== undefined ? `seq:${ev.seq}` : `${ev.ts}:${ev.kind}`),
    normalize: (run) => ({ ...run, phases: run.phases ?? [], asks: run.asks ?? [], events: run.events ?? [] }),
    applyEvent: applyWorkflowEvent,
    onListRefresh: () => void loadList(),
    onSelectChange: (id) => {
      if (!id) setShowScript(false);
    },
    onError: setError,
  });

  useEffect(() => {
    void loadList();
  }, [loadList]);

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

  useWSTopic("workflows", onListEvent);

  const selected = useMemo<WorkflowSummary | null>(() => {
    if (!selectedId) return null;
    if (detail && detail.id === selectedId) return detail;
    return runs.find((r) => r.id === selectedId) ?? null;
  }, [selectedId, detail, runs]);

  const logEvents = useMemo(
    () => (detail?.events ?? []).filter((ev) => ev.kind === "log"),
    [detail?.events],
  );

  const pendingAsk = detail?.status === "waiting" ? detail.pendingAsk : undefined;
  const activeAskId = pendingAsk?.askId ?? null;

  useEffect(() => {
    setSelectedOptionId(null);
    setReplyText("");
    setReplyErr(null);
  }, [activeAskId, selectedId]);

  const handleSubmitReply = async () => {
    if (!detail || !pendingAsk) return;
    const trimmed = replyText.trim();
    if (!selectedOptionId && trimmed === "") {
      setReplyErr(t("workflow.askReplyRequired"));
      return;
    }
    if (!selectedOptionId && !pendingAsk.allowFreeText) {
      setReplyErr(t("workflow.askOptionOnlyHint"));
      return;
    }
    setSubmittingReply(true);
    setReplyErr(null);
    try {
      await apiRequest(`/workflows/${encodeURIComponent(detail.id)}/reply`, {
        method: "POST",
        body: JSON.stringify({
          askId: pendingAsk.askId,
          ...(selectedOptionId ? { option: selectedOptionId } : {}),
          ...(selectedOptionId ? (trimmed ? { note: trimmed } : {}) : { answer: trimmed }),
        }),
      });
      setSelectedOptionId(null);
      setReplyText("");
      void loadList();
      void loadDetail(detail.id, true, true);
    } catch (e) {
      setReplyErr(errMsg(e));
    } finally {
      setSubmittingReply(false);
    }
  };

  const handleCancelWorkflow = async () => {
    if (!detail) return;
    setCancelling(true);
    setReplyErr(null);
    try {
      await apiRequest(`/workflows/${encodeURIComponent(detail.id)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: "在 Web UI 中手动取消" }),
      });
      setCancelOpen(false);
      void loadList();
      void loadDetail(detail.id, true, true);
    } catch (e) {
      setReplyErr(errMsg(e));
      setCancelOpen(false);
    } finally {
      setCancelling(false);
    }
  };

  const askStatusLabel = (status: WorkflowAskRecord["status"]): string => {
    if (status === "answered") return t("workflow.askStatusAnswered");
    if (status === "timed_out") return t("workflow.askStatusTimedOut");
    return t("workflow.askStatusCancelled");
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
              onClick={() => selectWorkflow(null)}
            >
              {t("workflow.back")}
            </Button>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <GitBranch className="h-4 w-4 shrink-0 text-md-primary" />
              <h2 className="truncate text-sm font-semibold text-md-on-surface">
                {selected ? t("workflow.selectedTitle", { name: selected.name, id: selected.id }) : t("workflow.title")}
              </h2>
              {selected && <StatusBadge value={selected.status} />}
            </div>
            {!selected && (
              <p className="mt-0.5 text-xs text-md-on-surface-variant">
                {t("workflow.desc")}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {detail && (detail.status === "running" || detail.status === "waiting") && (
            <Button
              variant="tonal"
              size="sm"
              icon={iconHtml(XCircle, 14)}
              onClick={() => setCancelOpen(true)}
            >
              {t("workflow.cancel")}
            </Button>
          )}
          {detail?.script && (
            <Button
              variant="tonal"
              size="sm"
              icon={iconHtml(Code2, 14)}
              onClick={() => setShowScript((v) => !v)}
            >
              {showScript ? t("workflow.hideScript") : t("workflow.showScript")}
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
                <GitBranch className="h-7 w-7 opacity-70" />
              </div>
              <span className="mt-1 font-medium text-md-on-surface">{t("workflow.emptyTitle")}</span>
              <span className="text-xs">{t("workflow.emptyDesc")}</span>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {runs.map((run) => (
                <TonalCard
                  key={run.id}
                  tone="container"
                  interactive
                  {...cardActivateProps(() => selectWorkflow(run.id))}
                  className="w-full"
                >
                  <div className="flex h-full flex-col gap-2.5 text-left">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-md-on-surface">
                        <GitBranch className="h-4 w-4 shrink-0 text-md-primary" />
                        <span className="truncate">{run.name || run.id}</span>
                      </span>
                      <StatusBadge value={run.status} />
                    </div>
                    {run.status === "waiting" && run.pendingAsk && (
                      <div className="flex items-start gap-1.5 rounded-xl bg-md-warning-container/70 px-2.5 py-1.5 text-xs text-md-on-warning-container">
                        <MessageCircleQuestion className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="line-clamp-2">
                          {t("workflow.waitingPreview", { question: run.pendingAsk.question })}
                        </span>
                      </div>
                    )}
                    <div className="text-xs text-md-on-surface-variant">
                      {run.currentPhase
                        ? t("workflow.currentPhase", { phase: run.currentPhase, done: run.completedPhases, total: run.phaseCount })
                        : t("workflow.phaseProgress", { done: run.completedPhases, total: run.phaseCount })}
                    </div>
                    <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-md-on-surface-variant">
                      <span>{t("workflow.subagents", { count: run.subagentCount, max: run.maxSubagents ? `/${run.maxSubagents}` : "" })}</span>
                      <span>{t("subagent.turns", { count: run.turns })}</span>
                      <span>{t("subagent.tools", { count: run.toolCalls })}</span>
                      <span>{formatNumber(run.totalTokens)} tokens</span>
                      {run.resumable && run.status !== "running" && run.status !== "waiting" && (
                        <span className="rounded-full bg-md-warning-container px-2 py-0.5 text-md-on-warning-container">
                          {t("workflow.resumable")}
                        </span>
                      )}
                      <span className="ml-auto font-mono opacity-80">{formatElapsed(run, nowMs)}</span>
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
                {t("workflow.origin")}<span className="font-mono text-md-on-surface">{selected.origin || "—"}</span>
              </span>
              {selected.model && (
                <span>
                  {t("workflow.defaultModel")}<span className="font-mono text-md-on-surface">{selected.model}</span>
                </span>
              )}
              <span>
                {t("workflow.phases")}{selected.completedPhases}/{selected.phaseCount}
              </span>
              <span>
                {t("workflow.subagentsLabel")}{selected.subagentCount}{selected.maxSubagents ? `/${selected.maxSubagents}` : ""}
              </span>
              <span>{t("workflow.turns")}{selected.turns}</span>
              <span>{t("workflow.tools")}{selected.toolCalls}</span>
              <span>{t("workflow.tokens")}{formatNumber(selected.totalTokens)}</span>
              <span>{t("workflow.duration")}{formatElapsed(selected, nowMs)}</span>
              {(selected.resumeCount ?? 0) > 0 && <span>{t("workflow.resumes")}{selected.resumeCount}</span>}
              {selected.artifactPath && (
                <span>
                  {t("workflow.artifact")}<span className="font-mono text-md-on-surface">{selected.artifactPath}</span>
                </span>
              )}
            </div>
          )}

          {loadingDetail && !detail ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-md-on-surface-variant">
              <LoadingIndicator />
              <span>{t("workflow.loadingDetail")}</span>
            </div>
          ) : (
            <div className="flex-1 space-y-4 overflow-y-auto p-4">
              {pendingAsk && (
                <TonalCard tone="container" padding="md" className="rounded-2xl! border border-md-warning/40">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-semibold text-md-on-surface">
                      <MessageCircleQuestion className="h-4 w-4 shrink-0 text-md-warning" />
                      <span>{t("workflow.askTitle")}</span>
                      {pendingAsk.phase && (
                        <span className="rounded-full bg-md-surface-container-highest px-2 py-0.5 text-[11px] font-normal text-md-on-surface-variant">
                          {t("workflow.askPhase", { phase: pendingAsk.phase })}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[11px] text-md-on-surface-variant">
                      <span>{pendingAsk.askId}</span>
                      {pendingAsk.expiresAt && pendingAsk.expiresAt > 0 && (
                        <span className="rounded-full bg-md-warning-container px-2 py-0.5 text-md-on-warning-container">
                          {pendingAsk.expiresAt > nowMs
                            ? t("workflow.askExpiresIn", { time: formatMs(pendingAsk.expiresAt - nowMs) })
                            : t("workflow.askExpired")}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-md-on-surface">
                    {pendingAsk.question}
                  </div>

                  {pendingAsk.context && (
                    <div className="mt-3">
                      <div className="mb-1 text-[11px] font-medium text-md-on-surface-variant">
                        {t("workflow.askContext")}
                      </div>
                      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-md-surface-container-highest/60 p-3 font-mono text-xs leading-relaxed text-md-on-surface">
                        {pendingAsk.context}
                      </pre>
                    </div>
                  )}

                  {pendingAsk.options.length > 0 && (
                    <div className="mt-3 space-y-2">
                      <div className="text-[11px] font-medium text-md-on-surface-variant">
                        {t("workflow.askOptions")}
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {pendingAsk.options.map((opt) => {
                          const active = selectedOptionId === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              disabled={submittingReply}
                              onClick={() => {
                                setSelectedOptionId(active ? null : opt.id);
                                setReplyErr(null);
                              }}
                              className={`flex flex-col items-start gap-1 rounded-xl border px-3 py-2.5 text-left transition ${
                                active
                                  ? "border-md-primary bg-md-primary-container/60 text-md-on-primary-container"
                                  : "border-md-outline-variant/60 bg-md-surface-container-low text-md-on-surface hover:bg-md-surface-container-high"
                              }`}
                            >
                              <span className="text-xs font-semibold">{opt.label}</span>
                              {opt.description && (
                                <span className="text-[11px] opacity-80">{opt.description}</span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {(pendingAsk.allowFreeText || selectedOptionId !== null) && (
                    <div className="mt-3">
                      <label className="mb-1 block text-[11px] font-medium text-md-on-surface-variant">
                        {selectedOptionId ? t("workflow.askNoteLabel") : t("workflow.askFreeTextLabel")}
                      </label>
                      <textarea
                        rows={3}
                        disabled={submittingReply}
                        value={replyText}
                        onChange={(e) => {
                          setReplyText(e.target.value);
                          setReplyErr(null);
                        }}
                        placeholder={selectedOptionId ? t("workflow.askNotePlaceholder") : t("workflow.askFreeTextPlaceholder")}
                        className="w-full rounded-xl border border-md-outline-variant/70 bg-md-surface-container-low px-3 py-2 text-xs text-md-on-surface placeholder:text-md-on-surface-variant/60 focus:border-md-primary focus:outline-none"
                      />
                    </div>
                  )}

                  {!pendingAsk.allowFreeText && !selectedOptionId && (
                    <div className="mt-2 text-[11px] text-md-on-surface-variant">
                      {t("workflow.askOptionOnlyHint")}
                    </div>
                  )}

                  {replyErr && <AlertBanner className="mt-3 px-3 py-2 text-xs">{replyErr}</AlertBanner>}

                  <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                    <Button
                      variant="filled"
                      size="sm"
                      disabled={submittingReply || (!selectedOptionId && (!pendingAsk.allowFreeText || replyText.trim() === ""))}
                      loading={submittingReply}
                      icon={iconHtml(Send, 14)}
                      onClick={() => void handleSubmitReply()}
                    >
                      {submittingReply ? t("workflow.askSubmitting") : t("workflow.askSubmit")}
                    </Button>
                  </div>
                </TonalCard>
              )}

              {showScript && detail?.script && (
                <TonalCard tone="low" padding="md" className="rounded-2xl!">
                  <div className="mb-2 text-xs font-semibold text-md-on-surface">{t("workflow.script")}</div>
                  <pre className="max-h-72 overflow-auto rounded-xl bg-md-surface-container-highest/60 p-3 font-mono text-xs leading-relaxed text-md-on-surface">
                    {detail.script}
                  </pre>
                </TonalCard>
              )}

              {detail?.error && (
                <div className="rounded-2xl bg-md-error-container px-4 py-3 text-xs text-md-on-error-container">
                  <div className="font-semibold">{t("workflow.errorTitle")}</div>
                  <div className="mt-1 whitespace-pre-wrap break-words font-mono">{detail.error}</div>
                  {detail.resumable && (
                    <div className="mt-2 opacity-90">
                      {t("workflow.resumeHint.before")}<code className="font-mono">workflow_resume</code>{t("workflow.resumeHint.mid")}<code className="font-mono">{detail.id}</code>{t("workflow.resumeHint.after")}
                    </div>
                  )}
                </div>
              )}

              {detail?.status === "completed" && detail.result && (
                <TonalCard tone="low" padding="md" className="rounded-2xl!">
                  <div className="mb-2 text-xs font-semibold text-md-on-surface">{t("workflow.result")}</div>
                  <pre className="max-h-72 overflow-auto rounded-xl bg-md-surface-container-highest/60 p-3 font-mono text-xs leading-relaxed text-md-on-surface">
                    {detail.result}
                  </pre>
                </TonalCard>
              )}

              <div className="space-y-3">
                <div className="text-xs font-semibold text-md-on-surface-variant">
                  {t("workflow.phaseTimeline", { count: detail?.phases.length ?? 0 })}
                </div>
                {(detail?.phases.length ?? 0) === 0 ? (
                  <div className="rounded-2xl bg-md-surface-container-low p-4 text-xs text-md-on-surface-variant">
                    {t("workflow.noPhases")}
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
                          <StatusBadge value={phase.status} />
                        </div>
                      </div>

                      {phase.subagents.length > 0 && (
                        <div className="mt-3 space-y-1.5">
                          <div className="text-[11px] font-medium text-md-on-surface-variant">{t("workflow.linkedSubagents")}</div>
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
                          <div className="mb-1 text-[11px] font-medium text-md-on-surface-variant">{t("workflow.phaseOutput")}</div>
                          <pre className="max-h-48 overflow-auto rounded-xl bg-md-surface-container-highest/50 p-2.5 font-mono text-[11px] leading-relaxed text-md-on-surface">
                            {phase.output}
                          </pre>
                        </div>
                      )}
                    </TonalCard>
                  ))
                )}
              </div>

              {(detail?.asks?.length ?? 0) > 0 && (
                <TonalCard tone="low" padding="md" className="rounded-2xl!">
                  <div className="mb-2 text-xs font-semibold text-md-on-surface">
                    {t("workflow.askHistory", { count: detail!.asks!.length })}
                  </div>
                  <div className="space-y-2.5">
                    {detail!.asks!.map((item) => (
                      <div
                        key={item.askId}
                        className="rounded-xl border border-md-outline-variant/50 bg-md-surface-container-highest/30 px-3 py-2.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-md-on-surface-variant">
                          <span className="font-mono">
                            {item.askId}
                            {item.phase ? ` · ${item.phase}` : ""}
                          </span>
                          <span>
                            {askStatusLabel(item.status)}
                            {item.source ? ` · ${item.source}` : ""}
                            {item.answeredBy ? ` · ${item.answeredBy}` : ""}
                            {item.answeredAt ? ` · ${formatTime(item.answeredAt)}` : ""}
                          </span>
                        </div>
                        <div className="mt-1 font-medium text-md-on-surface">{item.question}</div>
                        {(item.selectedOption || item.answer) && (
                          <div className="mt-1 text-md-on-surface-variant">
                            <span className="font-medium text-md-on-surface">{t("workflow.askAnswerLabel")}</span>
                            <span>{item.selectedOption ? item.selectedOption.label : item.answer}</span>
                            {item.note && <span className="ml-1.5 opacity-85">（{item.note}）</span>}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </TonalCard>
              )}

              {logEvents.length > 0 && (
                <TonalCard tone="low" padding="md" className="rounded-2xl!">
                  <div className="mb-2 text-xs font-semibold text-md-on-surface">{t("workflow.logs", { count: logEvents.length })}</div>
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
      <ConfirmModal
        open={cancelOpen}
        title={t("workflow.cancelConfirmTitle")}
        description={t("workflow.cancelConfirmDesc", { name: detail?.name || detail?.id || "" })}
        confirmLabel={cancelling ? t("workflow.cancelling") : t("workflow.cancel")}
        danger
        busy={cancelling}
        onConfirm={() => void handleCancelWorkflow()}
        onCancel={() => setCancelOpen(false)}
      />
    </div>
  );
};
