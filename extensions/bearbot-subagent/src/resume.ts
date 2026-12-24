import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SubagentRole } from "../../shared/classifier-bridge.ts";
import { runIdFromSubagentSessionId } from "../../shared/subagent-session.ts";
import { formatAttachedFilesBlock, normalizeAttachedFiles } from "./attached-files.ts";

/** 子代理会话与运行元数据的保留目录名（位于 agentDir 下，随持久化 profile 保留）。 */
export const SUBAGENT_SESSIONS_DIR = "subagent-sessions";
const META_SUFFIX = ".meta.json";
const SAFE_ID = /^[A-Za-z0-9._-]{1,100}$/;

export type SubagentStatus = "running" | "completed" | "failed" | "timed_out" | "stopped";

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
  /** 执行后端：pi（默认/同进程）或 acp（外部 ACP agent）。 */
  backend?: "pi" | "acp";
  /** 继承自发起回合或工作流的权限角色；旧记录缺失时按 member 处理。 */
  role?: SubagentRole;
  /** ACP agent 返回的会话 id，用于 session/load 或 session/resume。 */
  acpSessionId?: string;
  /** 主代理派发时强调的相关文件路径列表；恢复时保留。 */
  attachedFiles?: string[];
  /** 实际使用的模型服务商（仅 pi 后端存在）。 */
  provider?: string;
  /** 实际使用的模型 ID（仅 pi 后端存在）。 */
  model?: string;
  /** 所属工作流 ID（仅由 bearbot-workflow 派发时存在）。 */
  workflowId?: string;
  /** 所属工作流阶段名（仅由 bearbot-workflow 派发时存在）。 */
  workflowPhase?: string;
}

export interface FoundRun {
  record: RunRecord;
  sessionFile: string;
}

export const statusLabel = (status: string): string => {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "timed_out":
      return "超时";
    case "stopped":
      return "已停止";
    default:
      return status;
  }
};

/** 可恢复的状态：已完成、失败、超时、停止；stale 的 running（会话重启/崩溃后）由调用方单独处理。 */
export const isResumableStatus = (status: SubagentStatus): boolean =>
  status === "completed" || status === "failed" || status === "timed_out" || status === "stopped";

export const subagentSessionDir = (agentDir: string, cwd: string): string =>
  agentDir !== "" ? join(agentDir, SUBAGENT_SESSIONS_DIR) : join(cwd, ".pi", SUBAGENT_SESSIONS_DIR);

export const metaFilePath = (sessionDir: string, runId: string): string =>
  join(sessionDir, `${runId}${META_SUFFIX}`);

const safeRunId = (runId: string): boolean => SAFE_ID.test(runId) && !runId.includes("..");

function parseRecord(raw: unknown): RunRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.runId !== "string" || !safeRunId(value.runId)) return null;
  if (typeof value.agent !== "string" || value.agent === "") return null;
  if (typeof value.task !== "string") return null;
  if (typeof value.sessionFile !== "string" || value.sessionFile === "") return null;
  const sessionId = typeof value.sessionId === "string" ? value.sessionId : "";
  if (sessionId === "" || runIdFromSubagentSessionId(sessionId) !== value.runId) return null;
  const status = value.status;
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "timed_out" && status !== "stopped") {
    return null;
  }
  const attachedFiles = normalizeAttachedFiles(value.attachedFiles);
  return {
    runId: value.runId,
    sessionId,
    sessionFile: value.sessionFile,
    agent: value.agent,
    task: value.task,
    origin: typeof value.origin === "string" ? value.origin : "",
    cwd: typeof value.cwd === "string" ? value.cwd : "",
    status,
    startedAt: typeof value.startedAt === "number" ? value.startedAt : 0,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    ...(typeof value.endedAt === "number" ? { endedAt: value.endedAt } : {}),
    turns: typeof value.turns === "number" ? value.turns : 0,
    toolCalls: typeof value.toolCalls === "number" ? value.toolCalls : 0,
    totalTokens: typeof value.totalTokens === "number" ? value.totalTokens : 0,
    resumeCount: typeof value.resumeCount === "number" ? value.resumeCount : 0,
    ...(typeof value.timeoutMs === "number" ? { timeoutMs: value.timeoutMs } : {}),
    ...(typeof value.summary === "string" ? { summary: value.summary } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(typeof value.artifactPath === "string" ? { artifactPath: value.artifactPath } : {}),
    ...(value.backend === "pi" || value.backend === "acp" ? { backend: value.backend } : {}),
    ...(value.role === "admin" || value.role === "member" ? { role: value.role } : {}),
    ...(typeof value.acpSessionId === "string" && value.acpSessionId !== "" ? { acpSessionId: value.acpSessionId } : {}),
    ...(attachedFiles !== null && attachedFiles.length > 0 ? { attachedFiles } : {}),
    ...(typeof value.provider === "string" && value.provider !== "" ? { provider: value.provider } : {}),
    ...(typeof value.model === "string" && value.model !== "" ? { model: value.model } : {}),
    ...(typeof value.workflowId === "string" && value.workflowId !== "" ? { workflowId: value.workflowId } : {}),
    ...(typeof value.workflowPhase === "string" && value.workflowPhase !== "" ? { workflowPhase: value.workflowPhase } : {}),
  };
}

