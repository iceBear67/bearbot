import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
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
import { safeArtifactRelativePath, writeWorkspaceArtifact } from "../../shared/record-store.ts";
import {
  errorMessage,
  formatTimeout,
  parsePositiveInt,
  resolveNotificationOrigin as resolveNotifyOriginShared,
} from "../../shared/runtime-utils.ts";
import type { SubagentInjectedTool } from "../../shared/subagent-bridge.ts";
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
export { formatTimeout, parsePositiveInt as parsePositiveMs };

/** 默认单次运行超时：5 小时，避免长任务在 30 分钟就被杀掉。 */
export const DEFAULT_TIMEOUT_MS = 18_000_000;
export const TIMEOUT_ENV = "BEARBOT_SUBAGENT_TIMEOUT_MS";
export const NOTIFY_ORIGIN_ENV = "BEARBOT_SUBAGENT_NOTIFY_ORIGIN";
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
  parentToolInfos?: readonly ToolInfo[];
  model: ExtensionContext["model"];
  modelRegistry: ExtensionContext["modelRegistry"];
  thinkingLevel: ExtensionContext["thinkingLevel"];
  parentSessionFile: string | null;
  classifier?: { api: ClassifierRuntimeApi; context: SubagentClassifierContext };
  contactSupervisor?: (message: string, info: { runId: string; agent: string; origin: string }) => Promise<void> | void;
}

export interface SubagentRunInit {
  def: SubagentDefinition;
  task: string;
  origin: string;
  deps: SubagentRunDeps;
  reporter: SubagentReporter;
  onComplete: (completion: SubagentCompletion) => void;
  onFinished?: ((completion: SubagentCompletion) => void) | null;
  onSettled?: ((runId: string) => void) | null;
  timeoutMs: number;
  attachedFiles?: string[];
  role?: SubagentRole;
  workflow?: { id: string; phase: string };
  injectedTools?: readonly SubagentInjectedTool[];
  promptAppendix?: string;
  resumeRecord?: RunRecord;
  sessionManager?: SessionManager;
  prompt?: string;
  resumeInstruction?: string;
}

/** 超时优先级：工具参数 > 定义 frontmatter > 环境变量 BEARBOT_SUBAGENT_TIMEOUT_MS > 5 小时默认。 */
export function resolveTimeoutMs(
  def: Pick<SubagentDefinition, "timeoutMs">,
  override?: number,
  envValue: string | undefined = process.env[TIMEOUT_ENV],
): number {
  if (override !== undefined) {
    const parsed = parsePositiveInt(override);
    if (parsed === null) throw new Error("timeoutMs 必须是正整数（毫秒）");
    return parsed;
  }
  if (def.timeoutMs !== null && def.timeoutMs !== undefined) return def.timeoutMs;
  return parsePositiveInt(envValue) ?? DEFAULT_TIMEOUT_MS;
}

export function resolveNotificationOrigin(
  runOrigin: string | null | undefined,
  turnOrigin: string | null | undefined,
  envValue: string | undefined = process.env[NOTIFY_ORIGIN_ENV],
): string {
  return resolveNotifyOriginShared(runOrigin, turnOrigin, envValue);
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
  } catch { /* 占位文件写入失败不影响 ACP 运行；元数据仍可按 runId/sessionId 定位。 */ }
}

export const artifactRelativePath = (runId: string): string => safeArtifactRelativePath(ARTIFACT_DIR, runId);

