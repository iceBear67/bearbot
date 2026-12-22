import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  truncateTail,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ExtensionContext,
  type ExtensionToolContext,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { isSubagentSessionId, subagentSessionId } from "../../shared/subagent-session.ts";
import { BUILTIN_TOOL_NAMES, FORBIDDEN_SUBAGENT_TOOLS, resolveSubagentTools, type SubagentDefinition } from "./definitions.ts";
import { statusLabel, writeRunRecord, type RunRecord, type SubagentStatus } from "./resume.ts";
import type { SubagentEvent, SubagentReporter } from "./report.ts";

/** 与旧 bridge 的兜底一致：没有来源回合时把完成通知发到管理员 TG 私聊。 */
export const FALLBACK_ORIGIN = "telegram:1084750068";
/** 默认单次运行超时：5 小时，避免长任务在 30 分钟就被杀掉。 */
export const DEFAULT_TIMEOUT_MS = 18_000_000;
/** 覆盖默认超时的环境变量（毫秒，正整数）。 */
export const TIMEOUT_ENV = "BEARBOT_SUBAGENT_TIMEOUT_MS";
/** 完成结果完整副本写入工作区的目录（相对工作区）。 */
export const ARTIFACT_DIR = "subagent-out";
const ARTIFACT_MAX_BYTES = 512 * 1024;
const ARGS_MAX_CHARS = 300;
const RESULT_MAX_CHARS = 500;
const THOUGHT_THROTTLE_MS = 200;
const TEXT_THROTTLE_MS = 150;
const RESULT_NOTIFY_MAX_BYTES = 12_000;
const MAX_EVENTS_TEXT = 16_000;

export const isSubagentSession = isSubagentSessionId;

export interface SubagentCompletion {
  runId: string;
  sessionId: string;
  sessionFile: string;
  artifactPath: string;
  agent: string;
  task: string;
  origin: string;
  status: Exclude<SubagentStatus, "running">;
  summary?: string;
  error?: string;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  resumeCount: number;
  resumable: boolean;
  timeoutMs: number;
}

export interface SubagentRunDeps {
  cwd: string;
  agentDir: string;
  workspaceDir: string;
  sessionDir: string;
  parentTools: ExtensionToolContext["tools"];
  model: NonNullable<ExtensionContext["model"]>;
  modelRegistry: ExtensionContext["modelRegistry"];
  thinkingLevel: ExtensionContext["thinkingLevel"];
  parentSessionFile: string | null;
}

export interface SubagentRunInit {
  def: SubagentDefinition;
  task: string;
  origin: string;
  deps: SubagentRunDeps;
  reporter: SubagentReporter;
  onComplete: (completion: SubagentCompletion) => void;
  onSettled?: ((runId: string) => void) | null;
  timeoutMs: number;
  /** 恢复已有运行时提供原记录、打开的会话管理器与继续指令；新运行不传。 */
  resumeRecord?: RunRecord;
  sessionManager?: SessionManager;
  prompt?: string;
}

function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function summarizeArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  try {
    return truncateText(typeof args === "string" ? args : JSON.stringify(args), ARGS_MAX_CHARS);
  } catch {
    return "";
  }
}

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

export function parsePositiveMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/** 超时优先级：工具参数 > 定义 frontmatter > 环境变量 BEARBOT_SUBAGENT_TIMEOUT_MS > 5 小时默认。 */
export function resolveTimeoutMs(
  def: Pick<SubagentDefinition, "timeoutMs">,
  override?: number,
  envValue: string | undefined = process.env[TIMEOUT_ENV],
): number {
  if (override !== undefined) {
    const parsed = parsePositiveMs(override);
    if (parsed === null) throw new Error("timeoutMs 必须是正整数（毫秒）");
    return parsed;
  }
  if (def.timeoutMs !== null && def.timeoutMs !== undefined) return def.timeoutMs;
  const fromEnv = parsePositiveMs(envValue);
  if (fromEnv !== null) return fromEnv;
  return DEFAULT_TIMEOUT_MS;
}

export function formatTimeout(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  if (ms % 1000 === 0) return `${ms / 1000} 秒`;
  return `${ms} 毫秒`;
}

export function artifactRelativePath(runId: string): string {
  const safe = runId.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return `${ARTIFACT_DIR}/${safe}.md`;
}

