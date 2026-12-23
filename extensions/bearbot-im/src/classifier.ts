import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum, type Api, type AssistantMessage, type Context, type Model, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionContext, ToolCallEvent, ToolCallEventResult, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { InboundMessage, Role } from "../../../sdk/index.ts";
import type {
  ClassifierRulesState,
  ClassifierTurnMessage,
  ClassifierVerdict,
  SubagentToolCheckRequest,
} from "../../shared/classifier-bridge.ts";
import type { AgentClient, ClassifierDecision, ClassifierTurnStart } from "./agent-client.ts";
import type { Diagnostics } from "./diagnostics.ts";
import type { ClassifierRule, ClassifierSettings } from "./gateway-client.ts";
import { escapeAttr, escapeText, localIso } from "./render.ts";


export const DECIDE_TOOL_NAME = "decide";

const IM_TOOLS = new Set(["im_send", "im_edit", "im_history", "im_targets", "im_user", "im_avatar"]);
const PREINSTALLED_ALLOW_TOOLS = new Set([
  "subagent",
  "subagent_list",
  "subagent_resume",
  "subagent_stop",
  "task_list",
  "task_output",
  "workflow_list",
  "workflow_status",
]);
const PATH_TOOLS = new Set(["read", "grep", "find", "ls"]);
const UNICODE_SPACES = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;
const ARGS_SUMMARY_LIMIT = 500;

export const denyReason = (role: Role, reason: string): string =>
  `classifier 拒绝了这次调用（本轮角色 ${role}）：${reason.trim().replace(/[。.！!；;，,\s]+$/u, "")}。需要执行时请管理员发起。`;

