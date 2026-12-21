import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";
import type { AckState } from "./pipeline.ts";

// gateway.sock protocol types (contracts section 5).

export type WireBinding = {
  channel: string;
  name: string | null;
  platform: string;
  trigger: "mention" | "all" | "prefix";
  prefix: string | null;
  replyMode: "final" | "each";
  interrupt: "queue" | "steer";
};

export type WireAttachment = {
  type: "image" | "file" | "audio" | "video";
  name: string;
  path?: string;
  size?: number;
  mimeType?: string;
  error?: string;
  data?: string;
};

export type WireMessage = {
  seq: number[];
  kind: "message" | "command" | "reaction";
  id: string;
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  thread: string;
  sender: { id: string; name: string; role: "admin" | "member"; isBot: boolean };
  time: string;
  text: string;
  mentionsBot: boolean;
  edited: boolean;
  stale: boolean;
  replyTo?: { id: string; sender: string; name: string; text: string };
  command?: { name: string; args: string };
  reaction?: { emoji: string; added: boolean; messageId: string };
  attachments: WireAttachment[];
  trigger: boolean;
  steer?: true;
  direction?: "in" | "out";
};

export type WireActionEvent = {
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  thread: string;
  messageId: string;
  actionId: string;
  value?: string;
  sender: { id: string; name: string; role: "admin" | "member"; isBot: boolean };
  time: string;
};

/** `user` of gateway.sock (DESIGN 6.8). */
export type WireUserInfo = {
  identity: string;
  userId: string;
  fullName: string;
  userName: string;
  isBot: boolean;
  avatarUrl?: string;
  email?: string;
};

/** `avatar` of gateway.sock (DESIGN 6.8): the image is saved in the workspace inbox. */
export type WireAvatar = {
  identity: string;
  path: string;
  mimeType: string;
  size: number;
};

export type ClassifierRule = { pattern: string; action: "allow" | "deny" };
export type ClassifierSettings = { enabled: boolean; rules: ClassifierRule[] };

export type HelloResult = {
  bindings: WireBinding[];
  admins: string[];
  classifier: ClassifierSettings;
  self: Record<string, string>;
};

export type PostParams = {
  target: string;
  markdown?: string;
  files?: { path: string; name?: string }[];
  card?: unknown;
  replyTo?: string;
};

export type TargetsResult = {
  targets: {
    channel: string;
    name: string | null;
    platform: string;
    isDM: boolean;
    threads: { thread: string; lastActiveAt: string }[];
  }[];
};

export type TurnNotification =
  | { active: true; origin: string | null; role: "admin" | "member" | "system"; startedAt: string }
  | { active: false };

/** Interface of the gateway methods used for sending, so callers can depend on it without the socket details. */
export interface GatewaySender {
  post(params: PostParams): Promise<{ ref: string }>;
}

type Pending = { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void };

type JsonRpcIncoming = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export interface GatewayClientEvents {
  hello: [result: HelloResult, reconnect: boolean];
  message: [message: WireMessage];
  action: [event: WireActionEvent];
  bindings: [bindings: WireBinding[]];
  admins: [admins: string[]];
  classifier: [settings: ClassifierSettings];
  disconnected: [];
  problem: [kind: "connect" | "hello", detail: string];
}

/** Answers a gateway request; a rejection is answered with -32000 and the error message. */
export type RequestHandler = (params: unknown) => Promise<unknown>;

const APP_ERROR = -32000;

export const RECONNECT_DELAY_MS = 1000;
export const SEND_WAIT_MS = 30_000;

/**
 * Newline-delimited JSON-RPC 2.0 client for gateway.sock. Reconnects every second; requests made while the
 * connection is down wait up to 30 seconds for it to come back.
 */
export class GatewayClient extends EventEmitter<GatewayClientEvents> implements GatewaySender {
  private socket: Socket | null = null;
  private helloDone = false;
  private everConnected = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly waiters = new Set<() => void>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private started = false;
  private closed = false;
  private buffer = "";
  private pendingNotifications: { method: string; params: unknown }[] = [];

  constructor(
    private readonly socketPath: string,
    private readonly ackState: () => AckState,
  ) {
    super();
  }

  get connected(): boolean {
    return this.helloDone;
  }

  start(): void {
    if (this.started) throw new Error("GatewayClient 已经启动");
    this.started = true;
    this.connect();
  }

  close(): void {
    this.closed = true;
    this.helloDone = false;
    this.pendingNotifications.length = 0;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
  }

  async request<T>(method: string, params: unknown, waitMs = SEND_WAIT_MS): Promise<T> {
    if (!this.helloDone) await this.waitConnected(method, waitMs);
    return this.send<T>(method, params);
  }

