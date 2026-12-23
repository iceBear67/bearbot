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
 */
export class ThrottledStreamEmitter {
  private thinkingBuf = "";
  private textBuf = "";
  private lastThinkingPush = 0;
  private lastTextPush = 0;
  private thinkingTimer: NodeJS.Timeout | null = null;
  private textTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly emit: (kind: "thinking" | "text", text: string) => void,
    private readonly transform: (text: string) => string = (text) => text,
  ) {}

  thinking(text: string): void {
    this.thinkingBuf = truncateText(this.transform(text), MAX_EVENTS_TEXT);
    const now = Date.now();
    const elapsed = now - this.lastThinkingPush;
    if (elapsed >= THOUGHT_THROTTLE_MS) this.pushThinking();
    else if (!this.thinkingTimer) {
      this.thinkingTimer = setTimeout(() => this.pushThinking(), THOUGHT_THROTTLE_MS - elapsed);
      this.thinkingTimer.unref();
    }
  }

  text(text: string): void {
    this.textBuf = truncateText(this.transform(text), MAX_EVENTS_TEXT);
    if (this.textBuf === "") return;
    const now = Date.now();
    const elapsed = now - this.lastTextPush;
    if (elapsed >= TEXT_THROTTLE_MS) this.pushText();
    else if (!this.textTimer) {
      this.textTimer = setTimeout(() => this.pushText(), Math.max(0, TEXT_THROTTLE_MS - elapsed));
      this.textTimer.unref();
    }
  }

  resetBuffers(): void {
    this.flush();
    this.thinkingBuf = "";
    this.textBuf = "";
  }

  flush(): void {
    if (this.thinkingBuf !== "") this.pushThinking();
    if (this.textBuf !== "") this.pushText();
  }

  clear(): void {
    if (this.thinkingTimer) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = null;
    }
    if (this.textTimer) {
      clearTimeout(this.textTimer);
      this.textTimer = null;
    }
  }

  private pushThinking(): void {
    if (this.thinkingTimer) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = null;
    }
    this.lastThinkingPush = Date.now();
    if (this.thinkingBuf !== "") this.emit("thinking", truncateText(this.transform(this.thinkingBuf), MAX_EVENTS_TEXT));
  }

  private pushText(): void {
    if (this.textTimer) {
      clearTimeout(this.textTimer);
      this.textTimer = null;
    }
    this.lastTextPush = Date.now();
    if (this.textBuf !== "") this.emit("text", truncateText(this.transform(this.textBuf), MAX_EVENTS_TEXT));
  }
}

export interface SubagentBackendContext {
  readonly runId: string;
  readonly def: SubagentDefinition;
  readonly task: string;
  readonly role: SubagentRole;
  readonly origin: string;
  readonly deps: SubagentRunDeps;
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
