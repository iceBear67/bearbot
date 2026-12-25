import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { submitWorkflow, type WorkflowSubmitHandle, type WorkflowSubmitRequest } from "../../../sdk/index.ts";
import bearbotIm from "../../bearbot-im/index.ts";
import bearbotSubagent from "../../bearbot-subagent/index.ts";
import { resolveUIIngestSocket } from "../../shared/daemon-socket.ts";
import {
  captureTools,
  createBearbotHarness,
  createTestScope,
  createToolCaller,
  listenServer,
  startExtensionSession,
  waitFor,
} from "../../shared/test-helpers.ts";
import bearbotWorkflow from "../index.ts";
import type { WorkflowEvent } from "../src/report.ts";
import { MAX_SCRIPT_BYTES, validateWorkflowScript } from "../src/sandbox.ts";
import {
  listWorkflowRecords,
  readWorkflowRecord,
  workflowStoreDir,
  writeWorkflowRecord,
  type WorkflowRecord,
} from "../src/store.ts";

const ACP_WORKER = fileURLToPath(new URL("./test-acp-worker.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

async function createHarness(options: { uiIngestSocket?: string; maxWorkflows?: number } = {}) {
  const root = scope.tempDir("bb-wf-edge-", true);
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  writeFileSync(
    join(workspace, ".pi", "agents", "worker.md"),
    [
      "---",
      "name: worker",
      "description: 测试 ACP 子代理",
      "transport: acp",
      `command: ${process.execPath}`,
      "args:",
      `  - ${ACP_WORKER}`,
      "---",
      "你是测试子代理。",
    ].join("\n"),
    "utf8",
  );

  scope.setEnvs({
    PI_CODING_AGENT_DIR: agentDir,
    BEARBOT_WORKSPACE_DIR: workspace,
    BEARBOT_TRIAL: undefined,
    BEARBOT_WORKFLOW_MAX_RUNS: options.maxWorkflows === undefined ? undefined : String(options.maxWorkflows),
    BEARBOT_UI_INGEST_SOCKET: options.uiIngestSocket,
  });

  const tools = new Map<string, ToolDefinition>();
  let callerPi!: ExtensionAPI;
  const harness = createBearbotHarness({ workspace });

  const { session, errors } = await startExtensionSession({
    cwd: workspace,
    agentDir,
    scope,
    extensionFactories: [
      { name: "bearbot-harness", factory: harness.factory },
      { name: "bearbot-subagent", factory: captureTools(tools, bearbotSubagent) },
      { name: "bearbot-workflow", factory: captureTools(tools, bearbotWorkflow) },
      { name: "caller", factory: (pi) => { callerPi = pi; } },
    ],
  });
  expect(errors).toEqual([]);
  scope.addCleanup(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });

  const { callTool } = createToolCaller({ tools, cwd: workspace, session });
  return {
    root,
    workspace,
    agentDir,
    storeDir: workflowStoreDir(agentDir, workspace),
    callTool,
    submit: (req: WorkflowSubmitRequest): Promise<WorkflowSubmitHandle> => submitWorkflow(callerPi, req),
  };
}

describe("QuickJS sandbox resource limits and error contracts", () => {
  test("rejects scripts exceeding MAX_SCRIPT_BYTES (64 KiB)", async () => {
    const oversized = `return "${"a".repeat(MAX_SCRIPT_BYTES)}";`;
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_SCRIPT_BYTES);
    await expect(validateWorkflowScript(oversized)).rejects.toThrow(`超过上限 ${MAX_SCRIPT_BYTES} 字节`);
  }, 15_000);

  test("enforces 32 MiB memoryLimit OOM, 256 KiB maxStackSize recursion overflow, non-function phase callback, stale phase handle, and non-Error throws, leaving subsequent VMs healthy", async () => {
    const h = await createHarness();

    // 1. 32 MiB OOM
    const oom = await (await h.submit({
      name: "oom-test",
      script: `
        const chunks = [];
        while (true) { chunks.push("x".repeat(1024 * 1024)); }
      `,
    })).done;
    expect(oom.status).toBe("failed");
    expect(oom.error).toMatch(/out of memory|memory/i);

    // 2. 256 KiB stack overflow
    const stack = await (await h.submit({
      name: "stack-overflow",
      script: `
        function recurse(n) { return recurse(n + 1) + 1; }
        return recurse(0);
      `,
    })).done;
    expect(stack.status).toBe("failed");
    expect(stack.error).toMatch(/stack|recursion/i);

    // 3. Subsequent clean VM run succeeds right after OOM and stack overflow
    const healthy = await (await h.submit({
      name: "healthy-after-crash",
      script: `return { ok: 2 + 2 };`,
    })).done;
    expect(healthy.status).toBe("completed");
    expect(healthy.result).toEqual({ ok: 4 });

    // 4. Non-function phase callback rejected
    const badCb = await (await h.submit({
      name: "non-fn-phase",
      script: `return await wf.phase("bad", 123);`,
    })).done;
    expect(badCb.status).toBe("failed");
    expect(badCb.error).toContain("wf.phase 需要提供异步回调函数");

    // 5. Stale phase handle called outside phase rejected
    const stale = await (await h.submit({
      name: "stale-phase-handle",
      script: `
        let leaked;
        await wf.phase("p1", async (p) => { leaked = p; return "ok"; });
        let logErr = "";
        try { leaked.log("late"); } catch (e) { logErr = String(e); }
        let spawnErr = "";
        try { await leaked.spawn({ agent: "worker", task: "[ECHO:no]" }); } catch (e) { spawnErr = String(e); }
        return { logErr, spawnErr };
      `,
    })).done;
    expect(stale.status).toBe("completed");
    const staleRes = stale.result as { logErr: string; spawnErr: string };
    expect(staleRes.logErr).toMatch(/已结束，不能在阶段外调用其方法|ephemeral function handle was disposed/);
    expect(staleRes.spawnErr).toMatch(/已结束，不能在阶段外调用其方法|ephemeral function handle was disposed/);

    // 6. Non-Error thrown values (string & plain object)
    const throwStr = await (await h.submit({ name: "throw-str", script: `throw "plain-string-error";` })).done;
    expect(throwStr.status).toBe("failed");
    expect(throwStr.error).toContain("plain-string-error");

    const throwObj = await (await h.submit({ name: "throw-obj", script: `throw { code: 42, detail: "obj-err" };` })).done;
    expect(throwObj.status).toBe("failed");
    expect(throwObj.error).toContain("42");
    expect(throwObj.error).toContain("obj-err");

    // 7. Non-serializable returns (circular object and oversized > 256 KiB output)
    const circular = await (await h.submit({
      name: "circular-ret",
      script: `const a = {}; a.self = a; return a;`,
    })).done;
    expect(circular.status).toBe("failed");
    expect(circular.error).toContain("必须可 JSON 序列化");

    const hugeRet = await (await h.submit({
      name: "huge-ret",
      script: `return { blob: "z".repeat(300 * 1024) };`,
    })).done;
    expect(hugeRet.status).toBe("failed");
    expect(hugeRet.error).toContain("超过上限");
  }, 30_000);
});

