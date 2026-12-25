import React, { useEffect, useMemo, useState } from "react";
import {
  Bot,
  ChevronUp,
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
import { AlertBanner } from "../components/AlertBanner";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { safeImageDataUrl } from "../components/ImageThumbnailList";
import { iconHtml } from "../components/iconHtml";
import { ScrollToBottomButton } from "../components/ScrollToBottomButton";
import { SessionTimeline } from "../components/session/SessionTimeline";
import { TelemetryDrawer } from "../components/session/TelemetryDrawer";
import { buildStreamingItems } from "../components/session/liveState";
import { parseSessionEvents, type SessionImage } from "../components/session/parseSession";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { useJsonlLiveSession } from "../components/session/useJsonlLiveSession";
import { useNowTick } from "../components/session/useNowTick";
import { errMsg } from "../hooks/errMsg";
import { useI18n, type MessageKey } from "../i18n";

const SESSION_MODAL_KEYS: Record<"new" | "abort" | "compact" | "restart", { title: MessageKey; description: MessageKey }> = {
  new: { title: "session.modal.new.title", description: "session.modal.new.desc" },
  abort: { title: "session.modal.abort.title", description: "session.modal.abort.desc" },
  compact: { title: "session.modal.compact.title", description: "session.modal.compact.desc" },
  restart: { title: "session.modal.restart.title", description: "session.modal.restart.desc" },
};

interface SessionResponse {
  status: AgentStatus;
  live?: LiveSnapshot | null;
  events: Array<Record<string, unknown>>;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
  reset: boolean;
}

const INITIAL_LIMIT = 40;
const EARLIER_LIMIT = 80;
const INCREMENTAL_LIMIT = 80;

export const SessionPage: React.FC = () => {
  const { t, locale } = useI18n();
  const nowMs = useNowTick(500);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [modal, setModal] = useState<null | "new" | "abort" | "compact" | "restart">(null);
  const [compactInstructions, setCompactInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showInternal, setShowInternal] = useState(false);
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
    earlierLimit: EARLIER_LIMIT,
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

  const parsed = useMemo(() => parseSessionEvents(session.data?.events ?? []), [session.data?.events, locale]);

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
      session.setError(errMsg(e));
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
  const modelText = live?.provider ? `${live.provider}/${live.modelId}` : live?.modelId || t("session.noModel");

  const liveStatusLine = useMemo(() => {
    if (!live || live.phase === "idle") return t("session.idle");
    if (live.phase === "tool_running") {
      return live.activeTool
        ? t("session.runningTool", { name: live.activeTool.toolName, ms: formatMs(activeToolElapsed) })
        : t("session.runningToolNoName");
    }
    if (live.phase === "responding") return t("session.responding");
    if (live.phase === "compacting") return t("session.compacting");
    return t("session.thinking");
  }, [live, activeToolElapsed, t]);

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
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <Button variant="tonal" size="xs" icon={iconHtml(PlusCircle, 14)} onClick={() => setModal("new")}>
              {t("session.new")}
            </Button>
            <Button variant="tonal" size="xs" icon={iconHtml(Minimize2, 14)} onClick={() => setModal("compact")}>
              {t("session.compact")}
            </Button>
            <Button
              variant="tonal"
              size="xs"
              icon={iconHtml(RotateCw, 14)}
              className="mtrl-danger-button"
              onClick={() => setModal("restart")}
            >
              {t("session.restart")}
            </Button>

            <Button
              variant={drawerOpen ? "filled" : "tonal"}
              size="xs"
              icon={iconHtml(Terminal, 14)}
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <span className="hidden md:inline">{t("session.events")}</span>
              {(live?.events.length ?? 0) > 0 ? ` (${live?.events.length})` : ""}
            </Button>
          </div>
        </div>

        {/* Inline notifications */}
        {(actionMsg || session.error) && (
          <div className="space-y-1.5 px-4 pt-2.5">
            {actionMsg && (
              <AlertBanner tone="success" className="px-3.5 py-2" dismissLabel={t("session.dismissNotice")} onDismiss={() => setActionMsg(null)}>
                {actionMsg}
              </AlertBanner>
            )}
            {session.error && (
              <AlertBanner className="px-3.5 py-2" dismissLabel={t("session.dismissError")} onDismiss={() => session.setError(null)}>
                {session.error}
              </AlertBanner>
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
                      {session.loadingMore ? t("common.loading") : t("session.loadEarlier")}
                    </Button>
                  </div>
                )}

                {timelineItems.length === 0 && !streamingUserItem && !streamingAssistantItem ? (
                  <div className="flex flex-col items-center justify-center py-16 text-center sm:py-20">
                    <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-3xl bg-md-primary-container text-md-on-primary-container">
                      <Bot className="h-7 w-7" />
                    </div>
                    <h2 className="text-base font-semibold text-md-on-surface">{t("session.emptyTitle")}</h2>
                    <p className="mt-1.5 max-w-md text-xs leading-relaxed text-md-on-surface-variant">
                      {t("session.emptyDesc")}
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
            <ScrollToBottomButton
              visible={!scroll.atBottom}
              bottomClass="bottom-20"
              onClick={() => scroll.scrollToBottom("smooth")}
            />

            {/* Bottom floating status & turn control capsule bar */}
            <div className="shrink-0 px-3 py-2.5 sm:px-4 sm:py-3">
              <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[24px] bg-md-surface-container-high px-4 py-2 sm:rounded-full">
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
                        {t("session.sourceThread", { id: live.activeThreadId })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {/* Context window meter */}
                  <div
                    className="flex items-center gap-2 rounded-full bg-md-surface-container-low px-2.5 py-1 text-[11px]"
                    title={t("session.contextWindow")}
                    style={ctxToneStyle}
                  >
                    <div className="w-14 sm:w-16">
                      <Progress variant="linear" value={Math.min(100, Math.max(0, ctxPercent))} max={100} hideStopIndicator />
                    </div>
                    <span className="font-mono tabular-nums text-md-on-surface-variant">
                      {live?.context?.tokens != null ? formatNumber(live.context.tokens) : "—"} /{" "}
                      {live?.context?.contextWindow ? formatNumber(live.context.contextWindow) : "—"}{" "}
                      <span className="opacity-75">({ctxPercent.toFixed(1)}%)</span>
                    </span>
                  </div>

                  <IconButton
                    variant={showInternal ? "tonal" : "standard"}
                    size="xs"
                    icon={iconHtml(showInternal ? Eye : EyeOff, 16)}
                    ariaLabel={showInternal ? t("session.hideInternal") : t("session.showInternal")}
                    title={showInternal ? t("session.hideInternal") : t("session.showInternal")}
                    onClick={() => setShowInternal((v) => !v)}
                  />

                  {isLiveActive ? (
                    <Button
                      variant="filled"
                      size="xs"
                      icon={iconHtml(Square, 12)}
                      className="mtrl-danger-button"
                      onClick={() => setModal("abort")}
                    >
                      {t("session.abort")}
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
                      {t("common.refresh")}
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
      {(() => {
        const previewSrc = previewImage ? safeImageDataUrl(previewImage.mimeType, previewImage.data) : null;
        if (!previewSrc) return null;
        return (
          <div
            onClick={() => setPreviewImage(null)}
            className="fixed inset-0 z-50 flex items-center justify-center bg-md-scrim/80 p-4 backdrop-blur-xs sm:p-6"
          >
            <div className="fixed right-4 top-4">
              <IconButton
                variant="filled"
                icon={iconHtml(X, 20)}
                ariaLabel={t("session.closePreview")}
                title={t("session.closePreview")}
                onClick={() => setPreviewImage(null)}
              />
            </div>
            <div className="relative max-h-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
              <img
                src={previewSrc}
                alt={t("session.imagePreview")}
                className="max-h-[85dvh] max-w-full rounded-2xl object-contain shadow-2xl"
              />
            </div>
          </div>
        );
      })()}

      {/* Session control confirm modal */}
      <ConfirmModal
        open={modal !== null}
        title={modal ? t(SESSION_MODAL_KEYS[modal].title) : ""}
        description={modal ? t(SESSION_MODAL_KEYS[modal].description) : ""}
        danger={modal === "abort" || modal === "restart"}
        busy={busy}
        onConfirm={runAction}
        onCancel={() => setModal(null)}
      >
        {modal === "compact" && (
          <TextField
            variant="filled"
            label={t("session.compactInstructions")}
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
