import { mkdirSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import bearbotSubagent from "../../bearbot-subagent/index.ts";
import { readRunRecord, subagentSessionDir } from "../../bearbot-subagent/src/resume.ts";
import bearbotWorkflow from "../../bearbot-workflow/index.ts";
import { readWorkflowRecord, workflowStoreDir } from "../../bearbot-workflow/src/store.ts";
import { BEARBOT_BEFORE_APPLY_EVENT, type BeforeApplyEvent } from "../../shared/apply-guard.ts";
import {
  captureTools,
  createTestScope,
  createToolCaller,
  listenServer,
  startExtensionSession,
  waitFor,
} from "../../shared/test-helpers.ts";
import type { ApplyResult, StatusInfo } from "../src/agent-client.ts";
import { BEARBOT_CLASSIFIER_CONNECT_EVENT, Bridge, CONNECT_EVENT, readConfig } from "../src/bridge.ts";
import { registerTools } from "../src/tools.ts";
import { agentEnv, EXTENSION_DIR, wire } from "./helpers.ts";

const ACP_WORKER = fileURLToPath(new URL("../../bearbot-workflow/test/test-acp-worker.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

async function setupApplyGuardHarness(extraFactory?: (pi: ExtensionAPI) => void) {
  const root = scope.tempDir("bb-apply-guard-", true);
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(workspace, "AGENTS.md"), "# 记忆\n");
  writeFileSync(
    join(workspace, ".pi", "agents", "worker.md"),
    [
      "---",
      "name: worker",
      "description: 测试用 ACP 子代理",
      "transport: acp",
      `command: ${process.execPath}`,
      "args:",
      `  - ${ACP_WORKER}`,
      "---",
      "你是测试子代理。",
    ].join("\n"),
    "utf8",
  );

  const gatewaySock = join(root, "gateway.sock");
  const agentSock = join(root, "agent.sock");
  const agentCalls: Array<{ method: string; url: string; body: unknown }> = [];
  const applyResult: ApplyResult = { accepted: true, snapshot: "apply/1" };
  const statusInfo: StatusInfo = {
    state: "running",
    reason: null,
    pid: 4321,
    startedAt: "2026-10-26T14:00:00+08:00",
    restarts: 0,
    crashesInWindow: 0,
    probationUntil: null,
    sessionId: "sess-guard",
    runningSnapshot: "init",
    lastGood: "init",
    pendingApply: null,
    incident: null,
    maintenance: null,
    rollback: null,
    console: false,
  };

  scope.setEnvs({
    PI_CODING_AGENT_DIR: agentDir,
    BEARBOT_WORKSPACE_DIR: workspace,
    BEARBOT_AGENT_SOCKET: agentSock,
    BEARBOT_TRIAL: undefined,
  });

  const gwSockets = new Set<Socket>();
  const gwServer = createNetServer((conn) => {
    gwSockets.add(conn);
    conn.on("close", () => gwSockets.delete(conn));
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
        const req = JSON.parse(line) as { id?: number; method: string };
        const reply = (result: unknown) => conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        if (req.method === "hello") {
          reply({
            bindings: [
              { channel: "telegram:-100", name: "测试群", platform: "telegram", trigger: "mention", prefix: null, replyMode: "final", interrupt: "queue" },
            ],
            admins: ["telegram:1"],
            classifier: { enabled: true, rules: [] },
            self: { telegram: "bearbot" },
          });
        } else {
          reply({});
        }
      }
    });
  });
  await new Promise<void>((resolveListen) => gwServer.listen(gatewaySock, resolveListen));
  scope.addCleanup(async () => {
    for (const s of gwSockets) s.destroy();
    await new Promise<void>((resolveClose) => gwServer.close(() => resolveClose()));
  });

  const openEventStreams: ServerResponse[] = [];
  const agentServer = createHttpServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/v1/bridge/events") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      openEventStreams.push(res);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw === "" ? undefined : JSON.parse(raw);
      agentCalls.push({ method: req.method ?? "", url, body });
      const json = (payload: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (url === "/v1/bridge/ready") return json({});
      if (url === "/v1/status") return json(statusInfo);
      if (url === "/v1/apply") return json(applyResult);
      if (url === "/v1/subagents/event" || url === "/v1/workflows/event") return json({ ok: true });
      res.writeHead(404);
      res.end("{}");
    });
  });
  await listenServer(agentServer, agentSock);
  scope.addCleanup(async () => {
    for (const stream of openEventStreams) if (!stream.writableEnded) stream.end();
    await new Promise<void>((resolveClose) => {
      agentServer.close(() => resolveClose());
      agentServer.closeAllConnections();
    });
  });

  const bridge = new Bridge(
    readConfig(
      agentEnv(root, workspace, {
        BEARBOT_GATEWAY_SOCKET: gatewaySock,
        BEARBOT_AGENT_SOCKET: agentSock,
        BEARBOT_HOLD_WARN_AFTER: "600000",
      }),
      EXTENSION_DIR,
    ),
  );
  scope.addCleanup(() => bridge.close());

  const gen = bridge.attach();
  const tools = new Map<string, ToolDefinition>();
  const { session, errors } = await startExtensionSession({
    cwd: workspace,
    agentDir,
    scope,
    extensionFactories: [
      {
        name: "bearbot-im-apply-guard",
        factory: captureTools(tools, (pi) => {
          pi.events.on(CONNECT_EVENT, (data) => bridge.connectExtension(gen, data));
          pi.events.on(BEARBOT_CLASSIFIER_CONNECT_EVENT, (data) => bridge.connectClassifier(gen, data));
          pi.on("session_start", (_e, ctx) => bridge.onSessionStart(gen, pi, ctx));
          pi.on("session_shutdown", (e) => bridge.onSessionShutdown(gen, e));
          registerTools(pi, bridge);
        }),
      },
      { name: "bearbot-subagent", factory: captureTools(tools, bearbotSubagent) },
      { name: "bearbot-workflow", factory: captureTools(tools, bearbotWorkflow) },
      ...(extraFactory ? [{ name: "extra-listener", factory: extraFactory }] : []),
    ],
  });
  expect(errors).toEqual([]);
  await waitFor(() => bridge.gateway.connected && agentCalls.some((c) => c.url === "/v1/bridge/ready"), "bridge ready");

  // 触发一个真实的 admin 回合状态，供 bearbot_apply、bearbot-subagent 与 bearbot-workflow 使用。
  (bridge.dispatcher as unknown as { current: unknown }).current = {
    id: "turn-guard-1",
    kind: "message",
    systemKind: null,
    origin: "telegram:-100",
    role: "admin",
    senders: [{ id: "telegram:1", name: "Admin", role: "admin", isBot: false }],
    messages: [wire({ sender: { id: "telegram:1", name: "Admin", role: "admin", isBot: false } })],
    seqs: [1],
    mainText: "apply",
    startedAt: "2026-10-26T14:00:00+08:00",
    phase: "running",
    listenersStarted: false,
    replyMode: "final",
    lastAssistant: null,
    lastAssistantReplied: false,
    classifier: null,
    eachChain: Promise.resolve(),
    typingTimer: null,
    typingFailed: false,
    watchdog: null,
    idleTicks: 0,
    channelId: "telegram:-100",
    queueWaitMs: 0,
    sendMs: 0,
  };

  scope.addCleanup(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });

  const { callTool } = createToolCaller({ tools, cwd: workspace, session });
  const applyCalls = () => agentCalls.filter((c) => c.url === "/v1/apply");
  return { workspace, agentDir, bridge, callTool, applyCalls };
}

