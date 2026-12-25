import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  BEARBOT_WORKFLOW_REGISTER_METHOD_EVENT,
  BEARBOT_WORKFLOW_SUBMIT_EVENT,
  useBearbot,
  type WorkflowSandboxMethodRegisterEvent,
  type WorkflowSubmitEvent,
  type WorkflowSubmitHandle,
  type WorkflowSubmitRequest,
  type WorkflowSubmitResult,
} from "../../sdk/index.ts";
import { useAdminNotifyRuntime } from "../shared/admin-notify-bridge.ts";
import { BEARBOT_BEFORE_APPLY_EVENT, type BeforeApplyEvent } from "../shared/apply-guard.ts";
import { resolveAgentSocket } from "../shared/daemon-socket.ts";
import {
  createDiagnosticThrottle,
  errorDetail,
  errorMessage,
  parsePositiveInt,
  resolveNotificationOrigin,
  toolResult,
} from "../shared/runtime-utils.ts";
import { useSubagentRuntime, type SubagentRuntimeContext } from "../shared/subagent-bridge.ts";
import { isSubagentSessionId } from "../shared/subagent-session.ts";
import {
  buildAskCard,
  buildCancelledAskRecord,
  buildSettledAskCard,
  buildTimeoutAskRecord,
  formatAskOutcomeText,
  formatAskPromptText,
  formatAskRemaining,
  MAX_ASK_HISTORY,
  parseAskActionValue,
  platformOfTarget,
  resolveAskReply,
  resolveUiBaseUrl,
  WORKFLOW_ASK_ACTION_ID,
  workflowUiUrl,
  type AskReplyInput,
} from "./src/ask.ts";
import { WorkflowCommandClient, type WorkflowDaemonCommand, type WorkflowDaemonCommandResult } from "./src/commands.ts";
import { formatCustomMethodsPromptSection, WorkflowCustomMethodRegistry } from "./src/custom-methods.ts";
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_SUBAGENTS,
  formatWorkflowCompletionPrompt,
  formatWorkflowTimeout,
  HARD_MAX_SUBAGENTS,
  resolveWorkflowTimeoutMs,
  WORKFLOW_NOTIFY_ORIGIN_ENV,
  WorkflowRun,
  type WorkflowAskCreatedInfo,
  type WorkflowAskSettledInfo,
  type WorkflowCompletion,
} from "./src/engine.ts";
import { WorkflowReporter } from "./src/report.ts";
import { validateWorkflowScript } from "./src/sandbox.ts";
import {
  formatPhaseSubagentLine,
  isResumableWorkflowStatus,
  listWaitingWorkflows,
  listWorkflowRecords,
  readWorkflowRecord,
  reconcileStaleWorkflows,
  staleCancelledWorkflow,
  workflowArtifactRelativePath,
  workflowStatusLabel,
  workflowStoreDir,
  writeWorkflowArtifact,
  writeWorkflowRecord,
  type WorkflowAskRecord,
  type WorkflowAskSentCard,
  type WorkflowPendingAsk,
  type WorkflowRecord,
  type WorkflowRole,
} from "./src/store.ts";

const EXTENSION_NAME = "bearbot-workflow";
const DEFAULT_MAX_WORKFLOWS = 4;
const HARD_MAX_WORKFLOWS = 16;
const MAX_WORKFLOW_NAME_LENGTH = 80;
const MAX_WORKFLOWS_ENV = "BEARBOT_WORKFLOW_MAX_RUNS";
const DIAGNOSTIC_THROTTLE_MS = 60_000;

const toSubmitResult = (c: WorkflowCompletion): WorkflowSubmitResult => ({
  workflowId: c.workflowId,
  status: c.status,
  ...(c.result === undefined ? {} : { result: c.result }),
  ...(c.error === undefined ? {} : { error: c.error }),
  ...(c.abortedBy === undefined ? {} : { abortedBy: c.abortedBy }),
  artifactPath: c.artifactPath,
  resumable: c.resumable,
  subagentCount: c.subagentCount,
  turns: c.turns,
  toolCalls: c.toolCalls,
  totalTokens: c.totalTokens,
});

const resolveMaxWorkflows = (): number =>
  Math.min(parsePositiveInt(process.env[MAX_WORKFLOWS_ENV]) ?? DEFAULT_MAX_WORKFLOWS, HARD_MAX_WORKFLOWS);

const formatWorkflowLine = (rec: WorkflowRecord): string => {
  const completedPhases = rec.phases.filter((p) => p.status === "completed").length;
  const activePhase = rec.phases.find((p) => p.status === "running");
  const phaseSummary = activePhase
    ? `当前阶段：${activePhase.name}（已完成 ${completedPhases}/${rec.phases.length}）`
    : `阶段：${completedPhases}/${rec.phases.length}`;
  const askSuffix = rec.status === "waiting" && rec.pendingAsk
    ? `；待答复(${rec.pendingAsk.askId})：${rec.pendingAsk.question.slice(0, 60)}${rec.pendingAsk.question.length > 60 ? "…" : ""}`
    : "";
  const resumeSuffix = rec.resumeCount > 0 ? `，已恢复 ${rec.resumeCount} 次` : "";
  const resumable = isResumableWorkflowStatus(rec.status) ? "，可恢复" : "";
  return `- ${rec.workflowId}（${rec.name}）：${workflowStatusLabel(rec.status)}；${phaseSummary}；子代理 ${rec.subagentCount} 次${askSuffix}${resumeSuffix}${resumable}`;
};

const formatWorkflowDetail = (rec: WorkflowRecord, uiBaseUrl = ""): string => {
  const uiUrl = workflowUiUrl(uiBaseUrl, rec.workflowId);
  const lines: string[] = [
    `工作流：${rec.name}（${rec.workflowId}）`,
    `状态：${workflowStatusLabel(rec.status)}${isResumableWorkflowStatus(rec.status) ? "（可用 workflow_resume 恢复）" : ""}`,
    ...(rec.model ? [`默认模型：${rec.model}`] : []),
    `来源：${rec.origin || "—"}`,
    `工作目录：${rec.cwd || "—"}`,
    `统计：${rec.phases.length} 个阶段，${rec.subagentCount}/${rec.maxSubagents} 次子代理，${rec.turns} 轮，${rec.toolCalls} 次工具调用，${rec.totalTokens} tokens`,
    `超时：${formatWorkflowTimeout(rec.timeoutMs)}（${rec.timeoutMs}ms），并发上限：${rec.maxConcurrency}，恢复次数：${rec.resumeCount}`,
    ...(rec.memoryStores && rec.memoryStores.length > 0 ? [`共享记忆存储：${rec.memoryStores.join(", ")}`] : []),
    ...(rec.artifactPath ? [`产物：${rec.artifactPath}`] : []),
    ...(uiUrl ? [`Web UI：${uiUrl}`] : []),
    ...(rec.abortedBy ? [`子代理主动中止：${rec.abortedBy.agent}（${rec.abortedBy.runId}，阶段：${rec.abortedBy.phase}）— ${rec.abortedBy.reason}`] : []),
    ...(rec.error ? [`错误：${rec.error}`] : []),
    "",
  ];
  if (rec.status === "waiting" && rec.pendingAsk) {
    const p = rec.pendingAsk;
    const remaining = formatAskRemaining(p.expiresAt);
    lines.push(
      `当前等待主管答复（askId：${p.askId}${p.phase ? `，阶段：${p.phase}` : ""}）：`,
      `- 问题：${p.question}`,
      ...(p.context ? [`- 上下文：${p.context}`] : []),
      ...(p.options.length > 0
        ? [
            "- 选项：",
            ...p.options.map((opt, idx) => `  ${idx + 1}. ${opt.label}（id: ${opt.id}）${opt.description ? ` — ${opt.description}` : ""}`),
          ]
        : []),
      `- 自由文本：${p.allowFreeText ? "允许" : "仅限预设选项"}；超时策略：${p.onTimeout}${remaining ? `（${remaining}）` : ""}`,
      `- 可用 workflow_reply（workflowId: "${rec.workflowId}", askId: "${p.askId}"）或在 Web UI 提交答复。`,
      "",
    );
  }
  if (rec.phases.length === 0) {
    lines.push("阶段：尚未进入任何阶段");
  } else {
    lines.push("阶段明细：");
    for (const p of rec.phases) {
      lines.push(`- ${p.index + 1}. ${p.name}（${p.key}）：${workflowStatusLabel(p.status)}`);
      for (const sa of p.subagents) lines.push(formatPhaseSubagentLine(sa, false));
      if (p.error) lines.push(`  - 错误：${p.error}`);
    }
  }
  if (rec.asks && rec.asks.length > 0) {
    lines.push("", `历史提问记录（共 ${rec.asks.length} 条）：`);
    for (const item of rec.asks.slice(-10)) {
      const answerPart = item.selectedOption
        ? `${item.selectedOption.label}${item.note ? `（补充：${item.note}）` : ""}`
        : (item.answer ?? "（无）");
      lines.push(`- ${item.askId}${item.phase ? ` [${item.phase}]` : ""}（${item.status}${item.source ? `/${item.source}` : ""}）：${item.question} → ${answerPart}`);
    }
  }
  if (rec.logs.length > 0) {
    lines.push("", "最近日志（最多 15 条）：", ...rec.logs.slice(-15).map((entry) =>
      `- [${entry.level}]${entry.phase ? ` [${entry.phase}]` : ""} ${entry.message}`,
    ));
  }
  return lines.join("\n");
};

