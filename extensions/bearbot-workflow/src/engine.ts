import { randomBytes } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import type { WorkflowSandboxMethodContext, WorkflowSandboxPhaseInfo } from "../../../sdk/index.ts";
import {
  ConcurrencyLimiter,
  errorMessage,
  formatTimeout,
  parsePositiveInt,
} from "../../shared/runtime-utils.ts";
import type {
  ScopedSubagentController,
  SubagentBridgeCompletion,
  SubagentBridgeDefinition,
  SubagentBridgeHandle,
  SubagentRuntimeContext,
} from "../../shared/subagent-bridge.ts";
import {
  buildCancelledAskRecord,
  buildTimeoutAskRecord,
  createAskId,
  MAX_ASK_HISTORY,
  normalizeAskRequest,
  resolveAskReply,
  toSandboxAskResult,
  type AskReplyInput,
  type AskRequestInput,
  type SandboxAskResult,
} from "./ask.ts";
import {
  formatCustomMethodLabel,
  sanitizeCustomMethodResult,
  type WorkflowCustomMethodEntry,
} from "./custom-methods.ts";
import {
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_SLICE_TIMEOUT_MS,
  DEFAULT_STACK_SIZE,
  executeWorkflowScript,
  type MemoryStoreHostBindings,
  type PhaseHostBindings,
  type PhaseOptionsInput,
  type PhaseSubagentSnapshot,
  type ResumeInput,
  type ResumeOptionsInput,
  type SandboxCustomMethodBinding,
  type SandboxSubagentResult,
  type SandboxSubagentTaskHandle,
  type SpawnAllOptionsInput,
  type SpawnSpecInput,
  type WorkflowHostBindings,
} from "./sandbox.ts";
import { WorkflowMemoryManager, type WorkflowMemoryStore } from "./memory.ts";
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
  type WorkflowAbortInfo,
  type WorkflowAskRecord,
  type WorkflowAskSentCard,
  type WorkflowPendingAsk,
  type WorkflowRecord,
  type WorkflowRole,
  type WorkflowStatus,
} from "./store.ts";
import {
  buildWorkflowContextAppendix,
  createWorkflowSubagentTools,
  type WorkflowAbortRequest,
} from "./workflow-tools.ts";

export { parsePositiveInt, formatTimeout as formatWorkflowTimeout };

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

export function resolveWorkflowTimeoutMs(override?: number, envValue: string | undefined = process.env[WORKFLOW_TIMEOUT_ENV]): number {
  if (override !== undefined) {
    const parsed = parsePositiveInt(override);
    if (parsed === null) throw new Error("timeoutMs 必须是正整数（毫秒）");
    return parsed;
  }
  return parsePositiveInt(envValue) ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
}

export function parseJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") throw new Error("wf.parseJson 收到空文本，无法解析 JSON");
  const candidates: string[] = [trimmed];
  for (const match of trimmed.matchAll(/```(?:json|JSON)?\s*\n([\s\S]*?)```/g)) {
    const block = match[1]?.trim();
    if (block) candidates.push(block);
  }
  const starts = [trimmed.indexOf("{"), trimmed.indexOf("[")].filter((i) => i >= 0).sort((a, b) => a - b);
  for (const start of starts) {
    const end = trimmed.lastIndexOf(trimmed[start] === "{" ? "}" : "]");
    if (end > start) candidates.push(trimmed.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* 继续尝试下一个候选片段 */ }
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
  return text.length <= maxChars ? text : `${text.slice(0, Math.floor(maxChars))}…`;
}

function sanitizeSerializable(value: unknown, maxBytes: number, label: string): unknown {
  if (value === undefined) return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(`${label}必须可 JSON 序列化：${errorMessage(error)}`);
  }
  if (serialized === undefined) return null;
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > maxBytes) throw new Error(`${label}序列化后大小为 ${bytes} 字节，超过上限 ${maxBytes} 字节`);
  return JSON.parse(serialized) as unknown;
}

export interface WorkflowAskCreatedInfo {
  workflowId: string;
  name: string;
  origin: string;
  role: WorkflowRole;
  pending: WorkflowPendingAsk;
  wakeSupervisor: boolean;
}

export interface WorkflowAskSettledInfo {
  workflowId: string;
  name: string;
  origin: string;
  role: WorkflowRole;
  pending: WorkflowPendingAsk;
  record: WorkflowAskRecord;
}

export interface WorkflowCompletion {
  workflowId: string;
  name: string;
  origin: string;
  role: WorkflowRole;
  status: Exclude<WorkflowStatus, "running" | "waiting">;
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
  abortedBy?: WorkflowAbortInfo;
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
  ctx: SubagentRuntimeContext;
  scopeFactory: (workflowId: string, seedRunIds?: readonly string[]) => ScopedSubagentController;
  reporter: WorkflowReporter;
  onComplete?: ((completion: WorkflowCompletion) => void) | null;
  onSettled?: ((workflowId: string) => void) | null;
  onAskCreated?: ((info: WorkflowAskCreatedInfo) => void) | null;
  onAskSettled?: ((info: WorkflowAskSettledInfo) => void) | null;
  timeoutMs: number;
  maxSubagents: number;
  maxConcurrency: number;
  resumeRecord?: WorkflowRecord;
  /** 进程重启后因收到答复或默认超时自动继续等待中的工作流：不递增 resumeCount 且沿用剩余总超时。 */
  resumeFromWaiting?: boolean;
  fromPhase?: string;
  customMethods?: readonly WorkflowCustomMethodEntry[];
  sandboxOptions?: {
    memoryLimit?: number;
    maxStackSize?: number;
    sliceTimeoutMs?: number;
  };
}

interface ActiveAskState {
  pending: WorkflowPendingAsk;
  timer: NodeJS.Timeout | null;
  reply: (input: AskReplyInput) => { record: WorkflowAskRecord; pending: WorkflowPendingAsk };
  abortForShutdown: () => void;
}

