import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, SessionManager, truncateHead } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  BEARBOT_APPLY_BEFORE_EVENT,
  BEARBOT_APPLY_SCHEDULED_EVENT,
  useBearbot,
  type ApplyBeforeEvent,
  type ApplyScheduledEvent,
} from "../../sdk/index.ts";
import {
  useClassifierRuntime,
  type ClassifierRuntimeApi,
  type SubagentClassifierContext,
  type SubagentRole,
} from "../shared/classifier-bridge.ts";
import {
  SUBAGENT_CONNECT_EVENT,
  type ScopedSubagentController,
  type SubagentBridgeCompletion,
  type SubagentBridgeHandle,
  type SubagentConnectRequest,
  type SubagentRuntimeApi,
  type SubagentRuntimeContext,
} from "../shared/subagent-bridge.ts";
import { runIdFromSubagentSessionId } from "../shared/subagent-session.ts";
import { normalizeAttachedFiles } from "./src/attached-files.ts";
import {
  FORBIDDEN_SUBAGENT_TOOLS,
  isMcpToolSelector,
  loadDefinitions,
  normalizeToolSelectors,
  resolveAcpHostToolsDetailed,
  resolveSubagentToolsDetailed,
  toPublicSubagentDefinition,
  type SubagentDefinition,
} from "./src/definitions.ts";
import { formatModelRef, resolveModelFromRegistry, resolveSubagentModel } from "./src/model.ts";
import { SubagentReporter } from "./src/report.ts";
import {
  formatCompletionPrompt,
  formatTimeout,
  isSubagentSession,
  NOTIFY_ORIGIN_ENV,
  parsePositiveMs,
  resolveNotificationOrigin,
  resolveTimeoutMs,
  SubagentRun,
  type SubagentCompletion,
  type SubagentRunDeps,
} from "./src/runner.ts";
import {
  buildResumePrompt,
  findRunRecord,
  isResumableStatus,
  listRunRecords,
  reconcileStaleRuns,
  staleStoppedRecord,
  statusLabel,
  subagentSessionDir,
  writeRunRecord,
} from "./src/resume.ts";

const MERGE_DELAY_MS = 1500;
const DEFAULT_MAX_RUNS = 8;
const HARD_MAX_RUNS = 32;
const MAX_CONCURRENT_ENV = "BEARBOT_SUBAGENT_MAX_CONCURRENT";
const MAX_COMPLETION_QUEUE = 32;
const DIAGNOSTIC_THROTTLE_MS = 60_000;

const resolveMaxRuns = (): number => {
  const parsed = parsePositiveMs(process.env[MAX_CONCURRENT_ENV]);
  if (parsed === null) return DEFAULT_MAX_RUNS;
  return Math.min(parsed, HARD_MAX_RUNS);
};

const toolResult = (text: string, details: unknown = undefined) => {
  const t = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  const content = t.truncated ? `${t.content}\n…（输出已截断）` : t.content;
  return { content: [{ type: "text" as const, text: content }], details };
};

const formatDefinition = (def: SubagentDefinition): string => {
  if (def.transport === "acp") {
    const acp = def.acp;
    const command = acp ? acp.command : "未配置";
    const args = acp && acp.args.length > 0 ? `（args ${acp.args.length} 项）` : "";
    const envKeys = acp && Object.keys(acp.env).length > 0 ? `，env: ${Object.keys(acp.env).join(", ")}` : "";
    const cwd = acp?.cwd ?? "派发目录";
    const tools = def.tools && def.tools.length > 0
      ? `宿主工具：${def.tools.join(", ")}（可再用 extraTools 按次追加，另附 contact_supervisor；远程 agent 自带文件/shell 能力）`
      : "宿主工具：仅 contact_supervisor（可再用 extraTools 按次追加；远程 agent 自带文件/shell 能力）";
    const deny = def.denyTools.length > 0 ? `；禁止：${def.denyTools.join(", ")}` : "";
    const timeout = def.timeoutMs !== null ? `；超时：${formatTimeout(def.timeoutMs)}` : "";
    return `- ${def.name}：${def.description}\n  后端：ACP（${command}${args}，cwd: ${cwd}${envKeys}）；${tools}${deny}${timeout}`;
  }
  const mode = def.inheritTools
    ? `继承主会话工具${def.tools && def.tools.length > 0 ? `（仅允许 ${def.tools.join(", ")}）` : ""}`
    : def.tools && def.tools.length > 0 ? `工具：${def.tools.join(", ")}` : "工具：默认只读（read, grep, find, ls）";
  const deny = def.denyTools.length > 0 ? `；禁止：${def.denyTools.join(", ")}` : "";
  const skills = def.skills.length > 0 ? `；技能：${def.skills.join(", ")}` : "";
  const model = def.model ? `；模型：${def.model}` : "";
  const thinking = def.thinking !== null ? `；思考：${def.thinking}` : "";
  const promptMode = def.systemPromptMode === "replace" ? "；替换系统提示" : "；追加系统提示";
  const context = def.inheritProjectContext === true
    ? "；继承项目上下文"
    : def.inheritProjectContext === false
      ? "；不继承项目上下文"
      : def.agentsMd ? "；包含 AGENTS.md" : "；不包含 AGENTS.md";
  const timeout = def.timeoutMs !== null ? `；超时：${formatTimeout(def.timeoutMs)}` : "";
  return `- ${def.name}：${def.description}\n  ${mode}${deny}${skills}${model}${thinking}${promptMode}${context}${timeout}`;
};

const formatSupervisorContact = (info: { runId: string; agent: string; origin: string }, message: string): string =>
  [
    `[ACP 子代理 ${info.agent}（${info.runId}）通过 contact_supervisor 发来消息]`,
    message,
    "",
    "这是后台 ACP 子代理的非阻塞进度/提问消息；请按需告知管理员，或通过 subagent_steer（运行中）或 subagent_resume（结束/停止后）向它补充指示。",
  ].join("\n");

/**
 * bearbot-subagent (DESIGN 7.12)：原生后台子代理扩展。
 * 派发立即返回、后台独立会话运行、完成后通过 bearbot SDK 的 prompt() 通知主回合；
 * 子代理会话不能再派发子代理，多阶段动态编排请走 workflow_run 主会话工具。
 * 不使用 pi.sendMessage 触发回合，避免 bearbot-im 的 claimRun 中止自定义消息并产生诊断。
 */
