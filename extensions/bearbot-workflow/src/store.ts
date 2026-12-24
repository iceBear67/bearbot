import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import type { SubagentBridgeStatus } from "../../shared/subagent-bridge.ts";

/** 工作流运行记录目录（位于 agentDir 下，随 profile 持久化，不进入工作区快照）。 */
export const WORKFLOW_RUNS_DIR = "workflow-runs";
/** 工作流产物写入工作区的目录（相对工作区）。 */
export const WORKFLOW_ARTIFACT_DIR = "workflow-out";
const RECORD_SUFFIX = ".json";
const SAFE_ID = /^[A-Za-z0-9._-]{1,100}$/;
const ARTIFACT_MAX_BYTES = 512 * 1024;
export const MAX_STORED_LOGS = 200;

export type WorkflowStatus = "running" | "completed" | "failed" | "timed_out" | "cancelled";
export type WorkflowRole = "admin" | "member";
export type PhaseStatus = "running" | "completed" | "failed" | "timed_out" | "cancelled";

export interface PhaseSubagentRef {
  runId: string;
  agent: string;
  label?: string;
  model?: string;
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
  artifactPath?: string;
}

export const workflowStatusLabel = (status: string): string => {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "timed_out":
      return "超时";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
};

export const isResumableWorkflowStatus = (status: WorkflowStatus): boolean =>
  status === "failed" || status === "timed_out" || status === "cancelled";

export const workflowStoreDir = (agentDir: string, cwd: string): string =>
  agentDir !== "" ? join(agentDir, WORKFLOW_RUNS_DIR) : join(cwd, ".pi", WORKFLOW_RUNS_DIR);

export const workflowRecordPath = (storeDir: string, workflowId: string): string =>
  join(storeDir, `${workflowId}${RECORD_SUFFIX}`);

export const safeWorkflowId = (id: string): boolean => SAFE_ID.test(id) && !id.includes("..");

export function workflowArtifactRelativePath(workflowId: string): string {
  const safe = workflowId.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return `${WORKFLOW_ARTIFACT_DIR}/${safe}.md`;
}

function parseSubagentRef(raw: unknown): PhaseSubagentRef | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.runId !== "string" || v.runId === "" || typeof v.agent !== "string" || v.agent === "") return null;
  const status = v.status;
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "timed_out" && status !== "stopped") {
    return null;
  }
  return {
    runId: v.runId,
    agent: v.agent,
    ...(typeof v.label === "string" && v.label !== "" ? { label: v.label } : {}),
    ...(typeof v.model === "string" && v.model !== "" ? { model: v.model } : {}),
    status,
    ...(typeof v.artifactPath === "string" && v.artifactPath !== "" ? { artifactPath: v.artifactPath } : {}),
    ...(typeof v.summaryPreview === "string" ? { summaryPreview: v.summaryPreview } : {}),
    ...(typeof v.error === "string" ? { error: v.error } : {}),
    resumable: v.resumable === true,
    turns: typeof v.turns === "number" ? v.turns : 0,
    toolCalls: typeof v.toolCalls === "number" ? v.toolCalls : 0,
    totalTokens: typeof v.totalTokens === "number" ? v.totalTokens : 0,
    resumeCount: typeof v.resumeCount === "number" ? v.resumeCount : 0,
    startedAt: typeof v.startedAt === "number" ? v.startedAt : 0,
    ...(typeof v.endedAt === "number" ? { endedAt: v.endedAt } : {}),
  };
}

function parsePhase(raw: unknown): PhaseRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.key !== "string" || v.key === "" || typeof v.name !== "string" || v.name === "") return null;
  const status = v.status;
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "timed_out" && status !== "cancelled") {
    return null;
  }
  const subagents = Array.isArray(v.subagents)
    ? v.subagents.map(parseSubagentRef).filter((item): item is PhaseSubagentRef => item !== null)
    : [];
  return {
    key: v.key,
    name: v.name,
    index: typeof v.index === "number" ? v.index : 0,
    status,
    startedAt: typeof v.startedAt === "number" ? v.startedAt : 0,
    ...(typeof v.endedAt === "number" ? { endedAt: v.endedAt } : {}),
    ...(v.output !== undefined ? { output: v.output } : {}),
    ...(typeof v.error === "string" ? { error: v.error } : {}),
    subagents,
  };
}

