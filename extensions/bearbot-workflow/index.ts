import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  BEARBOT_APPLY_BEFORE_EVENT,
  BEARBOT_APPLY_SCHEDULED_EVENT,
  BEARBOT_WORKFLOW_SUBMIT_EVENT,
  useBearbot,
  type ApplyBeforeEvent,
  type ApplyScheduledEvent,
  type WorkflowSubmitEvent,
  type WorkflowSubmitHandle,
  type WorkflowSubmitRequest,
  type WorkflowSubmitResult,
} from "../../sdk/index.ts";
import { useSubagentRuntime, type SubagentRuntimeContext } from "../shared/subagent-bridge.ts";
import { isSubagentSessionId } from "../shared/subagent-session.ts";
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_SUBAGENTS,
  formatWorkflowCompletionPrompt,
  formatWorkflowTimeout,
  HARD_MAX_SUBAGENTS,
  parsePositiveInt,
  resolveWorkflowTimeoutMs,
  WORKFLOW_NOTIFY_ORIGIN_ENV,
  WorkflowRun,
  type WorkflowCompletion,
} from "./src/engine.ts";
import type { WorkflowRole } from "./src/store.ts";
import { WorkflowReporter } from "./src/report.ts";
import { validateWorkflowScript } from "./src/sandbox.ts";
import {
  isResumableWorkflowStatus,
  listWorkflowRecords,
  readWorkflowRecord,
  reconcileStaleWorkflows,
  staleCancelledWorkflow,
  workflowStatusLabel,
  workflowStoreDir,
  writeWorkflowRecord,
  type WorkflowRecord,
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
  artifactPath: c.artifactPath,
  resumable: c.resumable,
  subagentCount: c.subagentCount,
  turns: c.turns,
  toolCalls: c.toolCalls,
  totalTokens: c.totalTokens,
});

const resolveMaxWorkflows = (): number => {
  const parsed = parsePositiveInt(process.env[MAX_WORKFLOWS_ENV]);
  if (parsed === null) return DEFAULT_MAX_WORKFLOWS;
  return Math.min(parsed, HARD_MAX_WORKFLOWS);
};

const resolveNotifyOrigin = (
  runOrigin?: string | null,
  turnOrigin?: string | null,
  envValue: string | undefined = process.env[WORKFLOW_NOTIFY_ORIGIN_ENV],
): string => {
  for (const candidate of [runOrigin, turnOrigin, envValue]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed !== "") return trimmed;
    }
  }
  return "";
};

const toolResult = (text: string, details: unknown = undefined) => {
  const t = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  const content = t.truncated ? `${t.content}\n…（输出已截断）` : t.content;
  return { content: [{ type: "text" as const, text: content }], details };
};

const formatWorkflowLine = (rec: WorkflowRecord): string => {
  const completedPhases = rec.phases.filter((p) => p.status === "completed").length;
  const activePhase = rec.phases.find((p) => p.status === "running");
  const phaseSummary = activePhase
    ? `当前阶段：${activePhase.name}（已完成 ${completedPhases}/${rec.phases.length}）`
    : `阶段：${completedPhases}/${rec.phases.length}`;
  const resumeSuffix = rec.resumeCount > 0 ? `，已恢复 ${rec.resumeCount} 次` : "";
  const resumable = isResumableWorkflowStatus(rec.status) ? "，可恢复" : "";
  return `- ${rec.workflowId}（${rec.name}）：${workflowStatusLabel(rec.status)}；${phaseSummary}；子代理 ${rec.subagentCount} 次${resumeSuffix}${resumable}`;
};

