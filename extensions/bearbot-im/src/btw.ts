import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ExtensionContext,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { escapeAttr, escapeText } from "./render.ts";

/** Calls in the btw session do not pass the classifier, so it gets pi's read-only built-in tools only. */
export const BTW_TOOLS = ["read", "grep", "find", "ls"];

export interface BtwRequest {
  question: string;
  thread: string;
  sender: { identity: string; name: string };
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`btw 请求的 ${name} 必须是非空字符串`);
  return value;
}

export function parseBtwRequest(params: unknown): BtwRequest {
  const p = (params ?? {}) as Record<string, unknown>;
  const sender = (p.sender ?? {}) as Record<string, unknown>;
  return {
    question: nonEmpty(p.question, "question"),
    thread: nonEmpty(p.thread, "thread"),
    sender: { identity: nonEmpty(sender.identity, "sender.identity"), name: nonEmpty(sender.name, "sender.name") },
  };
}

export const btwPromptText = (request: BtwRequest): string =>
  `<bearbot-btw from="${escapeAttr(`${request.sender.name} (${request.sender.identity})`)}">${escapeText(request.question)}</bearbot-btw>`;

/** The main session's messages up to now, stripping system-message tool declarations so btw keeps only its own tools. */
export const btwSeedMessages = (ctx: ExtensionContext): Message[] =>
  (buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages as Message[]).map((m) => {
    if (m.role !== "system") return m;
    const { toolsAdded: _a, toolsRemoved: _r, ...rest } = m;
    return rest;
  });

async function modelRuntimeOptions(ctx: ExtensionContext, provider: string): Promise<Pick<CreateAgentSessionOptions, "modelRuntime">> {
  const registry = ctx.modelRegistry;
  const nativeProvider = registry.getRegisteredNativeProvider(provider);
  const providerConfig = registry.getRegisteredProviderConfig(provider);
  const runtimeKey = registry.getProviderAuthStatus(provider).source === "runtime";
  if (!nativeProvider && !providerConfig && !runtimeKey) return {};
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
  if (nativeProvider) modelRuntime.registerNativeProvider(nativeProvider);
  else if (providerConfig) modelRuntime.registerProvider(provider, providerConfig);
  await modelRuntime.refresh({ allowNetwork: false });
  if (runtimeKey) {
    const apiKey = await registry.getApiKeyForProvider(provider);
    if (apiKey === undefined) throw new Error(`服务 ${provider} 的运行时 API key 读取失败`);
    await modelRuntime.setRuntimeApiKey(provider, apiKey);
  }
  return { modelRuntime };
}

function resourceLoader(systemPrompt: string, instructions: string): ResourceLoader {
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [instructions],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

export class Btw {
  private readonly running = new Set<AgentSession>();
  private readonly pending = new Set<{ aborted: boolean }>();

  constructor(private readonly deps: { ctx: () => ExtensionContext | null; instructions: string }) {}

  async answer(request: BtwRequest): Promise<string> {
    const ctx = this.deps.ctx();
    if (!ctx) throw new Error("pi 的运行时当前不可用");
    if (!ctx.model) throw new Error("agent 当前没有选择模型");
    const reqState = { aborted: false };
    this.pending.add(reqState);
    let session: AgentSession;
    try {
      const sessionManager = SessionManager.inMemory(ctx.cwd);
      for (const message of btwSeedMessages(ctx)) {
        sessionManager.appendMessage(message as Parameters<SessionManager["appendMessage"]>[0]);
      }
      ({ session } = await createAgentSession({
        cwd: ctx.cwd,
        sessionManager,
        model: ctx.model,
        ...(ctx.thinkingLevel !== undefined ? { thinkingLevel: ctx.thinkingLevel } : {}),
        ...(await modelRuntimeOptions(ctx, ctx.model.provider)),
        tools: [...BTW_TOOLS],
        resourceLoader: resourceLoader(ctx.getSystemPrompt(), this.deps.instructions),
      }));
    } finally {
      this.pending.delete(reqState);
    }
    if (reqState.aborted) {
      session.dispose();
      throw new Error("btw 会话被中止");
    }
    this.running.add(session);
    try {
      // A question starting with "/" is text, never a command or prompt template.
      await session.prompt(btwPromptText(request), { expandPromptTemplates: false });
      const last = session.state.messages.at(-1);
      if (last?.role !== "assistant") throw new Error("btw 会话结束时没有助手消息");
      const message = last as AssistantMessage;
      if (message.stopReason === "aborted") throw new Error("btw 会话被中止");
      if (message.stopReason === "error") throw new Error(message.errorMessage ?? "模型调用出错");
      const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
      if (text === "") throw new Error("模型没有给出文字回答");
      return text;
    } finally {
      this.running.delete(session);
      session.dispose();
    }
  }

  abortAll(): void {
    for (const req of this.pending) req.aborted = true;
    for (const session of this.running) void session.abort();
  }
}
