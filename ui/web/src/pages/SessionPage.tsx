import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import type { AgentStatus, LiveEvent, LiveSnapshot, TurnTool } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { AssistantMessageView } from "../components/session/AssistantMessageView";
import {
  BashCardView,
  CustomMessageCard,
  InternalEntryCard,
  SessionDividerView,
  SummaryCardView,
} from "../components/session/SessionDivider";
import { TelemetryDrawer } from "../components/session/TelemetryDrawer";
import { UserMessageBubble } from "../components/session/UserMessageBubble";
import {
  parseBearbotTurn,
  parseSessionEvents,
  type AssistantStep,
  type ChatItem,
  type SessionImage,
} from "../components/session/parseSession";

interface SessionResponse {
  status: AgentStatus;
  live?: LiveSnapshot | null;
  events: Array<Record<string, unknown>>;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
  reset: boolean;
}

interface SessionState {
  status: AgentStatus;
  live: LiveSnapshot | null;
  events: Array<Record<string, unknown>>;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
}

const INITIAL_LIMIT = 20;
const INCREMENTAL_LIMIT = 40;

function appendLiveEvent(prevEvents: LiveEvent[], item: LiveEvent): LiveEvent[] {
  const last = prevEvents[prevEvents.length - 1];
  if (
    last &&
    (item.kind === "thinking" || item.kind === "text_delta") &&
    last.kind === item.kind &&
    (last.threadId ?? "") === (item.threadId ?? "")
  ) {
    return [...prevEvents.slice(0, -1), item];
  }
  return [...prevEvents.slice(-99), item];
}

function applyLiveEvent(prev: LiveSnapshot | null, item: LiveEvent): LiveSnapshot {
  const base: LiveSnapshot = prev
    ? {
        ...prev,
        turnTools: [...(prev.turnTools ?? [])],
        events: appendLiveEvent(prev.events, item),
      }
    : {
        phase: item.phase || "idle",
        provider: item.provider || "",
        modelId: item.modelId || "",
        thinkingLevel: item.thinkingLevel || "",
        turnTools: [],
        thinkingPreview: "",
        responsePreview: "",
        activeUserText: "",
        activeThreadId: item.threadId || "",
        updatedAt: item.ts || Date.now(),
        events: [item],
      };

  base.updatedAt = item.ts || Date.now();
  if (item.provider) base.provider = item.provider;
  if (item.modelId) base.modelId = item.modelId;
  if (item.thinkingLevel) base.thinkingLevel = item.thinkingLevel;
  if (item.context) base.context = item.context;
  if (item.phase) base.phase = item.phase;
  if (item.threadId) base.activeThreadId = item.threadId;

  const tools: TurnTool[] = base.turnTools ?? [];

  if (item.kind === "tool_start") {
    base.phase = "tool_running";
    const startedAt = item.ts || Date.now();
    base.activeTool = {
      toolCallId: item.toolCallId || "",
      toolName: item.toolName || "",
      argsSummary: item.argsSummary || "",
      startedAt,
    };
    const idx = item.toolCallId ? tools.findIndex((t) => t.toolCallId === item.toolCallId) : -1;
    if (idx >= 0) {
      tools[idx] = {
        ...tools[idx],
        toolName: item.toolName || tools[idx].toolName,
        argsSummary: item.argsSummary || tools[idx].argsSummary,
        startedAt,
        done: false,
      };
    } else {
      tools.push({
        toolCallId: item.toolCallId || `live-tool-${Date.now()}`,
        toolName: item.toolName || "tool",
        argsSummary: item.argsSummary || "",
        startedAt,
        done: false,
      });
      if (tools.length > 50) tools.shift();
    }
    base.turnTools = tools;
  } else if (item.kind === "tool_end") {
    if (base.activeTool && (!item.toolCallId || base.activeTool.toolCallId === item.toolCallId)) {
      base.activeTool = undefined;
    }
    let matched = false;
    for (let i = tools.length - 1; i >= 0; i--) {
      const t = tools[i];
      if ((item.toolCallId && t.toolCallId === item.toolCallId) || (!item.toolCallId && !t.done && t.toolName === item.toolName)) {
        tools[i] = {
          ...t,
          durationMs: item.durationMs,
          isError: item.isError,
          resultPreview: item.resultPreview,
          done: true,
        };
        matched = true;
        break;
      }
    }
    if (!matched && item.toolName) {
      tools.push({
        toolCallId: item.toolCallId || `live-tool-${Date.now()}`,
        toolName: item.toolName,
        argsSummary: "",
        startedAt: item.ts || Date.now(),
        durationMs: item.durationMs,
        isError: item.isError,
        resultPreview: item.resultPreview,
        done: true,
      });
    }
    base.turnTools = tools;
    base.phase = item.phase || "thinking";
  } else if (item.kind === "thinking") {
    base.phase = "thinking";
    base.thinkingPreview = item.text || "";
  } else if (item.kind === "text_delta") {
    base.phase = "responding";
    base.responsePreview = item.text || "";
  } else if (item.kind === "message") {
    if (item.role === "user") {
      base.activeUserText = item.text || "";
      base.thinkingPreview = "";
      base.responsePreview = "";
      base.activeTool = undefined;
      base.turnTools = [];
    } else if (item.role === "assistant") {
      base.responsePreview = item.text || "";
    }
  } else if (item.kind === "state" && base.phase === "idle") {
    base.activeTool = undefined;
    base.turnTools = [];
    base.thinkingPreview = "";
    base.responsePreview = "";
    base.activeUserText = "";
    base.activeThreadId = "";
  }

  return base;
}

