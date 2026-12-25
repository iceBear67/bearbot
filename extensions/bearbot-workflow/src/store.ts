import { join } from "node:path";
import { Type } from "typebox";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import {
  checkRecordSchema,
  isSafeRecordId,
  listJsonRecords,
  readJsonRecord,
  reconcileStaleRecords,
  safeArtifactRelativePath,
  writeJsonRecord,
  writeWorkspaceArtifact,
} from "../../shared/record-store.ts";
import type { SubagentBridgeStatus } from "../../shared/subagent-bridge.ts";

/** 工作流运行记录目录（位于 agentDir 下，随 profile 持久化，不进入工作区快照）。 */
export const WORKFLOW_RUNS_DIR = "workflow-runs";
/** 工作流产物写入工作区的目录（相对工作区）。 */
export const WORKFLOW_ARTIFACT_DIR = "workflow-out";
const ARTIFACT_MAX_BYTES = 512 * 1024;
export const MAX_STORED_LOGS = 200;

export type WorkflowStatus = "running" | "waiting" | "completed" | "failed" | "timed_out" | "cancelled";
export type WorkflowRole = "admin" | "member";
export type PhaseStatus = "running" | "completed" | "failed" | "timed_out" | "cancelled";

export type WorkflowAskTimeoutAction = "fail" | "default" | "return";
export type WorkflowAskSource = "button" | "tool" | "web_ui" | "timeout";
export type WorkflowAskStatus = "answered" | "timed_out" | "cancelled";

export interface WorkflowAskOption {
  id: string;
  label: string;
  description?: string;
  style?: "primary" | "danger";
}

export interface WorkflowAskSelectedOption {
  id: string;
  label: string;
  description?: string;
}

export interface WorkflowAskSentCard {
  target: string;
  ref: string;
  platform?: string;
}

export interface WorkflowPendingAsk {
  askId: string;
  askKey: string;
  phase?: string;
  phaseKey?: string;
  question: string;
  options: WorkflowAskOption[];
  context?: string;
  allowFreeText: boolean;
  onTimeout: WorkflowAskTimeoutAction;
  defaultAnswer?: string;
  askedAt: number;
  expiresAt?: number;
  sentCards?: WorkflowAskSentCard[];
}

export interface WorkflowAskRecord {
  askId: string;
  askKey: string;
  phase?: string;
  phaseKey?: string;
  question: string;
  options: WorkflowAskOption[];
  context?: string;
  status: WorkflowAskStatus;
  askedAt: number;
  expiresAt?: number;
  answeredAt: number;
  answer?: string;
  selectedOption?: WorkflowAskSelectedOption;
  note?: string;
  answeredBy?: string;
  source?: WorkflowAskSource;
}

export interface PhaseSubagentRef {
  runId: string;
  agent: string;
  label?: string;
  model?: string;
  memoryStore?: string;
  status: SubagentBridgeStatus;
  artifactPath?: string;
  summaryPreview?: string;
  error?: string;
  resumable: boolean;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  resumeCount: number;
  startedAt: number;
  endedAt?: number;
}

export interface WorkflowAbortInfo {
  runId: string;
  agent: string;
  phase: string;
  reason: string;
  details?: string;
  ts: number;
}

export interface PhaseRecord {
  key: string;
  name: string;
  index: number;
  status: PhaseStatus;
  startedAt: number;
  endedAt?: number;
  output?: unknown;
  error?: string;
  subagents: PhaseSubagentRef[];
}

export interface WorkflowLogEntry {
  ts: number;
  level: "info" | "warn" | "error";
  phase?: string;
  message: string;
}

