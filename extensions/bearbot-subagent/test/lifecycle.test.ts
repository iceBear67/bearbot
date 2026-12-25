import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { extractText } from "../../shared/stream-utils.ts";
import {
  SUBAGENT_CONNECT_EVENT,
  type SubagentConnectRequest,
  type SubagentRuntimeApi,
} from "../../shared/subagent-bridge.ts";
import { subagentSessionId } from "../../shared/subagent-session.ts";
import {
  captureTools,
  createBearbotHarness,
  createTestModelRegistry,
  createTestScope,
  createToolCaller,
  listenServer,
  startExtensionSession,
  startJsonHttpServer,
  waitFor,
  writeOpenAISse,
  writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import bearbotSubagent from "../index.ts";
import type { SubagentDefinition } from "../src/definitions.ts";
import { SubagentReporter, type SubagentEvent } from "../src/report.ts";
import { buildResumePrompt, readRunRecord, subagentSessionDir, writeRunRecord, type RunRecord } from "../src/resume.ts";
import { SubagentRun, type SubagentCompletion } from "../src/runner.ts";

const MOCK_ACP_AGENT = fileURLToPath(new URL("./mock-acp-agent.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

const makePiDef = (patch: Partial<SubagentDefinition> = {}): SubagentDefinition => ({
  name: "pi-worker",
  description: "pi worker",
  systemPrompt: "",
  sourcePath: "",
  tools: ["read"],
  denyTools: [],
  inheritTools: false,
  agentsMd: false,
  skills: [],
  thinking: null,
  systemPromptMode: "append",
  inheritProjectContext: false,
  inheritSkills: false,
  defaultContext: "fresh",
  timeoutMs: null,
  transport: "pi",
  acp: null,
  ...patch,
});

describe("piSubagentBackend end-to-end lifecycle", () => {
  test("supports steer() on running session, pendingSteers before init, attachedFiles prompt + resume, empty response error, stop(), and timeoutMs", async () => {
    const root = scope.tempDir("bb-subagent-pi-life-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const sessionDir = subagentSessionDir(agentDir, workspace);

    let mode: "steer-tool" | "pending-steer" | "attached" | "attached-resume" | "empty" | "hang" = "steer-tool";
    let callCount = 0;
    const seenMessages: Array<Array<{ role: string; text: string }>> = [];
    const hanging: Array<() => void> = [];
    let hangReached = false;

    const srv = await startJsonHttpServer((_req, res, body) => {
      callCount += 1;
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> };
      seenMessages.push(parsed.messages.map((m) => ({ role: m.role, text: extractText(m.content) })));
      const now = Math.floor(Date.now() / 1000);

      if (mode === "steer-tool") {
        if (callCount === 1) {
          writeOpenAISse(res, [
            {
              id: "st-1",
              object: "chat.completion.chunk",
              created: now,
              model: "m1",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [{ index: 0, id: "call_wait", type: "function", function: { name: "wait_gate", arguments: "{}" } }],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "st-1",
              object: "chat.completion.chunk",
              created: now,
              model: "m1",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            },
          ]);
          return;
        }
        return writeOpenAITextSse(res, "st-2", "m1", "steered-ok");
      }
      if (mode === "pending-steer") {
        return writeOpenAITextSse(res, `ps-${callCount}`, "m1", `turn-${callCount}-ok`);
      }
      if (mode === "attached") {
        return writeOpenAITextSse(res, "att-1", "m1", "attached-first-done");
      }
      if (mode === "attached-resume") {
        return writeOpenAITextSse(res, "att-2", "m1", "attached-resumed-done");
      }
      if (mode === "empty") {
        return writeOpenAITextSse(res, "emp-1", "m1", "   ");
      }
      hangReached = true;
      hanging.push(() => { if (!res.writableEnded) res.end(); });
    }, scope);
    scope.addCleanup(() => { for (const closeRes of hanging) closeRes(); });

    const registry = await createTestModelRegistry({
      local: { baseUrl: srv.baseUrl, models: ["m1"] },
    });
    const model = registry.find("local", "m1")!;

    let gateReached = false;
    let releaseGate!: () => void;
    const gateTool = {
      name: "wait_gate",
      label: "wait_gate",
      description: "blocks until released",
      parameters: { type: "object", properties: {} },
      async execute() {
        gateReached = true;
        await new Promise<void>((resolve) => { releaseGate = resolve; });
        return { content: [{ type: "text", text: "gate-open" }], details: undefined };
      },
    };

    const runPi = (opts: {
      def?: SubagentDefinition;
      task: string;
      tools?: string[];
      attachedFiles?: string[];
      timeoutMs?: number;
      resumeRecord?: RunRecord;
      prompt?: string;
      sessionManager?: SessionManager;
    }) => {
      let comp: SubagentCompletion | null = null;
      let doneResolve!: () => void;
      const settled = new Promise<void>((resolve) => { doneResolve = resolve; });
      const run = new SubagentRun({
        def: opts.def ?? makePiDef(),
        task: opts.task,
        origin: "telegram:1",
        role: "admin",
        ...(opts.attachedFiles ? { attachedFiles: opts.attachedFiles } : {}),
        ...(opts.resumeRecord ? { resumeRecord: opts.resumeRecord } : {}),
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(opts.sessionManager ? { sessionManager: opts.sessionManager } : {}),
        deps: {
          cwd: workspace,
          agentDir,
          workspaceDir: workspace,
          sessionDir,
          parentTools: [gateTool as never],
          parentToolInfos: [],
          model,
          modelRegistry: registry,
          thinkingLevel: "off",
          parentSessionFile: null,
        },
        reporter: new SubagentReporter("", true),
        onComplete: (c) => { comp = c; },
        onSettled: () => doneResolve(),
        timeoutMs: opts.timeoutMs ?? 15_000,
      });
      run.start(opts.tools ?? ["read"]);
      return { run, settled, completion: () => comp };
    };

    // 1. Live steer() while running a tool call injects steer message before turn 2
    mode = "steer-tool";
    callCount = 0;
    seenMessages.length = 0;
    const h1 = runPi({
      def: makePiDef({ tools: ["wait_gate"], inheritTools: true }),
      task: "执行门控工具",
      tools: ["wait_gate"],
    });
    await waitFor(() => gateReached, "wait_gate entered");
    await expect(h1.run.steer("   ")).rejects.toThrow("steer message 不能为空");
    await h1.run.steer("请改为输出精简结论");
    releaseGate();
    await h1.settled;
    expect(h1.completion()?.status).toBe("completed");
    expect(h1.completion()?.summary).toBe("steered-ok");
    expect(seenMessages).toHaveLength(2);
    expect(seenMessages[1].some((m) => m.text.includes("请改为输出精简结论"))).toBe(true);

    // 2. pendingSteers queued synchronously BEFORE session finishes initializing
    mode = "pending-steer";
    callCount = 0;
    seenMessages.length = 0;
    const h2 = runPi({ task: "初始任务" });
    await h2.run.steer("初始化前入队的引导");
    await h2.settled;
    expect(h2.completion()?.status).toBe("completed");
    expect(seenMessages.flat().some((m) => m.text.includes("初始化前入队的引导"))).toBe(true);

    // 3. attachedFiles written into pi prompt, persisted in record, and resumable via .jsonl
    mode = "attached";
    callCount = 0;
    seenMessages.length = 0;
    const h3 = runPi({ task: "检查文件", attachedFiles: ["src/main.ts", "README.md"] });
    await h3.settled;
    expect(h3.completion()?.status).toBe("completed");
    expect(seenMessages[0].some((m) => m.text.includes("<attached-files>") && m.text.includes("src/main.ts") && m.text.includes("README.md"))).toBe(true);
    const rec3 = readRunRecord(sessionDir, h3.run.runId)!;
    expect(rec3.attachedFiles).toEqual(["src/main.ts", "README.md"]);
    expect(existsSync(rec3.sessionFile)).toBe(true);

    mode = "attached-resume";
    const opened = SessionManager.open(rec3.sessionFile, sessionDir);
    const h3Resumed = runPi({
      task: rec3.task,
      resumeRecord: rec3,
      prompt: buildResumePrompt(rec3, "补充检查测试"),
      sessionManager: opened,
    });
    await h3Resumed.settled;
    expect(h3Resumed.completion()?.status).toBe("completed");
    expect(h3Resumed.completion()?.summary).toBe("attached-resumed-done");
    expect(readRunRecord(sessionDir, h3.run.runId)?.resumeCount).toBe(1);

    // 4. Empty response error
    mode = "empty";
    const h4 = runPi({ task: "空回答" });
    await h4.settled;
    expect(h4.completion()?.status).toBe("failed");
    expect(h4.completion()?.error).toContain("子代理结束时没有文字结果");

    // 5. Manual stop() settles as stopped with no completion notification
    mode = "hang";
    hangReached = false;
    const h5 = runPi({ task: "手动停止测试", timeoutMs: 15_000 });
    await waitFor(() => hangReached, "hang request reached server for stop");
    h5.run.stop("stopped", "手动中止");
    await h5.settled;
    expect(h5.completion()).toBeNull();
    expect(readRunRecord(sessionDir, h5.run.runId)?.status).toBe("stopped");

    // 6. timeoutMs abort settles as timed_out
    mode = "hang";
    hangReached = false;
    const h6 = runPi({ task: "超时测试", timeoutMs: 150 });
    await h6.settled;
    expect(h6.completion()?.status).toBe("timed_out");
    expect(readRunRecord(sessionDir, h6.run.runId)?.status).toBe("timed_out");
  }, 30_000);
});

describe("bearbot-subagent index.ts guards, resume validation, and workflow scope isolation", () => {
  async function setupExtension(options: {
    trial?: boolean;
    maxConcurrent?: number;
    uiIngestSocket?: string;
    beforeStart?: (ctx: { workspace: string; agentDir: string; sessionDir: string }) => void;
  } = {}) {
    const root = scope.tempDir("bb-subagent-idx-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    const mockState = join(root, "mock-state");
    const holdTrace = join(root, "hold-trace.jsonl");
    mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const sessionDir = subagentSessionDir(agentDir, workspace);

    scope.setEnvs({
      PI_CODING_AGENT_DIR: agentDir,
      BEARBOT_WORKSPACE_DIR: workspace,
      BEARBOT_TRIAL: options.trial ? "1" : undefined,
      BEARBOT_UI_INGEST_SOCKET: options.uiIngestSocket,
      BEARBOT_SUBAGENT_MAX_CONCURRENT: options.maxConcurrent !== undefined ? String(options.maxConcurrent) : undefined,
    });

    options.beforeStart?.({ workspace, agentDir, sessionDir });

    writeFileSync(
      join(workspace, ".pi", "agents", "acp-hold.md"),
      [
        "---",
        "name: acp-hold",
        "description: 长耗时 ACP",
        "transport: acp",
        `command: ${process.execPath}`,
        `args: [${JSON.stringify(MOCK_ACP_AGENT)}]`,
        "env:",
        '  MOCK_ACP_HOLD_MS: "10000"',
        `  MOCK_ACP_STATE_DIR: ${JSON.stringify(mockState)}`,
        `  MOCK_ACP_TRACE: ${JSON.stringify(holdTrace)}`,
        "---",
        "ACP",
      ].join("\n"),
    );
    writeFileSync(
      join(workspace, ".pi", "agents", "acp-fast.md"),
      [
        "---",
        "name: acp-fast",
        "description: 快速 ACP",
        "transport: acp",
        `command: ${process.execPath}`,
        `args: [${JSON.stringify(MOCK_ACP_AGENT)}]`,
        "env:",
        `  MOCK_ACP_STATE_DIR: ${JSON.stringify(mockState)}`,
        "---",
        "ACP",
      ].join("\n"),
    );
    writeFileSync(
      join(workspace, ".pi", "agents", "pi-only.md"),
      [
        "---",
        "name: pi-only",
        "description: pi 代理",
        "tools: read",
        "---",
        "pi",
      ].join("\n"),
    );

    const tools = new Map<string, ToolDefinition>();
    let runtimeApi: SubagentRuntimeApi | undefined;
    const harness = createBearbotHarness({
      workspace,
      trial: options.trial,
      isAdmin: () => true,
      classifier: "disabled",
    });
    const scopeConsumer: ExtensionFactory = (pi: ExtensionAPI) => {
      pi.on("session_start", () => {
        const req: SubagentConnectRequest = {
          apiVersion: 1,
          name: "scope-test",
          resolve: (api) => { runtimeApi = api; },
        };
        pi.events.emit(SUBAGENT_CONNECT_EVENT, req);
      });
    };

    const registry = await createTestModelRegistry({
      local: { baseUrl: "http://127.0.0.1:1/v1", models: ["m1"] },
    });
    const model = registry.find("local", "m1")!;

    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        { name: "harness", factory: harness.factory },
        { name: "bearbot-subagent", factory: captureTools(tools, bearbotSubagent) },
        { name: "scope-consumer", factory: scopeConsumer },
      ],
    });
    expect(errors).toEqual([]);
    const { toolCtx, callTool } = createToolCaller({ tools, cwd: workspace, session, model, modelRegistry: registry });
    return {
      root,
      workspace,
      agentDir,
      holdTrace,
      sessionDir,
      session,
      prompts: harness.prompts,
      callTool,
      toolCtx,
      runtimeApi: runtimeApi!,
    };
  }

  test("rejects all mutating subagent tools in trial mode and from inside a subagent session", async () => {
    const trial = await setupExtension({ trial: true });
    await expect(trial.callTool("subagent", { agent: "acp-fast", task: "x" })).rejects.toThrow("试运行中不能派发子代理");
    await expect(trial.callTool("subagent_resume", { runId: "sa-1" })).rejects.toThrow("试运行中不能恢复子代理");
    await expect(trial.callTool("subagent_steer", { runId: "sa-1", message: "hi" })).rejects.toThrow("试运行中不能引导子代理");
    await expect(trial.callTool("subagent_stop", { runId: "sa-1" })).rejects.toThrow("试运行中不能停止子代理");

    const normal = await setupExtension();
    const nestedSid = "subagent-sa-nested";
    await expect(normal.callTool("subagent", { agent: "acp-fast", task: "x" }, nestedSid)).rejects.toThrow("子代理不能再派发子代理");
    await expect(normal.callTool("subagent_resume", { runId: "sa-1" }, nestedSid)).rejects.toThrow("子代理不能再恢复其他子代理");
    await expect(normal.callTool("subagent_steer", { runId: "sa-1", message: "hi" }, nestedSid)).rejects.toThrow("子代理不能引导其他子代理");
    await expect(normal.callTool("subagent_stop", { runId: "sa-1" }, nestedSid)).rejects.toThrow("子代理不能停止其他子代理");
  }, 20_000);

  test("enforces maxConcurrent slot limit and validates subagent_resume error paths", async () => {
    const h = await setupExtension({ maxConcurrent: 1 });

    // Start 1 holding ACP run -> consumes the single concurrency slot
    const started = await h.callTool("subagent", { agent: "acp-hold", task: "占据槽位" });
    const runId = (started.details as { runId: string }).runId;
    await waitFor(() => existsSync(h.holdTrace), "acp-hold started");

    // 2nd concurrent dispatch hits slot limit
    await expect(h.callTool("subagent", { agent: "acp-fast", task: "超出并发" })).rejects.toThrow("同时运行的子代理已达上限 1");

    // Resuming an already running subagent fails
    await expect(h.callTool("subagent_resume", { runId })).rejects.toThrow("正在运行中，不需要恢复");

    // Stop it so slot is released
    await h.callTool("subagent_stop", { runId });
    await waitFor(() => readRunRecord(h.sessionDir, runId)?.status === "stopped", "run stopped and slot released");

    const baseRec = (id: string, patch: Partial<RunRecord>): RunRecord => ({
      runId: id,
      sessionId: subagentSessionId(id),
      sessionFile: join(h.sessionDir, `${id}.jsonl`),
      agent: "pi-only",
      backend: "pi",
      role: "admin",
      task: "任务",
      origin: "telegram:1",
      cwd: h.workspace,
      status: "stopped",
      startedAt: 1000,
      updatedAt: 2000,
      endedAt: 2000,
      turns: 1,
      toolCalls: 0,
      totalTokens: 0,
      resumeCount: 0,
      timeoutMs: 10_000,
      ...patch,
    });

    // 1. Completed run without instruction
    writeRunRecord(h.sessionDir, baseRec("sa-comp-noinst", { status: "completed" }));
    await expect(h.callTool("subagent_resume", { runId: "sa-comp-noinst" })).rejects.toThrow("必须提供非空 instruction");

    // 2. Backend mismatch (record says acp, definition pi-only is pi)
    writeRunRecord(h.sessionDir, baseRec("sa-bad-backend", { backend: "acp" }));
    await expect(h.callTool("subagent_resume", { runId: "sa-bad-backend" })).rejects.toThrow("后端是 acp，但定义 pi-only 现在是 pi");

    // 3. Missing .jsonl file for pi backend
    writeRunRecord(h.sessionDir, baseRec("sa-no-jsonl", { sessionFile: join(h.sessionDir, "does-not-exist.jsonl") }));
    await expect(h.callTool("subagent_resume", { runId: "sa-no-jsonl" })).rejects.toThrow("会话文件不存在");

    // 4. Mismatched sessionId inside .jsonl header
    const badHeaderPath = join(h.sessionDir, "bad-header.jsonl");
    writeFileSync(badHeaderPath, `${JSON.stringify({ type: "session", version: 3, id: "subagent-sa-WRONG", timestamp: new Date().toISOString(), cwd: h.workspace })}\n`);
    writeRunRecord(h.sessionDir, baseRec("sa-bad-sid", { sessionFile: badHeaderPath }));
    await expect(h.callTool("subagent_resume", { runId: "sa-bad-sid" })).rejects.toThrow("会话文件与运行记录不匹配");

    // 5. Missing cwd directory on disk
    const missingCwd = join(h.root, "deleted-cwd");
    writeRunRecord(h.sessionDir, baseRec("sa-missing-cwd", { agent: "acp-fast", backend: "acp", cwd: missingCwd }));
    await expect(h.callTool("subagent_resume", { runId: "sa-missing-cwd" })).rejects.toThrow("原工作目录不存在");
  }, 30_000);

  test("createWorkflowScope enforces cross-workflow ownership guards and stopAll cancels queued waiters", async () => {
    const h = await setupExtension({ maxConcurrent: 1 });
    const scopeA = h.runtimeApi.createScope("wf-A");
    const scopeB = h.runtimeApi.createScope("wf-B");

    const runA = await scopeA.spawn({ agent: "acp-hold", task: "A 的任务", phase: "p1", ctx: h.toolCtx() });
    await waitFor(() => existsSync(h.holdTrace), "wf-A run started");
    expect(scopeA.owns(runA.runId)).toBe(true);
    expect(scopeB.owns(runA.runId)).toBe(false);

    // Cross-workflow steer/stop rejected, and resuming a still-running subagent is rejected
    await expect(scopeB.steer(runA.runId, "hijack")).rejects.toThrow("工作流 wf-B 无权操作非本工作流派发的子代理");
    expect(() => scopeB.stop(runA.runId)).toThrow("工作流 wf-B 无权操作非本工作流派发的子代理");
    await expect(scopeB.resume({ runId: runA.runId, phase: "p2", ctx: h.toolCtx() })).rejects.toThrow("正在运行中，不需要恢复");

    // Queue a waiter in scopeB (blocked on maxConcurrent=1), then cancel it via scopeB.stopAll()
    const queuedB = scopeB.spawn({ agent: "acp-fast", task: "B 等待槽位", phase: "p1", ctx: h.toolCtx() });
    await Promise.resolve();
    scopeB.stopAll("取消 B");
    await expect(queuedB).rejects.toThrow("取消 B");

    // Stop A and verify scopeB can resume A's stopped run by runId
    scopeA.stopAll("结束 A");
    const doneA = await runA.done;
    expect(doneA.status).toBe("stopped");
    const resumedByB = await scopeB.resume({ runId: runA.runId, phase: "p2", ctx: h.toolCtx(), instruction: "继续执行" });
    expect(scopeB.owns(resumedByB.runId)).toBe(true);
    scopeB.stopAll("结束恢复");
    await resumedByB.done;
  }, 30_000);

  test("subagent tool rejects invalid attachedFiles and unmatched extraTools for pi and ACP", async () => {
    const h = await setupExtension();

    const invalidAttached: unknown[] = [
      "src/a.ts",
      [123],
      [""],
      ["   "],
      ["a\nb"],
      ["a\0b"],
    ];
    for (const attachedFiles of invalidAttached) {
      await expect(
        h.callTool("subagent", { agent: "acp-fast", task: "检查文件", attachedFiles }),
      ).rejects.toThrow("attachedFiles 必须是非空字符串数组");
    }

    await expect(
      h.callTool("subagent", { agent: "pi-only", task: "工具检查", extraTools: ["not-a-tool"] }),
    ).rejects.toThrow("没有匹配到父会话工具注册表：not-a-tool");

    await expect(
      h.callTool("subagent", { agent: "acp-fast", task: "宿主工具检查", extraTools: ["mcp:missing"] }),
    ).rejects.toThrow("没有匹配到父会话工具注册表：mcp:missing");
  }, 20_000);

  test("session_start reconciles stale running records to stopped and publishes stopped event, and session_shutdown cleans up active runs and queued waiters", async () => {
    const sockDir = scope.tempDir("bb-subagent-sock-");
    const sockPath = join(sockDir, "ingest.sock");
    const events: SubagentEvent[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/v1/subagents/event") {
          events.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as SubagentEvent);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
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

    const h = await setupExtension({
      maxConcurrent: 1,
      uiIngestSocket: sockPath,
      beforeStart: ({ workspace, sessionDir }) => {
        writeRunRecord(sessionDir, {
          runId: "sa-stale-boot",
          sessionId: subagentSessionId("sa-stale-boot"),
          sessionFile: join(sessionDir, "stale.jsonl"),
          agent: "acp-fast",
          backend: "acp",
          role: "admin",
          task: "上次进程残留任务",
          origin: "telegram:1",
          cwd: workspace,
          status: "running",
          startedAt: 1000,
          updatedAt: 2000,
          turns: 1,
          toolCalls: 0,
          totalTokens: 0,
          resumeCount: 0,
          timeoutMs: 10_000,
        });
      },
    });

    // session_start reconciled the stale record on disk and published a stopped event
    expect(readRunRecord(h.sessionDir, "sa-stale-boot")?.status).toBe("stopped");
    await waitFor(
      () => events.some((e) => e.runId === "sa-stale-boot" && e.kind === "stopped"),
      "stale reconcile stopped event published",
    );

    // Start an active run and queue a waiter, then emit session_shutdown
    const wfScope = h.runtimeApi.createScope("wf-shutdown");
    const activeHandle = await wfScope.spawn({ agent: "acp-hold", task: "等待关闭", phase: "p1", ctx: h.toolCtx() });
    await waitFor(() => existsSync(h.holdTrace), "acp-hold started before shutdown");
    const queuedWaiter = wfScope.spawn({ agent: "acp-fast", task: "排队等待", phase: "p1", ctx: h.toolCtx() });
    await Promise.resolve();

    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });

    await expect(queuedWaiter).rejects.toThrow("会话关闭，取消等待中的子代理");
    const finished = await activeHandle.done;
    expect(finished.status).toBe("stopped");
    expect(readRunRecord(h.sessionDir, activeHandle.runId)?.status).toBe("stopped");
    expect(h.prompts).toEqual([]);
  }, 30_000);
});
