import { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest } from "../../api/client";
import type { LiveEvent, LiveSnapshot } from "../../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../../api/ws";
import { applyLiveEvent } from "./liveState";

export interface JsonlPagePayload<TMeta> {
  events: Array<Record<string, unknown>>;
  live?: LiveSnapshot | null;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
  reset: boolean;
  sessionId?: string;
  meta: TMeta;
}

export interface JsonlSessionState<TMeta> {
  meta: TMeta;
  live: LiveSnapshot | null;
  events: Array<Record<string, unknown>>;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
}

export interface UseJsonlLiveSessionOptions<TRaw, TMeta> {
  /** 当前会话目标键；为 null 时不发起请求。 */
  targetKey: string | null;
  /** 构造分页请求路径。 */
  buildUrl: (targetKey: string, params: URLSearchParams) => string;
  /** 解析接口原始响应。 */
  parseResponse: (raw: TRaw) => JsonlPagePayload<TMeta>;
  /** 增量响应合并附加元数据，默认直接采用最新返回值。 */
  mergeMeta?: (prev: TMeta, next: TMeta) => TMeta;
  /** 实时事件 WebSocket 主题。 */
  wsTopic: string | null;
  initialLimit: number;
  incrementalLimit: number;
  debounceMs?: number;
  onResetScroll?: () => void;
  onStartLoadEarlier?: () => void;
  onBeforePrepend?: () => void;
  onReconnect?: () => void;
}

