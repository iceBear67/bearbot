import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronUp, Clock, Coins, Paperclip, Pencil, Terminal, X } from "lucide-react";
import { Button, IconButton, TextField } from "material/react";
import { apiRequest, formatMs, formatNumber, formatShortTime, formatTime } from "../api/client";
import type { ThreadMessage, ThreadSummary, TurnMetric, UsageEvent } from "../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { PlatformBadge } from "../components/Badges";
import { iconHtml } from "../components/iconHtml";
import { PillSearchInput } from "../components/PillSearchInput";
import { ScrollToBottomButton } from "../components/ScrollToBottomButton";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { errMsg } from "../hooks/errMsg";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useI18n } from "../i18n";

const THREAD_LIST_INITIAL_LIMIT = 40;
const THREAD_LIST_STEP = 40;
const MESSAGE_INITIAL_LIMIT = 20;
const MESSAGE_INCREMENTAL_LIMIT = 40;
const SEARCH_DEBOUNCE_MS = 250;

const THREAD_LIST_SKELETONS = [
  { titleW: "w-28", previewW: "w-4/5" },
  { titleW: "w-36", previewW: "w-3/4" },
  { titleW: "w-24", previewW: "w-5/6" },
  { titleW: "w-32", previewW: "w-2/3" },
  { titleW: "w-28", previewW: "w-4/5" },
  { titleW: "w-20", previewW: "w-3/5" },
] as const;

const MESSAGE_SKELETONS: Array<{ out: boolean; boxW: string; lines: string[]; withMetric?: boolean }> = [
  { out: false, boxW: "w-72 max-w-[82%]", lines: ["w-full", "w-3/4"] },
  { out: true, boxW: "w-80 max-w-[82%]", lines: ["w-full", "w-5/6", "w-2/3"], withMetric: true },
  { out: false, boxW: "w-60 max-w-[75%]", lines: ["w-4/5"] },
  { out: true, boxW: "w-72 max-w-[80%]", lines: ["w-full", "w-1/2"], withMetric: true },
  { out: false, boxW: "w-80 max-w-[84%]", lines: ["w-full", "w-11/12", "w-3/5"] },
];