const WORKFLOW_SCRIPT_DOC = [
  "在隔离 QuickJS WASM 沙箱中后台异步执行一段 JavaScript 编排多个阶段与后台子代理，立即返回 workflowId，不阻塞当前回合。",
  "脚本按异步函数体执行，支持顶层 await 与 return（返回值须可 JSON 序列化）。",
  "注入全局只读对象 wf：",
  "- wf.id / wf.name / wf.input / wf.model / wf.agents() / wf.parseJson(text) / wf.truncate(text, maxChars) / wf.readArtifact(path, {offset?, maxBytes?}) / wf.sleep(ms) / wf.log(msg, data?)",
  "- wf.ask({ question, options?, context?, allowFreeText?, timeoutMs?, onTimeout?, defaultAnswer?, key?, wakeSupervisor? })：向主管（管理员）主动提问并挂起等待答复，工作流进入 waiting 状态（不新建阶段、等待时间计入运行时间、保留已启动子代理与阶段检查点）；答复后返回 { askId, answered, timedOut, answer, selectedOption?, note?, answeredBy?, source, answeredAt }。",
  "- wf.memory：默认纯文本共享记忆存储（名称 \"default\"，持久化并随 workflow_resume 保留），支持 name / read() / append(text) / write(text) / clear() / use(storeName) / store(storeName) / stores()；可通过 use(name) 切换默认存储以隔离上下文。",
  "- wf.phase(name, [options], async (p) => { ... })：划分有序阶段并自动保存阶段检查点；禁止嵌套阶段，所有子代理派发必须在阶段内执行。options 支持 { timeoutMs?, maxSubagents?, memoryStore? }。",
  "- 阶段对象 p：p.name / p.key / p.index / p.previousRuns（恢复时包含上次该阶段子代理快照）/ p.memory（本阶段绑定的共享记忆句柄）；",
  "  p.ask(request) 在当前阶段内向主管提问并等待答复（同 wf.ask，自动关联当前阶段并遵循阶段超时）；",
  "  p.spawn({ agent, task, label?, model?, timeoutMs?, extraTools?, memoryStore?, allowFailure? }) 等待单个子代理返回 { ok, runId, agent, label, model, status, summary, summaryTruncated, error, artifactPath, resumable, turns, toolCalls, totalTokens, resumeCount }；",
  "  p.start(spec) 非阻塞启动并返回句柄 { runId, agent, label, model, wait(), steer(msg), stop(reason?) }；",
  "  p.spawnAll(specs, { concurrency?, failFast? }) 按并发度批量派发并等待；",
  "  p.resume(runId, promptOrOpts?) 阻塞恢复指定子代理（支持传提示词字符串或 { instruction?, model?, timeoutMs?, allowFailure? }，可恢复本工作流或其他已结束/停止的子代理，自动继承当前阶段共享记忆）；",
  "  p.startResume(runId, promptOrOpts?) 非阻塞恢复指定子代理并返回句柄 { runId, agent, label, model, wait(), steer(msg), stop(reason?) }；",
  "  p.log(msg, data?)。",
  "工作流派发与恢复的子代理（pi 与 ACP 后端）均自动获得 workflow_memory_read、workflow_memory_write（仅访问宿主绑定的单个共享记忆存储）与 workflow_abort（遇到阻塞性异常时中止整个工作流并向主管反馈）。",
  "模型优先级（pi 后端）：单次 spec/resume 的 model > workflow_run 的默认 model > 子代理定义 model > 主会话当前模型；ACP 子代理忽略工作流默认 model，单次显式传 model 会报错。",
  "工作流结束后将完整报告写入 <workspace>/workflow-out/<workflowId>.md 并通过完成通知唤醒主会话。",
].join("\n");

interface DetachedWaitingEntry {
  record: WorkflowRecord;
  pending: WorkflowPendingAsk;
  timer: NodeJS.Timeout | null;
}

class WorkflowReplyHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * bearbot-workflow (DESIGN 7.13)：原生 JavaScript 多阶段子代理编排工作流扩展。
 */
