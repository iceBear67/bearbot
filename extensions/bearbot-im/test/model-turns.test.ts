import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import type { OutboundMiddleware, OutboundReply } from "../../../sdk/index.ts";
import { modelRuntimeOptions } from "../../shared/runtime-utils.ts";
import { extractText } from "../../shared/stream-utils.ts";
import {
  createTestModelRegistry,
  createTestScope,
  DISABLED_BUILTIN_EXTENSIONS,
  listenServer,
  startJsonHttpServer,
  waitFor,
  writeOpenAISse,
  writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import { AgentApiError, AgentClient, type BridgeEvent } from "../src/agent-client.ts";
import { Btw, parseBtwRequest } from "../src/btw.ts";
import {
  Diagnostics,
  diagnosticsFile,
  formatAdminNotice,
  formatDiagnosticsForTurn,
  type DiagnosticRecord,
} from "../src/diagnostics.ts";
import { Dispatcher, type TurnEndListener, type TurnStartListener, TurnQueue } from "../src/dispatch.ts";
import { GatewayClient, type WireBinding } from "../src/gateway-client.ts";
import { AckTracker, OutboundPipeline, Registry } from "../src/pipeline.ts";
import { messageFromWire } from "../src/render.ts";
import { RollbackState } from "../src/rollback.ts";
import { wire } from "./helpers.ts";

const scope = createTestScope();
afterEach(() => scope.cleanup());

describe("btw execution against real local OpenAI SSE server", () => {
  test("parseBtwRequest validates required fields", () => {
    expect(() => parseBtwRequest({})).toThrow("question");
    expect(() => parseBtwRequest({ question: "q" })).toThrow("thread");
    expect(() => parseBtwRequest({ question: "q", thread: "t:1", sender: {} })).toThrow("sender.identity");
    expect(() => parseBtwRequest({ question: "q", thread: "t:1", sender: { identity: "tg:1" } })).toThrow("sender.name");
    expect(parseBtwRequest({ question: "q", thread: "t:1", sender: { identity: "tg:1", name: "Alice" } })).toEqual({
      question: "q",
      thread: "t:1",
      sender: { identity: "tg:1", name: "Alice" },
    });
  });

  test("answers with seeded messages, handles empty/error replies, and supports abortAll()", async () => {
    const dir = scope.tempDir("bbim-btw-live-", true);
    let mode: "ok" | "empty" | "error" | "hang" = "ok";
    const receivedRequests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const hangingResponses: Array<() => void> = [];
    let hangStarted = false;

    const srv = await startJsonHttpServer((_req, res, body) => {
      receivedRequests.push(JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> });
      if (mode === "ok") return writeOpenAITextSse(res, "btw-1", "btw-model", "  顺便回答完毕  ");
      if (mode === "empty") return writeOpenAITextSse(res, "btw-2", "btw-model", "   ");
      if (mode === "error") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "btw upstream error" } }));
        return;
      }
      hangStarted = true;
      hangingResponses.push(() => { if (!res.writableEnded) res.end(); });
    }, scope);
    scope.addCleanup(() => { for (const closeRes of hangingResponses) closeRes(); });

    const registry = await createTestModelRegistry({
      local: { baseUrl: srv.baseUrl, models: ["btw-model"] },
    });
    const model = registry.find("local", "btw-model")!;
    const sm = SessionManager.inMemory(dir);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "之前的问题" }], timestamp: 1000 });
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "之前的回答" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 1001,
    });

    const ctx = {
      cwd: dir,
      model,
      thinkingLevel: "off",
      modelRegistry: registry,
      sessionManager: sm,
      getSystemPrompt: () => "MAIN_SYSTEM_PROMPT",
    } as unknown as ExtensionContext;

    const btw = new Btw({ ctx: () => ctx, instructions: "BTW_INSTRUCTIONS" });
    const req = { question: "/status 现在怎么样？", thread: "telegram:-1", sender: { identity: "telegram:1", name: "Alice" } };

    // 1. Successful reply with seeded history + slash-prefixed question sent as text
    mode = "ok";
    const answer = await btw.answer(req);
    expect(answer).toBe("顺便回答完毕");
    expect(receivedRequests).toHaveLength(1);
    const msgs = receivedRequests[0].messages;
    expect(extractText(msgs[0].content)).toContain("MAIN_SYSTEM_PROMPT");
    expect(extractText(msgs[0].content)).toContain("BTW_INSTRUCTIONS");
    expect(msgs.some((m) => extractText(m.content).includes("之前的问题"))).toBe(true);
    expect(extractText(msgs.at(-1)?.content)).toContain('<bearbot-btw from="Alice (telegram:1)">/status 现在怎么样？</bearbot-btw>');

    // 2. Empty reply error
    mode = "empty";
    await expect(btw.answer(req)).rejects.toThrow("模型没有给出文字回答");

    // 3. Model error reply
    mode = "error";
    await expect(btw.answer(req)).rejects.toThrow();

    // 4. abortAll() aborts an in-flight btw session
    mode = "hang";
    hangStarted = false;
    const inflight = btw.answer(req);
    await waitFor(() => hangStarted, "btw request reached model server");
    btw.abortAll();
    await expect(inflight).rejects.toThrow("btw 会话被中止");
  }, 20_000);
});

