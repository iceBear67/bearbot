import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest, formatMs } from "../api/client";
import { useWSReconnect, useWSTopic, type WSEvent } from "../api/ws";
import { errMsg } from "./errMsg";

export interface SequencedEvent {
  seq?: number;
  ts: number;
  kind: string;
}

export function compareSeqEvents(a: SequencedEvent, b: SequencedEvent): number {
  if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) return a.seq - b.seq;
  return a.ts - b.ts;
}

export function formatElapsed(run: { startedAt?: number; endedAt?: number }, nowMs: number): string {
  if (!run.startedAt) return "—";
  const end = run.endedAt && run.endedAt > 0 ? run.endedAt : nowMs;
  return formatMs(Math.max(0, end - run.startedAt));
}

export function cardActivateProps(onSelect: () => void) {
  return {
    role: "button" as const,
    tabIndex: 0,
    onClick: onSelect,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelect();
      }
    },
  };
}

interface UseRunDetailStreamOptions<TDetail extends { id: string; events: TEvent[] }, TEvent extends SequencedEvent> {
  selectedId: string | null;
  endpointBase: string;
  wsPrefix: string;
  eventRunId: (ev: TEvent) => string;
  eventKey: (ev: TEvent) => string;
  normalize: (run: TDetail) => TDetail;
  applyEvent: (run: TDetail, ev: TEvent) => TDetail;
  tailStreamingKinds?: ReadonlyArray<string>;
  onListRefresh: () => void;
  onSelectChange?: (id: string | null) => void;
  onError: (msg: string | null) => void;
}

export function useRunDetailStream<TDetail extends { id: string; events: TEvent[] }, TEvent extends SequencedEvent>({
  selectedId,
  endpointBase,
  wsPrefix,
  eventRunId,
  eventKey,
  normalize,
  applyEvent,
  tailStreamingKinds,
  onListRefresh,
  onSelectChange,
  onError,
}: UseRunDetailStreamOptions<TDetail, TEvent>) {
  const [detail, setDetail] = useState<TDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const loadReqIdRef = useRef(0);
  const detailRef = useRef<TDetail | null>(null);
  detailRef.current = detail;
  const optsRef = useRef({ eventRunId, eventKey, normalize, applyEvent, tailStreamingKinds, onListRefresh, onSelectChange, onError });
  optsRef.current = { eventRunId, eventKey, normalize, applyEvent, tailStreamingKinds, onListRefresh, onSelectChange, onError };

  const loadDetail = useCallback(
    async (id: string, silent = false, incremental = false) => {
      const reqId = ++loadReqIdRef.current;
      if (!silent) setLoadingDetail(true);
      try {
        let afterSeq: number | null = null;
        const cur = detailRef.current;
        if (incremental && cur && cur.id === id && cur.events.length > 0) {
          let maxSeq = 0;
          let tailStreaming = false;
          const streamKinds = optsRef.current.tailStreamingKinds;
          for (const ev of cur.events) {
            if (ev.seq !== undefined && ev.seq >= maxSeq) {
              maxSeq = ev.seq;
              tailStreaming = Boolean(streamKinds?.includes(ev.kind));
            }
          }
          if (maxSeq > 0) afterSeq = tailStreaming ? Math.max(0, maxSeq - 1) : maxSeq;
        }
        const query = afterSeq !== null ? `?afterSeq=${afterSeq}` : "";
        const res = await apiRequest<{ run: TDetail; reset?: boolean }>(
          `${endpointBase}/${encodeURIComponent(id)}${query}`,
        );
        if (reqId !== loadReqIdRef.current) return;
        setDetail((prev) => {
          if (!res.run) return prev;
          const normalized = optsRef.current.normalize(res.run);
          if (!res.reset && prev && prev.id === normalized.id) {
            const merged = new Map<string, TEvent>();
            for (const ev of prev.events) merged.set(optsRef.current.eventKey(ev), ev);
            for (const ev of normalized.events) merged.set(optsRef.current.eventKey(ev), ev);
            normalized.events = [...merged.values()].sort(compareSeqEvents);
          }
          return normalized;
        });
        optsRef.current.onError(null);
      } catch (e) {
        if (reqId !== loadReqIdRef.current) return;
        if (!silent) optsRef.current.onError(errMsg(e));
      } finally {
        if (!silent && reqId === loadReqIdRef.current) setLoadingDetail(false);
      }
    },
    [endpointBase],
  );

  useEffect(() => {
    optsRef.current.onSelectChange?.(selectedId);
    if (!selectedId) {
      loadReqIdRef.current += 1;
      setDetail(null);
      setLoadingDetail(false);
      return;
    }
    setDetail(null);
    void loadDetail(selectedId);
    return () => {
      loadReqIdRef.current += 1;
    };
  }, [selectedId, loadDetail]);

  useWSReconnect(
    useCallback(() => {
      optsRef.current.onListRefresh();
      if (selectedId) void loadDetail(selectedId, true, true);
    }, [loadDetail, selectedId]),
  );

  const onDetailEvent = useCallback(
    (ev: WSEvent) => {
      const data = ev.data as { kind?: string; event?: TEvent } | null;
      if (data?.kind === "event" && data.event && optsRef.current.eventRunId(data.event) === selectedId) {
        const item = data.event;
        setDetail((prev) => (prev && prev.id === optsRef.current.eventRunId(item) ? optsRef.current.applyEvent(prev, item) : prev));
      }
    },
    [selectedId],
  );

  useWSTopic(selectedId ? `${wsPrefix}:${selectedId}` : null, onDetailEvent);

  return { detail, loadingDetail, loadDetail };
}
