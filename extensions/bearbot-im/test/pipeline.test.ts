import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext, InputEvent, MessageStartEvent } from "@earendil-works/pi-coding-agent";
import type { InboundMessage, InboundMiddleware, Next, OutboundMiddleware, OutboundReply } from "../../../sdk/index.ts";
import { waitFor } from "../../shared/test-helpers.ts";
import { AgentClient } from "../src/agent-client.ts";
import { Bridge, readConfig } from "../src/bridge.ts";
import { Diagnostics, diagnosticsFile } from "../src/diagnostics.ts";
import { type ActiveTurn, canSteer, Dispatcher, type TurnEndListener, type TurnStartListener, TurnQueue } from "../src/dispatch.ts";
import { GatewayClient, type WireBinding } from "../src/gateway-client.ts";
import { AckTracker, type AckState, InboundPipeline, mergeMessages, OutboundPipeline, Registry, type Subscriber } from "../src/pipeline.ts";
import { messageFromWire } from "../src/render.ts";
import { RollbackState } from "../src/rollback.ts";
import { agentEnv, EXTENSION_DIR, removeTempDirs, tempDir, wire } from "./helpers.ts";

afterAll(removeTempDirs);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Setup {
  ack: AckTracker;
  queue: TurnQueue;
  diagnostics: Diagnostics;
  file: string;
  subscribers: Registry<Subscriber>;
  middleware: Registry<InboundMiddleware>;
  pipeline: InboundPipeline;
}

const pipelines: InboundPipeline[] = [];

afterEach(() => {
  for (const pipeline of pipelines.splice(0)) pipeline.close();
});

function setup(options: { holdWarnAfterMs?: number; observeLimit?: number } = {}): Setup {
  const workspace = tempDir("bbim-pipe-");
  const file = diagnosticsFile(workspace);
  const diagnostics = new Diagnostics(file);
  const ack = new AckTracker();
  const queue = new TurnQueue(options.observeLimit ?? 30, ack);
  const subscribers = new Registry<Subscriber>();
  const middleware = new Registry<InboundMiddleware>();
  const gateway = new GatewayClient(join(workspace, "gateway.sock"), () => ack.state());
  const pipeline = new InboundPipeline({
    subscribers,
    middleware,
    router: queue,
    ack,
    diagnostics,
    gateway,
    holdWarnAfterMs: options.holdWarnAfterMs ?? 600_000,
  });
  pipelines.push(pipeline);
  return { ack, queue, diagnostics, file, subscribers, middleware, pipeline };
}

const owner = (name: string) => ({ name, generation: 1 });

function queuedTexts(queue: TurnQueue): string[] {
  const texts: string[] = [];
  for (let batch = queue.takeNext(); batch; batch = queue.takeNext()) {
    if (batch.kind === "message") texts.push(...batch.messages.map((message) => message.text));
  }
  return texts;
}

type DebounceState = Map<string, { items: { msg: InboundMessage; next: Next }[]; timer: NodeJS.Timeout }>;

function debounce(pending: DebounceState, diagnostics: Diagnostics): InboundMiddleware {
  return (msg, next, ctl) => {
    if (!msg.trigger) return next(msg);
    const key = `${msg.thread}|${msg.sender.id}|${msg.sender.role}`;
    const entry = pending.get(key) ?? { items: [], timer: undefined as unknown as NodeJS.Timeout };
    clearTimeout(entry.timer);
    entry.items.push({ msg, next });
    entry.timer = setTimeout(() => {
      pending.delete(key);
      try {
        entry.items[entry.items.length - 1].next(ctl.merge(entry.items.map((item) => item.msg)));
      } catch (error) {
        diagnostics.add({ source: "extension:debounce", level: "error", message: "debounce 合并消息失败", detail: String(error) });
        for (const item of entry.items) item.next(item.msg);
      }
    }, 300);
    pending.set(key, entry);
  };
}