describe("dispatch model turns with real AgentSession and local OpenAI SSE server", () => {
  async function createDispatchSession(options: {
    replyMode: "each" | "final";
    queuedSummaryAfter?: number;
    handler: (reqIndex: number, body: Record<string, unknown>, res: ServerResponse) => void;
  }) {
    const dir = scope.tempDir("bbim-disp-live-", true);
    const workspace = join(dir, "workspace");
    const agentDir = join(dir, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(workspace, "hello.txt"), "file-body");

    let reqIndex = 0;
    const seenPrompts: string[] = [];
    const srv = await startJsonHttpServer((_req, res, body) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const messages = (parsed.messages as Array<{ role: string; content: unknown }>) ?? [];
      seenPrompts.push(messages.map((m) => `${m.role}:${extractText(m.content)}`).join("\n---\n"));
      options.handler(++reqIndex, parsed, res);
    }, scope);

    const registry = await createTestModelRegistry({
      local: { baseUrl: srv.baseUrl, models: ["chat-model"] },
    });
    const model = registry.find("local", "chat-model")!;

    const diagnostics = new Diagnostics(diagnosticsFile(workspace));
    const ack = new AckTracker();
    const queue = new TurnQueue(10, ack);
    const gateway = new GatewayClient(join(dir, "missing-gw.sock"), () => ack.state());
    const postedNotices: Array<{ target: string; markdown?: string }> = [];
    gateway.post = async (params) => {
      postedNotices.push({ target: params.target, markdown: params.markdown });
      return { ref: `notice|${postedNotices.length}` };
    };
    const agent = new AgentClient(join(dir, "missing-agent.sock"));
    const outbound = new OutboundPipeline(new Registry<OutboundMiddleware>(), diagnostics, 60_000);
    const rollback = new RollbackState();
    const turnStartListeners = new Registry<TurnStartListener>();
    const turnEndListeners = new Registry<TurnEndListener>();
    const sentReplies: OutboundReply[] = [];
    const settledTurns: Array<{ text: string; aborted: boolean; error?: string }> = [];
    turnEndListeners.add((_t, res) => settledTurns.push(res), 0, { name: "test", generation: 1 });

    let activePi: ExtensionAPI | null = null;
    let activeCtx: ExtensionContext | null = null;
    const binding: WireBinding = {
      platform: "telegram",
      channel: "telegram:-100",
      name: "群",
      trigger: "all",
      prefix: null,
      replyMode: options.replyMode,
      interrupt: "queue",
    };

    const dispatcher = new Dispatcher({
      pi: () => activePi,
      ctx: () => activeCtx,
      canDispatch: () => true,
      queue,
      ack,
      gateway,
      agent,
      diagnostics,
      outbound,
      sendReply: async (reply) => {
        sentReplies.push(reply);
        return { ref: `sent|${sentReplies.length}` };
      },
      bindings: () => [binding],
      rollback,
      turnStartListeners,
      turnEndListeners,
      errorNotice: "处理出错",
      rulesMaxBytes: 8192,
      queuedSummaryAfter: options.queuedSummaryAfter ?? 10,
      queuedSummaryPrompt: "请总结排队消息",
    });

    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      disabledBuiltinExtensions: DISABLED_BUILTIN_EXTENSIONS,
      extensionFactories: [
        {
          name: "disp-driver",
          factory: (pi) => {
            pi.on("session_start", (_e, ctx) => {
              activePi = pi;
              activeCtx = ctx;
              dispatcher.kick();
            });
            pi.on("session_shutdown", () => {
              activePi = null;
              activeCtx = null;
            });
            pi.on("input", (event) => dispatcher.onInput(event));
            pi.on("before_agent_start", (event, ctx) => {
              dispatcher.claimRun(event, ctx);
              return undefined;
            });
            pi.on("agent_start", () => dispatcher.onAgentStart());
            pi.on("message_start", (event) => dispatcher.onMessageStart(event));
            pi.on("message_end", (event) => {
              if (event.message.role === "assistant") dispatcher.onAssistantMessage(event.message);
            });
            pi.on("agent_settled", (event) => dispatcher.onAgentSettled(event));
          },
        },
      ],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: workspace,
      agentDir,
      model,
      ...(await modelRuntimeOptions(registry, model.provider)),
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(workspace),
      tools: ["read"],
    });
    const sessionErrors: Array<{ event: string; error: string }> = [];
    scope.addCleanup(() => {
      activePi = null;
      activeCtx = null;
      session.dispose();
    });
    await session.bindExtensions({ onError: (e) => sessionErrors.push({ event: e.event, error: e.error }) });
    return { workspace, dispatcher, queue, ack, sentReplies, postedNotices, settledTurns, seenPrompts, sessionErrors };
  }

  function writeToolCallAndTextSse(res: ServerResponse, id: string, text: string, path: string): void {
    const created = Math.floor(Date.now() / 1000);
    writeOpenAISse(res, [
      {
        id,
        object: "chat.completion.chunk",
        created,
        model: "chat-model",
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      },
      {
        id,
        object: "chat.completion.chunk",
        created,
        model: "chat-model",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path }) } }],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id,
        object: "chat.completion.chunk",
        created,
        model: "chat-model",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      },
    ]);
  }

  test("replyMode 'each' sends intermediate tool-use text and final text, while 'final' sends only final text, and NO_REPLY is suppressed", async () => {
    // 1. replyMode: "each"
    const each = await createDispatchSession({
      replyMode: "each",
      handler: (i, _body, res) => {
        if (i === 1) return writeToolCallAndTextSse(res, "e1", "正在读取文件…", "hello.txt");
        return writeOpenAITextSse(res, "e2", "chat-model", "最终结果：file-body");
      },
    });
    const admin = { id: "telegram:1", name: "Root", role: "admin" as const, isBot: false };
    each.ack.receive(1);
    each.dispatcher.route(messageFromWire(wire({ seq: [1], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: admin, text: "读一下" })));
    await waitFor(() => each.settledTurns.length === 1, "each turn settled");
    expect(each.sentReplies.map((r) => r.markdown)).toEqual(["正在读取文件…", "最终结果：file-body"]);

    // 2. replyMode: "final" (turn 1 sends final only, turn 2 responds NO_REPLY and suppresses send)
    const finalMode = await createDispatchSession({
      replyMode: "final",
      handler: (i, _body, res) => {
        if (i === 1) return writeToolCallAndTextSse(res, "f1", "不该发出的中间话", "hello.txt");
        if (i === 2) return writeOpenAITextSse(res, "f2", "chat-model", "只在最后发一次");
        return writeOpenAITextSse(res, "f3", "chat-model", "NO_REPLY");
      },
    });
    finalMode.ack.receive(10);
    finalMode.dispatcher.route(messageFromWire(wire({ seq: [10], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: admin, text: "第一轮" })));
    await waitFor(() => finalMode.settledTurns.length === 1, "final turn 1 settled");
    expect(finalMode.sentReplies.map((r) => r.markdown)).toEqual(["只在最后发一次"]);

    finalMode.ack.receive(11);
    finalMode.dispatcher.route(messageFromWire(wire({ seq: [11], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: admin, text: "第二轮" })));
    await waitFor(() => finalMode.settledTurns.length === 2, "final turn 2 settled");
    expect(finalMode.sentReplies).toHaveLength(1);
  }, 30_000);

  test("queuedSummary summarizes excess queued messages on success and restores observed buffer on failure", async () => {
    const admin = { id: "telegram:1", name: "Root", role: "admin" as const, isBot: false };
    const bob = { id: "telegram:2", name: "Bob", role: "admin" as const, isBot: false };

    // 1. Success path: queuedSummaryAfter=1, 2 queued messages from Bob -> 1st model call summarizes queued, 2nd runs turn
    const ok = await createDispatchSession({
      replyMode: "final",
      queuedSummaryAfter: 1,
      handler: (i, _body, res) => {
        if (i === 1) return writeOpenAITextSse(res, "qs-1", "chat-model", "Bob 问了两个部署问题");
        if (i === 2) return writeOpenAITextSse(res, "turn-1", "chat-model", "已处理 Alice 的请求");
        return writeOpenAITextSse(res, "turn-2", "chat-model", "已处理 Bob 的请求");
      },
    });
    const m1 = messageFromWire(wire({ seq: [1], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: admin, text: "Alice 提问" }));
    const m2 = messageFromWire(wire({ seq: [2], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: bob, text: "Bob 排队 1" }));
    const m3 = messageFromWire(wire({ seq: [3], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: bob, text: "Bob 排队 2" }));
    for (const m of [m1, m2, m3]) {
      ok.ack.receive(m.seq[0]);
      ok.queue.route(m);
    }
    ok.dispatcher.kick();
    await waitFor(() => ok.settledTurns.length === 2, "both turns completed after queued summary");
    expect(ok.seenPrompts[0]).toContain("Bob 排队 1");
    expect(ok.seenPrompts[0]).toContain("Bob 排队 2");
    expect(ok.seenPrompts[1]).toContain("Bob 问了两个部署问题");
    expect(ok.sentReplies.map((r) => r.markdown)).toEqual(["已处理 Alice 的请求", "已处理 Bob 的请求"]);

    // 2. Failure path: summarizeQueued fails (HTTP 500) -> observed buffer restored & error notice posted
    const fail = await createDispatchSession({
      replyMode: "final",
      queuedSummaryAfter: 1,
      handler: (i, _body, res) => {
        if (i === 1) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "summary unavailable" } }));
          return;
        }
        return writeOpenAITextSse(res, "bob-ok", "chat-model", "Bob 正常完成");
      },
    });
    const obs = messageFromWire(wire({ seq: [20], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: admin, text: "旁观记录", trigger: false }));
    const f1 = messageFromWire(wire({ seq: [21], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: admin, text: "Alice 提问" }));
    const f2 = messageFromWire(wire({ seq: [22], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: bob, text: "Bob 1" }));
    const f3 = messageFromWire(wire({ seq: [23], thread: "telegram:-100", channel: { id: "telegram:-100", isDM: false }, sender: bob, text: "Bob 2" }));
    for (const m of [obs, f1, f2, f3]) {
      fail.ack.receive(m.seq[0]);
      fail.queue.route(m);
    }
    fail.dispatcher.kick();
    await waitFor(() => fail.settledTurns.length === 1 && fail.postedNotices.length === 1, "bob turn completed after failed summary");
    expect(fail.postedNotices[0].markdown).toContain("排队中的 2 条消息压缩失败");
    // The observed message was restored and included in Bob's subsequent turn!
    expect(fail.seenPrompts[1]).toContain("旁观记录");
  }, 30_000);
});

