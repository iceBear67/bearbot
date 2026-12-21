import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";
import type { ActionEvent, Attachment, Avatar, Binding, InboundMessage, UserProfile } from "../../../sdk/index.ts";
import { errorMessage } from "./diagnostics.ts";
import type { AckState } from "./pipeline.ts";


export type WireBinding = Omit<Binding, "name"> & { name: string | null; prefix: string | null; interrupt: "queue" | "steer" };
export type WireAttachment = Attachment & { data?: string };
export type WireMessage = Omit<InboundMessage, "attachments" | "context" | "meta"> & { attachments: WireAttachment[]; direction?: "in" | "out" };
export type WireActionEvent = ActionEvent;
export type WireUserInfo = Omit<UserProfile, "id"> & { identity: string };
export type WireAvatar = Avatar & { identity: string };
export type ClassifierRule = { pattern: string; action: "allow" | "deny" };
export type ClassifierSettings = { enabled: boolean; rules: ClassifierRule[] };
export type HelloResult = { bindings: WireBinding[]; admins: string[]; classifier: ClassifierSettings; self: Record<string, string> };
export type PostParams = { target: string; markdown?: string; files?: { path: string; name?: string }[]; card?: unknown; replyTo?: string };
export type TargetsResult = {
  targets: { channel: string; name: string | null; platform: string; isDM: boolean; threads: { thread: string; lastActiveAt: string }[] }[];
};
export type TurnNotification =
  | { active: true; origin: string | null; role: "admin" | "member" | "system"; startedAt: string }
  | { active: false };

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

type Pending = { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void };
type JsonRpcIncoming = {
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

const APP_ERROR = -32000;
export const RECONNECT_DELAY_MS = 1000;
export const SEND_WAIT_MS = 30_000;

export function createLineReader(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\n"); i !== -1; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (line.trim() !== "") onLine(line);
    }
  };
}

const writeRpc = (socket: Socket, payload: Record<string, unknown>): void => {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
};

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
    this.socket?.destroy();
  }

  async request<T>(method: string, params: unknown, waitMs = SEND_WAIT_MS): Promise<T> {
    if (!this.helloDone) await this.waitConnected(method, waitMs);
    return this.send<T>(method, params);
  }

  notify(method: string, params: unknown): boolean {
    if (!this.helloDone || !this.socket) return false;
    writeRpc(this.socket, { method, params });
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

  private send<T>(method: string, params: unknown, socket: Socket | null = this.socket): Promise<T> {
    if (!socket) return Promise.reject(new Error(`gateway 未连接（${method}）`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
      writeRpc(socket, { id, method, params });
    });
  }

  private connect(): void {
    if (this.closed) return;
    const socket = createConnection(this.socketPath);
    this.socket = socket;
    this.helloDone = false;
    this.pendingNotifications.length = 0;
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      const { acked, done } = this.ackState();
      this.send<HelloResult>("hello", acked === null ? { done } : { ackedSeq: acked, done }, socket).then(
        (result) => {
          if (this.socket !== socket) return;
          this.helloDone = true;
          const reconnect = this.everConnected;
          this.everConnected = true;
          for (const waiter of [...this.waiters]) waiter();
          this.emit("hello", result, reconnect);
          for (const n of this.pendingNotifications.splice(0)) {
            if (this.socket !== socket || !this.helloDone) break;
            this.dispatchNotification(n.method, n.params);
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
    socket.on("data", createLineReader((line) => this.onLine(line)));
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

  private onLine(line: string): void {
    const msg = JSON.parse(line) as JsonRpcIncoming;
    if (msg.method !== undefined) {
      if (msg.id === undefined || msg.id === null) {
        if (!this.helloDone) this.pendingNotifications.push({ method: msg.method, params: msg.params });
        else this.dispatchNotification(msg.method, msg.params);
      } else {
        this.onRequest(msg.id, msg.method, msg.params);
      }
      return;
    }
    if (typeof msg.id !== "number") throw new Error(`gateway 发来无法识别的记录：${line}`);
    const entry = this.pending.get(msg.id);
    if (!entry) throw new Error(`gateway 的响应没有对应的请求：${line}`);
    this.pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result);
  }

  private dispatchNotification(method: string, params: unknown): void {
    switch (method) {
      case "message": this.emit("message", params as WireMessage); return;
      case "action": this.emit("action", params as WireActionEvent); return;
      case "bindings.changed": this.emit("bindings", (params as { bindings: WireBinding[] }).bindings); return;
      case "admins.changed": this.emit("admins", (params as { admins: string[] }).admins); return;
      case "classifier.changed": this.emit("classifier", params as ClassifierSettings); return;
      default: throw new Error(`gateway 发来未知的通知：${method}`);
    }
  }

  private onRequest(id: number | string, method: string, params: unknown): void {
    const socket = this.socket;
    const handler = this.requestHandlers.get(method);
    if (!handler) throw new Error(`gateway 发来未知的请求：${method}`);
    const respond = (body: Record<string, unknown>) => {
      if (this.socket === socket && socket !== null) writeRpc(socket, { id, ...body });
    };
    handler(params).then(
      (result) => respond({ result }),
      (error: unknown) => respond({ error: { code: APP_ERROR, message: errorMessage(error) } }),
    );
  }
}
