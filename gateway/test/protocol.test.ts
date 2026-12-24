import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  APP_ERROR,
  DEFAULT_MAX_LINE_BYTES,
  INVALID_PARAMS,
  JsonRpcConnection,
  METHOD_NOT_FOUND,
  RpcError,
  createLineReader,
  type JsonRpcConnectionOptions,
  type RpcLogger,
} from "../../packages/protocol/index.mjs";
import { sleep, waitFor } from "./helpers.ts";

type LogEntry = { level: "warn" | "error"; fields: Record<string, unknown>; message: string };

function makeLogCollector(): { logger: RpcLogger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const logger: RpcLogger = {
    warn: (fields, message) => entries.push({ level: "warn", fields, message }),
    error: (fields, message) => entries.push({ level: "error", fields, message }),
  };
  return { logger, entries };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeSocketPair(): Promise<{ serverSocket: Socket; clientSocket: Socket; close: () => Promise<void> }> {
  const dir = mkdtempSync("/tmp/bbproto");
  const sockPath = join(dir, "test.sock");
  let resolveAccepted!: (s: Socket) => void;
  const accepted = new Promise<Socket>((r) => {
    resolveAccepted = r;
  });
  const server: Server = createServer((s) => resolveAccepted(s));
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  const clientSocket = await new Promise<Socket>((resolve, reject) => {
    const s = connect(sockPath);
    s.once("error", reject);
    s.once("connect", () => {
      s.off("error", reject);
      resolve(s);
    });
  });
  const serverSocket = await accepted;
  const close = async () => {
    clientSocket.destroy();
    serverSocket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { serverSocket, clientSocket, close };
}

describe("createLineReader", () => {
  test("handles partial chunks, multi-line chunks, CRLF, whitespace lines, and trailing incomplete line", () => {
    const lines: string[] = [];
    const read = createLineReader((l) => {
      lines.push(l);
    });

    read('{"a":');
    expect(lines).toEqual([]);
    read('1}\n{"b":2}\r\n   \n\t\r\n\nline3\r');
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    read("\npartial");
    expect(lines).toEqual(['{"a":1}', '{"b":2}', "line3"]);
    read("-end\n");
    expect(lines).toEqual(['{"a":1}', '{"b":2}', "line3", "partial-end"]);
  });

  test("handles multi-byte UTF-8 split across Buffer chunks and string chunks", () => {
    const lines: string[] = [];
    const read = createLineReader((l) => {
      lines.push(l);
    });

    const buf = Buffer.from("你好😀世界\n第二行\n", "utf8");
    for (let i = 0; i < buf.length; i += 1) {
      read(buf.subarray(i, i + 1));
    }
    expect(lines).toEqual(["你好😀世界", "第二行"]);

    read("前半段");
    read("后半段\n");
    expect(lines).toEqual(["你好😀世界", "第二行", "前半段后半段"]);
  });

  test("onLine returning false stops remaining lines in the same chunk", () => {
    const lines: string[] = [];
    const read = createLineReader((l) => {
      lines.push(l);
      if (l === "stop") return false;
    });

    read("first\nstop\nskipped1\nskipped2\n");
    expect(lines).toEqual(["first", "stop"]);
  });

  test("enforces maxBytes on single lines, multi-byte UTF-8, and unterminated partial chunks", () => {
    expect(DEFAULT_MAX_LINE_BYTES).toBe(16 * 1024 * 1024);

    // Exact boundary succeeds (UTF-8 byte length: 3 Chinese chars = 9 bytes)
    const okLines: string[] = [];
    const okReader = createLineReader((l) => void okLines.push(l), { maxBytes: 9 });
    okReader("你");
    okReader("好");
    okReader("啊\n");
    expect(okLines).toEqual(["你好啊"]);

    // Multi-line chunk whose total size exceeds maxBytes succeeds if each line fits
    const multiLines: string[] = [];
    const multiReader = createLineReader((l) => void multiLines.push(l), { maxBytes: 5 });
    multiReader("12345\n12345\n12345\n");
    expect(multiLines).toEqual(["12345", "12345", "12345"]);

    // Default overflow (no onOverflow) throws RangeError
    const throwReader = createLineReader(() => {}, { maxBytes: 8 });
    expect(() => throwReader("123456789\n")).toThrow(RangeError);

    // Unterminated partial chunks exceeding maxBytes invoke onOverflow immediately and stop further processing
    const overflows: Array<{ bytes: number; maxBytes: number }> = [];
    const seen: string[] = [];
    const bounded = createLineReader((l) => void seen.push(l), {
      maxBytes: 10,
      onOverflow: (bytes, maxBytes) => overflows.push({ bytes, maxBytes }),
    });
    bounded("123456");
    expect(overflows).toEqual([]);
    bounded("78901");
    expect(overflows).toEqual([{ bytes: 11, maxBytes: 10 }]);
    bounded("after\n");
    expect(seen).toEqual([]);
    expect(overflows).toHaveLength(1);
  });
});

describe("JsonRpcConnection", () => {
  test("destroys socket on malformed JSON, non-object JSON, invalid id, unexpected object, and oversized line", async () => {
    const cases: Array<{ label: string; raw: string; match: RegExp; maxLineBytes?: number }> = [
      { label: "malformed JSON", raw: "{not json\n", match: /invalid JSON/ },
      { label: "JSON null", raw: "null\n", match: /invalid JSON-RPC message/ },
      { label: "JSON array", raw: "[1,2,3]\n", match: /invalid JSON-RPC message/ },
      { label: "JSON string", raw: '"hello"\n', match: /invalid JSON-RPC message/ },
      { label: "JSON number", raw: "42\n", match: /invalid JSON-RPC message/ },
      { label: "invalid id type boolean", raw: '{"jsonrpc":"2.0","id":true,"method":"ping"}\n', match: /invalid request id/ },
      { label: "invalid id type object", raw: '{"jsonrpc":"2.0","id":{},"method":"ping"}\n', match: /invalid request id/ },
      { label: "unexpected object", raw: '{"foo":"bar"}\n', match: /unexpected JSON-RPC message/ },
      { label: "response without result or error", raw: '{"jsonrpc":"2.0","id":1}\n', match: /unexpected JSON-RPC message/ },
      { label: "oversized line without newline", raw: "x".repeat(200), match: /line too long/, maxLineBytes: 128 },
    ];

    for (const c of cases) {
      const { serverSocket, clientSocket } = await makeSocketPair();
      const { logger, entries } = makeLogCollector();
      const conn = new JsonRpcConnection(serverSocket, {
        name: `test-${c.label}`,
        logger,
        requests: { ping: () => ({ ok: true }) },
        ...(c.maxLineBytes !== undefined ? { maxLineBytes: c.maxLineBytes } : {}),
      });
      clientSocket.write(c.raw);
      await waitFor(`closed for ${c.label}`, () => (conn.closed ? true : undefined));
      expect(entries.some((e) => e.level === "error" && c.match.test(e.message))).toBe(true);
    }
  });

  test("logs warning without closing on unknown response id and unknown notification", async () => {
    const { serverSocket, clientSocket } = await makeSocketPair();
    const { logger, entries } = makeLogCollector();
    const server = new JsonRpcConnection(serverSocket, {
      name: "srv",
      logger,
      requests: { echo: (p) => p },
      notifications: {},
    });
    const client = new JsonRpcConnection(clientSocket, {
      name: "cli",
      logger: makeLogCollector().logger,
      requests: {},
    });

    clientSocket.write('{"jsonrpc":"2.0","id":999,"result":{"ignored":true}}\n');
    client.notify("unknown.note", { a: 1 });

    await waitFor("both warnings logged", () => (entries.filter((e) => e.level === "warn").length >= 2 ? true : undefined));
    expect(entries.some((e) => e.level === "warn" && e.message === "response to unknown request")).toBe(true);
    expect(entries.some((e) => e.level === "warn" && e.message === "unknown notification")).toBe(true);
    expect(server.closed).toBe(false);
    expect(await client.request("echo", { ok: 1 })).toEqual({ ok: 1 });
  });

  test("catches both sync throws and async rejections in notification handlers without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    const { serverSocket, clientSocket } = await makeSocketPair();
    const { logger, entries } = makeLogCollector();
    const server = new JsonRpcConnection(serverSocket, {
      name: "srv",
      logger,
      requests: { ping: () => ({ pong: true }) },
      notifications: {
        syncBoom: () => {
          throw new Error("sync notification failure");
        },
        asyncBoom: async () => {
          await sleep(5);
          throw new Error("async notification failure");
        },
      },
    });
    const client = new JsonRpcConnection(clientSocket, {
      name: "cli",
      logger: makeLogCollector().logger,
      requests: {},
    });

    client.notify("syncBoom", { x: 1 });
    client.notify("asyncBoom", { x: 2 });

    await waitFor("two notification errors logged", () => (entries.filter((e) => e.level === "error").length >= 2 ? true : undefined));
    expect(entries.map((e) => (e.fields.err as Error).message).sort()).toEqual([
      "async notification failure",
      "sync notification failure",
    ]);
    expect(server.closed).toBe(false);
    expect(await client.request("ping", {})).toEqual({ pong: true });
    await sleep(20);
    expect(unhandled).toEqual([]);
  });

  test("handles malformed error objects, formatError variants, unknown method, and undefined result", async () => {
    const { serverSocket, clientSocket } = await makeSocketPair();
    const srvLog = makeLogCollector();
    const cliLog = makeLogCollector();
    new JsonRpcConnection(serverSocket, {
      name: "srv",
      logger: srvLog.logger,
      requests: {
        undef: () => undefined,
        rpcErr: () => {
          throw new RpcError(INVALID_PARAMS, "bad param");
        },
        codedErr: () => {
          const e = new Error("permission denied") as NodeJS.ErrnoException;
          e.code = "EACCES";
          throw e;
        },
        codedAlreadyInMsg: () => {
          const e = new Error("ENOENT: no such file") as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        },
        plainErr: () => {
          throw new Error("plain boom");
        },
        nonErr: () => {
          throw "raw string error";
        },
      },
    });
    const client = new JsonRpcConnection(clientSocket, {
      name: "cli",
      logger: cliLog.logger,
      requests: {},
    });

    expect(await client.request("undef", {})).toEqual({});

    await expect(client.request("missing", {})).rejects.toMatchObject({
      name: "RpcError",
      code: METHOD_NOT_FOUND,
      message: "Method not found: missing",
    });

    await expect(client.request("rpcErr", {})).rejects.toMatchObject({
      code: INVALID_PARAMS,
      message: "bad param",
    });
    // RpcError should not be logged as an unexpected request failure
    expect(srvLog.entries.filter((e) => e.level === "error")).toHaveLength(0);

    await expect(client.request("codedErr", {})).rejects.toMatchObject({
      code: APP_ERROR,
      message: "EACCES: permission denied",
    });
    await expect(client.request("codedAlreadyInMsg", {})).rejects.toMatchObject({
      code: APP_ERROR,
      message: "ENOENT: no such file",
    });
    await expect(client.request("plainErr", {})).rejects.toMatchObject({
      code: APP_ERROR,
      message: "plain boom",
    });
    await expect(client.request("nonErr", {})).rejects.toMatchObject({
      code: APP_ERROR,
      message: "raw string error",
    });
    expect(srvLog.entries.filter((e) => e.level === "error")).toHaveLength(4);

    // Malformed error object from remote peer falls back to APP_ERROR and JSON.stringify
    const rawPair = await makeSocketPair();
    const rawCli = new JsonRpcConnection(rawPair.clientSocket, {
      name: "raw-cli",
      logger: makeLogCollector().logger,
      requests: {},
    });
    rawPair.serverSocket.setEncoding("utf8");
    rawPair.serverSocket.on(
      "data",
      createLineReader((line) => {
        const msg = JSON.parse(line) as { id: number };
        rawPair.serverSocket.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: "not-a-number", detail: 42 } })}\n`);
      }),
    );
    await expect(rawCli.request("any", {})).rejects.toMatchObject({
      code: APP_ERROR,
      message: JSON.stringify({ code: "not-a-number", detail: 42 }),
    });
  });

  test("concurrent out-of-order responses with and without idPrefix", async () => {
    for (const idPrefix of [undefined, "g"]) {
      const { serverSocket, clientSocket } = await makeSocketPair();
      const seenIds: Array<string | number> = [];
      const opts: JsonRpcConnectionOptions = {
        name: "srv",
        logger: makeLogCollector().logger,
        requests: {
          delayed: async (p) => {
            const { delayMs, value } = p as { delayMs: number; value: string };
            await sleep(delayMs);
            return { value };
          },
        },
      };
      new JsonRpcConnection(serverSocket, opts);
      serverSocket.on(
        "data",
        createLineReader((line) => {
          const m = JSON.parse(line) as { id?: string | number };
          if (m.id !== undefined) seenIds.push(m.id);
        }),
      );
      const client = new JsonRpcConnection(clientSocket, {
        name: "cli",
        logger: makeLogCollector().logger,
        idPrefix,
        requests: {},
      });

      const [r1, r2, r3] = await Promise.all([
        client.request("delayed", { delayMs: 40, value: "slow" }),
        client.request("delayed", { delayMs: 5, value: "fast" }),
        client.request("delayed", { delayMs: 20, value: "mid" }),
      ]);
      expect([r1, r2, r3]).toEqual([{ value: "slow" }, { value: "fast" }, { value: "mid" }]);
      if (idPrefix) expect(seenIds).toEqual(["g1", "g2", "g3"]);
      else expect(seenIds).toEqual([1, 2, 3]);
    }
  });

  test("request/notify on closed socket, pending rejection on disconnect, late handler resolution/rejection, and onClose idempotency", async () => {
    const { serverSocket, clientSocket } = await makeSocketPair();
    const srvLog = makeLogCollector();
    let releaseResolve: (() => void) | null = null;
    let releaseReject: (() => void) | null = null;

    const server = new JsonRpcConnection(serverSocket, {
      name: "srv",
      logger: srvLog.logger,
      requests: {
        hangResolve: () =>
          new Promise((resolve) => {
            releaseResolve = () => resolve({ late: true });
          }),
        hangReject: () =>
          new Promise((_resolve, reject) => {
            releaseReject = () => reject(new Error("late failure"));
          }),
      },
    });
    const client = new JsonRpcConnection(clientSocket, {
      name: "cli",
      logger: makeLogCollector().logger,
      requests: {},
    });

    let closeCount = 0;
    client.onClosed(() => {
      closeCount += 1;
    });

    const p1 = client.request("hangResolve", {});
    const p2 = client.request("hangReject", {});
    await waitFor("both handlers started", () => (releaseResolve && releaseReject ? true : undefined));

    // Destroy client multiple times: onClosed runs once and all pending requests reject with method names
    client.destroy();
    client.destroy();
    await expect(p1).rejects.toMatchObject({ code: APP_ERROR, message: expect.stringContaining("hangResolve") });
    await expect(p2).rejects.toMatchObject({ code: APP_ERROR, message: expect.stringContaining("hangReject") });
    await waitFor("server observes close", () => (server.closed ? true : undefined));
    expect(closeCount).toBe(1);

    // Resolving/rejecting handlers after socket closed must not throw
    releaseResolve!();
    releaseReject!();
    await sleep(20);

    // request() and notify() after close
    await expect(client.request("ping", {})).rejects.toMatchObject({ code: APP_ERROR, message: expect.stringContaining("连接已断开") });
    expect(() => client.notify("note", { ok: true })).not.toThrow();
  });
});