describe("diagnostics pruning, throttling, and formatting", () => {
  test("prunes delivered records to KEPT_DELIVERED=500 while retaining undelivered, and throttles admin notifications per source", () => {
    const dir = scope.tempDir("bbim-diag-");
    const file = diagnosticsFile(dir);
    const diag = new Diagnostics(file);

    const notified: DiagnosticRecord[] = [];
    diag.setNotifier((r) => notified.push(r));

    // Throttle: same source error notifies once within window; warning and notifyAdmins=false do not notify; different source notifies
    diag.err("src-a", "first error");
    diag.err("src-a", "second error throttled");
    diag.warn("src-w", "warning ignored by admin notifier");
    diag.err("src-silent", "silent error", undefined, false);
    diag.err("src-b", "other source error");
    expect(notified.map((r) => `${r.source}:${r.message}`)).toEqual(["src-a:first error", "src-b:other source error"]);

    // Add 510 records, mark first 505 delivered -> keeps 500 delivered + 5 undelivered (plus earlier 5 undelivered)
    const idsToDeliver: string[] = [];
    for (let i = 0; i < 510; i += 1) {
      const rec = diag.warn(`bulk-${i}`, `msg-${i}`);
      if (i < 505) idsToDeliver.push(rec.id);
    }
    diag.markDelivered(idsToDeliver);

    const persistedLines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as DiagnosticRecord);
    const delivered = persistedLines.filter((r) => r.delivered);
    const pending = persistedLines.filter((r) => !r.delivered);
    expect(delivered).toHaveLength(500);
    expect(delivered[0].source).toBe("bulk-5");
    expect(delivered[499].source).toBe("bulk-504");
    expect(pending).toHaveLength(10); // 5 initial + 5 remaining bulk

    // Reload from disk matches in-memory state
    const reloaded = new Diagnostics(file);
    expect(reloaded.pending()).toHaveLength(10);
    expect(reloaded.tail(600)).toHaveLength(510);

    // Formatting truncation limits
    const longRecord: DiagnosticRecord = {
      id: "r1",
      time: "2026-10-26T14:00:00+08:00",
      source: "s".repeat(200),
      level: "error",
      message: "m".repeat(1200),
      detail: "d".repeat(5000),
      delivered: false,
    };
    const notice = formatAdminNotice(longRecord);
    expect(notice.length).toBeLessThanOrEqual(1500);
    expect(notice).toContain("…（已截断）");

    const turnText = formatDiagnosticsForTurn([longRecord]);
    expect(turnText).toContain("……（已截断，完整内容见 bearbot_logs 的 diagnostics）");
  });
});

