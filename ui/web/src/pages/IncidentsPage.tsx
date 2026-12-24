import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Loader2, Play, RefreshCw, RotateCcw, Wrench } from "lucide-react";
import { Button, Checkbox, TextField } from "material/react";
import { apiRequest, formatTime } from "../api/client";
import type { IncidentRecord, LiveSnapshot } from "../api/types";
import { useWSTopic } from "../api/ws";
import { AlertBanner } from "../components/AlertBanner";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { iconHtml } from "../components/iconHtml";
import { TonalCard } from "../components/TonalCard";
import { SessionTimeline } from "../components/session/SessionTimeline";
import { buildStreamingItems } from "../components/session/liveState";
import { parseSessionEvents } from "../components/session/parseSession";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { useJsonlLiveSession } from "../components/session/useJsonlLiveSession";
import { useNowTick } from "../components/session/useNowTick";
import { errMsg } from "../hooks/errMsg";
import { useI18n, type MessageKey } from "../i18n";

const INCIDENT_MODAL_KEYS: Record<"repair" | "resume" | "rollback", { title: MessageKey; description: MessageKey }> = {
  repair: { title: "incident.modal.repair.title", description: "incident.modal.repair.desc" },
  resume: { title: "incident.modal.resume.title", description: "incident.modal.resume.desc" },
  rollback: { title: "incident.modal.rollback.title", description: "incident.modal.rollback.desc" },
};

interface IncidentDetailResponse {
  incident: IncidentRecord;
  recoveryEvents: Array<Record<string, unknown>>;
  recoveryLog: string[];
  recoveryLive?: LiveSnapshot | null;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
  reset: boolean;
}

interface IncidentDetailMeta {
  incident: IncidentRecord;
  recoveryLog: string[];
}

const INITIAL_LIMIT = 500;
const INCREMENTAL_LIMIT = 100;

