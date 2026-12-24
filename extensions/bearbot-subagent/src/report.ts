import { DaemonEventReporter } from "../../shared/daemon-socket.ts";

/** 子代理上报事件：与 daemon internal/subagent 的 JSON 字段保持一致（DESIGN 7.12 / 18）。 */
export interface SubagentEvent {
  runId: string;
  ts: number;
  kind: "started" | "resumed" | "thinking" | "text" | "tool_start" | "tool_end" | "completed" | "failed" | "timed_out" | "stopped";
  agent?: string;
  task?: string;
  origin?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  argsSummary?: string;
  resultPreview?: string;
  durationMs?: number;
  isError?: boolean;
  turns?: number;
  toolCalls?: number;
  totalTokens?: number;
  summary?: string;
  error?: string;
  sessionFile?: string;
  artifactPath?: string;
  resumeCount?: number;
  resumable?: boolean;
  timeoutMs?: number;
  workflowId?: string;
  workflowPhase?: string;
}

const MAX_QUEUE_PER_RUN = 500;
const isStreamKind = (kind?: string): boolean => kind === "thinking" || kind === "text";

/** 把子代理进度与结果上报给 bearbotd；按 runId 串行发送保序，失败只节流写 stderr，绝不影响子代理执行。 */
export class SubagentReporter {
  private readonly reporter: DaemonEventReporter;

  constructor(socketPath: string, trial: boolean) {
    this.reporter = new DaemonEventReporter(socketPath, "bearbot-subagent", trial);
  }

  publish(event: SubagentEvent): void {
    this.reporter.post("/v1/subagents/event", event, {
      queueKey: event.runId,
      coalesceKind: isStreamKind(event.kind) ? event.kind : undefined,
      isDroppable: isStreamKind,
      maxQueue: MAX_QUEUE_PER_RUN,
    });
  }
}
