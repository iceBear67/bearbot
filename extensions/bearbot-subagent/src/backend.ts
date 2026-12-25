import type { SessionManager, ToolCallEventResult, ToolInfo } from "@earendil-works/pi-coding-agent";
import type { ClassifierVerdict, SubagentRole } from "../../shared/classifier-bridge.ts";
import type { SubagentInjectedTool } from "../../shared/subagent-bridge.ts";
import type { SubagentDefinition } from "./definitions.ts";
import type { SubagentEvent } from "./report.ts";
import type { RunRecord } from "./resume.ts";
import type { SubagentRunDeps } from "./runner.ts";

export {
  ARGS_MAX_CHARS,
  MAX_STREAM_TEXT as MAX_EVENTS_TEXT,
  RESULT_MAX_CHARS,
  TEXT_THROTTLE_MS,
  THOUGHT_THROTTLE_MS,
  ThrottledStreamEmitter,
  summarizeArgs,
  summarizeResult,
  truncateText,
} from "../../shared/stream-utils.ts";

export interface SubagentBackendContext {
  readonly runId: string;
  readonly def: SubagentDefinition;
  readonly task: string;
  readonly role: SubagentRole;
  readonly origin: string;
  readonly deps: SubagentRunDeps;
  readonly attachedFiles: readonly string[];
  readonly promptText: string;
  readonly promptAppendix?: string;
  readonly injectedTools?: readonly SubagentInjectedTool[];
  readonly workflowPhase?: string;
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

/** pi 与 ACP 后端共用的 member 子代理 classifier 检查适配器。 */
export function createSubagentClassifierCheck(
  ctx: SubagentBackendContext,
): ((req: {
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  tool?: ToolInfo;
  fallbackTool?: ToolInfo;
  nested: boolean;
  signal?: AbortSignal;
}) => Promise<ToolCallEventResult | undefined>) | undefined {
  if (ctx.role !== "member" || !ctx.deps.classifier) return undefined;
  const classifier = ctx.deps.classifier;
  const parentToolInfoByName = new Map((ctx.deps.parentToolInfos ?? []).map((t) => [t.name, t]));
  const cache = new Map<string, Promise<ClassifierVerdict>>();
  const rulesWarned = { value: false };
  return (req) => classifier.api.checkSubagentToolCall({
    runId: ctx.runId,
    agent: ctx.def.name,
    task: ctx.task,
    context: classifier.context,
    toolName: req.toolName,
    input: req.input,
    cwd: req.cwd,
    tool: req.tool ?? parentToolInfoByName.get(req.toolName) ?? req.fallbackTool,
    nested: req.nested,
    modelRegistry: ctx.deps.modelRegistry,
    signal: req.signal ? AbortSignal.any([req.signal, ctx.signal]) : ctx.signal,
    cache,
    rulesWarned,
  });
}