export class WorkflowRun {
  readonly workflowId: string;
  private readonly record: WorkflowRecord;
  private readonly workspaceDir: string;
  private readonly storeDir: string;
  private readonly ctx: SubagentRuntimeContext;
  private readonly scope: ScopedSubagentController;
  private readonly reporter: WorkflowReporter;
  private readonly onComplete: ((completion: WorkflowCompletion) => void) | null;
  private readonly onSettled: ((workflowId: string) => void) | null;
  private readonly onAskCreated: ((info: WorkflowAskCreatedInfo) => void) | null;
  private readonly onAskSettled: ((info: WorkflowAskSettledInfo) => void) | null;
  private readonly customMethods: readonly WorkflowCustomMethodEntry[];
  private readonly sandboxOptions: WorkflowRunInit["sandboxOptions"];
  private readonly abortController = new AbortController();
  private readonly concurrencyLimiter: ConcurrencyLimiter;
  private readonly checkpointByKey = new Map<string, PhaseRecord>();
  private readonly phaseOccurrence = new Map<string, number>();
  private readonly allowedArtifacts = new Set<string>();
  private readonly memory: WorkflowMemoryManager;
  private readonly resolvedAskByKey = new Map<string, WorkflowAskRecord>();
  private readonly askCounterByScope = new Map<string, number>();
  private readonly usedAskKeys = new Set<string>();
  private readonly resumeFromWaiting: boolean;
  private activePhase: PhaseRecord | null = null;
  private activePhaseSignal: AbortSignal | null = null;
  private activeAsk: ActiveAskState | null = null;
  private stopKind: "timed_out" | "cancelled" | "aborted" | null = null;
  private stopReason: string | null = null;
  private abortInfo: WorkflowAbortInfo | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private preservingWaitingOnShutdown = false;
  private completed = false;
  private disposed = false;
  private finalCompletion: WorkflowCompletion | null = null;
  private donePromise: Promise<WorkflowCompletion> | null = null;

