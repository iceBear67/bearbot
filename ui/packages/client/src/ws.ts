export type WSStatus = "connecting" | "connected" | "disconnected";

export interface WSEvent<TData = unknown> {
  topic: string;
  ts: number;
  data: TData;
}

export type WSTopic =
  | "overview"
  | "threads"
  | `thread:${string}`
  | "session"
  | "subagents"
  | `subagent:${string}`
  | "workflows"
  | `workflow:${string}`
  | "incidents"
  | `recovery:${string}`
  | "vault"
  | `logs:${string}`;

export const wsTopics = {
  overview: "overview",
  threads: "threads",
  thread: (threadId: string): `thread:${string}` => `thread:${threadId}`,
  session: "session",
  subagents: "subagents",
  subagent: (runId: string): `subagent:${string}` => `subagent:${runId}`,
  workflows: "workflows",
  workflow: (workflowId: string): `workflow:${string}` => `workflow:${workflowId}`,
  incidents: "incidents",
  recovery: (incidentId: string): `recovery:${string}` => `recovery:${incidentId}`,
  vault: "vault",
  logs: (target: string): `logs:${string}` => `logs:${target}`,
} as const;

export type TopicListener = (ev: WSEvent) => void;
export type StatusListener = (status: WSStatus) => void;
export type ReconnectListener = () => void;

export interface WSManagerOptions {
  /** Full WebSocket URL (e.g. "wss://example.com/ui/api/v1/ws"). Takes precedence over baseUrl/wsPath. */
  url?: string;
  /** HTTP/HTTPS/WS/WSS base origin (e.g. "http://127.0.0.1:18080"). */
  baseUrl?: string;
  /** WebSocket endpoint path appended to baseUrl or window.location.host. Defaults to "/ui/api/v1/ws". */
  wsPath?: string;
  /** Custom WebSocket constructor. Defaults to globalThis.WebSocket. */
  WebSocket?: typeof globalThis.WebSocket;
  /** Heartbeat ping interval in milliseconds. Defaults to 25000. */
  pingIntervalMs?: number;
  /** Initial reconnect backoff in milliseconds. Defaults to 1000. */
  initialBackoffMs?: number;
  /** Maximum reconnect backoff in milliseconds. Defaults to 15000. */
  maxBackoffMs?: number;
  /** Invoked when the server closes the connection with code 1008 (session revoked/expired). */
  onRevoked?: () => void;
}

const DEFAULT_WS_PATH = "/ui/api/v1/ws";
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 15_000;
const MAX_TIMER_MS = 2_147_483_647;

function validatePositiveMs(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new RangeError(`${name} must be between 1 and ${MAX_TIMER_MS} ms, got ${value}`);
  }
  return value;
}

function normalizeWsPath(wsPath: string): string {
  const trimmed = wsPath.trim();
  if (trimmed === "") return DEFAULT_WS_PATH;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function resolveWebSocketUrl(options: WSManagerOptions): string {
  if (options.url) {
    return options.url;
  }
  const path = normalizeWsPath(options.wsPath ?? DEFAULT_WS_PATH);
  if (options.baseUrl) {
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
      parsed.protocol = "wss:";
    } else if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
      parsed.protocol = "ws:";
    } else {
      throw new Error(`Unsupported WebSocket baseUrl protocol: ${parsed.protocol}`);
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = `${basePath}${path}`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  }
  if (typeof window !== "undefined" && window.location?.host) {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}${path}`;
  }
  throw new Error("WSManager requires url or baseUrl when window.location is unavailable");
}

export class WSManager {
  private ws: WebSocket | null = null;
  private active = false;
  private status: WSStatus = "disconnected";
  private backoffMs: number;
  private reconnectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private pingTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private hasConnectedOnce = false;

  private readonly topicListeners = new Map<string, Set<TopicListener>>();
  private readonly statusListeners = new Set<StatusListener>();
  private readonly reconnectListeners = new Set<ReconnectListener>();
  private readonly options: WSManagerOptions;
  private readonly pingIntervalMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private onRevoked: (() => void) | null;

  constructor(options: WSManagerOptions = {}) {
    this.options = options;
    this.pingIntervalMs = validatePositiveMs("pingIntervalMs", options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.initialBackoffMs = validatePositiveMs("initialBackoffMs", options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS);
    this.maxBackoffMs = validatePositiveMs("maxBackoffMs", options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    if (this.maxBackoffMs < this.initialBackoffMs) {
      throw new RangeError(`maxBackoffMs (${this.maxBackoffMs}) must be >= initialBackoffMs (${this.initialBackoffMs})`);
    }
    this.backoffMs = this.initialBackoffMs;
    this.onRevoked = options.onRevoked ?? null;
  }

  setRevokedHandler(fn: (() => void) | null): void {
    this.onRevoked = fn;
  }

  getStatus(): WSStatus {
    return this.status;
  }

  start(): void {
    if (this.active) return;
    const url = resolveWebSocketUrl(this.options);
    const WebSocketCtor = this.options.WebSocket ?? globalThis.WebSocket;
    if (typeof WebSocketCtor !== "function") {
      throw new Error("WSManager requires a WebSocket implementation");
    }
    this.active = true;
    this.connect(url, WebSocketCtor);
  }

  stop(): void {
    this.active = false;
    this.hasConnectedOnce = false;
    this.backoffMs = this.initialBackoffMs;
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      globalThis.clearInterval(this.pingTimer);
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
    return () => {
      this.statusListeners.delete(fn);
    };
  }

  onReconnect(fn: ReconnectListener): () => void {
    this.reconnectListeners.add(fn);
    return () => {
      this.reconnectListeners.delete(fn);
    };
  }

  subscribe(topic: string, listener: TopicListener): () => void {
    let set = this.topicListeners.get(topic);
    const isNewTopic = !set;
    if (!set) {
      set = new Set();
      this.topicListeners.set(topic, set);
    }
    set.add(listener);
    if (isNewTopic && this.ws !== null && this.ws.readyState === this.ws.OPEN) {
      this.send({ type: "subscribe", topics: [topic] });
    }
    return () => {
      const cur = this.topicListeners.get(topic);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.topicListeners.delete(topic);
        if (this.ws !== null && this.ws.readyState === this.ws.OPEN) {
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
    if (this.ws && this.ws.readyState === this.ws.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private connect(url: string, WebSocketCtor: typeof globalThis.WebSocket): void {
    if (!this.active) return;
    this.setStatus("connecting");
    const ws = new WebSocketCtor(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.backoffMs = this.initialBackoffMs;
      this.setStatus("connected");
      const topics = [...this.topicListeners.keys()];
      if (topics.length > 0) {
        this.send({ type: "subscribe", topics });
      }
      this.pingTimer = globalThis.setInterval(() => {
        this.send({ type: "ping" });
      }, this.pingIntervalMs);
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
        globalThis.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.setStatus("disconnected");
      if (ev.code === 1008) {
        this.active = false;
        this.hasConnectedOnce = false;
        this.backoffMs = this.initialBackoffMs;
        this.onRevoked?.();
        return;
      }
      if (!this.active) return;
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      this.reconnectTimer = globalThis.setTimeout(() => {
        this.reconnectTimer = null;
        this.connect(resolveWebSocketUrl(this.options), WebSocketCtor);
      }, delay);
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      ws.close();
    };
  }
}

export function createWSManager(options?: WSManagerOptions): WSManager {
  return new WSManager(options);
}
