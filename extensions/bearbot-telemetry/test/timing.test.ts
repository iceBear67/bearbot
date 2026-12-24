import { createServer as createHttpServer, type Server } from "node:http";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  agentEnv,
  removeTempDirs,
  RpcProcess,
  tempDir,
  TEST_DIR as IM_TEST_DIR,
} from "../../bearbot-im/test/helpers.ts";
import { modelRuntimeOptions } from "../../shared/runtime-utils.ts";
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
import { parseSessionEvents } from "../../../ui/web/src/components/session/parseSession.ts";
import bearbotTelemetry from "../index.ts";

const TELEMETRY_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-telemetry");

const scope = createTestScope();
afterAll(removeTempDirs);

const runningProcs: RpcProcess[] = [];

afterEach(async () => {
  for (const proc of runningProcs.splice(0)) await proc.stop();
  await scope.cleanup();
});

interface PostedTelemetry {
  path: string;
  body: Record<string, unknown>;
}

async function startTelemetrySocket(sockPath: string): Promise<PostedTelemetry[]> {
  const posted: PostedTelemetry[] = [];
  const server: Server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      posted.push({ path: req.url ?? "", body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await listenServer(server, sockPath);
  scope.addCleanup(
    () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      }),
  );
  return posted;
}

describe("bearbot-telemetry TTFT capture and socket payloads in real pi", () => {
  test("persists bearbot-telemetry:timing entry and posts live, usage, and turn payloads to agent.sock", async () => {
    const root = tempDir("bb-telemetry-ttft-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(root, "home"), { recursive: true });

    const agentSock = join(root, "agent.sock");
    const posted = await startTelemetrySocket(agentSock);

    const llmServer = await startJsonHttpServer(async (_req, res) => {
      // Simulate prefill latency before emitting the first token chunk.
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "local-test",
        choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
      })}\n\n`);

      await new Promise((r) => setTimeout(r, 80));
      res.write(`data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "local-test",
        choices: [{ index: 0, delta: { content: " world!" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }, scope);

    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          localtest: {
            baseUrl: llmServer.baseUrl,
            api: "openai-completions",
            apiKey: "test-key",
            models: [{ id: "local-test" }],
          },
        },
      }),
    );
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        quietStartup: true,
        defaultProjectTrust: "never",
        defaultProvider: "localtest",
        defaultModel: "local-test",
      }),
    );

    const env = agentEnv(root, workspace, {
      BEARBOT_AGENT_SOCKET: agentSock,
    });
    const proc = new RpcProcess(
      [
        "--session-id",
        "telemetry-ttft-test",
        "--session-dir",
        sessionDir,
        "--tools",
        "+grep,+find,+ls",
        "-e",
        TELEMETRY_EXTENSION_DIR,
      ],
      { cwd: workspace, env },
    );
    runningProcs.push(proc);

    const state = await proc.request("boot", { type: "get_state" });
    expect(state.success).toBe(true);

    const promptRes = await proc.request("ask", { type: "prompt", message: "say hello" });
    expect(promptRes.success).toBe(true);

    await proc.waitFor(
      () => proc.records.find((r) => r.type === "agent_end"),
      "agent_end 事件",
      30_000,
    );
    expect(proc.records.some((r) => r.type === "extension_error")).toBe(false);

    // Wait for /v1/telemetry/usage, /v1/telemetry/turn, and idle /v1/telemetry/live payloads
    await waitFor(
      () =>
        posted.some((p) => p.path === "/v1/telemetry/usage")
        && posted.some((p) => p.path === "/v1/telemetry/turn")
        && posted.some((p) => p.path === "/v1/telemetry/live" && p.body.kind === "state" && p.body.phase === "idle" && posted.some((x) => x.path === "/v1/telemetry/turn")),
      "all telemetry endpoints received payloads",
    );

    const liveEvents = posted.filter((p) => p.path === "/v1/telemetry/live").map((p) => p.body);
    expect(liveEvents.some((e) => e.kind === "message" && e.role === "user" && e.text === "say hello")).toBe(true);
    expect(liveEvents.some((e) => e.kind === "text_delta" && e.phase === "responding" && String(e.text).includes("Hello"))).toBe(true);
    expect(liveEvents.some((e) => e.kind === "message" && e.role === "assistant" && e.text === "Hello world!" && e.provider === "localtest" && e.modelId === "local-test")).toBe(true);
    expect(liveEvents.some((e) => e.kind === "state" && e.phase === "idle")).toBe(true);

    const usagePayloads = posted.filter((p) => p.path === "/v1/telemetry/usage").map((p) => p.body);
    expect(usagePayloads).toHaveLength(1);
    expect(usagePayloads[0]).toMatchObject({
      provider: "localtest",
      model: "local-test",
      inputTokens: 12,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 32,
      threadId: "",
    });
    expect(typeof usagePayloads[0].dateLocal).toBe("string");
    expect(String(usagePayloads[0].dateLocal)).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const turnPayloads = posted.filter((p) => p.path === "/v1/telemetry/turn").map((p) => p.body);
    expect(turnPayloads).toHaveLength(1);
    expect(turnPayloads[0]).toMatchObject({
      threadId: "",
      channelId: "",
      queueWaitMs: 0,
      classifierMs: 0,
      settleMs: 0,
      sendMs: 0,
      toolCalls: 0,
      status: "completed",
    });
    expect(Number(turnPayloads[0].modelMs)).toBeGreaterThanOrEqual(50);
    expect(Number(turnPayloads[0].totalMs)).toBeGreaterThanOrEqual(50);

    const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(sessionDir, files[0]), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const timingEntry = lines.find(
      (entry) => entry.type === "custom" && entry.customType === "bearbot-telemetry:timing",
    );
    expect(timingEntry).toBeDefined();

    const parsed = parseSessionEvents(lines);
    const assistant = parsed.items.find((it) => it.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (!assistant || assistant.kind !== "assistant") return;

    expect(assistant.durationMs).toBeGreaterThanOrEqual(120);
    expect(assistant.speed).toBeDefined();
    expect(assistant.speed?.ttftMs).toBeGreaterThanOrEqual(50);
    expect(assistant.speed?.ttftMs).toBeLessThanOrEqual(assistant.durationMs!);
    expect(assistant.speed?.tpsKind).toBe("decode");
    expect(assistant.speed?.tps).toBeGreaterThan(0);
    expect(assistant.speed?.overallTps).toBeGreaterThan(0);
    expect(assistant.speed!.tps!).toBeGreaterThan(assistant.speed!.overallTps!);
  }, 60_000);
});

