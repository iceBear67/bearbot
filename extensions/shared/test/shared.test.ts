import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, test } from "vitest";
import { resolveUIIngestSocket, UnixEventReporter, unixHttpRequest } from "../daemon-socket.ts";
import {
  checkRecordSchema,
  isSafeRecordId,
  listJsonRecords,
  readJsonRecord,
  reconcileStaleRecords,
  safeArtifactRelativePath,
  writeFileAtomic,
  writeJsonRecord,
  writeWorkspaceArtifact,
} from "../record-store.ts";
import {
  completeSingleTurn,
  ConcurrencyLimiter,
  createDiagnosticThrottle,
  errorDetail,
  errorMessage,
  formatTimeout,
  parsePositiveInt,
  resolveNotificationOrigin,
  signalProcessGroup,
  textToolResult,
  toolResult,
  useEventRuntime,
} from "../runtime-utils.ts";
import {
  extractText,
  summarizeArgs,
  summarizeResult,
  ThrottledDeltaBuffer,
  ThrottledStreamEmitter,
  truncateText,
} from "../stream-utils.ts";
import {
  createTestModelRegistry,
  createTestScope,
  listenServer,
  REPO_ROOT,
  startExtensionSession,
  startJsonHttpServer,
  waitFor,
  writeOpenAITextSse,
} from "../test-helpers.ts";

const scope = createTestScope();
afterEach(() => scope.cleanup());

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function startUnixServer(
  sockPath: string,
  handler: (method: string, url: string, body: string, respond: (status: number, payload: string) => void) => void | Promise<void>,
): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const respond = (status: number, payload: string) => {
        if (!res.headersSent) {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(payload);
        }
      };
      void Promise.resolve(handler(req.method ?? "", req.url ?? "", Buffer.concat(chunks).toString("utf8"), respond)).catch(() => {
        respond(500, "{}");
      });
    });
  });
  await listenServer(server, sockPath);
  scope.addCleanup(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return server;
}