describe("AgentClient error parsing and openEvents lifecycle", () => {
  test("throws AgentApiError for HTTP >= 400 JSON and non-JSON, Error for HTTP 200 non-JSON, and openEvents streams, reconnects, and stops cleanly", async () => {
    const dir = scope.tempDir("bbim-agentcli-");
    const sockPath = join(dir, "agent.sock");
    let eventAttempt = 0;
    const activeStreams: ServerResponse[] = [];

    const server = createHttpServer((req, res) => {
      const url = req.url ?? "";
      if (url === "/err-json") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "冲突操作" }));
        return;
      }
      if (url === "/err-raw") {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("bad gateway html");
        return;
      }
      if (url === "/ok-raw") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("not-json");
        return;
      }
      if (url === "/v1/bridge/events") {
        eventAttempt += 1;
        if (eventAttempt === 1) {
          res.writeHead(503, { "content-type": "text/plain" });
          res.end("starting");
          return;
        }
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.flushHeaders();
        activeStreams.push(res);
        res.write(`${JSON.stringify({ type: "state", state: "running", reason: `attempt-${eventAttempt}` })}\n`);
        if (eventAttempt === 2) {
          // Close stream shortly to exercise reconnect
          setTimeout(() => res.end(), 30);
        }
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    await listenServer(server, sockPath);
    scope.addCleanup(async () => {
      for (const s of activeStreams) if (!s.writableEnded) s.end();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    });

    const client = new AgentClient(sockPath);
    await expect(client.request("GET", "/err-json")).rejects.toSatisfy(
      (e: unknown) => e instanceof AgentApiError && e.status === 409 && e.message.includes("冲突操作"),
    );
    await expect(client.request("GET", "/err-raw")).rejects.toSatisfy(
      (e: unknown) => e instanceof AgentApiError && e.status === 502 && e.message.includes("响应不是合法 JSON"),
    );
    await expect(client.request("GET", "/ok-raw")).rejects.toThrow("响应不是合法 JSON");

    const events: BridgeEvent[] = [];
    const problems: string[] = [];
    const handle = client.openEvents(
      (ev) => events.push(ev),
      (detail) => problems.push(detail),
    );
    scope.addCleanup(() => handle.stop());

    expect(await handle.opened).toBe(true);
    await waitFor(() => problems.some((p) => p.includes("返回 503：starting")), "503 problem reported");
    await waitFor(() => events.length >= 2, "initial and reconnected events received", 5_000);
    expect(events[0]).toEqual({ type: "state", state: "running", reason: "attempt-2" });
    expect(events[1]).toEqual({ type: "state", state: "running", reason: "attempt-3" });

    // stop() destroys the active stream and cancels reconnect so no further attempts occur
    handle.stop();
    const attemptsAtStop = eventAttempt;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(eventAttempt).toBe(attemptsAtStop);
  }, 15_000);
});
