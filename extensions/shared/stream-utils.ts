export const THOUGHT_THROTTLE_MS = 200;
export const TEXT_THROTTLE_MS = 150;
export const MAX_STREAM_TEXT = 16_000;
export const ARGS_MAX_CHARS = 300;
export const RESULT_MAX_CHARS = 500;

export function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("");
}

export function summarizeArgs(args: unknown, maxChars = ARGS_MAX_CHARS): string {
  if (args === undefined || args === null) return "";
  try {
    return truncateText(typeof args === "string" ? args : JSON.stringify(args), maxChars);
  } catch {
    return "";
  }
}

export function summarizeResult(result: unknown, maxChars = RESULT_MAX_CHARS): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return truncateText(result, maxChars);
  if (typeof result === "object" && "content" in result) {
    const text = extractText((result as { content?: unknown }).content);
    if (text) return truncateText(text, maxChars);
  }
  try {
    return truncateText(JSON.stringify(result), maxChars);
  } catch {
    return "";
  }
}

/**
 * 节流的思考/正文流式推送器：pi 与 ACP 后端共用。
 * 单活跃流状态机保证切换思考/正文或触发 flush 时先同步发送旧类型未推送尾部，且只发送发生变更的内容。
 */
export class ThrottledStreamEmitter {
  private activeKind: "thinking" | "text" | null = null;
  private buf = "";
  private dirty = false;
  private lastPush = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly emit: (kind: "thinking" | "text", text: string) => void,
    private readonly transform: (text: string) => string = (text) => text,
  ) {}

  thinking(text: string): void {
    this.update("thinking", text, THOUGHT_THROTTLE_MS);
  }

  text(text: string): void {
    this.update("text", text, TEXT_THROTTLE_MS);
  }

  resetBuffers(): void {
    this.flush();
    this.lastPush = 0;
  }

  flush(): void {
    if (this.dirty && this.activeKind !== null && this.buf !== "") {
      this.pushActive();
    } else {
      this.clearTimer();
    }
    this.activeKind = null;
    this.buf = "";
    this.dirty = false;
  }

  clear(): void {
    this.clearTimer();
    this.activeKind = null;
    this.buf = "";
    this.dirty = false;
    this.lastPush = 0;
  }

  private update(kind: "thinking" | "text", text: string, throttleMs: number): void {
    const formatted = truncateText(this.transform(text), MAX_STREAM_TEXT);
    if (formatted === "") return;
    if (this.activeKind !== null && this.activeKind !== kind) this.flush();
    const isNewKind = this.activeKind !== kind;
    this.activeKind = kind;
    if (!isNewKind && formatted === this.buf) return;
    this.buf = formatted;
    this.dirty = true;
    const elapsed = Date.now() - this.lastPush;
    if (isNewKind || elapsed >= throttleMs) {
      this.pushActive();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.pushActive(), Math.max(0, throttleMs - elapsed));
      this.timer.unref();
    }
  }

  private pushActive(): void {
    this.clearTimer();
    if (!this.dirty || this.activeKind === null || this.buf === "") return;
    const kind = this.activeKind;
    const text = this.buf;
    this.dirty = false;
    this.lastPush = Date.now();
    this.emit(kind, text);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** 固定尾部窗口的节流增量缓冲器：供 bearbot-telemetry 推送思考与正文增量。 */
export class ThrottledDeltaBuffer {
  private buf = "";
  private lastPush = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly throttleMs: number,
    private readonly maxChars: number,
    private readonly onPush: (text: string, ts: number) => void,
    private readonly immediateFirst = false,
  ) {}

  append(delta: string): void {
    const firstChunk = this.buf.length === 0;
    this.buf += delta;
    if (this.buf.length > this.maxChars) this.buf = this.buf.slice(-this.maxChars);
    const elapsed = Date.now() - this.lastPush;
    if ((this.immediateFirst && firstChunk) || elapsed >= this.throttleMs) {
      this.pushNow();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.pushNow(), this.throttleMs - elapsed);
      this.timer.unref();
    }
  }

  cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  reset(): void {
    this.cancelTimer();
    this.buf = "";
  }

  private pushNow(): void {
    this.cancelTimer();
    this.lastPush = Date.now();
    this.onPush(this.buf, this.lastPush);
  }
}
