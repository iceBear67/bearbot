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
import { Button, IconButton, Progress, TextField } from "material/react";
import { apiRequest, formatMs, formatNumber } from "../api/client";
import type { AgentStatus, LiveSnapshot } from "../api/types";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { iconHtml } from "../components/iconHtml";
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
  const ctxToneStyle: React.CSSProperties | undefined =
    ctxPercent >= 85
      ? ({ "--mtrl-sys-color-primary": "var(--mtrl-sys-color-error)" } as React.CSSProperties)
      : ctxPercent >= 65
        ? ({ "--mtrl-sys-color-primary": "var(--mtrl-sys-color-warning)" } as React.CSSProperties)
        : undefined;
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
    <div className="flex h-full min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      {/* Main session surface */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[24px] bg-md-surface-container-low">
        {/* Compact sticky top header */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-md-surface-container px-3 py-2 sm:px-4 sm:py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
            <div className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-md-surface-container-high px-2.5 py-1 text-xs font-medium text-md-on-surface sm:px-3">
              <Bot className="h-3.5 w-3.5 shrink-0 text-md-primary" />
              <span className="max-w-36 truncate font-mono sm:max-w-none">{modelText}</span>
              {live?.thinkingLevel && live.thinkingLevel !== "off" && (
                <span className="rounded-full bg-md-tertiary-container px-1.5 py-0.5 font-mono text-[10px] font-medium text-md-on-tertiary-container">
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
                className="hidden items-center gap-1 rounded-full px-2 py-1 font-mono text-[11px] text-md-on-surface-variant transition-colors hover:bg-md-surface-container-high hover:text-md-on-surface sm:inline-flex"
              >
                <span className="max-w-36 truncate">{session.data.meta.sessionId}</span>
                {copiedSessionId ? <Check className="h-3 w-3 text-md-success" /> : <Copy className="h-3 w-3 opacity-70" />}
              </button>
            )}
          </div>

          <div className="flex w-full flex-wrap items-center justify-between gap-1.5 sm:w-auto sm:justify-end sm:gap-2">
            {/* Context window meter */}
            <div
              className="flex items-center gap-2 rounded-full bg-md-surface-container-low px-3 py-1 text-[11px]"
              title="上下文窗口占用"
              style={ctxToneStyle}
            >
              <div className="w-16 sm:w-20">
                <Progress variant="linear" value={Math.min(100, Math.max(0, ctxPercent))} max={100} hideStopIndicator />
              </div>
              <span className="font-mono tabular-nums text-md-on-surface-variant">
                {live?.context?.tokens != null ? formatNumber(live.context.tokens) : "—"} /{" "}
                {live?.context?.contextWindow ? formatNumber(live.context.contextWindow) : "—"}{" "}
                <span className="opacity-75">({ctxPercent.toFixed(1)}%)</span>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              <Button variant="tonal" size="xs" icon={iconHtml(PlusCircle, 14)} onClick={() => setModal("new")}>
                新建
              </Button>
              <Button variant="tonal" size="xs" icon={iconHtml(Minimize2, 14)} onClick={() => setModal("compact")}>
                压缩
              </Button>
              <Button
                variant="tonal"
                size="xs"
                icon={iconHtml(RotateCw, 14)}
                className="mtrl-danger-button"
                onClick={() => setModal("restart")}
              >
                重启
              </Button>

              <IconButton
                variant={showInternal ? "tonal" : "standard"}
                size="xs"
                icon={iconHtml(showInternal ? Eye : EyeOff, 16)}
                ariaLabel={showInternal ? "隐藏内部与系统明细条目" : "显示内部与系统明细条目"}
                title={showInternal ? "隐藏内部与系统明细条目" : "显示内部与系统明细条目"}
                onClick={() => setShowInternal((v) => !v)}
              />

              <Button
                variant={drawerOpen ? "filled" : "tonal"}
                size="xs"
                icon={iconHtml(Terminal, 14)}
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <span className="hidden md:inline">事件流</span>
                {(live?.events.length ?? 0) > 0 ? ` (${live?.events.length})` : ""}
              </Button>
            </div>
          </div>
        </div>

        {/* Inline notifications */}
        {(actionMsg || session.error) && (
          <div className="space-y-1.5 px-4 pt-2.5">
            {actionMsg && (
              <div className="flex items-center justify-between gap-2 rounded-2xl bg-md-success-container px-3.5 py-2 text-xs text-md-on-success-container">
                <span>{actionMsg}</span>
                <IconButton
                  variant="standard"
                  size="xs"
                  icon={iconHtml(X, 14)}
                  ariaLabel="关闭提示"
                  onClick={() => setActionMsg(null)}
                />
              </div>
            )}
            {session.error && (
              <div className="flex items-center justify-between gap-2 rounded-2xl bg-md-error-container px-3.5 py-2 text-xs text-md-on-error-container">
                <span>{session.error}</span>
                <IconButton
                  variant="standard"
                  size="xs"
                  icon={iconHtml(X, 14)}
                  ariaLabel="关闭错误"
                  onClick={() => session.setError(null)}
                />
              </div>
            )}
          </div>
        )}

        {/* Main chat area + optional right telemetry drawer */}
        <div className="relative flex min-h-0 flex-1 gap-3 overflow-hidden p-0 lg:p-0">
          <div className="relative flex min-w-0 flex-1 flex-col">
            {/* Scrollable centered conversation stream */}
            <div ref={scroll.scrollRef} onScroll={scroll.onScroll} className="min-h-0 flex-1 overflow-y-auto px-3 py-5 sm:px-6">
              <div ref={scroll.contentRef} className="mx-auto max-w-3xl space-y-6 pb-8">
                {canLoadEarlier && (
                  <div className="text-center">
                    <Button
                      variant="tonal"
                      size="xs"
                      disabled={session.loadingMore}
                      loading={session.loadingMore}
                      icon={iconHtml(ChevronUp, 15)}
                      onClick={() => void session.loadEarlier()}
                    >
                      {session.loadingMore ? "加载中..." : "加载更早会话记录"}
                    </Button>
                  </div>
                )}

                {timelineItems.length === 0 && !streamingUserItem && !streamingAssistantItem ? (
                  <div className="flex flex-col items-center justify-center py-16 text-center sm:py-20">
                    <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-3xl bg-md-primary-container text-md-on-primary-container">
                      <Bot className="h-7 w-7" />
                    </div>
                    <h2 className="text-base font-semibold text-md-on-surface">Pi 主会话尚无对话记录</h2>
                    <p className="mt-1.5 max-w-md text-xs leading-relaxed text-md-on-surface-variant">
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
              <div className="absolute bottom-20 left-1/2 z-10 -translate-x-1/2">
                <Button
                  variant="elevated"
                  size="xs"
                  icon={iconHtml(ArrowDown, 15)}
                  onClick={() => scroll.scrollToBottom("smooth")}
                >
                  回到底部
                </Button>
              </div>
            )}

            {/* Bottom floating status & turn control capsule bar */}
            <div className="shrink-0 px-3 py-2.5 sm:px-4 sm:py-3">
              <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 rounded-full bg-md-surface-container-high px-4 py-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  {isLiveActive ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-md-primary" />
                  ) : (
                    <span className="h-2 w-2 shrink-0 rounded-full bg-md-success" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-md-on-surface">{liveStatusLine}</div>
                    {live?.activeThreadId && (
                      <div className="truncate font-mono text-[11px] text-md-on-surface-variant">
                        来源讨论串：{live.activeThreadId}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {isLiveActive ? (
                    <Button
                      variant="filled"
                      size="xs"
                      icon={iconHtml(Square, 12)}
                      className="mtrl-danger-button"
                      onClick={() => setModal("abort")}
                    >
                      中止回合
                    </Button>
                  ) : (
                    <Button
                      variant="text"
                      size="xs"
                      disabled={session.refreshing}
                      loading={session.refreshing}
                      icon={iconHtml(RefreshCw, 14)}
                      onClick={() => void session.syncIncremental(false, true)}
                    >
                      刷新
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Optional slide-out telemetry event drawer */}
          <TelemetryDrawer open={drawerOpen} events={live?.events ?? []} onClose={() => setDrawerOpen(false)} />
        </div>
      </div>

      {/* Image preview modal */}
      {previewImage && (
        <div
          onClick={() => setPreviewImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-md-scrim/80 p-4 backdrop-blur-xs sm:p-6"
        >
          <div className="fixed right-4 top-4">
            <IconButton
              variant="filled"
              icon={iconHtml(X, 20)}
              ariaLabel="关闭预览"
              title="关闭预览"
              onClick={() => setPreviewImage(null)}
            />
          </div>
          <div className="relative max-h-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            <img
              src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
              alt="图片预览"
              className="max-h-[85dvh] max-w-full rounded-2xl object-contain shadow-2xl"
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
          <TextField
            variant="filled"
            label="压缩附加指令（可选）"
            rows={3}
            value={compactInstructions}
            className="w-full"
            onInput={(e) => setCompactInstructions(e.detail.value)}
          />
        )}
      </ConfirmModal>
    </div>
  );
};
