import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type AgentSession,
  type ExtensionToolContext,
  type InlineExtension,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { modelRuntimeOptions } from "../../shared/runtime-utils.ts";
import type { SubagentInjectedTool } from "../../shared/subagent-bridge.ts";
import {
  createSubagentClassifierCheck,
  summarizeArgs,
  summarizeResult,
  ThrottledStreamEmitter,
  type SubagentBackend,
  type SubagentBackendContext,
  type SubagentBackendHandle,
} from "./backend.ts";
import { BUILTIN_TOOL_NAMES, FORBIDDEN_SUBAGENT_TOOLS, type SubagentDefinition } from "./definitions.ts";
import type { SubagentRunDeps } from "./runner.ts";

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
  const selected: Skill[] = def.inheritSkills ? [...usable] : [];
  const missing: string[] = [];
  for (const name of [...new Set(def.skills)]) {
    const skill = byName.get(name);
    if (!skill) missing.push(name);
    else if (!selected.includes(skill)) selected.push(skill);
  }
  return { skills: selected, missing };
}

/** 创建子代理的资源加载器。 */
export async function createSubagentResourceLoader(
  def: Pick<SubagentDefinition, "systemPrompt" | "systemPromptMode" | "inheritProjectContext" | "agentsMd" | "skills" | "inheritSkills">,
  deps: Pick<SubagentRunDeps, "cwd" | "agentDir">,
  extensionFactories: InlineExtension[] = [],
): Promise<{ loader: DefaultResourceLoader; missingSkills: string[] }> {
  const appendSystemPrompt: string[] = [];
  let systemPrompt: string | undefined;
  if (def.systemPrompt !== "") {
    if (def.systemPromptMode === "replace") systemPrompt = def.systemPrompt;
    else appendSystemPrompt.push(def.systemPrompt);
  }
  const noContextFiles = def.inheritProjectContext !== true;
  if (def.inheritProjectContext === null && def.agentsMd) {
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

/** 把父会话里可调用的扩展/MCP 工具包装成子会话的 customTools，实现继承主会话工具。 */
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

function wrapInjectedPiTools(
  injectedTools: readonly SubagentInjectedTool[] | undefined,
  meta: { runId: string; agent: string; phase: string },
  existingNames: ReadonlySet<string>,
): ToolDefinition[] {
  if (!injectedTools || injectedTools.length === 0) return [];
  const tools: ToolDefinition[] = [];
  for (const tool of injectedTools) {
    if (existingNames.has(tool.name) || FORBIDDEN_SUBAGENT_TOOLS.includes(tool.name as never)) continue;
    tools.push({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
      ...(tool.promptGuidelines ? { promptGuidelines: [...tool.promptGuidelines] } : {}),
      parameters: tool.parameters,
      execute: async (_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => {
        const res = await tool.execute(params ?? {}, signal ?? new AbortController().signal, meta);
        if (res.isError) {
          const text = res.content.map((c) => c.text).join("\n").trim() || `工具 ${tool.name} 执行失败`;
          throw new Error(text);
        }
        return { content: res.content, details: res.details };
      },
    } as unknown as ToolDefinition);
  }
  return tools;
}

/** 同进程 pi AgentSession 执行后端。 */
export const piSubagentBackend: SubagentBackend = {
  start(toolNames: string[], ctx: SubagentBackendContext): SubagentBackendHandle {
    let session: AgentSession | null = null;
    const pendingSteers: string[] = [];
    const stream = new ThrottledStreamEmitter((kind, text) => ctx.emit(kind, { text }));
    const disposeSession = (): void => {
      stream.clear();
      if (session) { session.dispose(); session = null; }
    };

    const done = (async (): Promise<{ summary: string }> => {
      let finalText = "";
      const bufs = { thinking: "", text: "" };
      try {
        if (!ctx.deps.model) throw new Error("agent 当前没有选择模型，无法运行 pi 子代理");
        if (!ctx.sessionManager) throw new Error("pi 子代理缺少会话管理器");
        const checkClassifier = createSubagentClassifierCheck(ctx);
        const extensionFactories: InlineExtension[] = checkClassifier
          ? [{
              name: "bearbot-subagent-classifier",
              factory: (subPi) => {
                subPi.on("tool_call", (event, extCtx) => {
                  const subTool = subPi.getAllTools().find((t) => t.name === event.toolName);
                  return checkClassifier({
                    toolName: event.toolName,
                    input: event.input as Record<string, unknown>,
                    cwd: extCtx.cwd,
                    tool: subTool?.sourceInfo.path.startsWith("builtin:") ? subTool : undefined,
                    fallbackTool: subTool,
                    nested: event.parentToolCallId !== undefined,
                    signal: extCtx.signal,
                  });
                });
              },
            }]
          : [];
        const { loader, missingSkills } = await createSubagentResourceLoader(ctx.def, ctx.deps, extensionFactories);
        if (missingSkills.length > 0) {
          process.stderr.write(`bearbot-subagent：定义 ${ctx.def.name} 引用的技能不存在：${missingSkills.join(", ")}\n`);
        }
        const effectiveThinking = resolveSubagentThinking(ctx.def, ctx.deps.thinkingLevel);
        const inherited = inheritedCustomTools(ctx.deps.parentTools, toolNames);
        const injected = wrapInjectedPiTools(
          ctx.injectedTools,
          { runId: ctx.runId, agent: ctx.def.name, phase: ctx.workflowPhase ?? "" },
          new Set([...toolNames, ...inherited.map((t) => t.name)]),
        );
        const effectiveTools = [...new Set([...toolNames, ...injected.map((t) => t.name)])];
        const created = await createAgentSession({
          cwd: ctx.deps.cwd,
          ...(ctx.deps.agentDir ? { agentDir: ctx.deps.agentDir } : {}),
          sessionManager: ctx.sessionManager,
          model: ctx.deps.model,
          ...(effectiveThinking !== undefined ? { thinkingLevel: effectiveThinking } : {}),
          ...(await modelRuntimeOptions(ctx.deps.modelRegistry, ctx.deps.model.provider)),
          tools: effectiveTools,
          customTools: [...inherited, ...injected],
          excludeTools: [...FORBIDDEN_SUBAGENT_TOOLS],
          resourceLoader: loader,
        });
        session = created.session;
        if (ctx.signal.aborted) {
          throw new Error(ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "子代理已中止");
        }
        for (const queued of pendingSteers.splice(0)) {
          void session.steer(queued, undefined, { source: "extension" }).catch(() => {});
        }
        const resetAssistant = (): void => { stream.resetBuffers(); bufs.thinking = ""; bufs.text = ""; };
        const unsubscribe = session.subscribe((event) => {
          if (event.type === "message_start" && event.message.role === "assistant") {
            resetAssistant();
          } else if (event.type === "message_update") {
            const sub = event.assistantMessageEvent;
            const kind = sub.type.startsWith("thinking_") ? "thinking" : sub.type.startsWith("text_") ? "text" : null;
            if (!kind) return;
            if (sub.type.endsWith("_start")) {
              stream.flush();
              bufs[kind] = "";
            } else if (sub.type.endsWith("_delta") && "delta" in sub && typeof sub.delta === "string") {
              bufs[kind] += sub.delta;
              stream[kind](bufs[kind]);
            } else if (sub.type.endsWith("_end")) {
              if (bufs[kind] === "" && "content" in sub && typeof sub.content === "string" && sub.content !== "") {
                bufs[kind] = sub.content;
                stream[kind](bufs[kind]);
              }
              stream.flush();
              bufs[kind] = "";
            }
          } else if (event.type === "message_end" && event.message.role === "assistant") {
            const msg = event.message as AssistantMessage;
            if (msg.usage && typeof msg.usage.totalTokens === "number") ctx.addTokens(msg.usage.totalTokens);
            const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
            if (text !== "") finalText = text;
            resetAssistant();
          } else if (event.type === "turn_end") {
            ctx.addTurn();
          } else if (event.type === "tool_execution_start") {
            ctx.addToolCall();
            stream.flush();
            ctx.emit("tool_start", { toolCallId: event.toolCallId, toolName: event.toolName, argsSummary: summarizeArgs(event.args) });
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
        disposeSession();
      }
    })();

    return {
      done,
      async steer(message: string): Promise<void> {
        const text = message.trim();
        if (text === "") throw new Error("steer message 不能为空");
        if (session) { await session.steer(text, undefined, { source: "extension" }); return; }
        pendingSteers.push(text);
      },
      cancel(): void {
        if (session) void session.abort().catch(() => {});
      },
      dispose: disposeSession,
    };
  },
};