export default function bearbotSubagent(pi: ExtensionAPI): void {
  const trial = process.env.BEARBOT_TRIAL === "1";
  const bearbot = useBearbot(pi, { name: "bearbot-subagent" });
  const classifierBridge = useClassifierRuntime(pi, { name: "bearbot-subagent" });
  const reporter = new SubagentReporter(process.env.BEARBOT_AGENT_SOCKET ?? "", trial);
  const subagentSkillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "bearbot-subagent");
  const maxConcurrent = resolveMaxRuns();
  const running = new Map<string, SubagentRun>();
  let reservedSlots = 0;
  let applyScheduled = false;
  interface SlotWaiter {
    resolve: () => void;
    reject: (error: Error) => void;
    cleanup: () => void;
  }
  const slotWaiters: SlotWaiter[] = [];
  let lastOrigin: string | null = null;
  let latestCallableTools: ExtensionToolContext["tools"] = [];
  const seenCompletions = new Set<string>();
  const pendingNotifications = new Map<string, {
    origin: string;
    role: SubagentRole;
    items: SubagentCompletion[];
    timer: NodeJS.Timeout | null;
  }>();
  let lastDiagnosticAt = 0;

  pi.on("resources_discover", () => (existsSync(subagentSkillDir) ? { skillPaths: [subagentSkillDir] } : undefined));

  const drainSlotQueue = (): void => {
    while (running.size + reservedSlots < maxConcurrent && slotWaiters.length > 0) {
      const next = slotWaiters.shift();
      if (!next) break;
      reservedSlots += 1;
      next.cleanup();
      next.resolve();
    }
  };

  const acquireSlot = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("子代理等待槽位已取消"));
    }
    if (running.size + reservedSlots < maxConcurrent) {
      reservedSlots += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = slotWaiters.indexOf(waiter);
        if (idx >= 0) slotWaiters.splice(idx, 1);
        waiter.cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("子代理等待槽位已取消"));
      };
      const waiter: SlotWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      slotWaiters.push(waiter);
    });
  };

  const releaseSettledRun = (runId: string): void => {
    running.delete(runId);
    drainSlotQueue();
  };

  const report = (message: string, detail?: string): void => {
    const now = Date.now();
    if (now - lastDiagnosticAt < DIAGNOSTIC_THROTTLE_MS) return;
    lastDiagnosticAt = now;
    try {
      bearbot.diagnostic({
        level: "warning",
        message: `bearbot-subagent：${message}`,
        ...(detail === undefined ? {} : { detail }),
      });
    } catch {
      // 试运行或未连接时只丢弃诊断。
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
  const sessionDirOf = (cwd: string): string => subagentSessionDir(agentDir(), cwd);
  const notifyOrigin = (runOrigin?: string | null, turnOrigin?: string | null): string =>
    resolveNotificationOrigin(runOrigin, turnOrigin, process.env[NOTIFY_ORIGIN_ENV]);

  bearbot.onTurnStart((turn) => {
    if (turn.origin !== "") lastOrigin = turn.origin;
  });

  pi.events.on(BEARBOT_APPLY_SCHEDULED_EVENT, (raw: unknown) => {
    const event = raw as Partial<ApplyScheduledEvent> | null | undefined;
    if (!event || typeof event !== "object" || event.apiVersion !== 1) return;
    applyScheduled = true;
  });

  pi.events.on(BEARBOT_APPLY_BEFORE_EVENT, (raw: unknown) => {
    const event = raw as Partial<ApplyBeforeEvent> | null | undefined;
    if (!event || typeof event !== "object" || event.apiVersion !== 1 || typeof event.block !== "function") return;
    if (running.size === 0) return;
    const sample = [...running.keys()].slice(0, 3);
    const detail = `：${sample.join("、")}${running.size > sample.length ? " 等" : ""}`;
    event.block("bearbot-subagent", `有 ${running.size} 个正在运行的子代理${detail}，重启会中止它们`);
  });

  const flushCompletion = (key: string): void => {
    const entry = pendingNotifications.get(key);
    if (!entry) return;
    pendingNotifications.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.items.length === 0) return;
    if (entry.origin === "") return;
    const text = formatCompletionPrompt(entry.items);
    void bearbot.prompt({ role: entry.role, origin: entry.origin, text }).catch((error: unknown) => {
      const retained = entry.items
        .map((item) => `${item.runId}${item.artifactPath === "" ? "" : `（产物：${item.artifactPath}）`}`)
        .join("、");
      report(
        `子代理完成通知发送失败（结果保留在产物与 Web UI：${retained}）`,
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
    });
  };

  const enqueueCompletion = (completion: SubagentCompletion): void => {
    // 同一 run 恢复后会再次完成，用 runId + 恢复次数区分，避免恢复后的结果被去重吞掉。
    const key = `${completion.runId}:${completion.resumeCount}`;
    if (seenCompletions.has(key)) return;
    if (seenCompletions.size >= MAX_COMPLETION_QUEUE * 8) {
      const oldest = seenCompletions.values().next().value;
      if (oldest !== undefined) seenCompletions.delete(oldest);
    }
    seenCompletions.add(key);
    const origin = notifyOrigin(completion.origin);
    if (origin === "") {
      const artifact = completion.artifactPath === "" ? "" : `（产物：${completion.artifactPath}）`;
      report(
        `子代理 ${completion.runId} 已结束（${statusLabel(completion.status)}），但没有可用的通知来源，结果保留在产物与 Web UI${artifact}；在聊天回合内派发或配置 ${NOTIFY_ORIGIN_ENV} 后可发送完成通知`,
      );
      return;
    }
    // 同一来源与角色的结果才合并；不同角色不能进入同一个通知回合。
    const groupKey = `${origin}\u0000${completion.role}`;
    let entry = pendingNotifications.get(groupKey);
    if (!entry) {
      entry = { origin, role: completion.role, items: [], timer: null };
      pendingNotifications.set(groupKey, entry);
    }
    entry.items.push(completion);
    if (entry.items.length >= MAX_COMPLETION_QUEUE) {
      flushCompletion(groupKey);
      return;
    }
    if (!entry.timer) {
      // 并行子代理在 1.5s 窗口内完成时合并成一次通知，减少主会话回合数（沿用旧 bridge 的行为）。
      entry.timer = setTimeout(() => flushCompletion(groupKey), MERGE_DELAY_MS);
      entry.timer.unref();
    }
  };

  const resolveToolsFor = (
    def: SubagentDefinition,
    ctx: SubagentRuntimeContext,
    extraTools: readonly string[] = [],
  ): string[] => {
    const active = pi.getActiveTools();
    const callableTools = ctx.tools ?? latestCallableTools;
    // 同一进程内的父会话工具注册表：active 工具加可调用工具（含 deferred 的 mcp__* 工具）。
    const available = [...new Set([...active, ...callableTools.map((t) => t.name)])];
    if (def.transport === "acp") {
      const { tools: acpTools, unresolved } = resolveAcpHostToolsDetailed(def, available, extraTools);
      if (unresolved.length > 0) {
        const hint = unresolved.some(isMcpToolSelector) ? "；MCP 工具形如 mcp__<server>__<tool>，请确认父会话已连接对应服务器" : "";
        throw new Error(`ACP 子代理 ${def.name} 的以下宿主工具选择器没有匹配到父会话工具注册表：${unresolved.join(", ")}${hint}`);
      }
      return acpTools;
    }
    const { tools: toolNames, unresolved } = resolveSubagentToolsDetailed(def, active, available, extraTools);
    if (unresolved.length > 0) {
      const hint = unresolved.some(isMcpToolSelector) ? "；MCP 工具形如 mcp__<server>__<tool>，请确认父会话已连接对应服务器" : "";
      throw new Error(`子代理 ${def.name} 的以下工具选择器没有匹配到父会话工具注册表：${unresolved.join(", ")}${hint}`);
    }
    if (toolNames.length === 0) {
      throw new Error(`子代理 ${def.name} 可用工具为空，请检查 tools / denyTools 配置`);
    }
    const forbidden = new Set<string>(FORBIDDEN_SUBAGENT_TOOLS);
    if (toolNames.some((name) => forbidden.has(name))) {
      throw new Error("子代理不能继承递归派发、恢复/停止或工具编排工具");
    }
    return toolNames;
  };

  const requireClassifierRuntime = (): ClassifierRuntimeApi => {
    const api = classifierBridge.getRuntime();
    if (!api) throw new Error("bearbot-im 的 classifier 服务尚未连接，无法确定子代理权限");
    return api;
  };

  const resolveTurnAuthority = (instruction?: string): {
    role: SubagentRole;
    enforced: boolean;
    classifier?: { api: ClassifierRuntimeApi; context: SubagentClassifierContext };
  } => {
    const api = requireClassifierRuntime();
    const base = api.captureCurrentContext();
    const trimmed = instruction?.trim();
    const context: SubagentClassifierContext = base.role === "member" && trimmed
      ? { ...base, messages: [...base.messages, { from: "恢复指令", role: "member", text: trimmed }] }
      : base;
    return {
      role: context.role,
      enforced: context.role === "member" && api.isEnabled(),
      ...(context.role === "member" ? { classifier: { api, context } } : {}),
    };
  };

  const isMemberEnforced = (): boolean => {
    const api = requireClassifierRuntime();
    return api.captureCurrentContext().role === "member" && api.isEnabled();
  };

  const buildDeps = (
    ctx: SubagentRuntimeContext,
    cwd: string,
    classifier: { api: ClassifierRuntimeApi; context: SubagentClassifierContext } | undefined,
    resolvedModel: ExtensionToolContext["model"] | undefined,
    role: SubagentRole,
  ): SubagentRunDeps => {
    const sessionDir = sessionDirOf(cwd);
    return {
      cwd,
      agentDir: agentDir(),
      workspaceDir: workspaceDirOf(ctx),
      sessionDir,
      parentTools: ctx.tools ?? latestCallableTools,
      parentToolInfos: pi.getAllTools(),
      model: resolvedModel ?? ctx.model,
      modelRegistry: ctx.modelRegistry,
      thinkingLevel: ctx.thinkingLevel,
      parentSessionFile: ctx.sessionManager.getSessionFile() ?? null,
      ...(classifier ? { classifier } : {}),
      contactSupervisor: async (message, info) => {
        const origin = notifyOrigin(info.origin, lastOrigin);
        if (origin === "") {
          throw new Error(`没有可用的通知来源：请在聊天回合内派发，或在 [agent.env] 配置 ${NOTIFY_ORIGIN_ENV}`);
        }
        await bearbot.prompt({
          role,
          origin,
          text: formatSupervisorContact(info, message),
        });
      },
    };
  };

  const launch = (
    def: SubagentDefinition,
    task: string,
    ctx: ExtensionToolContext,
    timeoutOverride?: number,
    extraTools: readonly string[] = [],
    attachedFiles: readonly string[] = [],
    modelOverride?: string,
  ): { run: SubagentRun; toolNames: string[]; timeoutMs: number; modelRef?: string } => {
    if (trial) throw new Error("试运行中不能派发子代理");
    if (isSubagentSession(ctx.sessionManager.getSessionId())) {
      throw new Error("子代理不能再派发子代理；需要多阶段编排请在主会话使用 workflow_run 或直接调用 subagent 工具");
    }
    if (applyScheduled) {
      throw new Error("已安排本轮结束后重启，不能再派发新的子代理；请等待重启完成后再试");
    }
    if (running.size + reservedSlots >= maxConcurrent) {
      throw new Error(`同时运行的子代理已达上限 ${maxConcurrent}，请等待已有子代理完成后再派发`);
    }
    const resolvedModel = resolveSubagentModel({
      transport: def.transport,
      callModel: modelOverride,
      defModel: def.model,
      fallbackModel: ctx.model,
      modelRegistry: ctx.modelRegistry,
    });
    const auth = resolveTurnAuthority();
    if (auth.enforced && def.transport === "acp") {
      throw new Error("member 权限下且 classifier 开启时不能运行外部 ACP 后端子代理，请由管理员发起");
    }
    const timeoutMs = resolveTimeoutMs(def, timeoutOverride);
    const deps = buildDeps(ctx, ctx.cwd, auth.classifier, resolvedModel, auth.role);
    const toolNames = resolveToolsFor(def, ctx, extraTools);
    const origin = notifyOrigin(undefined, lastOrigin);
    const run = new SubagentRun({
      def,
      task,
      origin,
      attachedFiles: [...attachedFiles],
      deps,
      reporter,
      onComplete: enqueueCompletion,
      onSettled: releaseSettledRun,
      timeoutMs,
      role: auth.role,
    });
    running.set(run.runId, run);
    run.start(toolNames);
    const modelRef = resolvedModel ? formatModelRef(resolvedModel) : undefined;
    return { run, toolNames, timeoutMs, ...(modelRef === undefined ? {} : { modelRef }) };
  };

  const resumableHint = (sessionDir: string): string => {
    const records = listRunRecords(sessionDir)
      .filter((record) => isResumableStatus(record.status) || record.status === "running")
      .slice(0, 5);
    if (records.length === 0) return "";
    return `\n可恢复的运行：\n${records.map((r) =>
      `- ${r.runId}（${r.agent}）：${statusLabel(r.status)}，任务：${r.task.length > 60 ? `${r.task.slice(0, 60)}…` : r.task}`,
    ).join("\n")}`;
  };

  const launchResume = (
    ref: string,
    ctx: ExtensionToolContext,
    options: { instruction?: string; timeoutMs?: number; model?: string },
  ): { run: SubagentRun; agent: string; toolNames: string[]; timeoutMs: number; resumeCount: number; modelRef?: string } => {
    if (trial) throw new Error("试运行中不能恢复子代理");
    if (isSubagentSession(ctx.sessionManager.getSessionId())) {
      throw new Error("子代理不能再恢复其他子代理；需要继续任务请在主会话使用 subagent_resume");
    }
    if (applyScheduled) {
      throw new Error("已安排本轮结束后重启，不能再恢复或派发子代理；请等待重启完成后再试");
    }
    if (running.size + reservedSlots >= maxConcurrent) {
      throw new Error(`同时运行的子代理已达上限 ${maxConcurrent}，请等待已有子代理完成后再恢复`);
    }
    const sessionDir = sessionDirOf(ctx.cwd);
    const found = findRunRecord(sessionDir, ref, ctx.cwd);
    if (!found) {
      throw new Error(`找不到可恢复的子代理：${ref}（需要 runId、sessionId 或保留的 subagent- 会话文件路径）${resumableHint(sessionDir)}`);
    }
    let record = found.record;
    if (running.has(record.runId)) {
      throw new Error(`子代理 ${record.runId} 正在运行中，不需要恢复`);
    }
    if (record.status === "completed" && (!options.instruction || options.instruction.trim() === "")) {
      throw new Error(`子代理 ${record.runId} 已完成，继续执行必须提供非空 instruction 说明后续要求`);
    }
    if (record.status === "running") {
      // 本进程 running 表里没有它（多进程共享 agentDir 或 session_start 尚未收敛）：按会话重启中断收敛为 stopped。
      record = staleStoppedRecord(record);
      try {
        writeRunRecord(sessionDir, record);
      } catch {
        // 元数据写入失败不阻断恢复，结束时仍会重写。
      }
    }
    const { agents, errors } = loadDefinitions(ctx.cwd, agentDir());
    const def = agents.find((a) => a.name === record.agent);
    if (!def) {
      const available = agents.map((a) => a.name).join(", ") || "无";
      const detail = errors.length > 0 ? `\n定义加载错误：\n${errors.join("\n")}` : "";
      throw new Error(`没有名为 ${record.agent} 的子代理定义，无法恢复 ${record.runId}。可用：${available}${detail}`);
    }
    const recordBackend = record.backend ?? "pi";
    if (recordBackend !== def.transport) {
      throw new Error(`运行 ${record.runId} 的后端是 ${recordBackend}，但定义 ${def.name} 现在是 ${def.transport}，无法恢复`);
    }
    if (def.transport === "pi" && !existsSync(found.sessionFile)) {
      throw new Error(`子代理 ${record.runId} 的会话文件不存在，无法恢复：${found.sessionFile}`);
    }
    const resolvedModel = resolveSubagentModel({
      transport: def.transport,
      callModel: options.model,
      defModel: def.model,
      fallbackModel: ctx.model,
      modelRegistry: ctx.modelRegistry,
    });
    const auth = resolveTurnAuthority(options.instruction);
    const recordRole: SubagentRole = record.role ?? "member";
    if (auth.enforced && recordRole === "admin") {
      throw new Error("member 回合不能恢复管理员创建的子代理，请由管理员发起");
    }
    if (auth.enforced && def.transport === "acp") {
      throw new Error("member 权限下且 classifier 开启时不能恢复外部 ACP 后端子代理，请由管理员发起");
    }
    let opened: SessionManager | undefined;
    if (def.transport === "pi") {
      try {
        opened = SessionManager.open(found.sessionFile, sessionDir);
      } catch (error) {
        throw new Error(`打开子代理会话失败：${error instanceof Error ? error.message : String(error)}`);
      }
      if (opened.getSessionId() !== record.sessionId) {
        throw new Error(`会话文件与运行记录不匹配：${opened.getSessionId()} ≠ ${record.sessionId}`);
      }
    }
    const cwd = (opened?.getCwd() || record.cwd || ctx.cwd);
    if (!existsSync(cwd)) {
      throw new Error(`子代理原工作目录不存在，无法恢复：${cwd}`);
    }
    const timeoutMs = resolveTimeoutMs(def, options.timeoutMs);
    const toolNames = resolveToolsFor(def, ctx);
    const deps = buildDeps(ctx, cwd, auth.classifier, resolvedModel, auth.role);
    const resumeCount = record.resumeCount + 1;
    const run = new SubagentRun({
      def,
      task: record.task,
      origin: notifyOrigin(record.origin, lastOrigin),
      deps,
      reporter,
      onComplete: enqueueCompletion,
      onSettled: releaseSettledRun,
      timeoutMs,
      role: auth.role,
      resumeRecord: record,
      ...(opened ? { sessionManager: opened } : {}),
      prompt: buildResumePrompt(record, options.instruction),
      ...(options.instruction === undefined ? {} : { resumeInstruction: options.instruction }),
    });
    running.set(run.runId, run);
    run.start(toolNames);
    const modelRef = resolvedModel ? formatModelRef(resolvedModel) : undefined;
    return { run, agent: def.name, toolNames, timeoutMs, resumeCount, ...(modelRef === undefined ? {} : { modelRef }) };
  };

  pi.registerTool({
    name: "subagent",
    label: "派发子代理",
    description: "异步派发一个后台子代理执行任务，立即返回 runId，不阻塞当前回合。子代理在独立会话中运行（同进程 pi 或定义声明 transport: acp 的外部 ACP agent），完成后通过通知回合把结果发回主会话；子代理不能再派发子代理。agent 必须是 subagent_list 返回的定义名；task 是完整具体的任务说明。model 可按次覆盖 pi 后端模型（格式 <provider>/<modelId> 或唯一 <modelId>，高于定义 model 与主会话当前模型；ACP 后端由外部命令自行管理模型，传 model 会报错）。默认超时 5 小时，可用 timeoutMs 按次覆盖（毫秒）。attachedFiles 是主代理强调的相关文件路径数组；pi 后端写入子代理任务提示，ACP 后端按逗号 join 到环境变量 BEARBOT_SUBAGENT_ATTACHED_FILES（不写进提示词，交由 ACP agent 自行处理）。extraTools 可按次在定义允许的工具基础上追加工具名、通配模式或 mcp:<服务器> 选择器（pi 与 ACP 后端都支持；ACP 后端只追加宿主侧扩展/MCP 工具，不暴露宿主内建读写/shell 工具），仍受定义 denyTools 与禁止工具约束。可用定义与工具限制请先调用 subagent_list 查看。",
    promptSnippet: "派发、引导、恢复与停止后台子代理（subagent、subagent_list、subagent_steer、subagent_resume、subagent_stop）",
    promptGuidelines: [
      "subagent 调用会立即返回 runId，后台完成后主会话会收到结果通知；不要等待或轮询它。",
      "子代理不能再派发子代理；需要多阶段子任务编排时在主会话使用 workflow_run 或直接调用 subagent。",
      "子代理完成、失败、超时或停止后都会保留会话与产物；需要基于已有上下文继续推进后续任务，或在中断后接着执行时，用 subagent_resume 传 runId（已完成运行需传非空 instruction 说明后续要求）。",
      "默认超时 5 小时（18000000ms）；默认不合适时可用 timeoutMs 覆盖，或在该子代理的定义里配置 timeoutMs。",
      "主代理有需要强调的文件时传 attachedFiles（字符串数组）；pi 后端写入任务提示，ACP 后端按逗号 join 到环境变量 BEARBOT_SUBAGENT_ATTACHED_FILES（不进提示词，由 ACP agent 自行处理）。",
      "需要临时增加工具时传 extraTools（在定义允许的工具基础上追加；ACP 后端同样支持，但不会暴露宿主内建读写/shell 工具）；递归派发、恢复/停止与 codemode/tool_search 等编排工具即使传入也不会开放。",
      "ACP 后端子代理自带文件与 shell 工具，宿主只向它暴露定义 tools 声明的及 extraTools 按次追加的宿主侧工具和 contact_supervisor；需要多阶段开发、审查与修复编排时在主会话使用 workflow_run，后台完成后由完成通知继续，不要轮询等待。",
    ],
    parameters: Type.Object({
      agent: Type.String({ minLength: 1, description: "子代理定义名（见 subagent_list）" }),
      task: Type.String({ minLength: 1, description: "完整、可独立执行的任务说明" }),
      model: Type.Optional(Type.String({ minLength: 1, description: "可选：按次指定 pi 后端模型（<provider>/<modelId> 或唯一 <modelId>），高于定义 model 与主会话当前模型；ACP 后端不支持" })),
      timeoutMs: Type.Optional(Type.Number({ description: "可选单次运行超时（毫秒，正整数）；默认 5 小时（18000000）" })),
      attachedFiles: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
        description: "可选：主代理强调的相关文件路径列表；pi 后端写入子代理任务提示，ACP 后端按逗号 join 到环境变量 BEARBOT_SUBAGENT_ATTACHED_FILES（不进提示词）",
      })),
      extraTools: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
        description: "可选：仅本次生效、在定义允许的工具基础上追加的工具名/通配模式/mcp:<server> 选择器数组；仍受 denyTools 与禁用工具约束",
      })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    executionMode: "sequential",
    prepareLoadout(loadout) {
      latestCallableTools = loadout.callable;
      return undefined;
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const task = params.task.trim();
      if (task === "") throw new Error("task 不能为空");
      const agentName = params.agent.trim();
      if (agentName === "") throw new Error("agent 不能为空");
      if (params.timeoutMs !== undefined && parsePositiveMs(params.timeoutMs) === null) {
        throw new Error("timeoutMs 必须是正整数（毫秒）");
      }
      const extraTools = normalizeToolSelectors(params.extraTools);
      if (extraTools === null) throw new Error("extraTools 必须是字符串数组");
      const attachedFiles = normalizeAttachedFiles(params.attachedFiles);
      if (attachedFiles === null) throw new Error("attachedFiles 必须是非空字符串数组，且每项不能包含 NUL 或换行");
      const { agents, errors } = loadDefinitions(ctx.cwd, agentDir());
      const def = agents.find((a) => a.name === agentName);
      if (!def) {
        const available = agents.map((a) => a.name).join(", ") || "无";
        const detail = errors.length > 0 ? `\n定义加载错误：\n${errors.join("\n")}` : "";
        throw new Error(`没有名为 ${agentName} 的子代理定义。可用：${available}${detail}`);
      }
      const { run, toolNames, timeoutMs, modelRef } = launch(def, task, ctx, params.timeoutMs, extraTools, attachedFiles, params.model);
      const backend = def.transport === "acp" ? "（ACP 后端）" : "";
      const toolsLabel = def.transport === "acp" ? "宿主工具" : "可用工具";
      const modelLine = modelRef ? `\n模型：${modelRef}。` : "";
      return toolResult(
        `已异步派发子代理 ${def.name}${backend}（runId：${run.runId}）。${modelLine}\n${toolsLabel}：${toolNames.join(", ")}。\n超时：${formatTimeout(timeoutMs)}（${timeoutMs}ms）。\n子代理正在后台运行，完成后结果会自动通知；当前回合不需要等待，可以继续处理其他事情。`,
        {
          runId: run.runId,
          agent: def.name,
          backend: def.transport,
          ...(modelRef === undefined ? {} : { model: modelRef }),
          tools: toolNames,
          timeoutMs,
        },
      );
    },
  });

  pi.registerTool({
    name: "subagent_list",
    label: "子代理定义与可恢复运行",
    description: "列出工作区 .pi/agents 与 agent 目录 agents 下可用的后台子代理定义、后端（pi/ACP）、工具限制与加载错误，以及保留的可恢复运行。只读操作，不派发任何子代理。",
    promptSnippet: "查看可用子代理定义与可恢复运行（subagent_list）",
    parameters: Type.Object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    prepareLoadout(loadout) {
      latestCallableTools = loadout.callable;
      return undefined;
    },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const { agents, errors } = loadDefinitions(ctx.cwd, agentDir());
      const sessionDir = sessionDirOf(ctx.cwd);
      const resumable = listRunRecords(sessionDir).filter((r) => isResumableStatus(r.status)).slice(0, 10);
      const lines = [
        agents.length === 0 ? "当前没有可用的子代理定义。" : `可用子代理定义（${agents.length} 个）：`,
        ...agents.map(formatDefinition),
        ...(errors.length > 0 ? ["", `定义加载错误（${errors.length} 条）：`, ...errors.map((e) => `- ${e}`)] : []),
        ...(resumable.length > 0
          ? [
            "",
            `可恢复的运行（${resumable.length} 个，最近在前）：`,
            ...resumable.map((r) =>
              `- ${r.runId}（${r.agent}）：${statusLabel(r.status)}，恢复 ${r.resumeCount} 次；任务：${r.task.length > 80 ? `${r.task.slice(0, 80)}…` : r.task}`,
            ),
          ]
          : []),
        "",
        "定义文件位置：<workspace>/.pi/agents/*.md 与 <agentDir>/agents/*.md（同名时工作区覆盖全局）。",
      ];
      return toolResult(lines.join("\n"), {
        agents: agents.map(toPublicSubagentDefinition),
        errors,
        resumable,
      });
    },
  });

  pi.registerTool({
    name: "subagent_resume",
    label: "恢复子代理",
    description: "基于保留的子代理会话与运行记录恢复已完成、失败、超时或停止的子代理，立即返回并在后台基于原上下文继续执行。保留原上下文、工作目录与已完成改动，不重复已完成步骤；恢复已完成（completed）的子代理时必须传入非空 instruction 说明后续要求，恢复失败、超时或停止的子代理时 instruction 可选；子代理不能恢复其他子代理。pi 后端打开保留的会话文件；ACP 后端重新启动外部 ACP agent，优先使用 session/resume，其次 session/load，agent 不支持或原会话未建立时新建 ACP 会话并在继续提示里重述原任务与后续/补充要求（远程上下文丢失但工作区改动保留）。可用 runId、sessionId（subagent-<runId>）或保留的会话 .jsonl 文件路径定位；可使用 subagent_list 查看可恢复的 runId。",
    promptSnippet: "恢复或基于原上下文继续已有后台子代理（subagent_resume）",
    promptGuidelines: [
      "subagent_resume 立即返回，后台恢复后完成后会发通知；不要轮询等待。",
      "恢复会沿用原 runId 与会话历史，模型根据已有上下文继续，不会重新发送 <subagent-task> 任务块（继续提示里会重述原任务）；恢复已完成的子代理时必须提供 instruction 说明后续要求。",
      "pi 后端恢复按 参数 model > 定义 model > 当前主会话模型 解析模型，并沿用该定义的工具配置；原工作目录、会话文件与工作区改动都会保留。",
    ],
    parameters: Type.Object({
      runId: Type.String({ minLength: 1, description: "要恢复的 runId（sa-…）、sessionId（subagent-sa-…）或保留的 subagent-*.jsonl 会话路径" }),
      instruction: Type.Optional(Type.String({ description: "后续或补充指令；恢复已完成（completed）的子代理时必填，说明基于原上下文要继续完成的工作；恢复失败/超时/停止的子代理时省略则从上次停下的位置继续" })),
      model: Type.Optional(Type.String({ minLength: 1, description: "可选：指定本次恢复使用的 pi 后端模型（<provider>/<modelId> 或唯一 <modelId>）；ACP 后端不支持" })),
      timeoutMs: Type.Optional(Type.Number({ description: "可选本次恢复的超时（毫秒，正整数）；默认沿用定义/全局配置（5 小时）" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.timeoutMs !== undefined && parsePositiveMs(params.timeoutMs) === null) {
        throw new Error("timeoutMs 必须是正整数（毫秒）");
      }
      const ref = params.runId.trim();
      if (ref === "") throw new Error("runId 不能为空");
      const { run, agent, toolNames, timeoutMs, resumeCount, modelRef } = launchResume(ref, ctx, {
        instruction: params.instruction,
        timeoutMs: params.timeoutMs,
        model: params.model,
      });
      const modelLine = modelRef ? `\n模型：${modelRef}。` : "";
      return toolResult(
        `已恢复子代理 ${agent}（runId：${run.runId}，第 ${resumeCount} 次恢复）。${modelLine}\n可用工具：${toolNames.join(", ")}。\n超时：${formatTimeout(timeoutMs)}（${timeoutMs}ms）。\n子代理正在后台基于原会话继续执行，完成后结果会自动通知；当前回合不需要等待。`,
        {
          runId: run.runId,
          sessionId: run.sessionId,
          agent,
          resumeCount,
          ...(modelRef === undefined ? {} : { model: modelRef }),
          tools: toolNames,
          timeoutMs,
        },
      );
    },
  });

  pi.registerTool({
    name: "subagent_steer",
    label: "引导子代理",
    description: "向正在运行的后台子代理发送实时引导指令（宿主 → 子代理/远程 ACP agent），不停止运行记录，立即返回。pi 后端调用会话 steer()；ACP 后端取消当前轮次并在同一 ACP 会话中带上新指示继续执行。若子代理已结束或停止，请改用 subagent_resume。",
    promptSnippet: "向运行中的后台子代理发送实时引导（subagent_steer）",
    parameters: Type.Object({
      runId: Type.String({ minLength: 1, description: "正在运行的 runId（sa-…）或 sessionId（subagent-sa-…）" }),
      message: Type.String({ minLength: 1, description: "要发送给子代理的引导指令" }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (trial) throw new Error("试运行中不能引导子代理");
      if (isSubagentSession(ctx.sessionManager.getSessionId())) {
        throw new Error("子代理不能引导其他子代理");
      }
      const raw = params.runId.trim();
      const runId = runIdFromSubagentSessionId(raw) ?? raw;
      const run = running.get(runId);
      if (!run) throw new Error(`没有正在运行的子代理：${raw}`);
      if (run.role === "admin" && isMemberEnforced()) {
        throw new Error("member 回合不能引导管理员创建的子代理，请由管理员发起");
      }
      const message = params.message.trim();
      if (message === "") throw new Error("message 不能为空");
      await run.steer(message);
      return toolResult(
        `已向子代理 ${run.runId} 发送引导指令；子代理会在当前会话内按新指示继续执行。`,
        { runId: run.runId, sessionId: run.sessionId, backend: run.backend },
      );
    },
  });

  pi.registerTool({
    name: "subagent_stop",
    label: "停止子代理",
    description: "停止一个正在运行的后台子代理，保留其会话、上下文与工作区改动，之后可用 subagent_resume 按 runId 继续。",
    promptSnippet: "停止正在运行的后台子代理（subagent_stop）",
    parameters: Type.Object({
      runId: Type.String({ minLength: 1, description: "正在运行的 runId（sa-…）或 sessionId（subagent-sa-…）" }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (trial) throw new Error("试运行中不能停止子代理");
      if (isSubagentSession(ctx.sessionManager.getSessionId())) {
        throw new Error("子代理不能停止其他子代理");
      }
      const raw = params.runId.trim();
      const runId = runIdFromSubagentSessionId(raw) ?? raw;
      const run = running.get(runId);
      if (!run) throw new Error(`没有正在运行的子代理：${raw}`);
      if (run.role === "admin" && isMemberEnforced()) {
        throw new Error("member 回合不能停止管理员创建的子代理，请由管理员发起");
      }
      run.stop("stopped", "已手动停止子代理");
      return toolResult(
        `已请求停止子代理 ${run.runId}；会话、上下文与工作区改动会保留，可用 subagent_resume（runId：${run.runId}）继续。`,
        { runId: run.runId, sessionId: run.sessionId },
      );
    },
  });

  pi.on("session_start", () => {
    if (trial) return;
    const cwd = process.env.BEARBOT_WORKSPACE_DIR ?? process.cwd();
    const stale = reconcileStaleRuns(sessionDirOf(cwd), new Set(running.keys()));
    for (const record of stale) {
      reporter.publish({
        runId: record.runId,
        ts: Date.now(),
        kind: "stopped",
        agent: record.agent,
        task: record.task,
        origin: record.origin,
        sessionFile: record.sessionFile,
        ...(record.artifactPath === undefined ? {} : { artifactPath: record.artifactPath }),
        ...(record.resumeCount > 0 ? { resumeCount: record.resumeCount } : {}),
        resumable: true,
        ...(record.error === undefined ? {} : { error: record.error }),
        ...(record.workflowId === undefined ? {} : { workflowId: record.workflowId }),
        ...(record.workflowPhase === undefined ? {} : { workflowPhase: record.workflowPhase }),
        turns: record.turns,
        toolCalls: record.toolCalls,
        totalTokens: record.totalTokens,
      });
    }
  });

  const createWorkflowScope = (workflowId: string, seedRunIds: readonly string[] = []): ScopedSubagentController => {
    const ownedRuns = new Set<string>(seedRunIds.filter((id) => typeof id === "string" && id.trim() !== ""));
    const activeRuns = new Map<string, SubagentRun>();
    const pendingControllers = new Set<AbortController>();

    const assertOwned = (runId: string): void => {
      if (!ownedRuns.has(runId)) {
        throw new Error(`工作流 ${workflowId} 无权操作非本工作流派发的子代理：${runId}`);
      }
    };

    const waitWithScopeSignal = async (callerSignal?: AbortSignal): Promise<void> => {
      const local = new AbortController();
      pendingControllers.add(local);
      const onCallerAbort = (): void => {
        if (!local.signal.aborted) {
          local.abort(callerSignal?.reason instanceof Error ? callerSignal.reason : new Error("工作流已取消"));
        }
      };
      if (callerSignal?.aborted) onCallerAbort();
      else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      try {
        await acquireSlot(local.signal);
      } finally {
        callerSignal?.removeEventListener("abort", onCallerAbort);
        pendingControllers.delete(local);
      }
    };

    const wrapHandle = (
      run: SubagentRun,
      agentName: string,
      toolNames: string[],
      timeoutMs: number,
      done: Promise<SubagentBridgeCompletion>,
      modelRef?: string,
    ): SubagentBridgeHandle => ({
      runId: run.runId,
      sessionId: run.sessionId,
      agent: agentName,
      backend: run.backend,
      ...(modelRef === undefined ? {} : { model: modelRef }),
      tools: toolNames,
      timeoutMs,
      done,
      steer: async (message: string) => {
        const trimmed = message.trim();
        if (trimmed === "") throw new Error("message 不能为空");
        await run.steer(trimmed);
      },
      stop: (reason?: string) => {
        run.stop("stopped", reason ?? "工作流请求停止子代理");
      },
    });

    return {
      workflowId,
      listDefinitions: (cwd: string) => {
        const { agents, errors } = loadDefinitions(cwd, agentDir());
        return { agents: agents.map(toPublicSubagentDefinition), errors };
      },
      spawn: async (req) => {
        if (trial) throw new Error("试运行中不能派发子代理");
        if (isSubagentSession(req.ctx.sessionManager.getSessionId())) {
          throw new Error("子代理不能再派发子代理");
        }
        const task = req.task.trim();
        if (task === "") throw new Error("task 不能为空");
        const agentName = req.agent.trim();
        if (agentName === "") throw new Error("agent 不能为空");
        if (req.timeoutMs !== undefined && parsePositiveMs(req.timeoutMs) === null) {
          throw new Error("timeoutMs 必须是正整数（毫秒）");
        }
        const extraTools = normalizeToolSelectors(req.extraTools);
        if (extraTools === null) throw new Error("extraTools 必须是字符串数组");
        const { agents, errors } = loadDefinitions(req.ctx.cwd, agentDir());
        const def = agents.find((a) => a.name === agentName);
        if (!def) {
          const available = agents.map((a) => a.name).join(", ") || "无";
          const detail = errors.length > 0 ? `\n定义加载错误：\n${errors.join("\n")}` : "";
          throw new Error(`没有名为 ${agentName} 的子代理定义。可用：${available}${detail}`);
        }
        const resolvedModel = resolveSubagentModel({
          transport: def.transport,
          callModel: req.model,
          workflowModel: req.defaultModel,
          defModel: def.model,
          fallbackModel: req.ctx.model,
          modelRegistry: req.ctx.modelRegistry,
        });
        const modelRef = resolvedModel ? formatModelRef(resolvedModel) : undefined;
        const timeoutMs = resolveTimeoutMs(def, req.timeoutMs);
        const toolNames = resolveToolsFor(def, req.ctx, extraTools);
        await waitWithScopeSignal(req.signal);
        let run: SubagentRun;
        let resolveDone!: (completion: SubagentBridgeCompletion) => void;
        const done = new Promise<SubagentBridgeCompletion>((resolve) => {
          resolveDone = resolve;
        });
        try {
          if (req.signal?.aborted) {
            throw req.signal.reason instanceof Error ? req.signal.reason : new Error("工作流已取消");
          }
          const deps = buildDeps(req.ctx, req.ctx.cwd, undefined, resolvedModel, "admin");
          const origin = notifyOrigin(req.origin, lastOrigin);
          run = new SubagentRun({
            def,
            task,
            origin,
            deps,
            reporter,
            onComplete: () => {
              // 工作流内部子代理完成由工作流引擎接收，不单独向主会话发送完成通知。
            },
            onFinished: (completion) => {
              activeRuns.delete(completion.runId);
              resolveDone(completion);
            },
            onSettled: releaseSettledRun,
            timeoutMs,
            role: "admin",
            workflow: { id: workflowId, phase: req.phase },
          });
          running.set(run.runId, run);
          reservedSlots -= 1;
        } catch (error) {
          reservedSlots -= 1;
          drainSlotQueue();
          throw error;
        }
        ownedRuns.add(run.runId);
        activeRuns.set(run.runId, run);
        run.start(toolNames);
        return wrapHandle(run, def.name, toolNames, timeoutMs, done, modelRef);
      },
      resume: async (req) => {
        if (trial) throw new Error("试运行中不能恢复子代理");
        if (isSubagentSession(req.ctx.sessionManager.getSessionId())) {
          throw new Error("子代理不能再恢复其他子代理");
        }
        if (req.timeoutMs !== undefined && parsePositiveMs(req.timeoutMs) === null) {
          throw new Error("timeoutMs 必须是正整数（毫秒）");
        }
        const ref = req.runId.trim();
        if (ref === "") throw new Error("runId 不能为空");
        const sessionDir = sessionDirOf(req.ctx.cwd);
        const found = findRunRecord(sessionDir, ref, req.ctx.cwd);
        if (!found) {
          throw new Error(`找不到可恢复的子代理：${ref}`);
        }
        let record = found.record;
        if (!ownedRuns.has(record.runId) && record.workflowId !== workflowId) {
          throw new Error(`工作流 ${workflowId} 无权恢复不属于本工作流的子代理：${record.runId}`);
        }
        if (running.has(record.runId)) {
          throw new Error(`子代理 ${record.runId} 正在运行中，不需要恢复`);
        }
        if (record.status === "completed" && (!req.instruction || req.instruction.trim() === "")) {
          throw new Error(`子代理 ${record.runId} 已完成，继续执行必须提供非空 instruction 说明后续要求`);
        }
        if (record.status === "running") {
          record = staleStoppedRecord(record);
          try {
            writeRunRecord(sessionDir, record);
          } catch {
            // 元数据写入失败不阻断恢复，结束时仍会重写。
          }
        }
        const { agents, errors } = loadDefinitions(req.ctx.cwd, agentDir());
        const def = agents.find((a) => a.name === record.agent);
        if (!def) {
          const available = agents.map((a) => a.name).join(", ") || "无";
          const detail = errors.length > 0 ? `\n定义加载错误：\n${errors.join("\n")}` : "";
          throw new Error(`没有名为 ${record.agent} 的子代理定义，无法恢复 ${record.runId}。可用：${available}${detail}`);
        }
        const recordBackend = record.backend ?? "pi";
        if (recordBackend !== def.transport) {
          throw new Error(`运行 ${record.runId} 的后端是 ${recordBackend}，但定义 ${def.name} 现在是 ${def.transport}，无法恢复`);
        }
        if (def.transport === "pi" && !existsSync(found.sessionFile)) {
          throw new Error(`子代理 ${record.runId} 的会话文件不存在，无法恢复：${found.sessionFile}`);
        }
        const resolvedModel = resolveSubagentModel({
          transport: def.transport,
          callModel: req.model,
          workflowModel: req.defaultModel,
          defModel: def.model,
          fallbackModel: req.ctx.model,
          modelRegistry: req.ctx.modelRegistry,
        });
        const modelRef = resolvedModel ? formatModelRef(resolvedModel) : undefined;
        const timeoutMs = resolveTimeoutMs(def, req.timeoutMs);
        const toolNames = resolveToolsFor(def, req.ctx);
        await waitWithScopeSignal(req.signal);
        let run: SubagentRun;
        let resolveDone!: (completion: SubagentBridgeCompletion) => void;
        const done = new Promise<SubagentBridgeCompletion>((resolve) => {
          resolveDone = resolve;
        });
        try {
          if (req.signal?.aborted) {
            throw req.signal.reason instanceof Error ? req.signal.reason : new Error("工作流已取消");
          }
          let opened: SessionManager | undefined;
          if (def.transport === "pi") {
            opened = SessionManager.open(found.sessionFile, sessionDir);
            if (opened.getSessionId() !== record.sessionId) {
              throw new Error(`会话文件与运行记录不匹配：${opened.getSessionId()} ≠ ${record.sessionId}`);
            }
          }
          const cwd = opened?.getCwd() || record.cwd || req.ctx.cwd;
          if (!existsSync(cwd)) {
            throw new Error(`子代理原工作目录不存在，无法恢复：${cwd}`);
          }
          const deps = buildDeps(req.ctx, cwd, undefined, resolvedModel, "admin");
          run = new SubagentRun({
            def,
            task: record.task,
            origin: notifyOrigin(req.origin ?? record.origin, lastOrigin),
            deps,
            reporter,
            onComplete: () => {
              // 工作流内部恢复不单独唤醒主会话。
            },
            onFinished: (completion) => {
              activeRuns.delete(completion.runId);
              resolveDone(completion);
            },
            onSettled: releaseSettledRun,
            timeoutMs,
            role: "admin",
            workflow: { id: workflowId, phase: req.phase },
            resumeRecord: record,
            ...(opened ? { sessionManager: opened } : {}),
            prompt: buildResumePrompt(record, req.instruction),
            ...(req.instruction === undefined ? {} : { resumeInstruction: req.instruction }),
          });
          running.set(run.runId, run);
          reservedSlots -= 1;
        } catch (error) {
          reservedSlots -= 1;
          drainSlotQueue();
          throw error;
        }
        ownedRuns.add(run.runId);
        activeRuns.set(run.runId, run);
        run.start(toolNames);
        return wrapHandle(run, def.name, toolNames, timeoutMs, done, modelRef);
      },
      steer: async (rawRunId: string, message: string) => {
        const runId = runIdFromSubagentSessionId(rawRunId.trim()) ?? rawRunId.trim();
        assertOwned(runId);
        const run = activeRuns.get(runId);
        if (!run) throw new Error(`工作流 ${workflowId} 中没有正在运行的子代理：${rawRunId}`);
        const trimmed = message.trim();
        if (trimmed === "") throw new Error("message 不能为空");
        await run.steer(trimmed);
      },
      stop: (rawRunId: string, reason?: string) => {
        const runId = runIdFromSubagentSessionId(rawRunId.trim()) ?? rawRunId.trim();
        assertOwned(runId);
        const run = activeRuns.get(runId);
        if (!run) return;
        run.stop("stopped", reason ?? "工作流请求停止子代理");
      },
      stopAll: (reason?: string) => {
        const err = new Error(reason ?? "工作流已中止");
        for (const ctl of [...pendingControllers]) {
          if (!ctl.signal.aborted) ctl.abort(err);
        }
        pendingControllers.clear();
        for (const run of [...activeRuns.values()]) {
          run.stop("stopped", reason ?? "工作流已中止");
        }
      },
      owns: (rawRunId: string) => {
        const runId = runIdFromSubagentSessionId(rawRunId.trim()) ?? rawRunId.trim();
        return ownedRuns.has(runId);
      },
    };
  };

  const runtimeApi: SubagentRuntimeApi = {
    apiVersion: 1,
    maxConcurrent,
    resolveModel: (spec, modelRegistry) => formatModelRef(resolveModelFromRegistry(spec, modelRegistry, "model")),
    createScope: createWorkflowScope,
  };

  pi.events.on(SUBAGENT_CONNECT_EVENT, (raw: unknown) => {
    const req = raw as Partial<SubagentConnectRequest> | null | undefined;
    if (!req || req.apiVersion !== 1 || typeof req.name !== "string" || req.name.trim() === "" || typeof req.resolve !== "function") {
      return;
    }
    req.resolve(runtimeApi);
  });

  pi.on("session_shutdown", () => {
    for (const waiter of slotWaiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(new Error("会话关闭，取消等待中的子代理"));
    }
    for (const run of [...running.values()]) {
      run.shutdown();
    }
    running.clear();
    reservedSlots = 0;
    latestCallableTools = [];
    for (const [key, entry] of pendingNotifications) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingNotifications.delete(key);
    }
  });
}