export default function bearbotWorkflow(pi: ExtensionAPI): void {
  const trial = process.env.BEARBOT_TRIAL === "1";
  const bearbot = useBearbot(pi, { name: EXTENSION_NAME });
  const subagentBridge = useSubagentRuntime(pi, { name: EXTENSION_NAME });
  const adminNotifyBridge = useAdminNotifyRuntime(pi, { name: EXTENSION_NAME });
  const socketPath = resolveAgentSocket();
  const reporter = new WorkflowReporter(socketPath, trial);
  const workflowSkillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "bearbot-workflow");
  const maxWorkflows = resolveMaxWorkflows();
  const running = new Map<string, WorkflowRun>();
  const detachedWaiting = new Map<string, DetachedWaitingEntry>();
  const customMethods = new WorkflowCustomMethodRegistry();
  let pendingSubmits = 0;
  let sessionCtx: ExtensionContext | null = null;
  let sessionClosed = false;
  let lastOrigin: string | null = null;
  let currentTurnRole: WorkflowRole = "member";

  pi.on("resources_discover", () => (existsSync(workflowSkillDir) ? { skillPaths: [workflowSkillDir] } : undefined));

  const reportDiagnostic = createDiagnosticThrottle(bearbot, EXTENSION_NAME, DIAGNOSTIC_THROTTLE_MS);
  const uiBaseUrl = (): string => resolveUiBaseUrl();
  const agentDir = (): string => process.env.PI_CODING_AGENT_DIR ?? "";
  const workspaceDirOf = (ctx: SubagentRuntimeContext): string => {
    try { return bearbot.workspace.dir; } catch { return process.env.BEARBOT_WORKSPACE_DIR ?? ctx.cwd; }
  };
  const storeDirOf = (cwd: string): string => workflowStoreDir(agentDir(), cwd);
  const notifyOrigin = (runOrigin?: string | null, turnOrigin?: string | null): string =>
    resolveNotificationOrigin(runOrigin, turnOrigin, process.env[WORKFLOW_NOTIFY_ORIGIN_ENV]);

  const activeCount = (): number => running.size + detachedWaiting.size + pendingSubmits;

  bearbot.onTurnStart((turn) => {
    if (turn.origin !== "") lastOrigin = turn.origin;
    currentTurnRole = turn.role === "admin" ? "admin" : "member";
  });
  bearbot.onTurnEnd(() => { currentTurnRole = "member"; });

  const resolveAdminTargets = async (): Promise<string[]> => {
    try {
      const api = adminNotifyBridge.getRuntime();
      return api ? await api.resolveAdminTargets() : [];
    } catch {
      return [];
    }
  };

  const handleAskCreated = (info: WorkflowAskCreatedInfo): void => {
    if (trial || sessionClosed) return;
    void (async () => {
      const uiUrl = uiBaseUrl();
      const card = buildAskCard({
        workflowId: info.workflowId,
        workflowName: info.name,
        pending: info.pending,
        uiBaseUrl: uiUrl,
      });

      let targets: string[] = [];
      if (info.role === "admin") {
        const directOrigin = notifyOrigin(info.origin);
        targets = directOrigin !== "" ? [directOrigin] : await resolveAdminTargets();
      } else {
        // 非 admin 回合或程序化提交：仅向管理员通知会话串推送提问，不向普通成员所在会话发送。
        targets = await resolveAdminTargets();
      }

      const sentCards: WorkflowAskSentCard[] = [];
      for (const target of targets) {
        try {
          const res = await bearbot.post(target, { card });
          if (!res.held) {
            sentCards.push({ target, ref: res.ref, ...(platformOfTarget(target) ? { platform: platformOfTarget(target) } : {}) });
          }
        } catch (error) {
          reportDiagnostic(
            `工作流 ${info.workflowId} 发送提问卡片到 ${target} 失败（askId：${info.pending.askId}）`,
            errorDetail(error),
          );
        }
      }
      if (sentCards.length > 0) {
        running.get(info.workflowId)?.attachSentCards(info.pending.askId, sentCards);
      }

      // 仅 admin 角色发起的工作流允许在显式要求或无可用聊天卡片目标时唤醒主会话，防止非 admin 工作流提权。
      if (info.role === "admin") {
        const promptOrigin = notifyOrigin(info.origin) || targets[0] || "";
        if ((info.wakeSupervisor || sentCards.length === 0) && promptOrigin !== "") {
          const text = formatAskPromptText({
            workflowId: info.workflowId,
            workflowName: info.name,
            pending: info.pending,
            uiBaseUrl: uiUrl,
          });
          await bearbot.prompt({ role: "admin", origin: promptOrigin, text }).catch((error: unknown) => {
            reportDiagnostic(
              `工作流 ${info.workflowId} 发送提问唤醒回合失败（askId：${info.pending.askId}）`,
              errorDetail(error),
            );
          });
        }
      }
    })();
  };

  const handleAskSettled = (info: WorkflowAskSettledInfo): void => {
    if (trial || sessionClosed) return;
    const cards = info.pending.sentCards;
    if (!cards || cards.length === 0) return;
    const outcomeText = formatAskOutcomeText(info.record);
    const settledCard = buildSettledAskCard({
      workflowId: info.workflowId,
      workflowName: info.name,
      pending: info.pending,
      outcomeText,
      uiBaseUrl: uiBaseUrl(),
    });
    void (async () => {
      for (const sent of cards) {
        try {
          const platform = sent.platform ?? platformOfTarget(sent.target);
          if (platform === "qq") {
            await bearbot.post(sent.target, {
              markdown: `工作流 ${info.name}（${info.workflowId}）提问 ${info.pending.askId}：${outcomeText}`,
            });
          } else {
            await bearbot.edit(sent.ref, { card: settledCard });
          }
        } catch {
          /* 卡片更新失败不影响工作流继续执行 */
        }
      }
    })();
  };

  const effectiveWaitingDeadline = (rec: WorkflowRecord, pending: WorkflowPendingAsk): { deadline: number; workflowExpiredFirst: boolean } => {
    const workflowDeadline = rec.startedAt + rec.timeoutMs;
    if (pending.expiresAt !== undefined && pending.expiresAt < workflowDeadline) {
      return { deadline: pending.expiresAt, workflowExpiredFirst: false };
    }
    return { deadline: workflowDeadline, workflowExpiredFirst: true };
  };

  const publishRestoredWaitingSnapshot = (rec: WorkflowRecord, pending: WorkflowPendingAsk): void => {
    const now = Date.now();
    reporter.publish({
      workflowId: rec.workflowId,
      ts: rec.startedAt || now,
      kind: rec.resumeCount > 0 ? "resumed" : "started",
      name: rec.name,
      origin: rec.origin,
      ...(rec.model ? { model: rec.model } : {}),
      script: rec.script,
      timeoutMs: rec.timeoutMs,
      maxSubagents: rec.maxSubagents,
      artifactPath: rec.artifactPath ?? workflowArtifactRelativePath(rec.workflowId),
      ...(rec.resumeCount > 0 ? { resumeCount: rec.resumeCount } : {}),
      subagentCount: rec.subagentCount,
      turns: rec.turns,
      toolCalls: rec.toolCalls,
      totalTokens: rec.totalTokens,
    });
    for (const phase of rec.phases) {
      reporter.publish({
        workflowId: rec.workflowId,
        ts: phase.startedAt || now,
        kind: "phase_started",
        phase: phase.name,
        phaseKey: phase.key,
        phaseIndex: phase.index,
        phaseStatus: "running",
      });
      for (const sa of phase.subagents) {
        reporter.publish({
          workflowId: rec.workflowId,
          ts: sa.endedAt ?? sa.startedAt ?? now,
          kind: "subagent_linked",
          phase: phase.name,
          phaseKey: phase.key,
          phaseIndex: phase.index,
          runId: sa.runId,
          agent: sa.agent,
          ...(sa.label ? { label: sa.label } : {}),
          subagentStatus: sa.status,
          ...(sa.artifactPath ? { artifactPath: sa.artifactPath } : {}),
          ...(sa.error ? { error: sa.error } : {}),
        });
      }
      if (phase.status === "completed") {
        reporter.publish({
          workflowId: rec.workflowId,
          ts: phase.endedAt ?? now,
          kind: "phase_completed",
          phase: phase.name,
          phaseKey: phase.key,
          phaseIndex: phase.index,
          phaseStatus: "completed",
        });
      }
    }
    reporter.publish({
      workflowId: rec.workflowId,
      ts: pending.askedAt || now,
      kind: "ask_created",
      ...(pending.phase ? { phase: pending.phase } : {}),
      ...(pending.phaseKey ? { phaseKey: pending.phaseKey } : {}),
      askId: pending.askId,
      askKey: pending.askKey,
      question: pending.question,
      options: pending.options,
      ...(pending.context ? { context: pending.context } : {}),
      allowFreeText: pending.allowFreeText,
      askedAt: pending.askedAt,
      ...(pending.expiresAt === undefined ? {} : { expiresAt: pending.expiresAt }),
      subagentCount: rec.subagentCount,
      turns: rec.turns,
      toolCalls: rec.toolCalls,
      totalTokens: rec.totalTokens,
    });
  };

  const clearDetachedWaiting = (workflowId: string): DetachedWaitingEntry | null => {
    const entry = detachedWaiting.get(workflowId);
    if (!entry) return null;
    if (entry.timer) clearTimeout(entry.timer);
    detachedWaiting.delete(workflowId);
    return entry;
  };

  const finalizeDetachedWaiting = (
    rec: WorkflowRecord,
    pending: WorkflowPendingAsk,
    askRec: WorkflowAskRecord,
    finalStatus: "failed" | "timed_out" | "cancelled",
    errorText: string,
    notify: boolean,
  ): void => {
    const now = Date.now();
    const cwd = rec.cwd || sessionCtx?.cwd || process.env.BEARBOT_WORKSPACE_DIR || process.cwd();
    const workspaceDir = sessionCtx ? workspaceDirOf(sessionCtx) : (process.env.BEARBOT_WORKSPACE_DIR ?? cwd);
    const storeDir = storeDirOf(cwd);
    const nextAsks = [...(rec.asks ?? []), askRec].slice(-MAX_ASK_HISTORY);
    const finalPhases = rec.phases.map((p) =>
      p.status === "running"
        ? {
            ...p,
            status: finalStatus,
            endedAt: now,
            error: errorText,
            subagents: p.subagents.map((sa) =>
              sa.status === "running" ? { ...sa, status: "stopped" as const, endedAt: now, resumable: true } : sa,
            ),
          }
        : p,
    );
    const finalized: WorkflowRecord = {
      ...rec,
      status: finalStatus,
      updatedAt: now,
      endedAt: now,
      error: errorText,
      pendingAsk: undefined,
      asks: nextAsks,
      phases: finalPhases,
    };
    const artifact = writeWorkflowArtifact(workspaceDir, finalized);
    const persisted: WorkflowRecord = { ...finalized, artifactPath: artifact ?? undefined };
    try { writeWorkflowRecord(storeDir, persisted); } catch { /* 落盘失败不影响事件上报 */ }

    reporter.publish({
      workflowId: rec.workflowId,
      ts: now,
      kind: "ask_resolved",
      ...(pending.phase ? { phase: pending.phase } : {}),
      ...(pending.phaseKey ? { phaseKey: pending.phaseKey } : {}),
      askId: askRec.askId,
      askKey: askRec.askKey,
      question: askRec.question,
      askStatus: askRec.status,
      ...(askRec.answer === undefined ? {} : { answer: askRec.answer }),
      ...(askRec.selectedOption ? { selectedOption: askRec.selectedOption } : {}),
      ...(askRec.note ? { note: askRec.note } : {}),
      ...(askRec.answeredBy ? { answeredBy: askRec.answeredBy } : {}),
      ...(askRec.source ? { answerSource: askRec.source } : {}),
      subagentCount: persisted.subagentCount,
      turns: persisted.turns,
      toolCalls: persisted.toolCalls,
      totalTokens: persisted.totalTokens,
    });
    reporter.publish({
      workflowId: rec.workflowId,
      ts: now,
      kind: finalStatus,
      name: rec.name,
      origin: rec.origin,
      ...(artifact ? { artifactPath: artifact } : {}),
      ...(rec.resumeCount > 0 ? { resumeCount: rec.resumeCount } : {}),
      resumable: true,
      timeoutMs: rec.timeoutMs,
      error: errorText,
      subagentCount: persisted.subagentCount,
      turns: persisted.turns,
      toolCalls: persisted.toolCalls,
      totalTokens: persisted.totalTokens,
    });
    handleAskSettled({
      workflowId: rec.workflowId,
      name: rec.name,
      origin: rec.origin,
      role: rec.role ?? "member",
      pending,
      record: askRec,
    });
    if (notify) {
      notifyCompletion({
        workflowId: persisted.workflowId,
        name: persisted.name,
        origin: persisted.origin,
        role: persisted.role ?? "member",
        status: finalStatus,
        phases: persisted.phases,
        subagentCount: persisted.subagentCount,
        turns: persisted.turns,
        toolCalls: persisted.toolCalls,
        totalTokens: persisted.totalTokens,
        resumeCount: persisted.resumeCount,
        resumable: true,
        artifactPath: artifact ?? "",
        error: errorText,
      });
    }
  };

  const resumeDetachedWaitingWorkflow = (updatedRec: WorkflowRecord, pending: WorkflowPendingAsk, askRec: WorkflowAskRecord): void => {
    if (sessionClosed || !sessionCtx) {
      throw new WorkflowReplyHttpError(503, "agent 会话尚未就绪，请稍后重试");
    }
    const cwd = updatedRec.cwd || sessionCtx.cwd;
    if (!existsSync(cwd)) {
      throw new WorkflowReplyHttpError(409, `工作流原工作目录不存在，无法继续执行：${cwd}`);
    }
    const storeDir = storeDirOf(cwd);
    const runtime = subagentBridge.getRuntime();
    reporter.publish({
      workflowId: updatedRec.workflowId,
      ts: Date.now(),
      kind: "ask_resolved",
      ...(pending.phase ? { phase: pending.phase } : {}),
      ...(pending.phaseKey ? { phaseKey: pending.phaseKey } : {}),
      askId: askRec.askId,
      askKey: askRec.askKey,
      question: askRec.question,
      askStatus: askRec.status,
      ...(askRec.answer === undefined ? {} : { answer: askRec.answer }),
      ...(askRec.selectedOption ? { selectedOption: askRec.selectedOption } : {}),
      ...(askRec.note ? { note: askRec.note } : {}),
      ...(askRec.answeredBy ? { answeredBy: askRec.answeredBy } : {}),
      ...(askRec.source ? { answerSource: askRec.source } : {}),
      subagentCount: updatedRec.subagentCount,
      turns: updatedRec.turns,
      toolCalls: updatedRec.toolCalls,
      totalTokens: updatedRec.totalTokens,
    });
    handleAskSettled({
      workflowId: updatedRec.workflowId,
      name: updatedRec.name,
      origin: updatedRec.origin,
      role: updatedRec.role ?? "member",
      pending,
      record: askRec,
    });
    const nextRun = new WorkflowRun({
      name: updatedRec.name,
      script: updatedRec.script,
      input: updatedRec.input,
      ...(updatedRec.model === undefined ? {} : { model: updatedRec.model }),
      origin: updatedRec.origin,
      role: updatedRec.role ?? "member",
      cwd,
      workspaceDir: workspaceDirOf(sessionCtx),
      storeDir,
      ctx: sessionCtx,
      scopeFactory: (workflowId, seedRunIds) => runtime.createScope(workflowId, seedRunIds),
      reporter,
      onComplete: notifyCompletion,
      onSettled: (settledId) => { running.delete(settledId); },
      onAskCreated: handleAskCreated,
      onAskSettled: handleAskSettled,
      timeoutMs: updatedRec.timeoutMs,
      maxSubagents: updatedRec.maxSubagents,
      maxConcurrency: Math.min(updatedRec.maxConcurrency, runtime.maxConcurrent),
      resumeRecord: updatedRec,
      resumeFromWaiting: true,
      customMethods: customMethods.snapshot(),
    });
    running.set(nextRun.workflowId, nextRun);
    void nextRun.start();
  };

  const settleDetachedWaitingTimeout = (workflowId: string): void => {
    const entry = clearDetachedWaiting(workflowId);
    if (!entry) return;
    const { record: rec, pending } = entry;
    const now = Date.now();
    const { workflowExpiredFirst } = effectiveWaitingDeadline(rec, pending);
    const askRec = buildTimeoutAskRecord(pending, now);
    if (workflowExpiredFirst && now >= rec.startedAt + rec.timeoutMs) {
      finalizeDetachedWaiting(
        rec,
        pending,
        askRec,
        "timed_out",
        `工作流超过 ${formatWorkflowTimeout(rec.timeoutMs)}（${rec.timeoutMs}ms）未完成`,
        true,
      );
      return;
    }
    if (pending.onTimeout === "fail") {
      finalizeDetachedWaiting(
        rec,
        pending,
        askRec,
        "failed",
        `工作流提问 ${pending.askId} 等待答复超时未获回应`,
        true,
      );
      return;
    }
    const updatedRec: WorkflowRecord = {
      ...rec,
      status: "running",
      updatedAt: now,
      pendingAsk: undefined,
      asks: [...(rec.asks ?? []), askRec].slice(-MAX_ASK_HISTORY),
    };
    const storeDir = storeDirOf(rec.cwd || sessionCtx?.cwd || process.cwd());
    try { writeWorkflowRecord(storeDir, updatedRec); } catch { /* 忽略 */ }
    try {
      resumeDetachedWaitingWorkflow(updatedRec, pending, askRec);
    } catch (error) {
      finalizeDetachedWaiting(rec, pending, askRec, "failed", `提问超时后自动继续执行失败：${errorMessage(error)}`, true);
    }
  };

  const replyWorkflowAsk = (params: {
    workflowId: string;
    input: AskReplyInput;
    cwd?: string;
  }): { workflowId: string; workflowName: string; record: WorkflowAskRecord; pending: WorkflowPendingAsk } => {
    const id = params.workflowId.trim();
    if (id === "") throw new WorkflowReplyHttpError(400, "workflowId 不能为空");

    const activeRun = running.get(id);
    if (activeRun) {
      if (!activeRun.isWaiting()) {
        throw new WorkflowReplyHttpError(409, `工作流 ${id} 当前状态为 ${workflowStatusLabel(activeRun.snapshot().status)}，没有待答复的提问`);
      }
      try {
        const res = activeRun.replyAsk(params.input);
        return { workflowId: id, workflowName: activeRun.snapshot().name, record: res.record, pending: res.pending };
      } catch (error) {
        throw new WorkflowReplyHttpError(400, errorMessage(error));
      }
    }

    const entry = detachedWaiting.get(id);
    if (entry) {
      const { record: rec, pending } = entry;
      const now = Date.now();
      const { deadline } = effectiveWaitingDeadline(rec, pending);
      if (now >= deadline) {
        settleDetachedWaitingTimeout(id);
        throw new WorkflowReplyHttpError(409, `工作流 ${id} 的提问 ${pending.askId} 已超时收敛`);
      }
      let askRec: WorkflowAskRecord;
      try {
        askRec = resolveAskReply(pending, params.input, now);
      } catch (error) {
        throw new WorkflowReplyHttpError(400, errorMessage(error));
      }
      clearDetachedWaiting(id);
      const updatedRec: WorkflowRecord = {
        ...rec,
        status: "running",
        updatedAt: now,
        pendingAsk: undefined,
        asks: [...(rec.asks ?? []), askRec].slice(-MAX_ASK_HISTORY),
      };
      const storeDir = storeDirOf(rec.cwd || params.cwd || sessionCtx?.cwd || process.cwd());
      writeWorkflowRecord(storeDir, updatedRec);
      resumeDetachedWaitingWorkflow(updatedRec, pending, askRec);
      return { workflowId: id, workflowName: rec.name, record: askRec, pending };
    }

    const storeDir = storeDirOf(params.cwd || sessionCtx?.cwd || process.env.BEARBOT_WORKSPACE_DIR || process.cwd());
    const stored = readWorkflowRecord(storeDir, id);
    if (!stored) throw new WorkflowReplyHttpError(404, `找不到工作流：${id}`);
    throw new WorkflowReplyHttpError(409, `工作流 ${id} 当前状态为 ${workflowStatusLabel(stored.status)}，没有待答复的提问`);
  };

  const cancelWorkflowById = (workflowId: string, rawReason?: string): { workflowId: string; reason: string } => {
    const id = workflowId.trim();
    if (id === "") throw new WorkflowReplyHttpError(400, "workflowId 不能为空");
    const reason = rawReason?.trim() || "已手动取消工作流";
    const activeRun = running.get(id);
    if (activeRun) {
      activeRun.cancel(reason);
      return { workflowId: id, reason };
    }
    const entry = clearDetachedWaiting(id);
    if (entry) {
      const askRec = buildCancelledAskRecord(entry.pending);
      finalizeDetachedWaiting(entry.record, entry.pending, askRec, "cancelled", reason, false);
      return { workflowId: id, reason };
    }
    const storeDir = storeDirOf(sessionCtx?.cwd || process.env.BEARBOT_WORKSPACE_DIR || process.cwd());
    const stored = readWorkflowRecord(storeDir, id);
    if (!stored) throw new WorkflowReplyHttpError(404, `找不到工作流：${id}`);
    throw new WorkflowReplyHttpError(409, `工作流 ${id} 当前状态为 ${workflowStatusLabel(stored.status)}，无法取消`);
  };

  const findWaitingByAskId = (askId: string): { workflowId: string; pending: WorkflowPendingAsk } | null => {
    for (const run of running.values()) {
      const pending = run.pendingAsk();
      if (pending && pending.askId === askId) return { workflowId: run.workflowId, pending };
    }
    for (const [workflowId, entry] of detachedWaiting.entries()) {
      if (entry.pending.askId === askId) return { workflowId, pending: entry.pending };
    }
    return null;
  };

  const handleDaemonCommand = async (cmd: WorkflowDaemonCommand): Promise<WorkflowDaemonCommandResult> => {
    try {
      if (cmd.action === "reply") {
        const res = replyWorkflowAsk({
          workflowId: cmd.workflowId,
          input: {
            ...(cmd.askId ? { askId: cmd.askId } : {}),
            ...(cmd.option !== undefined ? { option: cmd.option } : {}),
            ...(cmd.answer !== undefined ? { answer: cmd.answer } : {}),
            ...(cmd.note !== undefined ? { note: cmd.note } : {}),
            answeredBy: cmd.answeredBy || "web-ui",
            source: "web_ui",
          },
        });
        return {
          ok: true,
          data: {
            workflowId: res.workflowId,
            askId: res.record.askId,
            answer: res.record.answer,
            ...(res.record.selectedOption ? { selectedOption: res.record.selectedOption } : {}),
          },
        };
      }
      if (cmd.action === "cancel") {
        const res = cancelWorkflowById(cmd.workflowId, cmd.reason);
        return { ok: true, data: res };
      }
      return { ok: false, status: 400, error: `不支持的工作流控制命令：${String(cmd.action)}` };
    } catch (error) {
      if (error instanceof WorkflowReplyHttpError) {
        return { ok: false, status: error.status, error: error.message };
      }
      return { ok: false, status: 400, error: errorMessage(error) };
    }
  };

  const commandClient = new WorkflowCommandClient(socketPath, trial, handleDaemonCommand);

  bearbot.onAction(async (event) => {
    if (trial || event.actionId !== WORKFLOW_ASK_ACTION_ID) return;
    const isAdmin = event.sender.role === "admin" || bearbot.isAdmin(event.sender.id);
    if (!isAdmin) {
      reportDiagnostic(`非管理员 ${event.sender.id} 尝试点击工作流提问按钮，已拒绝`);
      return;
    }
    const parsed = parseAskActionValue(event.value);
    if (!parsed) return;
    const found = findWaitingByAskId(parsed.askId);
    if (!found) return;
    const opt = found.pending.options[parsed.optionIndex];
    if (!opt) return;
    try {
      replyWorkflowAsk({
        workflowId: found.workflowId,
        input: {
          askId: found.pending.askId,
          option: opt.id,
          answeredBy: event.sender.id,
          source: "button",
        },
      });
    } catch (error) {
      reportDiagnostic(
        `处理工作流 ${found.workflowId} 按钮答复失败（askId：${parsed.askId}）`,
        errorDetail(error),
      );
    }
  });

  pi.on("before_agent_start", () => {
    if (trial || currentTurnRole !== "admin") return undefined;
    const items: Array<{ workflowId: string; name: string; pending: WorkflowPendingAsk }> = [];
    for (const run of running.values()) {
      const pending = run.pendingAsk();
      if (pending) items.push({ workflowId: run.workflowId, name: run.snapshot().name, pending });
    }
    for (const [workflowId, entry] of detachedWaiting.entries()) {
      items.push({ workflowId, name: entry.record.name, pending: entry.pending });
    }
    if (items.length === 0) return undefined;
    const lines = [
      "<workflow-pending-asks>",
      `当前有 ${items.length} 个后台工作流正在等待主管答复（如管理员在本轮聊天中直接回复了决策，请调用 workflow_reply 提交）：`,
      ...items.map(({ workflowId, name, pending }) => {
        const opts = pending.options.length > 0
          ? `；选项：${pending.options.map((o, i) => `${i + 1}.${o.label}(id:${o.id})`).join(" / ")}`
          : "";
        return `- ${workflowId}（${name}，askId: ${pending.askId}${pending.phase ? `，阶段: ${pending.phase}` : ""}）：${pending.question}${opts}`;
      }),
      "</workflow-pending-asks>",
    ];
    return {
      message: {
        customType: "bearbot-workflow-pending-asks",
        content: lines.join("\n"),
        display: false,
      },
    };
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (trial || isSubagentSessionId(ctx.sessionManager.getSessionId())) return undefined;
    const section = formatCustomMethodsPromptSection(customMethods.snapshot());
    if (section !== null) {
      event.systemPromptOptions.sections.workflow_custom_methods = section;
    }
    return undefined;
  });

  const notifyCompletion = (completion: WorkflowCompletion): void => {
    const origin = notifyOrigin(completion.origin);
    if (origin === "") {
      const artifact = completion.artifactPath === "" ? "" : `（产物：${completion.artifactPath}）`;
      reportDiagnostic(
        `工作流 ${completion.workflowId} 已结束（${workflowStatusLabel(completion.status)}），但没有可用的通知来源，结果保留在产物与 Web UI${artifact}`,
      );
      return;
    }
    const text = formatWorkflowCompletionPrompt(completion);
    void bearbot.prompt({ role: completion.role, origin, text }).catch((error: unknown) => {
      reportDiagnostic(
        `工作流完成通知发送失败（workflowId：${completion.workflowId}，产物：${completion.artifactPath || "无"}）`,
        errorDetail(error),
      );
    });
  };

  const assertCanMutate = (ctx: SubagentRuntimeContext, action: string): void => {
    if (trial) throw new Error(`试运行中不能${action}`);
    if (isSubagentSessionId(ctx.sessionManager.getSessionId())) throw new Error(`子代理会话不能${action}`);
  };

  const withValidatedSubmit = async <T>(script: string, action: string, create: () => T): Promise<T> => {
    pendingSubmits += 1;
    try {
      await validateWorkflowScript(script);
      if (sessionClosed) throw new Error(`bearbot-workflow 会话已关闭，无法${action}`);
      return create();
    } finally {
      pendingSubmits -= 1;
    }
  };

  const launchWorkflow = async (
    params: WorkflowSubmitRequest,
    opts: { ctx: SubagentRuntimeContext; origin: string; role: WorkflowRole; onComplete: ((completion: WorkflowCompletion) => void) | null },
  ): Promise<{
    run: WorkflowRun;
    done: Promise<WorkflowCompletion>;
    name: string;
    defaultModel?: string;
    timeoutMs: number;
    maxSubagents: number;
    maxConcurrency: number;
  }> => {
    assertCanMutate(opts.ctx, "启动工作流");
    if (sessionClosed) throw new Error("bearbot-workflow 会话已关闭，无法启动工作流");
    if (typeof params.name !== "string") throw new Error("name 必须是字符串");
    const name = params.name.trim();
    if (name === "") throw new Error("name 不能为空");
    if (name.length > MAX_WORKFLOW_NAME_LENGTH) throw new Error(`name 长度不能超过 ${MAX_WORKFLOW_NAME_LENGTH} 个字符`);
    if (typeof params.script !== "string" || params.script.trim() === "") throw new Error("script 必须是非空字符串");
    if (params.model !== undefined && (typeof params.model !== "string" || params.model.trim() === "")) {
      throw new Error("model 如果提供，必须是非空字符串");
    }
    if (activeCount() >= maxWorkflows) {
      throw new Error(`同时运行或等待中的工作流已达上限 ${maxWorkflows}，请等待已有工作流结束后再启动`);
    }

    return await withValidatedSubmit(params.script, "启动工作流", () => {
      const timeoutMs = resolveWorkflowTimeoutMs(params.timeoutMs);
      let maxSubagents = DEFAULT_MAX_SUBAGENTS;
      if (params.maxSubagents !== undefined) {
        const parsed = parsePositiveInt(params.maxSubagents);
        if (parsed === null || parsed > HARD_MAX_SUBAGENTS) {
          throw new Error(`maxSubagents 必须是 1 到 ${HARD_MAX_SUBAGENTS} 之间的正整数`);
        }
        maxSubagents = parsed;
      }
      const runtime = subagentBridge.getRuntime();
      const defaultModel = params.model !== undefined ? runtime.resolveModel(params.model.trim(), opts.ctx.modelRegistry) : undefined;
      let maxConcurrency = Math.min(DEFAULT_MAX_CONCURRENCY, runtime.maxConcurrent);
      if (params.maxConcurrency !== undefined) {
        const parsed = parsePositiveInt(params.maxConcurrency);
        if (parsed === null || parsed > runtime.maxConcurrent) {
          throw new Error(`maxConcurrency 必须是 1 到 ${runtime.maxConcurrent} 之间的正整数`);
        }
        maxConcurrency = parsed;
      }
      let cleanInput: unknown = undefined;
      if (params.input !== undefined) {
        try { cleanInput = JSON.parse(JSON.stringify(params.input)) as unknown; }
        catch (error) { throw new Error(`input 必须可 JSON 序列化：${errorMessage(error)}`); }
      }
      const run = new WorkflowRun({
        name,
        script: params.script,
        input: cleanInput,
        ...(defaultModel === undefined ? {} : { model: defaultModel }),
        origin: opts.origin,
        role: opts.role,
        cwd: opts.ctx.cwd,
        workspaceDir: workspaceDirOf(opts.ctx),
        storeDir: storeDirOf(opts.ctx.cwd),
        ctx: opts.ctx,
        scopeFactory: (workflowId, seedRunIds) => runtime.createScope(workflowId, seedRunIds),
        reporter,
        onComplete: opts.onComplete,
        onSettled: (id) => { running.delete(id); },
        onAskCreated: handleAskCreated,
        onAskSettled: handleAskSettled,
        timeoutMs,
        maxSubagents,
        maxConcurrency,
        customMethods: customMethods.snapshot(),
      });
      running.set(run.workflowId, run);
      const done = run.start();
      return { run, done, name, ...(defaultModel === undefined ? {} : { defaultModel }), timeoutMs, maxSubagents, maxConcurrency };
    });
  };

  pi.events.on(BEARBOT_WORKFLOW_REGISTER_METHOD_EVENT, (raw: unknown) => {
    const ev = raw as Partial<WorkflowSandboxMethodRegisterEvent> | null | undefined;
    if (!ev || typeof ev !== "object" || typeof ev.accept !== "function" || typeof ev.reject !== "function") {
      reportDiagnostic("收到格式不正确的 bearbot-workflow:register-method 请求");
      return;
    }
    if (ev.apiVersion !== 1) {
      ev.reject(new Error(`bearbot-workflow:register-method 不支持的 API 版本：${String(ev.apiVersion)}（支持 1）`));
      return;
    }
    try {
      ev.accept(customMethods.register(ev.definition));
    } catch (error) {
      ev.reject(error instanceof Error ? error : new Error(errorMessage(error)));
    }
  });

  pi.events.on(BEARBOT_WORKFLOW_SUBMIT_EVENT, (raw: unknown) => {
    const ev = raw as Partial<WorkflowSubmitEvent> | null | undefined;
    if (!ev || typeof ev !== "object" || typeof ev.accept !== "function") {
      reportDiagnostic("收到格式不正确的 bearbot-workflow:submit 请求");
      return;
    }
    if (ev.apiVersion !== 1) {
      ev.accept(Promise.reject(new Error(`bearbot-workflow:submit 不支持的 API 版本：${String(ev.apiVersion)}（支持 1）`)));
      return;
    }
    ev.accept((async (): Promise<WorkflowSubmitHandle> => {
      if (trial) throw new Error("试运行中不能启动工作流");
      if (sessionClosed || !sessionCtx) throw new Error("bearbot-workflow 尚未就绪或会话已关闭，无法启动工作流");
      if (ev.origin !== undefined && typeof ev.origin !== "string") throw new Error("origin 如果提供，必须是字符串");
      const origin = typeof ev.origin === "string" ? ev.origin.trim() : "";
      const launched = await launchWorkflow(ev as WorkflowSubmitRequest, {
        ctx: sessionCtx,
        origin,
        role: "member",
        onComplete: null,
      });
      return {
        workflowId: launched.run.workflowId,
        done: launched.done.then(toSubmitResult),
        cancel: (reason?: string) => launched.run.cancel(reason),
      };
    })());
  });

  pi.registerTool({
    name: "workflow_run",
    label: "启动子代理编排工作流",
    description: WORKFLOW_SCRIPT_DOC,
    promptSnippet: "用 JavaScript 编排多阶段后台子代理（workflow_run、workflow_list、workflow_status、workflow_reply、workflow_cancel、workflow_resume）",
    promptGuidelines: [
      "需要多阶段编排、依据前一阶段输出动态派发更多子代理、批量受控并发或审查修复循环时，先参考技能 bearbot-workflow，再使用 workflow_run 提交 JavaScript 编排脚本。",
      "workflow_run 会先同步校验语法并立即返回 workflowId，后台完成后会自动唤醒主会话；不要轮询等待。",
      "脚本中需要中途人工决策或确认时，使用 await wf.ask(...) 或 await p.ask(...)，工作流将进入 waiting 状态并在收到答复后原地继续，不要用抛异常走 workflow_resume。",
      "脚本中所有子代理派发都应放在 wf.phase(name, async (p) => { ... }) 内，每个阶段返回可 JSON 序列化的精简结果，便于后续阶段使用及中断后检查点恢复。",
      "工作流失败、超时或取消后，可用 workflow_resume 基于已完成阶段检查点继续，也支持传入修正后的 script 或指定 fromPhase。",
    ],
    parameters: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 80, description: "工作流名称（简短说明用途）" }),
      script: Type.String({ minLength: 1, description: "JavaScript 异步函数体，使用全局 wf 对象编排阶段与子代理" }),
      input: Type.Optional(Type.Unknown({ description: "可选初始输入（可 JSON 序列化），通过 wf.input 传入脚本" })),
      model: Type.Optional(Type.String({ minLength: 1, description: "可选本工作流内 pi 后端子代理的默认模型（<provider>/<modelId> 或唯一 <modelId>），低于单次 spec.model，高于定义 model 与主会话当前模型；ACP 子代理忽略此值" })),
      timeoutMs: Type.Optional(Type.Number({ description: "可选总超时（毫秒，正整数）；默认 5 小时（18000000）" })),
      maxSubagents: Type.Optional(Type.Number({ description: `可选子代理总派发上限（默认 ${DEFAULT_MAX_SUBAGENTS}，硬上限 ${HARD_MAX_SUBAGENTS}）` })),
      maxConcurrency: Type.Optional(Type.Number({ description: `可选本工作流同时运行子代理上限（默认 ${DEFAULT_MAX_CONCURRENCY}）` })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const origin = notifyOrigin(undefined, lastOrigin);
      const { run, name, defaultModel, timeoutMs, maxSubagents, maxConcurrency } = await launchWorkflow(params, {
        ctx,
        origin,
        role: currentTurnRole,
        onComplete: notifyCompletion,
      });
      const modelLine = defaultModel ? `\n默认模型：${defaultModel}。` : "";
      return toolResult(
        `已异步启动工作流 ${name}（workflowId：${run.workflowId}）。${modelLine}\n配额：最多 ${maxSubagents} 次子代理，并发上限 ${maxConcurrency}，总超时 ${formatWorkflowTimeout(timeoutMs)}（${timeoutMs}ms）。\n工作流正在后台按阶段执行，完成后会自动通知主会话；当前回合不需要等待。`,
        {
          workflowId: run.workflowId,
          name,
          ...(defaultModel === undefined ? {} : { model: defaultModel }),
          timeoutMs,
          maxSubagents,
          maxConcurrency,
        },
      );
    },
  });

  pi.registerTool({
    name: "workflow_list",
    label: "工作流运行列表",
    description: "列出当前运行中与最近保留的后台工作流及其阶段进度与可恢复状态。只读操作。",
    promptSnippet: "查看运行中与历史工作流（workflow_list）",
    parameters: Type.Object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const byId = new Map<string, WorkflowRecord>();
      for (const rec of listWorkflowRecords(storeDirOf(ctx.cwd))) byId.set(rec.workflowId, rec);
      for (const [id, entry] of detachedWaiting.entries()) byId.set(id, entry.record);
      for (const active of running.values()) byId.set(active.workflowId, active.snapshot());
      const list = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);
      if (list.length === 0) return toolResult("当前没有工作流运行记录。", { workflows: [] });
      const activeTotal = running.size + detachedWaiting.size;
      const waitingTotal = [...running.values()].filter((r) => r.isWaiting()).length + detachedWaiting.size;
      return toolResult(
        [`工作流运行记录（最近 ${list.length} 条，活跃 ${activeTotal} 个${waitingTotal > 0 ? `，其中等待答复 ${waitingTotal} 个` : ""}）：`, ...list.map(formatWorkflowLine)].join("\n"),
        {
          workflows: list.map((rec) => ({
            workflowId: rec.workflowId,
            name: rec.name,
            status: rec.status,
            phases: rec.phases.length,
            completedPhases: rec.phases.filter((p) => p.status === "completed").length,
            subagentCount: rec.subagentCount,
            resumeCount: rec.resumeCount,
            resumable: isResumableWorkflowStatus(rec.status),
            ...(rec.pendingAsk ? { pendingAsk: { askId: rec.pendingAsk.askId, question: rec.pendingAsk.question } } : {}),
            artifactPath: rec.artifactPath,
          })),
        },
      );
    },
  });

  pi.registerTool({
    name: "workflow_status",
    label: "查看工作流状态",
    description: "只读查看指定 workflowId 的阶段明细、当前待答复提问、历史提问记录、关联子代理、日志、错误与产物路径。",
    promptSnippet: "查看单个工作流的阶段明细与待答复提问（workflow_status）",
    parameters: Type.Object({
      workflowId: Type.String({ minLength: 1, description: "工作流 ID（wf-…）" }),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const id = params.workflowId.trim();
      if (id === "") throw new Error("workflowId 不能为空");
      const record = running.get(id)?.snapshot() ?? detachedWaiting.get(id)?.record ?? readWorkflowRecord(storeDirOf(ctx.cwd), id);
      if (!record) throw new Error(`找不到工作流：${id}`);
      return toolResult(formatWorkflowDetail(record, uiBaseUrl()), { workflow: record });
    },
  });

  pi.registerTool({
    name: "workflow_reply",
    label: "答复工作流提问",
    description: "答复一个处于 waiting 状态的工作流提问，提交后工作流立即从暂停点继续执行。仅管理员回合可调用。",
    promptSnippet: "答复等待中的工作流提问（workflow_reply）",
    parameters: Type.Object({
      workflowId: Type.String({ minLength: 1, description: "等待答复的工作流 ID（wf-…）" }),
      askId: Type.Optional(Type.String({ minLength: 1, description: "可选提问 ID（用于防误答校验）" })),
      option: Type.Optional(Type.String({ minLength: 1, description: "可选预设选项的 id、label 或从 1 开始的序号" })),
      answer: Type.Optional(Type.String({ minLength: 1, description: "自由文本答复，或在选择 option 时的补充说明" })),
      note: Type.Optional(Type.String({ minLength: 1, description: "可选补充说明（当同时选择 option 时）" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      assertCanMutate(ctx, "答复工作流提问");
      if (currentTurnRole !== "admin") {
        throw new Error("仅管理员回合可调用 workflow_reply 答复工作流提问");
      }
      const res = replyWorkflowAsk({
        workflowId: params.workflowId,
        cwd: ctx.cwd,
        input: {
          ...(params.askId === undefined ? {} : { askId: params.askId }),
          ...(params.option === undefined ? {} : { option: params.option }),
          ...(params.answer === undefined ? {} : { answer: params.answer }),
          ...(params.note === undefined ? {} : { note: params.note }),
          answeredBy: "main-session",
          source: "tool",
        },
      });
      const answerSummary = res.record.selectedOption
        ? `${res.record.selectedOption.label}${res.record.note ? `（补充：${res.record.note}）` : ""}`
        : (res.record.answer ?? "");
      return toolResult(
        `已向工作流 ${res.workflowName}（${res.workflowId}）提交提问 ${res.record.askId} 的答复：${answerSummary}。工作流已继续执行。`,
        {
          workflowId: res.workflowId,
          askId: res.record.askId,
          answer: res.record.answer,
          ...(res.record.selectedOption ? { selectedOption: res.record.selectedOption } : {}),
          ...(res.record.note ? { note: res.record.note } : {}),
        },
      );
    },
  });

  pi.registerTool({
    name: "workflow_cancel",
    label: "取消工作流",
    description: "取消一个正在运行或等待答复的后台工作流，同时停止其旗下仍在运行与排队中的子代理，保留已完成阶段检查点与子代理会话，后续可用 workflow_resume 继续。",
    promptSnippet: "取消运行中或等待中的后台工作流（workflow_cancel）",
    parameters: Type.Object({
      workflowId: Type.String({ minLength: 1, description: "正在运行或等待答复的工作流 ID（wf-…）" }),
      reason: Type.Optional(Type.String({ description: "可选取消原因" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      assertCanMutate(ctx, "取消工作流");
      const { workflowId, reason } = cancelWorkflowById(params.workflowId, params.reason);
      return toolResult(
        `已请求取消工作流 ${workflowId}（原因：${reason}）；关联的运行中子代理将一并停止并保留检查点与会话，之后可用 workflow_resume 继续。`,
        { workflowId, reason },
      );
    },
  });

  pi.registerTool({
    name: "workflow_resume",
    label: "恢复工作流",
    description: "基于已完成阶段检查点恢复失败、超时或取消的工作流，立即返回并在后台继续执行。支持传入修正后的新 script，也支持通过 fromPhase 指定从某个阶段重新执行。",
    promptSnippet: "基于阶段检查点恢复中断的工作流（workflow_resume）",
    parameters: Type.Object({
      workflowId: Type.String({ minLength: 1, description: "要恢复的工作流 ID（wf-…）" }),
      script: Type.Optional(Type.String({ minLength: 1, description: "可选修正后的新脚本；省略时沿用原脚本" })),
      fromPhase: Type.Optional(Type.String({ minLength: 1, description: "可选阶段名称或键：清除该阶段及之后的检查点并从该阶段重跑" })),
      model: Type.Optional(Type.String({ minLength: 1, description: "可选覆盖本工作流内 pi 后端子代理的默认模型（<provider>/<modelId> 或唯一 <modelId>）；省略时沿用原工作流默认模型" })),
      timeoutMs: Type.Optional(Type.Number({ description: "可选本次恢复的总超时（毫秒，正整数）" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      assertCanMutate(ctx, "恢复工作流");
      if (activeCount() >= maxWorkflows) {
        throw new Error(`同时运行或等待中的工作流已达上限 ${maxWorkflows}，请等待已有工作流结束后再恢复`);
      }
      const id = params.workflowId.trim();
      if (id === "") throw new Error("workflowId 不能为空");
      if (running.has(id)) {
        const active = running.get(id)!;
        if (active.isWaiting()) {
          throw new Error(`工作流 ${id} 正在等待主管答复（askId：${active.pendingAsk()?.askId}），请先使用 workflow_reply 答复或使用 workflow_cancel 取消`);
        }
        throw new Error(`工作流 ${id} 正在运行中，不需要恢复`);
      }
      if (detachedWaiting.has(id)) {
        const entry = detachedWaiting.get(id)!;
        throw new Error(`工作流 ${id} 正在等待主管答复（askId：${entry.pending.askId}），请先使用 workflow_reply 答复或使用 workflow_cancel 取消`);
      }
      const storeDir = storeDirOf(ctx.cwd);
      let record = readWorkflowRecord(storeDir, id);
      if (!record) throw new Error(`找不到可恢复的工作流：${id}`);
      if (record.status === "completed") throw new Error(`工作流 ${id} 已完成，无需恢复`);
      if (record.status === "waiting") {
        throw new Error(`工作流 ${id} 正在等待主管答复（askId：${record.pendingAsk?.askId ?? "未知"}），请先使用 workflow_reply 答复或使用 workflow_cancel 取消`);
      }
      if (record.status === "running") {
        record = staleCancelledWorkflow(record);
        try { writeWorkflowRecord(storeDir, record); } catch { /* 元数据写入失败不阻断恢复 */ }
      }
      const baseRecord = record;
      const script = params.script !== undefined ? params.script : baseRecord.script;
      const { run, defaultModel, timeoutMs } = await withValidatedSubmit(script, "恢复工作流", () => {
        if (running.has(id)) throw new Error(`工作流 ${id} 正在运行中，不需要恢复`);
        const cwd = baseRecord.cwd || ctx.cwd;
        if (!existsSync(cwd)) throw new Error(`工作流原工作目录不存在，无法恢复：${cwd}`);
        const resolvedTimeout = params.timeoutMs !== undefined ? resolveWorkflowTimeoutMs(params.timeoutMs) : baseRecord.timeoutMs;
        const runtime = subagentBridge.getRuntime();
        const resolvedModel = params.model !== undefined ? runtime.resolveModel(params.model, ctx.modelRegistry) : baseRecord.model;
        const nextRun = new WorkflowRun({
          name: baseRecord.name,
          script,
          input: baseRecord.input,
          ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
          origin: notifyOrigin(baseRecord.origin, lastOrigin),
          role: currentTurnRole,
          cwd,
          workspaceDir: workspaceDirOf(ctx),
          storeDir,
          ctx,
          scopeFactory: (workflowId, seedRunIds) => runtime.createScope(workflowId, seedRunIds),
          reporter,
          onComplete: notifyCompletion,
          onSettled: (settledId) => { running.delete(settledId); },
          onAskCreated: handleAskCreated,
          onAskSettled: handleAskSettled,
          timeoutMs: resolvedTimeout,
          maxSubagents: baseRecord.maxSubagents,
          maxConcurrency: Math.min(baseRecord.maxConcurrency, runtime.maxConcurrent),
          resumeRecord: baseRecord,
          ...(params.fromPhase === undefined ? {} : { fromPhase: params.fromPhase }),
          customMethods: customMethods.snapshot(),
        });
        running.set(nextRun.workflowId, nextRun);
        void nextRun.start();
        return { run: nextRun, defaultModel: resolvedModel, timeoutMs: resolvedTimeout };
      });
      const resumeCount = baseRecord.resumeCount + 1;
      const modelLine = defaultModel ? `\n默认模型：${defaultModel}。` : "";
      return toolResult(
        `已恢复工作流 ${baseRecord.name}（workflowId：${run.workflowId}，第 ${resumeCount} 次恢复）。${modelLine}\n已完成阶段将直接复用检查点产出；后台执行完成后会自动通知主会话。`,
        {
          workflowId: run.workflowId,
          name: baseRecord.name,
          ...(defaultModel === undefined ? {} : { model: defaultModel }),
          resumeCount,
          timeoutMs,
        },
      );
    },
  });

  pi.on("session_start", (_event, ctx) => {
    sessionCtx = ctx;
    sessionClosed = false;
    if (trial) return;
    commandClient.start();
    const cwd = ctx.cwd || process.env.BEARBOT_WORKSPACE_DIR || process.cwd();
    const storeDir = storeDirOf(cwd);
    const activeIds = new Set<string>([...running.keys(), ...detachedWaiting.keys()]);
    for (const rec of reconcileStaleWorkflows(storeDir, activeIds)) {
      reporter.publish({
        workflowId: rec.workflowId,
        ts: Date.now(),
        kind: "cancelled",
        name: rec.name,
        origin: rec.origin,
        ...(rec.artifactPath ? { artifactPath: rec.artifactPath } : {}),
        ...(rec.resumeCount > 0 ? { resumeCount: rec.resumeCount } : {}),
        resumable: true,
        ...(rec.error ? { error: rec.error } : {}),
        subagentCount: rec.subagentCount,
        turns: rec.turns,
        toolCalls: rec.toolCalls,
        totalTokens: rec.totalTokens,
      });
    }
    for (const rec of listWaitingWorkflows(storeDir, activeIds)) {
      if (!rec.pendingAsk) {
        const cancelled = staleCancelledWorkflow(rec);
        try { writeWorkflowRecord(storeDir, cancelled); } catch { /* 忽略 */ }
        reporter.publish({
          workflowId: cancelled.workflowId,
          ts: Date.now(),
          kind: "cancelled",
          name: cancelled.name,
          origin: cancelled.origin,
          resumable: true,
          ...(cancelled.error ? { error: cancelled.error } : {}),
        });
        continue;
      }
      const pending = rec.pendingAsk;
      publishRestoredWaitingSnapshot(rec, pending);
      const { deadline } = effectiveWaitingDeadline(rec, pending);
      const remainingMs = deadline - Date.now();
      const entry: DetachedWaitingEntry = { record: rec, pending, timer: null };
      detachedWaiting.set(rec.workflowId, entry);
      if (remainingMs <= 0) {
        settleDetachedWaitingTimeout(rec.workflowId);
      } else {
        entry.timer = setTimeout(() => {
          settleDetachedWaitingTimeout(rec.workflowId);
        }, remainingMs);
        entry.timer.unref?.();
      }
    }
  });

  pi.events.on(BEARBOT_BEFORE_APPLY_EVENT, (raw: unknown) => {
    const ev = raw as Partial<BeforeApplyEvent> | null | undefined;
    if (!ev || ev.apiVersion !== 1 || typeof ev.force !== "boolean" || activeCount() === 0) return;
    const lines = [
      ...[...running.values()].map((run) => {
        const info = run.activeInfo();
        const statusPart = info.status === "waiting" ? `等待答复(${info.askId})` : "运行中";
        return `- ${info.workflowId}（${info.name}，${statusPart}${info.phase ? `，当前阶段：${info.phase}` : ""}）`;
      }),
      ...[...detachedWaiting.values()].map((entry) =>
        `- ${entry.record.workflowId}（${entry.record.name}，等待答复(${entry.pending.askId})${entry.pending.phase ? `，当前阶段：${entry.pending.phase}` : ""}）`,
      ),
      ...(pendingSubmits > 0 ? [`- 另有 ${pendingSubmits} 个工作流正在提交启动中`] : []),
    ];
    const total = activeCount();
    if (!ev.force) {
      if (typeof ev.reject !== "function") return;
      ev.reject([
        `后台仍有 ${total} 个正在运行或等待答复的工作流：`,
        ...lines,
        "重启会中止普通运行中的工作流并标记为 cancelled（保留已完成阶段检查点与子代理会话，不会自动恢复，重启后可用 workflow_resume 恢复）；处于 waiting 状态的工作流会保留等待记录供重启后继续用 workflow_reply 答复，但关联运行中子代理会停止。请等待它们结束，或先规划好重启后的恢复（如记下 workflowId 或用 workflow_cancel 取消）后再应用。",
      ].join("\n"));
    } else if (typeof ev.warn === "function") {
      ev.warn([
        `注意：当前仍有 ${total} 个正在运行或等待答复的工作流（普通运行中工作流会记为 cancelled，保留阶段检查点，重启后请按需用 workflow_resume 恢复；waiting 工作流将保留待答复状态供重启后继续用 workflow_reply 答复）：`,
        ...lines,
      ].join("\n"));
    }
  });

  pi.on("session_shutdown", () => {
    sessionClosed = true;
    sessionCtx = null;
    commandClient.stop();
    for (const entry of detachedWaiting.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    detachedWaiting.clear();
    for (const run of [...running.values()]) run.shutdown();
    running.clear();
    customMethods.clear();
  });
}