export const SessionPage: React.FC = () => {
  const [data, setData] = useState<SessionState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<null | "new" | "abort" | "compact" | "restart">(null);
  const [compactInstructions, setCompactInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showInternal, setShowInternal] = useState(false);
  const [copiedSessionId, setCopiedSessionId] = useState(false);
  const [previewImage, setPreviewImage] = useState<SessionImage | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const preserveScrollRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const sessionIdRef = useRef("");
  const startOffsetRef = useRef(0);
  const nextOffsetRef = useRef(0);
  const initializedRef = useRef(false);
  const fullLoadInFlightRef = useRef(false);
  const epochRef = useRef(0);
  const syncIdRef = useRef(0);
  const syncInFlightRef = useRef(false);
  const syncPendingRef = useRef<{ includeLive: boolean } | null>(null);
  const syncTimerRef = useRef<number | null>(null);

  const loadFull = useCallback(async (silent = false) => {
    const epoch = ++epochRef.current;
    fullLoadInFlightRef.current = true;
    syncInFlightRef.current = false;
    syncPendingRef.current = null;
    if (!silent) setRefreshing(true);
    try {
      const res = await apiRequest<SessionResponse>(`/session?limit=${INITIAL_LIMIT}`);
      if (epoch !== epochRef.current) return;
      initializedRef.current = true;
      sessionIdRef.current = res.status.sessionId ?? "";
      startOffsetRef.current = res.startOffset;
      nextOffsetRef.current = res.nextOffset;
      autoFollowRef.current = true;
      setAtBottom(true);
      setData({
        status: res.status,
        live: res.live ?? null,
        events: res.events ?? [],
        startOffset: res.startOffset,
        nextOffset: res.nextOffset,
        hasMore: res.hasMore,
      });
      setError(null);
    } catch (e) {
      if (epoch !== epochRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (epoch === epochRef.current) {
        fullLoadInFlightRef.current = false;
        if (!silent) setRefreshing(false);
      }
    }
  }, []);

  const syncIncremental = useCallback(
    async (silent = true, includeLive = false) => {
      if (!initializedRef.current) {
        if (!fullLoadInFlightRef.current) {
          await loadFull(silent);
        }
        return;
      }
      if (syncInFlightRef.current) {
        syncPendingRef.current = {
          includeLive: Boolean(syncPendingRef.current?.includeLive || includeLive),
        };
        return;
      }

      const epoch = epochRef.current;
      const mySyncId = ++syncIdRef.current;
      const reqAfter = nextOffsetRef.current;
      const reqSessionId = sessionIdRef.current;
      syncInFlightRef.current = true;
      if (!silent) setRefreshing(true);

      try {
        const params = new URLSearchParams({
          limit: String(INCREMENTAL_LIMIT),
          after: String(reqAfter),
        });
        if (reqSessionId) params.set("sessionId", reqSessionId);
        if (!includeLive) params.set("includeLive", "0");

        const res = await apiRequest<SessionResponse>(`/session?${params.toString()}`);
        if (epoch !== epochRef.current) return;

        if (res.reset) {
          sessionIdRef.current = res.status.sessionId ?? "";
          startOffsetRef.current = res.startOffset;
          nextOffsetRef.current = res.nextOffset;
          autoFollowRef.current = true;
          setAtBottom(true);
          setData((prev) => ({
            status: res.status,
            live: res.live !== undefined ? res.live : (prev?.live ?? null),
            events: res.events ?? [],
            startOffset: res.startOffset,
            nextOffset: res.nextOffset,
            hasMore: res.hasMore,
          }));
        } else if (reqAfter === nextOffsetRef.current && reqSessionId === sessionIdRef.current) {
          sessionIdRef.current = res.status.sessionId ?? reqSessionId;
          nextOffsetRef.current = res.nextOffset;
          const incoming = res.events ?? [];
          setData((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              status: res.status,
              live: includeLive && res.live !== undefined ? res.live : prev.live,
              events: incoming.length > 0 ? [...prev.events, ...incoming] : prev.events,
              nextOffset: res.nextOffset,
            };
          });
        }
        setError(null);
      } catch (e) {
        if (epoch !== epochRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (syncIdRef.current === mySyncId) {
          syncInFlightRef.current = false;
        }
        if (!silent) setRefreshing(false);
        if (epoch === epochRef.current && syncPendingRef.current !== null) {
          const pending = syncPendingRef.current;
          syncPendingRef.current = null;
          void syncIncremental(true, pending.includeLive);
        }
      }
    },
    [loadFull],
  );

  const scheduleSync = useCallback(() => {
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
    }
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null;
      void syncIncremental(true, false);
    }, 260);
  }, [syncIncremental]);

  useEffect(() => {
    void loadFull(false);
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => {
      epochRef.current += 1;
      syncPendingRef.current = null;
      window.clearInterval(timer);
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
    };
  }, [loadFull]);

  useWSReconnect(
    useCallback(() => {
      void syncIncremental(true, true);
    }, [syncIncremental]),
  );

  const onSessionEvent = useCallback(
    (ev: WSEvent) => {
      const item = ev.data as LiveEvent | null;
      if (!item) return;
      setData((prev) => {
        if (!prev) return prev;
        return { ...prev, live: applyLiveEvent(prev.live, item) };
      });
      if (
        item.kind === "message" ||
        item.kind === "context" ||
        (item.kind === "state" && item.phase === "idle")
      ) {
        scheduleSync();
      }
    },
    [scheduleSync],
  );

  useWSTopic("session", onSessionEvent);

  useEffect(() => {
    if (!previewImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewImage]);

  const parsed = useMemo(() => parseSessionEvents(data?.events ?? []), [data?.events]);

  const visibleItems = useMemo(() => {
    if (showInternal) return parsed.items;
    return parsed.items.filter((it) => {
      if (it.kind === "internal") return false;
      if (it.kind === "custom" && !it.display) return false;
      return true;
    });
  }, [parsed.items, showInternal]);

  const live = data?.live ?? null;
  const isLiveActive = Boolean(live && live.phase && live.phase !== "idle");

  // Synthesize live streaming user bubble if not yet reflected in persisted JSONL.
  const streamingUserItem = useMemo<Extract<ChatItem, { kind: "user" }> | null>(() => {
    if (!isLiveActive || !live?.activeUserText?.trim()) return null;
    const activeTrimmed = live.activeUserText.trim();
    const probe = activeTrimmed.slice(0, 120);
    const tail = parsed.items.slice(-3);
    const alreadyPersisted = tail.some(
      (it) => it.kind === "user" && it.rawText.trim().startsWith(probe),
    );
    if (alreadyPersisted) return null;
    return {
      id: "live-user",
      kind: "user",
      timestamp: live.updatedAt,
      rawText: live.activeUserText,
      parsedTurn: parseBearbotTurn(live.activeUserText),
      images: [],
    };
  }, [isLiveActive, live, parsed.items]);

  // Synthesize live streaming assistant view during active generation.
  const streamingAssistantItem = useMemo<Extract<ChatItem, { kind: "assistant" }> | null>(() => {
    if (!isLiveActive || !live) return null;
    const steps: AssistantStep[] = [];
    if (live.thinkingPreview?.trim()) {
      steps.push({ kind: "thinking", text: live.thinkingPreview });
    }
    const turnTools = live.turnTools ?? [];
    for (const t of turnTools) {
      steps.push({
        kind: "tool",
        toolCallId: t.toolCallId,
        toolName: t.toolName,
        argsSummary: t.argsSummary,
        startedAt: t.startedAt,
        durationMs: t.durationMs,
        isError: t.isError,
        resultText: t.resultPreview,
        done: t.done,
      });
    }
    if (live.responsePreview?.trim()) {
      // Avoid flashing duplicate response if JSONL already caught up to the same final text.
      const lastItem = parsed.items[parsed.items.length - 1];
      const lastTextStep =
        lastItem?.kind === "assistant"
          ? [...lastItem.steps].reverse().find((s): s is Extract<AssistantStep, { kind: "text" }> => s.kind === "text")
          : undefined;
      const duplicated =
        lastTextStep &&
        lastTextStep.text.trim() === live.responsePreview.trim() &&
        !live.activeTool;
      if (!duplicated) {
        steps.push({ kind: "text", text: live.responsePreview });
      }
    }
    return {
      id: "live-assistant",
      kind: "assistant",
      provider: live.provider || undefined,
      model: live.modelId || undefined,
      steps,
    };
  }, [isLiveActive, live, parsed.items]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 80;
    autoFollowRef.current = nearBottom;
    setAtBottom(nearBottom);
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (preserveScrollRef.current) {
      const delta = Math.max(0, el.scrollHeight - preserveScrollRef.current.scrollHeight);
      el.scrollTop = preserveScrollRef.current.scrollTop + delta;
      preserveScrollRef.current = null;
      return;
    }
    if (!autoFollowRef.current) return;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
  }, [
    visibleItems,
    streamingUserItem,
    streamingAssistantItem,
    live?.updatedAt,
  ]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!autoFollowRef.current || preserveScrollRef.current !== null) return;
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const handleLoadEarlier = async () => {
    const reqBefore = startOffsetRef.current;
    if (!data?.hasMore || loadingMore || reqBefore <= 0) return;
    const epoch = epochRef.current;
    const reqSessionId = sessionIdRef.current;
    setLoadingMore(true);
    autoFollowRef.current = false;
    try {
      const params = new URLSearchParams({
        limit: String(INITIAL_LIMIT),
        before: String(reqBefore),
        includeLive: "0",
      });
      if (reqSessionId) params.set("sessionId", reqSessionId);

      const res = await apiRequest<SessionResponse>(`/session?${params.toString()}`);
      if (epoch !== epochRef.current) return;

      if (res.reset) {
        epochRef.current += 1;
        syncInFlightRef.current = false;
        syncPendingRef.current = null;
        sessionIdRef.current = res.status.sessionId ?? "";
        startOffsetRef.current = res.startOffset;
        nextOffsetRef.current = res.nextOffset;
        autoFollowRef.current = true;
        setAtBottom(true);
        setData((prev) => ({
          status: res.status,
          live: res.live !== undefined ? res.live : (prev?.live ?? null),
          events: res.events ?? [],
          startOffset: res.startOffset,
          nextOffset: res.nextOffset,
          hasMore: res.hasMore,
        }));
      } else if (reqBefore === startOffsetRef.current && reqSessionId === sessionIdRef.current) {
        startOffsetRef.current = res.startOffset;
        const older = res.events ?? [];
        const el = scrollRef.current;
        if (el) {
          preserveScrollRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
        }
        setData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            status: res.status,
            events: older.length > 0 ? [...older, ...prev.events] : prev.events,
            startOffset: res.startOffset,
            hasMore: res.hasMore,
          };
        });
      }
      setError(null);
    } catch (e) {
      if (epoch !== epochRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleCopySessionId = async () => {
    const sid = data?.status.sessionId;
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
    setError(null);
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
        autoFollowRef.current = true;
        void loadFull(true);
      } else {
        void syncIncremental(true, true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const ctxPercent = live?.context?.percent ?? 0;
  const activeToolElapsed = live?.activeTool ? Math.max(0, nowMs - live.activeTool.startedAt) : 0;
  const canLoadEarlier = Boolean(data?.hasMore);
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
          {data?.status.sessionId && (
            <button
              type="button"
              onClick={() => void handleCopySessionId()}
              title={`点击复制完整 Session ID：${data.status.sessionId}`}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 font-mono text-[11px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <span className="max-w-36 truncate">{data.status.sessionId}</span>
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
      {(actionMsg || error) && (
        <div className="space-y-1.5 border-b border-slate-200 px-4 py-2 dark:border-slate-800">
          {actionMsg && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
              <span>{actionMsg}</span>
              <button type="button" onClick={() => setActionMsg(null)} className="opacity-70 hover:opacity-100">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {error && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
              <span>{error}</span>
              <button type="button" onClick={() => setError(null)} className="opacity-70 hover:opacity-100">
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
          <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
            <div ref={contentRef} className="mx-auto max-w-3xl space-y-6 pb-8">
              {canLoadEarlier && (
                <div className="text-center">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void handleLoadEarlier()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-600 shadow-2xs transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <ChevronUp className="h-3.5 w-3.5" />
                    <span>{loadingMore ? "加载中..." : "加载更早会话记录"}</span>
                  </button>
                </div>
              )}

              {visibleItems.length === 0 && !streamingUserItem && !streamingAssistantItem ? (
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
                <>
                  {visibleItems.map((item) => {
                    switch (item.kind) {
                      case "user":
                        return <UserMessageBubble key={item.id} item={item} onPreviewImage={setPreviewImage} />;
                      case "assistant":
                        return (
                          <AssistantMessageView
                            key={item.id}
                            item={item}
                            nowMs={nowMs}
                            onPreviewImage={setPreviewImage}
                          />
                        );
                      case "divider":
                        return <SessionDividerView key={item.id} item={item} />;
                      case "summary":
                        return <SummaryCardView key={item.id} item={item} />;
                      case "bash":
                        return <BashCardView key={item.id} item={item} />;
                      case "custom":
                        return <CustomMessageCard key={item.id} item={item} onPreviewImage={setPreviewImage} />;
                      case "internal":
                        return <InternalEntryCard key={item.id} item={item} />;
                    }
                  })}

                  {streamingUserItem && (
                    <UserMessageBubble item={streamingUserItem} streaming onPreviewImage={setPreviewImage} />
                  )}

                  {streamingAssistantItem && (
                    <AssistantMessageView
                      item={streamingAssistantItem}
                      nowMs={nowMs}
                      streaming
                      streamingPhase={live?.phase}
                      onPreviewImage={setPreviewImage}
                    />
                  )}
                </>
              )}
            </div>
          </div>

          {/* Floating jump-to-bottom button */}
          {!atBottom && (
            <button
              type="button"
              onClick={() => scrollToBottom("smooth")}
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
                    disabled={refreshing}
                    onClick={() => void syncIncremental(false, true)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 px-3 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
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
