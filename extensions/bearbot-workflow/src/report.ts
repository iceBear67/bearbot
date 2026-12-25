import { DaemonEventReporter } from "../../shared/daemon-socket.ts";
import type {
  WorkflowAskOption,
  WorkflowAskSelectedOption,
  WorkflowAskSource,
  WorkflowAskStatus,
} from "./store.ts";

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
    | "ask_created"
    | "ask_resolved"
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
  askId?: string;
  askKey?: string;
  question?: string;
  options?: WorkflowAskOption[];
  context?: string;
  allowFreeText?: boolean;
  askedAt?: number;
  expiresAt?: number;
  askStatus?: WorkflowAskStatus;
  answer?: string;
  selectedOption?: WorkflowAskSelectedOption;
  note?: string;
  answeredBy?: string;
  answerSource?: WorkflowAskSource;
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

/** 将工作流进度与阶段结果上报给 bearbotd；失败节流写入 stderr，不影响工作流运行。 */
export class WorkflowReporter {
  private readonly reporter: DaemonEventReporter;

  constructor(socketPath: string, trial: boolean) {
    this.reporter = new DaemonEventReporter(socketPath, "bearbot-workflow", trial);
  }

  publish(event: WorkflowEvent): void {
    this.reporter.post("/v1/workflows/event", event);
  }
}
