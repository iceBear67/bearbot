import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SubagentRole } from "../../shared/classifier-bridge.ts";
import {
  isSafeRecordId,
  listJsonRecords,
  readJsonRecord,
  reconcileStaleRecords,
  writeJsonRecord,
} from "../../shared/record-store.ts";
import { runIdFromSubagentSessionId } from "../../shared/subagent-session.ts";
import { formatAttachedFilesBlock, normalizeAttachedFiles } from "./attached-files.ts";

/** 子代理会话与运行元数据的保留目录名（位于 agentDir 下，随持久化 profile 保留）。 */
export const SUBAGENT_SESSIONS_DIR = "subagent-sessions";
const META_SUFFIX = ".meta.json";

export type SubagentStatus = "running" | "completed" | "failed" | "timed_out" | "stopped";

const STATUS_LABELS: Record<SubagentStatus, string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  timed_out: "超时",
  stopped: "已停止",
};

/** 保留的每个子代理运行的元数据，与 pi 会话文件（完整上下文）配套，用于跨重启定位与恢复。 */
export interface RunRecord {
  runId: string;
  sessionId: string;
  sessionFile: string;
  agent: string;
  task: string;
  origin: string;
  cwd: string;
  status: SubagentStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  resumeCount: number;
  timeoutMs?: number;
  summary?: string;
  error?: string;
  artifactPath?: string;
  backend?: "pi" | "acp";
  role?: SubagentRole;
  acpSessionId?: string;
  attachedFiles?: string[];
  provider?: string;
  model?: string;
  workflowId?: string;
  workflowPhase?: string;
}

export interface FoundRun {
  record: RunRecord;
  sessionFile: string;
}

export const statusLabel = (status: string): string => STATUS_LABELS[status as SubagentStatus] ?? status;

/** 可恢复的状态：已完成、失败、超时、停止；stale 的 running（会话重启/崩溃后）由调用方单独处理。 */
export const isResumableStatus = (status: SubagentStatus): boolean => status !== "running";

export const subagentSessionDir = (agentDir: string, cwd: string): string =>
  agentDir !== "" ? join(agentDir, SUBAGENT_SESSIONS_DIR) : join(cwd, ".pi", SUBAGENT_SESSIONS_DIR);

export const metaFilePath = (sessionDir: string, runId: string): string =>
  join(sessionDir, `${runId}${META_SUFFIX}`);

const num = (value: unknown, fallback = 0): number => (typeof value === "number" ? value : fallback);
const optNum = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
const optStr = (value: unknown, nonEmpty = false): string | undefined =>
  typeof value === "string" && (!nonEmpty || value !== "") ? value : undefined;

function parseRecord(raw: unknown): RunRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.runId !== "string" || !isSafeRecordId(v.runId)) return null;
  if (typeof v.agent !== "string" || v.agent === "" || typeof v.task !== "string") return null;
  if (typeof v.sessionFile !== "string" || v.sessionFile === "") return null;
  const sessionId = typeof v.sessionId === "string" ? v.sessionId : "";
  if (sessionId === "" || runIdFromSubagentSessionId(sessionId) !== v.runId) return null;
  if (typeof v.status !== "string" || !(v.status in STATUS_LABELS)) return null;
  const attachedFiles = normalizeAttachedFiles(v.attachedFiles);
  const record: RunRecord = {
    runId: v.runId,
    sessionId,
    sessionFile: v.sessionFile,
    agent: v.agent,
    task: v.task,
    origin: typeof v.origin === "string" ? v.origin : "",
    cwd: typeof v.cwd === "string" ? v.cwd : "",
    status: v.status as SubagentStatus,
    startedAt: num(v.startedAt),
    updatedAt: num(v.updatedAt),
    turns: num(v.turns),
    toolCalls: num(v.toolCalls),
    totalTokens: num(v.totalTokens),
    resumeCount: num(v.resumeCount),
  };
  if (optNum(v.endedAt) !== undefined) record.endedAt = v.endedAt as number;
  if (optNum(v.timeoutMs) !== undefined) record.timeoutMs = v.timeoutMs as number;
  if (optStr(v.summary) !== undefined) record.summary = v.summary as string;
  if (optStr(v.error) !== undefined) record.error = v.error as string;
  if (optStr(v.artifactPath) !== undefined) record.artifactPath = v.artifactPath as string;
  if (v.backend === "pi" || v.backend === "acp") record.backend = v.backend;
  if (v.role === "admin" || v.role === "member") record.role = v.role;
  if (optStr(v.acpSessionId, true) !== undefined) record.acpSessionId = v.acpSessionId as string;
  if (attachedFiles !== null && attachedFiles.length > 0) record.attachedFiles = attachedFiles;
  if (optStr(v.provider, true) !== undefined) record.provider = v.provider as string;
  if (optStr(v.model, true) !== undefined) record.model = v.model as string;
  if (optStr(v.workflowId, true) !== undefined) record.workflowId = v.workflowId as string;
  if (optStr(v.workflowPhase, true) !== undefined) record.workflowPhase = v.workflowPhase as string;
  return record;
}

