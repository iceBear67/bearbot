import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  AgentSettledEvent, BeforeAgentStartEvent, BeforeAgentStartEventResult,
  ExtensionAPI, ExtensionContext, ProjectTrustEventResult, SessionCompactEvent, SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import type {
  ActionEvent, BearbotApi, Binding,
  InboundMessage, InboundMiddleware, OutboundMiddleware, OutboundReply, PlatformExtension, UserProfile,
} from "../../../sdk/index.ts";
import {
  BEARBOT_CLASSIFIER_CONNECT_EVENT,
  type ClassifierRuntimeApi,
  type SubagentClassifierContext,
} from "../../shared/classifier-bridge.ts";
import { AgentClient, type AgentWireState, type BridgeEvent, type EventsHandle, type IncidentNotice, type ReadyResult, type ToolChanges } from "./agent-client.ts";
import { Btw, parseBtwRequest } from "./btw.ts";
import { Classifier } from "./classifier.ts";
import { Diagnostics, diagnosticsFile, errorDetail, errorMessage, formatAdminNotice, formatDiagnosticsForTurn, type DiagnosticRecord } from "./diagnostics.ts";
import { Dispatcher, TurnQueue, type SystemTurnSpec, type TurnEndListener, type TurnStartListener } from "./dispatch.ts";
import {
  GatewayClient, type ClassifierSettings, type HelloResult, type PlatformCallResult, type PostParams,
  type WireActionEvent, type WireAvatar, type WireBinding, type WireMessage, type WirePlatformExtension, type WireUserInfo,
} from "./gateway-client.ts";
import { Memory, shouldSteerMemory } from "./memory.ts";
import {
  AckTracker, DROPS_KEPT, InboundPipeline, OutboundPipeline, Registry,
  deepFreeze, invokeListeners, type AckState, type OutboundOutcome, type Owner, type Subscriber,
} from "./pipeline.ts";
import { messageFromWire } from "./render.ts";
import { RollbackState, rollbackReminder, rollbackTurnBody } from "./rollback.ts";
import { assertNotTrial, parseTrialFlag } from "./trial.ts";

export const CONNECT_EVENT = "bearbot:connect";
export { BEARBOT_CLASSIFIER_CONNECT_EVENT };
export type ActionListener = (event: Readonly<ActionEvent>) => void | Promise<void>;

export interface BridgeConfig {
  workspaceDir: string; workspaceReal: string; gatewaySocket: string; agentSocket: string; uiIngestSocket: string;
  classifierModel: { provider: string; modelId: string }; classifierTimeoutMs: number; rulesMaxBytes: number;
  observeLimit: number; queuedSummaryAfter: number; holdWarnAfterMs: number;
  errorNotice: string; trial: boolean; extensionDir: string;
}

const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (!value) throw new Error(`bearbot-im 缺少环境变量 ${name}`);
  return value;
};

const integer = (env: NodeJS.ProcessEnv, name: string, min: number): number => {
  const value = required(env, name);
  if (!/^\d+$/.test(value)) throw new Error(`环境变量 ${name} 必须是整数，当前为 ${value}`);
  const n = Number(value);
  if (n < min) throw new Error(`环境变量 ${name} 不能小于 ${min}，当前为 ${value}`);
  return n;
};

export function readConfig(env: NodeJS.ProcessEnv, extensionDir: string): BridgeConfig {
  const workspaceDir = required(env, "BEARBOT_WORKSPACE_DIR");
  const model = required(env, "BEARBOT_CLASSIFIER_MODEL");
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) throw new Error(`BEARBOT_CLASSIFIER_MODEL 应当写成 <provider>/<model>，当前为 ${model}`);
  return {
    workspaceDir, workspaceReal: realpathSync(workspaceDir),
    gatewaySocket: required(env, "BEARBOT_GATEWAY_SOCKET"),
    agentSocket: required(env, "BEARBOT_AGENT_SOCKET"),
    uiIngestSocket: env.BEARBOT_UI_INGEST_SOCKET ?? "",
    classifierModel: { provider: model.slice(0, slash), modelId: model.slice(slash + 1) },
    classifierTimeoutMs: integer(env, "BEARBOT_CLASSIFIER_TIMEOUT", 1),
    rulesMaxBytes: integer(env, "BEARBOT_CLASSIFIER_RULES_MAX_BYTES", 0),
    observeLimit: integer(env, "BEARBOT_OBSERVE_LIMIT", 0),
    queuedSummaryAfter: integer(env, "BEARBOT_QUEUED_SUMMARY_AFTER", 1),
    holdWarnAfterMs: integer(env, "BEARBOT_HOLD_WARN_AFTER", 1),
    errorNotice: required(env, "BEARBOT_ERROR_NOTICE"),
    trial: parseTrialFlag(env.BEARBOT_TRIAL),
    extensionDir,
  };
}

