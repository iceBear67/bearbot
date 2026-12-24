import { randomBytes } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { truncateTail, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type {
  ScopedSubagentController,
  SubagentBridgeCompletion,
  SubagentBridgeDefinition,
  SubagentBridgeHandle,
} from "../../shared/subagent-bridge.ts";
import {
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_SLICE_TIMEOUT_MS,
  DEFAULT_STACK_SIZE,
  executeWorkflowScript,
  type PhaseHostBindings,
  type PhaseOptionsInput,
  type PhaseSubagentSnapshot,
  type ResumeOptionsInput,
  type SandboxSubagentResult,
  type SandboxSubagentTaskHandle,
  type SpawnAllOptionsInput,
  type SpawnSpecInput,
  type WorkflowHostBindings,
} from "./sandbox.ts";
import type { WorkflowEvent, WorkflowReporter } from "./report.ts";
import {
  collectWorkflowRunIds,
  MAX_STORED_LOGS,
  workflowArtifactRelativePath,
  workflowStatusLabel,
  writeWorkflowArtifact,
  writeWorkflowRecord,
  type PhaseRecord,
  type PhaseSubagentRef,
  type WorkflowLogEntry,
  type WorkflowRecord,
  type WorkflowRole,
  type WorkflowStatus,
} from "./store.ts";

export const DEFAULT_WORKFLOW_TIMEOUT_MS = 18_000_000;
export const WORKFLOW_TIMEOUT_ENV = "BEARBOT_WORKFLOW_TIMEOUT_MS";
export const WORKFLOW_NOTIFY_ORIGIN_ENV = "BEARBOT_SUBAGENT_NOTIFY_ORIGIN";
export const DEFAULT_MAX_SUBAGENTS = 32;
export const HARD_MAX_SUBAGENTS = 64;
export const DEFAULT_MAX_CONCURRENCY = 4;
const MAX_PHASE_OUTPUT_BYTES = 256 * 1024;
const MAX_SANDBOX_SUMMARY_BYTES = 64 * 1024;
const MAX_SUMMARY_PREVIEW_CHARS = 600;
const MAX_SLEEP_MS = 60_000;
const DEFAULT_ARTIFACT_READ_BYTES = 64 * 1024;
const MAX_ARTIFACT_READ_BYTES = 128 * 1024;
const NOTIFY_RESULT_MAX_BYTES = 12_000;

export function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function resolveWorkflowTimeoutMs(override?: number, envValue: string | undefined = process.env[WORKFLOW_TIMEOUT_ENV]): number {
  if (override !== undefined) {
    const parsed = parsePositiveInt(override);
    if (parsed === null) throw new Error("timeoutMs 必须是正整数（毫秒）");
    return parsed;
  }
  const fromEnv = parsePositiveInt(envValue);
  if (fromEnv !== null) return fromEnv;
  return DEFAULT_WORKFLOW_TIMEOUT_MS;
}

export function formatWorkflowTimeout(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  if (ms % 1000 === 0) return `${ms / 1000} 秒`;
  return `${ms} 毫秒`;
}

export function parseJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") throw new Error("wf.parseJson 收到空文本，无法解析 JSON");
  try {
    return JSON.parse(trimmed);
  } catch {
    // 尝试提取 Markdown 代码块中的 JSON。
  }
  const fenceRegex = /```(?:json|JSON)?\s*\n([\s\S]*?)```/g;
  for (const match of trimmed.matchAll(fenceRegex)) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // 继续尝试下一个代码块。
    }
  }
  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  const starts = [firstObj, firstArr].filter((i) => i >= 0).sort((a, b) => a - b);
  for (const start of starts) {
    const open = trimmed[start];
    const close = open === "{" ? "}" : "]";
    const end = trimmed.lastIndexOf(close);
    if (end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // 继续尝试另一对括号。
      }
    }
  }
  const preview = trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
  throw new Error(`wf.parseJson 无法从文本中提取合法 JSON（内容预览：${preview}）`);
}

function truncateUtf8(text: string, maxBytes: number): { content: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { content: text, truncated: false };
  const result = truncateTail(text, { maxBytes });
  return { content: result.content, truncated: result.truncated };
}

