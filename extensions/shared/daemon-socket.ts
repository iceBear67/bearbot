import { request as httpRequest, type IncomingMessage } from "node:http";

const BRIDGE_INSTANCE_KEY = Symbol.for("bearbot-im.bridge");
const POST_TIMEOUT_MS = 3000;
const WARN_THROTTLE_MS = 60_000;

/**
 * 解析当前进程使用的 bearbot-ui 上报套接字（ingest.sock）路径：
 * bearbot-im 读取并清理环境变量后，由进程级 bridge 配置提供；
 * 独立加载扩展（例如单元测试）时读取 BEARBOT_UI_INGEST_SOCKET。
 */
export function resolveUIIngestSocket(env: NodeJS.ProcessEnv = process.env): string {
  const store = globalThis as unknown as Record<symbol, { config?: { uiIngestSocket?: unknown } } | undefined>;
  const fromBridge = store[BRIDGE_INSTANCE_KEY]?.config?.uiIngestSocket;
  if (typeof fromBridge === "string" && fromBridge !== "") return fromBridge;
  return env.BEARBOT_UI_INGEST_SOCKET ?? "";
}

export async function readResponseBody(res: IncomingMessage): Promise<string> {
  res.setEncoding("utf8");
  let text = "";
  for await (const chunk of res) text += chunk;
  return text;
}

export function unixHttpRequest(options: {
  socketPath: string;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ status: number | undefined; body: string }> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.path,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
        headers: payload === undefined
          ? {}
          : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (res) => {
        readResponseBody(res).then(
          (body) => resolve({ status: res.statusCode, body }),
          reject,
        );
      },
    );
    if (options.timeoutMs !== undefined) req.on("timeout", () => req.destroy(new Error("请求超时")));
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export interface QueuedPostOptions {
  /** 指定时按该键串行保序发送；省略时直接异步发送。 */
  queueKey?: string;
  /** 若队列末尾元素具有相同的 coalesceKind，则覆盖末尾元素的 payload。 */
  coalesceKind?: string;
  /** 队列达到上限时优先丢弃的条目判定。 */
  isDroppable?: (kind?: string) => boolean;
  /** 队列上限；省略时不限长度。 */
  maxQueue?: number;
}

interface QueuedItem {
  path: string;
  kind?: string;
  payload: string;
}

interface KeyQueue {
  pending: QueuedItem[];
  inFlight: boolean;
}

/** 面向 Unix 套接字的 JSON 事件上报器：支持直接异步发送与按 key 串行保序队列，失败仅节流写 stderr。 */
export class UnixEventReporter {
  private lastWarnAt = 0;
  private readonly disabled: boolean;
  private readonly queues = new Map<string, KeyQueue>();

  constructor(
    private readonly socketPath: string,
    private readonly label: string,
    disabled = false,
  ) {
    this.disabled = disabled || socketPath === "";
  }

  post(path: string, body: unknown, options?: QueuedPostOptions): void {
    if (this.disabled) return;
    let payload: string;
    try {
      payload = JSON.stringify(body);
    } catch {
      return;
    }
    const queueKey = options?.queueKey;
    if (queueKey === undefined) {
      this.send(path, payload);
      return;
    }
    let queue = this.queues.get(queueKey);
    if (!queue) {
      queue = { pending: [], inFlight: false };
      this.queues.set(queueKey, queue);
    }
    const kind = options?.coalesceKind;
    const last = queue.pending[queue.pending.length - 1];
    if (kind !== undefined && last && last.kind === kind && last.path === path) {
      last.payload = payload;
    } else {
      if (options?.maxQueue !== undefined && queue.pending.length >= options.maxQueue) {
        const dropIdx = options.isDroppable
          ? queue.pending.findIndex((item) => options.isDroppable!(item.kind))
          : -1;
        if (dropIdx >= 0) queue.pending.splice(dropIdx, 1);
        else queue.pending.shift();
      }
      queue.pending.push({ path, kind, payload });
    }
    if (!queue.inFlight) this.drain(queueKey, queue);
  }

  private drain(key: string, queue: KeyQueue): void {
    const item = queue.pending.shift();
    if (!item) {
      queue.inFlight = false;
      this.queues.delete(key);
      return;
    }
    queue.inFlight = true;
    this.send(item.path, item.payload, () => this.drain(key, queue));
  }

  private send(path: string, payload: string, onDone?: () => void): void {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      onDone?.();
    };
    const req = httpRequest(
      {
        socketPath: this.socketPath,
        method: "POST",
        path,
        timeout: POST_TIMEOUT_MS,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.resume();
        res.once("end", finish);
        res.once("close", finish);
        res.once("error", finish);
      },
    );
    req.on("timeout", () => req.destroy(new Error("上报超时")));
    req.on("error", (err) => {
      const now = Date.now();
      if (now - this.lastWarnAt >= WARN_THROTTLE_MS) {
        this.lastWarnAt = now;
        process.stderr.write(`${this.label}：上报 ${path} 失败（不影响运行）：${err.message}\n`);
      }
      finish();
    });
    req.on("close", finish);
    req.end(payload);
  }
}
