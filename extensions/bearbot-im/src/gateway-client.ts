import { EventEmitter } from "node:events";
import { createConnection } from "node:net";
import {
  type ClassifierRule,
  type ClassifierSettings,
  createLineReader,
  type HelloResult,
  JsonRpcConnection,
  type PlatformCallResult,
  type PlatformListResult,
  type PostParams,
  type RpcLogger,
  type TargetsResult,
  type TurnNotification,
  type WireActionEvent,
  type WireAttachment,
  type WireAvatar,
  type WireBinding,
  type WireMessage,
  type WirePlatformExtension,
  type WireUserInfo,
} from "../../../packages/protocol/index.mjs";
import type { AckState } from "./pipeline.ts";

export { createLineReader };
export type {
  ClassifierRule,
  ClassifierSettings,
  HelloResult,
  PlatformCallResult,
  PlatformListResult,
  PostParams,
  TargetsResult,
  TurnNotification,
  WireActionEvent,
  WireAttachment,
  WireAvatar,
  WireBinding,
  WireMessage,
  WirePlatformExtension,
  WireUserInfo,
};

export interface GatewaySender {
  post(params: PostParams): Promise<{ ref: string }>;
}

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

export type RequestHandler = (params: unknown) => Promise<unknown>;

export const RECONNECT_DELAY_MS = 1000;
export const SEND_WAIT_MS = 30_000;

const SILENT_LOGGER: RpcLogger = { warn() {}, error() {} };
const NOTIFICATIONS = ["message", "action", "bindings.changed", "admins.changed", "classifier.changed"] as const;

export class GatewayClient extends EventEmitter<GatewayClientEvents> implements GatewaySender {
  private conn: JsonRpcConnection | null = null;
  private helloDone = false;
  private everConnected = false;
  private readonly waiters = new Set<() => void>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private started = false;
  private closed = false;
  private pendingNotifications: { method: string; params: unknown }[] = [];

  constructor(private readonly socketPath: string, private readonly ackState: () => AckState) {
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
    this.conn?.destroy();
  }

  async request<T>(method: string, params: unknown, waitMs = SEND_WAIT_MS): Promise<T> {
    if (!this.helloDone) await this.waitConnected(method, waitMs);
    if (!this.conn) throw new Error(`gateway 未连接（${method}）`);
    return (await this.conn.request(method, params)) as T;
  }

  notify(method: string, params: unknown): boolean {
    if (!this.helloDone || !this.conn) return false;
    this.conn.notify(method, params);
    return true;
  }

  post(params: PostParams): Promise<{ ref: string }> {
    return this.request<{ ref: string }>("post", params);
  }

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

  private connect(): void {
    if (this.closed) return;
    const socket = createConnection(this.socketPath);
    const notifications = Object.fromEntries(
      NOTIFICATIONS.map((method) => [
        method,
        (params: unknown) => {
          if (!this.helloDone) this.pendingNotifications.push({ method, params });
          else this.dispatchNotification(method, params);
        },
      ]),
    );
    const requests = new Proxy<Record<string, (params: unknown) => Promise<unknown>>>(
      {},
      { get: (_, prop) => (typeof prop === "string" ? this.requestHandlers.get(prop) : undefined) },
    );
    const conn = new JsonRpcConnection(socket, { name: "gateway", logger: SILENT_LOGGER, requests, notifications });
    this.conn = conn;
    this.helloDone = false;
    this.pendingNotifications.length = 0;

    socket.on("connect", () => {
      const { acked, done } = this.ackState();
      conn.request("hello", acked === null ? { done } : { ackedSeq: acked, done }).then(
        (result) => {
          if (this.conn !== conn) return;
          this.helloDone = true;
          const reconnect = this.everConnected;
          this.everConnected = true;
          for (const waiter of [...this.waiters]) waiter();
          this.emit("hello", result as HelloResult, reconnect);
          for (const n of this.pendingNotifications.splice(0)) {
            if (this.conn !== conn || !this.helloDone) break;
            this.dispatchNotification(n.method, n.params);
          }
        },
        (error: Error) => {
          // The gateway refuses a second connection; reconnect later (DESIGN 3).
          if (this.conn !== conn) return;
          this.pendingNotifications.length = 0;
          this.emit("problem", "hello", error.message);
          conn.destroy();
        },
      );
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!this.helloDone) this.emit("problem", "connect", `${error.code ?? ""} ${error.message}`.trim());
    });
    conn.onClosed(() => {
      if (this.conn !== conn) return;
      this.conn = null;
      const wasConnected = this.helloDone;
      this.helloDone = false;
      this.pendingNotifications.length = 0;
      if (wasConnected) this.emit("disconnected");
      if (!this.closed) this.reconnectTimer = setTimeout(() => this.connect(), RECONNECT_DELAY_MS);
    });
  }

  private dispatchNotification(method: string, params: unknown): void {
    switch (method) {
      case "message": this.emit("message", params as WireMessage); return;
      case "action": this.emit("action", params as WireActionEvent); return;
      case "bindings.changed": this.emit("bindings", (params as { bindings: WireBinding[] }).bindings); return;
      case "admins.changed": this.emit("admins", (params as { admins: string[] }).admins); return;
      case "classifier.changed": this.emit("classifier", params as ClassifierSettings); return;
    }
  }
}