function fileRecords(file: string): { source: string; level: string; message: string }[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

describe("AckTracker", () => {
  test("acks the highest seq up to which every received message is complete and reports the completed seqs above it", () => {
    const ack = new AckTracker();
    const states: AckState[] = [];
    ack.onChange((state) => states.push(state));
    for (const seq of [3, 5, 8]) expect(ack.receive(seq)).toBe(true);
    ack.complete([5]);
    expect(ack.acked).toBeNull();
    expect(ack.state()).toEqual({ acked: null, done: [5] });
    ack.complete([5]);
    ack.complete([3]);
    expect(ack.acked).toBe(5);
    expect(ack.receive(5)).toBe(false);
    expect(ack.receive(8)).toBe(false);
    ack.complete([8]);
    expect(ack.acked).toBe(8);
    expect(states).toEqual([{ acked: null, done: [5] }, { acked: 5, done: [] }, { acked: 8, done: [] }]);
    expect(ack.incomplete()).toEqual([]);
  });
});

describe("inbound pipeline", () => {
  test("subscribers run before middleware and get a read-only copy", async () => {
    const s = setup();
    const events: string[] = [];
    s.subscribers.add((msg) => {
      events.push(`subscriber:${msg.text}`);
      (msg as InboundMessage).text = "changed";
    }, 0, owner("watcher"));
    s.middleware.add((msg, next) => {
      events.push(`middleware:${msg.text}`);
      next(msg);
    }, 0, owner("mw"));
    s.pipeline.receive(wire({ text: "hello" }));
    await waitFor(() => s.queue.size === 1, "message routed to queue");
    expect(events).toEqual(["subscriber:hello", "middleware:hello"]);
    expect(queuedTexts(s.queue)).toEqual(["hello"]);
    expect(s.diagnostics.pending().map((record) => record.source)).toEqual(["subscriber:watcher"]);
  });

  test("middleware runs by order, equal order keeps registration order", async () => {
    const s = setup();
    const calls: string[] = [];
    const mark = (name: string): InboundMiddleware => (msg, next) => {
      calls.push(name);
      msg.text += `>${name}`;
      next(msg);
    };
    s.middleware.add(mark("a20"), 20, owner("a"));
    s.middleware.add(mark("b10"), 10, owner("b"));
    s.middleware.add(mark("c10"), 10, owner("c"));
    s.middleware.add(mark("d-5"), -5, owner("d"));
    s.pipeline.receive(wire({ text: "x" }));
    await waitFor(() => s.queue.size === 1, "middleware chain finished");
    expect(calls).toEqual(["d-5", "b10", "c10", "a20"]);
    expect(queuedTexts(s.queue)).toEqual(["x>d-5>b10>c10>a20"]);
  });

  test("merge carries every seq and completes them together", async () => {
    const s = setup();
    const held: InboundMessage[] = [];
    let latestNext: Next | null = null;
    s.middleware.add((msg, next, ctl) => {
      held.push(msg);
      latestNext = next;
      if (held.length === 3) latestNext(ctl.merge(held));
    }, 10, owner("debounce"));
    const first = wire({ text: "一", trigger: false, time: "2026-10-26T14:00:01+08:00" });
    const second = wire({ text: "二", trigger: false, time: "2026-10-26T14:00:02+08:00" });
    const third = wire({ text: "三", trigger: false, time: "2026-10-26T14:00:03+08:00" });
    s.pipeline.receive(first);
    s.pipeline.receive(second);
    await waitFor(() => held.length === 2, "two messages held");
    expect(s.ack.acked).toBeNull();
    s.pipeline.receive(third);
    await waitFor(() => s.ack.acked === third.seq[0], "merged messages acked");
    const observed = s.queue.takeObserved("telegram:-100123");
    expect(observed).toHaveLength(1);
    expect(observed[0].seq).toEqual([first.seq[0], second.seq[0], third.seq[0]]);
    expect(observed[0].text).toBe("一\n二\n三");
  });

  test("merge joins the messages of one sender in time order", () => {
    const later = messageFromWire(wire({ text: "later", time: "2026-10-26T14:00:05+08:00" }));
    const earlier = messageFromWire(wire({ text: "earlier", time: "2026-10-26T14:00:01+08:00" }));
    const merged = mergeMessages([later, earlier]);
    expect(merged.text).toBe("earlier\nlater");
    expect(merged.sender).toEqual(later.sender);
    expect(merged.seq).toEqual([...earlier.seq, ...later.seq].sort((a, b) => a - b));
  });

  test("merge keeps the steer mark of any message, and has none when no message has it", () => {
    const steered = messageFromWire(wire({ text: "steer", time: "2026-10-26T14:00:01+08:00", steer: true }));
    const plain = messageFromWire(wire({ text: "plain", time: "2026-10-26T14:00:05+08:00" }));
    expect(steered.steer).toBe(true);
    expect(mergeMessages([plain, steered]).steer).toBe(true);
    expect("steer" in mergeMessages([plain, messageFromWire(wire({ text: "again" }))])).toBe(false);
  });

  test("merge rejects messages of different senders", () => {
    const alice = messageFromWire(wire({ text: "alice" }));
    const bob = messageFromWire(wire({ text: "bob", sender: { id: "telegram:456", name: "Bob", role: "member", isBot: false } }));
    expect(() => mergeMessages([alice, bob])).toThrow("merge 只能合并同一个发送者、同一角色的消息，收到了 telegram:123（member）、telegram:456（member） 的消息");
  });

  test("merge rejects messages of one sender whose role changed between them", () => {
    const asAdmin = messageFromWire(wire({ text: "a", sender: { id: "telegram:123", name: "Alice", role: "admin", isBot: false } }));
    const asMember = messageFromWire(wire({ text: "b" }));
    expect(() => mergeMessages([asAdmin, asMember])).toThrow("merge 只能合并同一个发送者、同一角色的消息");
  });

  test("a middleware merging messages of different senders throws; the message it was handling skips it unmerged", async () => {
    const s = setup();
    const held: InboundMessage[] = [];
    s.middleware.add((msg, next, ctl) => {
      held.push(msg);
      if (held.length === 2) next(ctl.merge(held));
    }, 10, owner("mixer"));
    s.pipeline.receive(wire({ text: "alice" }));
    s.pipeline.receive(wire({ text: "bob", sender: { id: "telegram:456", name: "Bob", role: "member", isBot: false } }));
    await waitFor(() => s.queue.size === 1, "bob skipped failing mixer");
    expect(s.pipeline.held().map((item) => item.stage)).toEqual(["middleware:mixer"]);
    expect(queuedTexts(s.queue)).toEqual(["bob"]);
    expect(fileRecords(s.file).filter((record) => record.level === "error").map((record) => record.source)).toEqual(["middleware:mixer"]);
  });

  test("drop completes the message without routing it", async () => {
    const s = setup();
    s.middleware.add((msg, next, ctl) => {
      if (msg.text === "spam") ctl.drop(msg, "垃圾消息");
      else next(msg);
    }, 10, owner("filter"));
    const spam = wire({ text: "spam" });
    s.pipeline.receive(spam);
    await waitFor(() => s.ack.acked === spam.seq[0], "dropped message acked");
    expect(s.queue.size).toBe(0);
    expect(s.pipeline.drops.at(-1)).toMatchObject({ seq: spam.seq, by: "filter", reason: "垃圾消息" });
  });

  test("a held message blocks the ack until it is released by unsubscribing", async () => {
    const s = setup();
    const unsubscribe = s.middleware.add((msg, next) => {
      if (msg.text !== "hold") next(msg);
    }, 10, owner("holder"));
    const a = wire({ text: "a", trigger: false });
    const b = wire({ text: "hold", trigger: false });
    const c = wire({ text: "c", trigger: false });
    for (const message of [a, b, c]) s.pipeline.receive(message);
    await waitFor(() => s.ack.acked === a.seq[0] && s.pipeline.held().length === 1 && s.queue.observedCount("telegram:-100123") === 2, "a and c observed while b held");
    expect(s.pipeline.held().map((item) => item.seq)).toEqual(b.seq);
    unsubscribe();
    expect(s.ack.acked).toBe(c.seq[0]);
    expect(s.queue.takeObserved("telegram:-100123").map((message) => message.text)).toEqual(["a", "c", "hold"]);
  });

  test("a held message continues once when the middleware calls next after its registration was removed", async () => {
    const s = setup();
    const pending: DebounceState = new Map();
    s.middleware.add(debounce(pending, s.diagnostics), 100, owner("debounce"));
    const a = wire({ text: "a", time: "2026-10-26T14:00:01+08:00" });
    const b = wire({ text: "b", time: "2026-10-26T14:00:02+08:00" });
    s.pipeline.receive(a);
    s.pipeline.receive(b);
    await waitFor(() => s.pipeline.held().length === 2, "both messages held in debounce");
    expect(s.pipeline.held().map((item) => item.seq)).toEqual([...a.seq, ...b.seq]);
    s.middleware.removeGeneration(1);
    expect(s.ack.acked).toBeNull();
    await waitFor(() => pending.size === 0, "debounce timer fired");
    expect(queuedTexts(s.queue)).toEqual(["a", "b"]);
    expect(s.pipeline.held()).toEqual([]);
  });

  test("the debounce example merges by sender and role, so an admin change between two messages keeps them apart", async () => {
    const s = setup();
    const pending: DebounceState = new Map();
    s.middleware.add(debounce(pending, s.diagnostics), 100, owner("debounce"));
    const asMember = wire({ text: "a", time: "2026-10-26T14:00:01+08:00" });
    const asAdmin = wire({ text: "b", time: "2026-10-26T14:00:02+08:00", sender: { id: "telegram:123", name: "Alice", role: "admin", isBot: false } });
    const again = wire({ text: "c", time: "2026-10-26T14:00:03+08:00", sender: { id: "telegram:123", name: "Alice", role: "admin", isBot: false } });
    for (const message of [asMember, asAdmin, again]) s.pipeline.receive(message);
    await waitFor(() => s.queue.size === 2 && pending.size === 0, "debounced groups flushed");
    expect(queuedTexts(s.queue)).toEqual(["a", "b\nc"]);
    expect(s.diagnostics.pending()).toEqual([]);
  });

  test("a late drop from a removed middleware leaves the message with the middleware that holds it now", async () => {
    const s = setup();
    const late: (() => void)[] = [];
    const unsubscribe = s.middleware.add((msg, _next, ctl) => {
      late.push(() => ctl.drop(msg, "太晚了"));
    }, 10, owner("first"));
    s.middleware.add(() => {}, 20, owner("second"));
    const message = wire({ text: "held" });
    s.pipeline.receive(message);
    await waitFor(() => late.length === 1, "first middleware captured message");
    unsubscribe();
    expect(s.pipeline.held()).toMatchObject([{ seq: message.seq[0], stage: "middleware:second" }]);
    late[0]();
    expect(s.pipeline.held()).toMatchObject([{ seq: message.seq[0], stage: "middleware:second" }]);
    expect(s.pipeline.drops).toEqual([]);
    expect(s.ack.acked).toBeNull();
  });

  test("holding longer than hold_warn_after gives a warning diagnostic", async () => {
    const s = setup({ holdWarnAfterMs: 100 });
    s.middleware.add(() => {}, 10, owner("sleepy"));
    const message = wire({ text: "held" });
    s.pipeline.receive(message);
    const warnings = await waitFor(() => {
      const list = fileRecords(s.file).filter((record) => record.source === "hold:sleepy");
      return list.length > 0 ? list : null;
    }, "hold warning written");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].level).toBe("warning");
    expect(warnings[0].message).toContain(`seq ${message.seq[0]}`);
  });

  test("a throwing middleware is skipped with the message as it was before it", async () => {
    const s = setup();
    s.middleware.add((msg, next) => {
      msg.meta.nested = { count: 1 };
      next(msg);
    }, 5, owner("init"));
    s.middleware.add((msg) => {
      msg.text = "broken";
      (msg.meta.nested as { count: number }).count = 99;
      throw new Error("sync failure");
    }, 10, owner("sync-thrower"));
    s.middleware.add(async (msg) => {
      msg.text = "also broken";
      await sleep(5);
      throw new Error("async failure");
    }, 20, owner("async-thrower"));
    let observedNested = 0;
    s.middleware.add((msg, next) => {
      observedNested = (msg.meta.nested as { count: number }).count;
      msg.text += "!";
      next(msg);
    }, 30, owner("ok"));
    s.pipeline.receive(wire({ text: "original" }));
    await waitFor(() => s.queue.size === 1, "message passed ok middleware");
    expect(observedNested).toBe(1);
    expect(queuedTexts(s.queue)).toEqual(["original!"]);
    const errors = fileRecords(s.file).filter((record) => record.level === "error").map((record) => record.source);
    expect(errors).toEqual(["middleware:sync-thrower", "middleware:async-thrower"]);
  });

  test("a middleware that throws after passing the message on does not duplicate it", async () => {
    const s = setup();
    s.middleware.add((msg, next) => {
      next(msg);
      throw new Error("after next");
    }, 10, owner("late-thrower"));
    s.pipeline.receive(wire({ text: "once" }));
    await waitFor(() => s.queue.size === 1, "message routed once");
    expect(queuedTexts(s.queue)).toEqual(["once"]);
    expect(s.diagnostics.pending().map((record) => record.source)).toEqual(["middleware:late-thrower"]);
  });

  test("duplicate seqs after a reconnect are ignored", async () => {
    const s = setup();
    const message = wire({ text: "dup" });
    s.pipeline.receive(message);
    s.pipeline.receive({ ...message });
    await waitFor(() => s.queue.size === 1, "single message queued");
    expect(queuedTexts(s.queue)).toEqual(["dup"]);
  });

  test("observed buffer keeps the newest observe_limit messages per thread", async () => {
    const s = setup({ observeLimit: 2 });
    for (const text of ["1", "2", "3"]) s.pipeline.receive(wire({ text, trigger: false }));
    s.pipeline.receive(wire({ text: "other", trigger: false, thread: "telegram:-100999" }));
    await waitFor(() => s.queue.observedCount("telegram:-100999") === 1, "all observed messages routed");
    expect(s.queue.takeObserved("telegram:-100123").map((message) => message.text)).toEqual(["2", "3"]);
    expect(s.queue.takeObserved("telegram:-100999").map((message) => message.text)).toEqual(["other"]);
  });
});

