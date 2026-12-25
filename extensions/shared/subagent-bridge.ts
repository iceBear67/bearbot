import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { useEventRuntime } from "./runtime-utils.ts";

export interface SubagentRuntimeContext {
  readonly cwd: string;
  readonly sessionManager: ExtensionContext["sessionManager"];
  readonly model: ExtensionContext["model"];
  readonly modelRegistry: ExtensionContext["modelRegistry"];
  readonly thinkingLevel?: ExtensionContext["thinkingLevel"];
  readonly tools?: ExtensionToolContext["tools"];
}

/** 进程内子代理运行时服务发现事件名（供内置扩展跨 jiti 实例共享 bearbot-subagent）。 */
export const SUBAGENT_CONNECT_EVENT = "bearbot-subagent:connect";

export type SubagentBridgeStatus = "running" | "completed" | "failed" | "timed_out" | "stopped";

export interface SubagentBridgeAcpSummary {
  command: string;
  argsCount: number;
  envKeys: string[];
  cwd: string | null;
}

export interface SubagentBridgeDefinition {
  name: string;
  description: string;
  sourcePath: string;
  model: string | null;
  tools: string[] | null;
  denyTools: string[];
  transport: "pi" | "acp";
  timeoutMs: number | null;
  acp?: SubagentBridgeAcpSummary | null;
}

export interface SubagentBridgeCompletion {
  runId: string;
  sessionId: string;
  sessionFile: string;
  artifactPath: string;
  agent: string;
  task: string;
  origin: string;
  provider?: string;
  model?: string;
  status: Exclude<SubagentBridgeStatus, "running">;
  summary?: string;
  error?: string;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  resumeCount: number;
  resumable: boolean;
  timeoutMs: number;
}

export interface SubagentWorkflowMeta {
  id: string;
  phase: string;
}

export interface SubagentInjectedToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  details?: unknown;
}

export interface SubagentInjectedToolMeta {
  readonly runId: string;
  readonly agent: string;
  readonly phase: string;
}

/** 工作流等宿主作用域动态注入到单个子代理运行中的工具，同时支持 pi 与 ACP 后端。 */
export interface SubagentInjectedTool {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  readonly parameters: TSchema;
  execute(
    args: Record<string, unknown>,
    signal: AbortSignal,
    meta: SubagentInjectedToolMeta,
  ): Promise<SubagentInjectedToolResult>;
}

export interface SubagentBridgeSpawnRequest {
  agent: string;
  task: string;
  phase: string;
  ctx: SubagentRuntimeContext;
  /** 本次派发显式指定的模型（高于工作流默认模型与定义模型；ACP 后端显式传入会报错）。 */
  model?: string;
  /** 工作流级默认模型（高于定义模型与主会话模型；ACP 后端忽略）。 */
  defaultModel?: string;
  timeoutMs?: number;
  extraTools?: readonly string[];
  injectedTools?: readonly SubagentInjectedTool[];
  promptAppendix?: string;
  origin?: string;
  signal?: AbortSignal;
}

export interface SubagentBridgeResumeRequest {
  runId: string;
  phase: string;
  ctx: SubagentRuntimeContext;
  instruction?: string;
  /** 本次恢复显式指定的模型（高于工作流默认模型与定义模型；ACP 后端显式传入会报错）。 */
  model?: string;
  /** 工作流级默认模型（高于定义模型与主会话模型；ACP 后端忽略）。 */
  defaultModel?: string;
  timeoutMs?: number;
  injectedTools?: readonly SubagentInjectedTool[];
  promptAppendix?: string;
  origin?: string;
  signal?: AbortSignal;
}

export interface SubagentBridgeHandle {
  readonly runId: string;
  readonly sessionId: string;
  readonly agent: string;
  readonly backend: "pi" | "acp";
  readonly model?: string;
  readonly tools: readonly string[];
  readonly timeoutMs: number;
  readonly done: Promise<SubagentBridgeCompletion>;
  steer(message: string): Promise<void>;
  stop(reason?: string): void;
}

export interface ScopedSubagentController {
  readonly workflowId: string;
  listDefinitions(cwd: string): { agents: SubagentBridgeDefinition[]; errors: string[] };
  spawn(req: SubagentBridgeSpawnRequest): Promise<SubagentBridgeHandle>;
  resume(req: SubagentBridgeResumeRequest): Promise<SubagentBridgeHandle>;
  steer(runId: string, message: string): Promise<void>;
  stop(runId: string, reason?: string): void;
  stopAll(reason?: string, options?: { exceptRunId?: string }): void;
  owns(runId: string): boolean;
}

export interface SubagentRuntimeApi {
  readonly apiVersion: 1;
  readonly maxConcurrent: number;
  /** 同步校验并规范化模型引用（`<provider>/<modelId>` 或唯一 `<modelId>`），返回规范化的 `<provider>/<id>`。 */
  resolveModel(spec: string, modelRegistry: ExtensionToolContext["modelRegistry"]): string;
  createScope(workflowId: string, seedRunIds?: readonly string[]): ScopedSubagentController;
}

export interface SubagentConnectRequest {
  apiVersion: 1;
  name: string;
  resolve(api: SubagentRuntimeApi): void;
}

export const useSubagentRuntime = (
  pi: ExtensionAPI,
  options: { name: string },
): { getRuntime(): SubagentRuntimeApi } =>
  useEventRuntime<SubagentRuntimeApi>(pi, SUBAGENT_CONNECT_EVENT, {
    name: options?.name,
    helperName: "useSubagentRuntime",
    required: {
      notLoaded: "bearbot-subagent 未加载或未在 bearbot-workflow 之前注册",
      notConnected: "bearbot-subagent 尚未连接：需在 session_start 之后使用",
    },
  });
