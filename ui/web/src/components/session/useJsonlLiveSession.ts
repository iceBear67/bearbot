import { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest } from "../../api/client";
import type { LiveEvent, LiveSnapshot } from "../../api/types";
import { useWSReconnect, useWSTopic, type WSEvent } from "../../api/ws";
import { errMsg } from "../../hooks/errMsg";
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
  targetKey: string | null;
  buildUrl: (targetKey: string, params: URLSearchParams) => string;
  parseResponse: (raw: TRaw) => JsonlPagePayload<TMeta>;
  mergeMeta?: (prev: TMeta, next: TMeta) => TMeta;
  wsTopic: string | null;
  initialLimit: number;
  earlierLimit?: number;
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
  earlierLimit,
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

  const callbacks = { buildUrl, parseResponse, mergeMeta, onResetScroll, onStartLoadEarlier, onBeforePrepend, onReconnect };
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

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

  const applyReset = useCallback((res: JsonlPagePayload<TMeta>, preservePrevLive: boolean) => {
    sessionIdRef.current = res.sessionId ?? "";
    startOffsetRef.current = res.startOffset;
    nextOffsetRef.current = res.nextOffset;
    hasMoreRef.current = res.hasMore;
    callbacksRef.current.onResetScroll?.();
    setData((prev) => ({
      meta: res.meta,
      live: res.live !== undefined ? res.live : preservePrevLive ? (prev?.live ?? null) : null,
      events: res.events ?? [],
      startOffset: res.startOffset,
      nextOffset: res.nextOffset,
      hasMore: res.hasMore,
    }));
  }, []);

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
        applyReset(res, false);
        setError(null);
      } catch (e) {
        if (epoch !== epochRef.current) return;
        setError(errMsg(e));
      } finally {
        if (epoch === epochRef.current) {
          fullLoadInFlightRef.current = false;
          if (!silent) setRefreshing(false);
        }
      }
    },
    [initialLimit, applyReset],
  );

  const syncIncremental = useCallback(
    async (silent = true, includeLive = false) => {
      const key = targetKeyRef.current;
      if (!key) return;
      if (!initializedRef.current) {
        if (!fullLoadInFlightRef.current) await loadFull(silent);
        return;
      }
      if (syncInFlightRef.current) {
        syncPendingRef.current = { includeLive: Boolean(syncPendingRef.current?.includeLive || includeLive) };
        return;
      }

      const epoch = epochRef.current;
      const mySyncId = ++syncIdRef.current;
      const reqAfter = nextOffsetRef.current;
      const reqSessionId = sessionIdRef.current;
      syncInFlightRef.current = true;
      if (!silent) setRefreshing(true);

      try {
        const params = new URLSearchParams({ limit: String(incrementalLimit), after: String(reqAfter) });
        if (reqSessionId) params.set("sessionId", reqSessionId);
        if (!includeLive) params.set("includeLive", "0");

        const raw = await apiRequest<TRaw>(callbacksRef.current.buildUrl(key, params));
        if (epoch !== epochRef.current) return;
        const res = callbacksRef.current.parseResponse(raw);

        if (res.reset) {
          applyReset(res, true);
        } else if (reqAfter === nextOffsetRef.current && reqSessionId === sessionIdRef.current) {
          sessionIdRef.current = res.sessionId ?? reqSessionId;
          nextOffsetRef.current = res.nextOffset;
          const incoming = res.events ?? [];
          setData((prev) =>
            prev
              ? {
                  ...prev,
                  meta: callbacksRef.current.mergeMeta ? callbacksRef.current.mergeMeta(prev.meta, res.meta) : res.meta,
                  live: includeLive && res.live !== undefined ? res.live : prev.live,
                  events: incoming.length > 0 ? [...prev.events, ...incoming] : prev.events,
                  nextOffset: res.nextOffset,
                }
              : prev,
          );
        }
        setError(null);
      } catch (e) {
        if (epoch !== epochRef.current) return;
        setError(errMsg(e));
      } finally {
        if (syncIdRef.current === mySyncId) syncInFlightRef.current = false;
        if (!silent) setRefreshing(false);
        if (epoch === epochRef.current && syncPendingRef.current !== null) {
          const pending = syncPendingRef.current;
          syncPendingRef.current = null;
          void syncIncremental(true, pending.includeLive);
        }
      }
    },
    [incrementalLimit, loadFull, applyReset],
  );

  const scheduleSync = useCallback(
    (includeLive = false) => {
      if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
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
      const params = new URLSearchParams({ limit: String(earlierLimit ?? initialLimit), before: String(reqBefore), includeLive: "0" });
      if (reqSessionId) params.set("sessionId", reqSessionId);

      const raw = await apiRequest<TRaw>(callbacksRef.current.buildUrl(key, params));
      if (epoch !== epochRef.current) return;
      const res = callbacksRef.current.parseResponse(raw);

      if (res.reset) {
        epochRef.current += 1;
        syncInFlightRef.current = false;
        syncPendingRef.current = null;
        applyReset(res, true);
      } else if (reqBefore === startOffsetRef.current && reqSessionId === sessionIdRef.current) {
        startOffsetRef.current = res.startOffset;
        hasMoreRef.current = res.hasMore;
        const older = res.events ?? [];
        callbacksRef.current.onBeforePrepend?.();
        setData((prev) =>
          prev
            ? {
                ...prev,
                meta: callbacksRef.current.mergeMeta ? callbacksRef.current.mergeMeta(prev.meta, res.meta) : res.meta,
                events: older.length > 0 ? [...older, ...prev.events] : prev.events,
                startOffset: res.startOffset,
                hasMore: res.hasMore,
              }
            : prev,
        );
      }
      setError(null);
    } catch (e) {
      if (epoch !== epochRef.current) return;
      setError(errMsg(e));
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [earlierLimit, initialLimit, applyReset]);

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
      setData((prev) => (prev ? { ...prev, live: applyLiveEvent(prev.live, item) } : prev));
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

  return { data, refreshing, loadingMore, error, setError, loadFull, syncIncremental, scheduleSync, loadEarlier };
}