describe("dispatch queue batching", () => {
  const bob = { id: "telegram:456", name: "Bob", role: "member" as const, isBot: false };

  test("the earliest message picks the thread and the sender; that sender's queued messages in the thread join", () => {
    const ack = new AckTracker();
    const queue = new TurnQueue(30, ack);
    const a1 = messageFromWire(wire({ text: "a1", thread: "t:a" }));
    const b1 = messageFromWire(wire({ text: "b1", thread: "t:b" }));
    const bobA = messageFromWire(wire({ text: "bob-a", thread: "t:a", sender: bob }));
    const a2 = messageFromWire(wire({ text: "a2", thread: "t:a" }));
    const observedA = messageFromWire(wire({ text: "oa", thread: "t:a", trigger: false }));
    for (const message of [a1, b1, bobA, a2, observedA]) {
      ack.receive(message.seq[0]);
      queue.route(message);
    }
    const first = queue.takeNext();
    expect(first?.kind).toBe("message");
    if (first?.kind !== "message") return;
    expect(first.thread).toBe("t:a");
    expect(first.messages.map((message) => message.text)).toEqual(["a1", "a2"]);
    expect(first.observed.map((message) => message.text)).toEqual(["oa"]);
    expect(first.queued.map((message) => message.text)).toEqual(["bob-a"]);
    expect(ack.acked).toBeNull();
    const second = queue.takeNext();
    expect(second?.kind === "message" && second.messages.map((message) => message.text)).toEqual(["b1"]);
    const third = queue.takeNext();
    expect(third?.kind).toBe("message");
    if (third?.kind !== "message") return;
    expect(third.messages.map((message) => message.text)).toEqual(["bob-a"]);
    expect(third.messages[0].sender.id).toBe("telegram:456");
    expect(third.queued).toEqual([]);
    expect(queue.takeNext()).toBeNull();
  });

  test("messages of one sender sent before and after an admin change go to separate turns", () => {
    const ack = new AckTracker();
    const queue = new TurnQueue(30, ack);
    const asAdmin = messageFromWire(wire({ text: "as-admin", sender: { id: "telegram:123", name: "Alice", role: "admin", isBot: false } }));
    const asMember = messageFromWire(wire({ text: "as-member" }));
    for (const message of [asAdmin, asMember]) {
      ack.receive(message.seq[0]);
      queue.route(message);
    }
    const first = queue.takeNext();
    expect(first?.kind === "message" && first.messages.map((message) => message.text)).toEqual(["as-admin"]);
    expect(first?.kind === "message" && first.queued).toEqual([]);
    const second = queue.takeNext();
    expect(second?.kind === "message" && second.messages.map((message) => `${message.text}:${message.sender.role}`)).toEqual(["as-member:member"]);
  });
});