export function useJsonlLiveSession<TRaw, TMeta>({
  targetKey,
  buildUrl,
  parseResponse,
  mergeMeta,
  wsTopic,
  initialLimit,
  incrementalLimit,
  debounceMs = 260,
  onResetScroll,
  onStartLoadEarlier,
  onBeforePrepend,
  onReconnect,
}: UseJsonlLiveSessionOptions<TRaw, TMeta>) {
  const [data, setData] = useState<JsonlSessionState<TMeta> | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const callbacksRef = useRef({
    buildUrl,
    parseResponse,
    mergeMeta,
    onResetScroll,
    onStartLoadEarlier,
    onBeforePrepend,
    onReconnect,
  });
  callbacksRef.current = {
    buildUrl,
    parseResponse,
    mergeMeta,
    onResetScroll,
    onStartLoadEarlier,
    onBeforePrepend,
    onReconnect,
  };

  const targetKeyRef = useRef<string | null>(targetKey);
  const sessionIdRef = useRef("");
  const startOffsetRef = useRef(0);
  const nextOffsetRef = useRef(0);
  const hasMoreRef = useRef(false);
  const initializedRef = useRef(false);
  const fullLoadInFlightRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const epochRef = useRef(0);
  const syncIdRef = useRef(0);
  const syncInFlightRef = useRef(false);
  const syncPendingRef = useRef<{ includeLive: boolean } | null>(null);
  const syncTimerRef = useRef<number | null>(null);

  const loadFull = useCallback(
    async (silent = false) => {
      const key = targetKeyRef.current;
      if (!key) return;
      const epoch = ++epochRef.current;
      initializedRef.current = false;
      fullLoadInFlightRef.current = true;
      syncInFlightRef.current = false;
      syncPendingRef.current = null;
      callbacksRef.current.onResetScroll?.();
      if (!silent) setRefreshing(true);
      try {
        const params = new URLSearchParams({ limit: String(initialLimit) });
        const raw = await apiRequest<TRaw>(callbacksRef.current.buildUrl(key, params));
        if (epoch !== epochRef.current) return;
        const res = callbacksRef.current.parseResponse(raw);
        initializedRef.current = true;
        sessionIdRef.current = res.sessionId ?? "";
        startOffsetRef.current = res.startOffset;
        nextOffsetRef.current = res.nextOffset;
        hasMoreRef.current = res.hasMore;
        callbacksRef.current.onResetScroll?.();
        setData({
          meta: res.meta,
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
    },
    [initialLimit],
  );

  const syncIncremental = useCallback(
    async (silent = true, includeLive = false) => {
      const key = targetKeyRef.current;
      if (!key) return;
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
          limit: String(incrementalLimit),
          after: String(reqAfter),
        });
        if (reqSessionId) params.set("sessionId", reqSessionId);
        if (!includeLive) params.set("includeLive", "0");

        const raw = await apiRequest<TRaw>(callbacksRef.current.buildUrl(key, params));
        if (epoch !== epochRef.current) return;
        const res = callbacksRef.current.parseResponse(raw);

        if (res.reset) {
          sessionIdRef.current = res.sessionId ?? "";
          startOffsetRef.current = res.startOffset;
          nextOffsetRef.current = res.nextOffset;
          hasMoreRef.current = res.hasMore;
          callbacksRef.current.onResetScroll?.();
          setData((prev) => ({
            meta: res.meta,
            live: res.live !== undefined ? res.live : (prev?.live ?? null),
            events: res.events ?? [],
            startOffset: res.startOffset,
            nextOffset: res.nextOffset,
            hasMore: res.hasMore,
          }));
        } else if (reqAfter === nextOffsetRef.current && reqSessionId === sessionIdRef.current) {
          sessionIdRef.current = res.sessionId ?? reqSessionId;
          nextOffsetRef.current = res.nextOffset;
          const incoming = res.events ?? [];
          setData((prev) => {
            if (!prev) return prev;
            const nextMeta = callbacksRef.current.mergeMeta
              ? callbacksRef.current.mergeMeta(prev.meta, res.meta)
              : res.meta;
            return {
              ...prev,
              meta: nextMeta,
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
    [incrementalLimit, loadFull],
  );

  const scheduleSync = useCallback(
    (includeLive = false) => {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        void syncIncremental(true, includeLive);
      }, debounceMs);
    },
    [debounceMs, syncIncremental],
  );

  const loadEarlier = useCallback(async () => {
    const key = targetKeyRef.current;
    const reqBefore = startOffsetRef.current;
    if (!key || !hasMoreRef.current || loadingMoreRef.current || reqBefore <= 0) return;

    const epoch = epochRef.current;
    const reqSessionId = sessionIdRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    callbacksRef.current.onStartLoadEarlier?.();
    try {
      const params = new URLSearchParams({
        limit: String(initialLimit),
        before: String(reqBefore),
        includeLive: "0",
      });
      if (reqSessionId) params.set("sessionId", reqSessionId);

      const raw = await apiRequest<TRaw>(callbacksRef.current.buildUrl(key, params));
      if (epoch !== epochRef.current) return;
      const res = callbacksRef.current.parseResponse(raw);

      if (res.reset) {
        epochRef.current += 1;
        syncInFlightRef.current = false;
        syncPendingRef.current = null;
        sessionIdRef.current = res.sessionId ?? "";
        startOffsetRef.current = res.startOffset;
        nextOffsetRef.current = res.nextOffset;
        hasMoreRef.current = res.hasMore;
        callbacksRef.current.onResetScroll?.();
        setData((prev) => ({
          meta: res.meta,
          live: res.live !== undefined ? res.live : (prev?.live ?? null),
          events: res.events ?? [],
          startOffset: res.startOffset,
          nextOffset: res.nextOffset,
          hasMore: res.hasMore,
        }));
      } else if (reqBefore === startOffsetRef.current && reqSessionId === sessionIdRef.current) {
        startOffsetRef.current = res.startOffset;
        hasMoreRef.current = res.hasMore;
        const older = res.events ?? [];
        callbacksRef.current.onBeforePrepend?.();
        setData((prev) => {
          if (!prev) return prev;
          const nextMeta = callbacksRef.current.mergeMeta
            ? callbacksRef.current.mergeMeta(prev.meta, res.meta)
            : res.meta;
          return {
            ...prev,
            meta: nextMeta,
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
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [initialLimit]);

  useEffect(() => {
    targetKeyRef.current = targetKey;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (!targetKey) {
      epochRef.current += 1;
      initializedRef.current = false;
      fullLoadInFlightRef.current = false;
      syncInFlightRef.current = false;
      syncPendingRef.current = null;
      setData(null);
      return;
    }
    void loadFull(false);
    return () => {
      epochRef.current += 1;
      syncPendingRef.current = null;
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, [targetKey, loadFull]);

  useWSReconnect(
    useCallback(() => {
      callbacksRef.current.onReconnect?.();
      void syncIncremental(true, true);
    }, [syncIncremental]),
  );

  const onLiveEvent = useCallback(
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
        item.kind === "tool_end" ||
        (item.kind === "state" && item.phase === "idle")
      ) {
        scheduleSync(false);
      }
    },
    [scheduleSync],
  );

  useWSTopic(wsTopic, onLiveEvent);

  return {
    data,
    refreshing,
    loadingMore,
    error,
    setError,
    loadFull,
    syncIncremental,
    scheduleSync,
    loadEarlier,
  };
}