export const ThreadsPage: React.FC = () => {
  const { t } = useI18n();
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [loadingThreads, setLoadingThreads] = useState(true);
  const [threadLimit, setThreadLimit] = useState(THREAD_LIST_INITIAL_LIMIT);
  const [hasMoreThreads, setHasMoreThreads] = useState(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [unread, setUnread] = useState<Record<string, boolean>>({});
  const [threadSearch, setThreadSearch] = useState("");
  const debouncedThreadSearch = useDebouncedValue(threadSearch, SEARCH_DEBOUNCE_MS);
  const [msgSearch, setMsgSearch] = useState("");
  const debouncedMsgSearch = useDebouncedValue(msgSearch, SEARCH_DEBOUNCE_MS);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [turns, setTurns] = useState<TurnMetric[]>([]);
  const [usages, setUsages] = useState<UsageEvent[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);

  const loadReqIdRef = useRef(0);
  const threadsReqIdRef = useRef(0);
  const loadingMoreThreadsRef = useRef(false);
  const lastSeqRef = useRef<Record<string, number>>({});

  const scroll = useAutoFollowScroll<HTMLDivElement>({
    threshold: 80,
    deps: [messages, selectedId, mobileView],
  });
  const { enableAutoFollow, disableAutoFollow, captureScrollPosition } = scroll;

  useEffect(() => {
    setThreadLimit(THREAD_LIST_INITIAL_LIMIT);
  }, [debouncedThreadSearch]);

  const loadThreads = useCallback(
    async (limit = threadLimit, silent = false) => {
      const reqId = ++threadsReqIdRef.current;
      const isAppend = loadingMoreThreadsRef.current;
      if (!silent && !isAppend) setLoadingThreads(true);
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
        setError(errMsg(e));
      } finally {
        if (reqId === threadsReqIdRef.current) {
          loadingMoreThreadsRef.current = false;
          setLoadingMoreThreads(false);
          setLoadingThreads(false);
        }
      }
    },
    [debouncedThreadSearch, threadLimit],
  );

  const handleLoadMoreThreads = () => {
    if (loadingMoreThreads || !hasMoreThreads) return;
    loadingMoreThreadsRef.current = true;
    setLoadingMoreThreads(true);
    setThreadLimit((prev) => Math.min(500, prev + THREAD_LIST_STEP));
  };

  const loadMessages = useCallback(async (threadId: string, search = "", before?: number, silent = false) => {
    const reqId = ++loadReqIdRef.current;
    if (before === undefined) {
      enableAutoFollow();
      if (!silent) {
        setLoadingMessages(true);
        setMessages([]);
        setTurns([]);
        setUsages([]);
        setHasMore(false);
      }
    } else {
      disableAutoFollow();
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
        captureScrollPosition();
        setMessages((prev) => [...res.messages, ...prev]);
      } else {
        enableAutoFollow();
        setMessages(res.messages ?? []);
        setTurns(res.turns ?? []);
        setUsages(res.usages ?? []);
      }
      setHasMore(res.hasMore);
      setError(null);
    } catch (e) {
      if (reqId !== loadReqIdRef.current) return;
      setError(errMsg(e));
    } finally {
      if (reqId === loadReqIdRef.current && before === undefined) {
        setLoadingMessages(false);
      }
    }
  }, [enableAutoFollow, disableAutoFollow, captureScrollPosition]);

  useEffect(() => {
    void loadThreads(threadLimit);
  }, [loadThreads, threadLimit]);

  useEffect(() => {
    setEditingName(false);
    if (!selectedId) {
      loadReqIdRef.current += 1;
      setLoadingMessages(false);
      setMessages([]);
      setTurns([]);
      setUsages([]);
      setHasMore(false);
      return;
    }
    setUnread((prev) => ({ ...prev, [selectedId]: false }));
    void loadMessages(selectedId, debouncedMsgSearch);
  }, [selectedId, debouncedMsgSearch, loadMessages]);

  useWSReconnect(
    useCallback(() => {
      void loadThreads(threadLimit, true);
      if (selectedId) void loadMessages(selectedId, debouncedMsgSearch, undefined, true);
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
      setError(errMsg(e));
    } finally {
      setSavingName(false);
    }
  };

  const showMobileDetail = mobileView === "detail" && selectedId !== null;
  const showMessagesSkeleton = loadingMessages || (loadingThreads && !selectedId);

  return (
    <div className="flex h-full min-h-0 flex-1 gap-4 overflow-hidden">
      {/* Left thread list */}
      <div
        className={`${
          showMobileDetail ? "hidden lg:flex" : "flex"
        } w-full shrink-0 flex-col overflow-hidden rounded-[24px] bg-md-surface-container-low lg:w-80 xl:w-88`}
      >
        <div className="px-3 pt-3 pb-2">
          <PillSearchInput
            value={threadSearch}
            onChange={setThreadSearch}
            placeholder={t("threads.search")}
            ariaLabel={t("threads.search")}
          />
        </div>
        <div className="flex-1 space-y-1.5 overflow-y-auto px-3 pb-3">
          {loadingThreads ? (
            <div role="status" aria-label={t("common.loading")} className="space-y-1.5">
              {THREAD_LIST_SKELETONS.map((sk, idx) => (
                <div
                  key={idx}
                  aria-hidden="true"
                  className="animate-pulse rounded-2xl bg-md-surface-container/70 px-3.5 py-3"
                >
                  <div className="flex items-center gap-2">
                    <div className="h-4 w-11 shrink-0 rounded-full bg-md-surface-container-highest" />
                    <div className={`h-3.5 rounded-full bg-md-surface-container-highest ${sk.titleW}`} />
                  </div>
                  <div className={`mt-2.5 h-3 rounded-full bg-md-surface-container-high ${sk.previewW}`} />
                  <div className="mt-2.5 flex items-center justify-between gap-2">
                    <div className="h-2.5 w-20 rounded-full bg-md-surface-container-high" />
                    <div className="h-2.5 w-12 rounded-full bg-md-surface-container-high" />
                  </div>
                </div>
              ))}
            </div>
          ) : threads.length === 0 ? (
            <div className="p-8 text-center text-xs text-md-on-surface-variant">{t("threads.empty")}</div>
          ) : (
            threads.map((th) => {
              const active = th.threadId === selectedId;
              const isUnread = unread[th.threadId];
              return (
                <button
                  key={th.threadId}
                  type="button"
                  onClick={() => {
                    setSelectedId(th.threadId);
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
                      <PlatformBadge platform={th.platform} />
                      <span className="truncate text-xs font-semibold">{th.channelName || th.channelId}</span>
                    </div>
                    {isUnread && <span className="h-2 w-2 shrink-0 rounded-full bg-md-primary" />}
                  </div>
                  <div className="mt-1.5 truncate text-xs opacity-80">
                    {th.lastSenderName ? t("threads.senderPrefix", { sender: th.lastSenderName }) : ""}
                    {th.lastText || t("threads.noText")}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] opacity-65">
                    <span>
                      {t("threads.counts", { in: th.inboundCount, out: th.outboundCount })}
                      {th.trigger ? ` · ${th.trigger}` : ""}
                    </span>
                    <span className="font-mono">{formatShortTime(th.lastActiveAt)}</span>
                  </div>
                </button>
              );
            })
          )}
          {!loadingThreads && hasMoreThreads && (
            <div className="p-2 text-center">
              <Button
                variant="tonal"
                size="xs"
                disabled={loadingMoreThreads}
                loading={loadingMoreThreads}
                onClick={() => void handleLoadMoreThreads()}
                className="w-full"
              >
                {loadingMoreThreads ? t("common.loading") : t("threads.loadMore")}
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
                ariaLabel={t("threads.back")}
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
                      placeholder={t("threads.renamePlaceholder")}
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
                      ariaLabel={t("threads.saveName")}
                      title={t("threads.saveName")}
                    />
                    <IconButton
                      variant="standard"
                      size="xs"
                      disabled={savingName}
                      icon={iconHtml(X, 16)}
                      ariaLabel={t("common.cancel")}
                      title={t("common.cancel")}
                      onClick={() => setEditingName(false)}
                    />
                  </form>
                ) : loadingThreads && !selectedId ? (
                  <div aria-hidden="true" className="flex animate-pulse items-center gap-2">
                    <div className="h-5 w-12 rounded-full bg-md-surface-container-highest" />
                    <div className="h-4 w-36 rounded-full bg-md-surface-container-highest" />
                  </div>
                ) : (
                  <>
                    <h2 className="truncate text-sm font-semibold text-md-on-surface">
                      {selectedThread?.channelName || selectedId || t("threads.select")}
                    </h2>
                    {selectedThread?.bound && (
                      <IconButton
                        variant="standard"
                        size="xs"
                        icon={iconHtml(Pencil, 15)}
                        ariaLabel={t("threads.editName")}
                        title={t("threads.editName")}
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
            <PillSearchInput
              value={msgSearch}
              onChange={setMsgSearch}
              placeholder={t("threads.filterPlaceholder")}
              ariaLabel={t("threads.filterPlaceholder")}
              clearLabel={t("threads.clearFilter")}
            />
          </div>
        </div>

        {error && <div className="bg-md-error-container px-4 py-2 text-xs text-md-on-error-container">{error}</div>}

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={scroll.scrollRef} onScroll={scroll.onScroll} className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
            <div ref={scroll.contentRef} className="space-y-3.5">
              {!showMessagesSkeleton && hasMore && (
                <div className="text-center">
                  <Button
                    variant="tonal"
                    size="xs"
                    disabled={loadingMore}
                    loading={loadingMore}
                    icon={iconHtml(ChevronUp, 15)}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore ? t("common.loading") : t("threads.loadEarlier")}
                  </Button>
                </div>
              )}

              {showMessagesSkeleton ? (
                <div role="status" aria-label={t("common.loading")} className="space-y-4">
                  {MESSAGE_SKELETONS.map((sk, idx) => (
                    <div
                      key={idx}
                      aria-hidden="true"
                      className={`flex animate-pulse flex-col ${sk.out ? "items-end" : "items-start"}`}
                    >
                      <div className="mb-1.5 flex items-center gap-2">
                        <div className="h-3 w-16 rounded-full bg-md-surface-container-highest" />
                        <div className="h-2.5 w-24 rounded-full bg-md-surface-container-high" />
                      </div>
                      <div
                        className={`${sk.boxW} space-y-2 px-4 py-3 ${
                          sk.out
                            ? "rounded-[22px] rounded-tr-md bg-md-primary-container/70"
                            : "rounded-[22px] rounded-tl-md bg-md-surface-container-high"
                        }`}
                      >
                        {sk.lines.map((lineW, lineIdx) => (
                          <div
                            key={lineIdx}
                            className={`h-3.5 rounded-full ${lineW} ${
                              sk.out ? "bg-md-on-primary-container/15" : "bg-md-surface-container-highest"
                            }`}
                          />
                        ))}
                      </div>
                      {sk.withMetric && (
                        <div className="mt-1.5 flex items-center gap-1.5">
                          <div className="h-5 w-32 rounded-full bg-md-surface-container" />
                          <div className="h-5 w-16 rounded-full bg-md-surface-container" />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : messages.length === 0 ? (
                <div className="py-12 text-center text-xs text-md-on-surface-variant">{t("threads.noMessages")}</div>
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
                            <Terminal className="h-3 w-3" /> {t("threads.command")}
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
                        {m.text || (m.command ? `/${m.command.name} ${m.command.args}` : t("threads.noText"))}
                        {m.attachments.length > 0 && (
                          <div className="mt-2 space-y-1 border-t border-current/15 pt-1.5 text-xs opacity-90">
                            {m.attachments.map((att, idx) => (
                              <div key={idx} className="flex items-center gap-1.5">
                                <Paperclip className="h-3 w-3 shrink-0" />
                                <span className="break-all">
                                  [{att.type}] {att.name}
                                  {att.error ? t("user.attachmentError", { err: att.error }) : ""}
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
                              {t("threads.turnMetric", { total: formatMs(turn.totalMs), model: formatMs(turn.modelMs), tool: formatMs(turn.toolMs) })}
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

          <ScrollToBottomButton
            visible={!scroll.atBottom && messages.length > 0 && !showMessagesSkeleton}
            onClick={() => scroll.scrollToBottom("smooth")}
          />
        </div>
      </div>
    </div>
  );
};
