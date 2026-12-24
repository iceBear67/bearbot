import { StringDecoder } from "node:string_decoder";

export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const APP_ERROR = -32000;
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

export const AGENT_WIRE_STATES = Object.freeze([
  "stopped",
  "starting",
  "running",
  "draining",
  "restarting",
  "incident",
  "repairing",
  "resuming",
  "maintenance",
  "rolling_back",
]);

export const MAINTENANCE_STATES = new Set([
  "incident",
  "repairing",
  "resuming",
  "rolling_back",
  "maintenance",
]);

export function createLineReader(onLine, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LINE_BYTES;
  const onOverflow = options.onOverflow;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let bufferBytes = 0;
  let overflowed = false;

  const triggerOverflow = (bytes) => {
    buffer = "";
    bufferBytes = 0;
    overflowed = true;
    if (onOverflow) {
      onOverflow(bytes, maxBytes);
      return;
    }
    throw new RangeError(`line length ${bytes} exceeds maximum ${maxBytes} bytes`);
  };

  return (chunk) => {
    if (overflowed) return;
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (let nl; (nl = text.indexOf("\n", start)) >= 0; ) {
      const piece = text.slice(start, nl);
      const lineBytes = bufferBytes + Buffer.byteLength(piece, "utf8");
      if (lineBytes > maxBytes) {
        triggerOverflow(lineBytes);
        return;
      }
      const raw = buffer === "" ? piece : buffer + piece;
      buffer = "";
      bufferBytes = 0;
      start = nl + 1;
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.trim() !== "" && onLine(line) === false) return;
    }
    const tail = start === 0 ? text : text.slice(start);
    if (tail !== "") {
      const nextBytes = bufferBytes + Buffer.byteLength(tail, "utf8");
      if (nextBytes > maxBytes) {
        triggerOverflow(nextBytes);
        return;
      }
      buffer += tail;
      bufferBytes = nextBytes;
    }
  };
}

export class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "RpcError";
  }
}

function formatError(e) {
  if (e instanceof Error) {
    const code = e.code;
    return typeof code === "string" && code !== "" && !e.message.includes(code) ? `${code}: ${e.message}` : e.message;
  }
  return String(e);
}

export class JsonRpcConnection {
  #socket;
  #options;
  #nextId = 1;
  #pending = new Map();
  #closed = false;
  #closeListeners = [];

  constructor(socket, options) {
    this.#socket = socket;
    this.#options = options;
    socket.setEncoding("utf8");
    socket.on(
      "data",
      createLineReader((line) => this.#onLine(line), {
        maxBytes: options.maxLineBytes,
        onOverflow: (bytes, maxBytes) => {
          this.#options.logger.error({ connection: this.#options.name, bytes, maxBytes }, "line too long, closing connection");
          this.#socket.destroy();
        },
      }),
    );
    socket.on("error", (e) => options.logger.warn({ connection: options.name, err: e }, "connection error"));
    socket.on("close", () => this.#onClose());
  }

  get closed() {
    return this.#closed;
  }

  onClosed(listener) {
    this.#closeListeners.push(listener);
  }

  request(method, params) {
    if (this.#closed) return Promise.reject(new RpcError(APP_ERROR, `${this.#options.name} 连接已断开`));
    const n = this.#nextId++;
    const id = this.#options.idPrefix ? `${this.#options.idPrefix}${n}` : n;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) {
    if (!this.#closed) this.#write({ jsonrpc: "2.0", method, params });
  }

  destroy() {
    this.#socket.destroy();
  }

  #write(message) {
    this.#socket.write(`${JSON.stringify(message)}\n`);
  }

  #onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      this.#options.logger.error({ connection: this.#options.name, line, err: e }, "invalid JSON, closing connection");
      this.#socket.destroy();
      return false;
    }
    this.#dispatch(msg);
    return !this.#socket.destroyed;
  }

  #dispatch(msg) {
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      this.#options.logger.error({ connection: this.#options.name, msg }, "invalid JSON-RPC message, closing connection");
      this.#socket.destroy();
      return;
    }
    const isId = typeof msg.id === "string" || typeof msg.id === "number";
    if (typeof msg.method === "string") {
      if (msg.id == null) this.#handleNotification(msg.method, msg.params);
      else if (isId) this.#handleRequest(msg.id, msg.method, msg.params);
      else {
        this.#options.logger.error({ connection: this.#options.name, msg }, "invalid request id, closing connection");
        this.#socket.destroy();
      }
      return;
    }
    if (isId && ("result" in msg || "error" in msg)) {
      const p = this.#pending.get(msg.id);
      if (!p) {
        this.#options.logger.warn({ connection: this.#options.name, id: msg.id }, "response to unknown request");
        return;
      }
      this.#pending.delete(msg.id);
      if (msg.error) {
        const message = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        p.reject(new RpcError(typeof msg.error.code === "number" ? msg.error.code : APP_ERROR, message));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    this.#options.logger.error({ connection: this.#options.name, msg }, "unexpected JSON-RPC message, closing connection");
    this.#socket.destroy();
  }

  #handleNotification(method, params) {
    const handler = this.#options.notifications?.[method];
    if (!handler) {
      this.#options.logger.warn({ connection: this.#options.name, method }, "unknown notification");
      return;
    }
    Promise.resolve()
      .then(() => handler(params, this))
      .catch((e) => {
        this.#options.logger.error({ connection: this.#options.name, method, params, err: e }, "notification rejected");
      });
  }

  #handleRequest(id, method, params) {
    const handler = this.#options.requests[method];
    if (!handler) {
      this.#respondError(id, new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`));
      return;
    }
    Promise.resolve()
      .then(() => handler(params, this))
      .then(
        (result) => {
          if (!this.#closed) this.#write({ jsonrpc: "2.0", id, result: result ?? {} });
        },
        (e) => {
          if (!(e instanceof RpcError)) this.#options.logger.error({ connection: this.#options.name, method, err: e }, "request failed");
          this.#respondError(id, e instanceof RpcError ? e : new RpcError(APP_ERROR, formatError(e)));
        },
      );
  }

  #respondError(id, e) {
    if (!this.#closed) this.#write({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message } });
  }

  #onClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) {
      p.reject(new RpcError(APP_ERROR, `${this.#options.name} 连接已断开，请求 ${p.method} 没有得到响应`));
    }
    this.#pending.clear();
    for (const l of this.#closeListeners) l();
  }
}