/** 读取单个运行的元数据；缺失、损坏或 id 不合法时返回 null。 */
export function readRunRecord(sessionDir: string, runId: string): RunRecord | null {
  if (!safeRunId(runId)) return null;
  try {
    const text = readFileSync(metaFilePath(sessionDir, runId), "utf8");
    return parseRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

/** 原子写入运行元数据（临时文件 + rename，0600）。 */
export function writeRunRecord(sessionDir: string, record: RunRecord): void {
  if (!safeRunId(record.runId)) throw new Error(`非法 runId：${record.runId}`);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const target = metaFilePath(sessionDir, record.runId);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* 清理失败不影响原始错误 */ }
    throw error;
  }
}

/** 列出保留的运行元数据，最近更新的在前。 */
export function listRunRecords(sessionDir: string): RunRecord[] {
  if (!existsSync(sessionDir)) return [];
  let names: string[];
  try {
    names = readdirSync(sessionDir);
  } catch {
    return [];
  }
  const records: RunRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(META_SUFFIX)) continue;
    const runId = name.slice(0, -META_SUFFIX.length);
    const record = readRunRecord(sessionDir, runId);
    if (record) records.push(record);
  }
  return records.sort((a, b) => b.updatedAt - a.updatedAt);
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
  let names: string[];
  try {
    names = readdirSync(sessionDir);
  } catch {
    return null;
  }
  const suffix = `_${sessionId}.jsonl`;
  const match = names.filter((name) => name.endsWith(suffix)).sort().at(-1);
  return match === undefined ? null : join(sessionDir, match);
}

/**
 * 按 runId、sessionId（subagent-<runId>）或保留的 .jsonl 会话路径定位运行与元数据。
 * 仅接受 subagent- 前缀的会话文件，避免把主会话或其他文件当成子代理恢复。
 */