/** 读取单个运行的元数据；缺失、损坏或 id 不合法时返回 null。 */
export function readRunRecord(sessionDir: string, runId: string): RunRecord | null {
  return isSafeRecordId(runId) ? readJsonRecord(metaFilePath(sessionDir, runId), parseRecord) : null;
}

/** 原子写入运行元数据（临时文件 + rename，0600）。 */
export function writeRunRecord(sessionDir: string, record: RunRecord): void {
  if (!isSafeRecordId(record.runId)) throw new Error(`非法 runId：${record.runId}`);
  writeJsonRecord(metaFilePath(sessionDir, record.runId), record);
}

/** 列出保留的运行元数据，最近更新的在前。 */
export function listRunRecords(sessionDir: string): RunRecord[] {
  return listJsonRecords(sessionDir, META_SUFFIX, (id) => readRunRecord(sessionDir, id), (r) => r.updatedAt);
}

/** 读取会话文件头部的 session id 与 cwd；不是合法 pi 会话时返回 null。 */
function readSessionHeader(path: string): { id: string; cwd: string } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes <= 0) return null;
    const firstLine = buffer.subarray(0, bytes).toString("utf8").split("\n")[0];
    const parsed = JSON.parse(firstLine) as { type?: unknown; id?: unknown; cwd?: unknown };
    if (parsed.type !== "session" || typeof parsed.id !== "string") return null;
    return { id: parsed.id, cwd: typeof parsed.cwd === "string" ? parsed.cwd : "" };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function findSessionFileBySessionId(sessionDir: string, sessionId: string): string | null {
  if (!existsSync(sessionDir)) return null;
  try {
    const suffix = `_${sessionId}.jsonl`;
    const match = readdirSync(sessionDir).filter((name) => name.endsWith(suffix)).sort().at(-1);
    return match === undefined ? null : join(sessionDir, match);
  } catch {
    return null;
  }
}

/**
 * 按 runId、sessionId（subagent-<runId>）或保留的 .jsonl 会话路径定位运行与元数据。
 * 仅接受 subagent- 前缀的会话文件，避免把主会话或其他文件当成子代理恢复。
 */
export function findRunRecord(sessionDir: string, ref: string, cwd: string): FoundRun | null {
  const value = ref.trim();
  if (value === "") return null;
  const direct: string[] = [];
  if (isSafeRecordId(value) && !value.endsWith(".jsonl")) direct.push(value);
  const sessionRunId = runIdFromSubagentSessionId(value);
  if (sessionRunId !== null && isSafeRecordId(sessionRunId)) direct.push(sessionRunId);

  for (const runId of direct) {
    const record = readRunRecord(sessionDir, runId);
    if (!record) continue;
    const sessionFile = existsSync(record.sessionFile)
      ? record.sessionFile
      : (findSessionFileBySessionId(sessionDir, record.sessionId) ?? record.sessionFile);
    return { record, sessionFile };
  }

  if (value.endsWith(".jsonl") || value.includes("/") || value.includes("\\")) {
    const isBareJsonl = value.endsWith(".jsonl") && !value.includes("/") && !value.includes("\\");
    const candidates = isBareJsonl ? [resolve(cwd, value), resolve(sessionDir, value)] : [resolve(cwd, value)];
    for (const path of candidates) {
      if (!existsSync(path)) continue;
      const header = readSessionHeader(path);
      const runId = header ? runIdFromSubagentSessionId(header.id) : null;
      if (!header || runId === null || !isSafeRecordId(runId)) continue;
      const record = readRunRecord(sessionDir, runId);
      if (record && record.sessionId === header.id) return { record, sessionFile: path };
    }
  }
  return null;
}

/** 把遗留的 running 记录收敛为可恢复的 stopped；restart 收敛与恢复前 stale 检查共用。 */
export function staleStoppedRecord(record: RunRecord, now: number = Date.now()): RunRecord {
  return {
    ...record,
    status: "stopped",
    endedAt: now,
    updatedAt: now,
    error: "子代理在会话重启时中断，可恢复继续",
  };
}