function truncateChars(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.floor(maxChars))}…`;
}

function sanitizeSerializable(value: unknown, maxBytes: number, label: string): unknown {
  if (value === undefined) return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(`${label}必须可 JSON 序列化：${error instanceof Error ? error.message : String(error)}`);
  }
  if (serialized === undefined) return null;
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > maxBytes) {
    throw new Error(`${label}序列化后大小为 ${bytes} 字节，超过上限 ${maxBytes} 字节`);
  }
  return JSON.parse(serialized) as unknown;
}

class ConcurrencyLimiter {
  private active = 0;
  private readonly waiters: Array<{ resolve: () => void; reject: (err: Error) => void; cleanup: () => void }> = [];

  constructor(private readonly limit: number) {}

  async run<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("已取消"));
    }
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        waiter.cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new Error("已取消"));
      };
      const waiter = {
        resolve,
        reject,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    while (this.active < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      this.active += 1;
      next.cleanup();
      next.resolve();
    }
  }
}

export interface WorkflowCompletion {
  workflowId: string;
  name: string;
  origin: string;
  role: WorkflowRole;
  status: Exclude<WorkflowStatus, "running">;
  phases: PhaseRecord[];
  subagentCount: number;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  resumeCount: number;
  resumable: boolean;
  artifactPath: string;
  result?: unknown;
  error?: string;
}

export interface WorkflowRunInit {
  name: string;
  script: string;
  input?: unknown;
  /** 工作流级默认模型（规范化的 `<provider>/<modelId>`，仅对 pi 子代理生效）。 */
  model?: string;
  origin: string;
  /** 启动或恢复工作流时的回合角色；省略时沿用恢复记录或回落 member。 */
  role?: WorkflowRole;
  cwd: string;
  workspaceDir: string;
  storeDir: string;
  ctx: ExtensionToolContext;
  scopeFactory: (workflowId: string, seedRunIds?: readonly string[]) => ScopedSubagentController;
  reporter: WorkflowReporter;
  onComplete: (completion: WorkflowCompletion) => void;
  onSettled?: ((workflowId: string) => void) | null;
  timeoutMs: number;
  maxSubagents: number;
  maxConcurrency: number;
  resumeRecord?: WorkflowRecord;
  fromPhase?: string;
  sandboxOptions?: {
    memoryLimit?: number;
    maxStackSize?: number;
    sliceTimeoutMs?: number;
  };
}

export class WorkflowRun {
  readonly workflowId: string;
  readonly name: string;
  readonly origin: string;
  readonly role: WorkflowRole;
  readonly model: string | undefined;
  readonly timeoutMs: number;
  readonly maxSubagents: number;
  readonly maxConcurrency: number;
  private readonly script: string;
  private readonly input: unknown;
  private readonly cwd: string;
  private readonly workspaceDir: string;
  private readonly storeDir: string;
  private readonly ctx: ExtensionToolContext;
  private readonly scope: ScopedSubagentController;
  private readonly reporter: WorkflowReporter;
  private readonly onComplete: (completion: WorkflowCompletion) => void;
  private readonly onSettled: ((workflowId: string) => void) | null;
  private readonly sandboxOptions: WorkflowRunInit["sandboxOptions"];
  private readonly abortController = new AbortController();
  private readonly concurrencyLimiter: ConcurrencyLimiter;
  private readonly startedAt: number;
  private readonly resumeCount: number;
  private readonly checkpointByKey = new Map<string, PhaseRecord>();
  private readonly phaseOccurrence = new Map<string, number>();
  private readonly allowedArtifacts = new Set<string>();
  private readonly phases: PhaseRecord[] = [];
  private readonly logs: WorkflowLogEntry[] = [];
  private activePhase: PhaseRecord | null = null;
  private subagentCount: number;
  private turns: number;
  private toolCalls: number;
  private totalTokens: number;
  private status: WorkflowStatus = "running";
  private stopKind: "timed_out" | "cancelled" | null = null;
  private stopReason: string | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private completed = false;
  private disposed = false;
  private result: unknown = undefined;
  private errorMessage: string | undefined = undefined;
  private donePromise: Promise<WorkflowCompletion> | null = null;

  constructor(init: WorkflowRunInit) {
    this.workflowId = init.resumeRecord?.workflowId ?? `wf-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    this.name = init.name;
    this.script = init.script;
    this.input = init.input;
    this.model = init.model;
    this.origin = init.origin;
    this.role = init.role ?? init.resumeRecord?.role ?? "member";
    this.cwd = init.cwd;
    this.workspaceDir = init.workspaceDir;
    this.storeDir = init.storeDir;
    this.ctx = init.ctx;
    this.reporter = init.reporter;
    this.onComplete = init.onComplete;
    this.onSettled = init.onSettled ?? null;
    this.timeoutMs = init.timeoutMs;
    this.maxSubagents = init.maxSubagents;
    this.maxConcurrency = init.maxConcurrency;
    this.sandboxOptions = init.sandboxOptions;
    this.concurrencyLimiter = new ConcurrencyLimiter(this.maxConcurrency);
    this.startedAt = init.resumeRecord?.startedAt ?? Date.now();
    this.resumeCount = init.resumeRecord ? init.resumeRecord.resumeCount + 1 : 0;
    this.subagentCount = 0;
    this.turns = 0;
    this.toolCalls = 0;
    this.totalTokens = 0;

    const seedRunIds = init.resumeRecord ? collectWorkflowRunIds(init.resumeRecord) : [];
    this.scope = init.scopeFactory(this.workflowId, seedRunIds);

    if (init.resumeRecord) {
      for (const entry of init.resumeRecord.logs.slice(-MAX_STORED_LOGS)) {
        this.logs.push({ ...entry });
      }
      let cut = false;
      const fromPhase = init.fromPhase?.trim();
      for (const prev of init.resumeRecord.phases) {
        for (const sa of prev.subagents) {
          if (sa.artifactPath) this.allowedArtifacts.add(sa.artifactPath);
        }
        if (fromPhase && (prev.key === fromPhase || prev.name === fromPhase)) {
          cut = true;
        }
        if (!cut) {
          this.checkpointByKey.set(prev.key, prev);
        }
      }
    }
  }

  start(): Promise<WorkflowCompletion> {
    if (this.donePromise) return this.donePromise;
    this.persist();
    this.reporter.publish(this.event(this.resumeCount > 0 ? "resumed" : "started", {
      name: this.name,
      origin: this.origin,
      ...(this.model ? { model: this.model } : {}),
      script: this.script,
      timeoutMs: this.timeoutMs,
      maxSubagents: this.maxSubagents,
      artifactPath: workflowArtifactRelativePath(this.workflowId),
      ...(this.resumeCount > 0 ? { resumeCount: this.resumeCount } : {}),
    }));

    this.timeoutTimer = setTimeout(() => {
      this.requestStop("timed_out", `工作流超过 ${formatWorkflowTimeout(this.timeoutMs)}（${this.timeoutMs}ms）未完成`);
    }, this.timeoutMs);
    this.timeoutTimer.unref?.();

    const host: WorkflowHostBindings = {
      id: this.workflowId,
      name: this.name,
      input: this.input,
      model: this.model ?? null,
      agents: async (): Promise<SubagentBridgeDefinition[]> => this.scope.listDefinitions(this.cwd).agents,
      runPhase: (name, options, executor) => this.runPhase(name, options, executor),
      parseJson: (text) => parseJsonFromText(text),
      truncate: (text, maxChars) => truncateChars(text, maxChars),
      readArtifact: (artifactPath, opts) => this.readArtifact(artifactPath, opts),
      sleep: (ms) => this.sleep(ms),
      log: (level, message, data) => this.appendLog(level, message, data, this.activePhase?.name),
    };

    this.donePromise = executeWorkflowScript({
      script: this.script,
      host,
      signal: this.abortController.signal,
      memoryLimit: this.sandboxOptions?.memoryLimit ?? DEFAULT_MEMORY_LIMIT,
      maxStackSize: this.sandboxOptions?.maxStackSize ?? DEFAULT_STACK_SIZE,
      sliceTimeoutMs: this.sandboxOptions?.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS,
    }).then(
      (rawResult) => {
        if (this.stopKind !== null) {
          return this.finish(this.stopKind, {
            error: this.stopReason ?? "工作流已中止",
            notify: !this.disposed && this.stopKind !== "cancelled",
          });
        }
        try {
          const clean = sanitizeSerializable(rawResult, MAX_PHASE_OUTPUT_BYTES, "工作流返回值");
          return this.finish("completed", { result: clean, notify: !this.disposed });
        } catch (error) {
          return this.finish("failed", {
            error: error instanceof Error ? error.message : String(error),
            notify: !this.disposed,
          });
        }
      },
      (error: unknown) => {
        const finalStatus: Exclude<WorkflowStatus, "running"> = this.stopKind ?? "failed";
        const message = this.stopKind !== null
          ? this.stopReason ?? (error instanceof Error ? error.message : String(error))
          : error instanceof Error ? error.message : String(error);
        return this.finish(finalStatus, {
          error: message,
          notify: !this.disposed && finalStatus !== "cancelled",
        });
      },
    );

    return this.donePromise;
  }

  cancel(reason = "已手动取消工作流"): void {
    this.requestStop("cancelled", reason);
  }

  shutdown(): void {
    this.disposed = true;
    if (!this.completed) {
      this.requestStop("cancelled", "工作流随会话关闭而中止");
      const status: Exclude<WorkflowStatus, "running"> = this.stopKind === "timed_out" ? "timed_out" : "cancelled";
      this.finish(status, { error: this.stopReason ?? "工作流随会话关闭而中止", notify: false });
    }
    this.clearTimer();
  }

  snapshot(): WorkflowRecord {
    return this.buildRecord();
  }

  private requestStop(kind: "timed_out" | "cancelled", reason: string): void {
    if (this.completed) return;
    if (this.stopKind === null) {
      this.stopKind = kind;
      this.stopReason = reason;
    }
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error(reason));
    }
    this.scope.stopAll(reason);
  }

  private clearTimer(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  private event(kind: WorkflowEvent["kind"], fields: Partial<WorkflowEvent> = {}): WorkflowEvent {
    return {
      workflowId: this.workflowId,
      ts: Date.now(),
      kind,
      subagentCount: this.subagentCount,
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      ...fields,
    };
  }

  private appendLog(level: "info" | "warn" | "error", message: string, data?: unknown, phaseName?: string): void {
    const suffix = data === undefined ? "" : ` ${(() => { try { return JSON.stringify(data); } catch { return String(data); } })()}`;
    const full = truncateChars(`${message}${suffix}`, 2000);
    const entry: WorkflowLogEntry = {
      ts: Date.now(),
      level,
      ...(phaseName ? { phase: phaseName } : {}),
      message: full,
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_STORED_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_STORED_LOGS);
    }
    this.reporter.publish(this.event("log", {
      level,
      ...(phaseName ? { phase: phaseName } : {}),
      message: full,
    }));
  }

  private async sleep(ms: number): Promise<void> {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > MAX_SLEEP_MS) {
      throw new Error(`wf.sleep 的毫秒数必须在 0 到 ${MAX_SLEEP_MS} 之间`);
    }
    if (ms === 0) return;
    if (this.abortController.signal.aborted) {
      throw this.abortController.signal.reason instanceof Error
        ? this.abortController.signal.reason
        : new Error("工作流已取消");
    }
    await new Promise<void>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        this.abortController.signal.removeEventListener("abort", onAbort);
        resolveWait();
      }, ms);
      timer.unref?.();
      const onAbort = (): void => {
        clearTimeout(timer);
        rejectWait(this.abortController.signal.reason instanceof Error
          ? this.abortController.signal.reason
          : new Error("工作流已取消"));
      };
      this.abortController.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async readArtifact(
    artifactPath: string,
    options?: { offset?: number; maxBytes?: number },
  ): Promise<{ content: string; truncated: boolean }> {
    const normalized = artifactPath.trim();
    if (normalized === "" || !this.allowedArtifacts.has(normalized)) {
      throw new Error(`wf.readArtifact 只能读取本工作流已产生子代理的产物文件：${artifactPath}`);
    }
    if (this.workspaceDir === "") {
      throw new Error("当前未配置工作区目录，无法读取产物文件");
    }
    const workspaceRoot = resolve(this.workspaceDir);
    const target = resolve(workspaceRoot, normalized);
    if (target !== workspaceRoot && !target.startsWith(`${workspaceRoot}${sep}`)) {
      throw new Error(`非法产物路径：${artifactPath}`);
    }
    const offset = options?.offset === undefined ? 0 : Math.floor(options.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("readArtifact 的 offset 必须是非负整数");
    }
    const requested = options?.maxBytes === undefined ? DEFAULT_ARTIFACT_READ_BYTES : Math.floor(options.maxBytes);
    if (!Number.isSafeInteger(requested) || requested <= 0) {
      throw new Error("readArtifact 的 maxBytes 必须是正整数");
    }
    const maxBytes = Math.min(requested, MAX_ARTIFACT_READ_BYTES);
    const size = statSync(target).size;
    if (offset >= size) return { content: "", truncated: false };
    const toRead = Math.min(maxBytes, size - offset);
    const fd = openSync(target, "r");
    try {
      const buf = Buffer.alloc(toRead);
      const read = readSync(fd, buf, 0, toRead, offset);
      return {
        content: buf.subarray(0, read).toString("utf8"),
        truncated: offset + read < size,
      };
    } finally {
      closeSync(fd);
    }
  }

  private async runPhase(
    rawName: string,
    options: PhaseOptionsInput | undefined,
    executor: (phase: PhaseHostBindings) => Promise<unknown>,
  ): Promise<unknown> {
    const name = rawName.trim();
    if (name === "") throw new Error("wf.phase 的阶段名称不能为空");
    if (this.activePhase !== null) {
      throw new Error(`不支持在阶段 ${this.activePhase.name} 内部嵌套阶段 ${name}`);
    }

    let phaseTimeoutMs: number | null = null;
    if (options?.timeoutMs !== undefined) {
      const parsed = parsePositiveInt(options.timeoutMs);
      if (parsed === null) throw new Error(`阶段 ${name} 的 timeoutMs 必须是正整数（毫秒）`);
      phaseTimeoutMs = parsed;
    }
    let phaseMaxSubagents: number | null = null;
    if (options?.maxSubagents !== undefined) {
      const parsed = parsePositiveInt(options.maxSubagents);
      if (parsed === null) throw new Error(`阶段 ${name} 的 maxSubagents 必须是正整数`);
      phaseMaxSubagents = parsed;
    }

    const occurrence = (this.phaseOccurrence.get(name) ?? 0) + 1;
    this.phaseOccurrence.set(name, occurrence);
    const key = occurrence === 1 ? name : `${name}#${occurrence}`;
    const index = this.phases.length;

    const cached = this.checkpointByKey.get(key);
    if (cached && cached.status === "completed") {
      const replayed: PhaseRecord = {
        ...cached,
        index,
        subagents: cached.subagents.map((sa) => ({ ...sa })),
      };
      this.phases.push(replayed);
      for (const sa of replayed.subagents) {
        this.subagentCount += 1;
        this.turns += sa.turns;
        this.toolCalls += sa.toolCalls;
        this.totalTokens += sa.totalTokens;
        if (sa.artifactPath) this.allowedArtifacts.add(sa.artifactPath);
      }
      this.appendLog("info", `阶段 ${name}（${key}）命中已完成检查点，跳过重复执行`, undefined, name);
      this.persist();
      this.reporter.publish(this.event("phase_completed", {
        phase: name,
        phaseKey: key,
        phaseIndex: index,
        phaseStatus: "completed",
        ...(replayed.output === undefined ? {} : { phaseOutput: truncateChars(JSON.stringify(replayed.output), 4000) }),
      }));
      return replayed.output;
    }

    const previousRuns: PhaseSubagentSnapshot[] = (cached?.subagents ?? []).map((sa) => ({
      runId: sa.runId,
      agent: sa.agent,
      ...(sa.label ? { label: sa.label } : {}),
      ...(sa.model ? { model: sa.model } : {}),
      status: sa.status,
      ...(sa.artifactPath ? { artifactPath: sa.artifactPath } : {}),
      ...(sa.summaryPreview ? { summaryPreview: sa.summaryPreview } : {}),
      ...(sa.error ? { error: sa.error } : {}),
      resumable: sa.resumable,
      turns: sa.turns,
      toolCalls: sa.toolCalls,
      totalTokens: sa.totalTokens,
      resumeCount: sa.resumeCount,
    }));

    const phaseRecord: PhaseRecord = {
      key,
      name,
      index,
      status: "running",
      startedAt: Date.now(),
      subagents: [],
    };
    this.phases.push(phaseRecord);
    this.activePhase = phaseRecord;
    this.persist();
    this.reporter.publish(this.event("phase_started", {
      phase: name,
      phaseKey: key,
      phaseIndex: index,
      phaseStatus: "running",
    }));

    const phaseAbort = new AbortController();
    let phaseTimedOut = false;
    const onParentAbort = (): void => {
      if (!phaseAbort.signal.aborted) {
        phaseAbort.abort(this.abortController.signal.reason ?? new Error("工作流已取消"));
      }
    };
    if (this.abortController.signal.aborted) {
      onParentAbort();
    } else {
      this.abortController.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    let phaseTimer: NodeJS.Timeout | null = null;
    if (phaseTimeoutMs !== null) {
      phaseTimer = setTimeout(() => {
        phaseTimedOut = true;
        if (!phaseAbort.signal.aborted) {
          phaseAbort.abort(new Error(`阶段 ${name} 超过 ${formatWorkflowTimeout(phaseTimeoutMs)}（${phaseTimeoutMs}ms）未完成`));
        }
      }, phaseTimeoutMs);
      phaseTimer.unref?.();
    }

    let phaseActive = true;
    let phaseSubagentsUsed = 0;
    const activePhaseHandles = new Map<string, SubagentBridgeHandle>();

    const reserveSubagentQuota = (): void => {
      if (this.subagentCount >= this.maxSubagents) {
        throw new Error(`工作流 ${this.workflowId} 派发的子代理总数已达上限 ${this.maxSubagents}`);
      }
      if (phaseMaxSubagents !== null && phaseSubagentsUsed >= phaseMaxSubagents) {
        throw new Error(`阶段 ${name} 派发的子代理数量已达上限 ${phaseMaxSubagents}`);
      }
      this.subagentCount += 1;
      phaseSubagentsUsed += 1;
    };

    const toSandboxResult = (completion: SubagentBridgeCompletion, label?: string): SandboxSubagentResult => {
      const rawSummary = completion.summary ?? "";
      const truncated = truncateUtf8(rawSummary, MAX_SANDBOX_SUMMARY_BYTES);
      const resolvedModel = completion.model
        ? (completion.provider ? `${completion.provider}/${completion.model}` : completion.model)
        : undefined;
      return {
        ok: completion.status === "completed",
        runId: completion.runId,
        agent: completion.agent,
        ...(label ? { label } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        status: completion.status,
        summary: truncated.content,
        summaryTruncated: truncated.truncated,
        ...(completion.error === undefined ? {} : { error: completion.error }),
        artifactPath: completion.artifactPath,
        resumable: completion.resumable,
        turns: completion.turns,
        toolCalls: completion.toolCalls,
        totalTokens: completion.totalTokens,
        resumeCount: completion.resumeCount,
      };
    };

    const trackHandle = (
      handle: SubagentBridgeHandle,
      label: string | undefined,
      allowFailure: boolean,
    ): SandboxSubagentTaskHandle => {
      const startedAt = Date.now();
      const ref: PhaseSubagentRef = {
        runId: handle.runId,
        agent: handle.agent,
        ...(label ? { label } : {}),
        ...(handle.model ? { model: handle.model } : {}),
        status: "running",
        resumable: false,
        turns: 0,
        toolCalls: 0,
        totalTokens: 0,
        resumeCount: 0,
        startedAt,
      };
      phaseRecord.subagents.push(ref);
      activePhaseHandles.set(handle.runId, handle);
      this.persist();
      this.reporter.publish(this.event("subagent_linked", {
        phase: name,
        phaseKey: key,
        phaseIndex: index,
        runId: handle.runId,
        agent: handle.agent,
        ...(label ? { label } : {}),
        subagentStatus: "running",
      }));

      const settledResult = handle.done.then((completion) => {
        activePhaseHandles.delete(handle.runId);
        ref.status = completion.status;
        ref.endedAt = Date.now();
        ref.artifactPath = completion.artifactPath || undefined;
        ref.summaryPreview = completion.summary ? truncateChars(completion.summary, MAX_SUMMARY_PREVIEW_CHARS) : undefined;
        ref.error = completion.error;
        ref.resumable = completion.resumable;
        ref.turns = completion.turns;
        ref.toolCalls = completion.toolCalls;
        ref.totalTokens = completion.totalTokens;
        ref.resumeCount = completion.resumeCount;
        this.turns += completion.turns;
        this.toolCalls += completion.toolCalls;
        this.totalTokens += completion.totalTokens;
        if (completion.artifactPath) this.allowedArtifacts.add(completion.artifactPath);
        this.persist();
        this.reporter.publish(this.event("subagent_linked", {
          phase: name,
          phaseKey: key,
          phaseIndex: index,
          runId: completion.runId,
          agent: completion.agent,
          ...(label ? { label } : {}),
          subagentStatus: completion.status,
          ...(completion.artifactPath ? { artifactPath: completion.artifactPath } : {}),
          ...(completion.error ? { error: completion.error } : {}),
        }));
        return toSandboxResult(completion, label);
      });

      return {
        runId: handle.runId,
        agent: handle.agent,
        ...(label ? { label } : {}),
        ...(handle.model ? { model: handle.model } : {}),
        wait: async () => {
          const res = await settledResult;
          if (!res.ok && !allowFailure) {
            throw new Error(`子代理 ${res.agent}（${res.runId}）未完成（${res.status}）：${res.error ?? "未知错误"}`);
          }
          return res;
        },
        steer: async (message: string) => {
          await handle.steer(message);
        },
        stop: async (reason?: string) => {
          handle.stop(reason ?? `阶段 ${name} 请求停止子代理`);
        },
      };
    };

    const startOne = async (spec: SpawnSpecInput, batchSignal?: AbortSignal): Promise<SandboxSubagentTaskHandle> => {
      if (typeof spec !== "object" || spec === null) {
        throw new Error("spawn 参数必须是对象：{ agent, task, ... }");
      }
      if (typeof spec.agent !== "string" || spec.agent.trim() === "") {
        throw new Error("spawn 需要非空字符串 agent");
      }
      if (typeof spec.task !== "string" || spec.task.trim() === "") {
        throw new Error("spawn 需要非空字符串 task");
      }
      if (spec.model !== undefined && (typeof spec.model !== "string" || spec.model.trim() === "")) {
        throw new Error("spawn 的 model 如果提供，必须是非空字符串");
      }
      const label = typeof spec.label === "string" && spec.label.trim() !== "" ? spec.label.trim() : undefined;
      const callModel = typeof spec.model === "string" ? spec.model.trim() : undefined;
      const allowFailure = spec.allowFailure === true;
      const combined = batchSignal ? AbortSignal.any([phaseAbort.signal, batchSignal]) : phaseAbort.signal;
      reserveSubagentQuota();
      try {
        const handle = await this.scope.spawn({
          agent: spec.agent.trim(),
          task: spec.task.trim(),
          phase: key,
          ctx: this.ctx,
          origin: this.origin,
          ...(callModel === undefined ? {} : { model: callModel }),
          ...(this.model === undefined ? {} : { defaultModel: this.model }),
          ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
          ...(spec.extraTools === undefined ? {} : { extraTools: spec.extraTools }),
          signal: combined,
        });
        return trackHandle(handle, label, allowFailure);
      } catch (error) {
        this.subagentCount = Math.max(0, this.subagentCount - 1);
        phaseSubagentsUsed = Math.max(0, phaseSubagentsUsed - 1);
        throw error;
      }
    };

    const spawnOne = async (spec: SpawnSpecInput, batchSignal?: AbortSignal): Promise<SandboxSubagentResult> => {
      const combined = batchSignal ? AbortSignal.any([phaseAbort.signal, batchSignal]) : phaseAbort.signal;
      return await this.concurrencyLimiter.run(combined, async () => {
        const handle = await startOne(spec, batchSignal);
        return await handle.wait();
      });
    };

    const resumeOne = async (runId: string, opts?: ResumeOptionsInput): Promise<SandboxSubagentResult> => {
      const trimmed = runId.trim();
      if (trimmed === "") throw new Error("phase.resume 需要非空 runId");
      if (opts?.model !== undefined && (typeof opts.model !== "string" || opts.model.trim() === "")) {
        throw new Error("phase.resume 的 model 如果提供，必须是非空字符串");
      }
      const callModel = typeof opts?.model === "string" ? opts.model.trim() : undefined;
      const allowFailure = opts?.allowFailure === true;
      return await this.concurrencyLimiter.run(phaseAbort.signal, async () => {
        reserveSubagentQuota();
        try {
          const handle = await this.scope.resume({
            runId: trimmed,
            phase: key,
            ctx: this.ctx,
            origin: this.origin,
            ...(opts?.instruction === undefined ? {} : { instruction: opts.instruction }),
            ...(callModel === undefined ? {} : { model: callModel }),
            ...(this.model === undefined ? {} : { defaultModel: this.model }),
            ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
            signal: phaseAbort.signal,
          });
          const tracked = trackHandle(handle, `resume:${trimmed}`, allowFailure);
          return await tracked.wait();
        } catch (error) {
          this.subagentCount = Math.max(0, this.subagentCount - 1);
          phaseSubagentsUsed = Math.max(0, phaseSubagentsUsed - 1);
          throw error;
        }
      });
    };

    const spawnAll = async (specs: SpawnSpecInput[], opts?: SpawnAllOptionsInput): Promise<SandboxSubagentResult[]> => {
      if (!Array.isArray(specs)) throw new Error("phase.spawnAll 的第一个参数必须是数组");
      if (specs.length === 0) return [];
      let batchConcurrency = this.maxConcurrency;
      if (opts?.concurrency !== undefined) {
        const parsed = parsePositiveInt(opts.concurrency);
        if (parsed === null) throw new Error("phase.spawnAll 的 concurrency 必须是正整数");
        batchConcurrency = Math.min(parsed, this.maxConcurrency);
      }
      const failFast = opts?.failFast === true;
      const batchAbort = new AbortController();
      const batchLimiter = new ConcurrencyLimiter(batchConcurrency);
      const batchHandles = new Set<SandboxSubagentTaskHandle>();
      const results = new Array<SandboxSubagentResult>(specs.length);

      const tasks = specs.map((spec, idx) =>
        batchLimiter.run(AbortSignal.any([phaseAbort.signal, batchAbort.signal]), async () => {
          return await this.concurrencyLimiter.run(AbortSignal.any([phaseAbort.signal, batchAbort.signal]), async () => {
            const handle = await startOne(spec, batchAbort.signal);
            batchHandles.add(handle);
            try {
              const res = await handle.wait();
              results[idx] = res;
              return res;
            } catch (error) {
              if (failFast && !batchAbort.signal.aborted) {
                batchAbort.abort(error instanceof Error ? error : new Error(String(error)));
                for (const other of batchHandles) {
                  if (other.runId !== handle.runId) {
                    void other.stop("同批次子代理失败触发 failFast 停止");
                  }
                }
              }
              throw error;
            } finally {
              batchHandles.delete(handle);
            }
          });
        }),
      );

      if (failFast) {
        await Promise.all(tasks);
        return results;
      }

      const settled = await Promise.allSettled(tasks);
      const firstRejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (firstRejected) throw firstRejected.reason;
      return results;
    };

    const phaseHost: PhaseHostBindings = {
      name,
      key,
      index,
      previousRuns,
      signal: phaseAbort.signal,
      isActive: () => phaseActive,
      spawn: (spec) => spawnOne(spec),
      start: (spec) => startOne(spec),
      spawnAll: (specs, opts) => spawnAll(specs, opts),
      resume: (runId, opts) => resumeOne(runId, opts),
      log: (message, data) => this.appendLog("info", message, data, name),
    };

    try {
      const rawOutput = await executor(phaseHost);
      const output = sanitizeSerializable(rawOutput, MAX_PHASE_OUTPUT_BYTES, `阶段 ${name} 返回值`);
      if (activePhaseHandles.size > 0) {
        const orphanIds = [...activePhaseHandles.keys()];
        this.appendLog("warn", `阶段 ${name} 返回时仍有未等待的子代理（${orphanIds.join(", ")}），已自动停止`, undefined, name);
        for (const handle of activePhaseHandles.values()) {
          handle.stop(`阶段 ${name} 已结束，自动停止未等待的子代理`);
        }
        activePhaseHandles.clear();
      }
      phaseRecord.status = "completed";
      phaseRecord.endedAt = Date.now();
      phaseRecord.output = output;
      this.persist();
      this.reporter.publish(this.event("phase_completed", {
        phase: name,
        phaseKey: key,
        phaseIndex: index,
        phaseStatus: "completed",
        ...(output === undefined ? {} : { phaseOutput: truncateChars(JSON.stringify(output), 4000) }),
      }));
      return output;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      for (const handle of activePhaseHandles.values()) {
        handle.stop(`阶段 ${name} 异常结束：${errMsg}`);
      }
      activePhaseHandles.clear();
      phaseRecord.status = phaseTimedOut
        ? "timed_out"
        : this.stopKind === "cancelled"
          ? "cancelled"
          : this.stopKind === "timed_out"
            ? "timed_out"
            : "failed";
      phaseRecord.endedAt = Date.now();
      phaseRecord.error = errMsg;
      this.persist();
      this.reporter.publish(this.event("phase_failed", {
        phase: name,
        phaseKey: key,
        phaseIndex: index,
        phaseStatus: phaseRecord.status,
        error: errMsg,
      }));
      throw error;
    } finally {
      phaseActive = false;
      this.activePhase = null;
      if (phaseTimer) clearTimeout(phaseTimer);
      this.abortController.signal.removeEventListener("abort", onParentAbort);
    }
  }

  private buildRecord(now = Date.now()): WorkflowRecord {
    return {
      workflowId: this.workflowId,
      name: this.name,
      origin: this.origin,
      role: this.role,
      cwd: this.cwd,
      script: this.script,
      ...(this.input === undefined ? {} : { input: this.input }),
      ...(this.model === undefined ? {} : { model: this.model }),
      status: this.status,
      startedAt: this.startedAt,
      updatedAt: now,
      ...(this.status !== "running" ? { endedAt: now } : {}),
      timeoutMs: this.timeoutMs,
      maxSubagents: this.maxSubagents,
      maxConcurrency: this.maxConcurrency,
      resumeCount: this.resumeCount,
      subagentCount: this.subagentCount,
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      phases: this.phases.map((p) => ({ ...p, subagents: p.subagents.map((sa) => ({ ...sa })) })),
      logs: this.logs.map((l) => ({ ...l })),
      ...(this.result === undefined ? {} : { result: this.result }),
      ...(this.errorMessage === undefined ? {} : { error: this.errorMessage }),
      artifactPath: workflowArtifactRelativePath(this.workflowId),
    };
  }

  private persist(): void {
    try {
      writeWorkflowRecord(this.storeDir, this.buildRecord());
    } catch (error) {
      process.stderr.write(`bearbot-workflow：写入运行记录失败（不影响执行）：${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  private finish(
    finalStatus: Exclude<WorkflowStatus, "running">,
    info: { result?: unknown; error?: string; notify?: boolean },
  ): WorkflowCompletion {
    if (this.completed) {
      return {
        workflowId: this.workflowId,
        name: this.name,
        origin: this.origin,
        role: this.role,
        status: this.status === "running" ? finalStatus : this.status,
        phases: this.phases,
        subagentCount: this.subagentCount,
        turns: this.turns,
        toolCalls: this.toolCalls,
        totalTokens: this.totalTokens,
        resumeCount: this.resumeCount,
        resumable: finalStatus !== "completed",
        artifactPath: workflowArtifactRelativePath(this.workflowId),
        ...(this.result === undefined ? {} : { result: this.result }),
        ...(this.errorMessage === undefined ? {} : { error: this.errorMessage }),
      };
    }
    this.completed = true;
    this.clearTimer();
    this.status = finalStatus;
    this.result = info.result;
    this.errorMessage = info.error;

    const now = Date.now();
    const recordPreview = this.buildRecord(now);
    const writtenArtifact = writeWorkflowArtifact(this.workspaceDir, recordPreview);
    const finalRecord: WorkflowRecord = {
      ...recordPreview,
      ...(writtenArtifact === null ? { artifactPath: undefined } : { artifactPath: writtenArtifact }),
    };
    try {
      writeWorkflowRecord(this.storeDir, finalRecord);
    } catch (error) {
      process.stderr.write(`bearbot-workflow：写入终态记录失败：${error instanceof Error ? error.message : String(error)}\n`);
    }

    const resumable = finalStatus === "failed" || finalStatus === "timed_out" || finalStatus === "cancelled";
    const resultPreview = info.result === undefined
      ? undefined
      : truncateUtf8(typeof info.result === "string" ? info.result : JSON.stringify(info.result, null, 2), NOTIFY_RESULT_MAX_BYTES).content;

    this.reporter.publish(this.event(finalStatus, {
      name: this.name,
      origin: this.origin,
      ...(writtenArtifact === null ? {} : { artifactPath: writtenArtifact }),
      ...(this.resumeCount > 0 ? { resumeCount: this.resumeCount } : {}),
      resumable,
      timeoutMs: this.timeoutMs,
      ...(resultPreview === undefined ? {} : { result: resultPreview }),
      ...(info.error === undefined ? {} : { error: info.error }),
    }));

    this.onSettled?.(this.workflowId);

    const completion: WorkflowCompletion = {
      workflowId: this.workflowId,
      name: this.name,
      origin: this.origin,
      role: this.role,
      status: finalStatus,
      phases: finalRecord.phases,
      subagentCount: this.subagentCount,
      turns: this.turns,
      toolCalls: this.toolCalls,
      totalTokens: this.totalTokens,
      resumeCount: this.resumeCount,
      resumable,
      artifactPath: writtenArtifact ?? "",
      ...(info.result === undefined ? {} : { result: info.result }),
      ...(info.error === undefined ? {} : { error: info.error }),
    };

    if (info.notify !== false && !this.disposed) {
      this.onComplete(completion);
    }
    return completion;
  }
}

export function formatWorkflowCompletionPrompt(c: WorkflowCompletion): string {
  const label = c.status === "completed" ? "已完成" : workflowStatusLabel(c.status);
  const phaseLines = c.phases.length === 0
    ? ["（未进入任何阶段）"]
    : c.phases.map((p) => {
        const saList = p.subagents.length > 0
          ? `（子代理：${p.subagents.map((s) => `${s.agent}:${s.runId}[${s.status}]`).join(", ")}）`
          : "";
        return `- ${p.index + 1}. ${p.name}：${workflowStatusLabel(p.status)}${saList}`;
      });
  const lines: string[] = [
    `后台工作流 ${c.name}（${c.workflowId}）${label}`,
    `统计：${c.phases.length} 个阶段，${c.subagentCount} 次子代理调用，${c.turns} 轮，${c.toolCalls} 次工具调用，${c.totalTokens} tokens${c.resumeCount > 0 ? `，已恢复 ${c.resumeCount} 次` : ""}`,
    "阶段汇总：",
    ...phaseLines,
  ];
  if (c.status === "completed") {
    const raw = c.result === undefined ? "（无返回值）" : (typeof c.result === "string" ? c.result : JSON.stringify(c.result, null, 2));
    const truncated = truncateUtf8(raw, NOTIFY_RESULT_MAX_BYTES);
    lines.push(`最终结果：\n${truncated.content}${truncated.truncated ? "\n（结果过长，已截断）" : ""}`);
  } else {
    lines.push(`错误：${c.error ?? "未知错误"}`);
  }
  if (c.artifactPath !== "") {
    lines.push(`产物：${c.artifactPath}`);
  }
  if (c.resumable) {
    lines.push(`可恢复：如需继续，可调用 workflow_resume（workflowId：${c.workflowId}），已完成阶段将跳过并复用检查点产出，也支持传入修正后的 script 或指定 fromPhase。`);
  }
  lines.push("请根据以上工作流结果继续处理；完整报告可读取产物文件，或查看 Web UI 的「工作流」页面。");
  return lines.join("\n");
}
