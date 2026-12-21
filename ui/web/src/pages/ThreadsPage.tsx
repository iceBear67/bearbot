import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronUp, Clock, Coins, Paperclip, Search, Terminal } from "lucide-react";
import { apiRequest, formatMs, formatNumber, formatTime } from "../api/client";
import type { ThreadMessage, ThreadSummary, TurnMetric, UsageEvent } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { PlatformBadge } from "../components/Badges";

export const ThreadsPage: React.FC = () => {
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [unread, setUnread] = useState<Record<string, boolean>>({});
  const [threadSearch, setThreadSearch] = useState("");
  const [msgSearch, setMsgSearch] = useState("");
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [turns, setTurns] = useState<TurnMetric[]>([]);
  const [usages, setUsages] = useState<UsageEvent[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadThreads = useCallback(async () => {
    try {
      const q = threadSearch.trim() ? `&search=${encodeURIComponent(threadSearch.trim())}` : "";
      const res = await apiRequest<{ threads: ThreadSummary[] }>(`/threads?limit=200${q}`);
      setThreads(res.threads ?? []);
      setSelectedId((prev) => prev ?? res.threads?.[0]?.threadId ?? null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [threadSearch]);

  const loadMessages = useCallback(async (threadId: string, search = "", before?: number) => {
    try {
      const params = new URLSearchParams({ limit: "50" });
      if (before !== undefined) params.set("before", String(before));
      if (search.trim()) params.set("search", search.trim());
      const res = await apiRequest<{
        messages: ThreadMessage[];
        hasMore: boolean;
        turns?: TurnMetric[];
        usages?: UsageEvent[];
      }>(`/threads/${encodeURIComponent(threadId)}/messages?${params.toString()}`);
      if (before !== undefined) {
        setMessages((prev) => [...res.messages, ...prev]);
      } else {
        setMessages(res.messages ?? []);
        setTurns(res.turns ?? []);
        setUsages(res.usages ?? []);
      }
      setHasMore(res.hasMore);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadThreads();
  }, [loadThreads]);

  useEffect(() => {
    if (!selectedId) return;
    setUnread((prev) => ({ ...prev, [selectedId]: false }));
    void loadMessages(selectedId, msgSearch);
  }, [selectedId, msgSearch, loadMessages]);

  useWSReconnect(
    useCallback(() => {
      void loadThreads();
      if (selectedId) void loadMessages(selectedId, msgSearch);
    }, [loadThreads, loadMessages, selectedId, msgSearch]),
  );

  const onThreadsEvent = useCallback(
    (ev: WSEvent) => {
      const data = ev.data as { kind?: string; thread?: ThreadSummary } | null;
      if (data?.kind === "thread_updated" && data.thread) {
        const updated = data.thread;
        setThreads((prev) => {
          const rest = prev.filter((t) => t.threadId !== updated.threadId);
          return [updated, ...rest];
        });
        if (updated.threadId !== selectedId) {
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
      window.setTimeout(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
    }
  }, []);

  useWSTopic("threads", onThreadsEvent);
  useWSTopic(selectedId ? `thread:${selectedId}` : null, onMessageEvent);

  const selectedThread = useMemo(() => threads.find((t) => t.threadId === selectedId) ?? null, [threads, selectedId]);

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
      await loadMessages(selectedId, msgSearch, messages[0].seq);
    } finally {
      setLoadingMore(false);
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
        </div>
      </div>

      {/* Right conversation stream */}
      <div className="flex min-w-0 flex-1 flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              {selectedThread && <PlatformBadge platform={selectedThread.platform} />}
              <h2 className="truncate text-sm font-semibold">{selectedThread?.channelName || selectedId || "请选择讨论串"}</h2>
            </div>
            {selectedId && <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">{selectedId}</div>}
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

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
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
          <div ref={endRef} />
        </div>
      </div>
    </div>
  );
};
