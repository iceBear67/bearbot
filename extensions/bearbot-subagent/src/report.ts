import { request as httpRequest } from "node:http";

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

const POST_TIMEOUT_MS = 3000;
const WARN_THROTTLE_MS = 60_000;

/** 把子代理进度与结果上报给 bearbotd；失败只节流写 stderr，绝不影响子代理执行。 */
export class SubagentReporter {
  private lastWarnAt = 0;
  private readonly disabled: boolean;

  constructor(private readonly socketPath: string, trial: boolean) {
    this.disabled = trial || socketPath === "";
  }

  publish(event: SubagentEvent): void {
    if (this.disabled) return;
    let payload: string;
    try {
      payload = JSON.stringify(event);
    } catch {
      return;
    }
    const req = httpRequest(
      {
        socketPath: this.socketPath,
        method: "POST",
        path: "/v1/subagents/event",
        timeout: POST_TIMEOUT_MS,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => res.resume(),
    );
    req.on("timeout", () => req.destroy());
    req.on("error", (err) => {
      const now = Date.now();
      if (now - this.lastWarnAt >= WARN_THROTTLE_MS) {
        this.lastWarnAt = now;
        process.stderr.write(`bearbot-subagent：上报 /v1/subagents/event 失败（不影响运行）：${err.message}\n`);
      }
    });
    req.end(payload);
  }
}
