import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Message, type Lock, type QueueEntry, type StateAdapter } from "chat";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDb, type Db } from "../src/db/index.ts";
import { SqliteStateAdapter, createSqliteState } from "../src/state/sqlite-state.ts";
import { sleep, waitFor } from "./helpers.ts";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync("/tmp/bbstate");
  db = openDb(join(dir, "gateway.db"));
});

afterEach(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

type Op = (s: StateAdapter) => Promise<unknown>;

function makeQueueEntry(n: number, expiresAt = Date.now() + 90_000): QueueEntry {
  return {
    enqueuedAt: 1_700_000_000_000 + n,
    expiresAt,
    message: new Message({
      id: `m${n}`,
      threadId: "console:main",
      text: `text ${n}`,
      formatted: { type: "root", children: [] },
      raw: null,
      author: { userId: "operator", userName: "operator", fullName: "控制台", isBot: false, isMe: false },
      metadata: { dateSent: new Date(1_700_000_000_000 + n), edited: false },
      attachments: [],
    }),
  };
}

async function compare(steps: (Op | { sleep: number })[]): Promise<{ memory: unknown[]; sqlite: unknown[] }> {
  const memory = createMemoryState();
  const sqlite = createSqliteState(db);
  await memory.connect();
  await sqlite.connect();
  const results = { memory: [] as unknown[], sqlite: [] as unknown[] };
  for (const step of steps) {
    if ("sleep" in step) {
      await sleep(step.sleep);
      continue;
    }
    const memVal = await step(memory);
    const sqlVal = await step(sqlite);
    if (isLock(memVal) && isLock(sqlVal)) {
      expect(Math.abs(memVal.expiresAt - sqlVal.expiresAt)).toBeLessThan(500);
    }
    results.memory.push(normalize(memVal));
    results.sqlite.push(normalize(sqlVal));
  }
  await memory.disconnect();
  await sqlite.disconnect();
  return results;
}

function isLock(v: unknown): v is Lock {
  return Boolean(v && typeof v === "object" && "token" in v && "expiresAt" in v && "threadId" in v);
}

function normalize(v: unknown): unknown {
  if (isLock(v)) {
    return {
      lock: v.threadId,
      hasToken: typeof v.token === "string" && v.token.length > 0,
      hasFutureExpiry: v.expiresAt > Date.now(),
    };
  }
  return JSON.parse(JSON.stringify(v ?? null));
}

describe("SqliteStateAdapter matches MemoryStateAdapter", () => {
  test("subscriptions", async () => {
    const r = await compare([
      (s) => s.isSubscribed("t1"),
      (s) => s.subscribe("t1"),
      (s) => s.subscribe("t1"),
      (s) => s.subscribe("t2"),
      (s) => s.isSubscribed("t1"),
      (s) => s.isSubscribed("t2"),
      (s) => s.unsubscribe("t1"),
      (s) => s.isSubscribed("t1"),
      (s) => s.unsubscribe("never"),
      (s) => s.isSubscribed("t2"),
    ]);
    expect(r.sqlite).toEqual(r.memory);
    expect(r.memory).toEqual([false, null, null, null, true, true, null, false, null, true]);
  });

  test("locks: acquire, conflict, extend, release by token, force release, expiry", async () => {
    const locks = new Map<StateAdapter, Map<string, Lock | null>>();
    const keep = (name: string, s: StateAdapter, l: Lock | null) => {
      if (!locks.has(s)) locks.set(s, new Map());
      locks.get(s)!.set(name, l);
      return l;
    };
    const get = (name: string, s: StateAdapter) => locks.get(s)!.get(name)!;
    const r = await compare([
      async (s) => keep("a", s, await s.acquireLock("k", 5000)),
      (s) => s.acquireLock("k", 5000),
      (s) => s.extendLock({ ...get("a", s), token: "wrong" }, 5000),
      (s) => s.extendLock(get("a", s), 10_000),
      (s) => s.releaseLock({ ...get("a", s), token: "wrong" }),
      (s) => s.acquireLock("k", 5000),
      (s) => s.releaseLock(get("a", s)),
      async (s) => keep("b", s, await s.acquireLock("k", 5000)),
      (s) => s.forceReleaseLock("k"),
      async (s) => keep("c", s, await s.acquireLock("k", 120)),
      { sleep: 180 },
      (s) => s.extendLock(get("c", s), 5000),
      async (s) => keep("d", s, await s.acquireLock("k", 120)),
      { sleep: 180 },
      async (s) => keep("e", s, await s.acquireLock("k", 5000)),
      (s) => s.extendLock(get("d", s), 5000),
      (s) => s.acquireLock("chat:callback:abc", 10_000),
      (s) => s.acquireLock("other", 5000),
    ]);
    expect(r.sqlite).toEqual(r.memory);
    expect(r.memory).toEqual([
      { lock: "k", hasToken: true, hasFutureExpiry: true },
      null,
      false,
      true,
      null,
      null,
      null,
      { lock: "k", hasToken: true, hasFutureExpiry: true },
      null,
      { lock: "k", hasToken: true, hasFutureExpiry: true },
      false,
      { lock: "k", hasToken: true, hasFutureExpiry: true },
      { lock: "k", hasToken: true, hasFutureExpiry: true },
      false,
      { lock: "chat:callback:abc", hasToken: true, hasFutureExpiry: true },
      { lock: "other", hasToken: true, hasFutureExpiry: true },
    ]);
  });

  test("key/value with TTL and setIfNotExists", async () => {
    const r = await compare([
      (s) => s.get("missing"),
      (s) => s.set("n", 1),
      (s) => s.get("n"),
      (s) => s.set("obj", { a: [1, 2, { b: "x" }], c: null, d: "文字" }),
      (s) => s.get("obj"),
      (s) => s.set("n", "replaced"),
      (s) => s.get("n"),
      (s) => s.set("short", true, 120),
      (s) => s.get("short"),
      { sleep: 180 },
      (s) => s.get("short"),
      (s) => s.setIfNotExists("dedupe:console:1", true, 120),
      (s) => s.setIfNotExists("dedupe:console:1", true, 120),
      (s) => s.get("dedupe:console:1"),
      { sleep: 180 },
      (s) => s.setIfNotExists("dedupe:console:1", "again", 120),
      (s) => s.get("dedupe:console:1"),
      (s) => s.setIfNotExists("forever", 1),
      (s) => s.set("zero", 5, 0),
      { sleep: 30 },
      (s) => s.get("zero"),
      (s) => s.get("forever"),
      (s) => s.delete("n"),
      (s) => s.get("n"),
      (s) => s.delete("never-existed"),
    ]);
    expect(r.sqlite).toEqual(r.memory);
    expect(r.memory).toEqual([
      null, null, 1, null, { a: [1, 2, { b: "x" }], c: null, d: "文字" }, null, "replaced", null, true, null,
      true, false, true, true, "again", true, null, 5, 1, null, null, null,
    ]);
  });

  test("lists: maxLength, TTL reset on append, expiry restarts the list", async () => {
    const r = await compare([
      (s) => s.getList("missing"),
      (s) => s.appendToList("l", 1, { maxLength: 3 }),
      (s) => s.appendToList("l", 2, { maxLength: 3 }),
      (s) => s.appendToList("l", 3, { maxLength: 3 }),
      (s) => s.appendToList("l", 4, { maxLength: 3 }),
      (s) => s.appendToList("l", { five: 5 }, { maxLength: 3 }),
      (s) => s.getList("l"),
      (s) => s.appendToList("t", "a", { ttlMs: 320 }),
      { sleep: 180 },
      (s) => s.appendToList("t", "b", { ttlMs: 320 }),
      { sleep: 180 },
      (s) => s.getList("t"),
      { sleep: 200 },
      (s) => s.getList("t"),
      (s) => s.appendToList("t", "c", { ttlMs: 320 }),
      (s) => s.getList("t"),
      (s) => s.appendToList("p", "x", { ttlMs: 120 }),
      (s) => s.appendToList("p", "y"),
      { sleep: 180 },
      (s) => s.getList("p"),
      (s) => s.appendToList("nolimit", 1, { maxLength: 0 }),
      (s) => s.appendToList("nolimit", 2, { maxLength: 0 }),
      (s) => s.getList("nolimit"),
      (s) => s.delete("l"),
      (s) => s.getList("l"),
    ]);
    expect(r.sqlite).toEqual(r.memory);
    expect(r.memory).toEqual([
      [], null, null, null, null, null, [3, 4, { five: 5 }], null, null, ["a", "b"], [], null, ["c"], null, null,
      ["x", "y"], null, null, [1, 2], null, [],
    ]);
  });

  test("keys and lists share one key space", async () => {
    const r = await compare([
      (s) => s.appendToList("shared", 1),
      (s) => s.get("shared"),
      (s) => s.setIfNotExists("shared", "v"),
      (s) => s.set("shared", "plain"),
      (s) => s.getList("shared"),
      (s) => s.appendToList("shared", 2),
      (s) => s.getList("shared"),
      (s) => s.set("arr", [7, 8]),
      (s) => s.getList("arr"),
      (s) => s.appendToList("arr", 9),
      (s) => s.getList("arr"),
      (s) => s.get("arr"),
    ]);
    expect(r.sqlite).toEqual(r.memory);
    expect(r.memory).toEqual([null, [1], false, null, [], null, [2], null, [7, 8], null, [7, 8, 9], [7, 8, 9]]);
  });

  test("queues: FIFO, maxSize drops the oldest, depth", async () => {
    const entries = [1, 2, 3, 4].map((n) => makeQueueEntry(n));
    const r = await compare([
      (s) => s.dequeue("q"),
      (s) => s.queueDepth("q"),
      (s) => s.enqueue("q", entries[0]!, 3),
      (s) => s.enqueue("q", entries[1]!, 3),
      (s) => s.enqueue("q", entries[2]!, 3),
      (s) => s.enqueue("q", entries[3]!, 3),
      (s) => s.queueDepth("q"),
      (s) => s.dequeue("q"),
      (s) => s.queueDepth("q"),
      (s) => s.dequeue("q"),
      (s) => s.dequeue("q"),
      (s) => s.dequeue("q"),
      (s) => s.queueDepth("q"),
      (s) => s.enqueue("z", entries[0]!, 0),
      (s) => s.queueDepth("z"),
    ]);
    expect(r.sqlite).toEqual(r.memory);
    const ids = (r.memory as any[]).map((v) => (v && typeof v === "object" ? v.message.id : v));
    expect(ids).toEqual([null, 0, 1, 2, 3, 3, 3, "m2", 2, "m3", "m4", null, 0, 0, 0]);
  });

  test("every method fails before connect() and after disconnect()", async () => {
    const sqlite = createSqliteState(db);
    const sampleLock: Lock = { threadId: "t", token: "tok", expiresAt: Date.now() + 1000 };
    const sampleEntry = makeQueueEntry(1);
    const calls: Op[] = [
      (s) => s.get("k"),
      (s) => s.set("k", 1),
      (s) => s.setIfNotExists("k", 1),
      (s) => s.delete("k"),
      (s) => s.appendToList("k", 1),
      (s) => s.getList("k"),
      (s) => s.subscribe("t"),
      (s) => s.unsubscribe("t"),
      (s) => s.isSubscribed("t"),
      (s) => s.acquireLock("t", 1),
      (s) => s.extendLock(sampleLock, 1),
      (s) => s.releaseLock(sampleLock),
      (s) => s.forceReleaseLock("t"),
      (s) => s.enqueue("t", sampleEntry, 5),
      (s) => s.dequeue("t"),
      (s) => s.queueDepth("t"),
    ];
    for (const call of calls) {
      await expect(call(sqlite)).rejects.toThrow(/not connected/);
    }
    await sqlite.connect();
    await sqlite.disconnect();
    for (const call of calls) {
      await expect(call(sqlite)).rejects.toThrow(/not connected/);
    }
  });
});

describe("SqliteStateAdapter persistence, purge, and edge cases", () => {
  test("connect() is idempotent and data survives disconnect and reopen", async () => {
    const a = createSqliteState(db);
    await a.connect();
    await a.connect();
    await a.subscribe("telegram:1");
    await a.set("telegram:polling:x", { offset: 42 });
    await a.appendToList("msg-history:console:main", { id: "1" }, { maxLength: 100, ttlMs: 60_000 });
    await a.disconnect();

    db.$client.close();
    db = openDb(join(dir, "gateway.db"));
    const b = createSqliteState(db);
    await b.connect();
    expect(await b.isSubscribed("telegram:1")).toBe(true);
    expect(await b.get("telegram:polling:x")).toEqual({ offset: 42 });
    expect(await b.getList("msg-history:console:main")).toEqual([{ id: "1" }]);
    await b.disconnect();
  });

  test("purgeExpired(now) deletes expired rows deterministically without sleeps and keeps the rest", async () => {
    const s = createSqliteState(db) as SqliteStateAdapter;
    await s.connect();
    const base = Date.now();
    await s.set("old", 1, 500);
    await s.set("keep", 2);
    await s.appendToList("oldlist", 1, { ttlMs: 500 });
    await s.appendToList("keeplist", 1, { ttlMs: 60_000 });
    await s.acquireLock("oldlock", 500);
    await s.enqueue("q", makeQueueEntry(1, base + 500), 5);
    await s.enqueue("q", makeQueueEntry(2, base + 60_000), 5);

    expect(s.purgeExpired(base + 1000)).toEqual({ kv: 1, lists: 1, locks: 1, queues: 1 });
    const count = (table: string) => db.$client.prepare(`select count(*) from ${table}`).pluck().get();
    expect(count("sdk_kv")).toBe(1);
    expect(count("sdk_lists")).toBe(1);
    expect(count("sdk_locks")).toBe(0);
    expect(count("sdk_queues")).toBe(1);
    expect(await s.get("keep")).toBe(2);
    await s.disconnect();
  });

  test("background purgeTimer deletes expired entries and stops on disconnect", async () => {
    const s = createSqliteState(db, 40);
    await s.connect();
    await s.set("ephemeral", "v", 20);
    const countKv = () => db.$client.prepare("select count(*) from sdk_kv").pluck().get() as number;
    await waitFor("background purgeTimer clears expired kv", () => (countKv() === 0 ? true : undefined), 2000);
    await s.disconnect();

    // Insert an already-expired row directly; since timer is cleared on disconnect, it remains untouched.
    db.$client.prepare("INSERT INTO sdk_kv (key, value, expires_at) VALUES (?, ?, ?)").run("after_stop", "1", Date.now() - 1000);
    await sleep(100);
    expect(countKv()).toBe(1);
  });

  test("extendLock rejects and deletes a lock whose expires_at <= now", async () => {
    const s = createSqliteState(db);
    await s.connect();
    const lock = await s.acquireLock("exact-expiry", 60_000);
    expect(lock).not.toBeNull();
    // Force expires_at to current timestamp (<= now when extendLock runs)
    db.$client.prepare("UPDATE sdk_locks SET expires_at = ? WHERE thread_id = ?").run(Date.now(), "exact-expiry");
    expect(await s.extendLock(lock!, 60_000)).toBe(false);
    expect(db.$client.prepare("SELECT COUNT(*) FROM sdk_locks WHERE thread_id = ?").pluck().get("exact-expiry")).toBe(0);
    await s.disconnect();
  });

  test("setIfNotExists is atomic: exactly one of many concurrent calls wins", async () => {
    const s = createSqliteState(db);
    await s.connect();
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => s.setIfNotExists("dedupe:x", i, 60_000)));
    expect(results.filter(Boolean)).toHaveLength(1);
    await s.disconnect();
  });

  test("non-JSON values are rejected across set, setIfNotExists, and appendToList", async () => {
    const s = createSqliteState(db);
    await s.connect();
    await expect(s.set("u", undefined)).rejects.toThrow(/cannot be stored as JSON/);
    await expect(s.set("fn", () => {})).rejects.toThrow(/cannot be stored as JSON/);
    await expect(s.setIfNotExists("sym", Symbol("s"))).rejects.toThrow(/cannot be stored as JSON/);
    await expect(s.appendToList("l", undefined)).rejects.toThrow(/cannot be stored as JSON/);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(s.set("circ", circular)).rejects.toThrow();
    await expect(s.set("big", BigInt(1))).rejects.toThrow();
    await s.disconnect();
  });
});