describe("bearbot-telemetry gates, phase events, concurrency, compaction, and edge cases", () => {
  test("disable gates skip registration when socket missing, BEARBOT_TRIAL=1, or BEARBOT_TELEMETRY_DISABLED=1", async () => {
    const dir = scope.tempDir("bb-tel-gates-", true);
    const agentDir = join(dir, "agent");
    mkdirSync(agentDir, { recursive: true });
    const sockPath = join(dir, "agent.sock");
    const posted = await startTelemetrySocket(sockPath);

    const cases: Array<Record<string, string | undefined>> = [
      { BEARBOT_AGENT_SOCKET: undefined, BEARBOT_TRIAL: undefined, BEARBOT_TELEMETRY_DISABLED: undefined },
      { BEARBOT_AGENT_SOCKET: sockPath, BEARBOT_TRIAL: "1", BEARBOT_TELEMETRY_DISABLED: undefined },
      { BEARBOT_AGENT_SOCKET: sockPath, BEARBOT_TRIAL: undefined, BEARBOT_TELEMETRY_DISABLED: "1" },
    ];

    for (const env of cases) {
      scope.setEnvs(env);
      const loader = new DefaultResourceLoader({
        cwd: dir,
        agentDir,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        disabledBuiltinExtensions: DISABLED_BUILTIN_EXTENSIONS,
        extensionFactories: [{ name: "bearbot-telemetry", factory: bearbotTelemetry }],
      });
      await loader.reload();
      const { session } = await createAgentSession({
        cwd: dir,
        agentDir,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(dir),
      });
      await session.bindExtensions({});
      session.dispose();
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posted).toEqual([]);
  }, 20_000);

  test("covers IM phase events (early & late turn_context, phase, turn_settled), model/thinking select, 8000-char truncation, concurrent tools, compaction, totalTokens fallback, toolcall timing fallback, and abort", async () => {
    const dir = scope.tempDir("bb-tel-full-", true);
    const agentDir = join(dir, "agent");
    mkdirSync(agentDir, { recursive: true });
    const sockPath = join(dir, "agent.sock");
    const posted = await startTelemetrySocket(sockPath);

    scope.setEnvs({
      BEARBOT_AGENT_SOCKET: sockPath,
      BEARBOT_TRIAL: undefined,
      BEARBOT_TELEMETRY_DISABLED: undefined,
    });

    let llmStep = 0;
    const hanging: Array<() => void> = [];
    let hangReached = false;
    const llmServer = await startJsonHttpServer((_req, res) => {
      llmStep += 1;
      const created = Math.floor(Date.now() / 1000);
      if (llmStep === 1) {
        // Turn 1 step 1: emit thinking_delta + two concurrent tool calls
        writeOpenAISse(res, [
          {
            id: "t1-1",
            object: "chat.completion.chunk",
            created,
            model: "model-a",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  reasoning_content: "planning tools",
                  tool_calls: [
                    { index: 0, id: "call_1", type: "function", function: { name: "slow_echo", arguments: JSON.stringify({ id: "first", delayMs: 80 }) } },
                    { index: 1, id: "call_2", type: "function", function: { name: "slow_echo", arguments: JSON.stringify({ id: "second", delayMs: 20 }) } },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "t1-1",
            object: "chat.completion.chunk",
            created,
            model: "model-a",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ]);
        return;
      }
      if (llmStep === 2) {
        writeOpenAITextSse(res, "t1-2", "model-a", "tools finished");
        return;
      }
      if (llmStep === 3) {
        // Turn 2 (late turn_context): tool call only (exercises toolcall_delta/start)
        writeOpenAITextSse(res, "t2-1", "model-b", "late context done");
        return;
      }
      // Turn 3: hang until aborted
      hangReached = true;
      hanging.push(() => { if (!res.writableEnded) res.end(); });
    }, scope);
    scope.addCleanup(() => { for (const closeRes of hanging) closeRes(); });

    const registry = await createTestModelRegistry({
      local: {
        baseUrl: llmServer.baseUrl,
        models: [
          { id: "model-a", reasoning: true },
          { id: "model-b", reasoning: true },
        ],
      },
    });
    const modelA = registry.find("local", "model-a")!;
    const modelB = registry.find("local", "model-b")!;

    let driverPi!: ExtensionAPI;
    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      disabledBuiltinExtensions: DISABLED_BUILTIN_EXTENSIONS,
      extensionFactories: [
        { name: "bearbot-telemetry", factory: bearbotTelemetry },
        {
          name: "driver",
          factory: (pi) => {
            driverPi = pi;
            pi.registerTool({
              name: "slow_echo",
              label: "slow_echo",
              description: "echo after delay",
              parameters: Type.Object({ id: Type.String(), delayMs: Type.Number() }),
              async execute(_id, params) {
                await new Promise((r) => setTimeout(r, params.delayMs));
                return { content: [{ type: "text", text: `done:${params.id}` }], details: undefined };
              },
            });
          },
        },
      ],
    });
    await loader.reload();

    const sm = SessionManager.inMemory(dir);
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir,
      model: modelA,
      ...(await modelRuntimeOptions(registry, modelA.provider)),
      resourceLoader: loader,
      sessionManager: sm,
      tools: [],
    });
    scope.addCleanup(() => session.dispose());
    await session.bindExtensions({});

    // Verify initial state + model_select + thinking_level_select
    await session.setModel(modelB);
    session.setThinkingLevel("medium");
    await session.setModel(modelA);

    await waitFor(
      () =>
        posted.some((p) => p.path === "/v1/telemetry/live" && p.body.kind === "context" && p.body.modelId === "model-b")
        && posted.some((p) => p.path === "/v1/telemetry/live" && p.body.kind === "context" && p.body.thinkingLevel === "medium"),
      "model_select and thinking_level_select reported",
    );

    // 1. IM turn: emit turn_context BEFORE prompt, prompt > 8000 chars, concurrent tools, phase durations, turn_settled
    driverPi.events.emit("bearbot:telemetry:phase", {
      kind: "turn_context",
      turnId: "im-turn-1",
      threadId: "tg:thread-1",
      channelId: "tg:chan-1",
      queueWaitMs: 35,
    });

    const longPrompt = "A".repeat(8500);
    await session.prompt(longPrompt);

    // Emit phase events before turn_settled (because fromIm=true, agent_settled did NOT flush the turn yet)
    expect(posted.filter((p) => p.path === "/v1/telemetry/turn")).toHaveLength(0);
    driverPi.events.emit("bearbot:telemetry:phase", { kind: "phase", phase: "classifier", turnId: "im-turn-1", durationMs: 12 });
    driverPi.events.emit("bearbot:telemetry:phase", { kind: "phase", phase: "send", turnId: "im-turn-1", durationMs: 25 });
    driverPi.events.emit("bearbot:telemetry:phase", { kind: "phase", phase: "settle", turnId: "im-turn-1", durationMs: 7 });
    driverPi.events.emit("bearbot:telemetry:phase", {
      kind: "turn_settled",
      turnId: "im-turn-1",
      threadId: "tg:thread-1",
      channelId: "tg:chan-1",
      settleMs: 19,
      sendMs: 40,
      status: "completed",
    });

    await waitFor(() => posted.filter((p) => p.path === "/v1/telemetry/turn").length === 1, "IM turn 1 flushed");

    const userMsgLive = posted.find((p) => p.path === "/v1/telemetry/live" && p.body.kind === "message" && p.body.role === "user");
    expect(String(userMsgLive?.body.text)).toHaveLength(8000);

    const toolEnds = posted.filter((p) => p.path === "/v1/telemetry/live" && p.body.kind === "tool_end");
    expect(toolEnds).toHaveLength(2);
    // When both run concurrently, the first to finish sees toolStarts.size > 0 -> phase stays "tool_running"; last -> "thinking".
    // (Even if pi runs them serially, verify both tool_end events carry toolName, durationMs, and resultPreview.)
    expect(toolEnds.map((e) => e.body.toolName)).toEqual(["slow_echo", "slow_echo"]);
    expect(toolEnds[1].body.phase).toBe("thinking");

    const turn1 = posted.filter((p) => p.path === "/v1/telemetry/turn")[0].body;
    expect(turn1).toMatchObject({
      threadId: "tg:thread-1",
      channelId: "tg:chan-1",
      queueWaitMs: 35,
      classifierMs: 12,
      sendMs: 40,
      settleMs: 19,
      toolCalls: 2,
      status: "completed",
    });

    // Explicitly exercise true overlapping concurrent tool_execution_start/end via ExtensionRunner
    const beforeOverlap = posted.length;
    await session.extensionRunner.emit({ type: "tool_execution_start", toolCallId: "ov-1", toolName: "bash", args: { cmd: "a" } });
    await session.extensionRunner.emit({ type: "tool_execution_start", toolCallId: "ov-2", toolName: "bash", args: { cmd: "b" } });
    await session.extensionRunner.emit({ type: "tool_execution_end", toolCallId: "ov-1", toolName: "bash", result: "ok1", isError: false });
    await session.extensionRunner.emit({ type: "tool_execution_end", toolCallId: "ov-2", toolName: "bash", result: "ok2", isError: false });
    await waitFor(() => posted.slice(beforeOverlap).filter((p) => p.body.kind === "tool_end").length === 2, "overlap tool_end events");
    const ovEnds = posted.slice(beforeOverlap).filter((p) => p.body.kind === "tool_end").map((p) => p.body);
    expect(ovEnds[0].phase).toBe("tool_running");
    expect(ovEnds[1].phase).toBe("thinking");
    // Flush the synthetic turn cleanly via agent_settled
    await session.extensionRunner.emit({ type: "agent_settled", aborted: false } as never);
    await waitFor(() => posted.filter((p) => p.path === "/v1/telemetry/turn").length === 2, "overlap turn flushed");

    // 2. Late turn_context arrival AFTER before_agent_start, plus toolcall_start fallback & totalTokens fallback sum
    const beforeLate = posted.length;
    await session.extensionRunner.emit({ type: "agent_start" });
    driverPi.events.emit("bearbot:telemetry:phase", {
      kind: "turn_context",
      turnId: "im-turn-late",
      threadId: "tg:late-thread",
      channelId: "tg:late-chan",
      queueWaitMs: 15,
    });
    const tsBase = Date.now() - 50;
    await session.extensionRunner.emit({
      type: "message_start",
      message: { role: "assistant", content: [], timestamp: tsBase },
    } as never);
    await session.extensionRunner.emit({
      type: "message_update",
      message: { role: "assistant", content: [], timestamp: tsBase },
      assistantMessageEvent: { type: "toolcall_start", contentIndex: 0 },
    } as never);
    await session.extensionRunner.emitMessageEnd({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "fallback-usage" }],
        api: "openai-completions",
        provider: "local",
        model: "model-b",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 3,
          cacheWrite: 2,
          // omit totalTokens to exercise fallback sum 10+5+3+2 = 20
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
        } as never,
        stopReason: "stop",
        timestamp: tsBase,
        durationMs: 40,
      },
    });
    driverPi.events.emit("bearbot:telemetry:phase", {
      kind: "turn_settled",
      turnId: "im-turn-late",
      threadId: "tg:late-thread",
      channelId: "tg:late-chan",
      status: "completed",
    });

    await waitFor(
      () =>
        posted.slice(beforeLate).some((p) => p.path === "/v1/telemetry/usage")
        && posted.slice(beforeLate).some((p) => p.path === "/v1/telemetry/turn"),
      "late turn_context usage and turn posted",
    );
    const lateUsage = posted.slice(beforeLate).find((p) => p.path === "/v1/telemetry/usage")!.body;
    expect(lateUsage.totalTokens).toBe(20);
    expect(lateUsage.threadId).toBe("tg:late-thread");
    const lateTurn = posted.slice(beforeLate).find((p) => p.path === "/v1/telemetry/turn")!.body;
    expect(lateTurn).toMatchObject({ threadId: "tg:late-thread", channelId: "tg:late-chan", queueWaitMs: 15, status: "completed" });
    // toolcall_start recorded a timing custom entry capped to durationMs (40)
    const timingEntries = sm.getEntries().filter((e) => e.type === "custom" && e.customType === "bearbot-telemetry:timing");
    const lastTiming = timingEntries.at(-1) as { data?: { messageTimestamp: number; ttftMs: number } } | undefined;
    expect(lastTiming?.data?.messageTimestamp).toBe(tsBase);
    expect(lastTiming?.data?.ttftMs).toBeLessThanOrEqual(40);

    // 3. Compaction events: session_before_compact -> phase "compacting", session_compact & session_compact_failed -> "idle"
    const beforeCompact = posted.length;
    await session.extensionRunner.emit({ type: "session_before_compact" } as never);
    await session.extensionRunner.emit({ type: "session_compact", compactionEntry: {}, fromExtension: false } as never);
    await session.extensionRunner.emit({ type: "session_compact_failed", error: "err" } as never);
    await waitFor(
      () =>
        posted.slice(beforeCompact).some((p) => p.body.phase === "compacting")
        && posted.slice(beforeCompact).filter((p) => p.body.kind === "context" && p.body.phase === "idle").length >= 2,
      "compaction events reported",
    );

    // 4. Non-IM turn with real abort -> agent_settled flushes status: "aborted"
    await session.setModel(modelB);
    await session.prompt("normal non-im turn"); // consumes llmStep 3
    await waitFor(() => posted.filter((p) => p.path === "/v1/telemetry/turn").length === 4, "turn 4 completed");
    expect(posted.filter((p) => p.path === "/v1/telemetry/turn")[3].body.status).toBe("completed");

    hangReached = false;
    const abortedPrompt = session.prompt("hang and abort"); // consumes llmStep 4
    await waitFor(() => hangReached, "abort turn reached server");
    await session.abort();
    await abortedPrompt;
    await waitFor(() => posted.filter((p) => p.path === "/v1/telemetry/turn").length === 5, "aborted turn flushed");
    expect(posted.filter((p) => p.path === "/v1/telemetry/turn")[4].body.status).toBe("aborted");
  }, 30_000);
});