describe("steering into the current turn", () => {
  const steerBinding: WireBinding = {
    channel: "telegram:-100123",
    name: "测试群",
    platform: "telegram",
    trigger: "all",
    prefix: null,
    replyMode: "final",
    interrupt: "steer",
  };
  const alice = { id: "telegram:123", name: "Alice", role: "member" as const, isBot: false };
  const turn = (overrides: Partial<Pick<ActiveTurn, "kind" | "phase" | "origin" | "role" | "senders">> = {}) => ({
    kind: "message" as const,
    phase: "running" as const,
    origin: "telegram:-100123",
    role: "member" as const,
    senders: [alice],
    ...overrides,
  });

  test("a trigger message of the turn's own sender in its thread is steered only when running", () => {
    expect(canSteer(turn(), messageFromWire(wire({})), steerBinding)).toBe(true);
    expect(canSteer(turn({ phase: "dispatched" }), messageFromWire(wire({})), steerBinding)).toBe(false);
  });

  test("messages of other senders wait in the queue, also an admin's message in a member turn", () => {
    const member = messageFromWire(wire({ sender: { id: "telegram:456", name: "Bob", role: "member", isBot: false } }));
    const admin = messageFromWire(wire({ sender: { id: "telegram:1", name: "Root", role: "admin", isBot: false } }));
    expect(canSteer(turn(), member, steerBinding)).toBe(false);
    expect(canSteer(turn(), admin, steerBinding)).toBe(false);
  });

  test("a message of the turn's sender whose role changed during the turn waits in the queue", () => {
    const removedAdmin = messageFromWire(wire({}));
    expect(canSteer(turn({ role: "admin", senders: [{ ...alice, role: "admin" }] }), removedAdmin, steerBinding)).toBe(false);
    const newAdmin = messageFromWire(wire({ sender: { ...alice, role: "admin" } }));
    expect(canSteer(turn(), newAdmin, steerBinding)).toBe(false);
  });

  test("prompt() and system turns take no steered messages", () => {
    expect(canSteer(turn({ kind: "prompt", senders: [] }), messageFromWire(wire({})), steerBinding)).toBe(false);
    expect(canSteer(turn({ kind: "system", senders: [] }), messageFromWire(wire({})), steerBinding)).toBe(false);
  });

  test("the binding, the thread, the phase and the trigger still decide", () => {
    expect(canSteer(turn(), messageFromWire(wire({})), { ...steerBinding, interrupt: "queue" })).toBe(false);
    expect(canSteer(turn(), messageFromWire(wire({})), undefined)).toBe(false);
    expect(canSteer(turn({ origin: "telegram:-100123:7" }), messageFromWire(wire({})), steerBinding)).toBe(false);
    expect(canSteer(turn({ phase: "preparing" }), messageFromWire(wire({})), steerBinding)).toBe(false);
    expect(canSteer(turn({ phase: "ending" }), messageFromWire(wire({})), steerBinding)).toBe(false);
    expect(canSteer(turn(), messageFromWire(wire({ trigger: false })), steerBinding)).toBe(false);
    expect(canSteer(turn(), messageFromWire(wire({ stale: true })), steerBinding)).toBe(false);
  });

  test("!steer is steered whatever the binding's interrupt; the other conditions still decide", () => {
    const queueBinding: WireBinding = { ...steerBinding, interrupt: "queue" };
    const root = { id: "telegram:1", name: "Root", role: "admin" as const, isBot: false };
    const rootTurn = turn({ role: "admin", senders: [root] });
    const steer = (overrides: Parameters<typeof wire>[0]) => messageFromWire(wire({ sender: root, steer: true, ...overrides }));
    expect(canSteer(rootTurn, messageFromWire(wire({ sender: root })), queueBinding)).toBe(false);
    expect(canSteer(rootTurn, steer({}), queueBinding)).toBe(true);
    expect(canSteer(rootTurn, steer({}), undefined)).toBe(true);
    expect(canSteer(turn({ role: "admin", senders: [{ ...alice, role: "admin" }] }), steer({}), queueBinding)).toBe(false);
    expect(canSteer(turn(), steer({}), queueBinding)).toBe(false);
    expect(canSteer({ ...rootTurn, origin: "telegram:-100123:7" }, steer({}), queueBinding)).toBe(false);
    expect(canSteer({ ...rootTurn, kind: "prompt", senders: [] }, steer({}), queueBinding)).toBe(false);
    expect(canSteer(rootTurn, steer({ stale: true }), queueBinding)).toBe(false);
    expect(canSteer(rootTurn, steer({ trigger: false }), queueBinding)).toBe(false);
  });
});