describe("Workflow engine timeouts, batching, steering, orphans, duplicate phases, artifacts, and reporter", () => {
  test("enforces workflow-level timeoutMs and phase-level timeoutMs / maxSubagents", async () => {
    const h = await createHarness();

    // Workflow-level timeoutMs -> status: "timed_out"
    const wfTimed = await (await h.submit({
      name: "wf-timeout",
      timeoutMs: 120,
      script: `await wf.sleep(5000); return "late";`,
    })).done;
    expect(wfTimed.status).toBe("timed_out");
    expect(wfTimed.error).toContain("120ms");

    // Phase-level timeoutMs -> phase record status "timed_out", workflow fails
    const phaseTimed = await (await h.submit({
      name: "phase-timeout",
      script: `
        return await wf.phase("slow", { timeoutMs: 120 }, async (p) => {
          return await p.spawn({ agent: "worker", task: "[DELAY:5000][ECHO:never]" });
        });
      `,
    })).done;
    expect(phaseTimed.status).toBe("failed");
    const phaseTimedRec = readWorkflowRecord(h.storeDir, phaseTimed.workflowId)!;
    expect(phaseTimedRec.phases[0].status).toBe("timed_out");

    // Phase-level maxSubagents enforcement
    const phaseQuota = await (await h.submit({
      name: "phase-quota",
      script: `
        return await wf.phase("capped", { maxSubagents: 1 }, async (p) => {
          await p.spawn({ agent: "worker", task: "[ECHO:first]" });
          await p.spawn({ agent: "worker", task: "[ECHO:second]" });
          return "unreachable";
        });
      `,
    })).done;
    expect(phaseQuota.status).toBe("failed");
    expect(phaseQuota.error).toContain("阶段 capped 派发的子代理数量已达上限 1");
  }, 30_000);

  test("p.spawnAll failFast cancels siblings, failFast=false lets siblings settle, orphan p.start auto-stops, and handle.steer works", async () => {
    const h = await createHarness();

    // 1. spawnAll failFast: true aborts slow sibling quickly on first failure
    const startFast = Date.now();
    const ff = await (await h.submit({
      name: "spawnall-failfast",
      script: `
        return await wf.phase("batch", async (p) => {
          return await p.spawnAll([
            { agent: "worker", label: "fail-fast", task: "[DELAY:20][ALWAYS_FAIL]" },
            { agent: "worker", label: "slow-sib", task: "[DELAY:8000][ECHO:slow]" },
            { agent: "worker", label: "queued-sib", task: "[ECHO:queued]" },
          ], { concurrency: 2, failFast: true });
        });
      `,
    })).done;
    expect(ff.status).toBe("failed");
    expect(Date.now() - startFast).toBeLessThan(4_000);

    // 2. spawnAll failFast: false waits for non-failing sibling to finish before rejecting
    const nonFf = await (await h.submit({
      name: "spawnall-nonfailfast",
      script: `
        return await wf.phase("batch", async (p) => {
          return await p.spawnAll([
            { agent: "worker", label: "fail", task: "[DELAY:20][ALWAYS_FAIL]" },
            { agent: "worker", label: "ok-sib", task: "[DELAY:120][ECHO:sibling-ok]" },
          ], { concurrency: 2, failFast: false });
        });
      `,
    })).done;
    expect(nonFf.status).toBe("failed");
    const nonFfRec = readWorkflowRecord(h.storeDir, nonFf.workflowId)!;
    expect(nonFfRec.phases[0].subagents.some((s) => s.label === "ok-sib" && s.status === "completed")).toBe(true);

    // 3. Orphan p.start() auto-stopped on phase return with warn log
    const orphan = await (await h.submit({
      name: "orphan-start",
      script: `
        return await wf.phase("leak", async (p) => {
          const handle = await p.start({ agent: "worker", task: "[DELAY:8000][ECHO:orphan]" });
          return { startedId: handle.runId };
        });
      `,
    })).done;
    expect(orphan.status).toBe("completed");
    const orphanRec = readWorkflowRecord(h.storeDir, orphan.workflowId)!;
    expect(orphanRec.logs.some((l) => l.level === "warn" && l.message.includes("仍有未等待的子代理") && l.message.includes("已自动停止"))).toBe(true);

    // 4. handle.steer() inside a phase
    const steered = await (await h.submit({
      name: "steer-in-phase",
      script: `
        return await wf.phase("steer-p", async (p) => {
          const handle = await p.start({ agent: "worker", task: "[SIGNAL_MEMORY_READY][DELAY:5000][ECHO:initial]" });
          while (!p.memory.read().includes("prompt-ready")) {
            await wf.sleep(20);
          }
          await handle.steer("change-direction-now");
          const res = await handle.wait();
          return { summary: res.summary.trim() };
        });
      `,
    })).done;
    expect(steered.status).toBe("completed");
    expect(steered.result).toEqual({ summary: "STEERED:change-direction-now" });
  }, 30_000);

  test("handles duplicate phase names (name#2), fromPhase replay, corrupt checkpoints, path-traversal IDs, and resume guards", async () => {
    const h = await createHarness();

    // Duplicate phase names: "step" and "step#2"
    const dup = await (await h.submit({
      name: "dup-phases",
      script: `
        const a = await wf.phase("step", async () => "first");
        const b = await wf.phase("step", async () => "second");
        return { a, b };
      `,
    })).done;
    expect(dup.status).toBe("completed");
    expect(dup.result).toEqual({ a: "first", b: "second" });
    const dupRec = readWorkflowRecord(h.storeDir, dup.workflowId)!;
    expect(dupRec.phases.map((p) => p.key)).toEqual(["step", "step#2"]);

    // Resuming completed workflow fails
    await expect(h.callTool("workflow_resume", { workflowId: dup.workflowId })).rejects.toThrow("已完成，无需恢复");

    // Resuming currently running workflow fails
    const slow = await h.submit({ name: "running-now", script: `await wf.sleep(5000); return 1;` });
    await expect(h.callTool("workflow_resume", { workflowId: slow.workflowId })).rejects.toThrow("正在运行中，不需要恢复");
    slow.cancel();
    await slow.done;

    // Corrupt JSON file on disk is safely skipped by readWorkflowRecord & listWorkflowRecords
    writeFileSync(join(h.storeDir, "wf-corrupt.json"), "{not-valid-json");
    expect(readWorkflowRecord(h.storeDir, "wf-corrupt")).toBeNull();
    const listed = listWorkflowRecords(h.storeDir);
    expect(listed.some((r) => r.workflowId === dup.workflowId)).toBe(true);
    expect(listed.some((r) => r.workflowId === "wf-corrupt")).toBe(false);

    // Path-traversal workflowId rejected
    expect(readWorkflowRecord(h.storeDir, "../escape")).toBeNull();
    expect(readWorkflowRecord(h.storeDir, "a/b")).toBeNull();
    expect(() => writeWorkflowRecord(h.storeDir, { ...dupRec, workflowId: "../evil" } as WorkflowRecord)).toThrow("非法 workflowId");
  }, 30_000);

  test("wf.readArtifact pagination, bounds validation, symlink escape rejection, wf.parseJson, wf.sleep bounds, and WorkflowReporter Unix socket events", async () => {
    const sockDir = scope.tempDir("bb-wf-rep-");
    const sockPath = join(sockDir, "agent.sock");
    const events: WorkflowEvent[] = [];
    const srv = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/v1/workflows/event") {
          events.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as WorkflowEvent);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await listenServer(srv, sockPath);
    scope.addCleanup(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections();
        }),
    );

    const h = await createHarness({ uiIngestSocket: sockPath });

    // Run workflow exercising wf.parseJson, readArtifact pagination, bounds, sleep bounds, and reporter events
    const wfRes = await (await h.submit({
      name: "artifact-and-sleep",
      script: `
        const parseEmptyErr = (() => { try { wf.parseJson("   "); return ""; } catch (e) { return String(e); } })();
        const parseDirect = wf.parseJson('{"a":1}');
        const parseFence = wf.parseJson("\`\`\`JSON\\n[1, 2, 3]\\n\`\`\`");
        const parsePrefixObj = wf.parseJson('prefix text {"nested": true} suffix');
        const parsePrefixArr = wf.parseJson('prefix ["x","y"] suffix');
        const parseInvalidErr = (() => { try { wf.parseJson("not json at all"); return ""; } catch (e) { return String(e); } })();

        const out = await wf.phase("read-checks", async (p) => {
          p.log("checking artifact pagination", { step: 1 });
          const r = await p.spawn({ agent: "worker", task: "[ECHO:artifact-payload]" });
          const page1 = await wf.readArtifact(r.artifactPath, { offset: 0, maxBytes: 16 });
          const page2 = await wf.readArtifact(r.artifactPath, { offset: 16, maxBytes: 16 });
          const clamped = await wf.readArtifact(r.artifactPath, { offset: 0, maxBytes: 999999 });
          const pastEnd = await wf.readArtifact(r.artifactPath, { offset: 999999, maxBytes: 16 });

          let negOffsetErr = "";
          try { await wf.readArtifact(r.artifactPath, { offset: -1 }); } catch (e) { negOffsetErr = String(e); }
          let zeroMaxErr = "";
          try { await wf.readArtifact(r.artifactPath, { maxBytes: 0 }); } catch (e) { zeroMaxErr = String(e); }
          let badSleepNeg = "";
          try { await wf.sleep(-5); } catch (e) { badSleepNeg = String(e); }
          let badSleepHuge = "";
          try { await wf.sleep(60001); } catch (e) { badSleepHuge = String(e); }

          return {
            artifactPath: r.artifactPath,
            page1,
            page2,
            clampedHasPayload: clamped.content.includes("DONE:artifact-payload"),
            pastEnd,
            negOffsetErr,
            zeroMaxErr,
            badSleepNeg,
            badSleepHuge,
          };
        });
        return {
          ...out,
          parseEmptyErr,
          parseDirect,
          parseFence,
          parsePrefixObj,
          parsePrefixArr,
          parseInvalidErr,
        };
      `,
    })).done;

    expect(wfRes.status).toBe("completed");
    const data = wfRes.result as {
      artifactPath: string;
      page1: { content: string; truncated: boolean };
      page2: { content: string; truncated: boolean };
      clampedHasPayload: boolean;
      pastEnd: { content: string; truncated: boolean };
      negOffsetErr: string;
      zeroMaxErr: string;
      badSleepNeg: string;
      badSleepHuge: string;
      parseEmptyErr: string;
      parseDirect: unknown;
      parseFence: unknown;
      parsePrefixObj: unknown;
      parsePrefixArr: unknown;
      parseInvalidErr: string;
    };
    expect(data.parseEmptyErr).toContain("收到空文本");
    expect(data.parseDirect).toEqual({ a: 1 });
    expect(data.parseFence).toEqual([1, 2, 3]);
    expect(data.parsePrefixObj).toEqual({ nested: true });
    expect(data.parsePrefixArr).toEqual(["x", "y"]);
    expect(data.parseInvalidErr).toContain("无法从文本中提取合法 JSON");
    expect(data.page1.truncated).toBe(true);
    expect(data.page1.content.length).toBeGreaterThan(0);
    expect(data.page1.content).toContain("# 子代理");
    expect(data.page2.content.length).toBeGreaterThan(0);
    expect(data.page2.content).not.toBe(data.page1.content);
    expect(data.clampedHasPayload).toBe(true);
    expect(data.pastEnd).toEqual({ content: "", truncated: false });
    expect(data.negOffsetErr).toContain("非负整数");
    expect(data.zeroMaxErr).toContain("正整数");
    expect(data.badSleepNeg).toContain("0 到 60000");
    expect(data.badSleepHuge).toContain("0 到 60000");

    // Verify WorkflowReporter posted full event sequence to /v1/workflows/event
    await waitFor(
      () => events.some((e) => e.workflowId === wfRes.workflowId && e.kind === "completed"),
      "WorkflowReporter completed event received on Unix socket",
    );
    const wfEvents = events.filter((e) => e.workflowId === wfRes.workflowId);
    const kinds = wfEvents.map((e) => e.kind);
    expect(kinds).toContain("started");
    expect(kinds).toContain("phase_started");
    expect(kinds).toContain("subagent_linked");
    expect(kinds).toContain("log");
    expect(kinds).toContain("phase_completed");
    expect(kinds).toContain("completed");

    // Symlink escape test: replace an allowed artifact with a symlink pointing outside workspace, then resume and attempt readArtifact!
    const outsideSecret = join(h.root, "outside-secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE");
    const symRun = await (await h.submit({
      name: "symlink-escape-seed",
      script: `
        const a = await wf.phase("seed", async (p) => {
          const r = await p.spawn({ agent: "worker", task: "[ECHO:seed]" });
          return { artifactPath: r.artifactPath };
        });
        await wf.phase("fail-here", async () => { throw new Error("pause before symlink check"); });
        return a;
      `,
    })).done;
    expect(symRun.status).toBe("failed");
    const symRec = readWorkflowRecord(h.storeDir, symRun.workflowId)!;
    const allowedRel = symRec.phases[0].subagents[0].artifactPath!;
    const allowedAbs = join(h.workspace, allowedRel);
    expect(existsSync(allowedAbs)).toBe(true);
    unlinkSync(allowedAbs);
    symlinkSync(outsideSecret, allowedAbs);

    await h.callTool("workflow_resume", {
      workflowId: symRun.workflowId,
      script: `
        const a = await wf.phase("seed", async () => { throw new Error("should skip"); });
        return await wf.phase("fail-here", async () => {
          return await wf.readArtifact(a.artifactPath);
        });
      `,
    });
    const escapedRec = await waitFor(() => {
      const r = readWorkflowRecord(h.storeDir, symRun.workflowId);
      return r && r.resumeCount === 1 && r.status !== "running" ? r : null;
    }, "resumed symlink escape workflow settled");
    expect(escapedRec.status).toBe("failed");
    expect(escapedRec.error).toContain("非法产物路径");
    expect(escapedRec.error).not.toContain("TOP_SECRET_OUTSIDE");
  }, 30_000);

  test("real bearbot-im deletes BEARBOT_UI_INGEST_SOCKET on load while bearbot-subagent and bearbot-workflow still deliver events via the global bridge symbol", async () => {
    const bridgeKey = Symbol.for("bearbot-im.bridge");
    const globalStore = globalThis as unknown as Record<symbol, { close?: () => void } | undefined>;
    const prevBridge = globalStore[bridgeKey];
    delete globalStore[bridgeKey];
    scope.addCleanup(() => {
      try { globalStore[bridgeKey]?.close?.(); } catch { /* ignore */ }
      if (prevBridge === undefined) delete globalStore[bridgeKey];
      else globalStore[bridgeKey] = prevBridge;
    });

    const root = scope.tempDir("bb-combined-ingest-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    const runDir = join(root, "run");
    mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(workspace, ".pi", "agents", "worker.md"),
      [
        "---",
        "name: worker",
        "description: 联合集成测试 ACP 子代理",
        "transport: acp",
        `command: ${process.execPath}`,
        "args:",
        `  - ${ACP_WORKER}`,
        "---",
        "你是测试子代理。",
      ].join("\n"),
      "utf8",
    );

    const uiIngestSock = join(runDir, "ingest.sock");
    const subagentEvents: Array<{ runId?: string; kind?: string }> = [];
    const workflowEvents: Array<{ workflowId?: string; kind?: string }> = [];
    const ingestServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (req.method === "POST" && req.url === "/v1/subagents/event") subagentEvents.push(parsed);
        if (req.method === "POST" && req.url === "/v1/workflows/event") workflowEvents.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await listenServer(ingestServer, uiIngestSock);
    scope.addCleanup(
      () =>
        new Promise<void>((resolve) => {
          ingestServer.close(() => resolve());
          ingestServer.closeAllConnections();
        }),
    );

    scope.setEnvs({
      PI_CODING_AGENT_DIR: agentDir,
      BEARBOT_WORKSPACE_DIR: workspace,
      BEARBOT_AGENT_SOCKET: join(runDir, "agent.sock"),
      BEARBOT_GATEWAY_SOCKET: join(runDir, "gateway.sock"),
      BEARBOT_UI_INGEST_SOCKET: uiIngestSock,
      BEARBOT_CLASSIFIER_MODEL: "testprovider/classifier",
      BEARBOT_CLASSIFIER_TIMEOUT: "5000",
      BEARBOT_CLASSIFIER_RULES_MAX_BYTES: "4096",
      BEARBOT_OBSERVE_LIMIT: "10",
      BEARBOT_QUEUED_SUMMARY_AFTER: "5",
      BEARBOT_HOLD_WARN_AFTER: "5000",
      BEARBOT_ERROR_NOTICE: "error",
      BEARBOT_TRIAL: undefined,
    });

    let callerPi!: ExtensionAPI;
    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        { name: "bearbot-im", factory: bearbotIm },
        { name: "bearbot-subagent", factory: bearbotSubagent },
        { name: "bearbot-workflow", factory: bearbotWorkflow },
        { name: "caller", factory: (pi) => { callerPi = pi; } },
      ],
    });
    expect(errors).toEqual([]);
    scope.addCleanup(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    });

    // bearbot-im deleted all socket env vars during load, yet resolveUIIngestSocket() still resolves via the real bridge symbol
    expect(process.env.BEARBOT_UI_INGEST_SOCKET).toBeUndefined();
    expect(process.env.BEARBOT_AGENT_SOCKET).toBeUndefined();
    expect(process.env.BEARBOT_GATEWAY_SOCKET).toBeUndefined();
    expect(resolveUIIngestSocket()).toBe(uiIngestSock);

    const handle = await submitWorkflow(callerPi, {
      name: "combined-ui-ingest",
      script: `
        return await wf.phase("run", async (p) => {
          const r = await p.spawn({ agent: "worker", task: "[ECHO:bridge-ok]" });
          return { runId: r.runId, summary: r.summary.trim() };
        });
      `,
    });
    const done = await handle.done;
    expect(done.status).toBe("completed");
    const runId = (done.result as { runId: string; summary: string }).runId;
    expect((done.result as { summary: string }).summary).toBe("DONE:bridge-ok");

    await waitFor(
      () =>
        workflowEvents.some((e) => e.workflowId === handle.workflowId && e.kind === "completed") &&
        subagentEvents.some((e) => e.runId === runId && e.kind === "completed"),
      "both bearbot-workflow and bearbot-subagent delivered events over real ingest.sock after env cleanup",
    );
  }, 30_000);
});
