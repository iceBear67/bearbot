import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Check, ChevronUp, Clock, Coins, Paperclip, Pencil, Search, Terminal, X } from "lucide-react";
import { apiRequest, formatMs, formatNumber, formatTime } from "../api/client";
import type { ThreadMessage, ThreadSummary, TurnMetric, UsageEvent } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { PlatformBadge } from "../components/Badges";

const THREAD_LIST_INITIAL_LIMIT = 40;
const THREAD_LIST_STEP = 40;
const MESSAGE_INITIAL_LIMIT = 20;
const MESSAGE_INCREMENTAL_LIMIT = 40;
const SEARCH_DEBOUNCE_MS = 250;

export const ThreadsPage: React.FC = () => {
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadLimit, setThreadLimit] = useState(THREAD_LIST_INITIAL_LIMIT);
  const [hasMoreThreads, setHasMoreThreads] = useState(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [unread, setUnread] = useState<Record<string, boolean>>({});
  const [threadSearch, setThreadSearch] = useState("");
  const [debouncedThreadSearch, setDebouncedThreadSearch] = useState("");
  const [msgSearch, setMsgSearch] = useState("");
  const [debouncedMsgSearch, setDebouncedMsgSearch] = useState("");
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [turns, setTurns] = useState<TurnMetric[]>([]);
  const [usages, setUsages] = useState<UsageEvent[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const pendingScrollRef = useRef<"bottom" | "preserve" | null>("bottom");
  const scrollAnchorRef = useRef({ scrollHeight: 0, scrollTop: 0 });
  const loadReqIdRef = useRef(0);
  const threadsReqIdRef = useRef(0);
  const lastSeqRef = useRef<Record<string, number>>({});

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedThreadSearch(threadSearch);
      setThreadLimit(THREAD_LIST_INITIAL_LIMIT);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [threadSearch]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedMsgSearch(msgSearch);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [msgSearch]);

  const loadThreads = useCallback(async (limit = threadLimit) => {
    const reqId = ++threadsReqIdRef.current;
    try {
      const q = debouncedThreadSearch.trim() ? `&search=${encodeURIComponent(debouncedThreadSearch.trim())}` : "";
      const res = await apiRequest<{ totalThreads?: number; threads: ThreadSummary[] }>(`/threads?limit=${limit}${q}`);
      if (reqId !== threadsReqIdRef.current) return;
      const list = res.threads ?? [];
      const seqMap: Record<string, number> = { ...lastSeqRef.current };
      for (const t of list) seqMap[t.threadId] = t.lastSeq;
      lastSeqRef.current = seqMap;
      setThreads(list);
      const total = res.totalThreads;
      setHasMoreThreads(
        debouncedThreadSearch.trim()
          ? list.length >= limit && limit < 500
          : list.length >= limit && (total === undefined || list.length < total) && limit < 500,
      );
      setSelectedId((prev) => prev ?? list[0]?.threadId ?? null);
      setError(null);
    } catch (e) {
      if (reqId !== threadsReqIdRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reqId === threadsReqIdRef.current) {
        setLoadingMoreThreads(false);
      }
    }
  }, [debouncedThreadSearch, threadLimit]);

  const handleLoadMoreThreads = () => {
    if (loadingMoreThreads || !hasMoreThreads) return;
    setLoadingMoreThreads(true);
    setThreadLimit((prev) => Math.min(500, prev + THREAD_LIST_STEP));
  };

  const loadMessages = useCallback(async (threadId: string, search = "", before?: number) => {
    const reqId = ++loadReqIdRef.current;
    if (before === undefined) {
      autoFollowRef.current = true;
      setAtBottom(true);
    } else {
      autoFollowRef.current = false;
    }
    try {
      const limit = before === undefined ? MESSAGE_INITIAL_LIMIT : MESSAGE_INCREMENTAL_LIMIT;
      const params = new URLSearchParams({ limit: String(limit) });
      if (before !== undefined) params.set("before", String(before));
      if (search.trim()) params.set("search", search.trim());
      const res = await apiRequest<{
        thread?: ThreadSummary | null;
        messages: ThreadMessage[];
        hasMore: boolean;
        turns?: TurnMetric[];
        usages?: UsageEvent[];
      }>(`/threads/${encodeURIComponent(threadId)}/messages?${params.toString()}`);
      if (reqId !== loadReqIdRef.current) return;
      if (res.thread) {
        const updated = res.thread;
        setThreads((prev) => prev.map((t) => (t.threadId === updated.threadId ? updated : t)));
      }
      if (before !== undefined) {
        const el = listRef.current;
        scrollAnchorRef.current = {
          scrollHeight: el?.scrollHeight ?? 0,
          scrollTop: el?.scrollTop ?? 0,
        };
        pendingScrollRef.current = "preserve";
        setMessages((prev) => [...res.messages, ...prev]);
      } else {
        pendingScrollRef.current = "bottom";
        setMessages(res.messages ?? []);
        setTurns(res.turns ?? []);
        setUsages(res.usages ?? []);
      }
      setHasMore(res.hasMore);
      setError(null);
    } catch (e) {
      if (reqId !== loadReqIdRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadThreads(threadLimit);
  }, [loadThreads, threadLimit]);

  useEffect(() => {
    setEditingName(false);
    if (!selectedId) return;
    setUnread((prev) => ({ ...prev, [selectedId]: false }));
    void loadMessages(selectedId, debouncedMsgSearch);
  }, [selectedId, debouncedMsgSearch, loadMessages]);

  useWSReconnect(
    useCallback(() => {
      void loadThreads(threadLimit);
      if (selectedId) void loadMessages(selectedId, debouncedMsgSearch);
    }, [loadThreads, loadMessages, selectedId, debouncedMsgSearch, threadLimit]),
  );

  const onThreadsEvent = useCallback(
    (ev: WSEvent) => {
      const data = ev.data as { kind?: string; thread?: ThreadSummary } | null;
      if (data?.kind === "thread_updated" && data.thread) {
        const updated = data.thread;
        const prevSeq = lastSeqRef.current[updated.threadId];
        const hasNewMessage = prevSeq === undefined || updated.lastSeq > prevSeq;
        lastSeqRef.current[updated.threadId] = updated.lastSeq;
        setThreads((prev) => {
          if (!hasNewMessage && prev.some((t) => t.threadId === updated.threadId)) {
            return prev.map((t) => (t.threadId === updated.threadId ? updated : t));
          }
          const rest = prev.filter((t) => t.threadId !== updated.threadId);
          return [updated, ...rest];
        });
        if (hasNewMessage && updated.threadId !== selectedId) {
          setUnread((prev) => ({ ...prev, [updated.threadId]: true }));
        }
      }
    },
    [selectedId],
  );

  const onMessageEvent = useCallback((ev: WSEvent) => {
    const data = ev.data as { kind?: string; message?: ThreadMessage } | null;
    if (data?.kind === "message" && data.message) {
      const m = data.message;
      setMessages((prev) => (prev.some((x) => x.seq === m.seq) ? prev : [...prev, m]));
    }
  }, []);

  useWSTopic("threads", onThreadsEvent);
  useWSTopic(selectedId ? `thread:${selectedId}` : null, onMessageEvent);

  const selectedThread = useMemo(() => threads.find((t) => t.threadId === selectedId) ?? null, [threads, selectedId]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = listRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const handleScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 80;
    autoFollowRef.current = nearBottom;
    setAtBottom(nearBottom);
  }, []);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (pendingScrollRef.current === "preserve") {
      const delta = Math.max(0, el.scrollHeight - scrollAnchorRef.current.scrollHeight);
      el.scrollTop = scrollAnchorRef.current.scrollTop + delta;
      pendingScrollRef.current = null;
      return;
    }
    if (pendingScrollRef.current === "bottom" || autoFollowRef.current) {
      el.scrollTop = el.scrollHeight;
      pendingScrollRef.current = null;
      setAtBottom(true);
    }
  }, [messages, selectedId]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!autoFollowRef.current || pendingScrollRef.current === "preserve") return;
      const el = listRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const metricForMessage = useCallback(
    (msg: ThreadMessage): { turn?: TurnMetric; usage?: UsageEvent } => {
      if (msg.direction !== "out") return {};
      const t = turns.find((x) => Math.abs(x.ts - msg.createdAt) < 15_000);
      const u = usages.find((x) => Math.abs(x.ts - msg.createdAt) < 15_000);
      return { turn: t, usage: u };
    },
    [turns, usages],
  );

  const handleLoadMore = async () => {
    if (!selectedId || messages.length === 0 || loadingMore) return;
    setLoadingMore(true);
    try {
      await loadMessages(selectedId, debouncedMsgSearch, messages[0].seq);
    } finally {
      setLoadingMore(false);
    }
  };

  const startRename = () => {
    if (!selectedThread) return;
    setNameDraft(selectedThread.channelName ?? "");
    setEditingName(true);
  };

  const saveRename = async () => {
    if (!selectedId || savingName) return;
    setSavingName(true);
    try {
      const nextName = nameDraft.trim() || null;
      const res = await apiRequest<{ thread: ThreadSummary | null }>(`/threads/${encodeURIComponent(selectedId)}/name`, {
        method: "PUT",
        body: { channelName: nextName },
      });
      if (res.thread) {
        const updated = res.thread;
        setThreads((prev) => prev.map((t) => (t.threadId === updated.threadId ? updated : t)));
      }
      setEditingName(false);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingName(false);
    }
  };

  return (
    <div className="flex h-[calc(100vh-7.5rem)] gap-4 overflow-hidden">
      {/* Left thread list */}
      <div className="flex w-80 shrink-0 flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 p-3 dark:border-slate-800">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={threadSearch}
              onChange={(e) => setThreadSearch(e.target.value)}
              placeholder="搜索讨论串或频道..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-950"
            />
          </div>
        </div>
        <div className="flex-1 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800/70">
          {threads.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-400">暂无讨论串记录</div>
          ) : (
            threads.map((t) => {
              const active = t.threadId === selectedId;
              const isUnread = unread[t.threadId];
              return (
                <button
                  key={t.threadId}
                  type="button"
                  onClick={() => setSelectedId(t.threadId)}
                  className={`block w-full px-3.5 py-3 text-left transition ${
                    active ? "bg-sky-50 dark:bg-sky-500/15" : "hover:bg-slate-50 dark:hover:bg-slate-800/60"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <PlatformBadge platform={t.platform} />
                      <span className="truncate text-xs font-semibold">{t.channelName || t.channelId}</span>
                    </div>
                    {isUnread && <span className="h-2 w-2 shrink-0 rounded-full bg-sky-500" />}
                  </div>
                  <div className="mt-1 truncate text-xs text-slate-600 dark:text-slate-400">
                    {t.lastSenderName ? `${t.lastSenderName}：` : ""}
                    {t.lastText || "（无文本）"}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-400">
                    <span>
                      入 {t.inboundCount} · 出 {t.outboundCount}
                      {t.trigger ? ` · ${t.trigger}` : ""}
                    </span>
                    <span className="font-mono">{formatTime(t.lastActiveAt).slice(5, 16)}</span>
                  </div>
                </button>
              );
            })
          )}
          {hasMoreThreads && (
            <div className="p-2.5 text-center">
              <button
                type="button"
                disabled={loadingMoreThreads}
                onClick={() => void handleLoadMoreThreads()}
                className="w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-600 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                {loadingMoreThreads ? "加载中..." : "加载更多讨论串"}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Right conversation stream */}
      <div className="flex min-w-0 flex-1 flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              {selectedThread && <PlatformBadge platform={selectedThread.platform} />}
              {editingName ? (
                <form
                  className="flex min-w-0 flex-1 items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveRename();
                  }}
                >
                  <input
                    type="text"
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setEditingName(false);
                    }}
                    placeholder="输入频道名称（留空恢复默认）"
                    disabled={savingName}
                    className="w-60 max-w-full rounded-lg border border-sky-400 bg-slate-50 px-2.5 py-1 text-xs outline-none dark:bg-slate-950"
                  />
                  <button
                    type="submit"
                    disabled={savingName}
                    title="保存名称"
                    className="rounded-md bg-sky-600 p-1 text-white transition hover:bg-sky-700 disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={savingName}
                    onClick={() => setEditingName(false)}
                    title="取消"
                    className="rounded-md border border-slate-200 p-1 text-slate-500 transition hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </form>
              ) : (
                <>
                  <h2 className="truncate text-sm font-semibold">{selectedThread?.channelName || selectedId || "请选择讨论串"}</h2>
                  {selectedThread?.bound && (
                    <button
                      type="button"
                      onClick={startRename}
                      title="修改频道名称"
                      className="shrink-0 rounded-md p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                  )}
                </>
              )}
            </div>
            {selectedId && selectedThread?.channelName && selectedThread.channelName !== selectedId && (
              <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">{selectedId}</div>
            )}
          </div>
          <div className="relative w-60">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={msgSearch}
              onChange={(e) => setMsgSearch(e.target.value)}
              placeholder="筛选本串消息关键字..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-950"
            />
          </div>
        </div>

        {error && <div className="bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">{error}</div>}

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={listRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto p-4">
            <div ref={contentRef} className="space-y-3">
              {hasMore && (
                <div className="text-center">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={handleLoadMore}
                    className="inline-flex items-center gap-1 rounded-full border border-slate-200 px-3 py-1 text-xs text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <ChevronUp className="h-3.5 w-3.5" />
                    {loadingMore ? "加载中..." : "向上加载更早历史"}
                  </button>
                </div>
              )}

              {messages.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-400">暂无消息</div>
              ) : (
                messages.map((m) => {
                  const isOut = m.direction === "out";
                  const { turn, usage } = metricForMessage(m);
                  return (
                    <div key={m.seq} className={`flex flex-col ${isOut ? "items-end" : "items-start"}`}>
                      <div className="mb-1 flex items-center gap-2 text-[11px] text-slate-500">
                        <span className="font-medium text-slate-700 dark:text-slate-300">{m.sender.name}</span>
                        {m.kind === "command" && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                            <Terminal className="h-3 w-3" /> 命令
                          </span>
                        )}
                        <span className="font-mono">{formatTime(m.createdAt)}</span>
                        <span className="font-mono text-slate-400">#{m.seq}</span>
                      </div>
                      <div
                        className={`max-w-[80%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                          isOut
                            ? "bg-sky-600 text-white"
                            : "border border-slate-200 bg-slate-50 text-slate-900 dark:border-slate-800 dark:bg-slate-800/70 dark:text-slate-100"
                        }`}
                      >
                        {m.text || (m.command ? `/${m.command.name} ${m.command.args}` : "（无文本）")}
                        {m.attachments.length > 0 && (
                          <div className="mt-2 space-y-1 border-t border-current/15 pt-1.5 text-xs opacity-90">
                            {m.attachments.map((att, idx) => (
                              <div key={idx} className="flex items-center gap-1.5">
                                <Paperclip className="h-3 w-3 shrink-0" />
                                <span>
                                  [{att.type}] {att.name}
                                  {att.error ? `（错误：${att.error}）` : ""}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      {(turn || usage) && (
                        <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500">
                          {turn && (
                            <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono dark:bg-slate-800">
                              <Clock className="h-3 w-3" />
                              {formatMs(turn.totalMs)}（模型 {formatMs(turn.modelMs)} / 工具 {formatMs(turn.toolMs)}）
                            </span>
                          )}
                          {usage && (
                            <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono dark:bg-slate-800">
                              <Coins className="h-3 w-3" />
                              {formatNumber(usage.totalTokens)} tok
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {!atBottom && messages.length > 0 && (
            <button
              type="button"
              onClick={() => scrollToBottom("smooth")}
              title="回到底部最新消息"
              className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white/95 px-3 py-1.5 text-xs font-medium text-slate-700 shadow-md backdrop-blur-xs transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              <span>回到底部</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