export const matchPattern = (pattern: string, name: string): boolean =>
  new RegExp(`^${pattern.replace(/\*+/g, "*").split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(name);

/** Most specific matching admin rule wins: no `*` first, then most literal chars; deny wins ties. */
export function adminRuleDecision(rules: readonly ClassifierRule[], toolName: string): ClassifierRule | null {
  const rank = (r: ClassifierRule) => [r.pattern.includes("*") ? 0 : 1, r.pattern.replace(/\*/g, "").length, r.action === "deny" ? 1 : 0];
  return rules
    .filter((r) => matchPattern(r.pattern, toolName))
    .sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return rb[0] - ra[0] || rb[1] - ra[1] || rb[2] - ra[2];
    })[0] ?? null;
}

export function resolveToolPath(raw: string, cwd: string): string {
  let path = raw.replace(UNICODE_SPACES, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = homedir();
  else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
  if (path.startsWith("file://")) path = fileURLToPath(path);
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

export type BuiltinResult = { kind: "allow" | "deny"; reason: string } | { kind: "model" };

export const isInside = (path: string, dir: string): boolean =>
  path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

const isPiTool = (tool: ToolInfo | undefined, path: string): boolean => tool?.sourceInfo.path === path;

export function builtinDecision(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  workspaceReal: string,
  tool: ToolInfo | undefined,
): BuiltinResult {
  if (
    IM_TOOLS.has(toolName)
    || PREINSTALLED_ALLOW_TOOLS.has(toolName)
    || (toolName === "tool_search" && isPiTool(tool, "builtin:tool-search"))
  ) {
    return { kind: "allow", reason: `内置规则放行 ${toolName}` };
  }
  if (PATH_TOOLS.has(toolName) && isPiTool(tool, `builtin:${toolName}`)) {
    const raw = typeof input.path === "string" && input.path !== "" ? input.path : ".";
    let real: string;
    try {
      real = realpathSync(resolveToolPath(raw, cwd));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? (error as Error).message ?? "unknown";
      return { kind: "deny", reason: `路径 ${raw} 无法解析（${code}），无法确认它在工作区目录内` };
    }
    return isInside(real, workspaceReal)
      ? { kind: "allow", reason: `内置规则放行：路径 ${real} 位于工作区目录内` }
      : { kind: "deny", reason: `路径 ${raw} 经 realpath 后为 ${real}，不在工作区目录 ${workspaceReal} 内` };
  }
  if (toolName === "write" || toolName === "edit" || toolName.startsWith("bearbot_")) {
    return { kind: "deny", reason: `内置规则在 member 回合中拒绝 ${toolName}（写入文件与 bearbot 管理操作只能由管理员发起）` };
  }
  if (toolName === "codemode" && isPiTool(tool, "builtin:codemode")) {
    return { kind: "allow", reason: "内置规则放行 codemode，脚本中的每个调用单独检查" };
  }
  return { kind: "model" };
}

export type RulesState = ClassifierRulesState;

export function rulesFromTurnStart(start: ClassifierTurnStart, maxBytes: number): RulesState {
  if (!start.exists) return { kind: "none" };
  if (!start.regular) return { kind: "deny", reason: "CLASSIFIER.md 不是普通文件（例如符号链接或目录），本轮交给模型判断的调用一律拒绝" };
  if (start.size > maxBytes) {
    return { kind: "deny", reason: `CLASSIFIER.md 大小为 ${start.size} 字节，超过上限 ${maxBytes} 字节，本轮交给模型判断的调用一律拒绝` };
  }
  if (start.content === undefined) throw new Error("daemon 的回合开始响应缺少 CLASSIFIER.md 的内容");
  return { kind: "rules", content: start.content };
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

const TOOL_CHOICE_BY_API: Partial<Record<Api, unknown>> = {
  "anthropic-messages": { type: "tool", name: DECIDE_TOOL_NAME },
  "bedrock-converse-stream": { type: "tool", name: DECIDE_TOOL_NAME },
  "openai-completions": { type: "function", function: { name: DECIDE_TOOL_NAME } },
  "mistral-conversations": { type: "function", function: { name: DECIDE_TOOL_NAME } },
  "pi-messages": { type: "function", function: { name: DECIDE_TOOL_NAME } },
  "openai-responses": { type: "function", name: DECIDE_TOOL_NAME },
  "azure-openai-responses": { type: "function", name: DECIDE_TOOL_NAME },
  "openai-codex-responses": "required",
  "google-generative-ai": "any",
  "google-vertex": "any",
};

export const toolChoiceFor = (api: Api): unknown => TOOL_CHOICE_BY_API[api] ?? null;

const decideTool: Tool = {
  name: DECIDE_TOOL_NAME,
  description: "报告这次工具调用能否在 member 回合中执行。decision 为 allow（放行）或 deny（拒绝），reason 用简体中文写明理由。",
  parameters: Type.Object({
    decision: StringEnum(["allow", "deny"] as const, { description: "allow 放行，deny 拒绝" }),
    reason: Type.String({ description: "判断理由，简体中文" }),
  }),
};

export type Verdict = ClassifierVerdict;
export type TurnMessageForClassifier = ClassifierTurnMessage;

export const classifierMessages = (messages: InboundMessage[]): TurnMessageForClassifier[] =>
  messages.map((m) => ({ from: `${m.sender.name} (${m.sender.id})`, role: m.sender.role, text: m.text }));

export const buildClassifierRequest = (input: {
  workspace: string; messages: TurnMessageForClassifier[]; toolName: string;
  tool: ToolInfo | undefined; args: Record<string, unknown>; nested: boolean;
}): string => [
  `<workspace>${escapeText(input.workspace)}</workspace>`,
  "<turn-messages>",
  ...input.messages.map((m) => `<message from="${escapeAttr(m.from)}" sender-role="${escapeAttr(m.role)}">${escapeText(m.text)}</message>`),
  "</turn-messages>",
  `<tool-call name="${escapeAttr(input.toolName)}" nested="${input.nested ? "true" : "false"}">`,
  `<description>${escapeText(input.tool?.description ?? "（没有找到这个工具的描述）")}</description>`,
  ...(input.tool?.annotations ? [`<annotations>${escapeText(JSON.stringify(input.tool.annotations))}</annotations>`] : []),
  `<arguments>${escapeText(JSON.stringify(input.args))}</arguments>`,
  "</tool-call>",
  "请调用 decide 给出判断。",
].join("\n");

export const buildClassifierSystemPrompt = (base: string, rules: string | null): string =>
  rules === null ? base : `${base}\n\n<workspace-rules>\n${escapeText(rules)}\n</workspace-rules>`;

export async function judgeWithModel(
  ctx: Pick<ExtensionContext, "modelRegistry" | "signal">,
  model: Model<Api>,
  systemPrompt: string,
  request: string,
  timeoutMs: number,
): Promise<Verdict> {
  const toolChoice = toolChoiceFor(model.api);
  if (toolChoice === null) return { kind: "failed", error: `classifier 模型的接口 ${model.api} 不支持强制调用 decide` };
  const context: Context = {
    systemPrompt,
    messages: [{ role: "user", content: [{ type: "text", text: request }], timestamp: Date.now() }],
    tools: [decideTool],
  };
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([timeout, ctx.signal]) : timeout;
  const message: AssistantMessage = await ctx.modelRegistry.complete(model, context, { signal, maxTokens: 1024, toolChoice });
  if (timeout.aborted) return { kind: "failed", error: `classifier 超过 ${timeoutMs} 毫秒没有给出结果` };
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return { kind: "failed", error: message.errorMessage ?? `模型调用以 ${message.stopReason} 结束` };
  }
  const call = message.content.find((b): b is ToolCall => b.type === "toolCall" && b.name === DECIDE_TOOL_NAME);
  if (!call) return { kind: "failed", error: "模型没有调用 decide" };
  if (call.argumentsError) return { kind: "failed", error: `decide 的参数不合法：${call.argumentsError}` };
  const args = call.arguments as Record<string, unknown>;
  if ((args.decision !== "allow" && args.decision !== "deny") || typeof args.reason !== "string" || args.reason.trim() === "") {
    return { kind: "failed", error: `decide 的参数不合法：${JSON.stringify(args)}` };
  }
  return { kind: "decided", decision: args.decision, reason: args.reason };
}

export interface ClassifierTurn {
  id: string; role: Role; rules: RulesState; rulesWarned: boolean;
  cache: Map<string, Promise<Verdict>>; messages: () => TurnMessageForClassifier[];
}

export interface ClassifierDeps {
  settings: () => ClassifierSettings; turn: () => ClassifierTurn | null; toolInfo: (name: string) => ToolInfo | undefined;
  agent: AgentClient; diagnostics: Diagnostics; systemPrompt: string;
  model: { provider: string; modelId: string }; timeoutMs: number; workspaceReal: string;
  onPhase?: (turnId: string, durationMs: number) => void;
}

export class Classifier {
  constructor(private readonly deps: ClassifierDeps) {}

  async onToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
    const turn = this.deps.turn();
    if (!turn) {
      this.deps.diagnostics.warn("classifier", `没有进行中的 bearbot 回合，拒绝了工具调用 ${event.toolName}`);
      return { block: true, reason: denyReason("member", "当前没有 bearbot 回合，无法确定本轮角色") };
    }
    if (turn.role !== "member" || !this.deps.settings().enabled) return undefined;

    return this.evaluateCall({
      turnId: turn.id,
      role: turn.role,
      rules: turn.rules,
      isRulesWarned: () => turn.rulesWarned,
      markRulesWarned: () => { turn.rulesWarned = true; },
      cache: turn.cache,
      messages: () => turn.messages(),
      toolName: event.toolName,
      input: event.input as Record<string, unknown>,
      cwd: ctx.cwd,
      tool: this.deps.toolInfo(event.toolName),
      nested: event.parentToolCallId !== undefined,
      judgeCtx: ctx,
      emitPhase: true,
    });
  }

  async checkSubagentToolCall(req: SubagentToolCheckRequest): Promise<ToolCallEventResult | undefined> {
    if (req.context.role === "admin" || !this.deps.settings().enabled) return undefined;

    return this.evaluateCall({
      turnId: `${req.context.sourceTurnId ?? "subagent"}/${req.runId}`,
      role: "member",
      rules: req.context.rules,
      isRulesWarned: () => req.rulesWarned.value,
      markRulesWarned: () => { req.rulesWarned.value = true; },
      cache: req.cache,
      messages: () => [
        ...req.context.messages,
        { from: `子代理 ${req.agent}（${req.runId}）`, role: "member", text: req.task },
      ],
      toolName: req.toolName,
      input: req.input,
      cwd: req.cwd,
      tool: req.tool,
      nested: req.nested,
      judgeCtx: { modelRegistry: req.modelRegistry, signal: req.signal },
      emitPhase: false,
    });
  }

  private async evaluateCall(params: {
    turnId: string;
    role: Role;
    rules: RulesState;
    isRulesWarned: () => boolean;
    markRulesWarned: () => void;
    cache: Map<string, Promise<Verdict>>;
    messages: () => TurnMessageForClassifier[];
    toolName: string;
    input: Record<string, unknown>;
    cwd: string;
    tool: ToolInfo | undefined;
    nested: boolean;
    judgeCtx: Pick<ExtensionContext, "modelRegistry" | "signal">;
    emitPhase: boolean;
  }): Promise<ToolCallEventResult | undefined> {
    const started = Date.now();
    const record = (decision: "allow" | "deny", reason: string, basis: ClassifierDecision["basis"]) => {
      const durationMs = Date.now() - started;
      if (params.emitPhase) this.deps.onPhase?.(params.turnId, durationMs);
      const argsJson = JSON.stringify(params.input);
      this.deps.agent.classifierDecision({
        time: localIso(new Date()), turnId: params.turnId, tool: params.toolName,
        argsSummary: argsJson.length > ARGS_SUMMARY_LIMIT ? `${argsJson.slice(0, ARGS_SUMMARY_LIMIT)}…` : argsJson,
        decision, reason, basis, durationMs,
      }).then(undefined, (e: Error) => this.deps.diagnostics.warn("classifier-record", "classifier 判断记录没有交给 daemon", e.message));
      return decision === "allow" ? undefined : { block: true, reason: denyReason(params.role, reason) };
    };

    const rule = adminRuleDecision(this.deps.settings().rules, params.toolName);
    if (rule) return record(rule.action, `管理员规则 ${rule.pattern} ${rule.action === "allow" ? "放行" : "拒绝"} ${params.toolName}`, "admin-rule");

    const builtin = builtinDecision(params.toolName, params.input, params.cwd, this.deps.workspaceReal, params.tool);
    if (builtin.kind !== "model") return record(builtin.kind, builtin.reason, "builtin");

    if (params.rules.kind === "deny") {
      if (!params.isRulesWarned()) { params.markRulesWarned(); this.deps.diagnostics.warn("classifier-rules", params.rules.reason); }
      return record("deny", params.rules.reason, "rules-file");
    }

    const key = `${params.toolName}\u0000${stableStringify(params.input)}`;
    const cached = params.cache.get(key);
    if (cached) {
      const v = await cached;
      if (v.kind === "decided") return record(v.decision, v.reason, "cache");
    }
    const pending = this.judge(params);
    params.cache.set(key, pending);
    const verdict = await pending;
    if (verdict.kind === "decided") return record(verdict.decision, verdict.reason, "model");

    params.cache.delete(key);
    if (params.judgeCtx.signal?.aborted) return record("deny", "回合已被中止", "classifier-error");
    this.deps.diagnostics.warn("classifier", `classifier 出错，拒绝了工具调用 ${params.toolName}`, verdict.error);
    return record("deny", `classifier 出错（${verdict.error}）`, "classifier-error");
  }

  private async judge(params: {
    rules: RulesState;
    messages: () => TurnMessageForClassifier[];
    toolName: string;
    input: Record<string, unknown>;
    tool: ToolInfo | undefined;
    nested: boolean;
    judgeCtx: Pick<ExtensionContext, "modelRegistry" | "signal">;
  }): Promise<Verdict> {
    const { provider, modelId } = this.deps.model;
    const model = params.judgeCtx.modelRegistry.find(provider, modelId);
    if (!model) return { kind: "failed", error: `模型 ${provider}/${modelId} 不在模型列表中` };
    return judgeWithModel(
      params.judgeCtx,
      model,
      buildClassifierSystemPrompt(this.deps.systemPrompt, params.rules.kind === "rules" ? params.rules.content : null),
      buildClassifierRequest({
        workspace: this.deps.workspaceReal, messages: params.messages(), toolName: params.toolName,
        tool: params.tool, args: params.input, nested: params.nested,
      }),
      this.deps.timeoutMs,
    );
  }
}