describe("daemon-socket", () => {
  test("unixHttpRequest 支持 GET、POST、超时与 AbortSignal 取消", async () => {
    const dir = scope.tempDir("bb-shared-sock-");
    const sockPath = join(dir, "agent.sock");
    const slowGate: { release?: () => void } = {};
    await startUnixServer(sockPath, (method, url, body, respond) => {
      if (url === "/ping" && method === "GET") {
        respond(200, JSON.stringify({ ok: true }));
        return;
      }
      if (url === "/echo" && method === "POST") {
        respond(201, body);
        return;
      }
      if (url === "/slow") {
        slowGate.release = () => respond(200, "{}");
        return;
      }
      respond(404, "{}");
    });

    const getRes = await unixHttpRequest({ socketPath: sockPath, method: "GET", path: "/ping" });
    expect(getRes.status).toBe(200);
    expect(JSON.parse(getRes.body)).toEqual({ ok: true });

    const postRes = await unixHttpRequest({ socketPath: sockPath, method: "POST", path: "/echo", body: { hello: "world" } });
    expect(postRes.status).toBe(201);
    expect(JSON.parse(postRes.body)).toEqual({ hello: "world" });

    await expect(
      unixHttpRequest({ socketPath: sockPath, method: "GET", path: "/slow", timeoutMs: 80 }),
    ).rejects.toThrow("请求超时");

    const controller = new AbortController();
    const pending = unixHttpRequest({ socketPath: sockPath, method: "GET", path: "/slow", signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toThrow();

    slowGate.release?.();
  });

  test("UnixEventReporter 支持禁用、不可序列化忽略、按 key 保序、合并与 isDroppable 溢出淘汰", async () => {
    const dir = scope.tempDir("bb-shared-rep-");
    const sockPath = join(dir, "ingest.sock");
    const received: Array<{ path: string; body: Record<string, unknown> }> = [];
    let releaseFirst: (() => void) | null = null;

    await startUnixServer(sockPath, (_method, url, body, respond) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      received.push({ path: url, body: parsed });
      if (parsed.hold === true && !releaseFirst) {
        releaseFirst = () => respond(200, "{}");
        return;
      }
      respond(200, "{}");
    });

    const disabledReporter = new UnixEventReporter(sockPath, "disabled-test", true);
    disabledReporter.post("/v1/evt", { ignored: true });
    const emptySockReporter = new UnixEventReporter("", "empty-test");
    emptySockReporter.post("/v1/evt", { ignored: true });

    const reporter = new UnixEventReporter(sockPath, "shared-test");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    reporter.post("/v1/evt", circular);

    // 直接异步发送（无 queueKey）
    reporter.post("/v1/direct", { seq: 0 });
    await waitFor(() => received.some((item) => item.path === "/v1/direct"), "direct post");

    // 触发第一个 in-flight 请求阻塞队列，验证 coalesceKind 与 isDroppable 优先级淘汰
    reporter.post("/v1/q", { seq: 1, hold: true }, { queueKey: "k1", maxQueue: 2 });
    await waitFor(() => releaseFirst !== null, "first queued request in flight");

    // 队列容量为 2：先塞入可丢弃的 delta，再用相同 coalesceKind 合并覆盖它，再塞入不可丢弃的 status
    reporter.post("/v1/q", { seq: 2, kind: "delta", v: "a" }, {
      queueKey: "k1",
      coalesceKind: "delta",
      maxQueue: 2,
      isDroppable: (k) => k === "delta",
    });
    reporter.post("/v1/q", { seq: 3, kind: "delta", v: "b" }, {
      queueKey: "k1",
      coalesceKind: "delta",
      maxQueue: 2,
      isDroppable: (k) => k === "delta",
    });
    reporter.post("/v1/q", { seq: 4, kind: "status" }, {
      queueKey: "k1",
      maxQueue: 2,
      isDroppable: (k) => k === "delta",
    });
    // 队列此时已满：[delta(v="b"), status(seq=4)]；再推入 final(seq=5) 应优先丢弃 delta 而保留 status
    reporter.post("/v1/q", { seq: 5, kind: "final" }, {
      queueKey: "k1",
      maxQueue: 2,
      isDroppable: (k) => k === "delta",
    });

    releaseFirst!();
    await waitFor(() => received.filter((r) => r.path === "/v1/q").length === 3, "queued items drained");

    const queuedBodies = received.filter((r) => r.path === "/v1/q").map((r) => r.body);
    expect(queuedBodies.map((b) => b.seq)).toEqual([1, 4, 5]);
    expect(received.some((r) => r.body.ignored === true)).toBe(false);

    // 验证未指定 isDroppable 时按 FIFO 淘汰队首
    releaseFirst = null;
    reporter.post("/v1/q2", { seq: 10, hold: true }, { queueKey: "k2", maxQueue: 1 });
    await waitFor(() => releaseFirst !== null, "second queue in flight");
    reporter.post("/v1/q2", { seq: 11 }, { queueKey: "k2", maxQueue: 1 });
    reporter.post("/v1/q2", { seq: 12 }, { queueKey: "k2", maxQueue: 1 });
    releaseFirst!();
    await waitFor(() => received.filter((r) => r.path === "/v1/q2").length === 2, "q2 drained");
    expect(received.filter((r) => r.path === "/v1/q2").map((r) => r.body.seq)).toEqual([10, 12]);
  });

  test("UnixEventReporter 失败时 60 秒内节流写 stderr", async () => {
    const dir = scope.tempDir("bb-shared-throttle-");
    const missingSock = join(dir, "missing.sock");
    const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");
    const modulePath = join(REPO_ROOT, "extensions", "shared", "daemon-socket.ts");

    const script = `
      import { UnixEventReporter } from ${JSON.stringify(modulePath)};
      const rep = new UnixEventReporter(${JSON.stringify(missingSock)}, "throttle-label");
      rep.post("/v1/one", { n: 1 }, { queueKey: "q" });
      rep.post("/v1/two", { n: 2 }, { queueKey: "q" });
      rep.post("/v1/three", { n: 3 }, { queueKey: "q" });
      setTimeout(() => process.exit(0), 300);
    `;

    const child = spawn(tsxBin, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
    expect(code).toBe(0);
    const lines = stderr.trim().split("\n").filter((line) => line.includes("throttle-label：上报"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("/v1/one");
  }, 15_000);

  test("resolveUIIngestSocket 优先读取进程级 bridge 配置并支持环境变量回退", () => {
    const key = Symbol.for("bearbot-im.bridge");
    const store = globalThis as unknown as Record<symbol, unknown>;
    const prev = store[key];
    scope.addCleanup(() => {
      if (prev === undefined) delete store[key];
      else store[key] = prev;
    });

    delete store[key];
    expect(resolveUIIngestSocket({ BEARBOT_UI_INGEST_SOCKET: "/tmp/env-ingest.sock" })).toBe("/tmp/env-ingest.sock");
    expect(resolveUIIngestSocket({})).toBe("");

    store[key] = { config: { uiIngestSocket: "/tmp/bridge-ingest.sock" } };
    expect(resolveUIIngestSocket({})).toBe("/tmp/bridge-ingest.sock");
    expect(resolveUIIngestSocket({ BEARBOT_UI_INGEST_SOCKET: "/tmp/env-ingest.sock" })).toBe("/tmp/bridge-ingest.sock");
  });
});

describe("runtime-utils", () => {
  test("基础格式化、正整数解析、来源解析与截断结果", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("raw")).toBe("raw");
    expect(errorDetail(new Error("boom"))).toContain("boom");
    expect(errorDetail(42)).toBe("42");

    expect(parsePositiveInt(10)).toBe(10);
    expect(parsePositiveInt(" 42 ")).toBe(42);
    expect(parsePositiveInt(0)).toBeNull();
    expect(parsePositiveInt(-5)).toBeNull();
    expect(parsePositiveInt(1.5)).toBeNull();
    expect(parsePositiveInt("12px")).toBeNull();
    expect(parsePositiveInt(null)).toBeNull();

    expect(formatTimeout(7_200_000)).toBe("2 小时");
    expect(formatTimeout(180_000)).toBe("3 分钟");
    expect(formatTimeout(5_000)).toBe("5 秒");
    expect(formatTimeout(750)).toBe("750 毫秒");

    expect(resolveNotificationOrigin("  ", "tg:1", "env:2")).toBe("tg:1");
    expect(resolveNotificationOrigin(undefined, null, "  slack:3  ")).toBe("slack:3");
    expect(resolveNotificationOrigin("", "", "")).toBe("");

    expect(textToolResult("ok", { a: 1 })).toEqual({ content: [{ type: "text", text: "ok" }], details: { a: 1 } });
    const huge = "line\n".repeat(10_000);
    const truncated = toolResult(huge);
    expect((truncated.content[0] as { text: string }).text).toContain("…（输出已截断）");
  });

  test("ConcurrencyLimiter 支持并发上限、AbortSignal 取消、rejectAll 与 reset", async () => {
    const limiter = new ConcurrencyLimiter(1, "自定义取消");
    expect(limiter.active).toBe(0);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
    expect(limiter.active).toBe(1);

    // 已中止的 signal 立即拒绝
    const already = new AbortController();
    already.abort(new Error("early-abort"));
    await expect(limiter.acquire(already.signal)).rejects.toThrow("early-abort");

    // 排队期间中止（使用非 Error reason 触发 fallback）
    const waitAbort = new AbortController();
    const abortedWait = limiter.acquire(waitAbort.signal);
    waitAbort.abort("non-error");
    await expect(abortedWait).rejects.toThrow("自定义取消");

    // 排队后释放唤醒下一个等待者
    let secondAcquired = false;
    const secondWait = limiter.acquire().then(() => {
      secondAcquired = true;
    });
    limiter.release();
    await secondWait;
    expect(secondAcquired).toBe(true);
    expect(limiter.active).toBe(1);

    // rejectAll 拒绝所有等待者
    const thirdWait = limiter.acquire();
    limiter.rejectAll(new Error("shutdown"));
    await expect(thirdWait).rejects.toThrow("shutdown");

    // reset 清零计数并验证 run 正确释放
    limiter.reset();
    expect(limiter.active).toBe(0);
    const runResult = await limiter.run(new AbortController().signal, async () => {
      expect(limiter.active).toBe(1);
      return "done";
    });
    expect(runResult).toBe("done");
    expect(limiter.active).toBe(0);
  });

  test("signalProcessGroup 处理无效 pid 并终止包含孙进程的整个进程组", async () => {
    expect(signalProcessGroup(undefined, "SIGTERM")).toBe(false);
    expect(signalProcessGroup(0, "SIGTERM")).toBe(false);
    expect(signalProcessGroup(-10, "SIGTERM")).toBe(false);

    const child = spawn(
      process.execPath,
      [
        "-e",
        `
        const { spawn } = require("node:child_process");
        const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        process.stdout.write(String(grand.pid) + "\\n");
        setInterval(() => {}, 1000);
        `,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let grandchildPid = 0;
    scope.addCleanup(() => {
      if (child.pid) signalProcessGroup(child.pid, "SIGKILL");
      if (grandchildPid > 0) try { process.kill(grandchildPid, "SIGKILL"); } catch { /* already gone */ }
    });

    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    await waitFor(() => stdout.includes("\n"), "grandchild pid");
    grandchildPid = Number(stdout.trim());
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(child.pid!)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    expect(signalProcessGroup(child.pid, "SIGKILL")).toBe(true);
    await waitFor(() => !isPidAlive(child.pid!) && !isPidAlive(grandchildPid), "process group terminated");
  });

  test("completeSingleTurn 通过真实本地 OpenAI SSE 服务完成调用与超时检测", async () => {
    let mode: "ok" | "hang" = "ok";
    const openResponses: Array<() => void> = [];
    const srv = await startJsonHttpServer((_req, res) => {
      if (mode === "hang") {
        openResponses.push(() => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      writeOpenAITextSse(res, "chatcmpl-1", "test-model", "hello-single-turn");
    }, scope);
    scope.addCleanup(() => {
      for (const closeRes of openResponses) closeRes();
    });

    const registry = await createTestModelRegistry({
      local: { baseUrl: srv.baseUrl, models: ["test-model"] },
    });
    const model = registry.find("local", "test-model")!;

    const ok = await completeSingleTurn(registry, model, {
      systemPrompt: "you are helpful",
      text: "say hi",
      timeoutMs: 5_000,
    });
    expect(ok.timedOut).toBe(false);
    expect(extractText(ok.message.content)).toBe("hello-single-turn");

    mode = "hang";
    const timed = await completeSingleTurn(registry, model, {
      systemPrompt: "you are helpful",
      text: "slow",
      timeoutMs: 120,
    });
    expect(timed.timedOut).toBe(true);
    expect(timed.message.stopReason).toBe("aborted");
  }, 15_000);

  test("createDiagnosticThrottle 在窗口内抑制重复诊断并忽略 diagnostic 异常", async () => {
    const calls: Array<{ level: "error" | "warning"; message: string; detail?: string }> = [];
    let shouldThrow = false;
    const warn = createDiagnosticThrottle(
      {
        diagnostic(entry) {
          if (shouldThrow) throw new Error("disconnected");
          calls.push(entry);
        },
      },
      "测试模块",
      60,
    );

    warn("首次失败", "detail-1");
    warn("窗口内重复");
    expect(calls).toEqual([{ level: "warning", message: "测试模块：首次失败", detail: "detail-1" }]);

    await new Promise((resolve) => setTimeout(resolve, 75));
    shouldThrow = true;
    expect(() => warn("抛出异常不崩溃")).not.toThrow();

    await new Promise((resolve) => setTimeout(resolve, 75));
    shouldThrow = false;
    warn("窗口外再次上报");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ level: "warning", message: "测试模块：窗口外再次上报" });
  });

  test("useEventRuntime 校验 name、处理必选与可选模式并解析真实扩展事件", async () => {
    const dir = scope.tempDir("bb-shared-rt-");
    const agentDir = join(dir, "agent");
    mkdirSync(agentDir, { recursive: true });

    let badNameError: unknown;
    let optBefore: unknown = "unset";
    let optAfter: unknown = "unset";
    let reqBeforeError: unknown;
    let reqAfter: unknown;

    await startExtensionSession({
      cwd: dir,
      agentDir,
      scope,
      extensionFactories: [
        {
          name: "provider",
          factory: (pi) => {
            pi.events.on("test:runtime:connect", (raw: unknown) => {
              (raw as { resolve: (v: { tag: string }) => void }).resolve({ tag: "connected-v1" });
            });
          },
        },
        {
          name: "consumer",
          factory: (pi) => {
            try {
              useEventRuntime(pi, "test:runtime:connect", { name: "   ", helperName: "useTest" });
            } catch (err) {
              badNameError = err;
            }
            const opt = useEventRuntime<{ tag: string }>(pi, "test:missing:connect", {
              name: "c1",
              helperName: "useMissing",
            });
            optBefore = opt.getRuntime();
            const req = useEventRuntime<{ tag: string }>(pi, "test:runtime:connect", {
              name: "c2",
              helperName: "useTest",
              required: { notLoaded: "未加载", notConnected: "未连接" },
            });
            try {
              req.getRuntime();
            } catch (err) {
              reqBeforeError = err;
            }
            pi.on("session_start", () => {
              optAfter = opt.getRuntime();
              reqAfter = req.getRuntime();
            });
          },
        },
      ],
    });

    expect((badNameError as Error).message).toContain("useTest 需要非空的 name");
    expect(optBefore).toBeNull();
    expect(optAfter).toBeNull();
    expect((reqBeforeError as Error).message).toBe("未连接");
    expect(reqAfter).toEqual({ tag: "connected-v1" });

    // 必选模式未加载提供方时 session_start 报错进入 errors
    const { errors } = await startExtensionSession({
      cwd: dir,
      agentDir,
      scope,
      extensionFactories: [
        {
          name: "missing-provider",
          factory: (pi) => {
            useEventRuntime(pi, "test:nobody:listens", {
              name: "c3",
              helperName: "useReq",
              required: { notLoaded: "提供方未加载", notConnected: "尚未连接" },
            });
          },
        },
      ],
    });
    expect(errors.some((e) => e.error.includes("提供方未加载"))).toBe(true);
  }, 20_000);
});

describe("record-store", () => {
  test("isSafeRecordId 与 checkRecordSchema 正确校验", () => {
    expect(isSafeRecordId("run_01-a.b")).toBe(true);
    expect(isSafeRecordId("")).toBe(false);
    expect(isSafeRecordId("a..b")).toBe(false);
    expect(isSafeRecordId("../escape")).toBe(false);
    expect(isSafeRecordId("a/b")).toBe(false);
    expect(isSafeRecordId("x".repeat(101))).toBe(false);

    const schema = Type.Object({ id: Type.String(), count: Type.Number() });
    expect(checkRecordSchema(schema, { id: "a", count: 1 })).toBe(true);
    expect(checkRecordSchema(schema, { id: "a", count: "1" })).toBe(false);
  });

  test("writeFileAtomic 支持 chmod、并在重命名失败时清理临时文件", () => {
    const dir = scope.tempDir("bb-shared-rec-");
    const target = join(dir, "sub", "data.txt");
    writeFileAtomic(target, "hello", { dirMode: 0o700, fileMode: 0o600, chmodMode: 0o644 });
    expect(readFileSync(target, "utf8")).toBe("hello");
    expect(statSync(target).mode & 0o777).toBe(0o644);

    // 当目标路径已经是目录时 renameSync 失败，应抛出错误且不残留 .tmp 文件
    const dirTarget = join(dir, "existing-dir");
    mkdirSync(dirTarget);
    expect(() => writeFileAtomic(dirTarget, "fail")).toThrow();
    const leftovers = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  test("JSON 记录读写、排序列出、陈旧记录修正与工作区制品写入", () => {
    const dir = scope.tempDir("bb-shared-json-");
    const storeDir = join(dir, "records");

    interface Rec {
      id: string;
      status: "running" | "stale" | "done";
      createdAt: number;
    }

    writeJsonRecord(join(storeDir, "r1.json"), { id: "r1", status: "running", createdAt: 100 });
    writeJsonRecord(join(storeDir, "r2.json"), { id: "r2", status: "done", createdAt: 300 });
    writeFileAtomic(join(storeDir, "broken.json"), "{not-json");
    writeFileAtomic(join(storeDir, "ignored.txt"), "skip");

    const parse = (raw: unknown): Rec | null => {
      if (typeof raw !== "object" || raw === null) return null;
      const obj = raw as Record<string, unknown>;
      if (typeof obj.id !== "string" || typeof obj.createdAt !== "number") return null;
      return obj as unknown as Rec;
    };

    expect(readJsonRecord(join(storeDir, "broken.json"), parse)).toBeNull();
    expect(listJsonRecords(join(dir, "missing"), ".json", () => null, () => 0)).toEqual([]);

    const listed = listJsonRecords(storeDir, ".json", (id) => readJsonRecord(join(storeDir, `${id}.json`), parse), (r) => r.createdAt);
    expect(listed.map((r) => r.id)).toEqual(["r2", "r1"]);

    const reconciled = reconcileStaleRecords(
      listed,
      (r) => r.status === "running",
      (r): Rec => ({ ...r, status: "stale" }),
      (r) => writeJsonRecord(join(storeDir, `${r.id}.json`), r),
    );
    expect(reconciled).toEqual([{ id: "r1", status: "stale", createdAt: 100 }]);
    expect(readJsonRecord(join(storeDir, "r1.json"), parse)?.status).toBe("stale");

    expect(safeArtifactRelativePath("out", "a/b:c")).toBe("out/a_b_c.md");
    expect(writeWorkspaceArtifact("", "out/a.md", "body")).toBeNull();
    const rel = writeWorkspaceArtifact(dir, "out/report.md", "# report\n");
    expect(rel).toBe("out/report.md");
    expect(readFileSync(join(dir, "out/report.md"), "utf8")).toBe("# report\n");

    // 目标为只读目录时写入失败返回 null
    const roDir = join(dir, "ro");
    mkdirSync(roDir, { mode: 0o555 });
    scope.addCleanup(() => {
      if (existsSync(roDir)) chmodSync(roDir, 0o755);
    });
    expect(writeWorkspaceArtifact(roDir, "nested/x.md", "nope")).toBeNull();
  });
});

describe("stream-utils", () => {
  test("truncateText、extractText、summarizeArgs 与 summarizeResult 处理循环引用与截断", () => {
    expect(truncateText("abcdef", 4)).toBe("abcd…");
    expect(truncateText("abcd", 4)).toBe("abcd");
    expect(extractText("plain")).toBe("plain");
    expect(extractText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("ab");
    expect(extractText(123)).toBe("");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(summarizeArgs(undefined)).toBe("");
    expect(summarizeArgs(null)).toBe("");
    expect(summarizeArgs("abcdef", 3)).toBe("abc…");
    expect(summarizeArgs({ a: 1 })).toBe('{"a":1}');
    expect(summarizeArgs(circular)).toBe("");

    expect(summarizeResult(undefined)).toBe("");
    expect(summarizeResult("abcdef", 3)).toBe("abc…");
    expect(summarizeResult({ content: [{ type: "text", text: "hello world" }] }, 5)).toBe("hello…");
    expect(summarizeResult({ ok: true })).toBe('{"ok":true}');
    expect(summarizeResult(circular)).toBe("");
  });

  test("ThrottledStreamEmitter 切换思考与正文时冲刷前一流并节流", async () => {
    const events: Array<{ kind: string; text: string }> = [];
    const emitter = new ThrottledStreamEmitter((kind, text) => events.push({ kind, text }));

    emitter.thinking("t1");
    emitter.thinking("t1"); // 去重
    emitter.thinking("t2"); // 节流延迟
    expect(events).toEqual([{ kind: "thinking", text: "t1" }]);

    // 切换到正文应立即冲刷未推送的思考尾部 t2
    emitter.text("body-1");
    expect(events).toEqual([
      { kind: "thinking", text: "t1" },
      { kind: "thinking", text: "t2" },
      { kind: "text", text: "body-1" },
    ]);

    emitter.text("body-2");
    emitter.flush();
    expect(events[events.length - 1]).toEqual({ kind: "text", text: "body-2" });

    emitter.text("body-3");
    emitter.clear();
    emitter.resetBuffers();
  });

  test("ThrottledDeltaBuffer 维护尾部滑动窗口与节流计时器", async () => {
    const pushed: string[] = [];
    const buf = new ThrottledDeltaBuffer(50, 6, (text) => pushed.push(text), true);

    buf.append("1234");
    expect(pushed).toEqual(["1234"]); // immediateFirst 立即推送

    buf.append("5678"); // 保留最后 6 字符 "345678"，节流 50ms 后推送
    expect(pushed).toEqual(["1234"]);
    await waitFor(() => pushed.length === 2, "throttled delta flush");
    expect(pushed[1]).toBe("345678");

    buf.append("90");
    buf.cancelTimer();
    buf.reset();
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(pushed).toHaveLength(2);
  });
});