export interface WorkflowRecord {
  workflowId: string;
  name: string;
  origin: string;
  /** 启动或恢复工作流时的回合角色；旧记录缺失或非法时读取回落为 member。 */
  role?: WorkflowRole;
  cwd: string;
  script: string;
  input?: unknown;
  /** 工作流级默认模型（规范化的 `<provider>/<modelId>`，仅对 pi 子代理生效）。 */
  model?: string;
  status: WorkflowStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  timeoutMs: number;
  maxSubagents: number;
  maxConcurrency: number;
  resumeCount: number;
  subagentCount: number;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  phases: PhaseRecord[];
  logs: WorkflowLogEntry[];
  result?: unknown;
  error?: string;
  abortedBy?: WorkflowAbortInfo;
  pendingAsk?: WorkflowPendingAsk;
  asks?: WorkflowAskRecord[];
  memoryStores?: string[];
  artifactPath?: string;
}

const STATUS_LABELS: Record<string, string> = {
  running: "运行中",
  waiting: "等待答复",
  completed: "已完成",
  failed: "失败",
  timed_out: "超时",
  cancelled: "已取消",
};

const WORKFLOW_STATUS_SCHEMA = Type.Union([
  Type.Literal("running"),
  Type.Literal("waiting"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("timed_out"),
  Type.Literal("cancelled"),
]);

const PHASE_STATUS_SCHEMA = Type.Union([
  Type.Literal("running"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("timed_out"),
  Type.Literal("cancelled"),
]);

const SUBAGENT_STATUS_SCHEMA = Type.Union([
  Type.Literal("running"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("timed_out"),
  Type.Literal("stopped"),
]);

const SubagentRefHeaderSchema = Type.Object({
  runId: Type.String({ minLength: 1 }),
  agent: Type.String({ minLength: 1 }),
  status: SUBAGENT_STATUS_SCHEMA,
});

const PhaseHeaderSchema = Type.Object({
  key: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1 }),
  status: PHASE_STATUS_SCHEMA,
});

const LogEntryHeaderSchema = Type.Object({
  message: Type.String(),
});

const WorkflowHeaderSchema = Type.Object({
  workflowId: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1 }),
  script: Type.String(),
  status: WORKFLOW_STATUS_SCHEMA,
});

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const numOr = (v: unknown, fallback = 0): number => (typeof v === "number" ? v : fallback);

export const workflowStatusLabel = (status: string): string => STATUS_LABELS[status] ?? status;

export const isResumableWorkflowStatus = (status: WorkflowStatus): boolean =>
  status === "failed" || status === "timed_out" || status === "cancelled";

export const workflowStoreDir = (agentDir: string, cwd: string): string =>
  agentDir !== "" ? join(agentDir, WORKFLOW_RUNS_DIR) : join(cwd, ".pi", WORKFLOW_RUNS_DIR);

export const workflowRecordPath = (storeDir: string, workflowId: string): string =>
  join(storeDir, `${workflowId}.json`);

export const safeWorkflowId = isSafeRecordId;

export const workflowArtifactRelativePath = (workflowId: string): string =>
  safeArtifactRelativePath(WORKFLOW_ARTIFACT_DIR, workflowId);

function parseSubagentRef(raw: unknown): PhaseSubagentRef | null {
  if (!checkRecordSchema(SubagentRefHeaderSchema, raw)) return null;
  const v = raw as Record<string, unknown>;
  const label = nonEmpty(v.label);
  const model = nonEmpty(v.model);
  const memoryStore = nonEmpty(v.memoryStore);
  const artifactPath = nonEmpty(v.artifactPath);
  const summaryPreview = optStr(v.summaryPreview);
  const error = optStr(v.error);
  const endedAt = optNum(v.endedAt);
  return {
    runId: raw.runId,
    agent: raw.agent,
    ...(label ? { label } : {}),
    ...(model ? { model } : {}),
    ...(memoryStore ? { memoryStore } : {}),
    status: raw.status,
    ...(artifactPath ? { artifactPath } : {}),
    ...(summaryPreview !== undefined ? { summaryPreview } : {}),
    ...(error !== undefined ? { error } : {}),
    resumable: v.resumable === true,
    turns: numOr(v.turns),
    toolCalls: numOr(v.toolCalls),
    totalTokens: numOr(v.totalTokens),
    resumeCount: numOr(v.resumeCount),
    startedAt: numOr(v.startedAt),
    ...(endedAt !== undefined ? { endedAt } : {}),
  };
}

