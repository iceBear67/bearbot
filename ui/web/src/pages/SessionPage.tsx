import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  Bot,
  Check,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Minimize2,
  PlusCircle,
  RefreshCw,
  RotateCw,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { apiRequest, formatMs, formatNumber } from "../api/client";
import type { AgentStatus, LiveSnapshot } from "../api/types";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { SessionTimeline } from "../components/session/SessionTimeline";
import { TelemetryDrawer } from "../components/session/TelemetryDrawer";
import { buildStreamingItems } from "../components/session/liveState";
import { parseSessionEvents, type SessionImage } from "../components/session/parseSession";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { useJsonlLiveSession } from "../components/session/useJsonlLiveSession";
import { useNowTick } from "../components/session/useNowTick";

interface SessionResponse {
  status: AgentStatus;
  live?: LiveSnapshot | null;
  events: Array<Record<string, unknown>>;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
  reset: boolean;
}

const INITIAL_LIMIT = 20;
const INCREMENTAL_LIMIT = 40;

export const SessionPage: React.FC = () => {
  const nowMs = useNowTick(500);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [modal, setModal] = useState<null | "new" | "abort" | "compact" | "restart">(null);
  const [compactInstructions, setCompactInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showInternal, setShowInternal] = useState(false);
  const [copiedSessionId, setCopiedSessionId] = useState(false);
  const [previewImage, setPreviewImage] = useState<SessionImage | null>(null);

  const session = useJsonlLiveSession<SessionResponse, AgentStatus>({
    targetKey: "main",
    buildUrl: (_key, params) => `/session?${params.toString()}`,
    parseResponse: (res) => ({
      events: res.events ?? [],
      live: res.live,
      startOffset: res.startOffset,
      nextOffset: res.nextOffset,
      hasMore: res.hasMore,
      reset: res.reset,
      sessionId: res.status.sessionId ?? "",
      meta: res.status,
    }),
    wsTopic: "session",
    initialLimit: INITIAL_LIMIT,
    incrementalLimit: INCREMENTAL_LIMIT,
    onResetScroll: () => scroll.enableAutoFollow(),
    onStartLoadEarlier: () => scroll.disableAutoFollow(),
    onBeforePrepend: () => scroll.captureScrollPosition(),
  });

  useEffect(() => {
    if (!previewImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewImage]);

  const parsed = useMemo(() => parseSessionEvents(session.data?.events ?? []), [session.data?.events]);

  const visibleItems = useMemo(() => {
    if (showInternal) return parsed.items;
    return parsed.items.filter((it) => {
      if (it.kind === "internal") return false;
      if (it.kind === "custom" && !it.display) return false;
      return true;
    });
  }, [parsed.items, showInternal]);

  const live = session.data?.live ?? null;
  const { items: timelineItems, isLiveActive, streamingUserItem, streamingAssistantItem } = useMemo(
    () => buildStreamingItems(live, visibleItems, "live"),
    [live, visibleItems],
  );

  const scroll = useAutoFollowScroll<HTMLDivElement>({
    threshold: 80,
    deps: [timelineItems, streamingUserItem, streamingAssistantItem, live?.updatedAt],
  });

  const handleCopySessionId = async () => {
    const sid = session.data?.meta.sessionId;
    if (!sid) return;
    try {
      await navigator.clipboard.writeText(sid);
      setCopiedSessionId(true);
      window.setTimeout(() => setCopiedSessionId(false), 1500);
    } catch {
      // ignore
    }
  };

  const runAction = async () => {
    if (!modal) return;
    setBusy(true);
    session.setError(null);
    setActionMsg(null);
    try {
      let res: { text: string };
      if (modal === "restart") {
        res = await apiRequest<{ text: string }>("/agent/restart", { method: "POST" });
      } else {
        res = await apiRequest<{ text: string }>("/session/action", {
          method: "POST",
          body: { action: modal, instructions: modal === "compact" ? compactInstructions : "" },
        });
      }
      setActionMsg(res.text);
      setModal(null);
      setCompactInstructions("");
      if (modal === "new") {
        scroll.enableAutoFollow();
        void session.loadFull(true);
      } else {
        void session.syncIncremental(true, true);
      }
    } catch (e) {
      session.setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const ctxPercent = live?.context?.percent ?? 0;
  const activeToolElapsed = live?.activeTool ? Math.max(0, nowMs - live.activeTool.startedAt) : 0;
  const canLoadEarlier = Boolean(session.data?.hasMore);
  const modelText = live?.provider ? `${live.provider}/${live.modelId}` : live?.modelId || "未选择模型";

  const liveStatusLine = useMemo(() => {
    if (!live || live.phase === "idle") return "主会话空闲 · 等待来自 IM 频道或控制台的新消息";
    if (live.phase === "tool_running") {
      return live.activeTool
        ? `正在执行工具 ${live.activeTool.toolName} · ${formatMs(activeToolElapsed)}`
        : "正在执行工具...";
    }
    if (live.phase === "responding") return "正在生成回复...";
    if (live.phase === "compacting") return "正在压缩会话上下文...";
    return "正在思考...";
  }, [live, activeToolElapsed]);

  return (
    <div className="flex h-[calc(100vh-7.5rem)] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs dark:border-slate-800 dark:bg-slate-900">
      {/* Compact sticky top header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white/95 px-4 py-2.5 backdrop-blur-xs dark:border-slate-800 dark:bg-slate-900/95">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-800 dark:bg-slate-800 dark:text-slate-100">
            <Bot className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
            <span className="truncate font-mono">{modelText}</span>
            {live?.thinkingLevel && live.thinkingLevel !== "off" && (
              <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-violet-700 dark:text-violet-300">
                {live.thinkingLevel}
              </span>
            )}
          </div>
          <StatusBadge value={live?.phase || "idle"} />
          {session.data?.meta.sessionId && (
            <button
              type="button"
              onClick={() => void handleCopySessionId()}
              title={`点击复制完整 Session ID：${session.data.meta.sessionId}`}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 font-mono text-[11px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <span className="max-w-36 truncate">{session.data.meta.sessionId}</span>
              {copiedSessionId ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3 opacity-70" />}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Compact context window meter */}
          <div
            className="hidden items-center gap-2 rounded-lg border border-slate-200/80 bg-slate-50/70 px-2.5 py-1 text-[11px] sm:flex dark:border-slate-800 dark:bg-slate-950/60"
            title="上下文窗口占用"
          >
            <div className="h-1.5 w-20 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  ctxPercent >= 85 ? "bg-rose-500" : ctxPercent >= 65 ? "bg-amber-500" : "bg-sky-500"
                }`}
                style={{ width: `${Math.min(100, Math.max(0, ctxPercent))}%` }}
              />
            </div>
            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
              {live?.context?.tokens != null ? formatNumber(live.context.tokens) : "—"} /{" "}
              {live?.context?.contextWindow ? formatNumber(live.context.contextWindow) : "—"}{" "}
              <span className="text-slate-400">({ctxPercent.toFixed(1)}%)</span>
            </span>
          </div>

          <button
            type="button"
            onClick={() => setModal("new")}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <PlusCircle className="h-3.5 w-3.5" />
            <span>新建</span>
          </button>
          <button
            type="button"
            onClick={() => setModal("compact")}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Minimize2 className="h-3.5 w-3.5" />
            <span>压缩</span>
          </button>
          <button
            type="button"
            onClick={() => setModal("restart")}
            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50/70 px-2.5 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-100 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
          >
            <RotateCw className="h-3.5 w-3.5" />
            <span>重启</span>
          </button>

          <button
            type="button"
            onClick={() => setShowInternal((v) => !v)}
            title={showInternal ? "隐藏内部与系统明细条目" : "显示内部与系统明细条目"}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-xs transition ${
              showInternal
                ? "border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-300"
                : "border-slate-200 text-slate-500 hover:bg-slate-50 hover:text-slate-800 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
            }`}
          >
            {showInternal ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={() => setDrawerOpen((v) => !v)}
            title="切换实时遥测事件流抽屉"
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
              drawerOpen
                ? "border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-300"
                : "border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            }`}
          >
            <Terminal className="h-3.5 w-3.5" />
            <span className="hidden md:inline">事件流</span>
            {(live?.events.length ?? 0) > 0 && (
              <span className="rounded-full bg-slate-200/80 px-1.5 font-mono text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                {live?.events.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Inline notifications */}
      {(actionMsg || session.error) && (
        <div className="space-y-1.5 border-b border-slate-200 px-4 py-2 dark:border-slate-800">
          {actionMsg && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
              <span>{actionMsg}</span>
              <button type="button" onClick={() => setActionMsg(null)} className="opacity-70 hover:opacity-100">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {session.error && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
              <span>{session.error}</span>
              <button type="button" onClick={() => session.setError(null)} className="opacity-70 hover:opacity-100">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main chat area + optional right telemetry drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="relative flex min-w-0 flex-1 flex-col bg-slate-50/40 dark:bg-slate-950/40">
          {/* Scrollable centered conversation stream */}
          <div ref={scroll.scrollRef} onScroll={scroll.onScroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
            <div ref={scroll.contentRef} className="mx-auto max-w-3xl space-y-6 pb-8">
              {canLoadEarlier && (
                <div className="text-center">
                  <button
                    type="button"
                    disabled={session.loadingMore}
                    onClick={() => void session.loadEarlier()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-600 shadow-2xs transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <ChevronUp className="h-3.5 w-3.5" />
                    <span>{session.loadingMore ? "加载中..." : "加载更早会话记录"}</span>
                  </button>
                </div>
              )}

              {timelineItems.length === 0 && !streamingUserItem && !streamingAssistantItem ? (
                <div className="flex flex-col items-center justify-center py-20 text-center">
                  <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-200 bg-white text-sky-600 shadow-xs dark:border-slate-800 dark:bg-slate-900 dark:text-sky-400">
                    <Bot className="h-6 w-6" />
                  </div>
                  <h2 className="text-base font-semibold text-slate-800 dark:text-slate-100">Pi 主会话尚无对话记录</h2>
                  <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    来自 Telegram、QQ、Slack 或终端控制台的消息进入主会话后，思考过程、工具调用与 Markdown 回复将在此处实时流式呈现。
                  </p>
                </div>
              ) : (
                <SessionTimeline
                  items={timelineItems}
                  nowMs={nowMs}
                  streamingUserItem={streamingUserItem}
                  streamingAssistantItem={streamingAssistantItem}
                  streamingPhase={live?.phase}
                  onPreviewImage={setPreviewImage}
                />
              )}
            </div>
          </div>

          {/* Floating jump-to-bottom button */}
          {!scroll.atBottom && (
            <button
              type="button"
              onClick={() => scroll.scrollToBottom("smooth")}
              title="回到底部最新消息"
              className="absolute bottom-20 left-1/2 z-10 -translate-x-1/2 inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white/95 px-3 py-1.5 text-xs font-medium text-slate-700 shadow-md backdrop-blur-xs transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              <span>回到底部</span>
            </button>
          )}

          {/* Bottom floating status & turn control capsule bar */}
          <div className="shrink-0 border-t border-slate-200/70 bg-gradient-to-t from-white via-white/95 to-white/70 px-4 py-3 dark:border-slate-800/80 dark:from-slate-900 dark:via-slate-900/95 dark:to-slate-900/70">
            <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 shadow-xs dark:border-slate-700/80 dark:bg-slate-950/90">
              <div className="flex min-w-0 items-center gap-2.5">
                {isLiveActive ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-500" />
                ) : (
                  <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                )}
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-slate-700 dark:text-slate-200">{liveStatusLine}</div>
                  {live?.activeThreadId && (
                    <div className="truncate font-mono text-[11px] text-slate-400">
                      来源讨论串：{live.activeThreadId}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {isLiveActive ? (
                  <button
                    type="button"
                    onClick={() => setModal("abort")}
                    title="中止当前回合"
                    className="inline-flex items-center gap-1.5 rounded-full bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-rose-700"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    <span>中止回合</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={session.refreshing}
                    onClick={() => void session.syncIncremental(false, true)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 px-3 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${session.refreshing ? "animate-spin" : ""}`} />
                    <span>刷新</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Optional slide-out telemetry event drawer */}
        <TelemetryDrawer open={drawerOpen} events={live?.events ?? []} onClose={() => setDrawerOpen(false)} />
      </div>

      {/* Image preview modal */}
      {previewImage && (
        <div
          onClick={() => setPreviewImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6 backdrop-blur-xs"
        >
          <div className="relative max-h-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setPreviewImage(null)}
              className="absolute -right-3 -top-3 rounded-full bg-slate-900 p-1.5 text-white shadow-md hover:bg-slate-700"
              title="关闭预览"
            >
              <X className="h-4 w-4" />
            </button>
            <img
              src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
              alt="图片预览"
              className="max-h-[85vh] max-w-full rounded-xl object-contain shadow-2xl"
            />
          </div>
        </div>
      )}

      {/* Session control confirm modal */}
      <ConfirmModal
        open={modal !== null}
        title={
          modal === "new"
            ? "新建主会话"
            : modal === "abort"
              ? "中止当前回合"
              : modal === "compact"
                ? "压缩当前会话"
                : "重启 Agent 进程"
        }
        description={
          modal === "new"
            ? "将为 Agent 分配全新的 Session ID 并清空当前上下文。"
            : modal === "abort"
              ? "将向 pi 发送中止请求以停止当前正在执行的回合。"
              : modal === "compact"
                ? "将压缩历史上下文为摘要以释放上下文窗口。"
                : "等待当前回合结束后重启主 Agent 进程。"
        }
        danger={modal === "abort" || modal === "restart"}
        busy={busy}
        onConfirm={runAction}
        onCancel={() => setModal(null)}
      >
        {modal === "compact" && (
          <textarea
            rows={3}
            value={compactInstructions}
            onChange={(e) => setCompactInstructions(e.target.value)}
            placeholder="可选：压缩附加指令"
            className="w-full rounded-lg border border-slate-300 bg-white p-2 text-xs outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-950"
          />
        )}
      </ConfirmModal>
    </div>
  );
};
