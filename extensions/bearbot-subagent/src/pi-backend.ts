import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ExtensionContext,
  type ExtensionToolContext,
  type InlineExtension,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ClassifierVerdict } from "../../shared/classifier-bridge.ts";
import {
  RESULT_MAX_CHARS,
  summarizeArgs,
  ThrottledStreamEmitter,
  truncateText,
  type SubagentBackend,
  type SubagentBackendContext,
  type SubagentBackendHandle,
} from "./backend.ts";
import { BUILTIN_TOOL_NAMES, FORBIDDEN_SUBAGENT_TOOLS, type SubagentDefinition } from "./definitions.ts";
import type { SubagentRunDeps } from "./runner.ts";

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

function summarizeResult(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return truncateText(result, RESULT_MAX_CHARS);
  if (typeof result === "object" && "content" in result) {
    const text = extractText((result as { content?: unknown }).content);
    if (text) return truncateText(text, RESULT_MAX_CHARS);
  }
  try {
    return truncateText(JSON.stringify(result), RESULT_MAX_CHARS);
  } catch {
    return "";
  }
}

async function modelRuntimeOptions(
  modelRegistry: ExtensionContext["modelRegistry"],
  provider: string,
): Promise<Pick<CreateAgentSessionOptions, "modelRuntime">> {
  const nativeProvider = modelRegistry.getRegisteredNativeProvider(provider);
  const providerConfig = modelRegistry.getRegisteredProviderConfig(provider);
  const runtimeKey = modelRegistry.getProviderAuthStatus(provider).source === "runtime";
  if (!nativeProvider && !providerConfig && !runtimeKey) return {};
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
  if (nativeProvider) modelRuntime.registerNativeProvider(nativeProvider);
  else if (providerConfig) modelRuntime.registerProvider(provider, providerConfig);
  await modelRuntime.refresh({ allowNetwork: false });
  if (runtimeKey) {
    const apiKey = await modelRegistry.getApiKeyForProvider(provider);
    if (apiKey === undefined) throw new Error(`服务 ${provider} 的运行时 API key 读取失败`);
    await modelRuntime.setRuntimeApiKey(provider, apiKey);
  }
  return { modelRuntime };
}

function readWorkspaceAgentsMd(cwd: string): string | null {
  const path = join(cwd, "AGENTS.md");
  if (!existsSync(path)) return null;
  try {
    const content = readFileSync(path, "utf8").trim();
    return content === "" ? null : content;
  } catch {
    return null;
  }
}

/** 思考等级：定义里的 thinking 覆盖主会话等级，否则沿用主会话当前等级。 */
export function resolveSubagentThinking(
  def: Pick<SubagentDefinition, "thinking">,
  parentThinking?: ThinkingLevel,
): ThinkingLevel | undefined {
  return def.thinking ?? parentThinking;
}

/**
 * 选择注入子代理提示的技能：inheritSkills 继承可用技能（排除 pi-subagents 编排技能），
 * 否则只保留定义 skills 显式列出的技能；找不到的名字进入 missing 供告警。
 */
export function selectSubagentSkills(
  def: Pick<SubagentDefinition, "skills" | "inheritSkills">,
  available: readonly Skill[],
): { skills: Skill[]; missing: string[] } {
  const usable = available.filter((skill) => skill.name !== "pi-subagents");
  const byName = new Map(usable.map((skill) => [skill.name, skill]));
  const selected: Skill[] = [];
  if (def.inheritSkills) selected.push(...usable);
  const missing: string[] = [];
  for (const name of [...new Set(def.skills)]) {
    const skill = byName.get(name);
    if (!skill) {
      missing.push(name);
      continue;
    }
    if (!selected.includes(skill)) selected.push(skill);
  }
  return { skills: selected, missing };
}

/**
 * 创建子代理的资源加载器：
 * - systemPromptMode=replace 用定义正文替换默认系统提示；append 追加在默认提示之后；
 * - inheritProjectContext 显式声明时决定是否加载标准项目上下文（AGENTS.md 等）；未声明时沿用 agentsMd 注入工作区 AGENTS.md；
 * - inheritSkills 或定义 skills 非空时加载技能，并按 selectSubagentSkills 过滤或注入。
 */
