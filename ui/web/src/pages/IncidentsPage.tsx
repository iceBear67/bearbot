import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Loader2, Play, RefreshCw, RotateCcw, Wrench } from "lucide-react";
import { Button, Checkbox, TextField } from "material/react";
import { apiRequest, formatTime } from "../api/client";
import type { IncidentRecord, LiveSnapshot } from "../api/types";
import { useWSTopic } from "../api/ws";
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
      setSessionError(e instanceof Error ? e.message : String(e));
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
      setSessionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const detail = session.data;
  const inc = detail?.meta.incident;
  const recoveryLog = detail?.meta.recoveryLog ?? [];
  const parsedReplay = useMemo(() => parseSessionEvents(detail?.events ?? []), [detail?.events]);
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
      <TonalCard tone="low" className="w-full rounded-[24px]!">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm font-semibold text-md-on-surface">故障与恢复控制</div>
          <div className="flex flex-wrap gap-2">
            <Button variant="tonal" size="s" icon={iconHtml(RefreshCw, 15)} onClick={handleRefresh}>
              刷新
            </Button>
            <Button variant="tonal" size="s" icon={iconHtml(Wrench, 15)} onClick={() => setModal("repair")}>
              执行修复
            </Button>
            <Button variant="filled" size="s" icon={iconHtml(Play, 15)} onClick={() => setModal("resume")}>
              恢复运行
            </Button>
            <Button
              variant="filled"
              size="s"
              icon={iconHtml(RotateCcw, 15)}
              className="mtrl-danger-button"
              onClick={() => setModal("rollback")}
            >
              回滚快照
            </Button>
          </div>
        </div>
      </TonalCard>

      {notice && (
        <div className="whitespace-pre-wrap rounded-2xl bg-md-success-container p-3.5 text-xs text-md-on-success-container">
          {notice}
        </div>
      )}
      {session.error && (
        <div className="rounded-2xl bg-md-error-container p-3.5 text-xs text-md-on-error-container">
          {session.error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Left list */}
        <TonalCard tone="low" className={`${showMobileDetail ? "hidden lg:block" : "block"} w-full rounded-[24px]!`}>
          <div className="pb-2.5 text-xs font-semibold text-md-on-surface-variant">
            故障记录（{incidents.length}）
          </div>
          <div className="max-h-[calc(100dvh-18rem)] space-y-1 overflow-y-auto">
            {incidents.length === 0 ? (
              <div className="p-8 text-center text-xs text-md-on-surface-variant">暂无故障记录</div>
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
                    触发：{item.trigger} · 修复 {item.attempts?.length ?? 0} 次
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
                返回故障列表
              </Button>
            </div>
          )}

          {!inc ? (
            <TonalCard tone="low" className="w-full rounded-[24px]!">
              <div className="py-8 text-center text-xs text-md-on-surface-variant">
                选择左侧故障查看详情与 Recovery Session 回放
              </div>
            </TonalCard>
          ) : (
            <>
              <TonalCard tone="low" className="w-full rounded-[24px]!">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="break-all font-mono text-base font-bold text-md-on-surface">{inc.id}</h3>
                  <StatusBadge value={inc.status} />
                </div>
                <div className="mt-3 grid grid-cols-1 gap-2 text-xs text-md-on-surface-variant sm:grid-cols-2">
                  <div>
                    触发方式：<span className="text-md-on-surface">{inc.trigger}</span>
                  </div>
                  <div>
                    建立时间：<span className="font-mono text-md-on-surface">{formatTime(inc.createdAt)}</span>
                  </div>
                  <div className="break-all">
                    故障快照：<span className="font-mono text-md-on-surface">{inc.before || "—"}</span>
                  </div>
                  <div className="break-all">
                    解决方式：
                    <span className="text-md-on-surface">
                      {inc.resolution ? `${inc.resolution.kind} ${inc.resolution.detail}` : "尚未解决"}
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
                <TonalCard tone="low" className="w-full rounded-[24px]!">
                  <h4 className="mb-3 text-sm font-semibold text-md-on-surface">修复尝试记录</h4>
                  <div className="space-y-3">
                    {inc.attempts.map((a) => (
                      <div key={a.n} className="rounded-2xl bg-md-surface-container p-3.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-md-on-surface">
                            第 {a.n} 次修复（{a.snapshot}）
                          </span>
                          <span className="font-mono text-md-on-surface-variant">{formatTime(a.reportedAt)}</span>
                        </div>
                        <p className="mt-1.5 leading-relaxed text-md-on-surface-variant">{a.report.summary}</p>
                        {a.report.changed_files?.length > 0 && (
                          <div className="mt-1.5 break-all font-mono text-[11px] text-md-on-surface-variant">
                            改动：{a.report.changed_files.join(", ")}
                          </div>
                        )}
                        {a.check && (
                          <div className="mt-2 flex items-center gap-1.5">
                            <span className="text-md-on-surface-variant">检查：</span>
                            <StatusBadge
                              value={a.check.passed ? "completed" : "error"}
                              label={a.check.passed ? "通过" : "未通过"}
                            />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </TonalCard>
              )}

              <TonalCard tone="low" className="w-full rounded-[24px]!">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold text-md-on-surface">
                    Recovery Session 回放（{detail.events.length} 条）
                  </h4>
                  {isLiveActive && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-md-primary-container px-2.5 py-0.5 text-[11px] font-medium text-md-on-primary-container">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      实时更新中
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
                      <div className="text-xs text-md-on-surface-variant">暂无 Recovery 会话记录</div>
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

              <TonalCard tone="low" className="w-full rounded-[24px]!">
                <h4 className="mb-3 text-sm font-semibold text-md-on-surface">Recovery 日志</h4>
                <pre
                  ref={logScroll.scrollRef}
                  onScroll={logScroll.onScroll}
                  className="max-h-60 overflow-auto rounded-2xl bg-md-terminal-bg p-3.5 font-mono text-[11px] text-md-terminal-fg"
                >
                  {recoveryLog.length ? recoveryLog.join("\n") : "暂无恢复日志"}
                </pre>
              </TonalCard>
            </>
          )}
        </div>
      </div>

      <ConfirmModal
        open={modal !== null}
        title={modal === "repair" ? "启动 Recovery 修复" : modal === "resume" ? "恢复运行" : "回滚快照"}
        description={
          modal === "repair"
            ? "在维护状态下重新运行 recovery 修复；勾选强制修复可在运行中直接中止 Agent 并建立故障。"
            : modal === "resume"
              ? "在维护状态下直接恢复运行 Agent；若当前正在修复，将先发送 steer 中断 recovery，待其退出后切换为恢复运行。"
              : "将工作区与配置回滚至指定快照（留空则使用默认回滚目标）。"
        }
        danger={modal === "rollback"}
        busy={busy}
        onConfirm={executeAction}
        onCancel={() => setModal(null)}
      >
        {modal === "repair" && (
          <div className="space-y-3 text-xs">
            <TextField
              variant="filled"
              label="修复说明（可选）"
              rows={3}
              placeholder="可选：给 recovery 的修复说明..."
              value={repairNote}
              className="w-full"
              onInput={(e) => setRepairNote(e.detail.value)}
            />
            <Checkbox checked={repairForce} onChange={(e) => setRepairForce(e.detail.checked)}>
              强制修复（--force，停止运行中的 Agent 并建立故障）
            </Checkbox>
          </div>
        )}
        {modal === "rollback" && (
          <TextField
            variant="filled"
            label="目标快照引用（可选）"
            placeholder="例如 last-good 或 apply/1^"
            value={rollbackSnap}
            className="w-full"
            onInput={(e) => setRollbackSnap(e.detail.value)}
          />
        )}
      </ConfirmModal>
    </div>
  );
};
