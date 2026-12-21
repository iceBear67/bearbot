import { randomUUID } from "node:crypto";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type {
  AgentSettledEvent, BeforeAgentStartEvent, ExtensionAPI, ExtensionContext,
  InputEvent, InputEventResult, MessageStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { InboundMessage, OutboundReply, PromptRequest, Role, Sender, TurnInfo } from "../../../sdk/index.ts";
import type { AgentClient } from "./agent-client.ts";
import { classifierMessages, type ClassifierTurn, rulesFromTurnStart } from "./classifier.ts";
import { errorDetail, errorMessage, type Diagnostics } from "./diagnostics.ts";
import type { GatewayClient, TargetsResult, WireBinding } from "./gateway-client.ts";
import { invokeListeners, type AckTracker, type OutboundPipeline, type Registry, type RouteTarget } from "./pipeline.ts";
import { QUEUED_SUMMARY_TIMEOUT_MS, summarizeQueued } from "./queued.ts";
import {
  assistantText, collectImages, localIso, refDateOf,
  renderMessageTurn, renderPromptTurn, renderSystemTurn, SenderIdDisplay, userContent,
} from "./render.ts";
import { rollbackAckAllowed, type RollbackState } from "./rollback.ts";


export type SystemTurnKind = "applied" | "incident" | "rollback";

export interface SystemTurnSpec {
  kind: SystemTurnKind;
  origin: string | null;
  attrs: [string, string | null][];
  body: () => string[];
}

type PromptEntry = { kind: "prompt"; request: PromptRequest; extension: string; dispatched: () => void; reject: (error: Error) => void; enqueuedAt?: number };
type SystemEntry = { kind: "system"; spec: SystemTurnSpec; enqueuedAt?: number };
type QueueEntry = { kind: "message"; msg: InboundMessage; enqueuedAt?: number } | PromptEntry | SystemEntry;
type MessageBatch = { kind: "message"; thread: string; messages: InboundMessage[]; observed: InboundMessage[]; queued: InboundMessage[]; entries: QueueEntry[]; enqueuedAt?: number };
type Batch = MessageBatch | PromptEntry | SystemEntry;

export class TurnQueue implements RouteTarget {
  private entries: QueueEntry[] = [];
  private readonly observedByThread = new Map<string, InboundMessage[]>();

  constructor(private readonly observeLimit: number, private readonly ack: AckTracker) {}

  private setObserved(thread: string, list: InboundMessage[]): void {
    const trimmed = this.observeLimit > 0 ? list.slice(-this.observeLimit) : [];
    if (trimmed.length === 0) this.observedByThread.delete(thread);
    else this.observedByThread.set(thread, trimmed);
  }

  route(msg: InboundMessage): void {
    if (!msg.trigger || msg.stale) this.observe(msg);
    else this.entries.push({ kind: "message", msg, enqueuedAt: Date.now() });
  }

  observe(msg: InboundMessage): void {
    if (this.observeLimit > 0) this.setObserved(msg.thread, [...(this.observedByThread.get(msg.thread) ?? []), msg]);
    this.ack.complete(msg.seq);
  }

  push(entry: QueueEntry): void { this.entries.push({ ...entry, enqueuedAt: entry.enqueuedAt ?? Date.now() }); }
  requeueSteer(msg: InboundMessage): void { this.entries.unshift({ kind: "message", msg, enqueuedAt: Date.now() }); }
  peekObserved = (thread: string): InboundMessage[] => [...(this.observedByThread.get(thread) ?? [])];
  observedCount = (thread: string): number => this.observedByThread.get(thread)?.length ?? 0;
  get size(): number { return this.entries.length; }

  restoreObserved(thread: string, observed: readonly InboundMessage[]): void {
    this.setObserved(thread, [...observed, ...(this.observedByThread.get(thread) ?? [])]);
  }

  consumeObserved(thread: string, consumed: readonly InboundMessage[]): void {
    const current = this.observedByThread.get(thread);
    if (!current || consumed.length === 0) return;
    const set = new Set(consumed);
    this.setObserved(thread, current.filter((item) => !set.has(item)));
  }

  takeSteerable(predicate: (msg: InboundMessage) => boolean): InboundMessage[] {
    const taken: InboundMessage[] = [];
    this.entries = this.entries.filter((e) => (e.kind === "message" && predicate(e.msg) ? (taken.push(e.msg), false) : true));
    return taken;
  }

  restore(batch: Batch): void {
    if (batch.kind === "message") {
      this.entries.unshift(...batch.entries);
      this.restoreObserved(batch.thread, batch.observed);
    } else this.entries.unshift(batch);
  }

  takeNext(): Batch | null {
    const first = this.entries[0];
    if (!first) return null;
    if (first.kind !== "message") { this.entries.shift(); return first; }
    const { thread, sender } = first.msg;
    const taken: Extract<QueueEntry, { kind: "message" }>[] = [];
    const queued: InboundMessage[] = [];
    this.entries = this.entries.filter((e) => {
      if (e.kind !== "message" || e.msg.thread !== thread) return true;
      if (e.msg.sender.id !== sender.id) { queued.push(e.msg); return true; }
      if (e.msg.sender.role !== sender.role) return true;
      taken.push(e);
      return false;
    });
    return { kind: "message", thread, messages: taken.map((e) => e.msg), observed: this.takeObserved(thread), queued, entries: taken, enqueuedAt: first.enqueuedAt };
  }

  takeObserved(thread: string): InboundMessage[] {
    const list = this.observedByThread.get(thread) ?? [];
    this.observedByThread.delete(thread);
    return list;
  }

  summary = (): string[] => this.entries.map((e) =>
    e.kind === "message" ? `消息 seq ${e.msg.seq.join(",")}（${e.msg.thread}，${e.msg.sender.id}）`
      : e.kind === "prompt" ? `扩展 ${e.extension} 的 prompt（${e.request.role}，目标 ${e.request.origin ?? "无"}）`
        : `系统回合 ${e.spec.kind}（目标 ${e.spec.origin ?? "无"}）`);
}

export const shouldSendReply = (text: string): boolean => { const t = text.trim(); return t !== "" && t !== "NO_REPLY"; };

export const bindingFor = (bindings: readonly WireBinding[], target: string): WireBinding | undefined =>
  bindings.find((b) => b.channel === target) ?? bindings.find((b) => target.startsWith(`${b.channel}:`));

export const canSteer = (
  turn: Pick<ActiveTurn, "kind" | "phase" | "origin" | "role" | "senders">,
  msg: InboundMessage,
  binding: WireBinding | undefined,
): boolean =>
  turn.kind === "message" && turn.phase === "running" && msg.trigger && !msg.stale
  && turn.origin === msg.thread && msg.sender.id === turn.senders[0].id && msg.sender.role === turn.role
  && (binding?.interrupt === "steer" || msg.steer === true);

export type TurnPhase = "preparing" | "dispatched" | "running" | "ending";

export interface ActiveTurn {
  id: string; kind: "message" | "prompt" | "system"; systemKind: SystemTurnKind | null;
  origin: string | null; role: Role; senders: Sender[]; messages: InboundMessage[]; seqs: number[];
  mainText: string | null; startedAt: string; phase: TurnPhase; listenersStarted: boolean;
  replyMode: "final" | "each"; lastAssistant: AssistantMessage | null; lastAssistantReplied: boolean;
  classifier: ClassifierTurn | null; eachChain: Promise<void>;
  typingTimer: NodeJS.Timeout | null; typingFailed: boolean; watchdog: NodeJS.Timeout | null; idleTicks: number;
  channelId: string; queueWaitMs: number; sendMs: number;
}

export interface TurnResult { text: string; aborted: boolean; error?: string }
export type TurnStartListener = (turn: TurnInfo) => void;
export type TurnEndListener = (turn: TurnInfo, result: TurnResult) => void;

export interface DispatcherDeps {
  pi: () => ExtensionAPI | null; ctx: () => ExtensionContext | null; canDispatch: () => boolean;
  queue: TurnQueue; ack: AckTracker; gateway: GatewayClient; agent: AgentClient; diagnostics: Diagnostics;
  outbound: OutboundPipeline; sendReply: (reply: OutboundReply) => Promise<{ ref: string }>;
  bindings: () => readonly WireBinding[]; rollback: RollbackState;
  turnStartListeners: Registry<TurnStartListener>; turnEndListeners: Registry<TurnEndListener>;
  errorNotice: string; rulesMaxBytes: number; queuedSummaryAfter: number; queuedSummaryPrompt: string;
  fatal?: (context: string, error: unknown) => void;
}

const TYPING_INTERVAL_MS = 5000;
const IDLE_CHECK_MS = 1000;
const DISPATCH_IDLE_LIMIT = 60;
const BUSY_RETRY_MS = 500;
const ABANDONED_TTL_MS = 5 * 60 * 1000;

interface PendingSend {
  turnId: string; kind: "main" | "steer"; text: string;
  inputSeen: boolean; turnEnded: boolean; expiresAt: number | null;
  steer?: { msg: InboundMessage; observed: InboundMessage[] };
}

const userMessageText = (m: { role: string; content?: unknown }): string | null =>
  m.role !== "user" ? null
    : typeof m.content === "string" ? m.content
      : Array.isArray(m.content) ? assistantText(m.content as readonly { type: string; text?: string }[])
        : null;

export class Dispatcher implements RouteTarget {
  private current: ActiveTurn | null = null;
  private foreignRun = false;
  private starting = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly pendingSends: PendingSend[] = [];
  private readonly senderIdDisplay = new SenderIdDisplay();

  constructor(private readonly deps: DispatcherDeps) {}

  get turn(): ActiveTurn | null { return this.current; }
  get busyWithForeignRun(): boolean { return this.foreignRun; }
  senderIds = (): SenderIdDisplay => this.senderIdDisplay;
  resetSenderIds(): void { this.senderIdDisplay.reset(); }

  turnInfo = (turn: ActiveTurn): TurnInfo =>
    ({ origin: turn.origin ?? "", role: turn.role, senders: turn.senders.map((s) => ({ ...s })), messages: turn.messages });

  private activeTurn(): ActiveTurn | null {
    const t = this.foreignRun ? null : this.current;
    return t && (t.phase === "dispatched" || t.phase === "running") ? t : null;
  }

  private settleSteer(steer: { msg: InboundMessage; observed: InboundMessage[] }): void {
    this.deps.ack.complete(steer.msg.seq);
    this.deps.queue.consumeObserved(steer.msg.thread, steer.observed);
  }

  private stopTimers(turn: ActiveTurn): void {
    if (turn.watchdog) { clearInterval(turn.watchdog); turn.watchdog = null; }
    if (turn.typingTimer) { clearInterval(turn.typingTimer); turn.typingTimer = null; }
  }

  route(msg: InboundMessage): void {
    const turn = this.current;
    const pi = turn && canSteer(turn, msg, bindingFor(this.deps.bindings(), msg.channel.id)) ? this.deps.pi() : null;
    if (turn && pi) { this.steer(pi, turn, msg); return; }
    this.deps.queue.route(msg);
    this.kick();
  }

  prompt(request: PromptRequest, extension: string): Promise<void> {
    if (typeof request?.text !== "string" || request.text.trim() === "") throw new Error("prompt 需要非空的 text");
    if (request.role !== "admin" && request.role !== "member") throw new Error(`prompt 的 role 只能是 admin 或 member：${String(request.role)}`);
    if (request.origin !== undefined && (typeof request.origin !== "string" || request.origin === "")) throw new Error("prompt 的 origin 必须是非空的字符串");
    for (const img of request.images ?? []) {
      if (typeof img?.data !== "string" || typeof img?.mimeType !== "string") throw new Error("prompt 的 images 需要 data 与 mimeType");
    }
    return new Promise<void>((resolve, reject) => {
      this.deps.queue.push({ kind: "prompt", request, extension, dispatched: resolve, reject });
      this.kick();
    });
  }

  system(spec: SystemTurnSpec): void { this.deps.queue.push({ kind: "system", spec }); this.kick(); }

  kick(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.starting || this.current || this.foreignRun || this.deps.queue.size === 0 || !this.deps.canDispatch()) return;
    const pi = this.deps.pi();
    const ctx = this.deps.ctx();
    if (!pi || !ctx) return;
    if (!ctx.isIdle()) {
      this.retryTimer = setTimeout(() => this.kick(), BUSY_RETRY_MS);
      this.retryTimer.unref();
      return;
    }
    const batch = this.deps.queue.takeNext();
    if (!batch) return;
    this.starting = true;
    this.start(batch).then(
      () => { this.starting = false; this.kick(); },
      (error: unknown) => {
        this.starting = false;
        this.deps.diagnostics.err("dispatcher", "回合派发遇到致命错误", errorDetail(error));
        if (this.deps.fatal) this.deps.fatal("回合派发", error);
        else throw error;
      },
    );
  }

  private newTurn(batch: Batch): ActiveTurn {
    const origin = batch.kind === "message" ? batch.thread : batch.kind === "prompt" ? (batch.request.origin ?? null) : batch.spec.origin;
    const target = batch.kind === "message" ? batch.messages[0].channel.id : origin;
    const sender = batch.kind === "message" ? batch.messages[0].sender : null;
    return {
      id: randomUUID(), kind: batch.kind, systemKind: batch.kind === "system" ? batch.spec.kind : null,
      origin, role: sender ? sender.role : batch.kind === "prompt" ? batch.request.role : "system",
      senders: sender ? [{ ...sender }] : [],
      messages: batch.kind === "message" ? [...batch.messages] : [],
      seqs: batch.kind === "message" ? batch.messages.flatMap((m) => m.seq) : [],
      mainText: null, startedAt: localIso(new Date()), phase: "preparing", listenersStarted: false,
      replyMode: target === null ? "final" : (bindingFor(this.deps.bindings(), target)?.replyMode ?? "final"),
      lastAssistant: null, lastAssistantReplied: false, classifier: null, eachChain: Promise.resolve(),
      typingTimer: null, typingFailed: false, watchdog: null, idleTicks: 0,
      channelId: target ?? "", queueWaitMs: batch.enqueuedAt ? Math.max(0, Date.now() - batch.enqueuedAt) : 0, sendMs: 0,
    };
  }

  private emitTelemetry(payload: Record<string, unknown>): void {
    this.deps.pi()?.events.emit("bearbot:telemetry:phase", payload);
  }

  private async promptChannel(origin: string | null): Promise<
    { ok: true; channel: Pick<InboundMessage, "channel" | "platform"> | null } | { ok: false; channel: string; error: string }
  > {
    const binding = origin === null ? undefined : bindingFor(this.deps.bindings(), origin);
    if (!binding) return { ok: true, channel: null };
    try {
      const { targets } = await this.deps.gateway.request<TargetsResult>("targets", {});
      const target = targets.find((e) => e.channel === binding.channel);
      if (!target) return { ok: true, channel: null };
      return {
        ok: true,
        channel: { channel: { id: binding.channel, ...(binding.name === null ? {} : { name: binding.name }), isDM: target.isDM }, platform: binding.platform },
      };
    } catch (error) {
      return { ok: false, channel: binding.channel, error: errorMessage(error) };
    }
  }

  private renderBatch(
    batch: Batch, turn: ActiveTurn, promptChannel: Pick<InboundMessage, "channel" | "platform"> | null, queuedSummary: string | null,
  ): { text: string; images: ImageContent[] } {
    if (batch.kind === "message") {
      return {
        text: renderMessageTurn({
          role: turn.role, origin: batch.thread, messages: batch.messages, observed: batch.observed,
          queued: batch.queued, ...(queuedSummary === null ? {} : { queuedSummary }), senderIds: this.senderIdDisplay,
        }),
        images: collectImages(batch.messages),
      };
    }
    if (batch.kind === "prompt") {
      return {
        text: renderPromptTurn({ role: batch.request.role, origin: turn.origin, extension: batch.extension, text: batch.request.text, channel: promptChannel }),
        images: (batch.request.images ?? []).map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
      };
    }
    return { text: renderSystemTurn({ kind: batch.spec.kind, origin: turn.origin, attrs: batch.spec.attrs, body: batch.spec.body() }), images: [] };
  }

  private dispatchSend(
    pi: ExtensionAPI, turn: ActiveTurn, text: string, images: ImageContent[], steer?: { msg: InboundMessage; observed: InboundMessage[] },
  ): void {
    this.pendingSends.push({
      turnId: turn.id, kind: steer ? "steer" : "main", text, inputSeen: false, turnEnded: false, expiresAt: null,
      ...(steer ? { steer } : {}),
    });
    pi.sendUserMessage(images.length > 0 ? userContent(text, images) : text, steer ? { deliverAs: "steer" } : undefined);
  }

  private async start(batch: Batch): Promise<void> {
    const turn = this.newTurn(batch);
    this.current = turn;
    let queuedSummary: string | null = null;
    if (batch.kind === "message" && batch.queued.length > this.deps.queuedSummaryAfter) {
      const ctx = this.deps.ctx();
      const summary = ctx
        ? await summarizeQueued(ctx, this.deps.queuedSummaryPrompt, batch.queued, refDateOf(batch.messages, new Date()), QUEUED_SUMMARY_TIMEOUT_MS)
        : { kind: "failed" as const, error: "pi 的运行时当前不可用" };
      if (summary.kind === "failed") {
        this.deps.queue.restoreObserved(batch.thread, batch.observed);
        this.deps.ack.complete(turn.seqs);
        await this.finish(turn, { aborted: false, error: `排队中的 ${batch.queued.length} 条消息压缩失败：${summary.error}` });
        return;
      }
      queuedSummary = summary.text;
    }
    if (turn.role === "member") {
      const start = await this.deps.agent.classifierTurnStart(turn.id, turn.senders.map((s) => s.id));
      turn.classifier = {
        id: turn.id, role: turn.role, rules: rulesFromTurnStart(start, this.deps.rulesMaxBytes), rulesWarned: false, cache: new Map(),
        messages: () => (batch.kind === "prompt"
          ? [{ from: `扩展 ${batch.extension}`, role: batch.request.role, text: batch.request.text }, ...classifierMessages(turn.messages)]
          : classifierMessages(turn.messages)),
      };
    }
    let promptChannel: Pick<InboundMessage, "channel" | "platform"> | null = null;
    if (batch.kind === "prompt") {
      const ch = await this.promptChannel(turn.origin);
      if (!ch.ok) {
        const message = `无法取得频道 ${ch.channel} 的私聊属性：${ch.error}`;
        this.deps.diagnostics.err(`prompt:${batch.extension}`, message, message);
        this.deps.ack.complete(turn.seqs);
        await this.finish(turn, { aborted: false, error: message });
        batch.reject(new Error(message));
        return;
      }
      promptChannel = ch.channel;
    }
    const pi = this.deps.pi();
    if (!pi) {
      if (turn.classifier) await this.endClassifierTurn(turn);
      this.current = null;
      this.deps.queue.restore(batch);
      return;
    }
    const { text, images } = this.renderBatch(batch, turn, promptChannel, queuedSummary);
    turn.phase = "dispatched";
    turn.mainText = text;
    this.emitTelemetry({
      kind: "turn_context",
      turnId: turn.id,
      threadId: turn.origin ?? "",
      channelId: turn.channelId,
      queueWaitMs: turn.queueWaitMs,
    });
    this.dispatchSend(pi, turn, text, images);
    this.deps.ack.complete(turn.seqs);
    this.startTyping(turn);
    this.startWatchdog(turn);
    this.notifyGateway(turn);
    const info = this.turnInfo(turn);
    turn.listenersStarted = true;
    invokeListeners(this.deps.turnStartListeners, this.deps.diagnostics, (n) => `扩展 ${n} 的 onTurnStart 监听函数抛出异常`, (fn) => fn(info));
    if (batch.kind === "prompt") batch.dispatched();
  }

  private steer(pi: ExtensionAPI, turn: ActiveTurn, msg: InboundMessage): void {
    const observed = this.deps.queue.peekObserved(msg.thread);
    const text = renderMessageTurn({ role: turn.role, origin: msg.thread, messages: [msg], observed, queued: [], kind: "steer", senderIds: this.senderIdDisplay });
    this.dispatchSend(pi, turn, text, collectImages([msg]), { msg, observed });
  }

  private prunePendingSends(now = Date.now()): void {
    for (let i = this.pendingSends.length - 1; i >= 0; i -= 1) {
      if (this.pendingSends[i].expiresAt !== null && now >= this.pendingSends[i].expiresAt!) this.pendingSends.splice(i, 1);
    }
  }

  private takePending(predicate: (entry: PendingSend) => boolean): PendingSend | undefined {
    const i = this.pendingSends.findIndex(predicate);
    return i < 0 ? undefined : this.pendingSends.splice(i, 1)[0];
  }

  onInput(event: InputEvent): InputEventResult {
    this.prunePendingSends();
    const match = event.source === "extension" ? this.pendingSends.find((e) => !e.inputSeen && e.text === event.text) : undefined;
    if (match) { match.inputSeen = true; return { action: "continue" }; }
    this.deps.diagnostics.warn("input", `拒绝了不是由 bearbot-im 发起的输入（来源 ${event.source}）：请通过 bearbot SDK 的 prompt() 发起回合`, event.text.slice(0, 500));
    return { action: "handled" };
  }

  claimRun(event: BeforeAgentStartEvent, ctx: ExtensionContext): boolean {
    this.prunePendingSends();
    const turn = this.current;
    if (turn?.phase === "dispatched" && event.messageType === "user" && turn.mainText === event.prompt) {
      this.takePending((e) => e.turnId === turn.id && e.kind === "main" && !e.turnEnded && e.text === event.prompt);
      return true;
    }
    this.foreignRun = true;
    ctx.abort();
    if (event.messageType === "user" && this.takePending((e) => e.turnEnded && e.text === event.prompt)) {
      this.deps.diagnostics.warn("input", "中止了一轮在超时结束之后才开始的运行");
      return false;
    }
    const what = event.messageType === "custom" ? `自定义消息 ${event.message.customType}` : "用户消息";
    this.deps.diagnostics.warn("input", `中止了不是由 bearbot-im 发起的一轮（${what}）：请通过 bearbot SDK 的 prompt() 发起回合`);
    return false;
  }

  onAgentStart(): void {
    const turn = this.foreignRun ? null : this.current;
    if (turn?.phase !== "dispatched") return;
    turn.phase = "running";
    if (turn.watchdog) { clearInterval(turn.watchdog); turn.watchdog = null; }
    const pi = this.deps.pi();
    if (!pi) return;
    for (const msg of this.deps.queue.takeSteerable((m) => canSteer(turn, m, bindingFor(this.deps.bindings(), m.channel.id)))) {
      this.steer(pi, turn, msg);
    }
  }

  onMessageStart(event: MessageStartEvent): void {
    const turn = this.activeTurn();
    const text = turn ? userMessageText(event.message) : null;
    if (!turn || text === null) return;
    const entry = this.takePending((e) => e.turnId === turn.id && e.kind === "steer" && !e.turnEnded && e.text === text);
    if (!entry?.steer) return;
    this.settleSteer(entry.steer);
    turn.messages.push(entry.steer.msg);
    turn.seqs.push(...entry.steer.msg.seq);
  }

  onAssistantMessage(message: AssistantMessage): void {
    const turn = this.activeTurn();
    if (!turn) return;
    turn.lastAssistant = message;
    turn.lastAssistantReplied = false;
    if (turn.origin === null || message.stopReason === "error" || message.stopReason === "aborted") return;
    if (turn.replyMode !== "each" && message.stopReason === "toolUse") return;
    const text = assistantText(message.content);
    if (!shouldSendReply(text)) return;
    if (turn.replyMode === "final") turn.lastAssistantReplied = true;
    const origin = turn.origin;
    turn.eachChain = turn.eachChain.then(() => this.sendThroughOutbound({ target: origin, markdown: text.trim(), files: [], turn: this.turnInfo(turn) }, turn));
  }

  async onAgentSettled(event: AgentSettledEvent): Promise<void> {
    if (this.foreignRun) { this.foreignRun = false; this.kick(); return; }
    const turn = this.activeTurn();
    if (!turn) return;
    const last = turn.lastAssistant;
    const error = !event.aborted && last?.stopReason === "error" ? (last.errorMessage ?? "助手消息以 error 结束，没有错误信息") : undefined;
    await this.finish(turn, { aborted: event.aborted, ...(error === undefined ? {} : { error }) });
  }

  onDispatchRejected(error: string): boolean {
    this.prunePendingSends();
    const turn = this.current;
    if (turn?.phase === "dispatched" && this.takePending((e) => e.turnId === turn.id && e.kind === "main" && !e.turnEnded)) {
      this.finish(turn, { aborted: false, error: `pi 拒绝了这一轮：${error}` }).then(undefined, (f: unknown) => { throw f; });
      return true;
    }
    if (turn?.phase === "running") {
      const entry = this.takePending((e) => e.turnId === turn.id && e.kind === "steer" && !e.turnEnded);
      if (entry) {
        if (entry.steer) {
          this.deps.queue.requeueSteer(entry.steer.msg);
          this.deps.diagnostics.warn("turn", `pi 拒绝了插入当前回合的消息（${entry.steer.msg.thread}），已放回队列`, error);
          this.kick();
        }
        return true;
      }
    }
    if (this.takePending((e) => e.turnEnded)) {
      this.deps.diagnostics.warn("turn", "pi 拒绝了一轮已经超时结束的回合的输入，当前回合不受影响", error);
      return true;
    }
    return false;
  }

  private startWatchdog(turn: ActiveTurn): void {
    turn.watchdog = setInterval(() => {
      if (turn.phase !== "dispatched") { if (turn.watchdog) { clearInterval(turn.watchdog); turn.watchdog = null; } return; }
      turn.idleTicks = this.deps.ctx()?.isIdle() ? turn.idleTicks + 1 : 0;
      if (turn.idleTicks < DISPATCH_IDLE_LIMIT) return;
      clearInterval(turn.watchdog!);
      turn.watchdog = null;
      const expiresAt = Date.now() + ABANDONED_TTL_MS;
      for (const e of this.pendingSends) if (e.turnId === turn.id && e.kind === "main") { e.turnEnded = true; e.expiresAt = expiresAt; }
      this.finish(turn, { aborted: false, error: `pi 在 ${DISPATCH_IDLE_LIMIT} 秒内没有开始这一轮，也没有报告错误` }).then(undefined, (f: unknown) => { throw f; });
    }, IDLE_CHECK_MS);
    turn.watchdog.unref();
  }

  private startTyping(turn: ActiveTurn): void {
    const origin = turn.origin;
    if (origin === null) return;
    const send = () => {
      if (!this.deps.gateway.connected) return;
      this.deps.gateway.request("typing", { target: origin }).then(undefined, (error: Error) => {
        if (turn.typingFailed) return;
        turn.typingFailed = true;
        this.deps.diagnostics.warn("typing", `向 ${origin} 发送输入状态失败`, error.message);
      });
    };
    send();
    turn.typingTimer = setInterval(send, TYPING_INTERVAL_MS);
    turn.typingTimer.unref();
  }

  private notifyGateway(turn: ActiveTurn | null): void {
    this.deps.gateway.notify("turn", turn ? { active: true, origin: turn.origin, role: turn.role, startedAt: turn.startedAt } : { active: false });
  }

  renotify(): void { if (this.current && this.current.phase !== "preparing") this.notifyGateway(this.current); }

  private async sendThroughOutbound(reply: OutboundReply, turn?: ActiveTurn): Promise<void> {
    const started = Date.now();
    const run = this.deps.outbound.run(reply, this.deps.sendReply);
    run.result.then(undefined, (e: Error) => this.deps.diagnostics.err("outbound", `发送到 ${reply.target} 失败`, e.message));
    await run.progressed;
    const dur = Math.max(0, Date.now() - started);
    if (turn) turn.sendMs += dur;
    this.emitTelemetry({ kind: "phase", phase: "send", turnId: turn?.id ?? "", durationMs: dur });
  }

  private async endClassifierTurn(turn: ActiveTurn): Promise<void> {
    const end = await this.deps.agent.classifierTurnEnd(turn.id);
    if (end.restored || end.detail) {
      this.deps.diagnostics.err(
        "classifier-restore",
        end.restored
          ? "本轮（member）结束时 daemon 恢复了被修改的 CLASSIFIER.md"
          : "本轮（member）中 CLASSIFIER.md 有变化：回合开始时它不是普通文件，daemon 没有恢复，只报告了这次变化",
        end.detail,
        false,
      );
    }
  }

  private async finish(turn: ActiveTurn, result: { aborted: boolean; error?: string }): Promise<void> {
    const finishStarted = Date.now();
    const sendMsBeforeFinish = turn.sendMs;
    turn.phase = "ending";
    this.stopTimers(turn);
    const text = turn.lastAssistant ? assistantText(turn.lastAssistant.content) : "";
    const info = this.turnInfo(turn);
    if (turn.classifier) await this.endClassifierTurn(turn);

    if (result.error !== undefined) {
      this.deps.diagnostics.err("turn", `回合出错（本轮角色 ${turn.role}，回复目标 ${turn.origin ?? "无"}）`, result.error);
      if (turn.origin !== null) {
        const notice = turn.role === "member" ? this.deps.errorNotice : `处理时出错：${result.error}`;
        const sendStart = Date.now();
        try { await this.deps.gateway.post({ target: turn.origin, markdown: notice }); }
        catch (e) { this.deps.diagnostics.err("outbound", `向 ${turn.origin} 发送错误提示失败`, errorMessage(e)); }
        const dur = Math.max(0, Date.now() - sendStart);
        turn.sendMs += dur;
        this.emitTelemetry({ kind: "phase", phase: "send", turnId: turn.id, durationMs: dur });
      }
    } else if (!result.aborted && turn.replyMode === "final" && turn.origin !== null && !turn.lastAssistantReplied && shouldSendReply(text)) {
      await this.sendThroughOutbound({ target: turn.origin, markdown: text.trim(), files: [], turn: info }, turn);
    }
    await turn.eachChain;

    const record = this.deps.rollback.record;
    if (record && rollbackAckAllowed({
      role: turn.role, viaPrompt: turn.kind === "prompt",
      allSendersAdmins: turn.messages.every((m) => m.sender.role === "admin"),
      messageCount: turn.messages.length, aborted: result.aborted, error: result.error,
    })) {
      try { await this.deps.agent.rollbackAck(record.id); this.deps.rollback.clear(record.id); }
      catch (e) { this.deps.diagnostics.warn("rollback", `回滚记录 ${record.id} 的确认没有交给 daemon`, errorMessage(e)); }
    }

    if (turn.listenersStarted) {
      const ended: TurnResult = { text, aborted: result.aborted, ...(result.error === undefined ? {} : { error: result.error }) };
      invokeListeners(this.deps.turnEndListeners, this.deps.diagnostics, (n) => `扩展 ${n} 的 onTurnEnd 监听函数抛出异常`, (fn) => fn(info, ended));
    }

    const requeued: InboundMessage[] = [];
    for (let i = this.pendingSends.length - 1; i >= 0; i -= 1) {
      const e = this.pendingSends[i];
      if (e.turnId !== turn.id || e.turnEnded) continue;
      this.pendingSends.splice(i, 1);
      if (e.steer) {
        if (result.aborted && e.inputSeen) this.settleSteer(e.steer);
        else requeued.push(e.steer.msg);
      }
    }
    for (const msg of requeued) this.deps.queue.requeueSteer(msg);
    if (requeued.length > 0) this.deps.diagnostics.warn("turn", `回合结束时有 ${requeued.length} 条插入消息尚未进入运行，已放回队列`);

    const sendDuringFinish = Math.max(0, turn.sendMs - sendMsBeforeFinish);
    const settleMs = Math.max(0, Date.now() - finishStarted - sendDuringFinish);
    const status = result.aborted ? "aborted" : result.error !== undefined ? "error" : "completed";
    this.emitTelemetry({
      kind: "turn_settled",
      turnId: turn.id,
      threadId: turn.origin ?? "",
      channelId: turn.channelId,
      settleMs,
      sendMs: turn.sendMs,
      status,
    });

    this.current = null;
    this.notifyGateway(null);
    this.kick();
  }

  status(): string[] {
    const turn = this.current;
    const queued = this.deps.queue.summary();
    return [
      turn
        ? `当前回合：${turn.kind}${turn.systemKind ? `（${turn.systemKind}）` : ""}，角色 ${turn.role}，目标 ${turn.origin ?? "无"}，阶段 ${turn.phase}，开始于 ${turn.startedAt}`
        : this.foreignRun ? "当前回合：无（正在中止一轮不是由 bearbot-im 发起的运行）" : "当前回合：无",
      `派发队列：${queued.length} 项`,
      ...queued.slice(0, 20).map((item) => `  ${item}`),
    ];
  }
}