function parsePhase(raw: unknown): PhaseRecord | null {
  if (!checkRecordSchema(PhaseHeaderSchema, raw)) return null;
  const v = raw as Record<string, unknown>;
  const endedAt = optNum(v.endedAt);
  const error = optStr(v.error);
  return {
    key: raw.key,
    name: raw.name,
    index: numOr(v.index),
    status: raw.status,
    startedAt: numOr(v.startedAt),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(v.output !== undefined ? { output: v.output } : {}),
    ...(error !== undefined ? { error } : {}),
    subagents: Array.isArray(v.subagents) ? v.subagents.map(parseSubagentRef).filter((x): x is PhaseSubagentRef => x !== null) : [],
  };
}

function parseLogEntry(raw: unknown): WorkflowLogEntry | null {
  if (!checkRecordSchema(LogEntryHeaderSchema, raw)) return null;
  const v = raw as Record<string, unknown>;
  const phase = nonEmpty(v.phase);
  return {
    ts: numOr(v.ts),
    level: v.level === "warn" || v.level === "error" ? v.level : "info",
    ...(phase ? { phase } : {}),
    message: raw.message,
  };
}

function parseAbortInfo(raw: unknown): WorkflowAbortInfo | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const runId = nonEmpty(v.runId);
  const agent = nonEmpty(v.agent);
  const phase = optStr(v.phase);
  const reason = nonEmpty(v.reason);
  if (!runId || !agent || phase === undefined || !reason) return undefined;
  const details = nonEmpty(v.details);
  return {
    runId,
    agent,
    phase,
    reason,
    ...(details ? { details } : {}),
    ts: numOr(v.ts),
  };
}

function parseAskOption(raw: unknown): WorkflowAskOption | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = nonEmpty(v.id);
  const label = nonEmpty(v.label);
  if (!id || !label) return null;
  const description = nonEmpty(v.description);
  const style = v.style === "primary" || v.style === "danger" ? v.style : undefined;
  return {
    id,
    label,
    ...(description ? { description } : {}),
    ...(style ? { style } : {}),
  };
}

function parseSelectedOption(raw: unknown): WorkflowAskSelectedOption | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const id = nonEmpty(v.id);
  const label = nonEmpty(v.label);
  if (!id || !label) return undefined;
  const description = nonEmpty(v.description);
  return { id, label, ...(description ? { description } : {}) };
}

function parseSentCard(raw: unknown): WorkflowAskSentCard | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const target = nonEmpty(v.target);
  const ref = nonEmpty(v.ref);
  if (!target || !ref) return null;
  const platform = nonEmpty(v.platform);
  return { target, ref, ...(platform ? { platform } : {}) };
}

function parsePendingAsk(raw: unknown): WorkflowPendingAsk | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const askId = nonEmpty(v.askId);
  const askKey = nonEmpty(v.askKey);
  const question = nonEmpty(v.question);
  if (!askId || !askKey || !question) return undefined;
  const phase = nonEmpty(v.phase);
  const phaseKey = nonEmpty(v.phaseKey);
  const context = nonEmpty(v.context);
  const defaultAnswer = optStr(v.defaultAnswer);
  const expiresAt = optNum(v.expiresAt);
  const onTimeout: WorkflowAskTimeoutAction =
    v.onTimeout === "default" || v.onTimeout === "return" ? v.onTimeout : "fail";
  const options = Array.isArray(v.options)
    ? v.options.map(parseAskOption).filter((x): x is WorkflowAskOption => x !== null)
    : [];
  const sentCards = Array.isArray(v.sentCards)
    ? v.sentCards.map(parseSentCard).filter((x): x is WorkflowAskSentCard => x !== null)
    : [];
  return {
    askId,
    askKey,
    ...(phase ? { phase } : {}),
    ...(phaseKey ? { phaseKey } : {}),
    question,
    options,
    ...(context ? { context } : {}),
    allowFreeText: v.allowFreeText !== false,
    onTimeout,
    ...(defaultAnswer !== undefined ? { defaultAnswer } : {}),
    askedAt: numOr(v.askedAt),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(sentCards.length > 0 ? { sentCards } : {}),
  };
}

