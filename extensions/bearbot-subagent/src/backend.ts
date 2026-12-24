import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SubagentRole } from "../../shared/classifier-bridge.ts";
import type { SubagentDefinition } from "./definitions.ts";
import type { SubagentEvent } from "./report.ts";
import type { RunRecord } from "./resume.ts";
import type { SubagentRunDeps } from "./runner.ts";

export const THOUGHT_THROTTLE_MS = 200;
export const TEXT_THROTTLE_MS = 150;
export const MAX_EVENTS_TEXT = 16_000;
export const ARGS_MAX_CHARS = 300;
export const RESULT_MAX_CHARS = 500;

export function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function summarizeArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  try {
    return truncateText(typeof args === "string" ? args : JSON.stringify(args), ARGS_MAX_CHARS);
  } catch {
    return "";
  }
}

/**
 * 节流的思考/正文流式推送器：pi 与 ACP 后端共用，避免在两个后端里重复维护定时器与缓冲。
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
    const formatted = truncateText(this.transform(text), MAX_EVENTS_TEXT);
    if (formatted === "") return;
    if (this.activeKind !== null && this.activeKind !== kind) {
      this.flush();
    }
    const isNewKind = this.activeKind !== kind;
    this.activeKind = kind;
    if (!isNewKind && formatted === this.buf) return;
    this.buf = formatted;
    this.dirty = true;
    const now = Date.now();
    const elapsed = now - this.lastPush;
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

export interface SubagentBackendContext {
  readonly runId: string;
  readonly def: SubagentDefinition;
  readonly task: string;
  readonly role: SubagentRole;
  readonly origin: string;
  readonly deps: SubagentRunDeps;
  readonly attachedFiles: readonly string[];
  readonly promptText: string;
  readonly sessionManager: SessionManager | null;
  readonly resumeRecord: RunRecord | null;
  readonly resumeInstruction: string | null;
  readonly signal: AbortSignal;
  isStopping(): boolean;
  emit(kind: SubagentEvent["kind"], fields?: Partial<SubagentEvent>): void;
  addTurn(): void;
  addToolCall(): void;
  addTokens(tokens: number): void;
  setAcpSessionId(sessionId: string): void;
  persistRunning(): void;
}

export interface SubagentBackendHandle {
  /** 执行完成时以最终文字结果 resolve；失败、超时或被停止时 reject。 */
  readonly done: Promise<{ summary: string }>;
  /** 在运行过程中向子代理发送实时引导指令（宿主 → 子代理/远程 agent）。 */
  steer(message: string): Promise<void>;
  /** 中止当前运行；reason 仅供诊断。 */
  cancel(reason: string): void;
  /** 释放底层会话、子进程与监听资源。 */
  dispose(): void;
}

export interface SubagentBackend {
  start(toolNames: string[], ctx: SubagentBackendContext): SubagentBackendHandle;
}
