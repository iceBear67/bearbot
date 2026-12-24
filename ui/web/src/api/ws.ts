import { useEffect, useState } from "react";

export type WSStatus = "connecting" | "connected" | "disconnected";

export interface WSEvent {
  topic: string;
  ts: number;
  data: unknown;
}

type TopicListener = (ev: WSEvent) => void;
type StatusListener = (status: WSStatus) => void;
type ReconnectListener = () => void;

class WSManager {
  private ws: WebSocket | null = null;
  private active = false;
  private status: WSStatus = "disconnected";
  private backoffMs = 1000;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private hasConnectedOnce = false;

  private readonly topicListeners = new Map<string, Set<TopicListener>>();
  private readonly statusListeners = new Set<StatusListener>();
  private readonly reconnectListeners = new Set<ReconnectListener>();
  private onRevoked: (() => void) | null = null;

  setRevokedHandler(fn: () => void): void {
    this.onRevoked = fn;
  }

  getStatus(): WSStatus {
    return this.status;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.connect();
  }

  stop(): void {
    this.active = false;
    this.hasConnectedOnce = false;
    this.backoffMs = 1000;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000);
      this.ws = null;
    }
    this.setStatus("disconnected");
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    fn(this.status);
    return () => this.statusListeners.delete(fn);
  }

  onReconnect(fn: ReconnectListener): () => void {
    this.reconnectListeners.add(fn);
    return () => this.reconnectListeners.delete(fn);
  }

  subscribe(topic: string, listener: TopicListener): () => void {
    let set = this.topicListeners.get(topic);
    const isNewTopic = !set;
    if (!set) {
      set = new Set();
      this.topicListeners.set(topic, set);
    }
    set.add(listener);
    if (isNewTopic && this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: "subscribe", topics: [topic] });
    }
    return () => {
      const cur = this.topicListeners.get(topic);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.topicListeners.delete(topic);
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: "unsubscribe", topics: [topic] });
        }
      }
    };
  }

  private setStatus(next: WSStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const fn of this.statusListeners) fn(next);
  }

  private send(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private connect(): void {
    if (!this.active) return;
    this.setStatus("connecting");
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${window.location.host}/ui/api/v1/ws`);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.backoffMs = 1000;
      this.setStatus("connected");
      const topics = [...this.topicListeners.keys()];
      if (topics.length > 0) {
        this.send({ type: "subscribe", topics });
      }
      this.pingTimer = window.setInterval(() => {
        this.send({ type: "ping" });
      }, 25_000);
      if (wasReconnect) {
        for (const fn of this.reconnectListeners) fn();
      }
    };

    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      try {
        const msg = JSON.parse(String(e.data)) as { type?: string; topic?: string; ts?: number; data?: unknown };
        if (msg.type === "event" && msg.topic) {
          const listeners = this.topicListeners.get(msg.topic);
          if (listeners) {
            const ev: WSEvent = { topic: msg.topic, ts: msg.ts ?? Date.now(), data: msg.data };
            for (const fn of listeners) fn(ev);
          }
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.setStatus("disconnected");
      if (ev.code === 1008) {
        this.active = false;
        this.hasConnectedOnce = false;
        this.backoffMs = 1000;
        this.onRevoked?.();
        return;
      }
      if (!this.active) return;
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      ws.close();
    };
  }
}

export const wsManager = new WSManager();

export function useWSStatus(): WSStatus {
  const [status, setStatus] = useState<WSStatus>(wsManager.getStatus());
  useEffect(() => wsManager.onStatus(setStatus), []);
  return status;
}

export function useWSTopic(topic: string | null, handler: (ev: WSEvent) => void): void {
  useEffect(() => {
    if (!topic) return;
    return wsManager.subscribe(topic, handler);
  }, [topic, handler]);
}

export function useWSReconnect(handler: () => void): void {
  useEffect(() => wsManager.onReconnect(handler), [handler]);
}