function parseLogEntry(raw: unknown): WorkflowLogEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.message !== "string") return null;
  const level = v.level === "warn" || v.level === "error" ? v.level : "info";
  return {
    ts: typeof v.ts === "number" ? v.ts : 0,
    level,
    ...(typeof v.phase === "string" && v.phase !== "" ? { phase: v.phase } : {}),
    message: v.message,
  };
}

function parseWorkflowRecord(raw: unknown): WorkflowRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.workflowId !== "string" || !safeWorkflowId(v.workflowId)) return null;
  if (typeof v.name !== "string" || v.name === "" || typeof v.script !== "string") return null;
  const status = v.status;
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "timed_out" && status !== "cancelled") {
    return null;
  }
  const phases = Array.isArray(v.phases)
    ? v.phases.map(parsePhase).filter((item): item is PhaseRecord => item !== null)
    : [];
  const logs = Array.isArray(v.logs)
    ? v.logs.map(parseLogEntry).filter((item): item is WorkflowLogEntry => item !== null).slice(-MAX_STORED_LOGS)
    : [];
  return {
    workflowId: v.workflowId,
    name: v.name,
    origin: typeof v.origin === "string" ? v.origin : "",
    role: v.role === "admin" || v.role === "member" ? v.role : "member",
    cwd: typeof v.cwd === "string" ? v.cwd : "",
    script: v.script,
    ...(v.input !== undefined ? { input: v.input } : {}),
    ...(typeof v.model === "string" && v.model !== "" ? { model: v.model } : {}),
    status,
    startedAt: typeof v.startedAt === "number" ? v.startedAt : 0,
    updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0,
    ...(typeof v.endedAt === "number" ? { endedAt: v.endedAt } : {}),
    timeoutMs: typeof v.timeoutMs === "number" ? v.timeoutMs : 18_000_000,
    maxSubagents: typeof v.maxSubagents === "number" ? v.maxSubagents : 32,
    maxConcurrency: typeof v.maxConcurrency === "number" ? v.maxConcurrency : 4,
    resumeCount: typeof v.resumeCount === "number" ? v.resumeCount : 0,
    subagentCount: typeof v.subagentCount === "number" ? v.subagentCount : 0,
    turns: typeof v.turns === "number" ? v.turns : 0,
    toolCalls: typeof v.toolCalls === "number" ? v.toolCalls : 0,
    totalTokens: typeof v.totalTokens === "number" ? v.totalTokens : 0,
    phases,
    logs,
    ...(v.result !== undefined ? { result: v.result } : {}),
    ...(typeof v.error === "string" ? { error: v.error } : {}),
    ...(typeof v.artifactPath === "string" ? { artifactPath: v.artifactPath } : {}),
  };
}

export function readWorkflowRecord(storeDir: string, workflowId: string): WorkflowRecord | null {
  if (!safeWorkflowId(workflowId)) return null;
  try {
    const text = readFileSync(workflowRecordPath(storeDir, workflowId), "utf8");
    return parseWorkflowRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

export function writeWorkflowRecord(storeDir: string, record: WorkflowRecord): void {
  if (!safeWorkflowId(record.workflowId)) throw new Error(`非法 workflowId：${record.workflowId}`);
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const target = workflowRecordPath(storeDir, record.workflowId);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* 清理失败不影响原始错误 */ }
    throw error;
  }
}