export function writeRunArtifact(
  workspaceDir: string,
  record: RunRecord,
  info: { status: Exclude<SubagentStatus, "running">; summary?: string; error?: string; artifactRel: string },
): string | null {
  if (workspaceDir === "") return null;
  const bodyText = info.status === "completed" ? info.summary ?? "" : info.error ?? "";
  let body = bodyText;
  if (Buffer.byteLength(body, "utf8") > ARTIFACT_MAX_BYTES) {
    body = truncateTail(body, { maxBytes: ARTIFACT_MAX_BYTES }).content + "\n（结果过长，已截断）";
  }
  const lines = [
    `# 子代理运行 ${record.runId}`,
    "",
    `- 定义：${record.agent}`,
    `- 状态：${statusLabel(info.status)}`,
    `- 来源：${record.origin || "—"}`,
    `- 工作目录：${record.cwd || "—"}`,
    `- 开始：${new Date(record.startedAt).toISOString()}`,
    `- 结束：${new Date(record.endedAt ?? record.updatedAt).toISOString()}`,
    `- 统计：${record.turns} 轮，${record.toolCalls} 次工具调用，${record.totalTokens} tokens`,
    `- 恢复次数：${record.resumeCount}`,
    `- 会话：${record.sessionId}（${record.sessionFile}）`,
    "",
    "## 任务",
    "",
    record.task,
    "",
    info.status === "completed" ? "## 结果" : "## 错误",
    "",
    body === "" ? "（无）" : body,
    "",
  ];
  try {
    const target = join(workspaceDir, info.artifactRel);
    mkdirSync(join(workspaceDir, ARTIFACT_DIR), { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    writeFileSync(temp, lines.join("\n"), { encoding: "utf8", mode: 0o644 });
    renameSync(temp, target);
    try { chmodSync(target, 0o644); } catch { /* 权限调整失败不影响内容 */ }
    return info.artifactRel;
  } catch {
    try { rmSync(`${join(workspaceDir, info.artifactRel)}.${process.pid}.tmp`, { force: true }); } catch { /* ignore */ }
    return null;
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

function buildPrompt(def: SubagentDefinition, task: string, runId: string): string {
  return [
    `<subagent-task run-id="${runId}" agent="${def.name}">`,
    task,
    "</subagent-task>",
    "",
    "这是独立的后台子代理任务。请直接完成并给出最终结果；不要派发其他子代理。",
  ].join("\n");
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

/** 执行单个子代理：创建或恢复持久化 pi 会话、转发流式进度、超时中止、完成后回调通知主会话。 */
export class SubagentRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly timeoutMs: number;
  private readonly def: SubagentDefinition;
  private readonly task: string;
  private readonly origin: string;
  private readonly deps: SubagentRunDeps;
  private readonly reporter: SubagentReporter;
  private readonly onComplete: (completion: SubagentCompletion) => void;
  private readonly onSettled: ((runId: string) => void) | null;
  private readonly sessionManager: SessionManager;
  private readonly promptText: string;
  private readonly resumeRecord: RunRecord | null;
  private readonly abortController = new AbortController();
  private session: AgentSession | null = null;
  private sessionFile: string;
  private disposed = false;
  private completed = false;
  private stopKind: "timed_out" | "stopped" | null = null;
  private stopError: string | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private turns: number;
  private toolCalls: number;
  private totalTokens: number;
  private resumeCount: number;
  private readonly startedAt: number;

  constructor(init: SubagentRunInit) {
    this.def = init.def;
    this.task = init.task;
    this.origin = init.origin;
    this.deps = init.deps;
    this.reporter = init.reporter;
    this.onComplete = init.onComplete;
    this.onSettled = init.onSettled ?? null;
    this.timeoutMs = init.timeoutMs;
    this.resumeRecord = init.resumeRecord ?? null;
    this.runId = init.resumeRecord?.runId ?? `sa-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    this.sessionId = init.resumeRecord?.sessionId ?? subagentSessionId(this.runId);
    this.turns = init.resumeRecord?.turns ?? 0;
    this.toolCalls = init.resumeRecord?.toolCalls ?? 0;
    this.totalTokens = init.resumeRecord?.totalTokens ?? 0;
    this.resumeCount = init.resumeRecord ? init.resumeRecord.resumeCount + 1 : 0;
    this.startedAt = init.resumeRecord?.startedAt ?? Date.now();
    this.sessionManager = init.sessionManager ?? SessionManager.create(init.deps.cwd, init.deps.sessionDir, {
      id: this.sessionId,
      ...(init.deps.parentSessionFile ? { parentSession: init.deps.parentSessionFile } : {}),
    });
    this.sessionFile = this.sessionManager.getSessionFile() ?? "";
    this.promptText = init.prompt ?? buildPrompt(init.def, init.task, this.runId);
  }

  start(toolNames: string[]): void {
    this.persistRecord({ status: "running" });
    const kind = this.resumeCount > 0 ? "resumed" : "started";
    const thinkingLevel = resolveSubagentThinking(this.def, this.deps.thinkingLevel);
    this.reporter.publish(this.event(kind, {
      agent: this.def.name,
      task: this.task,
      origin: this.origin,
      provider: this.deps.model.provider,
      model: this.deps.model.id,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      sessionFile: this.sessionFile,
      artifactPath: artifactRelativePath(this.runId),
      ...(this.resumeCount > 0 ? { resumeCount: this.resumeCount } : {}),
      timeoutMs: this.timeoutMs,
    }));
    this.timeoutTimer = setTimeout(() => {
      this.requestStop("timed_out", `子代理超过 ${formatTimeout(this.timeoutMs)}（${this.timeoutMs}ms）未完成`);
    }, this.timeoutMs);
    this.timeoutTimer.unref?.();
    void this.execute(toolNames);
  }

  /** 显式中止（超时或手动停止）：保留会话与工作区改动，标记状态后由 execute 收尾。 */
  stop(kind: "timed_out" | "stopped" = "stopped", reason = kind === "timed_out" ? "子代理超时" : "子代理已停止"): void {
    this.requestStop(kind, reason);
  }

  private requestStop(kind: "timed_out" | "stopped", reason: string): void {
    if (this.completed) return;
    if (this.stopKind === null) {
      this.stopKind = kind;
      this.stopError = reason;
    }
    if (!this.abortController.signal.aborted) this.abortController.abort(new Error(reason));
    if (this.session) void this.session.abort().catch(() => {});
  }

  /** 会话关闭时立即收尾：标记 stopped、写记录与产物，不再向主会话发通知。 */
  shutdown(): void {
    if (!this.completed) {
      this.requestStop("stopped", "子代理随会话关闭而中止");
      const status: Exclude<SubagentStatus, "running"> = this.stopKind === "timed_out" ? "timed_out" : "stopped";
      this.finish(status, { error: this.stopError ?? "子代理随会话关闭而中止", notify: false });
    }
    this.dispose();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.session) {
      this.session.dispose();
      this.session = null;
    }
  }

  private event(kind: SubagentEvent["kind"], fields: Partial<SubagentEvent> = {}): SubagentEvent {
    return {
      runId: this.runId,
      ts: Date.now(),
      kind,
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      ...fields,
    };
  }

  private persistRecord(patch: Partial<RunRecord>): RunRecord {
    const now = Date.now();
    const record: RunRecord = {
      runId: this.runId,
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      agent: this.def.name,
      task: this.task,
      origin: this.origin,
      cwd: this.deps.cwd,
      status: "running",
      startedAt: this.startedAt,
      updatedAt: now,
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      resumeCount: this.resumeCount,
      timeoutMs: this.timeoutMs,
      artifactPath: artifactRelativePath(this.runId),
      ...patch,
    };
    try {
      writeRunRecord(this.deps.sessionDir, record);
    } catch (error) {
      process.stderr.write(`bearbot-subagent：写入运行记录失败（不影响执行）：${error instanceof Error ? error.message : String(error)}\n`);
    }
    return record;
  }

  private async execute(toolNames: string[]): Promise<void> {
    let finalText = "";
    let thinkingBuf = "";
    let textBuf = "";
    let lastThinkingPush = 0;
    let lastTextPush = 0;
    let thinkingTimer: NodeJS.Timeout | null = null;
    let textTimer: NodeJS.Timeout | null = null;

    const clearTimers = (): void => {
      if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
      if (textTimer) { clearTimeout(textTimer); textTimer = null; }
    };
    const pushThinking = (): void => {
      if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
      lastThinkingPush = Date.now();
      this.reporter.publish(this.event("thinking", { text: truncateText(thinkingBuf, MAX_EVENTS_TEXT) }));
    };
    const pushText = (): void => {
      if (textTimer) { clearTimeout(textTimer); textTimer = null; }
      lastTextPush = Date.now();
      this.reporter.publish(this.event("text", { text: truncateText(textBuf, MAX_EVENTS_TEXT) }));
    };
    const scheduleThinking = (): void => {
      const now = Date.now();
      const elapsed = now - lastThinkingPush;
      if (elapsed >= THOUGHT_THROTTLE_MS) pushThinking();
      else if (!thinkingTimer) {
        thinkingTimer = setTimeout(pushThinking, THOUGHT_THROTTLE_MS - elapsed);
        thinkingTimer.unref();
      }
    };
    const scheduleText = (): void => {
      const now = Date.now();
      const elapsed = now - lastTextPush;
      if (textBuf !== "" && elapsed >= TEXT_THROTTLE_MS) pushText();
      else if (!textTimer && textBuf !== "") {
        textTimer = setTimeout(pushText, Math.max(0, TEXT_THROTTLE_MS - elapsed));
        textTimer.unref();
      }
    };
    const flushBuffers = (): void => {
      if (thinkingBuf !== "") pushThinking();
      if (textBuf !== "") pushText();
    };

    try {
      const { loader, missingSkills } = await createSubagentResourceLoader(this.def, this.deps);
      if (missingSkills.length > 0) {
        process.stderr.write(`bearbot-subagent：定义 ${this.def.name} 引用的技能不存在：${missingSkills.join(", ")}\n`);
      }
      const effectiveThinking = resolveSubagentThinking(this.def, this.deps.thinkingLevel);
      const { session } = await createAgentSession({
        cwd: this.deps.cwd,
        ...(this.deps.agentDir ? { agentDir: this.deps.agentDir } : {}),
        sessionManager: this.sessionManager,
        model: this.deps.model,
        ...(effectiveThinking !== undefined ? { thinkingLevel: effectiveThinking } : {}),
        ...(await modelRuntimeOptions(this.deps.modelRegistry, this.deps.model.provider)),
        tools: toolNames,
        customTools: inheritedCustomTools(this.deps.parentTools, toolNames),
        excludeTools: [...FORBIDDEN_SUBAGENT_TOOLS],
        resourceLoader: loader,
      });
      this.session = session;
      if (this.abortController.signal.aborted) {
        session.dispose();
        this.session = null;
        throw new Error(this.stopError ?? "子代理已中止");
      }
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "message_start" && event.message.role === "assistant") {
          flushBuffers();
          thinkingBuf = "";
          textBuf = "";
        } else if (event.type === "message_update") {
          const sub = event.assistantMessageEvent;
          if (sub.type === "thinking_delta" && typeof sub.delta === "string") {
            thinkingBuf = truncateText(thinkingBuf + sub.delta, MAX_EVENTS_TEXT);
            scheduleThinking();
          } else if (sub.type === "text_delta" && typeof sub.delta === "string") {
            textBuf = truncateText(textBuf + sub.delta, MAX_EVENTS_TEXT);
            scheduleText();
          }
        } else if (event.type === "message_end" && event.message.role === "assistant") {
          const msg = event.message as AssistantMessage;
          if (msg.usage && typeof msg.usage.totalTokens === "number") this.totalTokens += msg.usage.totalTokens;
          const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
          if (text.trim() !== "") finalText = text.trim();
          if (thinkingBuf !== "") pushThinking();
          if (textBuf !== "") pushText();
        } else if (event.type === "turn_end") {
          this.turns += 1;
        } else if (event.type === "tool_execution_start") {
          this.toolCalls += 1;
          flushBuffers();
          this.reporter.publish(this.event("tool_start", {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            argsSummary: summarizeArgs(event.args),
          }));
        } else if (event.type === "tool_execution_end") {
          flushBuffers();
          this.reporter.publish(this.event("tool_end", {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            resultPreview: summarizeResult(event.result),
            ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
            isError: event.isError,
          }));
        }
      });
      this.abortController.signal.addEventListener("abort", () => { void session.abort().catch(() => {}); }, { once: true });
      try {
        await session.prompt(this.promptText, { expandPromptTemplates: false });
        if (this.stopKind !== null) throw new Error(this.stopError ?? "子代理已中止");
        const last = session.state.messages.at(-1);
        if (last?.role === "assistant") {
          const m = last as AssistantMessage;
          if (m.stopReason === "aborted") throw new Error("子代理被中止");
          if (m.stopReason === "error") throw new Error(m.errorMessage ?? "模型调用出错");
          const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
          if (text !== "") finalText = text;
        }
        if (finalText === "") throw new Error("子代理结束时没有文字结果");
        flushBuffers();
        this.finish("completed", { summary: finalText });
      } finally {
        unsubscribe();
      }
    } catch (error) {
      clearTimers();
      const status: Exclude<SubagentStatus, "running"> = this.stopKind ?? "failed";
      const message = this.stopKind !== null
        ? this.stopError ?? (error instanceof Error ? error.message : String(error))
        : error instanceof Error ? error.message : String(error);
      this.finish(status, { error: message, notify: !this.disposed && status !== "stopped" });
    } finally {
      clearTimers();
      if (this.session) {
        this.session.dispose();
        this.session = null;
      }
    }
  }

  private finish(
    status: Exclude<SubagentStatus, "running">,
    info: { summary?: string; error?: string; notify?: boolean },
  ): void {
    if (this.completed) return;
    this.completed = true;
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    const now = Date.now();
    const artifactRel = artifactRelativePath(this.runId);
    const recordPreview: RunRecord = {
      runId: this.runId,
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      agent: this.def.name,
      task: this.task,
      origin: this.origin,
      cwd: this.deps.cwd,
      status,
      startedAt: this.startedAt,
      updatedAt: now,
      endedAt: now,
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      resumeCount: this.resumeCount,
      timeoutMs: this.timeoutMs,
      artifactPath: artifactRel,
      ...(info.summary === undefined ? {} : { summary: info.summary }),
      ...(info.error === undefined ? {} : { error: info.error }),
    };
    const artifactPath = writeRunArtifact(this.deps.workspaceDir, recordPreview, {
      status,
      ...(info.summary === undefined ? {} : { summary: info.summary }),
      ...(info.error === undefined ? {} : { error: info.error }),
      artifactRel,
    });
    const record: RunRecord = {
      ...recordPreview,
      ...(artifactPath === null ? { artifactPath: undefined } : { artifactPath }),
    };
    try {
      writeRunRecord(this.deps.sessionDir, record);
    } catch (error) {
      process.stderr.write(`bearbot-subagent：写入运行记录失败：${error instanceof Error ? error.message : String(error)}\n`);
    }
    const summaryPreview = info.summary === undefined
      ? undefined
      : truncateTail(info.summary, { maxBytes: RESULT_NOTIFY_MAX_BYTES }).content;
    const resumable = status === "failed" || status === "timed_out" || status === "stopped";
    this.reporter.publish(this.event(status, {
      agent: this.def.name,
      task: this.task,
      origin: this.origin,
      sessionFile: this.sessionFile,
      ...(artifactPath === null ? {} : { artifactPath }),
      ...(this.resumeCount > 0 ? { resumeCount: this.resumeCount } : {}),
      resumable,
      timeoutMs: this.timeoutMs,
      ...(summaryPreview === undefined ? {} : { summary: summaryPreview }),
      ...(info.error === undefined ? {} : { error: info.error }),
    }));
    this.onSettled?.(this.runId);
    if (info.notify === false || this.disposed) return;
    this.onComplete({
      runId: this.runId,
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      artifactPath: artifactPath ?? "",
      agent: this.def.name,
      task: this.task,
      origin: this.origin,
      status,
      ...(info.summary === undefined ? {} : { summary: info.summary }),
      ...(info.error === undefined ? {} : { error: info.error }),
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      resumeCount: this.resumeCount,
      resumable,
      timeoutMs: this.timeoutMs,
    });
  }
}

/** 生成回传给主会话的通知文本，结果过长时保留尾部并注明截断；提供产物路径与恢复入口。 */
export function formatCompletionPrompt(completions: SubagentCompletion[]): string {
  const blocks = completions.map((c) => {
    const label = c.status === "completed" ? "已完成" : statusLabel(c.status);
    const lines = [
      `子代理 ${c.agent}（${c.runId}）${label}`,
      `任务：${truncateText(c.task, 800)}`,
      `统计：${c.turns} 轮，${c.toolCalls} 次工具调用，${c.totalTokens} tokens${c.resumeCount > 0 ? `，已恢复 ${c.resumeCount} 次` : ""}`,
    ];
    if (c.status === "completed") {
      const result = truncateTail(c.summary ?? "", { maxBytes: RESULT_NOTIFY_MAX_BYTES });
      lines.push(`结果：\n${result.content}${result.truncated ? "\n（结果过长，已截断）" : ""}`);
    } else {
      lines.push(`错误：${c.error ?? "未知错误"}`);
    }
    if (c.artifactPath !== "") lines.push(`产物：${c.artifactPath}`);
    if (c.resumable) {
      lines.push(`可恢复：如需继续，可调用 subagent_resume（runId：${c.runId}）；会保留上下文、工作目录与已完成改动，不重复已完成步骤。`);
    }
    return lines.join("\n");
  });
  return [
    completions.length === 1 ? "后台子代理任务已结束：" : `${completions.length} 个后台子代理任务已结束：`,
    ...blocks,
    "请根据以上结果继续处理；完整内容可读取上面的产物文件，或查看 Web UI 的「子代理」页面。",
  ].join("\n\n");
}

/** 用于测试与工具定义的辅助：复制父会话工具列表并去掉递归派发工具。 */
export const inheritedToolNames = (def: SubagentDefinition, parentActiveTools: readonly string[]): string[] =>
  resolveSubagentTools(def, parentActiveTools).filter((name) => !FORBIDDEN_SUBAGENT_TOOLS.includes(name as never));