describe("outbound pipeline", () => {
  function outboundSetup() {
    const workspace = tempDir("bbim-out-");
    const diagnostics = new Diagnostics(diagnosticsFile(workspace));
    const registry = new Registry<OutboundMiddleware>();
    const pipeline = new OutboundPipeline(registry, diagnostics, 100);
    const gateway = new GatewayClient(join(workspace, "gateway.sock"), () => ({ acked: null, done: [] }));
    const send = (reply: OutboundReply) => gateway.post({ target: reply.target, markdown: reply.markdown });
    return { diagnostics, registry, pipeline, send };
  }

  const reply = (markdown: string): OutboundReply => ({ target: "telegram:1", markdown, files: [], turn: null });

  test("runs by order and reports a drop", async () => {
    const o = outboundSetup();
    o.registry.add((r, next) => next({ ...r, markdown: `${r.markdown}+20` }), 20, owner("second"));
    o.registry.add((r, next) => next({ ...r, markdown: `${r.markdown}+10` }), 10, owner("first"));
    let seen = "";
    o.registry.add((r, _next, ctl) => {
      seen = r.markdown;
      ctl.drop("测试丢弃");
    }, 30, owner("dropper"));
    const run = o.pipeline.run(reply("x"), o.send);
    await run.progressed;
    expect(await run.result).toEqual({ kind: "dropped", by: "dropper", reason: "测试丢弃" });
    expect(seen).toBe("x+10+20");
  });

  test("an exception skips the middleware with the reply as it was before it", async () => {
    const o = outboundSetup();
    o.registry.add((r) => {
      r.markdown = "mangled";
      throw new Error("boom");
    }, 10, owner("thrower"));
    let seen = "";
    o.registry.add((r, _next, ctl) => {
      seen = r.markdown;
      ctl.drop("done");
    }, 20, owner("dropper"));
    const run = o.pipeline.run(reply("clean"), o.send);
    expect((await run.result).kind).toBe("dropped");
    expect(seen).toBe("clean");
    expect(o.diagnostics.pending().map((record) => record.source)).toEqual(["outbound-middleware:thrower"]);
  });

  test("a held reply stops the wait, warns after hold_warn_after and continues when the holder is removed", async () => {
    const o = outboundSetup();
    const unsubscribe = o.registry.add(() => {}, 10, owner("holder"));
    o.registry.add((_r, _next, ctl) => ctl.drop("released"), 20, owner("dropper"));
    const run = o.pipeline.run(reply("wait"), o.send);
    await run.progressed;
    expect(o.pipeline.held()).toEqual([{ target: "telegram:1", middleware: "holder" }]);
    await waitFor(() => o.diagnostics.pending().some((record) => record.source === "hold:holder"), "outbound hold warning");
    expect(o.diagnostics.pending().map((record) => record.source)).toEqual(["hold:holder"]);
    unsubscribe();
    expect(await run.result).toEqual({ kind: "dropped", by: "dropper", reason: "released" });
  });

  test("progressed waits for send() completion, settles on failure, and serializes each sends", async () => {
    const o = outboundSetup();
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const events: string[] = [];

    const run1 = o.pipeline.run(reply("first"), async (r) => {
      events.push(`start:${r.markdown}`);
      await firstPending;
      events.push(`end:${r.markdown}`);
      return { ref: "ref-1" };
    });

    let progressedDone = false;
    void run1.progressed.then(() => {
      progressedDone = true;
    });
    await sleep(20);
    expect(progressedDone).toBe(false);
    expect(events).toEqual(["start:first"]);

    releaseFirst();
    await run1.progressed;
    expect(progressedDone).toBe(true);
    expect(await run1.result).toEqual({ kind: "sent", ref: "ref-1", reply: reply("first") });

    const chain = (async () => {
      const r1 = o.pipeline.run(reply("m1"), async () => {
        events.push("m1:send");
        await sleep(20);
        events.push("m1:done");
        return { ref: "r1" };
      });
      await r1.progressed;
      const r2 = o.pipeline.run(reply("m2"), async () => {
        events.push("m2:send");
        return { ref: "r2" };
      });
      await r2.progressed;
    })();
    await chain;
    expect(events).toEqual(["start:first", "end:first", "m1:send", "m1:done", "m2:send"]);

    const runFail = o.pipeline.run(reply("fail"), async () => {
      throw new Error("gateway post failed");
    });
    await runFail.progressed;
    await expect(runFail.result).rejects.toThrow("gateway post failed");
  });
});

