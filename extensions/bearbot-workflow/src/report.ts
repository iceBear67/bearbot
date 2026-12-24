import { request as httpRequest } from "node:http";

/** 工作流上报事件：与 daemon internal/workflow 的 JSON 字段保持一致。 */
export interface WorkflowEvent {
  workflowId: string;
  ts: number;
  kind:
    | "started"
    | "resumed"
    | "phase_started"
    | "phase_completed"
    | "phase_failed"
    | "subagent_linked"
    | "log"
    | "completed"
    | "failed"
    | "timed_out"
    | "cancelled";
  name?: string;
  origin?: string;
  model?: string;
  script?: string;
  phase?: string;
  phaseKey?: string;
  phaseIndex?: number;
  phaseStatus?: string;
  phaseOutput?: string;
  runId?: string;
  agent?: string;
  label?: string;
  subagentStatus?: string;
  artifactPath?: string;
  message?: string;
  level?: "info" | "warn" | "error";
  result?: string;
  error?: string;
  resumeCount?: number;
  resumable?: boolean;
  timeoutMs?: number;
  maxSubagents?: number;
  subagentCount?: number;
  turns?: number;
  toolCalls?: number;
  totalTokens?: number;
}

const POST_TIMEOUT_MS = 3000;
const WARN_THROTTLE_MS = 60_000;

/** 将工作流进度与阶段结果上报给 bearbotd；失败节流写入 stderr，不影响工作流运行。 */
export class WorkflowReporter {
  private lastWarnAt = 0;
  private readonly disabled: boolean;

  constructor(private readonly socketPath: string, trial: boolean) {
    this.disabled = trial || socketPath === "";
  }

  publish(event: WorkflowEvent): void {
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
        path: "/v1/workflows/event",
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
        process.stderr.write(`bearbot-workflow：上报 /v1/workflows/event 失败（不影响运行）：${err.message}\n`);
      }
    });
    req.end(payload);
  }
}