const formatWorkflowDetail = (rec: WorkflowRecord): string => {
  const lines: string[] = [
    `工作流：${rec.name}（${rec.workflowId}）`,
    `状态：${workflowStatusLabel(rec.status)}${isResumableWorkflowStatus(rec.status) ? "（可用 workflow_resume 恢复）" : ""}`,
    ...(rec.model ? [`默认模型：${rec.model}`] : []),
    `来源：${rec.origin || "—"}`,
    `工作目录：${rec.cwd || "—"}`,
    `统计：${rec.phases.length} 个阶段，${rec.subagentCount}/${rec.maxSubagents} 次子代理，${rec.turns} 轮，${rec.toolCalls} 次工具调用，${rec.totalTokens} tokens`,
    `超时：${formatWorkflowTimeout(rec.timeoutMs)}（${rec.timeoutMs}ms），并发上限：${rec.maxConcurrency}，恢复次数：${rec.resumeCount}`,
  ];
  if (rec.artifactPath) lines.push(`产物：${rec.artifactPath}`);
  if (rec.error) lines.push(`错误：${rec.error}`);
  lines.push("");
  if (rec.phases.length === 0) {
    lines.push("阶段：尚未进入任何阶段");
  } else {
    lines.push("阶段明细：");
    for (const p of rec.phases) {
      lines.push(`- ${p.index + 1}. ${p.name}（${p.key}）：${workflowStatusLabel(p.status)}`);
      for (const sa of p.subagents) {
        const label = sa.label ? ` [${sa.label}]` : "";
        const modelPart = sa.model ? `，模型：${sa.model}` : "";
        const artifact = sa.artifactPath ? `，产物：${sa.artifactPath}` : "";
        lines.push(`  - 子代理 ${sa.runId}（${sa.agent}${label}）：${sa.status}${modelPart}${artifact}`);
      }
      if (p.error) lines.push(`  - 错误：${p.error}`);
    }
  }
  if (rec.logs.length > 0) {
    lines.push("", "最近日志（最多 15 条）：");
    for (const entry of rec.logs.slice(-15)) {
      const phasePart = entry.phase ? ` [${entry.phase}]` : "";
      lines.push(`- [${entry.level}]${phasePart} ${entry.message}`);
    }
  }
  return lines.join("\n");
};

const WORKFLOW_SCRIPT_DOC = [
  "在隔离 QuickJS WASM 沙箱中后台异步执行一段 JavaScript 编排多个阶段与后台子代理，立即返回 workflowId，不阻塞当前回合。",
  "脚本按异步函数体执行，支持顶层 await 与 return（返回值须可 JSON 序列化）。",
  "注入全局只读对象 wf：",
  "- wf.id / wf.name / wf.input / wf.model / wf.agents() / wf.parseJson(text) / wf.truncate(text, maxChars) / wf.readArtifact(path, {offset?, maxBytes?}) / wf.sleep(ms) / wf.log(msg, data?)",
  "- wf.phase(name, [options], async (p) => { ... })：划分有序阶段并自动保存阶段检查点；禁止嵌套阶段，所有子代理派发必须在阶段内执行。options 支持 { timeoutMs?, maxSubagents? }。",
  "- 阶段对象 p：p.name / p.key / p.index / p.previousRuns（恢复时包含上次该阶段子代理快照）；",
  "  p.spawn({ agent, task, label?, model?, timeoutMs?, extraTools?, allowFailure? }) 等待单个子代理返回 { ok, runId, agent, label, model, status, summary, summaryTruncated, error, artifactPath, resumable, turns, toolCalls, totalTokens, resumeCount }；",
  "  p.start(spec) 非阻塞启动并返回句柄 { runId, agent, label, model, wait(), steer(msg), stop(reason?) }；",
  "  p.spawnAll(specs, { concurrency?, failFast? }) 按并发度批量派发并等待；",
  "  p.resume(runId, { instruction?, model?, timeoutMs?, allowFailure? }) 恢复本工作流先前的子代理（已完成运行需传非空 instruction 基于原上下文继续）；",
  "  p.log(msg, data?)。",
  "模型优先级（pi 后端）：单次 spec/resume 的 model > workflow_run 的默认 model > 子代理定义 model > 主会话当前模型；ACP 子代理忽略工作流默认 model，单次显式传 model 会报错。",
  "工作流结束后将完整报告写入 <workspace>/workflow-out/<workflowId>.md 并通过完成通知唤醒主会话。",
].join("\n");

/**
 * bearbot-workflow (DESIGN 7.13)：原生 JavaScript 多阶段子代理编排工作流扩展。
 */