function parseAskRecord(raw: unknown): WorkflowAskRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const askId = nonEmpty(v.askId);
  const askKey = nonEmpty(v.askKey);
  const question = nonEmpty(v.question);
  const status = v.status === "answered" || v.status === "timed_out" || v.status === "cancelled" ? v.status : null;
  if (!askId || !askKey || !question || !status) return null;
  const phase = nonEmpty(v.phase);
  const phaseKey = nonEmpty(v.phaseKey);
  const context = nonEmpty(v.context);
  const expiresAt = optNum(v.expiresAt);
  const answer = optStr(v.answer);
  const selectedOption = parseSelectedOption(v.selectedOption);
  const note = nonEmpty(v.note);
  const answeredBy = nonEmpty(v.answeredBy);
  const source: WorkflowAskSource | undefined =
    v.source === "button" || v.source === "tool" || v.source === "web_ui" || v.source === "timeout"
      ? v.source
      : undefined;
  const options = Array.isArray(v.options)
    ? v.options.map(parseAskOption).filter((x): x is WorkflowAskOption => x !== null)
    : [];
  return {
    askId,
    askKey,
    ...(phase ? { phase } : {}),
    ...(phaseKey ? { phaseKey } : {}),
    question,
    options,
    ...(context ? { context } : {}),
    status,
    askedAt: numOr(v.askedAt),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    answeredAt: numOr(v.answeredAt),
    ...(answer !== undefined ? { answer } : {}),
    ...(selectedOption ? { selectedOption } : {}),
    ...(note ? { note } : {}),
    ...(answeredBy ? { answeredBy } : {}),
    ...(source ? { source } : {}),
  };
}