/** 会话重启后把遗留的 running 记录标成 stopped，保证它们可被恢复并让 UI 不再显示假运行中。 */
export function reconcileStaleRuns(sessionDir: string, activeRunIds: ReadonlySet<string>): RunRecord[] {
  return reconcileStaleRecords(
    listRunRecords(sessionDir),
    (record) => record.status === "running" && !activeRunIds.has(record.runId),
    (record) => staleStoppedRecord(record),
    (updated) => writeRunRecord(sessionDir, updated),
  );
}

function formatResumeXml(
  record: Pick<RunRecord, "runId" | "agent" | "task"> & { status?: SubagentStatus },
  body: string,
  opts: { fallback?: boolean; artifact?: string; reason?: string; extra?: string; attached?: string[] },
): string {
  const tagAttr = opts.fallback ? ' fallback="fresh-session"' : "";
  const extraLabel = record.status === "completed" ? "后续要求" : "补充要求";
  return [
    `<subagent-resume run-id="${record.runId}" agent="${record.agent}"${tagAttr}>`,
    `原任务：${record.task}`,
    "",
    body,
    ...(opts.artifact ? ["", `上次运行产物：${opts.artifact}`] : []),
    ...(opts.reason ? ["", `上次恢复失败原因：${opts.reason}`] : []),
    ...(opts.extra ? ["", `${extraLabel}：${opts.extra}`] : []),
    ...(opts.attached && opts.attached.length > 0 ? ["", ...opts.attached] : []),
    "</subagent-resume>",
  ].join("\n");
}

/** 恢复时发给同一会话的继续指令：依靠会话历史保留上下文，区分已完成续跑与中断续跑。 */
export function buildResumePrompt(
  record: Pick<RunRecord, "runId" | "agent" | "task" | "attachedFiles" | "backend"> & { status?: SubagentStatus },
  instruction?: string,
  promptAppendix?: string,
): string {
  const body = record.status === "completed"
    ? "上一次任务已经完成，现在基于当前会话已保留的上下文、工作目录与已有改动继续处理后续要求。请直接延续已有上下文完成下面的后续要求，不要重复已经完成的工作，最后给出完整结果。"
    : "这是对上一次中断运行的继续。请先依据会话中已有的消息与工具结果确认已经完成了哪些步骤，保留已有上下文、工作目录与已完成的改动，不要重复已经完成的步骤；直接从上次停下的位置继续完成剩余工作，最后给出完整结果。";
  const base = formatResumeXml(record, body, {
    extra: instruction?.trim() ?? "",
    // ACP 后端的恢复提示同样不带 attachedFiles，交给环境变量处理
    attached: record.backend === "acp" ? [] : formatAttachedFilesBlock(record.attachedFiles ?? []),
  });
  const appendix = promptAppendix?.trim() ?? "";
  return appendix === "" ? base : `${base}\n\n${appendix}`;
}

/** ACP 无法恢复原会话（agent 不支持 session/load 与 session/resume）时的新会话继续指令。 */
export function buildAcpFreshResumePrompt(
  record: Pick<RunRecord, "runId" | "agent" | "task"> & { status?: SubagentStatus; artifactPath?: string },
  instruction?: string,
  fallbackReason?: string,
  promptAppendix?: string,
): string {
  const completed = record.status === "completed";
  const body = completed
    ? "上一次任务已经完成，但原 ACP 会话无法恢复（当前 ACP agent 不支持 session/load 或 session/resume、恢复请求失败，或上次运行尚未建立会话），已在同一工作目录新建 ACP 会话。请先检查磁盘上已有的改动与上下文文件，不要重复已经完成的工作；基于已有成果继续完成下面的后续要求并给出完整结果。"
    : "原 ACP 会话无法恢复（当前 ACP agent 不支持 session/load 或 session/resume、恢复请求失败，或上次运行尚未建立会话），已在同一工作目录新建 ACP 会话。请先检查磁盘上已完成的改动与上下文文件，保留已有工作，不要重复已经完成的步骤；继续完成原任务并给出完整结果。";
  const base = formatResumeXml(record, body, {
    fallback: true,
    artifact: completed ? (record.artifactPath?.trim() ?? "") : "",
    reason: fallbackReason?.trim() ?? "",
    extra: instruction?.trim() ?? "",
  });
  const appendix = promptAppendix?.trim() ?? "";
  return appendix === "" ? base : `${base}\n\n${appendix}`;
}

/** 用于测试：验证文件头是否属于子代理会话。 */
export function isSubagentSessionFile(path: string): boolean {
  const header = readSessionHeader(path);
  return header !== null && runIdFromSubagentSessionId(header.id) !== null;
}
