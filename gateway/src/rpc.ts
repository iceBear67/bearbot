import { chmodSync, chownSync, lstatSync, unlinkSync } from "node:fs";
import type { Server, Socket } from "node:net";
import { z } from "zod";
import { errorText, type PinoLogger } from "./log.ts";

export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const APP_ERROR = -32000;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export type RequestHandler = (params: unknown, conn: JsonRpcConnection) => unknown;
export type NotificationHandler = (params: unknown, conn: JsonRpcConnection) => void;

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string };
type Incoming = { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };

export class JsonRpcConnection {
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<string | number, Pending>();
  private closedFlag = false;
  private readonly closeListeners: (() => void)[] = [];

  constructor(
    private readonly socket: Socket,
    private readonly options: {
      name: string;
      logger: PinoLogger;
      idPrefix?: string;
      requests: Record<string, RequestHandler>;
      notifications?: Record<string, NotificationHandler>;
    },
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (e) => options.logger.warn({ connection: options.name, err: e }, "connection error"));
    socket.on("close", () => this.onClose());
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  onClosed(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closedFlag) return Promise.reject(new RpcError(APP_ERROR, `${this.options.name} 连接已断开`));
    const n = this.nextId++;
    const id = this.options.idPrefix ? `${this.options.idPrefix}${n}` : n;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closedFlag) this.write({ jsonrpc: "2.0", method, params });
  }

  destroy(): void {
    this.socket.destroy();
  }

  private write(message: object): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (let nl: number; (nl = this.buffer.indexOf("\n")) >= 0; ) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim() === "") continue;
      let msg: Incoming;
      try {
        msg = JSON.parse(line) as Incoming;
      } catch (e) {
        this.options.logger.error({ connection: this.options.name, line, err: e }, "invalid JSON, closing connection");
        this.socket.destroy();
        return;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Incoming): void {
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      this.options.logger.error({ connection: this.options.name, msg }, "invalid JSON-RPC message, closing connection");
      this.socket.destroy();
      return;
    }
    const isId = typeof msg.id === "string" || typeof msg.id === "number";
    if (typeof msg.method === "string") {
      if (msg.id == null) this.handleNotification(msg.method, msg.params);
      else if (isId) this.handleRequest(msg.id as string | number, msg.method, msg.params);
      else {
        this.options.logger.error({ connection: this.options.name, msg }, "invalid request id, closing connection");
        this.socket.destroy();
      }
      return;
    }
    if (isId && ("result" in msg || "error" in msg)) {
      const id = msg.id as string | number;
      const p = this.pending.get(id);
      if (!p) {
        this.options.logger.warn({ connection: this.options.name, id }, "response to unknown request");
        return;
      }
      this.pending.delete(id);
      if (msg.error) {
        const message = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        p.reject(new RpcError(typeof msg.error.code === "number" ? msg.error.code : APP_ERROR, message));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    this.options.logger.error({ connection: this.options.name, msg }, "unexpected JSON-RPC message, closing connection");
    this.socket.destroy();
  }

  private handleNotification(method: string, params: unknown): void {
    const handler = this.options.notifications?.[method];
    if (!handler) {
      this.options.logger.warn({ connection: this.options.name, method }, "unknown notification");
      return;
    }
    try {
      handler(params, this);
    } catch (e) {
      this.options.logger.error({ connection: this.options.name, method, params, err: e }, "notification rejected");
    }
  }

  private handleRequest(id: string | number, method: string, params: unknown): void {
    const handler = this.options.requests[method];
    if (!handler) {
      this.respondError(id, new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`));
      return;
    }
    Promise.resolve()
      .then(() => handler(params, this))
      .then(
        (result) => {
          if (!this.closedFlag) this.write({ jsonrpc: "2.0", id, result: result ?? {} });
        },
        (e: unknown) => {
          if (!(e instanceof RpcError)) this.options.logger.error({ connection: this.options.name, method, err: e }, "request failed");
          this.respondError(id, e instanceof RpcError ? e : new RpcError(APP_ERROR, errorText(e)));
        },
      );
  }

  private respondError(id: string | number, e: RpcError): void {
    if (!this.closedFlag) this.write({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message } });
  }

  private onClose(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    for (const p of this.pending.values()) {
      p.reject(new RpcError(APP_ERROR, `${this.options.name} 连接已断开，请求 ${p.method} 没有得到响应`));
    }
    this.pending.clear();
    for (const l of this.closeListeners) l();
  }
}

export const nonEmptyString = z.string().min(1);

export function parseParams<T extends z.ZodType>(schema: T, params: unknown): z.infer<T> {
  const result = schema.safeParse(params ?? {});
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new RpcError(INVALID_PARAMS, `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`);
  }
  return result.data;
}

export async function listenUnix(server: Server, path: string, mode: number, gid?: number): Promise<void> {
  try {
    const st = lstatSync(path);
    if (!st.isSocket()) throw new Error(`${path} exists and is not a socket`);
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const previous = process.umask(0o777 & ~mode);
    try {
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(previous);
    }
  });
  chmodSync(path, mode);
  if (gid !== undefined) chownSync(path, process.getuid!(), gid);
}

export function closeServer(server: Server): Promise<void> {
  return server.listening ? new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))) : Promise.resolve();
}
