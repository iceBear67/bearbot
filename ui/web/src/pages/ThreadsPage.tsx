import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, Check, ChevronUp, Clock, Coins, Paperclip, Pencil, Search as SearchIcon, Terminal, X } from "lucide-react";
import { Button, IconButton, TextField } from "material/react";
import { apiRequest, formatMs, formatNumber, formatTime } from "../api/client";
import type { ThreadMessage, ThreadSummary, TurnMetric, UsageEvent } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { PlatformBadge } from "../components/Badges";
import { iconHtml } from "../components/iconHtml";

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
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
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

  const loadThreads = useCallback(
    async (limit = threadLimit) => {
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
    },
    [debouncedThreadSearch, threadLimit],
  );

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
  }, [messages, selectedId, mobileView]);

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
      const res = await apiRequest<{ thread: ThreadSummary | null }>(
        `/threads/${encodeURIComponent(selectedId)}/name`,
        {
          method: "PUT",
          body: { channelName: nextName },
        },
      );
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

  const showMobileDetail = mobileView === "detail" && selectedId !== null;

  return (
    <div className="flex h-full min-h-0 flex-1 gap-4 overflow-hidden">
      {/* Left thread list */}
      <div
        className={`${
          showMobileDetail ? "hidden lg:flex" : "flex"
        } w-full shrink-0 flex-col overflow-hidden rounded-[24px] bg-md-surface-container-low lg:w-80 xl:w-88`}
      >
        <div className="px-3 pt-3 pb-2">
          <div className="flex h-10 w-full min-w-0 items-center gap-2 rounded-full bg-md-surface-container-high px-3.5 transition-colors focus-within:ring-2 focus-within:ring-md-primary/40">
            <SearchIcon className="h-4 w-4 shrink-0 text-md-on-surface-variant" />
            <input
              type="text"
              value={threadSearch}
              onChange={(e) => setThreadSearch(e.target.value)}
              placeholder="搜索讨论串或频道..."
              aria-label="搜索讨论串或频道"
              className="min-w-0 flex-1 bg-transparent text-xs text-md-on-surface placeholder:text-md-on-surface-variant focus:outline-none"
            />
            {threadSearch && (
              <button
                type="button"
                onClick={() => setThreadSearch("")}
                aria-label="清空搜索"
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-md-on-surface-variant hover:bg-md-surface-container-highest hover:text-md-on-surface"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
        <div className="flex-1 space-y-1.5 overflow-y-auto px-3 pb-3">
          {threads.length === 0 ? (
            <div className="p-8 text-center text-xs text-md-on-surface-variant">暂无讨论串记录</div>
          ) : (
            threads.map((t) => {
              const active = t.threadId === selectedId;
              const isUnread = unread[t.threadId];
              return (
                <button
                  key={t.threadId}
                  type="button"
                  onClick={() => {
                    setSelectedId(t.threadId);
                    setMobileView("detail");
                  }}
                  className={`block w-full rounded-2xl px-3.5 py-3 text-left transition-colors ${
                    active
                      ? "bg-md-secondary-container text-md-on-secondary-container"
                      : "text-md-on-surface hover:bg-md-surface-container"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <PlatformBadge platform={t.platform} />
                      <span className="truncate text-xs font-semibold">{t.channelName || t.channelId}</span>
                    </div>
                    {isUnread && <span className="h-2 w-2 shrink-0 rounded-full bg-md-primary" />}
                  </div>
                  <div className="mt-1.5 truncate text-xs opacity-80">
                    {t.lastSenderName ? `${t.lastSenderName}：` : ""}
                    {t.lastText || "（无文本）"}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] opacity-65">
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
            <div className="p-2 text-center">
              <Button
                variant="tonal"
                size="xs"
                disabled={loadingMoreThreads}
                loading={loadingMoreThreads}
                onClick={() => void handleLoadMoreThreads()}
                className="w-full"
              >
                {loadingMoreThreads ? "加载中..." : "加载更多讨论串"}
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* Right conversation stream */}
      <div
        className={`${
          showMobileDetail ? "flex" : "hidden lg:flex"
        } min-w-0 flex-1 flex-col overflow-hidden rounded-[24px] bg-md-surface-container-low`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5 bg-md-surface-container px-3 py-2.5 sm:px-4 sm:py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="lg:hidden">
              <IconButton
                variant="standard"
                size="s"
                icon={iconHtml(ArrowLeft, 18)}
                ariaLabel="返回讨论串列表"
                onClick={() => setMobileView("list")}
              />
            </span>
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
                    <TextField
                      variant="filled"
                      density="compact"
                      placeholder="输入频道名称（留空恢复默认）"
                      value={nameDraft}
                      disabled={savingName}
                      className="w-full max-w-60"
                      onInput={(e) => setNameDraft(e.detail.value)}
                    />
                    <IconButton
                      variant="filled"
                      size="xs"
                      type="submit"
                      disabled={savingName}
                      icon={iconHtml(Check, 16)}
                      ariaLabel="保存名称"
                      title="保存名称"
                    />
                    <IconButton
                      variant="standard"
                      size="xs"
                      disabled={savingName}
                      icon={iconHtml(X, 16)}
                      ariaLabel="取消"
                      title="取消"
                      onClick={() => setEditingName(false)}
                    />
                  </form>
                ) : (
                  <>
                    <h2 className="truncate text-sm font-semibold text-md-on-surface">
                      {selectedThread?.channelName || selectedId || "请选择讨论串"}
                    </h2>
                    {selectedThread?.bound && (
                      <IconButton
                        variant="standard"
                        size="xs"
                        icon={iconHtml(Pencil, 15)}
                        ariaLabel="修改频道名称"
                        title="修改频道名称"
                        onClick={startRename}
                      />
                    )}
                  </>
                )}
              </div>
              {selectedId && selectedThread?.channelName && selectedThread.channelName !== selectedId && (
                <div className="mt-0.5 truncate font-mono text-[11px] text-md-on-surface-variant">{selectedId}</div>
              )}
            </div>
          </div>

          <div className="w-full min-w-0 sm:w-64 sm:shrink-0">
            <div className="flex h-10 w-full min-w-0 items-center gap-2 rounded-full bg-md-surface-container-high px-3.5 transition-colors focus-within:ring-2 focus-within:ring-md-primary/40">
              <SearchIcon className="h-4 w-4 shrink-0 text-md-on-surface-variant" />
              <input
                type="text"
                value={msgSearch}
                onChange={(e) => setMsgSearch(e.target.value)}
                placeholder="筛选本串消息关键字..."
                aria-label="筛选本串消息关键字"
                className="min-w-0 flex-1 bg-transparent text-xs text-md-on-surface placeholder:text-md-on-surface-variant focus:outline-none"
              />
              {msgSearch && (
                <button
                  type="button"
                  onClick={() => setMsgSearch("")}
                  aria-label="清空筛选"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-md-on-surface-variant hover:bg-md-surface-container-highest hover:text-md-on-surface"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {error && <div className="bg-md-error-container px-4 py-2 text-xs text-md-on-error-container">{error}</div>}

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={listRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
            <div ref={contentRef} className="space-y-3.5">
              {hasMore && (
                <div className="text-center">
                  <Button
                    variant="tonal"
                    size="xs"
                    disabled={loadingMore}
                    loading={loadingMore}
                    icon={iconHtml(ChevronUp, 15)}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore ? "加载中..." : "向上加载更早历史"}
                  </Button>
                </div>
              )}

              {messages.length === 0 ? (
                <div className="py-12 text-center text-xs text-md-on-surface-variant">暂无消息</div>
              ) : (
                messages.map((m) => {
                  const isOut = m.direction === "out";
                  const { turn, usage } = metricForMessage(m);
                  return (
                    <div key={m.seq} className={`flex flex-col ${isOut ? "items-end" : "items-start"}`}>
                      <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-md-on-surface-variant">
                        <span className="font-medium text-md-on-surface">{m.sender.name}</span>
                        {m.kind === "command" && (
                          <span className="inline-flex items-center gap-0.5 rounded-md bg-md-warning-container px-1.5 py-0.5 text-md-on-warning-container">
                            <Terminal className="h-3 w-3" /> 命令
                          </span>
                        )}
                        <span className="font-mono">{formatTime(m.createdAt)}</span>
                        <span className="font-mono opacity-75">#{m.seq}</span>
                      </div>
                      <div
                        className={`max-w-[90%] whitespace-pre-wrap break-words px-4 py-2.5 text-sm leading-relaxed sm:max-w-[80%] ${
                          isOut
                            ? "rounded-[22px] rounded-tr-md bg-md-primary text-md-on-primary"
                            : "rounded-[22px] rounded-tl-md bg-md-surface-container-high text-md-on-surface"
                        }`}
                      >
                        {m.text || (m.command ? `/${m.command.name} ${m.command.args}` : "（无文本）")}
                        {m.attachments.length > 0 && (
                          <div className="mt-2 space-y-1 border-t border-current/15 pt-1.5 text-xs opacity-90">
                            {m.attachments.map((att, idx) => (
                              <div key={idx} className="flex items-center gap-1.5">
                                <Paperclip className="h-3 w-3 shrink-0" />
                                <span className="break-all">
                                  [{att.type}] {att.name}
                                  {att.error ? `（错误：${att.error}）` : ""}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      {(turn || usage) && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-md-on-surface-variant">
                          {turn && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-md-surface-container px-2.5 py-0.5 font-mono">
                              <Clock className="h-3 w-3" />
                              {formatMs(turn.totalMs)}（模型 {formatMs(turn.modelMs)} / 工具 {formatMs(turn.toolMs)}）
                            </span>
                          )}
                          {usage && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-md-surface-container px-2.5 py-0.5 font-mono">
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
            <div className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2">
              <Button
                variant="elevated"
                size="xs"
                icon={iconHtml(ArrowDown, 15)}
                onClick={() => scrollToBottom("smooth")}
              >
                回到底部
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