  constructor(init: WorkflowRunInit) {
    const workflowId = init.resumeRecord?.workflowId ?? `wf-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    const now = Date.now();
    this.workflowId = workflowId;
    this.workspaceDir = init.workspaceDir;
    this.storeDir = init.storeDir;
    this.ctx = init.ctx;
    this.reporter = init.reporter;
    this.onComplete = init.onComplete ?? null;
    this.onSettled = init.onSettled ?? null;
    this.onAskCreated = init.onAskCreated ?? null;
    this.onAskSettled = init.onAskSettled ?? null;
    this.customMethods = init.customMethods ? init.customMethods.slice() : [];
    this.sandboxOptions = init.sandboxOptions;
    this.resumeFromWaiting = init.resumeFromWaiting === true;
    this.concurrencyLimiter = new ConcurrencyLimiter(init.maxConcurrency);

    this.record = {
      workflowId,
      name: init.name,
      origin: init.origin,
      role: init.role ?? init.resumeRecord?.role ?? "member",
      cwd: init.cwd,
      script: init.script,
      ...(init.input === undefined ? {} : { input: init.input }),
      ...(init.model === undefined ? {} : { model: init.model }),
      status: "running",
      startedAt: init.resumeRecord?.startedAt ?? now,
      updatedAt: now,
      timeoutMs: init.timeoutMs,
      maxSubagents: init.maxSubagents,
      maxConcurrency: init.maxConcurrency,
      resumeCount: init.resumeRecord
        ? (this.resumeFromWaiting ? init.resumeRecord.resumeCount : init.resumeRecord.resumeCount + 1)
        : 0,
      subagentCount: 0,
      turns: 0,
      toolCalls: 0,
      totalTokens: 0,
      phases: [],
      logs: init.resumeRecord ? init.resumeRecord.logs.slice(-MAX_STORED_LOGS).map((e) => ({ ...e })) : [],
      asks: [],
      artifactPath: workflowArtifactRelativePath(workflowId),
    };

    const seedRunIds = init.resumeRecord ? collectWorkflowRunIds(init.resumeRecord) : [];
    this.scope = init.scopeFactory(workflowId, seedRunIds);
    this.memory = new WorkflowMemoryManager(init.storeDir, workflowId);

    if (init.resumeRecord) {
      let cut = false;
      const fromPhase = init.fromPhase?.trim();
      const droppedPhaseKeys = new Set<string>();
      for (const prev of init.resumeRecord.phases) {
        for (const sa of prev.subagents) if (sa.artifactPath) this.allowedArtifacts.add(sa.artifactPath);
        if (fromPhase && (prev.key === fromPhase || prev.name === fromPhase)) cut = true;
        if (!cut) this.checkpointByKey.set(prev.key, prev);
        else droppedPhaseKeys.add(prev.key);
      }
      for (const prevAsk of init.resumeRecord.asks ?? []) {
        if (fromPhase && prevAsk.phaseKey && droppedPhaseKeys.has(prevAsk.phaseKey)) continue;
        this.record.asks!.push({ ...prevAsk });
        if (prevAsk.status === "answered" || prevAsk.status === "timed_out") {
          this.resolvedAskByKey.set(prevAsk.askKey, { ...prevAsk });
        }
      }
    }
  }

  start(): Promise<WorkflowCompletion> {
    if (this.donePromise) return this.donePromise;
    const rec = this.record;
    this.persist();
    this.reporter.publish(this.event(rec.resumeCount > 0 ? "resumed" : "started", {
      name: rec.name,
      origin: rec.origin,
      ...(rec.model ? { model: rec.model } : {}),
      script: rec.script,
      timeoutMs: rec.timeoutMs,
      maxSubagents: rec.maxSubagents,
      artifactPath: rec.artifactPath,
      ...(rec.resumeCount > 0 ? { resumeCount: rec.resumeCount } : {}),
    }));

    const effectiveTimeoutMs = this.resumeFromWaiting
      ? Math.max(1000, rec.startedAt + rec.timeoutMs - Date.now())
      : rec.timeoutMs;
    this.timeoutTimer = setTimeout(() => {
      this.requestStop("timed_out", `工作流超过 ${formatTimeout(rec.timeoutMs)}（${rec.timeoutMs}ms）未完成`);
    }, effectiveTimeoutMs);
    this.timeoutTimer.unref?.();

    const toMemoryBindings = (store: WorkflowMemoryStore): MemoryStoreHostBindings => ({
      name: store.name,
      read: () => store.read(),
      append: (text) => store.append(text),
      write: (text) => store.write(text),
      clear: () => { store.clear(); },
    });

    const host: WorkflowHostBindings = {
      id: rec.workflowId,
      name: rec.name,
      input: rec.input,
      model: rec.model ?? null,
      memory: {
        currentName: () => this.memory.currentName,
        read: () => this.memory.current().read(),
        append: (text) => this.memory.current().append(text),
        write: (text) => this.memory.current().write(text),
        clear: () => { this.memory.current().clear(); },
        use: (storeName) => toMemoryBindings(this.memory.use(storeName)),
        store: (storeName) => toMemoryBindings(this.memory.store(storeName)),
        stores: () => this.memory.stores(),
      },
      customMethods: this.buildCustomMethodBindings("workflow"),
      agents: async (): Promise<SubagentBridgeDefinition[]> => this.scope.listDefinitions(rec.cwd).agents,
      runPhase: (name, options, executor) => this.runPhase(name, options, executor),
      ask: (request) => this.askSupervisor(request),
      parseJson: (text) => parseJsonFromText(text),
      truncate: (text, maxChars) => truncateChars(text, maxChars),
      readArtifact: (artifactPath, opts) => this.readArtifact(artifactPath, opts),
      sleep: (ms) => this.sleep(ms),
      log: (level, message, data) => this.appendLog(level, message, data, this.activePhase?.name),
    };

    const terminalStatusOf = (kind: "timed_out" | "cancelled" | "aborted"): Exclude<WorkflowStatus, "running" | "waiting"> =>
      kind === "aborted" ? "failed" : kind;

    this.donePromise = executeWorkflowScript({
      script: rec.script,
      host,
      signal: this.abortController.signal,
      memoryLimit: this.sandboxOptions?.memoryLimit ?? DEFAULT_MEMORY_LIMIT,
      maxStackSize: this.sandboxOptions?.maxStackSize ?? DEFAULT_STACK_SIZE,
      sliceTimeoutMs: this.sandboxOptions?.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS,
    }).then(
      (rawResult) => {
        if (this.preservingWaitingOnShutdown) return this.buildShutdownPlaceholderCompletion();
        if (this.stopKind !== null) {
          return this.finish(terminalStatusOf(this.stopKind), {
            error: this.stopReason ?? "工作流已中止",
            notify: !this.disposed && this.stopKind !== "cancelled",
          });
        }
        try {
          const clean = sanitizeSerializable(rawResult, MAX_PHASE_OUTPUT_BYTES, "工作流返回值");
          return this.finish("completed", { result: clean, notify: !this.disposed });
        } catch (error) {
          return this.finish("failed", { error: errorMessage(error), notify: !this.disposed });
        }
      },
      (error: unknown) => {
        if (this.preservingWaitingOnShutdown) return this.buildShutdownPlaceholderCompletion();
        const finalStatus: Exclude<WorkflowStatus, "running" | "waiting"> =
          this.stopKind !== null ? terminalStatusOf(this.stopKind) : "failed";
        const message = this.stopKind !== null ? (this.stopReason ?? errorMessage(error)) : errorMessage(error);
        return this.finish(finalStatus, { error: message, notify: !this.disposed && this.stopKind !== "cancelled" });
      },
    );
    return this.donePromise;
  }

  cancel(reason = "已手动取消工作流"): void {
    this.requestStop("cancelled", reason);
  }

  isWaiting(): boolean {
    return this.activeAsk !== null && !this.completed;
  }

  pendingAsk(): WorkflowPendingAsk | null {
    return this.activeAsk ? { ...this.activeAsk.pending } : null;
  }

  replyAsk(input: AskReplyInput): { record: WorkflowAskRecord; pending: WorkflowPendingAsk } {
    if (this.completed || !this.activeAsk) {
      throw new Error(`工作流 ${this.workflowId} 当前没有待答复的提问`);
    }
    return this.activeAsk.reply(input);
  }

  attachSentCards(askId: string, cards: WorkflowAskSentCard[]): void {
    if (cards.length === 0 || !this.activeAsk || this.activeAsk.pending.askId !== askId) return;
    const existing = this.activeAsk.pending.sentCards ?? [];
    this.activeAsk.pending.sentCards = [...existing, ...cards];
    if (this.record.pendingAsk && this.record.pendingAsk.askId === askId) {
      this.record.pendingAsk = { ...this.activeAsk.pending, sentCards: [...this.activeAsk.pending.sentCards] };
    }
    this.persist();
  }

  shutdown(): void {
    this.disposed = true;
    this.clearTimer();
    if (this.completed) return;
    if (this.activeAsk !== null) {
      this.preservingWaitingOnShutdown = true;
      const now = Date.now();
      this.scope.stopAll("工作流在等待主管答复期间随会话关闭，保留等待状态并暂停关联子代理");
      for (const phase of this.record.phases) {
        if (phase.status === "running") {
          for (const sa of phase.subagents) {
            if (sa.status === "running") {
              sa.status = "stopped";
              sa.endedAt = now;
              sa.resumable = true;
            }
          }
        }
      }
      this.record.status = "waiting";
      this.record.pendingAsk = { ...this.activeAsk.pending };
      this.persist();
      this.activeAsk.abortForShutdown();
      if (!this.abortController.signal.aborted) {
        this.abortController.abort(new Error("会话关闭，保留工作流等待状态"));
      }
      this.onSettled?.(this.workflowId);
      return;
    }
    this.requestStop("cancelled", "工作流随会话关闭而中止");
    const status: Exclude<WorkflowStatus, "running" | "waiting"> = this.stopKind === "timed_out" ? "timed_out" : "cancelled";
    this.finish(status, { error: this.stopReason ?? "工作流随会话关闭而中止", notify: false });
  }

  activeInfo(): { workflowId: string; name: string; status: WorkflowStatus; phase?: string; askId?: string; question?: string } {
    return {
      workflowId: this.workflowId,
      name: this.record.name,
      status: this.record.status,
      ...(this.activePhase ? { phase: this.activePhase.name } : {}),
      ...(this.activeAsk ? { askId: this.activeAsk.pending.askId, question: this.activeAsk.pending.question } : {}),
    };
  }

  snapshot(): WorkflowRecord {
    return this.buildRecord();
  }

  private buildShutdownPlaceholderCompletion(): WorkflowCompletion {
    const rec = this.record;
    return {
      workflowId: rec.workflowId,
      name: rec.name,
      origin: rec.origin,
      role: rec.role ?? "member",
      status: "cancelled",
      phases: rec.phases.map((p) => ({ ...p, subagents: p.subagents.map((sa) => ({ ...sa })) })),
      subagentCount: rec.subagentCount,
      turns: rec.turns,
      toolCalls: rec.toolCalls,
      totalTokens: rec.totalTokens,
      resumeCount: rec.resumeCount,
      resumable: true,
      artifactPath: rec.artifactPath ?? "",
      error: "工作流在等待主管答复期间随会话关闭，等待状态已持久化",
    };
  }

  private requestStop(kind: "timed_out" | "cancelled", reason: string): void {
    if (this.completed) return;
    if (this.stopKind === null) {
      this.stopKind = kind;
      this.stopReason = reason;
    }
    if (!this.abortController.signal.aborted) this.abortController.abort(new Error(reason));
    this.scope.stopAll(reason);
  }

  private abortFromSubagent(request: WorkflowAbortRequest): { alreadyStopping: boolean } {
    if (this.completed || this.stopKind !== null) return { alreadyStopping: true };
    const reasonText = [
      `子代理 ${request.agent}（${request.runId}，阶段：${request.phase}）主动中止了工作流：${request.reason}`,
      ...(request.details ? [`详情：${request.details}`] : []),
    ].join("\n");
    this.stopKind = "aborted";
    this.stopReason = reasonText;
    this.abortInfo = {
      runId: request.runId,
      agent: request.agent,
      phase: request.phase,
      reason: request.reason,
      ...(request.details === undefined ? {} : { details: request.details }),
      ts: Date.now(),
    };
    this.appendLog("error", reasonText, undefined, request.phase);
    // 先立即停止其余子代理与排队任务；待发起中止的本次工具响应发送完成后再中止沙箱并停止该子代理。
    this.scope.stopAll(reasonText, { exceptRunId: request.runId });
    setImmediate(() => {
      if (!this.abortController.signal.aborted) this.abortController.abort(new Error(reasonText));
      this.scope.stop(request.runId, reasonText);
    });
    return { alreadyStopping: false };
  }

  private buildCustomMethodBindings(
    scopeTarget: "workflow" | "phase",
    explicitPhase?: { info: WorkflowSandboxPhaseInfo; signal: AbortSignal },
  ): SandboxCustomMethodBinding[] {
    if (this.customMethods.length === 0) return [];
    const bindings: SandboxCustomMethodBinding[] = [];
    for (const entry of this.customMethods) {
      if (scopeTarget === "workflow" && entry.scope === "phase") continue;
      if (scopeTarget === "phase" && entry.scope === "workflow") continue;
      const label = formatCustomMethodLabel(entry);
      bindings.push({
        ...(entry.namespace === undefined ? {} : { namespace: entry.namespace }),
        name: entry.name,
        invoke: (args: unknown[]) => {
          if (this.stopKind !== null) throw new Error(this.stopReason ?? "工作流已中止");
          const phaseInfo: WorkflowSandboxPhaseInfo | null = explicitPhase
            ? explicitPhase.info
            : (this.activePhase
              ? { name: this.activePhase.name, key: this.activePhase.key, index: this.activePhase.index }
              : null);
          const signal = explicitPhase?.signal ?? this.activePhaseSignal ?? this.abortController.signal;
          const methodCtx: WorkflowSandboxMethodContext = {
            workflowId: this.record.workflowId,
            workflowName: this.record.name,
            origin: this.record.origin,
            role: this.record.role ?? "member",
            cwd: this.record.cwd,
            workspaceDir: this.workspaceDir,
            phase: phaseInfo ? Object.freeze({ ...phaseInfo }) : null,
            signal,
            log: (level, message, data) => this.appendLog(level, message, data, phaseInfo?.name),
          };
          const raw = entry.execute(methodCtx, ...args);
          if (
            (typeof raw === "object" || typeof raw === "function") &&
            raw !== null &&
            typeof (raw as { then?: unknown }).then === "function"
          ) {
            return Promise.resolve(raw as PromiseLike<unknown>).then((resolved) =>
              sanitizeCustomMethodResult(resolved, label),
            );
          }
          return sanitizeCustomMethodResult(raw, label);
        },
      });
    }
    return bindings;
  }

  private clearTimer(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  private event(kind: WorkflowEvent["kind"], fields: Partial<WorkflowEvent> = {}): WorkflowEvent {
    const rec = this.record;
    return {
      workflowId: rec.workflowId,
      ts: Date.now(),
      kind,
      subagentCount: rec.subagentCount,
      turns: rec.turns,
      toolCalls: rec.toolCalls,
      totalTokens: rec.totalTokens,
      ...fields,
    };
  }

  private appendLog(level: "info" | "warn" | "error", message: string, data?: unknown, phaseName?: string): void {
    let suffix = "";
    if (data !== undefined) {
      try { suffix = ` ${JSON.stringify(data)}`; } catch { suffix = ` ${String(data)}`; }
    }
    const full = truncateChars(`${message}${suffix}`, 2000);
    this.record.logs.push({ ts: Date.now(), level, ...(phaseName ? { phase: phaseName } : {}), message: full });
    if (this.record.logs.length > MAX_STORED_LOGS) {
      this.record.logs.splice(0, this.record.logs.length - MAX_STORED_LOGS);
    }
    this.reporter.publish(this.event("log", { level, ...(phaseName ? { phase: phaseName } : {}), message: full }));
  }

  private async sleep(ms: number): Promise<void> {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > MAX_SLEEP_MS) {
      throw new Error(`wf.sleep 的毫秒数必须在 0 到 ${MAX_SLEEP_MS} 之间`);
    }
    if (ms === 0) return;
    try {
      await delay(ms, undefined, { signal: this.abortController.signal, ref: false });
    } catch {
      const reason = this.abortController.signal.reason;
      throw reason instanceof Error ? reason : new Error("工作流已取消");
    }
  }

  private async readArtifact(
    artifactPath: string,
    options?: { offset?: number; maxBytes?: number },
  ): Promise<{ content: string; truncated: boolean }> {
    const normalized = artifactPath.trim();
    if (normalized === "" || !this.allowedArtifacts.has(normalized)) {
      throw new Error(`wf.readArtifact 只能读取本工作流已产生子代理的产物文件：${artifactPath}`);
    }
    if (this.workspaceDir === "") throw new Error("当前未配置工作区目录，无法读取产物文件");
    const workspaceRoot = realpathSync(this.workspaceDir);
    const target = resolve(workspaceRoot, normalized);
    if (target !== workspaceRoot && !target.startsWith(`${workspaceRoot}${sep}`)) {
      throw new Error(`非法产物路径：${artifactPath}`);
    }
    const realTarget = realpathSync(target);
    if (realTarget !== workspaceRoot && !realTarget.startsWith(`${workspaceRoot}${sep}`)) {
      throw new Error(`非法产物路径：${artifactPath}`);
    }
    const offset = options?.offset === undefined ? 0 : Math.floor(options.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("readArtifact 的 offset 必须是非负整数");
    const requested = options?.maxBytes === undefined ? DEFAULT_ARTIFACT_READ_BYTES : Math.floor(options.maxBytes);
    if (!Number.isSafeInteger(requested) || requested <= 0) throw new Error("readArtifact 的 maxBytes 必须是正整数");
    const maxBytes = Math.min(requested, MAX_ARTIFACT_READ_BYTES);
    const size = statSync(realTarget).size;
    if (offset >= size) return { content: "", truncated: false };
    const toRead = Math.min(maxBytes, size - offset);
    const fd = openSync(realTarget, "r");
    try {
      const buf = Buffer.alloc(toRead);
      const read = readSync(fd, buf, 0, toRead, offset);
      return { content: buf.subarray(0, read).toString("utf8"), truncated: offset + read < size };
    } finally {
      closeSync(fd);
    }
  }

  private recordAsk(askRec: WorkflowAskRecord): void {
    const list = this.record.asks ?? (this.record.asks = []);
    const idx = list.findIndex((item) => item.askKey === askRec.askKey && item.askId === askRec.askId);
    if (idx >= 0) list[idx] = { ...askRec };
    else list.push({ ...askRec });
    if (list.length > MAX_ASK_HISTORY) list.splice(0, list.length - MAX_ASK_HISTORY);
    if (askRec.status === "answered" || askRec.status === "timed_out") {
      this.resolvedAskByKey.set(askRec.askKey, { ...askRec });
    }
  }

  private async askSupervisor(
    rawRequest: AskRequestInput,
    explicitPhase?: { name: string; key: string; signal: AbortSignal },
  ): Promise<SandboxAskResult> {
    if (this.stopKind !== null) throw new Error(this.stopReason ?? "工作流已中止");
    if (this.activeAsk !== null) {
      throw new Error(`工作流当前已有待答复的提问（askId：${this.activeAsk.pending.askId}），同一时刻不能并发发起多个提问`);
    }
    const req = normalizeAskRequest(rawRequest);
    const phaseCtx = explicitPhase
      ?? (this.activePhase
        ? {
            name: this.activePhase.name,
            key: this.activePhase.key,
            signal: this.activePhaseSignal ?? this.abortController.signal,
          }
        : null);
    const scopePrefix = phaseCtx ? phaseCtx.key : "__root__";
    let askKey: string;
    if (req.key !== undefined) {
      askKey = `${scopePrefix}:${req.key}`;
      if (this.usedAskKeys.has(askKey)) {
        throw new Error(`提问 key 在同一作用域内重复：${req.key}`);
      }
    } else {
      const seq = (this.askCounterByScope.get(scopePrefix) ?? 0) + 1;
      this.askCounterByScope.set(scopePrefix, seq);
      askKey = `${scopePrefix}:ask#${seq}`;
    }
    this.usedAskKeys.add(askKey);

