import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  SessionManager,
  truncateTail,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type {
  ClassifierRuntimeApi,
  SubagentClassifierContext,
  SubagentRole,
} from "../../shared/classifier-bridge.ts";
import { isSubagentSessionId, subagentSessionId } from "../../shared/subagent-session.ts";
import { acpSubagentBackend } from "./acp-backend.ts";
import { truncateText, type SubagentBackend, type SubagentBackendHandle } from "./backend.ts";
import { formatAttachedFilesBlock, normalizeAttachedFiles } from "./attached-files.ts";
import type { SubagentDefinition } from "./definitions.ts";
import { piSubagentBackend } from "./pi-backend.ts";
import { isResumableStatus, statusLabel, writeRunRecord, type RunRecord, type SubagentStatus } from "./resume.ts";
import type { SubagentEvent, SubagentReporter } from "./report.ts";

export {
  createSubagentResourceLoader,
  inheritedCustomTools,
  resolveSubagentThinking,
  selectSubagentSkills,
} from "./pi-backend.ts";

/** 默认单次运行超时：5 小时，避免长任务在 30 分钟就被杀掉。 */
export const DEFAULT_TIMEOUT_MS = 18_000_000;
/** 覆盖默认超时的环境变量（毫秒，正整数）。 */
export const TIMEOUT_ENV = "BEARBOT_SUBAGENT_TIMEOUT_MS";
/** 显式配置默认通知来源的环境变量（会话串 id，例如 telegram:-100…）；未配置时缺少 origin 不发通知。 */
export const NOTIFY_ORIGIN_ENV = "BEARBOT_SUBAGENT_NOTIFY_ORIGIN";
/** 完成结果完整副本写入工作区的目录（相对工作区）。 */
export const ARTIFACT_DIR = "subagent-out";
const ARTIFACT_MAX_BYTES = 512 * 1024;
const RESULT_NOTIFY_MAX_BYTES = 12_000;

export const isSubagentSession = isSubagentSessionId;

export interface SubagentCompletion {
  runId: string;
  sessionId: string;
  sessionFile: string;
  artifactPath: string;
  agent: string;
  task: string;
  origin: string;
  /** 继承自发起/恢复回合的权限角色。 */
  role: SubagentRole;
  provider?: string;
  model?: string;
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
  /** 父会话全部工具元信息（含 description、annotations 与 sourceInfo），用于子代理 classifier 检查。 */
  parentToolInfos?: readonly ToolInfo[];
  model: ExtensionContext["model"];
  modelRegistry: ExtensionContext["modelRegistry"];
  thinkingLevel: ExtensionContext["thinkingLevel"];
  parentSessionFile: string | null;
  /** member 权限子代理使用的 classifier 检查句柄与发起回合上下文快照。 */
  classifier?: {
    api: ClassifierRuntimeApi;
    context: SubagentClassifierContext;
  };
  /** ACP 模式下 contact_supervisor 向父会话发消息的回调。 */
  contactSupervisor?: (message: string, info: { runId: string; agent: string; origin: string }) => Promise<void> | void;
}

export interface SubagentRunInit {
  def: SubagentDefinition;
  task: string;
  origin: string;
  deps: SubagentRunDeps;
  reporter: SubagentReporter;
  onComplete: (completion: SubagentCompletion) => void;
  /** 无论是否触发主会话通知，每次运行进入终态都会调用一次（供工作流编排器收集结果）。 */
  onFinished?: ((completion: SubagentCompletion) => void) | null;
  onSettled?: ((runId: string) => void) | null;
  timeoutMs: number;
  /** 主代理派发时强调的相关文件路径列表；恢复时从运行记录沿用。 */
  attachedFiles?: string[];
  /** 继承的权限角色（admin 或 member，默认 member）。 */
  role?: SubagentRole;
  /** 所属工作流上下文（可选，仅由 bearbot-workflow 传入）。 */
  workflow?: { id: string; phase: string };
  /** 恢复已有运行时提供原记录、打开的会话管理器与继续指令；新运行不传。 */
  resumeRecord?: RunRecord;
  sessionManager?: SessionManager;
  prompt?: string;
  /** 恢复时的可选补充指令（ACP 不支持 session/load/resume 而新建会话时写入继续提示）。 */
  resumeInstruction?: string;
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

/**
 * 解析通知目标 origin：优先运行记录自身来源，其次最近一次派发回合来源，最后仅在显式配置
 * BEARBOT_SUBAGENT_NOTIFY_ORIGIN 时采用配置值；都没有时返回空字符串，不默认发往任何个人私聊。
 */
export function resolveNotificationOrigin(
  runOrigin: string | null | undefined,
  turnOrigin: string | null | undefined,
  envValue: string | undefined = process.env[NOTIFY_ORIGIN_ENV],
): string {
  for (const candidate of [runOrigin, turnOrigin, envValue]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed !== "") return trimmed;
    }
  }
  return "";
}

