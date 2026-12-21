import type { InboundMessage, InboundMiddleware, MiddlewareControl, OutboundMiddleware, OutboundReply } from "../../../sdk/index.ts";
import { errorDetail, type Diagnostics } from "./diagnostics.ts";
import type { GatewaySender, WireMessage } from "./gateway-client.ts";
import { cloneMessage, messageFromWire } from "./render.ts";


export interface AckState { acked: number | null; done: number[] }

export class AckTracker {
  private readonly order: number[] = [];
  private readonly known = new Set<number>();
  private readonly done = new Set<number>();
  private ackedSeq: number | null = null;
  private readonly listeners = new Set<(state: AckState) => void>();

  get acked(): number | null { return this.ackedSeq; }
  state = (): AckState => ({ acked: this.ackedSeq, done: this.order.filter((s) => this.done.has(s)) });
  isComplete = (seq: number): boolean => !this.known.has(seq) || this.done.has(seq);
  incomplete = (): number[] => this.order.filter((s) => !this.done.has(s));

  onChange(listener: (state: AckState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  receive(seq: number): boolean {
    if (!Number.isInteger(seq)) throw new Error(`seq 不是整数：${seq}`);
    if ((this.ackedSeq !== null && seq <= this.ackedSeq) || this.known.has(seq)) return false;
    this.known.add(seq);
    let i = this.order.length;
    while (i > 0 && this.order[i - 1] > seq) i -= 1;
    this.order.splice(i, 0, seq);
    return true;
  }

  complete(seqs: readonly number[]): void {
    let changed = false;
    for (const seq of seqs) {
      if (this.known.has(seq) && !this.done.has(seq)) { this.done.add(seq); changed = true; }
    }
    if (!changed) return;
    while (this.order.length > 0 && this.done.has(this.order[0])) {
      const seq = this.order.shift() as number;
      this.done.delete(seq);
      this.known.delete(seq);
      this.ackedSeq = seq;
    }
    const state = this.state();
    for (const listener of this.listeners) listener(state);
  }
}

export interface Owner { name: string; generation: number }
export interface Registration<T> { readonly fn: T; readonly order: number; readonly index: number; readonly owner: Owner; active: boolean }

export class Registry<T> {
  private entries: Registration<T>[] = [];
  private counter = 0;
  private readonly removedListeners = new Set<(entry: Registration<T>) => void>();

  add(fn: T, order: number, owner: Owner): () => void {
    if (!Number.isFinite(order)) throw new Error(`order 必须是有限的数字：${order}`);
    const entry: Registration<T> = { fn, order, index: this.counter++, owner, active: true };
    this.entries.push(entry);
    this.entries.sort((a, b) => a.order - b.order || a.index - b.index);
    return () => this.remove(entry);
  }

  remove(entry: Registration<T>): void {
    if (!entry.active) return;
    entry.active = false;
    this.entries = this.entries.filter((c) => c !== entry);
    for (const listener of this.removedListeners) listener(entry);
  }

  removeGeneration(generation: number): void {
    for (const entry of [...this.entries]) if (entry.owner.generation === generation) this.remove(entry);
  }

  onRemoved(listener: (entry: Registration<T>) => void): void { this.removedListeners.add(listener); }
  list = (): readonly Registration<T>[] => this.entries;

  firstAfter(after: Registration<T> | null): Registration<T> | undefined {
    return after === null
      ? this.entries[0]
      : this.entries.find((e) => e.order > after.order || (e.order === after.order && e.index > after.index));
  }
}

export type Subscriber = (msg: Readonly<InboundMessage>) => void | Promise<void>;
export interface RouteTarget { route(msg: InboundMessage): void }
export interface DropRecord { time: number; seq: number[]; thread: string; by: string; reason: string; text: string }

type Stage = { kind: "subscriber" | "middleware"; name: string; entry: Registration<InboundMiddleware> | null; since: number; warned: boolean };
type Step = { entry: Registration<InboundMiddleware>; snapshot: InboundMessage; moved: boolean };

export const DROPS_KEPT = 20;

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export const isPromise = (value: unknown): value is PromiseLike<unknown> =>
  value !== null && typeof value === "object" && typeof (value as { then?: unknown }).then === "function";

export function invokeListeners<T>(
  registry: Registry<T>,
  diagnostics: Diagnostics,
  message: (owner: string) => string,
  call: (fn: T) => unknown,
  catchAsync = false,
): void {
  const report = (name: string, error: unknown) => diagnostics.err(`listener:${name}`, message(name), errorDetail(error));
  for (const entry of [...registry.list()]) {
    if (!entry.active) continue;
    try {
      const result = call(entry.fn);
      if (catchAsync && isPromise(result)) result.then(undefined, (e: unknown) => report(entry.owner.name, e));
    } catch (error) {
      report(entry.owner.name, error);
    }
  }
}

function timeOf(m: InboundMessage): number {
  const value = Date.parse(m.time);
  if (Number.isNaN(value)) throw new Error(`消息时间无法解析：${m.time}`);
  return value;
}

export function mergeMessages(msgs: InboundMessage[]): InboundMessage {
  if (msgs.length === 0) throw new Error("merge 需要至少一条消息");
  const senders = [...new Set(msgs.map((m) => `${m.sender.id}（${m.sender.role}）`))];
  if (senders.length > 1) throw new Error(`merge 只能合并同一个发送者、同一角色的消息，收到了 ${senders.join("、")} 的消息`);
  const sorted = msgs.map((m, i) => [m, i] as const).sort((a, b) => timeOf(a[0]) - timeOf(b[0]) || a[1] - b[1]).map(([m]) => m);
  const merged = cloneMessage(sorted[sorted.length - 1]);
  merged.seq = [...new Set(sorted.flatMap((m) => m.seq))].sort((a, b) => a - b);
  merged.text = sorted.map((m) => m.text).filter(Boolean).join("\n");
  merged.attachments = sorted.flatMap((m) => m.attachments.map((a) => ({ ...a })));
  merged.context = sorted.flatMap((m) => m.context.map((e) => ({ ...e })));
  merged.meta = Object.assign({}, ...sorted.map((m) => m.meta));
  merged.trigger = sorted.some((m) => m.trigger);
  merged.mentionsBot = sorted.some((m) => m.mentionsBot);
  merged.edited = sorted.every((m) => m.edited);
  merged.stale = sorted.every((m) => m.stale);
  if (sorted.some((m) => m.steer)) merged.steer = true;
  else delete merged.steer;
  const replyTo = sorted.find((m) => m.replyTo)?.replyTo;
  if (replyTo) merged.replyTo = { ...replyTo };
  else delete merged.replyTo;
  return merged;
}

export interface InboundPipelineOptions {
  subscribers: Registry<Subscriber>;
  middleware: Registry<InboundMiddleware>;
  router: RouteTarget;
  ack: AckTracker;
  diagnostics: Diagnostics;
  gateway: GatewaySender;
  holdWarnAfterMs: number;
}

export class InboundPipeline {
  private readonly stages = new Map<number, Stage>();
  private readonly steps = new Set<Step>();
  private subscriberChain: Promise<void> = Promise.resolve();
  private readonly holdTimer: NodeJS.Timeout;
  readonly drops: DropRecord[] = [];

  constructor(private readonly options: InboundPipelineOptions) {
    options.middleware.onRemoved((entry) => {
      for (const step of [...this.steps]) {
        if (step.entry !== entry) continue;
        this.steps.delete(step);
        const held = !step.moved && this.stillHeld(step);
        step.moved = true;
        if (held) this.runFrom(step.snapshot, entry);
      }
    });
    this.holdTimer = setInterval(() => this.checkHolds(), Math.min(60_000, Math.max(50, Math.floor(options.holdWarnAfterMs / 2))));
    this.holdTimer.unref();
  }

  close(): void { clearInterval(this.holdTimer); }

  receive(wire: WireMessage): void {
    if (wire.seq.length !== 1) throw new Error(`gateway 消息的 seq 应当只有一个元素：${JSON.stringify(wire.seq)}`);
    if (!this.options.ack.receive(wire.seq[0])) return;
    const message = messageFromWire(wire);
    this.setStage(message.seq, { kind: "subscriber", name: "订阅者", entry: null });
    this.subscriberChain = this.subscriberChain.then(() => this.runSubscribers(message));
  }

  held = (): { seq: number; stage: string; since: number }[] =>
    [...this.stages.entries()].map(([seq, s]) => ({ seq, stage: `${s.kind}:${s.name}`, since: s.since }));

  private setStage(seqs: readonly number[], stage: Omit<Stage, "since" | "warned">): void {
    const now = Date.now();
    for (const seq of seqs) if (!this.options.ack.isComplete(seq)) this.stages.set(seq, { ...stage, since: now, warned: false });
  }

  private stillHeld = (step: Step): boolean => step.snapshot.seq.every((seq) => this.stages.get(seq)?.entry === step.entry);

  private async runSubscribers(message: InboundMessage): Promise<void> {
    for (const entry of [...this.options.subscribers.list()]) {
      if (!entry.active) continue;
      this.setStage(message.seq, { kind: "subscriber", name: entry.owner.name, entry: null });
      try {
        await entry.fn(deepFreeze(cloneMessage(message)));
      } catch (error) {
        this.options.diagnostics.err(`subscriber:${entry.owner.name}`, `订阅者 ${entry.owner.name} 处理消息 seq ${message.seq.join(",")} 时抛出异常`, errorDetail(error));
      }
    }
    this.runFrom(message, null);
  }

  private runFrom(message: InboundMessage, after: Registration<InboundMiddleware> | null): void {
    const entry = this.options.middleware.firstAfter(after);
    if (!entry) {
      for (const seq of message.seq) this.stages.delete(seq);
      this.options.router.route(message);
      return;
    }
    const step: Step = { entry, snapshot: cloneMessage(message), moved: false };
    this.steps.add(step);
    this.setStage(message.seq, { kind: "middleware", name: entry.owner.name, entry });
    const move = () => { if (step.moved) return false; step.moved = true; this.steps.delete(step); return true; };
    const onError = (error: unknown) => {
      const name = entry.owner.name;
      this.options.diagnostics.err(`middleware:${name}`, `中间件 ${name} 处理消息 seq ${step.snapshot.seq.join(",")} 时抛出异常，消息跳过这个中间件继续处理`, errorDetail(error));
      if (!step.moved && this.stillHeld(step) && move()) this.runFrom(step.snapshot, entry);
    };
    const ctl: MiddlewareControl = {
      drop: (msg, reason) => {
        if (!move()) return;
        const seqs = msg.seq.filter((seq) => this.stages.get(seq)?.entry === entry);
        if (seqs.length === 0) return;
        for (const seq of seqs) this.stages.delete(seq);
        this.drops.push({ time: Date.now(), seq: seqs, thread: msg.thread, by: entry.owner.name, reason, text: msg.text.slice(0, 200) });
        if (this.drops.length > DROPS_KEPT) this.drops.shift();
        this.options.ack.complete(seqs);
      },
      merge: mergeMessages,
      reply: async (msg, text) => {
        await this.options.gateway.post({
          target: msg.thread,
          markdown: text,
          ...(msg.platform === "telegram" && msg.id !== "" ? { replyTo: msg.id } : {}),
        });
      },
    };
    try {
      const result = entry.fn(message, (forwarded) => { if (move()) this.runFrom(forwarded, entry); }, ctl);
      if (isPromise(result)) result.then(undefined, onError);
    } catch (error) {
      onError(error);
    }
  }

  private checkHolds(): void {
    for (const step of [...this.steps]) {
      if (!step.snapshot.seq.some((seq) => this.stages.get(seq)?.entry === step.entry)) this.steps.delete(step);
    }
    const now = Date.now();
    const byStage = new Map<string, number[]>();
    for (const [seq, stage] of this.stages) {
      if (stage.warned || now - stage.since < this.options.holdWarnAfterMs) continue;
      stage.warned = true;
      const key = `${stage.kind}:${stage.name}`;
      byStage.set(key, [...(byStage.get(key) ?? []), seq]);
    }
    for (const [key, seqs] of byStage) {
      const sep = key.indexOf(":");
      const name = key.slice(sep + 1);
      const label = key.slice(0, sep) === "subscriber" ? `订阅者 ${name}` : `中间件 ${name}`;
      this.options.diagnostics.warn(`hold:${name}`, `消息 seq ${seqs.join(",")} 在${label}中停留超过 ${Math.round(this.options.holdWarnAfterMs / 1000)} 秒，没有交给下一步也没有丢弃`);
    }
  }
}

export type OutboundResult = { kind: "sent"; ref: string; reply: OutboundReply } | { kind: "dropped"; by: string; reason: string };
export type OutboundOutcome = OutboundResult | { kind: "held"; middleware: string; thread: string };
export interface OutboundRun { result: Promise<OutboundResult>; progressed: Promise<void>; held: Promise<{ middleware: string; thread: string }> }
export type OutboundSend = (reply: OutboundReply) => Promise<{ ref: string }>;

type OutboundStep = { entry: Registration<OutboundMiddleware>; snapshot: OutboundReply; moved: boolean; timer: NodeJS.Timeout | null; resume: (reply: OutboundReply) => void };

export class OutboundPipeline {
  private readonly steps = new Set<OutboundStep>();

  constructor(
    private readonly middleware: Registry<OutboundMiddleware>,
    private readonly diagnostics: Diagnostics,
    private readonly holdWarnAfterMs: number,
  ) {
    middleware.onRemoved((entry) => {
      for (const step of [...this.steps]) {
        if (step.entry !== entry) continue;
        this.steps.delete(step);
        if (!step.moved) {
          step.moved = true;
          if (step.timer) { clearTimeout(step.timer); step.timer = null; }
          step.resume(step.snapshot);
        }
      }
    });
  }

  run(reply: OutboundReply, send: OutboundSend): OutboundRun {
    const result = Promise.withResolvers<OutboundResult>();
    const progressed = Promise.withResolvers<void>();
    const held = Promise.withResolvers<{ middleware: string; thread: string }>();
    let heldResolved = false;

    const forward = (current: OutboundReply, after: Registration<OutboundMiddleware> | null): void => {
      const entry = this.middleware.firstAfter(after);
      if (!entry) {
        const fail = (error: unknown) => { result.reject(error instanceof Error ? error : new Error(String(error))); progressed.resolve(); };
        try {
          send(current).then((sent) => { result.resolve({ kind: "sent", ref: sent.ref, reply: current }); progressed.resolve(); }, fail);
        } catch (error) {
          fail(error);
        }
        return;
      }
      const step: OutboundStep = { entry, snapshot: { ...current, files: [...current.files] }, moved: false, timer: null, resume: (r) => forward(r, entry) };
      this.steps.add(step);
      const move = (): boolean => {
        if (step.moved) return false;
        step.moved = true;
        if (step.timer) { clearTimeout(step.timer); step.timer = null; }
        this.steps.delete(step);
        return true;
      };
      const failed = (error: unknown) => {
        this.diagnostics.err(`outbound-middleware:${entry.owner.name}`, `出站中间件 ${entry.owner.name} 处理发往 ${step.snapshot.target} 的消息时抛出异常，消息跳过这个中间件继续处理`, errorDetail(error));
        if (move()) forward(step.snapshot, entry);
      };
      try {
        const value = entry.fn(
          current,
          (forwarded) => { if (move()) forward(forwarded, entry); },
          { drop: (reason) => { if (!move()) return; progressed.resolve(); result.resolve({ kind: "dropped", by: entry.owner.name, reason }); } },
        );
        if (isPromise(value)) value.then(undefined, failed);
        if (!step.moved) {
          if (!heldResolved) { heldResolved = true; held.resolve({ middleware: entry.owner.name, thread: step.snapshot.target }); }
          progressed.resolve();
          step.timer = setTimeout(() => {
            if (!step.moved) {
              this.diagnostics.warn(`hold:${entry.owner.name}`, `发往 ${step.snapshot.target} 的消息在出站中间件 ${entry.owner.name} 中停留超过 ${Math.round(this.holdWarnAfterMs / 1000)} 秒，没有交给下一步也没有丢弃`);
            }
          }, this.holdWarnAfterMs);
          step.timer.unref();
        }
      } catch (error) {
        failed(error);
      }
    };
    forward(reply, null);
    return { result: result.promise, progressed: progressed.promise, held: held.promise };
  }

  held = (): { target: string; middleware: string }[] =>
    [...this.steps].filter((s) => !s.moved).map((s) => ({ target: s.snapshot.target, middleware: s.entry.owner.name }));
}