export function writeRunArtifact(
  workspaceDir: string,
  record: RunRecord,
  info: { status: Exclude<SubagentStatus, "running">; summary?: string; error?: string; artifactRel: string },
): string | null {
  if (workspaceDir === "") return null;
  let body = info.status === "completed" ? info.summary ?? "" : info.error ?? "";
  if (Buffer.byteLength(body, "utf8") > ARTIFACT_MAX_BYTES) {
    body = `${truncateTail(body, { maxBytes: ARTIFACT_MAX_BYTES }).content}\n（结果过长，已截断）`;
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
  return writeWorkspaceArtifact(workspaceDir, info.artifactRel, lines.join("\n"));
}

function buildPrompt(
  def: SubagentDefinition,
  task: string,
  runId: string,
  attachedFiles: readonly string[],
  promptAppendix?: string,
): string {
  const attached = def.transport === "acp" ? [] : formatAttachedFilesBlock(attachedFiles);
  const appendix = promptAppendix?.trim() ?? "";
  return [
    `<subagent-task run-id="${runId}" agent="${def.name}">`,
    task,
    "</subagent-task>",
    "",
    "这是独立的后台子代理任务。请直接完成并给出最终结果；不要派发其他子代理。",
    ...(attached.length === 0 ? [] : ["", ...attached]),
    ...(appendix === "" ? [] : ["", appendix]),
  ].join("\n");
}

const backendFor = (def: SubagentDefinition): SubagentBackend =>
  def.transport === "acp" ? acpSubagentBackend : piSubagentBackend;

/** 单个后台子代理的公共生命周期管理器。 */
export class SubagentRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly backend: SubagentDefinition["transport"];
  readonly role: SubagentRole;
  private readonly record: RunRecord;
  private readonly def: SubagentDefinition;
  private readonly attachedFiles: string[];
  private readonly deps: SubagentRunDeps;
  private readonly reporter: SubagentReporter;
  private readonly onComplete: (completion: SubagentCompletion) => void;
  private readonly onFinished: ((completion: SubagentCompletion) => void) | null;
  private readonly onSettled: ((runId: string) => void) | null;
  private readonly sessionManager: SessionManager | null;
  private readonly promptText: string;
  private readonly promptAppendix: string | undefined;
  private readonly injectedTools: readonly SubagentInjectedTool[];
  private readonly resumeRecord: RunRecord | null;
  private readonly resumeInstruction: string | null;
  private readonly abortController = new AbortController();
  private backendHandle: SubagentBackendHandle | null = null;
  private disposed = false;
  private completed = false;
  private stopKind: "timed_out" | "stopped" | null = null;
  private stopError: string | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;

  constructor(init: SubagentRunInit) {
    this.def = init.def;
    this.backend = init.def.transport;
    this.role = init.role ?? init.resumeRecord?.role ?? "member";
    this.attachedFiles = normalizeAttachedFiles(init.resumeRecord?.attachedFiles ?? init.attachedFiles) ?? [];
    this.deps = init.deps;
    this.reporter = init.reporter;
    this.onComplete = init.onComplete;
    this.onFinished = init.onFinished ?? null;
    this.onSettled = init.onSettled ?? null;
    this.timeoutMs = init.timeoutMs;
    this.resumeRecord = init.resumeRecord ?? null;
    this.resumeInstruction = init.resumeInstruction?.trim() ?? null;
    this.runId = init.resumeRecord?.runId ?? `sa-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    this.sessionId = init.resumeRecord?.sessionId ?? subagentSessionId(this.runId);
    const now = Date.now();
    const startedAt = init.resumeRecord?.startedAt ?? now;

    let sessionFile: string;
    if (init.sessionManager) {
      this.sessionManager = init.sessionManager;
      sessionFile = init.sessionManager.getSessionFile() ?? "";
    } else if (init.def.transport === "acp" && init.resumeRecord?.sessionFile && existsSync(init.resumeRecord.sessionFile)) {
      this.sessionManager = null;
      sessionFile = init.resumeRecord.sessionFile;
    } else {
      const manager = SessionManager.create(init.deps.cwd, init.deps.sessionDir, {
        id: this.sessionId,
        ...(init.deps.parentSessionFile ? { parentSession: init.deps.parentSessionFile } : {}),
      });
      this.sessionManager = init.def.transport === "acp" ? null : manager;
      sessionFile = manager.getSessionFile() ?? "";
    }
    if (init.def.transport === "acp") {
      writeAcpSessionPlaceholder(sessionFile, init.deps.cwd, this.sessionId, startedAt, init.deps.parentSessionFile);
    }

    const workflowId = init.workflow?.id ?? init.resumeRecord?.workflowId;
    const workflowPhase = init.workflow?.phase ?? init.resumeRecord?.workflowPhase;
    this.record = {
      runId: this.runId,
      sessionId: this.sessionId,
      sessionFile,
      agent: init.def.name,
      task: init.task,
      origin: init.origin,
      cwd: init.deps.cwd,
      status: "running",
      startedAt,
      updatedAt: now,
      turns: init.resumeRecord?.turns ?? 0,
      toolCalls: init.resumeRecord?.toolCalls ?? 0,
      totalTokens: init.resumeRecord?.totalTokens ?? 0,
      resumeCount: init.resumeRecord ? init.resumeRecord.resumeCount + 1 : 0,
      timeoutMs: init.timeoutMs,
      artifactPath: artifactRelativePath(this.runId),
      role: this.role,
      ...(this.attachedFiles.length > 0 ? { attachedFiles: this.attachedFiles } : {}),
      ...(init.def.transport === "acp" ? { backend: "acp" as const } : {}),
      ...(init.def.transport === "pi" && init.deps.model ? { provider: init.deps.model.provider, model: init.deps.model.id } : {}),
      ...(init.resumeRecord?.acpSessionId ? { acpSessionId: init.resumeRecord.acpSessionId } : {}),
      ...(workflowId ? { workflowId } : {}),
      ...(workflowPhase ? { workflowPhase } : {}),
    };
    this.promptAppendix = init.promptAppendix?.trim() ? init.promptAppendix.trim() : undefined;
    this.injectedTools = init.injectedTools ? [...init.injectedTools] : [];
    this.promptText = init.prompt ?? buildPrompt(init.def, init.task, this.runId, this.attachedFiles, this.promptAppendix);
  }

  start(toolNames: string[]): void {
    this.persistRecord();
    const kind = this.record.resumeCount > 0 ? "resumed" : "started";
    const thinkingLevel = this.def.transport === "acp" ? undefined : (this.def.thinking ?? this.deps.thinkingLevel);
    const modelFields = this.def.transport === "acp"
      ? { provider: "acp" }
      : this.deps.model
        ? { provider: this.deps.model.provider, model: this.deps.model.id }
        : {};
    this.reporter.publish(this.event(kind, {
      agent: this.record.agent,
      task: this.record.task,
      origin: this.record.origin,
      ...modelFields,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      sessionFile: this.record.sessionFile,
      artifactPath: artifactRelativePath(this.runId),
      ...(this.record.resumeCount > 0 ? { resumeCount: this.record.resumeCount } : {}),
      timeoutMs: this.timeoutMs,
    }));
    this.timeoutTimer = setTimeout(() => {
      this.requestStop("timed_out", `子代理超过 ${formatTimeout(this.timeoutMs)}（${this.timeoutMs}ms）未完成`);
    }, this.timeoutMs);
    this.timeoutTimer.unref?.();

    const handle = backendFor(this.def).start(toolNames, {
      runId: this.runId,
      def: this.def,
      task: this.record.task,
      role: this.role,
      origin: this.record.origin,
      deps: this.deps,
      attachedFiles: this.attachedFiles,
      promptText: this.promptText,
      ...(this.promptAppendix ? { promptAppendix: this.promptAppendix } : {}),
      ...(this.injectedTools.length > 0 ? { injectedTools: this.injectedTools } : {}),
      ...(this.record.workflowPhase ? { workflowPhase: this.record.workflowPhase } : {}),
      sessionManager: this.sessionManager,
      resumeRecord: this.resumeRecord,
      resumeInstruction: this.resumeInstruction,
      signal: this.abortController.signal,
      isStopping: () => this.stopKind !== null,
      emit: (evKind, fields) => this.reporter.publish(this.event(evKind, fields)),
      addTurn: () => { this.record.turns += 1; },
      addToolCall: () => { this.record.toolCalls += 1; },
      addTokens: (tokens) => { this.record.totalTokens += tokens; },
      setAcpSessionId: (id) => { this.record.acpSessionId = id; },
      persistRunning: () => { this.persistRecord(); },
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
        const message = this.stopKind !== null ? (this.stopError ?? errorMessage(error)) : errorMessage(error);
        this.finish(status, { error: message, notify: !this.disposed && status !== "stopped" });
      },
    );
  }

  async steer(message: string): Promise<void> {
    if (this.completed || this.stopKind !== null || this.disposed) {
      throw new Error(`子代理 ${this.runId} 已停止或结束，无法 steer；请改用 subagent_resume`);
    }
    if (!this.backendHandle) throw new Error(`子代理 ${this.runId} 尚未启动`);
    await this.backendHandle.steer(message);
  }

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

  activeInfo(): { runId: string; agent: string; backend: SubagentDefinition["transport"]; workflowId?: string; workflowPhase?: string } {
    return {
      runId: this.runId,
      agent: this.record.agent,
      backend: this.backend,
      ...(this.record.workflowId ? { workflowId: this.record.workflowId } : {}),
      ...(this.record.workflowPhase ? { workflowPhase: this.record.workflowPhase } : {}),
    };
  }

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
    if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
    this.backendHandle?.dispose();
    this.backendHandle = null;
  }

  private event(kind: SubagentEvent["kind"], fields: Partial<SubagentEvent> = {}): SubagentEvent {
    return {
      runId: this.runId,
      ts: Date.now(),
      kind,
      turns: this.record.turns,
      toolCalls: this.record.toolCalls,
      totalTokens: this.record.totalTokens,
      ...(this.record.workflowId ? { workflowId: this.record.workflowId } : {}),
      ...(this.record.workflowPhase ? { workflowPhase: this.record.workflowPhase } : {}),
      ...fields,
    };
  }

  private persistRecord(label = "写入运行记录失败（不影响执行）"): void {
    this.record.updatedAt = Date.now();
    try {
      writeRunRecord(this.deps.sessionDir, this.record);
    } catch (error) {
      process.stderr.write(`bearbot-subagent：${label}：${errorMessage(error)}\n`);
    }
  }

  private finish(
    status: Exclude<SubagentStatus, "running">,
    info: { summary?: string; error?: string; notify?: boolean },
  ): void {
    if (this.completed) return;
    this.completed = true;
    if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
    const now = Date.now();
    const artifactRel = artifactRelativePath(this.runId);
    this.record.status = status;
    this.record.endedAt = now;
    this.record.updatedAt = now;
    this.record.artifactPath = artifactRel;
    if (info.summary !== undefined) this.record.summary = info.summary;
    if (info.error !== undefined) this.record.error = info.error;

    const artifactPath = writeRunArtifact(this.deps.workspaceDir, this.record, {
      status,
      ...(info.summary === undefined ? {} : { summary: info.summary }),
      ...(info.error === undefined ? {} : { error: info.error }),
      artifactRel,
    });
    this.record.artifactPath = artifactPath ?? undefined;
    this.persistRecord("写入运行记录失败");

    const summaryPreview = info.summary === undefined
      ? undefined
      : truncateTail(info.summary, { maxBytes: RESULT_NOTIFY_MAX_BYTES }).content;
    const resumable = isResumableStatus(status);
    this.reporter.publish(this.event(status, {
      agent: this.record.agent,
      task: this.record.task,
      origin: this.record.origin,
      sessionFile: this.record.sessionFile,
      ...(artifactPath === null ? {} : { artifactPath }),
      ...(this.record.resumeCount > 0 ? { resumeCount: this.record.resumeCount } : {}),
      resumable,
      timeoutMs: this.timeoutMs,
      ...(summaryPreview === undefined ? {} : { summary: summaryPreview }),
      ...(info.error === undefined ? {} : { error: info.error }),
    }));
    this.onSettled?.(this.runId);
    const completion: SubagentCompletion = {
      runId: this.runId,
      sessionId: this.sessionId,
      sessionFile: this.record.sessionFile,
      artifactPath: artifactPath ?? "",
      agent: this.record.agent,
      task: this.record.task,
      origin: this.record.origin,
      role: this.role,
      ...(this.record.provider && this.record.model ? { provider: this.record.provider, model: this.record.model } : {}),
      status,
      ...(info.summary === undefined ? {} : { summary: info.summary }),
      ...(info.error === undefined ? {} : { error: info.error }),
      turns: this.record.turns,
      toolCalls: this.record.toolCalls,
      totalTokens: this.record.totalTokens,
      resumeCount: this.record.resumeCount,
      resumable,
      timeoutMs: this.timeoutMs,
    };
    this.onFinished?.(completion);
    if (info.notify !== false && !this.disposed) this.onComplete(completion);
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
      lines.push(
        c.status === "completed"
          ? `可继续：如需基于此子代理的上下文继续追问或推进后续工作，可调用 subagent_resume（runId：${c.runId}，并传入 instruction）。`
          : `可恢复：如需继续，可调用 subagent_resume（runId：${c.runId}）；会保留上下文、工作目录与已完成改动，不重复已完成步骤。`,
      );
    }
    return lines.join("\n");
  });
  return [
    completions.length === 1 ? "后台子代理任务已结束：" : `${completions.length} 个后台子代理任务已结束：`,
    ...blocks,
    "请根据以上结果继续处理；完整内容可读取上面的产物文件，或查看 Web UI 的「子代理」页面。",
  ].join("\n\n");
}