/** ACP 运行没有 pi 消息会话；仍写入只含 session 头部的占位 .jsonl，保持会话路径与恢复定位一致。 */
function writeAcpSessionPlaceholder(
  sessionFile: string,
  cwd: string,
  sessionId: string,
  startedAt: number,
  parentSessionFile: string | null,
): void {
  if (sessionFile === "" || existsSync(sessionFile)) return;
  try {
    mkdirSync(dirname(sessionFile), { recursive: true, mode: 0o700 });
    const header = {
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date(startedAt).toISOString(),
      cwd,
      ...(parentSessionFile ? { parentSession: parentSessionFile } : {}),
    };
    writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch {
    // 占位文件写入失败不影响 ACP 运行；元数据仍可按 runId/sessionId 定位。
  }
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
    `- 后端：${record.backend === "acp" ? "ACP" : "pi"}`,
    ...(record.model ? [`- 模型：${record.provider ? `${record.provider}/${record.model}` : record.model}`] : []),
    `- 状态：${statusLabel(info.status)}`,
    `- 来源：${record.origin || "—"}`,
    `- 工作目录：${record.cwd || "—"}`,
    `- 开始：${new Date(record.startedAt).toISOString()}`,
    `- 结束：${new Date(record.endedAt ?? record.updatedAt).toISOString()}`,
    `- 统计：${record.turns} 轮，${record.toolCalls} 次工具调用，${record.totalTokens} tokens`,
    `- 恢复次数：${record.resumeCount}`,
    `- 会话：${record.sessionId}（${record.sessionFile}）`,
    ...(record.acpSessionId ? [`- ACP 会话：${record.acpSessionId}`] : []),
    ...(record.workflowId ? [`- 所属工作流：${record.workflowId}${record.workflowPhase ? `（阶段：${record.workflowPhase}）` : ""}`] : []),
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

function buildPrompt(def: SubagentDefinition, task: string, runId: string, attachedFiles: readonly string[]): string {
  // ACP 后端不把 attachedFiles 写进提示词，改由环境变量 BEARBOT_SUBAGENT_ATTACHED_FILES 传给外部 agent 自行处理
  const attached = def.transport === "acp" ? [] : formatAttachedFilesBlock(attachedFiles);
  return [
    `<subagent-task run-id="${runId}" agent="${def.name}">`,
    task,
    "</subagent-task>",
    "",
    "这是独立的后台子代理任务。请直接完成并给出最终结果；不要派发其他子代理。",
    ...(attached.length === 0 ? [] : ["", ...attached]),
  ].join("\n");
}

function backendFor(def: SubagentDefinition): SubagentBackend {
  return def.transport === "acp" ? acpSubagentBackend : piSubagentBackend;
}

/**
 * 单个后台子代理的公共生命周期管理器：
 * 负责 runId/会话文件、运行记录与产物落盘、事件上报、超时/停止/关闭、实时 steer 转发与完成通知。
 * 具体执行由 piSubagentBackend 或 acpSubagentBackend 承担。
 */
export class SubagentRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly backend: SubagentDefinition["transport"];
  readonly role: SubagentRole;
  private readonly def: SubagentDefinition;
  private readonly task: string;
  private readonly origin: string;
  private readonly attachedFiles: string[];
  private readonly deps: SubagentRunDeps;
  private readonly reporter: SubagentReporter;
  private readonly onComplete: (completion: SubagentCompletion) => void;
  private readonly onFinished: ((completion: SubagentCompletion) => void) | null;
  private readonly onSettled: ((runId: string) => void) | null;
  private readonly workflowId: string | null;
  private readonly workflowPhase: string | null;
  private readonly sessionManager: SessionManager | null;
  private readonly promptText: string;
  private readonly resumeRecord: RunRecord | null;
  private readonly resumeInstruction: string | null;
  private readonly abortController = new AbortController();
  private backendHandle: SubagentBackendHandle | null = null;
  private acpSessionId: string | null;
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
    this.backend = init.def.transport;
    this.role = init.role ?? init.resumeRecord?.role ?? "member";
    this.task = init.task;
    this.origin = init.origin;
    this.attachedFiles = normalizeAttachedFiles(init.resumeRecord?.attachedFiles ?? init.attachedFiles) ?? [];
    this.deps = init.deps;
    this.reporter = init.reporter;
    this.onComplete = init.onComplete;
    this.onFinished = init.onFinished ?? null;
    this.onSettled = init.onSettled ?? null;
    this.workflowId = init.workflow?.id ?? init.resumeRecord?.workflowId ?? null;
    this.workflowPhase = init.workflow?.phase ?? init.resumeRecord?.workflowPhase ?? null;
    this.timeoutMs = init.timeoutMs;
    this.resumeRecord = init.resumeRecord ?? null;
    this.resumeInstruction = init.resumeInstruction?.trim() ?? null;
    this.runId = init.resumeRecord?.runId ?? `sa-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    this.sessionId = init.resumeRecord?.sessionId ?? subagentSessionId(this.runId);
    this.acpSessionId = init.resumeRecord?.acpSessionId ?? null;
    this.turns = init.resumeRecord?.turns ?? 0;
    this.toolCalls = init.resumeRecord?.toolCalls ?? 0;
    this.totalTokens = init.resumeRecord?.totalTokens ?? 0;
    this.resumeCount = init.resumeRecord ? init.resumeRecord.resumeCount + 1 : 0;
    this.startedAt = init.resumeRecord?.startedAt ?? Date.now();
    if (init.sessionManager) {
      this.sessionManager = init.sessionManager;
      this.sessionFile = init.sessionManager.getSessionFile() ?? "";
    } else if (init.def.transport === "acp" && init.resumeRecord?.sessionFile && existsSync(init.resumeRecord.sessionFile)) {
      this.sessionManager = null;
      this.sessionFile = init.resumeRecord.sessionFile;
    } else {
      const manager = SessionManager.create(init.deps.cwd, init.deps.sessionDir, {
        id: this.sessionId,
        ...(init.deps.parentSessionFile ? { parentSession: init.deps.parentSessionFile } : {}),
      });
      this.sessionManager = init.def.transport === "acp" ? null : manager;
      this.sessionFile = manager.getSessionFile() ?? "";
    }
    if (init.def.transport === "acp") {
      writeAcpSessionPlaceholder(this.sessionFile, init.deps.cwd, this.sessionId, this.startedAt, init.deps.parentSessionFile);
    }
    this.promptText = init.prompt ?? buildPrompt(init.def, init.task, this.runId, this.attachedFiles);
  }

  start(toolNames: string[]): void {
    this.persistRecord({ status: "running" });
    const kind = this.resumeCount > 0 ? "resumed" : "started";
    const thinkingLevel = this.def.transport === "acp" ? undefined : (this.def.thinking ?? this.deps.thinkingLevel);
    const modelFields = this.def.transport === "acp"
      ? { provider: "acp" }
      : this.deps.model
        ? { provider: this.deps.model.provider, model: this.deps.model.id }
        : {};
    this.reporter.publish(this.event(kind, {
      agent: this.def.name,
      task: this.task,
      origin: this.origin,
      ...modelFields,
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

    const handle = backendFor(this.def).start(toolNames, {
      runId: this.runId,
      def: this.def,
      task: this.task,
      role: this.role,
      origin: this.origin,
      deps: this.deps,
      attachedFiles: this.attachedFiles,
      promptText: this.promptText,
      sessionManager: this.sessionManager,
      resumeRecord: this.resumeRecord,
      resumeInstruction: this.resumeInstruction,
      signal: this.abortController.signal,
      isStopping: () => this.stopKind !== null,
      emit: (evKind, fields) => this.reporter.publish(this.event(evKind, fields)),
      addTurn: () => { this.turns += 1; },
      addToolCall: () => { this.toolCalls += 1; },
      addTokens: (tokens) => { this.totalTokens += tokens; },
      setAcpSessionId: (id) => { this.acpSessionId = id; },
      persistRunning: () => { this.persistRecord({ status: "running" }); },
    });
    this.backendHandle = handle;

    void handle.done.then(
      ({ summary }) => {
        if (this.stopKind !== null) {
          this.finish(this.stopKind, { error: this.stopError ?? "子代理已中止", notify: !this.disposed && this.stopKind !== "stopped" });
          return;
        }
        this.finish("completed", { summary });
      },
      (error: unknown) => {
        const status: Exclude<SubagentStatus, "running"> = this.stopKind ?? "failed";
        const message = this.stopKind !== null
          ? this.stopError ?? (error instanceof Error ? error.message : String(error))
          : error instanceof Error ? error.message : String(error);
        this.finish(status, { error: message, notify: !this.disposed && status !== "stopped" });
      },
    );
  }

  /** 向正在运行的子代理发送实时引导指令（宿主 → 子代理/远程 ACP agent）。 */
  async steer(message: string): Promise<void> {
    if (this.completed || this.stopKind !== null || this.disposed) {
      throw new Error(`子代理 ${this.runId} 已停止或结束，无法 steer；请改用 subagent_resume`);
    }
    if (!this.backendHandle) {
      throw new Error(`子代理 ${this.runId} 尚未启动`);
    }
    await this.backendHandle.steer(message);
  }

  /** 显式中止（超时或手动停止）：保留会话与工作区改动，标记状态后由后端收尾。 */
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
    this.backendHandle?.cancel(reason);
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
    this.backendHandle?.dispose();
    this.backendHandle = null;
  }

  private event(kind: SubagentEvent["kind"], fields: Partial<SubagentEvent> = {}): SubagentEvent {
    return {
      runId: this.runId,
      ts: Date.now(),
      kind,
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      ...(this.workflowId ? { workflowId: this.workflowId } : {}),
      ...(this.workflowPhase ? { workflowPhase: this.workflowPhase } : {}),
      ...fields,
    };
  }

  private buildRecord(patch: Partial<RunRecord>, now = Date.now()): RunRecord {
    return {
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
      ...(this.attachedFiles.length > 0 ? { attachedFiles: this.attachedFiles } : {}),
      ...(this.def.transport === "acp" ? { backend: "acp" as const } : {}),
      ...(this.def.transport === "pi" && this.deps.model
        ? { provider: this.deps.model.provider, model: this.deps.model.id }
        : {}),
      role: this.role,
      ...(this.acpSessionId ? { acpSessionId: this.acpSessionId } : {}),
      ...(this.workflowId ? { workflowId: this.workflowId } : {}),
      ...(this.workflowPhase ? { workflowPhase: this.workflowPhase } : {}),
      ...patch,
    };
  }

  private persistRecord(patch: Partial<RunRecord>): RunRecord {
    const record = this.buildRecord(patch);
    try {
      writeRunRecord(this.deps.sessionDir, record);
    } catch (error) {
      process.stderr.write(`bearbot-subagent：写入运行记录失败（不影响执行）：${error instanceof Error ? error.message : String(error)}\n`);
    }
    return record;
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
    const recordPreview = this.buildRecord({
      status,
      endedAt: now,
      artifactPath: artifactRel,
      ...(info.summary === undefined ? {} : { summary: info.summary }),
      ...(info.error === undefined ? {} : { error: info.error }),
    }, now);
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
    const resumable = isResumableStatus(status);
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
    const completion: SubagentCompletion = {
      runId: this.runId,
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      artifactPath: artifactPath ?? "",
      agent: this.def.name,
      task: this.task,
      origin: this.origin,
      role: this.role,
      ...(this.def.transport === "pi" && this.deps.model
        ? { provider: this.deps.model.provider, model: this.deps.model.id }
        : {}),
      status,
      ...(info.summary === undefined ? {} : { summary: info.summary }),
      ...(info.error === undefined ? {} : { error: info.error }),
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      resumeCount: this.resumeCount,
      resumable,
      timeoutMs: this.timeoutMs,
    };
    this.onFinished?.(completion);
    if (info.notify === false || this.disposed) return;
    this.onComplete(completion);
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
      if (c.status === "completed") {
        lines.push(`可继续：如需基于此子代理的上下文继续追问或推进后续工作，可调用 subagent_resume（runId：${c.runId}，并传入 instruction）。`);
      } else {
        lines.push(`可恢复：如需继续，可调用 subagent_resume（runId：${c.runId}）；会保留上下文、工作目录与已完成改动，不重复已完成步骤。`);
      }
    }
    return lines.join("\n");
  });
  return [
    completions.length === 1 ? "后台子代理任务已结束：" : `${completions.length} 个后台子代理任务已结束：`,
    ...blocks,
    "请根据以上结果继续处理；完整内容可读取上面的产物文件，或查看 Web UI 的「子代理」页面。",
  ].join("\n\n");
}