describe("bearbot_apply force guard via bearbot:before-apply event", () => {
  test("rejects apply when a standalone subagent is running unless force is true or subagent settles", async () => {
    const h = await setupApplyGuardHarness();
    const spawned = await h.callTool("subagent", { agent: "worker", task: "[DELAY:30000] 后台任务" });
    const runId = (spawned.details as { runId: string }).runId;

    await expect(h.callTool("bearbot_apply", { summary: "add ext" })).rejects.toThrow(/bearbot_apply 已被拒绝/);
    try {
      await h.callTool("bearbot_apply", { summary: "add ext", force: false });
      expect.unreachable("expected bearbot_apply to reject");
    } catch (error) {
      const msg = (error as Error).message;
      expect(msg).toContain(runId);
      expect(msg).toContain("worker");
      expect(msg).toContain("subagent_resume");
      expect(msg).toContain("force: true");
    }
    expect(h.applyCalls()).toHaveLength(0);
    expect(textOf(await h.callTool("bearbot_status", {}))).not.toContain("已安排本轮结束后重启");

    await h.callTool("subagent_stop", { runId });
    await waitFor(
      () => readRunRecord(subagentSessionDir(h.agentDir, h.workspace), runId)?.status === "stopped",
      "subagent stopped",
      10_000,
    );

    const applied = await h.callTool("bearbot_apply", { summary: "add ext" });
    expect(textOf(applied)).toContain("已安排，本轮结束后重启（快照 apply/1）");
    expect(textOf(applied)).not.toContain("subagent_resume");
    expect(h.applyCalls()).toHaveLength(1);
    expect(textOf(await h.callTool("bearbot_status", {}))).toContain("已安排本轮结束后重启");
  }, 30_000);

  test("rejects apply when a workflow is running without active subagents, and allows after cancel settles", async () => {
    const h = await setupApplyGuardHarness();
    const started = await h.callTool("workflow_run", {
      name: "sleep-pipeline",
      script: `return await wf.phase("wait-phase", async () => { await wf.sleep(30000); return { ok: true }; });`,
    });
    const workflowId = (started.details as { workflowId: string }).workflowId;

    await waitFor(
      () => readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)?.phases.some((p) => p.name === "wait-phase" && p.status === "running"),
      "workflow entered wait-phase",
      10_000,
    );

    try {
      await h.callTool("bearbot_apply", { summary: "update ext" });
      expect.unreachable("expected bearbot_apply to reject");
    } catch (error) {
      const msg = (error as Error).message;
      expect(msg).toContain("bearbot_apply 已被拒绝");
      expect(msg).toContain(workflowId);
      expect(msg).toContain("sleep-pipeline");
      expect(msg).toContain("当前阶段：wait-phase");
      expect(msg).toContain("workflow_resume");
      expect(msg).toContain("force: true");
    }
    expect(h.applyCalls()).toHaveLength(0);

    await h.callTool("workflow_cancel", { workflowId });
    await waitFor(
      () => readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)?.status === "cancelled",
      "workflow cancelled",
      10_000,
    );

    const applied = await h.callTool("bearbot_apply", { summary: "update ext" });
    expect(textOf(applied)).toContain("已安排，本轮结束后重启（快照 apply/1）");
    expect(h.applyCalls()).toHaveLength(1);
  }, 30_000);

  test("reports both workflow and subagent rejections together, and force: true proceeds with resumption warnings", async () => {
    const h = await setupApplyGuardHarness();
    const wfStarted = await h.callTool("workflow_run", {
      name: "build-pipeline",
      script: `return await wf.phase("build", async (p) => { return await p.spawn({ agent: "worker", task: "[DELAY:30000] wf-child" }); });`,
    });
    const workflowId = (wfStarted.details as { workflowId: string }).workflowId;

    const wfChildRunId = await waitFor(
      () => readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)?.phases[0]?.subagents[0]?.runId,
      "workflow child subagent started",
      15_000,
    );
    expect(wfChildRunId).toMatch(/^sa-/);

    const standalone = await h.callTool("subagent", { agent: "worker", task: "[DELAY:30000] standalone" });
    const standaloneRunId = (standalone.details as { runId: string }).runId;

    try {
      await h.callTool("bearbot_apply", { summary: "combined change" });
      expect.unreachable("expected bearbot_apply to reject");
    } catch (error) {
      const msg = (error as Error).message;
      expect(msg).toContain(workflowId);
      expect(msg).toContain("build-pipeline");
      expect(msg).toContain("当前阶段：build");
      expect(msg).toContain("workflow_resume");
      expect(msg).toContain(standaloneRunId);
      expect(msg).toContain(wfChildRunId);
      expect(msg).toContain(`所属工作流：${workflowId}（阶段：build）`);
      expect(msg).toContain("subagent_resume");
    }
    expect(h.applyCalls()).toHaveLength(0);

    const forced = await h.callTool("bearbot_apply", { summary: "combined change", force: true });
    const forcedText = textOf(forced);
    expect(forcedText).toContain("已安排，本轮结束后重启（快照 apply/1）");
    expect(forcedText).toContain(workflowId);
    expect(forcedText).toContain("workflow_resume");
    expect(forcedText).toContain(standaloneRunId);
    expect(forcedText).toContain(wfChildRunId);
    expect(forcedText).toContain("subagent_resume");
    expect(h.applyCalls()).toHaveLength(1);
    expect(h.applyCalls()[0]?.body).toEqual({
      summary: "combined change",
      origin: { thread: "telegram:-100", requester: "telegram:1" },
    });
    expect(textOf(await h.callTool("bearbot_status", {}))).toContain("已安排本轮结束后重启");
  }, 30_000);

  test("honors generic bearbot:before-apply listeners and ensures force: true overrides rejections", async () => {
    const h = await setupApplyGuardHarness((pi) => {
      pi.events.on(BEARBOT_BEFORE_APPLY_EVENT, (raw: unknown) => {
        const ev = raw as BeforeApplyEvent;
        ev.reject("自定义后台扩展拒绝重启");
        if (ev.force) ev.warn("自定义后台扩展将在重启时中止任务");
      });
    });

    await expect(h.callTool("bearbot_apply", { summary: "custom" })).rejects.toThrow("自定义后台扩展拒绝重启");
    expect(h.applyCalls()).toHaveLength(0);

    const forced = await h.callTool("bearbot_apply", { summary: "custom", force: true });
    expect(textOf(forced)).toContain("已安排，本轮结束后重启（快照 apply/1）");
    expect(textOf(forced)).toContain("自定义后台扩展将在重启时中止任务");
    expect(h.applyCalls()).toHaveLength(1);
  }, 30_000);
});