describe("dispatcher prompt() targets error handling", () => {
  test("targets failure rejects prompt(), records diagnostic, ends turn with error, and keeps dispatcher alive", async () => {
    const workspace = tempDir("bbim-disp-");
    const diagnostics = new Diagnostics(diagnosticsFile(workspace));
    const ack = new AckTracker();
    const queue = new TurnQueue(30, ack);
    const gateway = new GatewayClient(join(workspace, "missing.sock"), () => ({ acked: null, done: [] }));
    gateway.post = async () => ({ ref: "err-notice" });
    gateway.request = async <T>(_method: string, _params: unknown): Promise<T> => {
      throw new Error("gateway 未连接，等待 30 秒后仍未恢复（targets）");
    };
    const agent = new AgentClient(join(workspace, "agent.sock"));
    const outbound = new OutboundPipeline(new Registry<OutboundMiddleware>(), diagnostics, 100);
    const rollback = new RollbackState();
    const turnStartListeners = new Registry<TurnStartListener>();
    const turnEndListeners = new Registry<TurnEndListener>();
    const sentReplies: OutboundReply[] = [];
    const endResults: { error: string | null }[] = [];
    turnEndListeners.add((_turn, result) => {
      endResults.push({ error: result.error ?? null });
    }, 10, owner("watcher"));

    let fatalCalled = false;
    const sentMessages: unknown[] = [];
    const pi = {
      sendUserMessage: (content: unknown) => {
        sentMessages.push(content);
      },
      events: { emit: () => {}, on: () => () => {} },
    } as unknown as ExtensionAPI;
    const ctx = {
      isIdle: () => true,
    } as unknown as ExtensionContext;

    const dispatcher = new Dispatcher({
      pi: () => pi,
      ctx: () => ctx,
      canDispatch: () => true,
      queue,
      ack,
      gateway,
      agent,
      diagnostics,
      outbound,
      sendReply: async (r) => {
        sentReplies.push(r);
        return { ref: "err-ref" };
      },
      bindings: () => [{ platform: "console", channel: "console:main", name: "控制台", trigger: "all", prefix: null, replyMode: "final", interrupt: "queue" }],
      rollback,
      turnStartListeners,
      turnEndListeners,
      errorNotice: "出错了",
      rulesMaxBytes: 8192,
      queuedSummaryAfter: 10,
      queuedSummaryPrompt: "summary",
      fatal: () => {
        fatalCalled = true;
      },
    });

    await expect(
      dispatcher.prompt({ text: "定时任务", role: "admin", origin: "console:main" }, "ext"),
    ).rejects.toThrow("无法取得频道 console:main 的私聊属性");

    expect(fatalCalled).toBe(false);
    const sources = diagnostics.pending().map((d) => d.source);
    expect(sources).toContain("prompt:ext");
    expect(sources).toContain("turn");
    expect(endResults).toEqual([]);
    expect(sentReplies.length).toBe(0);

    await dispatcher.prompt({ text: "后续任务", role: "admin" }, "ext");
    expect(sentMessages.length).toBe(1);
  });
});

