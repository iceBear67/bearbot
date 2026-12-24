import type { ExtensionAPI, ExtensionContext, ToolCallEventResult, ToolInfo } from "@earendil-works/pi-coding-agent";
import { useEventRuntime } from "./runtime-utils.ts";

/** 进程内 classifier 运行时服务发现事件名（供预装扩展跨 jiti 实例连接 bearbot-im 的 classifier）。 */
export const BEARBOT_CLASSIFIER_CONNECT_EVENT = "bearbot-classifier:connect";

export type SubagentRole = "admin" | "member";

export interface ClassifierTurnMessage {
  from: string;
  role: string;
  text: string;
}

export type ClassifierRulesState =
  | { kind: "none" }
  | { kind: "rules"; content: string }
  | { kind: "deny"; reason: string };

export type ClassifierVerdict =
  | { kind: "decided"; decision: "allow" | "deny"; reason: string }
  | { kind: "failed"; error: string };

/** 派发或恢复子代理时从主会话当前回合捕获的权限快照。 */
export interface SubagentClassifierContext {
  readonly role: SubagentRole;
  readonly sourceTurnId: string | null;
  readonly messages: readonly ClassifierTurnMessage[];
  readonly rules: ClassifierRulesState;
}

export interface SubagentToolCheckRequest {
  runId: string;
  agent: string;
  task: string;
  context: SubagentClassifierContext;
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  tool: ToolInfo | undefined;
  nested: boolean;
  modelRegistry: ExtensionContext["modelRegistry"];
  signal?: AbortSignal;
  cache: Map<string, Promise<ClassifierVerdict>>;
  rulesWarned: { value: boolean };
}

export interface ClassifierRuntimeApi {
  readonly apiVersion: 1;
  /** 捕获主会话当前回合的权限快照；非 admin 回合或无活动回合一律为 member。 */
  captureCurrentContext(): SubagentClassifierContext;
  /** 当前 classifier 开关是否开启。 */
  isEnabled(): boolean;
  /** 按与主会话一致的规则检查子代理的一次工具调用。 */
  checkSubagentToolCall(req: SubagentToolCheckRequest): Promise<ToolCallEventResult | undefined>;
}

export interface ClassifierConnectRequest {
  apiVersion: 1;
  name: string;
  resolve(api: ClassifierRuntimeApi): void;
}

export const useClassifierRuntime = (
  pi: ExtensionAPI,
  options: { name: string },
): { getRuntime(): ClassifierRuntimeApi | null } =>
  useEventRuntime<ClassifierRuntimeApi>(pi, BEARBOT_CLASSIFIER_CONNECT_EVENT, {
    name: options?.name,
    helperName: "useClassifierRuntime",
  });