  /** Sends a notification when connected; returns false when there is no connection. */
  notify(method: string, params: unknown): boolean {
    if (!this.helloDone || !this.socket) return false;
    this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    return true;
  }

  post(params: PostParams): Promise<{ ref: string }> {
    return this.request<{ ref: string }>("post", params);
  }

  /** Registers the handler of a request the gateway sends (DESIGN 6.8). */
  handle(method: string, handler: RequestHandler): void {
    if (this.requestHandlers.has(method)) throw new Error(`gateway 请求 ${method} 已经有处理函数`);
    this.requestHandlers.set(method, handler);
  }

  private waitConnected(method: string, waitMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.delete(done);
        reject(new Error(`gateway 未连接，等待 ${Math.round(waitMs / 1000)} 秒后仍未恢复（${method}）`));
      }, waitMs);
      this.waiters.add(done);
    });
  }

  private send<T>(method: string, params: unknown, socket: Socket | null = this.socket): Promise<T> {
    if (!socket) return Promise.reject(new Error(`gateway 未连接（${method}）`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private connect(): void {
    if (this.closed) return;
    const socket = createConnection(this.socketPath);
    this.socket = socket;
    this.helloDone = false;
    this.pendingNotifications.length = 0;
    this.buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      const { acked, done } = this.ackState();
      const params = acked === null ? { done } : { ackedSeq: acked, done };
      this.send<HelloResult>("hello", params, socket).then(
        (result) => {
          if (this.socket !== socket) return;
          this.helloDone = true;
          const reconnect = this.everConnected;
          this.everConnected = true;
          for (const waiter of [...this.waiters]) waiter();
          this.emit("hello", result, reconnect);
          const queued = this.pendingNotifications.splice(0);
          for (const notification of queued) {
            if (this.socket !== socket || !this.helloDone) break;
            this.dispatchNotification(notification.method, notification.params);
          }
        },
        (error: Error) => {
          // The gateway refuses a second connection; reconnect later (DESIGN 3).
          if (this.socket !== socket) return;
          this.pendingNotifications.length = 0;
          this.emit("problem", "hello", error.message);
          socket.destroy();
        },
      );
    });
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!this.helloDone) this.emit("problem", "connect", `${error.code ?? ""} ${error.message}`.trim());
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      const wasConnected = this.helloDone;
      this.helloDone = false;
      this.pendingNotifications.length = 0;
      const failed = [...this.pending.values()];
      this.pending.clear();
      for (const entry of failed) entry.reject(new Error(`gateway 连接断开（${entry.method}）`));
      if (wasConnected) this.emit("disconnected");
      if (!this.closed) this.reconnectTimer = setTimeout(() => this.connect(), RECONNECT_DELAY_MS);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim() !== "") this.onLine(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    const message = JSON.parse(line) as JsonRpcIncoming;
    if (message.method !== undefined && (message.id === undefined || message.id === null)) {
      this.onNotification(message.method, message.params);
      return;
    }
    if (message.method !== undefined) {
      this.onRequest(message.id as number | string, message.method, message.params);
      return;
    }
    if (typeof message.id !== "number") throw new Error(`gateway 发来无法识别的记录：${line}`);
    const entry = this.pending.get(message.id);
    if (!entry) throw new Error(`gateway 的响应没有对应的请求：${line}`);
    this.pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  }

  private onNotification(method: string, params: unknown): void {
    if (!this.helloDone) {
      this.pendingNotifications.push({ method, params });
      return;
    }
    this.dispatchNotification(method, params);
  }

  private dispatchNotification(method: string, params: unknown): void {
    switch (method) {
      case "message":
        this.emit("message", params as WireMessage);
        return;
      case "action":
        this.emit("action", params as WireActionEvent);
        return;
      case "bindings.changed":
        this.emit("bindings", (params as { bindings: WireBinding[] }).bindings);
        return;
      case "admins.changed":
        this.emit("admins", (params as { admins: string[] }).admins);
        return;
      case "classifier.changed":
        this.emit("classifier", params as ClassifierSettings);
        return;
      default:
        throw new Error(`gateway 发来未知的通知：${method}`);
    }
  }

  /** Requests from the gateway (DESIGN 6.8); the response goes back on the connection the request came from. */
  private onRequest(id: number | string, method: string, params: unknown): void {
    const socket = this.socket;
    const handler = this.requestHandlers.get(method);
    if (!handler) throw new Error(`gateway 发来未知的请求：${method}`);
    const respond = (body: { result: unknown } | { error: { code: number; message: string } }) => {
      // A closed connection drops the response; the gateway already failed the request.
      if (this.socket !== socket || socket === null) return;
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
    };
    handler(params).then(
      (result) => respond({ result }),
      (error: unknown) => respond({ error: { code: APP_ERROR, message: error instanceof Error ? error.message : String(error) } }),
    );
  }
}
