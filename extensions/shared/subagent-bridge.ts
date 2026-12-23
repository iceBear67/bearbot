import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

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

export interface SubagentBridgeSpawnRequest {
  agent: string;
  task: string;
  phase: string;
  ctx: ExtensionToolContext;
  timeoutMs?: number;
  extraTools?: readonly string[];
  origin?: string;
  signal?: AbortSignal;
}

export interface SubagentBridgeResumeRequest {
  runId: string;
  phase: string;
  ctx: ExtensionToolContext;
  instruction?: string;
  timeoutMs?: number;
  origin?: string;
  signal?: AbortSignal;
}

export interface SubagentBridgeHandle {
  readonly runId: string;
  readonly sessionId: string;
  readonly agent: string;
  readonly backend: "pi" | "acp";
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
  stopAll(reason?: string): void;
  owns(runId: string): boolean;
}

export interface SubagentRuntimeApi {
  readonly apiVersion: 1;
  readonly maxConcurrent: number;
  createScope(workflowId: string, seedRunIds?: readonly string[]): ScopedSubagentController;
}

export interface SubagentConnectRequest {
  apiVersion: 1;
  name: string;
  resolve(api: SubagentRuntimeApi): void;
}

const NOT_LOADED = "bearbot-subagent 未加载或未在 bearbot-workflow 之前注册";
const NOT_CONNECTED = "bearbot-subagent 尚未连接：需在 session_start 之后使用";

export function useSubagentRuntime(
  pi: ExtensionAPI,
  options: { name: string },
): { getRuntime(): SubagentRuntimeApi } {
  if (typeof options?.name !== "string" || options.name.trim() === "") {
    throw new Error("useSubagentRuntime 需要非空的 name");
  }
  const name = options.name;
  let api: SubagentRuntimeApi | undefined;

  pi.on("session_start", () => {
    if (api) return;
    let answered: SubagentRuntimeApi | undefined;
    const request: SubagentConnectRequest = {
      apiVersion: 1,
      name,
      resolve: (value: SubagentRuntimeApi) => {
        if (answered === undefined) answered = value;
      },
    };
    pi.events.emit(SUBAGENT_CONNECT_EVENT, request);
    if (!answered) throw new Error(NOT_LOADED);
    api = answered;
  });

  return {
    getRuntime(): SubagentRuntimeApi {
      if (!api) throw new Error(NOT_CONNECTED);
      return api;
    },
  };
}