describe("audit fixes #48-#56", () => {
  test("#48: async outbound middleware hold resolves progressed/held immediately, warns after hold_warn_after, and records send failure after hold", async () => {
    const workspace = tempDir("bbim-48-");
    const diagnostics = new Diagnostics(diagnosticsFile(workspace));
    const registry = new Registry<OutboundMiddleware>();
    const pipeline = new OutboundPipeline(registry, diagnostics, 80);

    let releaseAsync!: () => void;
    let callNext!: (r: OutboundReply) => void;
    registry.add(async (r, next) => {
      callNext = next;
      await new Promise<void>((resolve) => {
        releaseAsync = resolve;
      });
      next(r);
    }, 10, owner("async-holder"));

    const reply: OutboundReply = { target: "telegram:1", markdown: "hello", files: [], turn: null };
    const run = pipeline.run(reply, async () => {
      throw new Error("late post failure");
    });

    await run.progressed;
    expect(await run.held).toEqual({ middleware: "async-holder", thread: "telegram:1" });
    expect(pipeline.held()).toEqual([{ target: "telegram:1", middleware: "async-holder" }]);

    await waitFor(() => diagnostics.pending().some((d) => d.source === "hold:async-holder"), "async outbound hold warning");

    releaseAsync();
    await expect(run.result).rejects.toThrow("late post failure");
    void callNext;
  });

  test("#49 & #50: dispatched phase queues steer until agent_start, steer confirms on message_start, and abandoned turns do not swallow current rejections", async () => {
    const workspace = tempDir("bbim-49-");
    const diagnostics = new Diagnostics(diagnosticsFile(workspace));
    const ack = new AckTracker();
    const queue = new TurnQueue(30, ack);
    const gateway = new GatewayClient(join(workspace, "missing.sock"), () => ({ acked: null, done: [] }));
    gateway.post = async () => ({ ref: "err-notice" });
    const agent = new AgentClient(join(workspace, "agent.sock"));
    const outbound = new OutboundPipeline(new Registry<OutboundMiddleware>(), diagnostics, 100);
    const rollback = new RollbackState();
    const turnStartListeners = new Registry<TurnStartListener>();
    const turnEndListeners = new Registry<TurnEndListener>();
    const endResults: { error?: string }[] = [];
    turnEndListeners.add((_t, r) => endResults.push({ ...(r.error ? { error: r.error } : {}) }), 10, owner("w"));

    const sentPayloads: { content: unknown; opts?: unknown }[] = [];
    const pi = {
      sendUserMessage: (content: unknown, opts?: unknown) => {
        sentPayloads.push({ content, opts });
      },
      events: { emit: () => {}, on: () => () => {} },
    } as unknown as ExtensionAPI;
    const ctx = {
      isIdle: () => true,
      abort: () => {},
    } as unknown as ExtensionContext;

    const steerBinding: WireBinding = {
      platform: "telegram",
      channel: "telegram:-100123",
      name: "group",
      trigger: "all",
      prefix: null,
      replyMode: "final",
      interrupt: "steer",
    };

    const dispatcher = new Dispatcher({
      pi: () => pi,
      ctx: () => ctx,
      canDispatch: () => true,
      queue,
      ack,
      gateway,
      agent,
      diagnostics,
      outbound,
      sendReply: async () => ({ ref: "ref" }),
      bindings: () => [steerBinding],
      rollback,
      turnStartListeners,
      turnEndListeners,
      errorNotice: "出错了",
      rulesMaxBytes: 8192,
      queuedSummaryAfter: 10,
      queuedSummaryPrompt: "summary",
    });

    const obsMsg = messageFromWire(wire({ seq: [1], id: "m1", text: "旁观", trigger: false }));
    ack.receive(1);
    queue.route(obsMsg);

    const mainMsg = messageFromWire(wire({ seq: [2], id: "m2", text: "主消息", sender: { id: "telegram:1", name: "Admin", role: "admin", isBot: false }, trigger: true }));
    ack.receive(2);
    dispatcher.route(mainMsg);
    await waitFor(() => dispatcher.turn?.phase === "dispatched", "main turn dispatched");
    expect(sentPayloads.length).toBe(1);

    const steerMsg = messageFromWire(wire({ seq: [3], id: "m3", text: "补充", sender: { id: "telegram:1", name: "Admin", role: "admin", isBot: false }, trigger: true }));
    ack.receive(3);
    dispatcher.route(steerMsg);
    expect(sentPayloads.length).toBe(1);
    expect(ack.isComplete(3)).toBe(false);
    expect(queue.size).toBe(1);

    const mainText = sentPayloads[0].content as string;
    expect(dispatcher.claimRun({ type: "before_agent_start", messageType: "user", prompt: mainText } as unknown as BeforeAgentStartEvent, ctx)).toBe(true);

    dispatcher.onAgentStart();
    expect(dispatcher.turn?.phase).toBe("running");
    expect(sentPayloads.length).toBe(2);
    expect(sentPayloads[1].opts).toEqual({ deliverAs: "steer" });
    expect(ack.isComplete(3)).toBe(false);

    expect(dispatcher.onDispatchRejected("busy")).toBe(true);
    expect(ack.isComplete(3)).toBe(false);
    expect(queue.size).toBe(1);

    // Confirm requeued steer message was restored at queue head, then route it again without confirming on message_start.
    const requeuedBatch = queue.takeNext();
    expect(requeuedBatch?.kind).toBe("message");
    if (requeuedBatch?.kind !== "message") throw new Error("expected requeued message batch");
    expect(requeuedBatch.messages.map((m) => m.seq)).toEqual([[3]]);
    dispatcher.route(requeuedBatch.messages[0]);

    const steerMsg2 = messageFromWire(wire({ seq: [4], id: "m4", text: "补充2", sender: { id: "telegram:1", name: "Admin", role: "admin", isBot: false }, trigger: true }));
    ack.receive(4);
    dispatcher.route(steerMsg2);
    const steerText2 = sentPayloads.at(-1)!.content as string;
    expect(dispatcher.onInput({ type: "input", source: "extension", text: steerText2 } as InputEvent)).toEqual({ action: "continue" });
    dispatcher.onMessageStart({ type: "message_start", message: { role: "user", content: steerText2, timestamp: Date.now() } } as unknown as MessageStartEvent);
    expect(ack.isComplete(4)).toBe(true);

    await dispatcher.onAgentSettled({ type: "agent_settled", aborted: false } as never);
    // Unconfirmed seq 3 is requeued on settle and dispatched as the next turn.
    await waitFor(() => dispatcher.turn?.phase === "dispatched", "requeued turn dispatched");

    // #50: prepend an abandoned (turnEnded: true) entry ahead of the current turn's pending main entry.
    // The current turn's rejection must still terminate the current turn rather than being swallowed by the abandoned entry.
    const abandonedEntry = {
      turnId: "abandoned-turn-id",
      kind: "main" as const,
      text: "abandoned-prompt",
      inputSeen: false,
      turnEnded: true,
      expiresAt: Date.now() + 60_000,
    };
    (dispatcher as unknown as { pendingSends: Array<typeof abandonedEntry> }).pendingSends.unshift(abandonedEntry);

    expect(dispatcher.onDispatchRejected("no auth")).toBe(true);
    await waitFor(() => endResults.some((r) => r.error?.includes("pi 拒绝了这一轮：no auth")), "current turn rejected");
    expect(endResults.at(-1)?.error).toContain("pi 拒绝了这一轮：no auth");
    expect(dispatcher.turn).toBeNull();

    // Subsequent rejection now consumes the abandoned entry and logs the warning without failing any current turn.
    expect(dispatcher.onDispatchRejected("late abandoned error")).toBe(true);
    expect(diagnostics.pending().some((d) => d.message.includes("已经超时结束的回合"))).toBe(true);
    expect(dispatcher.onDispatchRejected("unmatched")).toBe(false);
  });

  test("#53: restoreObserved restores observed buffer on summary failure and clears when observeLimit is 0", () => {
    const ack = new AckTracker();
    const queue = new TurnQueue(2, ack);
    const obs1 = messageFromWire(wire({ seq: [1], id: "o1", text: "obs1", trigger: false }));
    const obs2 = messageFromWire(wire({ seq: [2], id: "o2", text: "obs2", trigger: false }));
    const obs3 = messageFromWire(wire({ seq: [3], id: "o3", text: "obs3", trigger: false }));
    ack.receive(1);
    ack.receive(2);
    ack.receive(3);
    queue.observe(obs1);
    queue.observe(obs2);
    const taken = queue.takeObserved("telegram:-100123");
    expect(taken).toHaveLength(2);
    queue.observe(obs3);
    queue.restoreObserved("telegram:-100123", taken);
    expect(queue.takeObserved("telegram:-100123").map((m) => m.id)).toEqual(["o2", "o3"]);

    const zeroQueue = new TurnQueue(0, ack);
    zeroQueue.restoreObserved("telegram:-100123", taken);
    expect(zeroQueue.observedCount("telegram:-100123")).toBe(0);
  });

  test("#54 & #56 & #51: GatewayClient buffers notifications until after hello, ctl.reply only passes replyTo on telegram, and Bridge queues admin notices before hello", async () => {
    const root = tempDir("bbim-sock-");
    const sockPath = join(root, "gateway.sock");
    const posted: Record<string, unknown>[] = [];
    const seenMethods: string[] = [];
    const sockets = new Set<Socket>();

    const server = createServer((conn) => {
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const idx = buf.indexOf("\n");
          if (idx < 0) break;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          seenMethods.push(req.method);
          if (req.method === "hello") {
            // Send hello response and notifications in the SAME data chunk (#54).
            const res = JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                bindings: [],
                admins: ["telegram:1", "telegram:2"],
                classifier: { enabled: false, rules: [] },
                self: { telegram: "bot" },
              },
            });
            const notif1 = JSON.stringify({
              jsonrpc: "2.0",
              method: "classifier.changed",
              params: { enabled: true, rules: [] },
            });
            const notif2 = JSON.stringify({
              jsonrpc: "2.0",
              method: "admins.changed",
              params: { admins: ["telegram:1", "telegram:2"] },
            });
            conn.write(`${res}\n${notif1}\n${notif2}\n`);
          } else if (req.method === "origin") {
            const requesters = req.params?.requesters as string[] | undefined;
            if (requesters?.[0] === "telegram:1") {
              conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "origin failed" } })}\n`);
            } else {
              conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { target: "telegram:2" } })}\n`);
            }
          } else if (req.method === "post") {
            posted.push(req.params ?? {});
            conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ref: "ref-1" } })}\n`);
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    let bridge: Bridge | null = null;
    let client: GatewayClient | null = null;
    try {
      // #54: GatewayClient replays notifications after hello.
      const events: string[] = [];
      let classifierEnabled = false;
      client = new GatewayClient(sockPath, () => ({ acked: null, done: [] }));
      client.on("hello", (res) => {
        classifierEnabled = res.classifier.enabled;
        events.push(`hello:${res.classifier.enabled}`);
      });
      client.on("classifier", (s) => {
        classifierEnabled = s.enabled;
        events.push(`classifier:${s.enabled}`);
      });
      client.start();
      await waitFor(() => events.length === 2, "hello and buffered classifier notification");
      expect(events).toEqual(["hello:false", "classifier:true"]);
      expect(classifierEnabled).toBe(true);

      // #56: ctl.reply only passes replyTo for telegram.
      const diag = new Diagnostics(diagnosticsFile(root));
      const ack = new AckTracker();
      const pipe = new InboundPipeline({
        subscribers: new Registry(),
        middleware: new Registry(),
        router: { route: () => {} },
        ack,
        diagnostics: diag,
        gateway: client,
        holdWarnAfterMs: 1000,
      });
      pipelines.push(pipe);
      let replyCalls = 0;
      pipe["options"].middleware.add(async (msg, _next, ctl) => {
        replyCalls += 1;
        await ctl.reply(msg, "pong");
        ctl.drop(msg, "replied");
      }, 1, owner("replier"));
      pipe.receive(wire({ seq: [1], platform: "qq", channel: { id: "qq:G1", isDM: false }, thread: "qq:G1", id: "qq-id-1" }));
      pipe.receive(wire({ seq: [2], platform: "slack", channel: { id: "slack:C1", isDM: false }, thread: "slack:C1:ts1", id: "sl-id-1" }));
      pipe.receive(wire({ seq: [3], platform: "telegram", channel: { id: "telegram:-1", isDM: false }, thread: "telegram:-1", id: "tg-id-1" }));
      await waitFor(() => posted.length === 3, "three platform replies posted");
      expect(replyCalls).toBe(3);
      expect(posted[0]).toEqual({ target: "qq:G1", markdown: "pong" });
      expect(posted[1]).toEqual({ target: "slack:C1:ts1", markdown: "pong" });
      expect(posted[2]).toEqual({ target: "telegram:-1", markdown: "pong", replyTo: "tg-id-1" });
      client.close();
      client = null;

      // #51: Bridge queues admin notice before hello, isolates per-admin failure.
      posted.length = 0;
      const ws = join(root, "ws");
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, "AGENTS.md"), "# test\n");
      const config = readConfig(
        agentEnv(root, ws, {
          BEARBOT_GATEWAY_SOCKET: sockPath,
          BEARBOT_AGENT_SOCKET: join(root, "missing-agent.sock"),
          BEARBOT_CLASSIFIER_TIMEOUT: "1000",
          BEARBOT_CLASSIFIER_RULES_MAX_BYTES: "8192",
          BEARBOT_HOLD_WARN_AFTER: "1000",
          BEARBOT_ERROR_NOTICE: "err",
        }),
        EXTENSION_DIR,
      );
      bridge = new Bridge(config);
      bridge["startConnections"]();
      // Add error diagnostic BEFORE hello arrives.
      bridge.diagnostics.add({ source: "early-ext", level: "error", message: "启动错误" });
      await waitFor(
        () =>
          posted.some((p) => p.target === "telegram:2" && String(p.markdown).includes("启动错误"))
          && bridge!.diagnostics.pending().some((d) => d.source === "admin-notify" && d.level === "warning"),
        "admin notice delivered and per-admin failure recorded",
      );
      expect(seenMethods).toContain("hello");
      expect(seenMethods).toContain("origin");
    } finally {
      client?.close();
      bridge?.close();
      for (const conn of sockets) conn.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