export function listWorkflowRecords(storeDir: string): WorkflowRecord[] {
  if (!existsSync(storeDir)) return [];
  let names: string[];
  try {
    names = readdirSync(storeDir);
  } catch {
    return [];
  }
  const records: WorkflowRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(RECORD_SUFFIX)) continue;
    const id = name.slice(0, -RECORD_SUFFIX.length);
    const rec = readWorkflowRecord(storeDir, id);
    if (rec) records.push(rec);
  }
  return records.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function staleCancelledWorkflow(record: WorkflowRecord, now: number = Date.now()): WorkflowRecord {
  const phases: PhaseRecord[] = record.phases.map((phase) =>
    phase.status === "running"
      ? {
          ...phase,
          status: "cancelled",
          endedAt: now,
          error: "工作流在会话重启时中断，可用 workflow_resume 从已完成阶段继续",
          subagents: phase.subagents.map((sa) =>
            sa.status === "running" ? { ...sa, status: "stopped", endedAt: now, resumable: true } : sa,
          ),
        }
      : phase,
  );
  return {
    ...record,
    status: "cancelled",
    endedAt: now,
    updatedAt: now,
    error: "工作流在会话重启时中断，可用 workflow_resume 从已完成阶段继续",
    phases,
  };
}

export function reconcileStaleWorkflows(storeDir: string, activeIds: ReadonlySet<string>): WorkflowRecord[] {
  const reconciled: WorkflowRecord[] = [];
  for (const record of listWorkflowRecords(storeDir)) {
    if (record.status !== "running" || activeIds.has(record.workflowId)) continue;
    const updated = staleCancelledWorkflow(record);
    try {
      writeWorkflowRecord(storeDir, updated);
      reconciled.push(updated);
    } catch {
      // 元数据写入失败不阻断主会话启动。
    }
  }
  return reconciled;
}

export function collectWorkflowRunIds(record: WorkflowRecord): string[] {
  const ids = new Set<string>();
  for (const phase of record.phases) {
    for (const sa of phase.subagents) {
      if (sa.runId) ids.add(sa.runId);
    }
  }
  return [...ids];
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
    "",
    "## 阶段详情",
    "",
  ];
  if (record.phases.length === 0) {
    lines.push("（未进入任何阶段）", "");
  } else {
    for (const phase of record.phases) {
      lines.push(`### ${phase.index + 1}. ${phase.name}（${phase.key}） — ${workflowStatusLabel(phase.status)}`);
      lines.push("");
      if (phase.subagents.length > 0) {
        lines.push("关联子代理：");
        for (const sa of phase.subagents) {
          const label = sa.label ? ` [${sa.label}]` : "";
          const modelPart = sa.model ? `，模型：${sa.model}` : "";
          const artifact = sa.artifactPath ? `，产物：${sa.artifactPath}` : "";
          lines.push(`- ${sa.runId}（${sa.agent}${label}）：${sa.status}（${sa.turns} 轮，${sa.toolCalls} 次工具调用${modelPart}${artifact}）`);
        }
        lines.push("");
      }
      if (phase.error) {
        lines.push(`错误：${phase.error}`, "");
      }
      if (phase.output !== undefined) {
        lines.push("阶段产出：", "```json", formatJsonBlock(phase.output, 32 * 1024), "```", "");
      }
    }
  }
  if (record.status === "completed") {
    lines.push("## 最终结果", "", formatJsonBlock(record.result, 128 * 1024), "");
  } else {
    lines.push("## 错误", "", record.error ?? "（无）", "");
  }
  if (record.logs.length > 0) {
    lines.push("## 日志", "");
    for (const entry of record.logs) {
      const phasePart = entry.phase ? ` [${entry.phase}]` : "";
      lines.push(`- ${new Date(entry.ts).toISOString()} [${entry.level}]${phasePart} ${entry.message}`);
    }
    lines.push("");
  }
  let content = lines.join("\n");
  if (Buffer.byteLength(content, "utf8") > ARTIFACT_MAX_BYTES) {
    content = `${truncateTail(content, { maxBytes: ARTIFACT_MAX_BYTES }).content}\n（工作流报告过长，已截断）\n`;
  }
  const target = join(workspaceDir, rel);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(join(workspaceDir, WORKFLOW_ARTIFACT_DIR), { recursive: true });
    writeFileSync(temp, content, { encoding: "utf8", mode: 0o644 });
    renameSync(temp, target);
    try { chmodSync(target, 0o644); } catch { /* 权限调整失败不影响内容 */ }
    return rel;
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* ignore */ }
    return null;
  }
}