export async function createSubagentResourceLoader(
  def: Pick<SubagentDefinition, "systemPrompt" | "systemPromptMode" | "inheritProjectContext" | "agentsMd" | "skills" | "inheritSkills">,
  deps: Pick<SubagentRunDeps, "cwd" | "agentDir">,
  extensionFactories: InlineExtension[] = [],
): Promise<{ loader: DefaultResourceLoader; missingSkills: string[] }> {
  const appendSystemPrompt: string[] = [];
  let systemPrompt: string | undefined;
  if (def.systemPromptMode === "replace") {
    if (def.systemPrompt !== "") systemPrompt = def.systemPrompt;
  } else if (def.systemPrompt !== "") {
    appendSystemPrompt.push(def.systemPrompt);
  }
  let noContextFiles = true;
  if (def.inheritProjectContext === true) {
    noContextFiles = false;
  } else if (def.inheritProjectContext === false) {
    noContextFiles = true;
  } else if (def.agentsMd) {
    const agentsMd = readWorkspaceAgentsMd(deps.cwd);
    if (agentsMd !== null) appendSystemPrompt.push(`<agents-md path="AGENTS.md">\n${agentsMd}\n</agents-md>`);
  }
  const wantsSkills = def.inheritSkills || def.skills.length > 0;
  let missingSkills: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd: deps.cwd,
    agentDir: deps.agentDir,
    noExtensions: true,
    ...(extensionFactories.length > 0 ? { extensionFactories } : {}),
    noSkills: !wantsSkills,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(appendSystemPrompt.length > 0 ? { appendSystemPrompt } : {}),
    ...(wantsSkills ? {
      skillsOverride: (base) => {
        const selected = selectSubagentSkills(def, base.skills);
        missingSkills = selected.missing;
        return { skills: selected.skills, diagnostics: base.diagnostics };
      },
    } : {}),
  });
  await loader.reload();
  return { loader, missingSkills };
}

/**
 * 把父会话里可调用的扩展/MCP 工具包装成子会话的 customTools，实现继承主会话工具。
 * 内建工具由子会话自己创建；递归与工具编排 tool 在 definitions 中已被禁止。
 */
export function inheritedCustomTools(
  parentTools: ExtensionToolContext["tools"],
  allowedToolNames: readonly string[],
): ToolDefinition[] {
  return parentTools
    .filter((tool) => !BUILTIN_TOOL_NAMES.has(tool.name)
      && !FORBIDDEN_SUBAGENT_TOOLS.includes(tool.name as never)
      && allowedToolNames.includes(tool.name))
    .map((tool) => ({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      execute: (toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any) =>
        tool.execute(toolCallId, params, signal, onUpdate),
    } as unknown as ToolDefinition));
}