export function findRunRecord(sessionDir: string, ref: string, cwd: string): FoundRun | null {
  const value = ref.trim();
  if (value === "") return null;
  const direct: string[] = [];
  if (safeRunId(value) && !value.endsWith(".jsonl")) {
    direct.push(value);
  }
  const sessionRunId = runIdFromSubagentSessionId(value);
  if (sessionRunId !== null && safeRunId(sessionRunId)) direct.push(sessionRunId);

  for (const runId of direct) {
    const record = readRunRecord(sessionDir, runId);
    if (!record) continue;
    let sessionFile = existsSync(record.sessionFile) ? record.sessionFile : findSessionFileBySessionId(sessionDir, record.sessionId);
    if (sessionFile === null) sessionFile = record.sessionFile;
    return { record, sessionFile };
  }

  if (value.endsWith(".jsonl") || value.includes("/") || value.includes("\\")) {
    const candidates = value.endsWith(".jsonl") && !value.includes("/") && !value.includes("\\")
      ? [resolve(cwd, value), resolve(sessionDir, value)]
      : [resolve(cwd, value)];
    for (const path of candidates) {
      if (!existsSync(path)) continue;
      const header = readSessionHeader(path);
      if (!header) continue;
      const runId = runIdFromSubagentSessionId(header.id);
      if (runId === null || !safeRunId(runId)) continue;
      const record = readRunRecord(sessionDir, runId);
      if (!record || record.sessionId !== header.id) continue;
      return { record, sessionFile: path };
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
  const reconciled: RunRecord[] = [];
  for (const record of listRunRecords(sessionDir)) {
    if (record.status !== "running" || activeRunIds.has(record.runId)) continue;
    const updated = staleStoppedRecord(record);
    try {
      writeRunRecord(sessionDir, updated);
      reconciled.push(updated);
    } catch {
      // 元数据写入失败时不阻断主会话启动。
    }
  }
  return reconciled;
}

/** 恢复时发给同一会话的继续指令：依靠会话历史保留上下文，区分已完成续跑与中断续跑。 */
export function buildResumePrompt(
  record: Pick<RunRecord, "runId" | "agent" | "task" | "attachedFiles" | "backend"> & { status?: SubagentStatus },
  instruction?: string,
): string {
  const extra = instruction?.trim() ?? "";
  // ACP 后端的恢复提示同样不带 attachedFiles，交给环境变量处理
  const attached = record.backend === "acp" ? [] : formatAttachedFilesBlock(record.attachedFiles ?? []);
  if (record.status === "completed") {
    return [
      `<subagent-resume run-id="${record.runId}" agent="${record.agent}">`,
      `原任务：${record.task}`,
      "",
      "上一次任务已经完成，现在基于当前会话已保留的上下文、工作目录与已有改动继续处理后续要求。请直接延续已有上下文完成下面的后续要求，不要重复已经完成的工作，最后给出完整结果。",
      ...(extra === "" ? [] : ["", `后续要求：${extra}`]),
      ...(attached.length === 0 ? [] : ["", ...attached]),
      "</subagent-resume>",
    ].join("\n");
  }
  return [
    `<subagent-resume run-id="${record.runId}" agent="${record.agent}">`,
    `原任务：${record.task}`,
    "",
    "这是对上一次中断运行的继续。请先依据会话中已有的消息与工具结果确认已经完成了哪些步骤，保留已有上下文、工作目录与已完成的改动，不要重复已经完成的步骤；直接从上次停下的位置继续完成剩余工作，最后给出完整结果。",
    ...(extra === "" ? [] : ["", `补充要求：${extra}`]),
    ...(attached.length === 0 ? [] : ["", ...attached]),
    "</subagent-resume>",
  ].join("\n");
}

/** ACP 无法恢复原会话（agent 不支持 session/load 与 session/resume）时的新会话继续指令。 */
export function buildAcpFreshResumePrompt(
  record: Pick<RunRecord, "runId" | "agent" | "task"> & { status?: SubagentStatus; artifactPath?: string },
  instruction?: string,
  fallbackReason?: string,
): string {
  const extra = instruction?.trim() ?? "";
  const reason = fallbackReason?.trim() ?? "";
  if (record.status === "completed") {
    const artifact = record.artifactPath?.trim() ?? "";
    return [
      `<subagent-resume run-id="${record.runId}" agent="${record.agent}" fallback="fresh-session">`,
      `原任务：${record.task}`,
      "",
      "上一次任务已经完成，但原 ACP 会话无法恢复（当前 ACP agent 不支持 session/load 或 session/resume、恢复请求失败，或上次运行尚未建立会话），已在同一工作目录新建 ACP 会话。请先检查磁盘上已有的改动与上下文文件，不要重复已经完成的工作；基于已有成果继续完成下面的后续要求并给出完整结果。",
      ...(artifact === "" ? [] : ["", `上次运行产物：${artifact}`]),
      ...(reason === "" ? [] : ["", `上次恢复失败原因：${reason}`]),
      ...(extra === "" ? [] : ["", `后续要求：${extra}`]),
      "</subagent-resume>",
    ].join("\n");
  }
  return [
    `<subagent-resume run-id="${record.runId}" agent="${record.agent}" fallback="fresh-session">`,
    `原任务：${record.task}`,
    "",
    "原 ACP 会话无法恢复（当前 ACP agent 不支持 session/load 或 session/resume、恢复请求失败，或上次运行尚未建立会话），已在同一工作目录新建 ACP 会话。请先检查磁盘上已完成的改动与上下文文件，保留已有工作，不要重复已经完成的步骤；继续完成原任务并给出完整结果。",
    ...(reason === "" ? [] : ["", `上次恢复失败原因：${reason}`]),
    ...(extra === "" ? [] : ["", `补充要求：${extra}`]),
    "</subagent-resume>",
  ].join("\n");
}

/** 用于测试：验证文件头是否属于子代理会话。 */
export function isSubagentSessionFile(path: string): boolean {
  const header = readSessionHeader(path);
  return header !== null && runIdFromSubagentSessionId(header.id) !== null;
}