    const cached = this.resolvedAskByKey.get(askKey);
    if (cached) {
      this.recordAsk(cached);
      this.appendLog("info", `提问 ${askKey} 命中已持久化答复，直接继续执行`, undefined, phaseCtx?.name);
      this.persist();
      if (cached.status === "timed_out" && req.onTimeout === "fail") {
        throw new Error(`工作流提问 ${cached.askId} 等待答复超时`);
      }
      return toSandboxAskResult(cached);
    }

    const now = Date.now();
    const pending: WorkflowPendingAsk = {
      askId: createAskId(),
      askKey,
      ...(phaseCtx ? { phase: phaseCtx.name, phaseKey: phaseCtx.key } : {}),
      question: req.question,
      options: req.options.map((opt) => ({ ...opt })),
      ...(req.context ? { context: req.context } : {}),
      allowFreeText: req.allowFreeText,
      onTimeout: req.onTimeout,
      ...(req.defaultAnswer === undefined ? {} : { defaultAnswer: req.defaultAnswer }),
      askedAt: now,
      ...(req.timeoutMs === undefined ? {} : { expiresAt: now + req.timeoutMs }),
    };

    const rec = this.record;
    rec.status = "waiting";
    rec.pendingAsk = { ...pending };
    this.appendLog("info", `向主管提问（${pending.askId}）：${truncateChars(pending.question, 300)}`, undefined, phaseCtx?.name);
    this.persist();
    this.reporter.publish(this.event("ask_created", {
      ...(phaseCtx ? { phase: phaseCtx.name, phaseKey: phaseCtx.key } : {}),
      askId: pending.askId,
      askKey: pending.askKey,
      question: pending.question,
      options: pending.options,
      ...(pending.context ? { context: pending.context } : {}),
      allowFreeText: pending.allowFreeText,
      askedAt: pending.askedAt,
      ...(pending.expiresAt === undefined ? {} : { expiresAt: pending.expiresAt }),
    }));