/** 同进程 pi AgentSession 执行后端。 */
export const piSubagentBackend: SubagentBackend = {
  start(toolNames: string[], ctx: SubagentBackendContext): SubagentBackendHandle {
    let session: AgentSession | null = null;
    const pendingSteers: string[] = [];
    const stream = new ThrottledStreamEmitter((kind, text) => ctx.emit(kind, { text }));

    const done = (async (): Promise<{ summary: string }> => {
      let finalText = "";
      let thinkingBuf = "";
      let textBuf = "";
      try {
        if (!ctx.deps.model) throw new Error("agent 当前没有选择模型，无法运行 pi 子代理");
        if (!ctx.sessionManager) throw new Error("pi 子代理缺少会话管理器");
        const extensionFactories: InlineExtension[] = [];
        if (ctx.role === "member" && ctx.deps.classifier) {
          const classifier = ctx.deps.classifier;
          const parentToolInfoByName = new Map((ctx.deps.parentToolInfos ?? []).map((t) => [t.name, t]));
          const cache = new Map<string, Promise<ClassifierVerdict>>();
          const rulesWarned = { value: false };
          extensionFactories.push({
            name: "bearbot-subagent-classifier",
            factory: (subPi) => {
              subPi.on("tool_call", (event, extCtx) => {
                const subTool = subPi.getAllTools().find((t) => t.name === event.toolName);
                const tool = subTool?.sourceInfo.path.startsWith("builtin:")
                  ? subTool
                  : (parentToolInfoByName.get(event.toolName) ?? subTool);
                const signal = extCtx.signal ? AbortSignal.any([extCtx.signal, ctx.signal]) : ctx.signal;
                return classifier.api.checkSubagentToolCall({
                  runId: ctx.runId,
                  agent: ctx.def.name,
                  task: ctx.task,
                  context: classifier.context,
                  toolName: event.toolName,
                  input: event.input as Record<string, unknown>,
                  cwd: extCtx.cwd,
                  tool,
                  nested: event.parentToolCallId !== undefined,
                  modelRegistry: ctx.deps.modelRegistry,
                  signal,
                  cache,
                  rulesWarned,
                });
              });
            },
          });
        }
        const { loader, missingSkills } = await createSubagentResourceLoader(ctx.def, ctx.deps, extensionFactories);
        if (missingSkills.length > 0) {
          process.stderr.write(`bearbot-subagent：定义 ${ctx.def.name} 引用的技能不存在：${missingSkills.join(", ")}\n`);
        }
        const effectiveThinking = resolveSubagentThinking(ctx.def, ctx.deps.thinkingLevel);
        const created = await createAgentSession({
          cwd: ctx.deps.cwd,
          ...(ctx.deps.agentDir ? { agentDir: ctx.deps.agentDir } : {}),
          sessionManager: ctx.sessionManager,
          model: ctx.deps.model,
          ...(effectiveThinking !== undefined ? { thinkingLevel: effectiveThinking } : {}),
          ...(await modelRuntimeOptions(ctx.deps.modelRegistry, ctx.deps.model.provider)),
          tools: toolNames,
          customTools: inheritedCustomTools(ctx.deps.parentTools, toolNames),
          excludeTools: [...FORBIDDEN_SUBAGENT_TOOLS],
          resourceLoader: loader,
        });
        session = created.session;
        if (ctx.signal.aborted) {
          session.dispose();
          session = null;
          throw new Error(ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "子代理已中止");
        }
        for (const queued of pendingSteers.splice(0)) {
          void session.steer(queued, undefined, { source: "extension" }).catch(() => {});
        }
        const unsubscribe = session.subscribe((event) => {
          if (event.type === "message_start" && event.message.role === "assistant") {
            stream.resetBuffers();
            thinkingBuf = "";
            textBuf = "";
          } else if (event.type === "message_update") {
            const sub = event.assistantMessageEvent;
            if (sub.type === "thinking_start") {
              stream.flush();
              thinkingBuf = "";
            } else if (sub.type === "thinking_delta" && typeof sub.delta === "string") {
              thinkingBuf += sub.delta;
              stream.thinking(thinkingBuf);
            } else if (sub.type === "thinking_end") {
              if (thinkingBuf === "" && typeof sub.content === "string" && sub.content !== "") {
                thinkingBuf = sub.content;
                stream.thinking(thinkingBuf);
              }
              stream.flush();
              thinkingBuf = "";
            } else if (sub.type === "text_start") {
              stream.flush();
              textBuf = "";
            } else if (sub.type === "text_delta" && typeof sub.delta === "string") {
              textBuf += sub.delta;
              stream.text(textBuf);
            } else if (sub.type === "text_end") {
              if (textBuf === "" && typeof sub.content === "string" && sub.content !== "") {
                textBuf = sub.content;
                stream.text(textBuf);
              }
              stream.flush();
              textBuf = "";
            }
          } else if (event.type === "message_end" && event.message.role === "assistant") {
            const msg = event.message as AssistantMessage;
            if (msg.usage && typeof msg.usage.totalTokens === "number") ctx.addTokens(msg.usage.totalTokens);
            const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
            if (text.trim() !== "") finalText = text.trim();
            stream.resetBuffers();
            thinkingBuf = "";
            textBuf = "";
          } else if (event.type === "turn_end") {
            ctx.addTurn();
          } else if (event.type === "tool_execution_start") {
            ctx.addToolCall();
            stream.flush();
            ctx.emit("tool_start", {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              argsSummary: summarizeArgs(event.args),
            });
          } else if (event.type === "tool_execution_end") {
            stream.flush();
            ctx.emit("tool_end", {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              resultPreview: summarizeResult(event.result),
              ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
              isError: event.isError,
            });
          }
        });
        ctx.signal.addEventListener("abort", () => { void session?.abort().catch(() => {}); }, { once: true });
        try {
          await session.prompt(ctx.promptText, { expandPromptTemplates: false });
          if (ctx.isStopping()) {
            throw new Error(ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "子代理已中止");
          }
          const last = session.state.messages.at(-1);
          if (last?.role === "assistant") {
            const m = last as AssistantMessage;
            if (m.stopReason === "aborted") throw new Error("子代理被中止");
            if (m.stopReason === "error") throw new Error(m.errorMessage ?? "模型调用出错");
            const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
            if (text !== "") finalText = text;
          }
          if (finalText === "") throw new Error("子代理结束时没有文字结果");
          stream.flush();
          return { summary: finalText };
        } finally {
          unsubscribe();
        }
      } finally {
        stream.clear();
        if (session) {
          session.dispose();
          session = null;
        }
      }
    })();

    return {
      done,
      async steer(message: string): Promise<void> {
        const text = message.trim();
        if (text === "") throw new Error("steer message 不能为空");
        if (session) {
          await session.steer(text, undefined, { source: "extension" });
          return;
        }
        pendingSteers.push(text);
      },
      cancel(): void {
        if (session) void session.abort().catch(() => {});
      },
      dispose(): void {
        stream.clear();
        if (session) {
          session.dispose();
          session = null;
        }
      },
    };
  },
};