export default function bearbotWorkflow(pi: ExtensionAPI): void {
  const trial = process.env.BEARBOT_TRIAL === "1";
  const bearbot = useBearbot(pi, { name: EXTENSION_NAME });
  const subagentBridge = useSubagentRuntime(pi, { name: EXTENSION_NAME });
  const reporter = new WorkflowReporter(process.env.BEARBOT_AGENT_SOCKET ?? "", trial);
  const workflowSkillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "bearbot-workflow");
  const maxWorkflows = resolveMaxWorkflows();
  const running = new Map<string, WorkflowRun>();
  let pendingSubmits = 0;
  let applyScheduled = false;
  let sessionCtx: ExtensionContext | null = null;
  let sessionClosed = false;
  let lastOrigin: string | null = null;
  let currentTurnRole: WorkflowRole = "member";
  let lastDiagnosticAt = 0;

  pi.on("resources_discover", () => (existsSync(workflowSkillDir) ? { skillPaths: [workflowSkillDir] } : undefined));

  const reportDiagnostic = (message: string, detail?: string): void => {
    const now = Date.now();
    if (now - lastDiagnosticAt < DIAGNOSTIC_THROTTLE_MS) return;
    lastDiagnosticAt = now;
    try {
      bearbot.diagnostic({
        level: "warning",
        message: `${EXTENSION_NAME}：${message}`,
        ...(detail === undefined ? {} : { detail }),
      });
    } catch {
      // 试运行或未连接时丢弃诊断。
    }
  };

  const agentDir = (): string => process.env.PI_CODING_AGENT_DIR ?? "";
  const workspaceDirOf = (ctx: SubagentRuntimeContext): string => {
    try {
      return bearbot.workspace.dir;
    } catch {
      return process.env.BEARBOT_WORKSPACE_DIR ?? ctx.cwd;
    }
  };
  const storeDirOf = (cwd: string): string => workflowStoreDir(agentDir(), cwd);

  bearbot.onTurnStart((turn) => {
    if (turn.origin !== "") lastOrigin = turn.origin;
    currentTurnRole = turn.role === "admin" ? "admin" : "member";
  });

  bearbot.onTurnEnd(() => {
    currentTurnRole = "member";
  });

  pi.events.on(BEARBOT_APPLY_SCHEDULED_EVENT, (raw: unknown) => {
    const event = raw as Partial<ApplyScheduledEvent> | null | undefined;
    if (!event || typeof event !== "object" || event.apiVersion !== 1) return;
    applyScheduled = true;
  });

  pi.events.on(BEARBOT_APPLY_BEFORE_EVENT, (raw: unknown) => {
    const event = raw as Partial<ApplyBeforeEvent> | null | undefined;
    if (!event || typeof event !== "object" || event.apiVersion !== 1 || typeof event.block !== "function") return;
    if (running.size === 0 && pendingSubmits === 0) return;
    const reasons: string[] = [];
    if (running.size > 0) {
      const sample = [...running.values()].slice(0, 3).map((run) => run.workflowId);
      const detail = `：${sample.join("、")}${running.size > sample.length ? " 等" : ""}`;
      reasons.push(`有 ${running.size} 个正在运行的工作流${detail}，重启会中止它们`);
    }
    if (pendingSubmits > 0) {
      reasons.push(`有 ${pendingSubmits} 个正在准备或校验中的工作流，重启会中止它们的启动`);
    }
    event.block("bearbot-workflow", reasons.join("；"));
  });

  const notifyCompletion = (completion: WorkflowCompletion): void => {
    const origin = resolveNotifyOrigin(completion.origin);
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
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
    });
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
    if (trial) throw new Error("试运行中不能启动工作流");
    if (sessionClosed) throw new Error("bearbot-workflow 会话已关闭，无法启动工作流");
    if (isSubagentSessionId(opts.ctx.sessionManager.getSessionId())) {
      throw new Error("子代理会话不能启动工作流");
    }
    if (applyScheduled) {
      throw new Error("已安排本轮结束后重启，不能再启动新的工作流；请等待重启完成后再试");
    }
    if (typeof params.name !== "string") throw new Error("name 必须是字符串");
    const name = params.name.trim();
    if (name === "") throw new Error("name 不能为空");
    if (name.length > MAX_WORKFLOW_NAME_LENGTH) {
      throw new Error(`name 长度不能超过 ${MAX_WORKFLOW_NAME_LENGTH} 个字符`);
    }
    if (typeof params.script !== "string" || params.script.trim() === "") {
      throw new Error("script 必须是非空字符串");
    }
    if (params.model !== undefined && (typeof params.model !== "string" || params.model.trim() === "")) {
      throw new Error("model 如果提供，必须是非空字符串");
    }
    if (running.size + pendingSubmits >= maxWorkflows) {
      throw new Error(`同时运行的工作流已达上限 ${maxWorkflows}，请等待已有工作流结束后再启动`);
    }

    pendingSubmits += 1;
    try {
      await validateWorkflowScript(params.script);
      if (sessionClosed) {
        throw new Error("bearbot-workflow 会话已关闭，无法启动工作流");
      }
      if (applyScheduled) {
        throw new Error("已安排本轮结束后重启，不能再启动新的工作流；请等待重启完成后再试");
      }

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
      const defaultModel = params.model !== undefined
        ? runtime.resolveModel(params.model.trim(), opts.ctx.modelRegistry)
        : undefined;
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
        try {
          cleanInput = JSON.parse(JSON.stringify(params.input)) as unknown;
        } catch (error) {
          throw new Error(`input 必须可 JSON 序列化：${error instanceof Error ? error.message : String(error)}`);
        }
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
        timeoutMs,
        maxSubagents,
        maxConcurrency,
      });
      running.set(run.workflowId, run);
      const done = run.start();
      return {
        run,
        done,
        name,
        ...(defaultModel === undefined ? {} : { defaultModel }),
        timeoutMs,
        maxSubagents,
        maxConcurrency,
      };
    } finally {
      pendingSubmits -= 1;
    }
  };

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
      if (sessionClosed || !sessionCtx) {
        throw new Error("bearbot-workflow 尚未就绪或会话已关闭，无法启动工作流");
      }
      if (ev.origin !== undefined && typeof ev.origin !== "string") {
        throw new Error("origin 如果提供，必须是字符串");
      }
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
        cancel: (reason?: string) => {
          launched.run.cancel(reason);
        },
      };
    })());
  });

  pi.registerTool({
    name: "workflow_run",
    label: "启动子代理编排工作流",
    description: WORKFLOW_SCRIPT_DOC,
    promptSnippet: "用 JavaScript 编排多阶段后台子代理（workflow_run、workflow_list、workflow_status、workflow_cancel、workflow_resume）",
    promptGuidelines: [
      "需要多阶段编排、依据前一阶段输出动态派发更多子代理、批量受控并发或审查修复循环时，先参考技能 bearbot-workflow，再使用 workflow_run 提交 JavaScript 编排脚本。",
      "workflow_run 会先同步校验语法并立即返回 workflowId，后台完成后会自动唤醒主会话；不要轮询等待。",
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
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const origin = resolveNotifyOrigin(undefined, lastOrigin);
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
      const storeDir = storeDirOf(ctx.cwd);
      const byId = new Map<string, WorkflowRecord>();
      for (const rec of listWorkflowRecords(storeDir)) {
        byId.set(rec.workflowId, rec);
      }
      for (const active of running.values()) {
        byId.set(active.workflowId, active.snapshot());
      }
      const list = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);
      if (list.length === 0) {
        return toolResult("当前没有工作流运行记录。", { workflows: [] });
      }
      const lines = [
        `工作流运行记录（最近 ${list.length} 条，运行中 ${running.size} 个）：`,
        ...list.map(formatWorkflowLine),
      ];
      return toolResult(lines.join("\n"), {
        workflows: list.map((rec) => ({
          workflowId: rec.workflowId,
          name: rec.name,
          status: rec.status,
          phases: rec.phases.length,
          completedPhases: rec.phases.filter((p) => p.status === "completed").length,
          subagentCount: rec.subagentCount,
          resumeCount: rec.resumeCount,
          resumable: isResumableWorkflowStatus(rec.status),
          artifactPath: rec.artifactPath,
        })),
      });
    },
  });

  pi.registerTool({
    name: "workflow_status",
    label: "查看工作流状态",
    description: "只读查看指定 workflowId 的阶段明细、关联子代理、日志、错误与产物路径。",
    promptSnippet: "查看单个工作流的阶段明细（workflow_status）",
    parameters: Type.Object({
      workflowId: Type.String({ minLength: 1, description: "工作流 ID（wf-…）" }),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const id = params.workflowId.trim();
      if (id === "") throw new Error("workflowId 不能为空");
      const active = running.get(id);
      const record = active ? active.snapshot() : readWorkflowRecord(storeDirOf(ctx.cwd), id);
      if (!record) {
        throw new Error(`找不到工作流：${id}`);
      }
      return toolResult(formatWorkflowDetail(record), { workflow: record });
    },
  });

  pi.registerTool({
    name: "workflow_cancel",
    label: "取消工作流",
    description: "取消一个正在运行的后台工作流，同时停止其旗下仍在运行与排队中的子代理，保留已完成阶段检查点与子代理会话，后续可用 workflow_resume 继续。",
    promptSnippet: "取消运行中的后台工作流（workflow_cancel）",
    parameters: Type.Object({
      workflowId: Type.String({ minLength: 1, description: "正在运行的工作流 ID（wf-…）" }),
      reason: Type.Optional(Type.String({ description: "可选取消原因" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (trial) throw new Error("试运行中不能取消工作流");
      if (isSubagentSessionId(ctx.sessionManager.getSessionId())) {
        throw new Error("子代理会话不能取消工作流");
      }
      const id = params.workflowId.trim();
      if (id === "") throw new Error("workflowId 不能为空");
      const run = running.get(id);
      if (!run) throw new Error(`没有正在运行的工作流：${id}`);
      const reason = params.reason?.trim() || "已手动取消工作流";
      run.cancel(reason);
      return toolResult(
        `已请求取消工作流 ${id}（原因：${reason}）；关联的运行中子代理将一并停止并保留检查点与会话，之后可用 workflow_resume 继续。`,
        { workflowId: id, reason },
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
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (trial) throw new Error("试运行中不能恢复工作流");
      if (isSubagentSessionId(ctx.sessionManager.getSessionId())) {
        throw new Error("子代理会话不能恢复工作流");
      }
      if (applyScheduled) {
        throw new Error("已安排本轮结束后重启，不能再恢复或启动工作流；请等待重启完成后再试");
      }
      if (running.size + pendingSubmits >= maxWorkflows) {
        throw new Error(`同时运行的工作流已达上限 ${maxWorkflows}，请等待已有工作流结束后再恢复`);
      }
      const id = params.workflowId.trim();
      if (id === "") throw new Error("workflowId 不能为空");
      if (running.has(id)) {
        throw new Error(`工作流 ${id} 正在运行中，不需要恢复`);
      }
      const storeDir = storeDirOf(ctx.cwd);
      let record = readWorkflowRecord(storeDir, id);
      if (!record) {
        throw new Error(`找不到可恢复的工作流：${id}`);
      }
      if (record.status === "completed") {
        throw new Error(`工作流 ${id} 已完成，无需恢复`);
      }
      if (record.status === "running") {
        record = staleCancelledWorkflow(record);
        try {
          writeWorkflowRecord(storeDir, record);
        } catch {
          // 元数据写入失败不阻断恢复。
        }
      }
      const script = params.script !== undefined ? params.script : record.script;
      pendingSubmits += 1;
      let run: WorkflowRun;
      let defaultModel: string | undefined;
      let timeoutMs: number;
      try {
        await validateWorkflowScript(script);
        if (sessionClosed) {
          throw new Error("bearbot-workflow 会话已关闭，无法恢复工作流");
        }
        if (applyScheduled) {
          throw new Error("已安排本轮结束后重启，不能再恢复或启动工作流；请等待重启完成后再试");
        }
        if (running.has(id)) {
          throw new Error(`工作流 ${id} 正在运行中，不需要恢复`);
        }

        const cwd = record.cwd || ctx.cwd;
        if (!existsSync(cwd)) {
          throw new Error(`工作流原工作目录不存在，无法恢复：${cwd}`);
        }

        timeoutMs = params.timeoutMs !== undefined ? resolveWorkflowTimeoutMs(params.timeoutMs) : record.timeoutMs;
        const runtime = subagentBridge.getRuntime();
        defaultModel = params.model !== undefined
          ? runtime.resolveModel(params.model, ctx.modelRegistry)
          : record.model;
        const maxConcurrency = Math.min(record.maxConcurrency, runtime.maxConcurrent);
        const origin = resolveNotifyOrigin(record.origin, lastOrigin);

        run = new WorkflowRun({
          name: record.name,
          script,
          input: record.input,
          ...(defaultModel === undefined ? {} : { model: defaultModel }),
          origin,
          role: currentTurnRole,
          cwd,
          workspaceDir: workspaceDirOf(ctx),
          storeDir,
          ctx,
          scopeFactory: (workflowId, seedRunIds) => runtime.createScope(workflowId, seedRunIds),
          reporter,
          onComplete: notifyCompletion,
          onSettled: (settledId) => { running.delete(settledId); },
          timeoutMs,
          maxSubagents: record.maxSubagents,
          maxConcurrency,
          resumeRecord: record,
          ...(params.fromPhase === undefined ? {} : { fromPhase: params.fromPhase }),
        });
        running.set(run.workflowId, run);
        void run.start();
      } finally {
        pendingSubmits -= 1;
      }

      const resumeCount = record.resumeCount + 1;
      const modelLine = defaultModel ? `\n默认模型：${defaultModel}。` : "";
      return toolResult(
        `已恢复工作流 ${record.name}（workflowId：${run.workflowId}，第 ${resumeCount} 次恢复）。${modelLine}\n已完成阶段将直接复用检查点产出；后台执行完成后会自动通知主会话。`,
        {
          workflowId: run.workflowId,
          name: record.name,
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
    const cwd = process.env.BEARBOT_WORKSPACE_DIR ?? process.cwd();
    const stale = reconcileStaleWorkflows(storeDirOf(cwd), new Set(running.keys()));
    for (const rec of stale) {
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
  });

  pi.on("session_shutdown", () => {
    sessionClosed = true;
    sessionCtx = null;
    for (const run of [...running.values()]) {
      run.shutdown();
    }
    running.clear();
  });
}