const CLASSIFIER_BLOCK = /\{\{#classifier-(enabled|disabled)\}\}\n?([\s\S]*?)\{\{\/classifier-\1\}\}\n?/g;

export function renderPromptTemplate(template: string, vars: Record<string, string>, classifierEnabled: boolean): string {
  let text = template.replace(CLASSIFIER_BLOCK, (_m, which: string, body: string) => ((which === "enabled") === classifierEnabled ? body : ""));
  for (const [name, value] of Object.entries(vars)) text = text.split(`{{${name}}}`).join(value);
  const left = /\{\{[^}]*\}\}/.exec(text);
  if (left) throw new Error(`提示模板中有没有替换的占位符：${left[0]}`);
  return text;
}

const DISPATCH_STATES = new Set<AgentWireState>(["starting", "running"]);

const toBinding = (w: WireBinding): Binding => ({
  channel: w.channel, ...(w.name === null ? {} : { name: w.name }), platform: w.platform, trigger: w.trigger, replyMode: w.replyMode,
});

const toUserProfile = (w: WireUserInfo | null): UserProfile | null => {
  if (w === null) return null;
  const { identity: id, ...rest } = w;
  return { id, ...rest };
};

const freezeAction = (w: WireActionEvent): Readonly<ActionEvent> => deepFreeze<ActionEvent>({
  platform: w.platform, channel: { ...w.channel }, thread: w.thread, messageId: w.messageId,
  actionId: w.actionId, ...(w.value === undefined ? {} : { value: w.value }), sender: { ...w.sender }, time: w.time,
});

/** Module-level state of bearbot-im. Survives pi's runtime replacement; each factory call attaches a new pi. */
export class Bridge {
  readonly config: BridgeConfig;
  readonly diagnostics: Diagnostics;
  readonly memory: Memory;
  readonly ack = new AckTracker();
  readonly gateway: GatewayClient;
  readonly agent: AgentClient;
  readonly subscribers = new Registry<Subscriber>();
  readonly actionListeners = new Registry<ActionListener>();
  readonly middleware = new Registry<InboundMiddleware>();
  readonly outboundMiddleware = new Registry<OutboundMiddleware>();
  readonly turnStartListeners = new Registry<TurnStartListener>();
  readonly turnEndListeners = new Registry<TurnEndListener>();
  readonly bindingListeners = new Registry<(bindings: Binding[]) => void>();
  readonly queue: TurnQueue;
  readonly dispatcher: Dispatcher;
  readonly pipeline: InboundPipeline;
  readonly outbound: OutboundPipeline;
  readonly classifier: Classifier;
  readonly rollback = new RollbackState();
  readonly skillPaths: string[];
  readonly btw: Btw;

  private generation = 0;
  private readonly staleGenerations = new Set<number>();
  private activePi: ExtensionAPI | null = null;
  private activeCtx: ExtensionContext | null = null;
  private connectionsStarted = false;
  private closed = false;
  private eventsHandle: EventsHandle | null = null;
  private ready = false;
  private restartPending = false;
  private daemonState: AgentWireState | null = null;
  private daemonReason: string | null = null;
  private bindingList: WireBinding[] = [];
  private bindingsKnown = false;
  private admins: string[] | null = null;
  private readonly pendingAdminNotices: DiagnosticRecord[] = [];
  private classifierSettings: ClassifierSettings = { enabled: true, rules: [] };
  private self: Record<string, string> = {};
  private extensions: WirePlatformExtension[] = [];
  private lastIncident: IncidentNotice | null = null;
  private lastProblem: string | null = null;
  private readonly bearbotTemplate: string;
  private readonly promptVars: Record<string, string>;

  constructor(config: BridgeConfig) {
    this.config = config;
    this.diagnostics = new Diagnostics(config.trial ? null : diagnosticsFile(config.workspaceDir));
    this.memory = new Memory(config.workspaceReal, config.workspaceDir);
    this.gateway = new GatewayClient(config.gatewaySocket, () => this.ack.state());
    this.agent = new AgentClient(config.agentSocket);
    const skillsDir = resolve(config.extensionDir, "..", "..", "skills");
    this.skillPaths = [
      join(skillsDir, "bearbot-extension-dev"),
      join(skillsDir, "bearbot-middleware"),
    ];

    const profileDir = join(dirname(config.workspaceDir), "profile");
    this.promptVars = {
      WORKSPACE: config.workspaceDir, PROFILE_DIR: profileDir, RUN_DIR: dirname(config.agentSocket),
      SNAPSHOTS_GIT: join(profileDir, "bearbot", "snapshots.git"), SNAPSHOT_WORKTREE: dirname(config.workspaceDir),
    };
    const promptFile = (name: string) => readFileSync(join(config.extensionDir, "prompt", name), "utf8");
    this.bearbotTemplate = promptFile("bearbot.md");
    renderPromptTemplate(this.bearbotTemplate, this.promptVars, true);
    renderPromptTemplate(this.bearbotTemplate, this.promptVars, false);

    this.btw = new Btw({ ctx: () => this.activeCtx, instructions: renderPromptTemplate(promptFile("btw.md"), this.promptVars, true) });
    this.queue = new TurnQueue(config.observeLimit, this.ack);
    this.outbound = new OutboundPipeline(this.outboundMiddleware, this.diagnostics, config.holdWarnAfterMs);
    this.dispatcher = new Dispatcher({
      pi: () => this.activePi, ctx: () => this.activeCtx,
      canDispatch: () => this.ready && !this.restartPending && (this.daemonState === null || DISPATCH_STATES.has(this.daemonState)),
      queue: this.queue, ack: this.ack, gateway: this.gateway, agent: this.agent, diagnostics: this.diagnostics,
      outbound: this.outbound, sendReply: (r) => this.postReply(r), bindings: () => this.bindingList,
      rollback: this.rollback, turnStartListeners: this.turnStartListeners, turnEndListeners: this.turnEndListeners,
      errorNotice: config.errorNotice, rulesMaxBytes: config.rulesMaxBytes, queuedSummaryAfter: config.queuedSummaryAfter,
      queuedSummaryPrompt: promptFile("queued-summary.md"), fatal: (c, e) => this.fatal(c, e),
    });
    this.pipeline = new InboundPipeline({
      subscribers: this.subscribers, middleware: this.middleware, router: this.dispatcher,
      ack: this.ack, diagnostics: this.diagnostics, gateway: this.gateway, holdWarnAfterMs: config.holdWarnAfterMs,
    });
    this.classifier = new Classifier({
      settings: () => this.classifierSettings,
      turn: () => {
        const t = this.dispatcher.turn;
        return t ? (t.classifier ?? { id: t.id, role: t.role, rules: { kind: "none" }, rulesWarned: false, cache: new Map(), messages: () => [] }) : null;
      },
      toolInfo: (name) => this.activePi?.getAllTools().find((t) => t.name === name),
      agent: this.agent, diagnostics: this.diagnostics,
      systemPrompt: renderPromptTemplate(promptFile("classifier.md"), this.promptVars, true),
      model: config.classifierModel, timeoutMs: config.classifierTimeoutMs, workspaceReal: config.workspaceReal,
      onPhase: (turnId, durationMs) => {
        this.activePi?.events.emit("bearbot:telemetry:phase", { kind: "phase", phase: "classifier", turnId, durationMs });
      },
    });
  }

  attach(): number { return ++this.generation; }
  markRestartPending(): void { this.restartPending = true; }

  projectTrust(cwd: string): ProjectTrustEventResult {
    return realpathSync(cwd) === this.config.workspaceReal ? { trusted: "yes", remember: false } : { trusted: "no" };
  }

  onSessionStart(generation: number, pi: ExtensionAPI, ctx: ExtensionContext): void {
    if (generation !== this.generation) return;
    this.activePi = pi;
    this.activeCtx = ctx;
    this.dispatcher.resetSenderIds();
    if (!this.connectionsStarted) {
      this.connectionsStarted = true;
      if (!this.config.trial) this.startConnections();
    }
    try { this.memory.reload(); } finally { this.dispatcher.kick(); }
  }

  close(): void {
    this.closed = true;
    this.eventsHandle?.stop();
    this.eventsHandle = null;
    this.gateway.close();
    this.pipeline.close();
    this.btw.abortAll();
  }

  onSessionShutdown(generation: number, event: SessionShutdownEvent): void {
    if (generation !== this.generation) return;
    this.activePi = null;
    this.activeCtx = null;
    this.staleGenerations.add(generation);
    for (const r of [this.subscribers, this.actionListeners, this.middleware, this.outboundMiddleware, this.turnStartListeners, this.turnEndListeners, this.bindingListeners]) {
      (r as Registry<unknown>).removeGeneration(generation);
    }
    if (event?.reason === undefined || event.reason === "quit") this.close();
  }

  onBeforeAgentStart(event: BeforeAgentStartEvent, ctx: ExtensionContext): BeforeAgentStartEventResult | undefined {
    if (!this.dispatcher.claimRun(event, ctx)) return undefined;
    this.memory.applyToContextFiles(event.systemPromptOptions.contextFiles);
    event.systemPromptOptions.sections.bearbot = this.bearbotSection();
    const pending = this.diagnostics.pending();
    if (pending.length === 0) return undefined;
    const content = formatDiagnosticsForTurn(pending);
    this.diagnostics.markDelivered(pending.map((r) => r.id));
    return { message: { customType: "bearbot-diagnostics", content, display: true } };
  }

  bearbotSection(): string {
    const text = renderPromptTemplate(this.bearbotTemplate, this.promptVars, this.classifierSettings.enabled);
    return this.rollback.record ? `${text.trimEnd()}\n\n${rollbackReminder(this.rollback.record)}\n` : text;
  }

  onAgentSettled(event: AgentSettledEvent): Promise<void> {
    return this.dispatcher.onAgentSettled(event).then(undefined, (e: unknown) => this.fatal("结束回合", e));
  }

  onSessionCompact(event: SessionCompactEvent): void {
    this.dispatcher.resetSenderIds();
    this.memory.reload();
    const turn = this.dispatcher.turn;
    const pi = this.activePi;
    if (turn && pi && !this.dispatcher.busyWithForeignRun && (turn.phase === "dispatched" || turn.phase === "running")
      && shouldSteerMemory(event.willRetry, turn.lastAssistant?.stopReason ?? null)) {
      pi.sendMessage({ customType: "bearbot-memory", content: this.memory.steerText(), display: false }, { deliverAs: "steer" });
    }
    this.dispatcher.kick();
  }

  private startConnections(): void {
    this.diagnostics.setNotifier((record) => this.notifyAdmins(record));
    this.ack.onChange((state) => this.sendAck(state));
    this.gateway.on("hello", (result, reconnect) => this.onHello(result, reconnect));
    this.gateway.on("message", (wire) => this.pipeline.receive(wire));
    this.gateway.on("action", (wire) => invokeListeners(
      this.actionListeners, this.diagnostics,
      (n) => `扩展 ${n} 的 onAction 监听函数处理按钮 ${wire.actionId} 时抛出异常`, (fn) => fn(freezeAction(wire)), true,
    ));
    this.gateway.on("bindings", (bindings) => this.setBindings(bindings));
    this.gateway.on("admins", (admins) => { this.admins = admins; this.flushPendingAdminNotices(); });
    this.gateway.on("classifier", (settings) => { this.classifierSettings = settings; });
    this.gateway.on("disconnected", () => { process.stderr.write("bearbot-im：gateway 连接断开，每秒重连一次\n"); this.btw.abortAll(); });
    this.gateway.on("problem", (kind, detail) => {
      const key = `${kind}:${detail}`;
      if (key === this.lastProblem) return;
      this.lastProblem = key;
      process.stderr.write(`bearbot-im：gateway ${kind === "hello" ? "拒绝了 hello" : "连接失败"}：${detail}\n`);
      if (kind === "hello") this.diagnostics.warn("gateway", "gateway 拒绝了 hello（已有其他连接），每秒重试一次", detail);
    });
    this.gateway.handle("btw", async (params) => ({ answer: await this.btw.answer(parseBtwRequest(params)) }));
    this.gateway.start();
  }

  private onHello(result: HelloResult, reconnect: boolean): void {
    this.lastProblem = null;
    this.admins = result.admins;
    this.classifierSettings = result.classifier;
    this.self = result.self;
    this.extensions = result.extensions ?? [];
    if (!this.bindingsKnown || JSON.stringify(result.bindings) !== JSON.stringify(this.bindingList)) this.setBindings(result.bindings);
    this.flushPendingAdminNotices();
    if (!reconnect) {
      this.runReady().then(undefined, (e: unknown) => this.fatal("连接 daemon（bridge/ready）", e));
      return;
    }
    this.dispatcher.renotify();
    const state = this.ack.state();
    if (state.acked !== null || state.done.length > 0) this.sendAck(state);
  }

  private sendAck(state: AckState): void {
    if (!this.gateway.connected) return;
    this.gateway.request("ack", { seq: state.acked ?? 0, done: state.done }).then(undefined, (e: Error) => {
      if (this.gateway.connected) this.diagnostics.warn("gateway", `ack ${state.acked ?? 0} 失败`, e.message);
    });
  }

  private setBindings(bindings: WireBinding[]): void {
    this.bindingList = bindings;
    this.bindingsKnown = true;
    const converted = bindings.map(toBinding);
    invokeListeners(
      this.bindingListeners, this.diagnostics,
      (n) => `扩展 ${n} 的 onBindingsChange 监听函数抛出异常`, (fn) => fn(converted.map((b) => ({ ...b }))),
    );
  }

  private async runReady(): Promise<void> {
    if (this.closed) return;
    let lastEventsProblem: string | null = null;
    this.eventsHandle?.stop();
    const handle = this.agent.openEvents(
      (event) => { lastEventsProblem = null; this.onBridgeEvent(event); },
      (detail) => { if (detail !== lastEventsProblem) { lastEventsProblem = detail; process.stderr.write(`bearbot-im：${detail}\n`); } },
    );
    this.eventsHandle = handle;
    const opened = await handle.opened;
    if (!opened || this.closed || this.eventsHandle !== handle) return;
    const pi = this.activePi;
    if (!pi) throw new Error("bridge/ready 时没有可用的 pi 运行时");
    await this.handleReady(await this.agent.ready(pi.getAllTools().map((t) => t.name), pi.getCommands().map((c) => c.name)));
    this.ready = true;
    this.dispatcher.kick();
  }

  private fatal(context: string, error: unknown): never {
    process.stderr.write(`bearbot-im：${context}失败，进程退出：${errorDetail(error)}\n`);
    process.exit(1);
  }

  private async origin(requesters: string[] | null, thread: string | null): Promise<string | null> {
    try {
      const { target } = await this.gateway.request<{ target: string | null }>("origin", { requesters, thread });
      if (target !== null) return target;
      this.diagnostics.err("gateway", "系统回合取不到回复目标，这一轮的最终回复不会发送", `requesters=${JSON.stringify(requesters)} thread=${JSON.stringify(thread)}`);
    } catch (error) {
      this.diagnostics.err("gateway", "无法取得系统回合的回复目标，这一轮的最终回复不会发送", errorMessage(error));
    }
    return null;
  }

  private async handleReady(result: ReadyResult): Promise<void> {
    if (result.lastExit) {
      const e = result.lastExit;
      this.diagnostics.err("last-exit", `上一个 agent 进程在 ${e.at} 意外退出（退出码 ${e.code ?? "无"}，信号 ${e.signal ?? "无"}）`, `stderr 最后 50 行：\n${e.stderrTail}`);
    }
    if (result.classifierRestore && (result.classifierRestore.restored || result.classifierRestore.detail !== "")) {
      const r = result.classifierRestore;
      this.diagnostics.err(
        "classifier-restore",
        r.restored
          ? "上一个进程退出时 daemon 恢复了被修改的 CLASSIFIER.md"
          : "上一个进程退出时 CLASSIFIER.md 有变化：回合开始时它不是普通文件，daemon 没有恢复，只报告了这次变化",
        r.detail,
        false,
      );
    }
    if (result.applied) {
      const a = result.applied;
      const origin = await this.origin(a.origin.requester === null ? null : [a.origin.requester], a.origin.thread);
      this.dispatcher.system(this.appliedTurn(a, origin, result.toolChanges));
    }
    if (result.incident) await this.handleIncident(result.incident);
    if (result.rollback) {
      const r = result.rollback;
      this.rollback.set(r);
      if (!r.notified) {
        const origin = await this.origin(r.requesters, r.thread);
        this.dispatcher.system({ kind: "rollback", origin, attrs: [["rollback-id", String(r.id)]], body: () => rollbackTurnBody(r) });
      }
    }
  }

  private appliedTurn(applied: NonNullable<ReadyResult["applied"]>, origin: string | null, toolChanges?: ToolChanges): SystemTurnSpec {
    return {
      kind: "applied",
      origin,
      attrs: [["snapshot", applied.snapshot], ["requester", applied.origin.requester]],
      body: () => {
        const pi = this.activePi;
        const lines = [
          `改动已生效（快照 ${applied.snapshot}）。摘要：${applied.summary}`,
          `发起者：${applied.origin.requester ?? "无"}，发起的会话串：${applied.origin.thread ?? "无"}`,
        ];
        if (toolChanges) {
          const fmt = (added: string[] = [], removed: string[] = [], total: number | null) => {
            const parts = [
              ...(added.length ? [`新增 ${added.length} 个：${added.join("、")}`] : []),
              ...(removed.length ? [`移除 ${removed.length} 个：${removed.join("、")}`] : []),
            ];
            return `${parts.join("；") || "无变化"}${total === null ? "" : `（共 ${total} 个）`}`;
          };
          lines.push(`当前已加载的工具：${fmt(toolChanges.toolsAdded, toolChanges.toolsRemoved, pi ? pi.getAllTools().length : null)}`);
          if ((toolChanges.commandsAdded?.length ?? 0) > 0 || (toolChanges.commandsRemoved?.length ?? 0) > 0) {
            lines.push(`命令：${fmt(toolChanges.commandsAdded, toolChanges.commandsRemoved, pi ? pi.getCommands().length : null)}`);
          }
        } else lines.push(`当前已加载的工具：${pi ? `${pi.getAllTools().length} 个` : "（无法取得）"}`);
        const middleware = this.middleware.list().map((e) => `${e.owner.name}（order ${e.order}）`).join("、") || "无";
        return [...lines, `中间件：${middleware}`, "请验证新功能是否按预期工作，并把结果告诉发起的用户。"];
      },
    };
  }

  private async handleIncident(incident: IncidentNotice): Promise<void> {
    this.lastIncident = incident;
    const origin = await this.origin(null, incident.origin.thread);
    this.dispatcher.system({
      kind: "incident", origin, attrs: [["incident", incident.id]],
      body: () => [
        `故障 ${incident.id} 已经由 recovery 修复，修复后的版本度过了观察期。`,
        `触发：${incident.trigger}`,
        `recovery 的修复说明：${incident.summary}`,
        `改动的文件：${incident.changedFiles.length === 0 ? "无" : incident.changedFiles.join("、")}`,
        `recovery 写的经验：${incident.lesson}`,
        `引起故障的应用：发起者 ${incident.origin.requester ?? "无"}，会话串 ${incident.origin.thread ?? "无"}`,
        "请完成以下事情：",
        "1. 阅读上面的修复说明；",
        "2. 确认 recovery 的修改没有去掉用户需要的功能，必要时按检查与应用流程重新实现；",
        "3. 把经验写入 AGENTS.md 的“经验记录”；",
        "4. 向用户说明发生了什么。",
      ],
    });
  }

  private onBridgeEvent(event: BridgeEvent): void {
    if (event.type === "extension_error") {
      if (event.extensionPath === "<runtime>" && event.event === "send_user_message" && this.dispatcher.onDispatchRejected(event.error)) return;
      this.diagnostics.err(`extension_error:${event.extensionPath}:${event.event}`, `扩展 ${event.extensionPath} 在 ${event.event} 中出错`, event.error);
    } else if (event.type === "state") {
      this.daemonState = event.state;
      this.daemonReason = event.reason;
      this.dispatcher.kick();
    } else if (event.type === "incident") {
      this.handleIncident(event.incident).then(undefined, (e: unknown) => this.fatal("处理故障通知", e));
    } else throw new Error(`daemon 发来未知的事件：${JSON.stringify(event)}`);
  }

  private flushPendingAdminNotices(): void {
    if (!this.admins?.length || this.pendingAdminNotices.length === 0) return;
    for (const record of this.pendingAdminNotices.splice(0)) this.notifyAdmins(record);
  }

  private notifyAdmins(record: DiagnosticRecord): void {
    if (!this.admins?.length) { this.pendingAdminNotices.push(record); return; }
    const admins = this.admins;
    const text = formatAdminNotice(record);
    (async () => {
      const targets = new Set<string>();
      const errors: string[] = [];
      for (const admin of admins) {
        try {
          const { target } = await this.gateway.request<{ target: string | null }>("origin", { requesters: [admin], thread: null });
          if (target !== null) targets.add(target);
        } catch (e) { errors.push(`查询管理员 ${admin} 的回复目标失败：${errorMessage(e)}`); }
      }
      for (const target of targets) {
        try { await this.gateway.post({ target, markdown: text }); }
        catch (e) { errors.push(`发送到 ${target} 失败：${errorMessage(e)}`); }
      }
      if (errors.length > 0) this.diagnostics.warn("admin-notify", "错误诊断没有发给全部管理员", errors.join("\n"), false);
    })().then(undefined, (e: Error) => this.diagnostics.warn("admin-notify", "错误诊断没有发给管理员", e.message, false));
  }

  private postReply(reply: OutboundReply, card?: unknown): Promise<{ ref: string }> {
    const params: PostParams = { target: reply.target };
    if (reply.markdown !== "") params.markdown = reply.markdown;
    if (reply.files.length > 0) params.files = reply.files.map((file) => ({ path: resolve(this.config.workspaceDir, file) }));
    if (card !== undefined) params.card = card;
    if (reply.replyTo !== undefined) params.replyTo = reply.replyTo;
    return this.gateway.post(params);
  }

  sendOutbound(reply: OutboundReply, card?: unknown): Promise<OutboundOutcome> {
    const run = this.outbound.run(reply, (current) => this.postReply(current, card));
    let wasHeld = false;
    void run.held.then(() => { wasHeld = true; });
    run.result.then(undefined, (e: Error) => { if (wasHeld) this.diagnostics.err("outbound", `发送到 ${reply.target} 失败`, e.message); });
    return Promise.race([run.result, run.held.then((held) => ({ kind: "held" as const, ...held }))]);
  }


  private handleConnect<T>(
    generation: number,
    data: unknown,
    eventName: string,
    versionLabel: string,
    staleMessage: (name: string) => string,
    create: (name: string, live: () => void) => T,
  ): void {
    const req = data as Partial<{ apiVersion: unknown; name: unknown; resolve: (api: T) => void }> | null;
    if (!req || typeof req !== "object" || typeof req.resolve !== "function" || typeof req.name !== "string" || req.name === "") {
      this.diagnostics.warn("sdk", `收到格式不正确的 ${eventName} 请求`);
      return;
    }
    if (req.apiVersion !== 1) {
      this.diagnostics.err(`extension:${req.name}`, `扩展 ${req.name} 请求的 ${versionLabel} ${String(req.apiVersion)} 不受支持（支持 1）`);
      return;
    }
    const name = req.name;
    const live = () => {
      if (this.staleGenerations.has(generation)) throw new Error(staleMessage(name));
    };
    req.resolve(create(name, live));
  }

  connectExtension(generation: number, data: unknown): void {
    this.handleConnect<BearbotApi>(
      generation, data, CONNECT_EVENT, "API 版本",
      (name) => `扩展 ${name} 使用的 bearbot API 已经失效（会话已替换）：请在 session_shutdown 中停止定时器与其他后台工作`,
      (name, live) => this.createApi(generation, name, live),
    );
  }

  connectClassifier(generation: number, data: unknown): void {
    this.handleConnect<ClassifierRuntimeApi>(
      generation, data, BEARBOT_CLASSIFIER_CONNECT_EVENT, "classifier API 版本",
      (name) => `扩展 ${name} 使用的 classifier API 已经失效（会话已替换）：请在 session_shutdown 中停止后台工作`,
      (_name, live) => ({
        apiVersion: 1,
        captureCurrentContext: (): SubagentClassifierContext => {
          live();
          const t = this.dispatcher.turn;
          if (t && t.role === "admin") {
            return { role: "admin", sourceTurnId: t.id, messages: [], rules: { kind: "none" } };
          }
          return {
            role: "member",
            sourceTurnId: t?.id ?? null,
            messages: t?.classifier ? [...t.classifier.messages()] : [],
            rules: t?.classifier ? t.classifier.rules : { kind: "none" },
          };
        },
        isEnabled: () => { live(); return this.classifierSettings.enabled; },
        checkSubagentToolCall: (checkReq) => { live(); return this.classifier.checkSubagentToolCall(checkReq); },
      }),
    );
  }

  private createApi(generation: number, name: string, live: () => void): BearbotApi {
    const owner: Owner = { name, generation };
    const trial = this.config.trial;
    const guard = (method: string) => { live(); assertNotTrial(trial, method); };
    const reg = <T>(r: Registry<T>) => (fn: T) => { live(); return r.add(fn, 0, owner); };
    const mw = <T>(r: Registry<T>) => (fn: T, options: { order: number }) => {
      live();
      if (!options || typeof options.order !== "number") throw new Error("需要 options.order（数字）");
      return r.add(fn, options.order, owner);
    };
    const workspace = Object.freeze({ dir: this.config.workspaceDir });
    return {
      apiVersion: 1, workspace, trial,
      onMessage: reg(this.subscribers), onAction: reg(this.actionListeners),
      onTurnStart: reg(this.turnStartListeners), onTurnEnd: reg(this.turnEndListeners),
      onBindingsChange: reg(this.bindingListeners), use: mw(this.middleware), useOutbound: mw(this.outboundMiddleware),
      prompt: async (request) => { guard("prompt"); await this.dispatcher.prompt(request, name); },
      post: async (target, message) => {
        guard("post");
        const outcome = await this.sendOutbound({
          target, markdown: message.markdown ?? "", files: message.files ?? [],
          ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }), turn: null,
        }, message.card);
        if (outcome.kind === "dropped") throw new Error(`出站中间件 ${outcome.by} 丢弃了这条消息：${outcome.reason}`);
        return outcome.kind === "held" ? { held: true, middleware: outcome.middleware, thread: outcome.thread } : { ref: outcome.ref, held: false };
      },
      edit: async (ref, message) => { guard("edit"); await this.gateway.request("edit", { ref, ...message }); },
      delete: async (ref) => { guard("delete"); await this.gateway.request("delete", { ref }); },
      react: async (ref, emoji, remove) => { guard("react"); await this.gateway.request("react", { ref, emoji, ...(remove === undefined ? {} : { remove }) }); },
      history: async (target, options) => {
        guard("history");
        const { messages } = await this.gateway.request<{ messages: WireMessage[] }>("history", {
          target, limit: options?.limit ?? 20, ...(options?.before === undefined ? {} : { before: options.before }),
        });
        return messages.map((wire): InboundMessage => ({ ...messageFromWire(wire), meta: { direction: wire.direction ?? "in" } }));
      },
      user: async (identity) => { guard("user"); return toUserProfile((await this.gateway.request<{ user: WireUserInfo | null }>("user", { identity })).user); },
      avatar: async (identity) => {
        guard("avatar");
        const { avatar } = await this.gateway.request<{ avatar: WireAvatar | null }>("avatar", { identity });
        return avatar === null ? null : { path: avatar.path, mimeType: avatar.mimeType, size: avatar.size };
      },
      bindings: () => { guard("bindings"); return this.bindingList.map(toBinding); },
      isAdmin: (identity) => { guard("isAdmin"); return this.admins?.includes(identity) ?? false; },
      platformExtensions: (platform): PlatformExtension[] => {
        guard("platformExtensions");
        const list = platform === undefined ? this.extensions : this.extensions.filter((e) => e.platform === platform);
        return list.map((e) => structuredClone(e));
      },
      platformCall: async <T = unknown>(platform: string, action: string, params?: Record<string, unknown>): Promise<T> => {
        guard("platformCall");
        const { result } = await this.gateway.request<PlatformCallResult>("platform.call", {
          platform,
          action,
          ...(params === undefined ? {} : { params }),
        });
        return result as T;
      },
      diagnostic: (entry) => {
        live();
        if (entry?.level !== "error" && entry?.level !== "warning") throw new Error("diagnostic 的 level 只能是 error 或 warning");
        if (typeof entry.message !== "string" || entry.message === "") throw new Error("diagnostic 需要 message");
        this.diagnostics.add({ source: `extension:${name}`, level: entry.level, message: entry.message, ...(entry.detail === undefined ? {} : { detail: entry.detail }) });
      },
    };
  }


  async statusText(): Promise<string> {
    const status = await this.agent.status();
    const pi = this.activePi;
    const names = <T>(r: Registry<T>, withOrder = false) =>
      r.list().map((e) => (withOrder ? `${e.owner.name}（order ${e.order}）` : e.owner.name)).join("、") || "无";
    const selfNames = Object.entries(this.self).map(([p, u]) => `${p}:${u}`).join("、");
    const held = this.pipeline.held();
    const outboundHeld = this.outbound.held();
    const drops = this.pipeline.drops;
    const pending = this.diagnostics.pending();
    const rules = this.classifierSettings.rules.map((r) => `${r.pattern} ${r.action}`).join("、") || "无";
    return [
      `agent 状态：${status.state}${status.reason ? `（${status.reason}）` : ""}；PID ${status.pid ?? "无"}，启动于 ${status.startedAt ?? "无"}，重启 ${status.restarts} 次，时间窗口内意外退出 ${status.crashesInWindow} 次`,
      ...(status.probationUntil ? [`观察期到 ${status.probationUntil}`] : []),
      `会话 ${status.sessionId ?? "无"}；当前快照 ${status.runningSnapshot ?? "无"}；last-good ${status.lastGood ?? "无"}`,
      `待应用：${status.pendingApply ? `${status.pendingApply.snapshot}（${status.pendingApply.summary}）` : "无"}`,
      `当前故障：${status.incident ? `${status.incident.id}（${status.incident.trigger}，已尝试 ${status.incident.attempts} 次）` : "无"}`,
      ...(this.lastIncident ? [`最近修复的故障：${this.lastIncident.id}（${this.lastIncident.trigger}）：${this.lastIncident.summary}`] : []),
      `维护状态：${status.maintenance ? `${status.maintenance.reason}（自 ${status.maintenance.since}）` : "无"}`,
      `daemon 推送的最近状态：${this.daemonState ?? "无"}${this.daemonReason ? `（${this.daemonReason}）` : ""}${this.restartPending ? "；已安排本轮结束后重启" : ""}`,
      `gateway：${this.gateway.connected ? "已连接" : "未连接"}${selfNames ? `；bot 用户名 ${selfNames}` : ""}；已确认到 seq ${this.ack.acked ?? "无"}`,
      `平台扩展：${this.extensions.map((e) => `${e.platform}.${e.action}`).join("、") || "无"}`,
      `绑定的频道：${this.bindingList.map((b) => `${b.channel}（${b.trigger}，${b.replyMode}，${b.interrupt}）`).join("、") || "无"}`,
      `管理员：${(this.admins ?? []).join("、") || "无"}`,
      `classifier：${this.classifierSettings.enabled ? "开启" : "关闭"}，模型 ${this.config.classifierModel.provider}/${this.config.classifierModel.modelId}，管理员规则 ${rules}`,
      `已加载的工具：${pi ? pi.getAllTools().map((t) => t.name).join("、") : "（运行时正在替换）"}`,
      `命令：${pi ? pi.getCommands().map((c) => c.name).join("、") || "无" : "（运行时正在替换）"}`,
      `入站中间件：${names(this.middleware, true)}`,
      `出站中间件：${names(this.outboundMiddleware, true)}`,
      `订阅者：${names(this.subscribers)}`,
      `onAction：${names(this.actionListeners)}；onTurnStart：${names(this.turnStartListeners)}；onTurnEnd：${names(this.turnEndListeners)}；onBindingsChange：${names(this.bindingListeners)}`,
      `处理中的入站消息：${held.length === 0 ? "无" : held.map((h) => `seq ${h.seq} 在 ${h.stage}（${Math.round((Date.now() - h.since) / 1000)} 秒）`).join("、")}`,
      `出站中间件中的消息：${outboundHeld.length === 0 ? "无" : outboundHeld.map((h) => `${h.target} 在 ${h.middleware}`).join("、")}`,
      ...this.dispatcher.status(),
      `最近丢弃的消息：${drops.length === 0 ? "无" : ""}`,
      ...drops.slice(-DROPS_KEPT).map((d) => `  seq ${d.seq.join(",")}（${d.thread}）被 ${d.by} 丢弃：${d.reason}`),
      `待处理的诊断：${pending.length} 条`,
      ...pending.slice(-20).map((r) => `  [${r.time}] ${r.level} ${r.source}：${r.message}`),
      this.rollback.record ? `尚未确认的回滚记录：\n${rollbackReminder(this.rollback.record)}` : "尚未确认的回滚记录：无",
    ].join("\n");
  }
}

const INSTANCE_KEY = Symbol.for("bearbot-im.bridge");

export function getBridge(extensionDir: string): Bridge {
  const store = globalThis as unknown as Record<symbol, Bridge | undefined>;
  if (!store[INSTANCE_KEY]) {
    store[INSTANCE_KEY] = new Bridge(readConfig(process.env, extensionDir));
    delete process.env.BEARBOT_AGENT_SOCKET;
    delete process.env.BEARBOT_GATEWAY_SOCKET;
    delete process.env.BEARBOT_UI_INGEST_SOCKET;
  }
  return store[INSTANCE_KEY];
}