    const waitSignal = phaseCtx?.signal ?? this.abortController.signal;

    return await new Promise<SandboxAskResult>((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        waitSignal.removeEventListener("abort", onAbort);
        if (this.activeAsk?.pending.askId === pending.askId) {
          this.activeAsk = null;
        }
      };

      const finishAsk = (
        askRec: WorkflowAskRecord,
        action: { kind: "resolve"; result: SandboxAskResult } | { kind: "reject"; error: Error },
      ): void => {
        if (settled) return;
        settled = true;
        const latestPending = this.activeAsk?.pending.askId === pending.askId
          ? { ...this.activeAsk.pending }
          : { ...pending };
        cleanup();
        rec.pendingAsk = undefined;
        if (rec.status === "waiting") rec.status = "running";
        this.recordAsk(askRec);
        this.persist();
        this.reporter.publish(this.event("ask_resolved", {
          ...(phaseCtx ? { phase: phaseCtx.name, phaseKey: phaseCtx.key } : {}),
          askId: askRec.askId,
          askKey: askRec.askKey,
          question: askRec.question,
          askStatus: askRec.status,
          ...(askRec.answer === undefined ? {} : { answer: askRec.answer }),
          ...(askRec.selectedOption ? { selectedOption: askRec.selectedOption } : {}),
          ...(askRec.note ? { note: askRec.note } : {}),
          ...(askRec.answeredBy ? { answeredBy: askRec.answeredBy } : {}),
          ...(askRec.source ? { answerSource: askRec.source } : {}),
        }));
        this.onAskSettled?.({
          workflowId: rec.workflowId,
          name: rec.name,
          origin: rec.origin,
          role: rec.role ?? "member",
          pending: latestPending,
          record: askRec,
        });
        if (action.kind === "resolve") resolvePromise(action.result);
        else rejectPromise(action.error);
      };

      const onAbort = (): void => {
        if (settled) return;
        if (this.preservingWaitingOnShutdown) {
          settled = true;
          cleanup();
          rejectPromise(new Error("会话关闭，保留工作流等待状态"));
          return;
        }
        const reason = waitSignal.reason instanceof Error ? waitSignal.reason.message : (this.stopReason ?? "工作流已中止");
        const isTimeout = this.stopKind === "timed_out" || /超过.*未完成/.test(reason);
        const askRec = isTimeout ? buildTimeoutAskRecord(pending) : buildCancelledAskRecord(pending);
        finishAsk(askRec, { kind: "reject", error: new Error(reason) });
      };

      if (req.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (settled) return;
          const askRec = buildTimeoutAskRecord(pending);
          this.appendLog(
            req.onTimeout === "fail" ? "warn" : "info",
            `提问 ${pending.askId} 超过 ${formatTimeout(req.timeoutMs!)} 未获答复（策略：${req.onTimeout}）`,
            undefined,
            phaseCtx?.name,
          );
          if (req.onTimeout === "fail") {
            finishAsk(askRec, {
              kind: "reject",
              error: new Error(`工作流提问 ${pending.askId} 等待答复超时（超过 ${formatTimeout(req.timeoutMs!)} / ${req.timeoutMs}ms 未获回应）`),
            });
          } else {
            finishAsk(askRec, { kind: "resolve", result: toSandboxAskResult(askRec) });
          }
        }, req.timeoutMs);
        timer.unref?.();
      }

      this.activeAsk = {
        pending,
        timer,
        reply: (input: AskReplyInput) => {
          const askRec = resolveAskReply(pending, input);
          const latestPending = { ...pending };
          this.appendLog(
            "info",
            `收到提问 ${pending.askId} 的答复（来源：${input.source}${askRec.answeredBy ? `，答复者：${askRec.answeredBy}` : ""}）：${truncateChars(askRec.answer ?? "", 200)}`,
            undefined,
            phaseCtx?.name,
          );
          finishAsk(askRec, { kind: "resolve", result: toSandboxAskResult(askRec) });
          return { record: askRec, pending: latestPending };
        },
        abortForShutdown: () => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(new Error("会话关闭，保留工作流等待状态"));
        },
      };

      if (waitSignal.aborted) {
        onAbort();
        return;
      }
      waitSignal.addEventListener("abort", onAbort, { once: true });

      this.onAskCreated?.({
        workflowId: rec.workflowId,
        name: rec.name,
        origin: rec.origin,
        role: rec.role ?? "member",
        pending: { ...pending },
        wakeSupervisor: req.wakeSupervisor,
      });
    });
  }

  private async runPhase(
    rawName: string,
    options: PhaseOptionsInput | undefined,
    executor: (phase: PhaseHostBindings) => Promise<unknown>,
  ): Promise<unknown> {
    const rec = this.record;
    if (this.stopKind !== null) throw new Error(this.stopReason ?? "工作流已中止");
    const name = rawName.trim();
    if (name === "") throw new Error("wf.phase 的阶段名称不能为空");
    if (this.activePhase !== null) throw new Error(`不支持在阶段 ${this.activePhase.name} 内部嵌套阶段 ${name}`);

    const phaseTimeoutMs = options?.timeoutMs !== undefined ? parsePositiveInt(options.timeoutMs) : null;
    if (options?.timeoutMs !== undefined && phaseTimeoutMs === null) {
      throw new Error(`阶段 ${name} 的 timeoutMs 必须是正整数（毫秒）`);
    }
    const phaseMaxSubagents = options?.maxSubagents !== undefined ? parsePositiveInt(options.maxSubagents) : null;
    if (options?.maxSubagents !== undefined && phaseMaxSubagents === null) {
      throw new Error(`阶段 ${name} 的 maxSubagents 必须是正整数`);
    }
    const phaseMemoryStore = options?.memoryStore !== undefined
      ? this.memory.store(options.memoryStore)
      : this.memory.current();

    const occurrence = (this.phaseOccurrence.get(name) ?? 0) + 1;
    this.phaseOccurrence.set(name, occurrence);
    const key = occurrence === 1 ? name : `${name}#${occurrence}`;
    const index = rec.phases.length;

    const cached = this.checkpointByKey.get(key);
    if (cached?.status === "completed") {
      const replayed: PhaseRecord = { ...cached, index, subagents: cached.subagents.map((sa) => ({ ...sa })) };
      rec.phases.push(replayed);
      for (const sa of replayed.subagents) {
        rec.subagentCount += 1;
        rec.turns += sa.turns;
        rec.toolCalls += sa.toolCalls;
        rec.totalTokens += sa.totalTokens;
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

    const previousRuns: PhaseSubagentSnapshot[] = (cached?.subagents ?? []).map(
      ({ startedAt: _s, endedAt: _e, ...rest }) => rest,
    );

    const phaseRecord: PhaseRecord = { key, name, index, status: "running", startedAt: Date.now(), subagents: [] };
    rec.phases.push(phaseRecord);
    this.activePhase = phaseRecord;
    this.persist();
    this.reporter.publish(this.event("phase_started", { phase: name, phaseKey: key, phaseIndex: index, phaseStatus: "running" }));

    const phaseTimeoutCtl = phaseTimeoutMs !== null ? new AbortController() : null;
    const phaseSignal = phaseTimeoutCtl ? AbortSignal.any([this.abortController.signal, phaseTimeoutCtl.signal]) : this.abortController.signal;
    this.activePhaseSignal = phaseSignal;
    let phaseTimedOut = false;
    const phaseTimer = phaseTimeoutCtl && phaseTimeoutMs !== null
      ? setTimeout(() => {
          phaseTimedOut = true;
          phaseTimeoutCtl.abort(new Error(`阶段 ${name} 超过 ${formatTimeout(phaseTimeoutMs)}（${phaseTimeoutMs}ms）未完成`));
        }, phaseTimeoutMs).unref()
      : null;

    let phaseActive = true;
    let phaseSubagentsUsed = 0;
    const activePhaseHandles = new Map<string, SubagentBridgeHandle>();

    const withSubagentQuota = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (rec.subagentCount >= rec.maxSubagents) {
        throw new Error(`工作流 ${rec.workflowId} 派发的子代理总数已达上限 ${rec.maxSubagents}`);
      }
      if (phaseMaxSubagents !== null && phaseSubagentsUsed >= phaseMaxSubagents) {
        throw new Error(`阶段 ${name} 派发的子代理数量已达上限 ${phaseMaxSubagents}`);
      }
      rec.subagentCount += 1;
      phaseSubagentsUsed += 1;
      try {
        return await fn();
      } catch (error) {
        rec.subagentCount = Math.max(0, rec.subagentCount - 1);
        phaseSubagentsUsed = Math.max(0, phaseSubagentsUsed - 1);
        throw error;
      }
    };

    const toSandboxResult = (completion: SubagentBridgeCompletion, label?: string): SandboxSubagentResult => {
      const truncated = truncateUtf8(completion.summary ?? "", MAX_SANDBOX_SUMMARY_BYTES);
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
      memoryStoreName: string,
    ): SandboxSubagentTaskHandle => {
      const ref: PhaseSubagentRef = {
        runId: handle.runId,
        agent: handle.agent,
        ...(label ? { label } : {}),
        ...(handle.model ? { model: handle.model } : {}),
        memoryStore: memoryStoreName,
        status: "running",
        resumable: false,
        turns: 0,
        toolCalls: 0,
        totalTokens: 0,
        resumeCount: 0,
        startedAt: Date.now(),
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
        Object.assign(ref, {
          status: completion.status,
          endedAt: Date.now(),
          artifactPath: completion.artifactPath || undefined,
          summaryPreview: completion.summary ? truncateChars(completion.summary, MAX_SUMMARY_PREVIEW_CHARS) : undefined,
          error: completion.error,
          resumable: completion.resumable,
          turns: completion.turns,
          toolCalls: completion.toolCalls,
          totalTokens: completion.totalTokens,
          resumeCount: completion.resumeCount,
        });
        rec.turns += completion.turns;
        rec.toolCalls += completion.toolCalls;
        rec.totalTokens += completion.totalTokens;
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
        steer: async (message: string) => { await handle.steer(message); },
        stop: async (reason?: string) => { handle.stop(reason ?? `阶段 ${name} 请求停止子代理`); },
      };
    };

    const parseOptionalModel = (model: unknown, owner: string): string | undefined => {
      if (model === undefined) return undefined;
      if (typeof model !== "string" || model.trim() === "") throw new Error(`${owner} 的 model 如果提供，必须是非空字符串`);
      return model.trim();
    };

    const buildSubagentInjection = (memStore: WorkflowMemoryStore) => ({
      injectedTools: createWorkflowSubagentTools({
        phase: key,
        memoryStore: memStore,
        onAbort: (req) => this.abortFromSubagent(req),
      }),
      promptAppendix: buildWorkflowContextAppendix({
        workflowId: rec.workflowId,
        phase: key,
        memoryStore: memStore,
      }),
    });

    const startOne = async (spec: SpawnSpecInput, batchSignal?: AbortSignal): Promise<SandboxSubagentTaskHandle> => {
      if (this.stopKind !== null) throw new Error(this.stopReason ?? "工作流已中止");
      if (typeof spec !== "object" || spec === null) throw new Error("spawn 参数必须是对象：{ agent, task, ... }");
      if (typeof spec.agent !== "string" || spec.agent.trim() === "") throw new Error("spawn 需要非空字符串 agent");
      if (typeof spec.task !== "string" || spec.task.trim() === "") throw new Error("spawn 需要非空字符串 task");
      const callModel = parseOptionalModel(spec.model, "spawn");
      const label = typeof spec.label === "string" && spec.label.trim() !== "" ? spec.label.trim() : undefined;
      const memStore = spec.memoryStore !== undefined ? this.memory.store(spec.memoryStore) : phaseMemoryStore;
      const injection = buildSubagentInjection(memStore);
      const combined = batchSignal ? AbortSignal.any([phaseSignal, batchSignal]) : phaseSignal;
      const handle = await withSubagentQuota(() =>
        this.scope.spawn({
          agent: spec.agent.trim(),
          task: spec.task.trim(),
          phase: key,
          ctx: this.ctx,
          origin: rec.origin,
          ...(callModel === undefined ? {} : { model: callModel }),
          ...(rec.model === undefined ? {} : { defaultModel: rec.model }),
          ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
          ...(spec.extraTools === undefined ? {} : { extraTools: spec.extraTools }),
          injectedTools: injection.injectedTools,
          promptAppendix: injection.promptAppendix,
          signal: combined,
        }),
      );
      return trackHandle(handle, label, spec.allowFailure === true, memStore.name);
    };

    const spawnOne = async (spec: SpawnSpecInput, batchSignal?: AbortSignal): Promise<SandboxSubagentResult> => {
      const combined = batchSignal ? AbortSignal.any([phaseSignal, batchSignal]) : phaseSignal;
      return await this.concurrencyLimiter.run(combined, async () => (await startOne(spec, batchSignal)).wait());
    };

    const parseResumeInput = (promptOrOpts: ResumeInput | undefined): ResumeOptionsInput => {
      if (promptOrOpts === undefined) return {};
      if (typeof promptOrOpts === "string") return { instruction: promptOrOpts };
      if (typeof promptOrOpts === "object" && promptOrOpts !== null && !Array.isArray(promptOrOpts)) {
        return promptOrOpts;
      }
      throw new Error("resume 参数必须是提示词字符串或配置对象");
    };

    const startResumeOne = async (runId: string, promptOrOpts?: ResumeInput): Promise<SandboxSubagentTaskHandle> => {
      if (this.stopKind !== null) throw new Error(this.stopReason ?? "工作流已中止");
      const trimmed = runId.trim();
      if (trimmed === "") throw new Error("phase.resume 需要非空 runId");
      const opts = parseResumeInput(promptOrOpts);
      const callModel = parseOptionalModel(opts.model, "phase.resume");
      const injection = buildSubagentInjection(phaseMemoryStore);
      const handle = await withSubagentQuota(() =>
        this.scope.resume({
          runId: trimmed,
          phase: key,
          ctx: this.ctx,
          origin: rec.origin,
          ...(opts.instruction === undefined ? {} : { instruction: opts.instruction }),
          ...(callModel === undefined ? {} : { model: callModel }),
          ...(rec.model === undefined ? {} : { defaultModel: rec.model }),
          ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
          injectedTools: injection.injectedTools,
          promptAppendix: injection.promptAppendix,
          signal: phaseSignal,
        }),
      );
      return trackHandle(handle, `resume:${trimmed}`, opts.allowFailure === true, phaseMemoryStore.name);
    };

    const resumeOne = async (runId: string, promptOrOpts?: ResumeInput): Promise<SandboxSubagentResult> =>
      await this.concurrencyLimiter.run(phaseSignal, async () => (await startResumeOne(runId, promptOrOpts)).wait());

    const spawnAll = async (specs: SpawnSpecInput[], opts?: SpawnAllOptionsInput): Promise<SandboxSubagentResult[]> => {
      if (!Array.isArray(specs)) throw new Error("phase.spawnAll 的第一个参数必须是数组");
      if (specs.length === 0) return [];
      let batchConcurrency = rec.maxConcurrency;
      if (opts?.concurrency !== undefined) {
        const parsed = parsePositiveInt(opts.concurrency);
        if (parsed === null) throw new Error("phase.spawnAll 的 concurrency 必须是正整数");
        batchConcurrency = Math.min(parsed, rec.maxConcurrency);
      }
      const failFast = opts?.failFast === true;
      const batchAbort = new AbortController();
      const batchSignal = AbortSignal.any([phaseSignal, batchAbort.signal]);
      const batchLimiter = new ConcurrencyLimiter(batchConcurrency);
      const batchHandles = new Set<SandboxSubagentTaskHandle>();
      const results = new Array<SandboxSubagentResult>(specs.length);

      const tasks = specs.map((spec, idx) =>
        batchLimiter.run(batchSignal, () =>
          this.concurrencyLimiter.run(batchSignal, async () => {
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
                  if (other.runId !== handle.runId) void other.stop("同批次子代理失败触发 failFast 停止");
                }
              }
              throw error;
            } finally {
              batchHandles.delete(handle);
            }
          }),
        ),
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
      memory: {
        name: phaseMemoryStore.name,
        read: () => phaseMemoryStore.read(),
        append: (text) => phaseMemoryStore.append(text),
        write: (text) => phaseMemoryStore.write(text),
        clear: () => { phaseMemoryStore.clear(); },
      },
      signal: phaseSignal,
      customMethods: this.buildCustomMethodBindings("phase", { info: { name, key, index }, signal: phaseSignal }),
      isActive: () => phaseActive,
      spawn: (spec) => spawnOne(spec),
      start: (spec) => startOne(spec),
      spawnAll: (specs, opts) => spawnAll(specs, opts),
      resume: (runId, promptOrOpts) => resumeOne(runId, promptOrOpts),
      startResume: (runId, promptOrOpts) => startResumeOne(runId, promptOrOpts),
      ask: (request) => this.askSupervisor(request, { name, key, signal: phaseSignal }),
      log: (message, data) => this.appendLog("info", message, data, name),
    };

    try {
      const rawOutput = await executor(phaseHost);
      const output = sanitizeSerializable(rawOutput, MAX_PHASE_OUTPUT_BYTES, `阶段 ${name} 返回值`);
      if (activePhaseHandles.size > 0) {
        const orphanIds = [...activePhaseHandles.keys()];
        this.appendLog("warn", `阶段 ${name} 返回时仍有未等待的子代理（${orphanIds.join(", ")}），已自动停止`, undefined, name);
        for (const handle of activePhaseHandles.values()) handle.stop(`阶段 ${name} 已结束，自动停止未等待的子代理`);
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
      if (this.preservingWaitingOnShutdown) throw error;
      const errMsg = errorMessage(error);
      const deferredAbortRunId = this.stopKind === "aborted" ? this.abortInfo?.runId : undefined;
      for (const [id, handle] of activePhaseHandles.entries()) {
        if (deferredAbortRunId && id === deferredAbortRunId) continue;
        handle.stop(`阶段 ${name} 异常结束：${errMsg}`);
      }
      activePhaseHandles.clear();
      phaseRecord.status = phaseTimedOut
        ? "timed_out"
        : (this.stopKind === "aborted" ? "failed" : (this.stopKind ?? "failed"));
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
      this.activePhaseSignal = null;
      if (phaseTimer) clearTimeout(phaseTimer);
    }
  }

  private buildRecord(now = Date.now()): WorkflowRecord {
    const isTerminal = this.record.status !== "running" && this.record.status !== "waiting";
    return {
      ...this.record,
      updatedAt: now,
      ...(isTerminal ? { endedAt: now } : {}),
      ...(this.abortInfo ? { abortedBy: { ...this.abortInfo } } : {}),
      ...(this.record.pendingAsk
        ? {
            pendingAsk: {
              ...this.record.pendingAsk,
              options: this.record.pendingAsk.options.map((o) => ({ ...o })),
              ...(this.record.pendingAsk.sentCards ? { sentCards: this.record.pendingAsk.sentCards.map((c) => ({ ...c })) } : {}),
            },
          }
        : { pendingAsk: undefined }),
      ...(this.record.asks && this.record.asks.length > 0
        ? { asks: this.record.asks.map((a) => ({ ...a, options: a.options.map((o) => ({ ...o })) })) }
        : { asks: undefined }),
      memoryStores: this.memory.stores(),
      phases: this.record.phases.map((p) => ({ ...p, subagents: p.subagents.map((sa) => ({ ...sa })) })),
      logs: this.record.logs.map((l) => ({ ...l })),
    };
  }

  private persist(): void {
    try {
      writeWorkflowRecord(this.storeDir, this.buildRecord());
    } catch (error) {
      process.stderr.write(`bearbot-workflow：写入运行记录失败（不影响执行）：${errorMessage(error)}\n`);
    }
  }

  private finish(
    finalStatus: Exclude<WorkflowStatus, "running" | "waiting">,
    info: { result?: unknown; error?: string; notify?: boolean },
  ): WorkflowCompletion {
    if (this.completed && this.finalCompletion !== null) return this.finalCompletion;
    this.completed = true;
    this.clearTimer();
    const rec = this.record;
    rec.status = finalStatus;
    if (info.result !== undefined) rec.result = info.result;
    if (info.error !== undefined) rec.error = info.error;

    const recordPreview = this.buildRecord(Date.now());
    const writtenArtifact = writeWorkflowArtifact(this.workspaceDir, recordPreview);
    const finalRecord: WorkflowRecord = { ...recordPreview, artifactPath: writtenArtifact ?? undefined };
    try {
      writeWorkflowRecord(this.storeDir, finalRecord);
    } catch (error) {
      process.stderr.write(`bearbot-workflow：写入终态记录失败：${errorMessage(error)}\n`);
    }

    const resumable = finalStatus === "failed" || finalStatus === "timed_out" || finalStatus === "cancelled";
    const resultPreview = info.result === undefined
      ? undefined
      : truncateUtf8(typeof info.result === "string" ? info.result : JSON.stringify(info.result, null, 2), NOTIFY_RESULT_MAX_BYTES).content;

    this.reporter.publish(this.event(finalStatus, {
      name: rec.name,
      origin: rec.origin,
      ...(writtenArtifact === null ? {} : { artifactPath: writtenArtifact }),
      ...(rec.resumeCount > 0 ? { resumeCount: rec.resumeCount } : {}),
      resumable,
      timeoutMs: rec.timeoutMs,
      ...(resultPreview === undefined ? {} : { result: resultPreview }),
      ...(info.error === undefined ? {} : { error: info.error }),
    }));

    this.onSettled?.(rec.workflowId);

    const completion: WorkflowCompletion = {
      workflowId: rec.workflowId,
      name: rec.name,
      origin: rec.origin,
      role: rec.role ?? "member",
      status: finalStatus,
      phases: finalRecord.phases,
      subagentCount: rec.subagentCount,
      turns: rec.turns,
      toolCalls: rec.toolCalls,
      totalTokens: rec.totalTokens,
      resumeCount: rec.resumeCount,
      resumable,
      artifactPath: writtenArtifact ?? "",
      ...(info.result === undefined ? {} : { result: info.result }),
      ...(info.error === undefined ? {} : { error: info.error }),
      ...(this.abortInfo ? { abortedBy: { ...this.abortInfo } } : {}),
    };

    this.finalCompletion = completion;
    if (info.notify !== false && !this.disposed) this.onComplete?.(completion);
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
  } else if (c.abortedBy) {
    lines.push(
      `子代理主动中止：${c.abortedBy.agent}（${c.abortedBy.runId}，阶段：${c.abortedBy.phase}）`,
      `中止原因：${c.abortedBy.reason}`,
      ...(c.abortedBy.details ? [`异常详情：\n${truncateUtf8(c.abortedBy.details, NOTIFY_RESULT_MAX_BYTES).content}`] : []),
    );
  } else {
    lines.push(`错误：${c.error ?? "未知错误"}`);
  }
  if (c.artifactPath !== "") lines.push(`产物：${c.artifactPath}`);
  if (c.resumable) {
    lines.push(`可恢复：如需继续，可调用 workflow_resume（workflowId：${c.workflowId}），已完成阶段将跳过并复用检查点产出，也支持传入修正后的 script 或指定 fromPhase。`);
  }
  lines.push("请根据以上工作流结果继续处理；完整报告可读取产物文件，或查看 Web UI 的「工作流」页面。");
  return lines.join("\n");
}