function parseWorkflowRecord(raw: unknown): WorkflowRecord | null {
  if (!checkRecordSchema(WorkflowHeaderSchema, raw) || !safeWorkflowId(raw.workflowId)) return null;
  const v = raw as Record<string, unknown>;
  const model = nonEmpty(v.model);
  const endedAt = optNum(v.endedAt);
  const error = optStr(v.error);
  const artifactPath = optStr(v.artifactPath);
  const abortedBy = parseAbortInfo(v.abortedBy);
  const pendingAsk = parsePendingAsk(v.pendingAsk);
  const asks = Array.isArray(v.asks)
    ? v.asks.map(parseAskRecord).filter((x): x is WorkflowAskRecord => x !== null)
    : undefined;
  const memoryStores = Array.isArray(v.memoryStores)
    ? v.memoryStores.filter((item): item is string => typeof item === "string" && item !== "")
    : undefined;
  return {
    workflowId: raw.workflowId,
    name: raw.name,
    origin: optStr(v.origin) ?? "",
    role: v.role === "admin" || v.role === "member" ? v.role : "member",
    cwd: optStr(v.cwd) ?? "",
    script: raw.script,
    ...(v.input !== undefined ? { input: v.input } : {}),
    ...(model ? { model } : {}),
    status: raw.status,
    startedAt: numOr(v.startedAt),
    updatedAt: numOr(v.updatedAt),
    ...(endedAt !== undefined ? { endedAt } : {}),
    timeoutMs: numOr(v.timeoutMs, 18_000_000),
    maxSubagents: numOr(v.maxSubagents, 32),
    maxConcurrency: numOr(v.maxConcurrency, 4),
    resumeCount: numOr(v.resumeCount),
    subagentCount: numOr(v.subagentCount),
    turns: numOr(v.turns),
    toolCalls: numOr(v.toolCalls),
    totalTokens: numOr(v.totalTokens),
    phases: Array.isArray(v.phases) ? v.phases.map(parsePhase).filter((x): x is PhaseRecord => x !== null) : [],
    logs: Array.isArray(v.logs) ? v.logs.map(parseLogEntry).filter((x): x is WorkflowLogEntry => x !== null).slice(-MAX_STORED_LOGS) : [],
    ...(v.result !== undefined ? { result: v.result } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(abortedBy ? { abortedBy } : {}),
    ...(pendingAsk ? { pendingAsk } : {}),
    ...(asks && asks.length > 0 ? { asks } : {}),
    ...(memoryStores && memoryStores.length > 0 ? { memoryStores } : {}),
    ...(artifactPath !== undefined ? { artifactPath } : {}),
  };
}

export const readWorkflowRecord = (storeDir: string, workflowId: string): WorkflowRecord | null =>
  safeWorkflowId(workflowId) ? readJsonRecord(workflowRecordPath(storeDir, workflowId), parseWorkflowRecord) : null;

export const writeWorkflowRecord = (storeDir: string, record: WorkflowRecord): void => {
  if (!safeWorkflowId(record.workflowId)) throw new Error(`非法 workflowId：${record.workflowId}`);
  writeJsonRecord(workflowRecordPath(storeDir, record.workflowId), record);
};

export const listWorkflowRecords = (storeDir: string): WorkflowRecord[] =>
  listJsonRecords(storeDir, ".json", (id) => readWorkflowRecord(storeDir, id), (r) => r.updatedAt);

const STALE_REASON = "工作流在会话重启时中断，可用 workflow_resume 从已完成阶段继续";

export function staleCancelledWorkflow(record: WorkflowRecord, now = Date.now()): WorkflowRecord {
  return {
    ...record,
    status: "cancelled",
    endedAt: now,
    updatedAt: now,
    error: STALE_REASON,
    phases: record.phases.map((phase) =>
      phase.status === "running"
        ? {
            ...phase,
            status: "cancelled",
            endedAt: now,
            error: STALE_REASON,
            subagents: phase.subagents.map((sa) =>
              sa.status === "running" ? { ...sa, status: "stopped", endedAt: now, resumable: true } : sa,
            ),
          }
        : phase,
    ),
  };
}

export const reconcileStaleWorkflows = (storeDir: string, activeIds: ReadonlySet<string>): WorkflowRecord[] =>
  reconcileStaleRecords(
    listWorkflowRecords(storeDir),
    (r) => r.status === "running" && !activeIds.has(r.workflowId),
    (r) => staleCancelledWorkflow(r),
    (r) => writeWorkflowRecord(storeDir, r),
  );

export const listWaitingWorkflows = (storeDir: string, activeIds: ReadonlySet<string>): WorkflowRecord[] =>
  listWorkflowRecords(storeDir).filter((r) => r.status === "waiting" && !activeIds.has(r.workflowId));

export function collectWorkflowRunIds(record: WorkflowRecord): string[] {
  const ids = new Set<string>();
  for (const phase of record.phases) {
    for (const sa of phase.subagents) if (sa.runId) ids.add(sa.runId);
  }
  return [...ids];
}

export function formatPhaseSubagentLine(sa: PhaseSubagentRef, includeStats: boolean): string {
  const label = sa.label ? ` [${sa.label}]` : "";
  const modelPart = sa.model ? `，模型：${sa.model}` : "";
  const memoryPart = sa.memoryStore && sa.memoryStore !== "default" ? `，记忆：${sa.memoryStore}` : "";
  const artifact = sa.artifactPath ? `，产物：${sa.artifactPath}` : "";
  if (includeStats) {
    return `- ${sa.runId}（${sa.agent}${label}）：${sa.status}（${sa.turns} 轮，${sa.toolCalls} 次工具调用${modelPart}${memoryPart}${artifact}）`;
  }
  return `  - 子代理 ${sa.runId}（${sa.agent}${label}）：${sa.status}${modelPart}${memoryPart}${artifact}`;
}

function formatJsonBlock(value: unknown, maxBytes: number): string {
  if (value === undefined) return "（无）";
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  return `${truncateTail(raw, { maxBytes }).content}\n（内容过长，已截断）`;
}

export function writeWorkflowArtifact(workspaceDir: string, record: WorkflowRecord): string | null {
  if (workspaceDir === "") return null;
  const rel = workflowArtifactRelativePath(record.workflowId);
  const lines: string[] = [
    `# 工作流运行 ${record.workflowId}`,
    "",
    `- 名称：${record.name}`,
    ...(record.model ? [`- 默认模型：${record.model}`] : []),
    `- 状态：${workflowStatusLabel(record.status)}`,
    `- 来源：${record.origin || "—"}`,
    `- 工作目录：${record.cwd || "—"}`,
    `- 开始：${new Date(record.startedAt).toISOString()}`,
    `- 结束：${new Date(record.endedAt ?? record.updatedAt).toISOString()}`,
    `- 统计：${record.phases.length} 个阶段，${record.subagentCount} 次子代理调用，${record.turns} 轮，${record.toolCalls} 次工具调用，${record.totalTokens} tokens`,
    `- 恢复次数：${record.resumeCount}`,
    ...(record.memoryStores && record.memoryStores.length > 0 ? [`- 共享记忆存储：${record.memoryStores.join(", ")}`] : []),
    "",
    "## 阶段详情",
    "",
  ];
  if (record.phases.length === 0) {
    lines.push("（未进入任何阶段）", "");
  } else {
    for (const phase of record.phases) {
      lines.push(`### ${phase.index + 1}. ${phase.name}（${phase.key}） — ${workflowStatusLabel(phase.status)}`, "");
      if (phase.subagents.length > 0) {
        lines.push("关联子代理：", ...phase.subagents.map((sa) => formatPhaseSubagentLine(sa, true)), "");
      }
      if (phase.error) lines.push(`错误：${phase.error}`, "");
      if (phase.output !== undefined) lines.push("阶段产出：", "```json", formatJsonBlock(phase.output, 32 * 1024), "```", "");
    }
  }
  if (record.asks && record.asks.length > 0) {
    lines.push("## 主管提问与决策记录", "");
    for (const item of record.asks) {
      const phasePart = item.phase ? `（阶段：${item.phase}）` : "";
      const answerPart = item.selectedOption
        ? `${item.selectedOption.label}${item.note ? ` — ${item.note}` : ""}`
        : (item.answer ?? "（无）");
      const metaParts = [
        `状态：${item.status}`,
        ...(item.source ? [`来源：${item.source}`] : []),
        ...(item.answeredBy ? [`答复者：${item.answeredBy}`] : []),
      ];
      lines.push(
        `### ${item.askId}${phasePart}`,
        "",
        `- 问题：${item.question}`,
        `- 答复：${answerPart}`,
        `- 明细：${metaParts.join("，")}`,
        "",
      );
    }
  }
  if (record.abortedBy) {
    lines.push(
      "## 子代理主动中止",
      "",
      `- 发起子代理：${record.abortedBy.agent}（${record.abortedBy.runId}，阶段：${record.abortedBy.phase}）`,
      `- 中止原因：${record.abortedBy.reason}`,
      ...(record.abortedBy.details ? ["", "详情：", "", record.abortedBy.details] : []),
      "",
    );
  }
  lines.push(
    ...(record.status === "completed"
      ? ["## 最终结果", "", formatJsonBlock(record.result, 128 * 1024), ""]
      : ["## 错误", "", record.error ?? "（无）", ""]),
  );
  if (record.logs.length > 0) {
    lines.push("## 日志", "", ...record.logs.map((entry) =>
      `- ${new Date(entry.ts).toISOString()} [${entry.level}]${entry.phase ? ` [${entry.phase}]` : ""} ${entry.message}`,
    ), "");
  }
  let content = lines.join("\n");
  if (Buffer.byteLength(content, "utf8") > ARTIFACT_MAX_BYTES) {
    content = `${truncateTail(content, { maxBytes: ARTIFACT_MAX_BYTES }).content}\n（工作流报告过长，已截断）\n`;
  }
  return writeWorkspaceArtifact(workspaceDir, rel, content);
}
