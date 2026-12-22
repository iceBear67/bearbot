import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Play, RefreshCw, RotateCcw, Wrench } from "lucide-react";
import { apiRequest, formatTime } from "../api/client";
import type { IncidentRecord, LiveSnapshot } from "../api/types";
import { useWSTopic } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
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
  const parsedReplay = useMemo(
    () => parseSessionEvents(detail?.events ?? []),
    [detail?.events],
  );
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

  return (
    <div className="space-y-4">
      {/* Control bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="text-sm font-semibold">故障与恢复控制</div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 刷新
          </button>
          <button
            type="button"
            onClick={() => setModal("repair")}
            className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700"
          >
            <Wrench className="h-3.5 w-3.5" /> 执行修复
          </button>
          <button
            type="button"
            onClick={() => setModal("resume")}
            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
          >
            <Play className="h-3.5 w-3.5" /> 恢复运行
          </button>
          <button
            type="button"
            onClick={() => setModal("rollback")}
            className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700"
          >
            <RotateCcw className="h-3.5 w-3.5" /> 回滚快照
          </button>
        </div>
      </div>

      {notice && (
        <div className="whitespace-pre-wrap rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
          {notice}
        </div>
      )}
      {session.error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          {session.error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Left list */}
        <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div className="border-b border-slate-200 px-4 py-3 text-xs font-semibold text-slate-500 dark:border-slate-800">
            故障记录（{incidents.length}）
          </div>
          <div className="max-h-[calc(100vh-16rem)] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800/70">
            {incidents.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">暂无故障记录</div>
            ) : (
              incidents.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedId(item.id)}
                  className={`block w-full px-4 py-3 text-left transition ${
                    selectedId === item.id ? "bg-sky-50 dark:bg-sky-500/15" : "hover:bg-slate-50 dark:hover:bg-slate-800/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold">{item.id}</span>
                    <StatusBadge value={item.status} />
                  </div>
                  <div className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                    触发：{item.trigger} · 修复 {item.attempts?.length ?? 0} 次
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-400">{formatTime(item.createdAt)}</div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Right detail */}
        <div className="space-y-4 lg:col-span-2">
          {!inc ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-400 dark:border-slate-800 dark:bg-slate-900">
              选择左侧故障查看详情与 Recovery Session 回放
            </div>
          ) : (
            <>
              <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-mono text-base font-bold">{inc.id}</h3>
                  <StatusBadge value={inc.status} />
                </div>
                <div className="mt-3 grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                  <div>触发方式：{inc.trigger}</div>
                  <div>建立时间：{formatTime(inc.createdAt)}</div>
                  <div>故障快照：{inc.before || "—"}</div>
                  <div>解决方式：{inc.resolution ? `${inc.resolution.kind} ${inc.resolution.detail}` : "尚未解决"}</div>
                </div>
                {inc.detail && (
                  <pre className="mt-3 overflow-x-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 font-mono text-xs dark:bg-slate-950">
                    {inc.detail}
                  </pre>
                )}
              </div>

              {(inc.attempts ?? []).length > 0 && (
                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                  <h4 className="mb-3 text-sm font-semibold">修复尝试记录</h4>
                  <div className="space-y-3">
                    {inc.attempts.map((a) => (
                      <div key={a.n} className="rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-800">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold">
                            第 {a.n} 次修复（{a.snapshot}）
                          </span>
                          <span className="font-mono text-slate-400">{formatTime(a.reportedAt)}</span>
                        </div>
                        <p className="mt-1.5 text-slate-700 dark:text-slate-300">{a.report.summary}</p>
                        {a.report.changed_files?.length > 0 && (
                          <div className="mt-1 font-mono text-[11px] text-slate-500">改动：{a.report.changed_files.join(", ")}</div>
                        )}
                        {a.check && (
                          <div className="mt-1.5">
                            检查：<StatusBadge value={a.check.passed ? "completed" : "error"} label={a.check.passed ? "通过" : "未通过"} />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold">Recovery Session 回放（{detail.events.length} 条）</h4>
                  {isLiveActive && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-50 px-2.5 py-0.5 text-[11px] font-medium text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">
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
                      <div className="text-xs text-slate-400">暂无 Recovery 会话记录</div>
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
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                <h4 className="mb-3 text-sm font-semibold">Recovery 日志</h4>
                <pre
                  ref={logScroll.scrollRef}
                  onScroll={logScroll.onScroll}
                  className="max-h-60 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] text-slate-200"
                >
                  {recoveryLog.length ? recoveryLog.join("\n") : "暂无恢复日志"}
                </pre>
              </div>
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
            <textarea
              rows={3}
              value={repairNote}
              onChange={(e) => setRepairNote(e.target.value)}
              placeholder="可选：给 recovery 的修复说明..."
              className="w-full rounded-lg border border-slate-300 bg-white p-2 dark:border-slate-700 dark:bg-slate-950"
            />
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={repairForce} onChange={(e) => setRepairForce(e.target.checked)} />
              <span>强制修复（--force，停止运行中的 Agent 并建立故障）</span>
            </label>
          </div>
        )}
        {modal === "rollback" && (
          <input
            type="text"
            value={rollbackSnap}
            onChange={(e) => setRollbackSnap(e.target.value)}
            placeholder="可选快照引用，例如 last-good 或 apply/1^"
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
          />
        )}
      </ConfirmModal>
    </div>
  );
};