export const IncidentsPage: React.FC = () => {
  const { t, locale } = useI18n();
  const nowMs = useNowTick(500);
  const [incidents, setIncidents] = useState<IncidentRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [notice, setNotice] = useState<string | null>(null);

  const [modal, setModal] = useState<null | "repair" | "resume" | "rollback">(null);
  const [repairNote, setRepairNote] = useState("");
  const [repairForce, setRepairForce] = useState(false);
  const [rollbackSnap, setRollbackSnap] = useState("");
  const [busy, setBusy] = useState(false);

  const session = useJsonlLiveSession<IncidentDetailResponse, IncidentDetailMeta>({
    targetKey: selectedId,
    buildUrl: (id, params) => `/incidents/${encodeURIComponent(id)}?${params.toString()}`,
    parseResponse: (res) => ({
      events: res.recoveryEvents ?? [],
      live: res.recoveryLive,
      startOffset: res.startOffset,
      nextOffset: res.nextOffset,
      hasMore: res.hasMore,
      reset: res.reset,
      meta: {
        incident: res.incident,
        recoveryLog: res.recoveryLog ?? [],
      },
    }),
    mergeMeta: (prev, next) => ({
      incident: next.incident,
      recoveryLog: next.recoveryLog ?? prev.recoveryLog,
    }),
    wsTopic: selectedId ? `recovery:${selectedId}` : null,
    initialLimit: INITIAL_LIMIT,
    incrementalLimit: INCREMENTAL_LIMIT,
    onResetScroll: () => {
      eventsScroll.enableAutoFollow();
      logScroll.enableAutoFollow();
    },
    onReconnect: () => {
      void loadList();
    },
  });

  const { setError: setSessionError, scheduleSync, syncIncremental } = session;

  const loadList = useCallback(async () => {
    try {
      const res = await apiRequest<{ incidents: IncidentRecord[] }>("/incidents");
      setIncidents(res.incidents ?? []);
      setSelectedId((prev) => prev ?? res.incidents?.[0]?.id ?? null);
      setSessionError(null);
    } catch (e) {
      setSessionError(errMsg(e));
    }
  }, [setSessionError]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const onIncidentsListEvent = useCallback(() => {
    void loadList();
    scheduleSync(true);
  }, [loadList, scheduleSync]);

  useWSTopic("incidents", onIncidentsListEvent);

  const handleRefresh = useCallback(() => {
    void loadList();
    if (selectedId) {
      void syncIncremental(true, true);
    }
  }, [loadList, selectedId, syncIncremental]);

  const executeAction = async () => {
    if (!modal) return;
    setBusy(true);
    setSessionError(null);
    setNotice(null);
    try {
      let res: { text: string };
      if (modal === "repair") {
        res = await apiRequest<{ text: string }>("/repair", {
          method: "POST",
          body: { note: repairNote, force: repairForce },
        });
      } else if (modal === "resume") {
        res = await apiRequest<{ text: string }>("/resume", { method: "POST" });
      } else {
        res = await apiRequest<{ text: string }>("/rollback", {
          method: "POST",
          body: { snapshot: rollbackSnap.trim() },
        });
      }
      setNotice(res.text);
      setModal(null);
      setRepairNote("");
      setRollbackSnap("");
      await loadList();
      if (selectedId) await syncIncremental(true, true);
    } catch (e) {
      setSessionError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const detail = session.data;
  const inc = detail?.meta.incident;
  const recoveryLog = detail?.meta.recoveryLog ?? [];
  const parsedReplay = useMemo(() => parseSessionEvents(detail?.events ?? []), [detail?.events, locale]);
  const live = detail?.live ?? null;
  const { items: timelineItems, isLiveActive, streamingUserItem, streamingAssistantItem } = useMemo(
    () => buildStreamingItems(live, parsedReplay.items, "recovery-live"),
    [live, parsedReplay.items],
  );

  const eventsScroll = useAutoFollowScroll<HTMLDivElement>({
    threshold: 80,
    deps: [detail, streamingUserItem, streamingAssistantItem, live?.updatedAt],
  });

  const logScroll = useAutoFollowScroll<HTMLPreElement>({
    threshold: 40,
    deps: [recoveryLog],
  });

  const showMobileDetail = mobileView === "detail" && selectedId !== null;

  return (
    <div className="space-y-4">
      {/* Control bar */}
      <TonalCard tone="low" className="w-full">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm font-semibold text-md-on-surface">{t("incident.controls")}</div>
          <div className="flex flex-wrap gap-2">
            <Button variant="tonal" size="s" icon={iconHtml(RefreshCw, 15)} onClick={handleRefresh}>
              {t("common.refresh")}
            </Button>
            <Button variant="tonal" size="s" icon={iconHtml(Wrench, 15)} onClick={() => setModal("repair")}>
              {t("incident.repair")}
            </Button>
            <Button variant="filled" size="s" icon={iconHtml(Play, 15)} onClick={() => setModal("resume")}>
              {t("incident.resume")}
            </Button>
            <Button
              variant="filled"
              size="s"
              icon={iconHtml(RotateCcw, 15)}
              className="mtrl-danger-button"
              onClick={() => setModal("rollback")}
            >
              {t("incident.rollback")}
            </Button>
          </div>
        </div>
      </TonalCard>

      {notice && <AlertBanner tone="success" className="whitespace-pre-wrap p-3.5">{notice}</AlertBanner>}
      {session.error && <AlertBanner className="p-3.5">{session.error}</AlertBanner>}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Left list */}
        <TonalCard tone="low" className={`${showMobileDetail ? "hidden lg:block" : "block"} w-full`}>
          <div className="pb-2.5 text-xs font-semibold text-md-on-surface-variant">
            {t("incident.records", { count: incidents.length })}
          </div>
          <div className="max-h-[calc(100dvh-18rem)] space-y-1 overflow-y-auto">
            {incidents.length === 0 ? (
              <div className="p-8 text-center text-xs text-md-on-surface-variant">{t("incident.empty")}</div>
            ) : (
              incidents.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(item.id);
                    setMobileView("detail");
                  }}
                  className={`block w-full rounded-2xl px-3.5 py-3 text-left transition-colors ${
                    selectedId === item.id
                      ? "bg-md-secondary-container text-md-on-secondary-container"
                      : "text-md-on-surface hover:bg-md-surface-container"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs font-semibold">{item.id}</span>
                    <StatusBadge value={item.status} />
                  </div>
                  <div className="mt-1 text-xs opacity-80">
                    {t("incident.triggerSummary", { trigger: item.trigger, count: item.attempts?.length ?? 0 })}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] opacity-65">{formatTime(item.createdAt)}</div>
                </button>
              ))
            )}
          </div>
        </TonalCard>

        {/* Right detail */}
        <div className={`${showMobileDetail ? "block" : "hidden lg:block"} space-y-4 lg:col-span-2`}>
          {showMobileDetail && (
            <div className="lg:hidden">
              <Button variant="tonal" size="xs" icon={iconHtml(ArrowLeft, 14)} onClick={() => setMobileView("list")}>
                {t("incident.back")}
              </Button>
            </div>
          )}

          {!inc ? (
            <TonalCard tone="low" className="w-full">
              <div className="py-8 text-center text-xs text-md-on-surface-variant">
                {t("incident.select")}
              </div>
            </TonalCard>
          ) : (
            <>
              <TonalCard tone="low" className="w-full">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="break-all font-mono text-base font-bold text-md-on-surface">{inc.id}</h3>
                  <StatusBadge value={inc.status} />
                </div>
                <div className="mt-3 grid grid-cols-1 gap-2 text-xs text-md-on-surface-variant sm:grid-cols-2">
                  <div>
                    {t("incident.triggerLabel")}<span className="text-md-on-surface">{inc.trigger}</span>
                  </div>
                  <div>
                    {t("incident.createdAt")}<span className="font-mono text-md-on-surface">{formatTime(inc.createdAt)}</span>
                  </div>
                  <div className="break-all">
                    {t("incident.snapshot")}<span className="font-mono text-md-on-surface">{inc.before || "—"}</span>
                  </div>
                  <div className="break-all">
                    {t("incident.resolution")}
                    <span className="text-md-on-surface">
                      {inc.resolution ? `${inc.resolution.kind} ${inc.resolution.detail}` : t("incident.unresolved")}
                    </span>
                  </div>
                </div>
                {inc.detail && (
                  <pre className="mt-3 overflow-x-auto whitespace-pre-wrap rounded-2xl bg-md-surface-container p-3.5 font-mono text-xs text-md-on-surface">
                    {inc.detail}
                  </pre>
                )}
              </TonalCard>

              {(inc.attempts ?? []).length > 0 && (
                <TonalCard tone="low" className="w-full">
                  <h4 className="mb-3 text-sm font-semibold text-md-on-surface">{t("incident.attempts")}</h4>
                  <div className="space-y-3">
                    {inc.attempts.map((a) => (
                      <div key={a.n} className="rounded-2xl bg-md-surface-container p-3.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-md-on-surface">
                            {t("incident.attemptNth", { n: a.n, snapshot: a.snapshot })}
                          </span>
                          <span className="font-mono text-md-on-surface-variant">{formatTime(a.reportedAt)}</span>
                        </div>
                        <p className="mt-1.5 leading-relaxed text-md-on-surface-variant">{a.report.summary}</p>
                        {a.report.changed_files?.length > 0 && (
                          <div className="mt-1.5 break-all font-mono text-[11px] text-md-on-surface-variant">
                            {t("incident.changedFiles")}{a.report.changed_files.join(", ")}
                          </div>
                        )}
                        {a.check && (
                          <div className="mt-2 flex items-center gap-1.5">
                            <span className="text-md-on-surface-variant">{t("incident.check")}</span>
                            <StatusBadge
                              value={a.check.passed ? "completed" : "error"}
                              label={a.check.passed ? t("common.pass") : t("common.fail")}
                            />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </TonalCard>
              )}

              <TonalCard tone="low" className="w-full">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold text-md-on-surface">
                    {t("incident.replay", { count: detail.events.length })}
                  </h4>
                  {isLiveActive && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-md-primary-container px-2.5 py-0.5 text-[11px] font-medium text-md-on-primary-container">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {t("incident.liveUpdating")}
                    </span>
                  )}
                </div>
                <div
                  ref={eventsScroll.scrollRef}
                  onScroll={eventsScroll.onScroll}
                  className="max-h-[36rem] overflow-y-auto pr-1"
                >
                  <div ref={eventsScroll.contentRef} className="space-y-4">
                    {timelineItems.length === 0 && !streamingUserItem && !streamingAssistantItem ? (
                      <div className="text-xs text-md-on-surface-variant">{t("incident.emptyReplay")}</div>
                    ) : (
                      <SessionTimeline
                        items={timelineItems}
                        nowMs={nowMs}
                        streamingUserItem={streamingUserItem}
                        streamingAssistantItem={streamingAssistantItem}
                        streamingPhase={live?.phase}
                      />
                    )}
                  </div>
                </div>
              </TonalCard>

              <TonalCard tone="low" className="w-full">
                <h4 className="mb-3 text-sm font-semibold text-md-on-surface">{t("incident.recoveryLog")}</h4>
                <pre
                  ref={logScroll.scrollRef}
                  onScroll={logScroll.onScroll}
                  className="max-h-60 overflow-auto rounded-2xl bg-md-terminal-bg p-3.5 font-mono text-[11px] text-md-terminal-fg"
                >
                  {recoveryLog.length ? recoveryLog.join("\n") : t("incident.emptyLog")}
                </pre>
              </TonalCard>
            </>
          )}
        </div>
      </div>

      <ConfirmModal
        open={modal !== null}
        title={modal ? t(INCIDENT_MODAL_KEYS[modal].title) : ""}
        description={modal ? t(INCIDENT_MODAL_KEYS[modal].description) : ""}
        danger={modal === "rollback"}
        busy={busy}
        onConfirm={executeAction}
        onCancel={() => setModal(null)}
      >
        {modal === "repair" && (
          <div className="space-y-3 text-xs">
            <TextField
              variant="filled"
              label={t("incident.note")}
              rows={3}
              placeholder={t("incident.notePlaceholder")}
              value={repairNote}
              className="w-full"
              onInput={(e) => setRepairNote(e.detail.value)}
            />
            <Checkbox checked={repairForce} onChange={(e) => setRepairForce(e.detail.checked)}>
              {t("incident.force")}
            </Checkbox>
          </div>
        )}
        {modal === "rollback" && (
          <TextField
            variant="filled"
            label={t("incident.rollbackSnap")}
            placeholder={t("incident.rollbackSnapPlaceholder")}
            value={rollbackSnap}
            className="w-full"
            onInput={(e) => setRollbackSnap(e.detail.value)}
          />
        )}
      </ConfirmModal>
    </div>
  );
};
