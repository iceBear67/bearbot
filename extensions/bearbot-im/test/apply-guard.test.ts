import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionError,
  type ExtensionFactory,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, test } from "vitest";
import {
  BEARBOT_APPLY_BEFORE_EVENT,
  BEARBOT_APPLY_SCHEDULED_EVENT,
  emitApplyBefore,
  type ApplyBeforeEvent,
  type ApplyBeforeRequest,
  type ApplyScheduledEvent,
} from "../../../sdk/index.ts";
import { Bridge, readConfig } from "../src/bridge.ts";
import type { ActiveTurn } from "../src/dispatch.ts";
import { messageFromWire } from "../src/render.ts";
import { registerTools } from "../src/tools.ts";
import { agentEnv, EXTENSION_DIR, piLayout, removeTempDirs, wire } from "./helpers.ts";

afterAll(removeTempDirs);

interface RecordedApply {
  summary: string;
  origin?: { thread: string | null; requester: string | null };
}

interface BlockerState {
  block: boolean;
  invalidBlock: boolean;
  source: string;
  message: string;
  seen: ApplyBeforeEvent[];
  scheduled: ApplyScheduledEvent[];
}

async function startAgentServer(socketPath: string): Promise<{ applyRequests: RecordedApply[]; close: () => Promise<void> }> {
  const applyRequests: RecordedApply[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/apply") {
        applyRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedApply);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true, snapshot: `apply/${applyRequests.length}` }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          state: "running", reason: null, pid: 1234, startedAt: null,
          restarts: 0, crashesInWindow: 0, probationUntil: null, sessionId: null,
          runningSnapshot: null, lastGood: null, pendingApply: null,
          incident: null, maintenance: null, rollback: null, console: false,
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    applyRequests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

async function createHarness(options: { block?: boolean } = {}) {
  const layout = piLayout("bbim-apply-guard-", {});
  mkdirSync(join(layout.workspace, ".pi", "extensions"), { recursive: true });
  const env = agentEnv(layout.root, layout.workspace, { BEARBOT_TRIAL: "1" });
  const server = await startAgentServer(env.BEARBOT_AGENT_SOCKET!);
  const bridge = new Bridge(readConfig(env, EXTENSION_DIR));
  const state: BlockerState = {
    block: options.block === true,
    invalidBlock: options.block === true,
    source: "bearbot-subagent",
    message: "有 1 个正在运行的子代理：sa-test",
    seen: [],
    scheduled: [],
  };
  const tools = new Map<string, ToolDefinition>();
  let piApi!: ExtensionAPI;

  const blockerFactory: ExtensionFactory = (pi: ExtensionAPI) => {
    piApi = pi;
    pi.events.on(BEARBOT_APPLY_BEFORE_EVENT, (raw: unknown) => {
      const event = raw as Partial<ApplyBeforeEvent> | null | undefined;
      if (!event || event.apiVersion !== 1 || typeof event.block !== "function") return;
      state.seen.push(event as ApplyBeforeEvent);
      if (state.invalidBlock) {
        event.block("", "应被忽略的空来源");
        event.block("bearbot-subagent", "   ");
      }
      if (state.block) event.block(state.source, state.message);
    });
    pi.events.on(BEARBOT_APPLY_SCHEDULED_EVENT, (raw: unknown) => {
      state.scheduled.push(raw as ApplyScheduledEvent);
    });
  };
  const toolsFactory: ExtensionFactory = (pi: ExtensionAPI) => {
    const origRegister = pi.registerTool.bind(pi);
    pi.registerTool = ((def: ToolDefinition) => {
      tools.set(def.name, def);
      return origRegister(def);
    }) as ExtensionAPI["registerTool"];
    registerTools(pi, bridge);
  };

  const loader = new DefaultResourceLoader({
    cwd: layout.workspace,
    agentDir: join(layout.root, "agent"),
    extensionFactories: [
      { name: "apply-blocker-probe", factory: blockerFactory },
      { name: "bearbot-im-tools", factory: toolsFactory },
    ],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search", "llama.cpp"],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: layout.workspace,
    agentDir: join(layout.root, "agent"),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
  });
  const errors: ExtensionError[] = [];
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  expect(errors).toEqual([]);

  const message = messageFromWire(wire({
    sender: { id: "telegram:123", name: "Alice", role: "admin", isBot: false },
    thread: "telegram:-100123",
  }));
  const turn: ActiveTurn = {
    id: "turn-apply-guard",
    kind: "message",
    systemKind: null,
    origin: "telegram:-100123",
    role: "admin",
    senders: [{ ...message.sender }],
    messages: [message],
    seqs: [1],
    mainText: null,
    startedAt: new Date().toISOString(),
    phase: "running",
    listenersStarted: true,
    replyMode: "final",
    lastAssistant: null,
    lastAssistantReplied: false,
    classifier: null,
    eachChain: Promise.resolve(),
    typingTimer: null,
    typingFailed: false,
    watchdog: null,
    idleTicks: 0,
    channelId: "telegram:-100123",
    queueWaitMs: 0,
    sendMs: 0,
  };
  (bridge.dispatcher as unknown as { current: ActiveTurn | null }).current = turn;

  const callApply = async (params: { summary: string; force?: boolean }) => {
    const tool = tools.get("bearbot_apply");
    if (!tool) throw new Error("bearbot_apply 未注册");
    return await tool.execute("tc-apply", params, undefined, undefined, {} as never);
  };
  const textOf = (result: Awaited<ReturnType<typeof callApply>>): string =>
    result.content.map((part) => (part.type === "text" ? part.text : "")).join("");

  return {
    pi: piApi,
    bridge,
    state,
    tools,
    applyRequests: server.applyRequests,
    callApply,
    textOf,
    stop: async () => {
      session.dispose();
      await server.close();
    },
  };
}

const REQUEST: ApplyBeforeRequest = {
  summary: "测试",
  origin: "telegram:-100123",
  requester: "telegram:123",
  force: false,
};

describe("bearbot_apply running-task guard", () => {
  test("blocks apply with blockers, lists them with a force: true hint, and never calls /v1/apply", async () => {
    const h = await createHarness({ block: true });
    try {
      await expect(h.callApply({ summary: "修改扩展" }))
        .rejects.toThrow(/应用被阻止[\s\S]*bearbot-subagent：有 1 个正在运行的子代理：sa-test[\s\S]*force: true/);
      expect(h.applyRequests).toEqual([]);
      expect(await h.bridge.statusText()).not.toContain("已安排本轮结束后重启");
      expect(h.state.scheduled).toEqual([]);
      expect(h.state.seen).toHaveLength(1);
      expect(h.state.seen[0]).toMatchObject({
        apiVersion: 1,
        summary: "修改扩展",
        origin: "telegram:-100123",
        requester: "telegram:123",
        force: false,
      });
    } finally {
      await h.stop();
    }
  });

  test("force: true bypasses blockers and still broadcasts apply-before before calling /v1/apply", async () => {
    const h = await createHarness({ block: true });
    try {
      const result = await h.callApply({ summary: "强制修改扩展", force: true });
      expect(h.textOf(result)).toContain("已安排，本轮结束后重启（快照 apply/1）");
      expect(h.applyRequests).toEqual([{
        summary: "强制修改扩展",
        origin: { thread: "telegram:-100123", requester: "telegram:123" },
      }]);
      expect(h.state.seen).toHaveLength(1);
      expect(h.state.seen[0]).toMatchObject({ summary: "强制修改扩展", force: true });
      expect(h.state.scheduled).toHaveLength(1);
      expect(h.state.scheduled[0]).toMatchObject({ apiVersion: 1, summary: "强制修改扩展", force: true });
      expect(await h.bridge.statusText()).toContain("已安排本轮结束后重启");
    } finally {
      await h.stop();
    }
  });

  test("validates the turn and summary before broadcasting, and applies normally without blockers", async () => {
    const h = await createHarness({ block: false });
    try {
      await expect(h.callApply({ summary: "   " })).rejects.toThrow("summary 不能为空");
      expect(h.state.seen).toEqual([]);

      const result = await h.callApply({ summary: "普通修改" });
      expect(h.textOf(result)).toContain("已安排，本轮结束后重启（快照 apply/1）");
      expect(h.applyRequests).toHaveLength(1);
      expect(h.applyRequests[0]).toMatchObject({ summary: "普通修改" });
      expect(h.state.seen).toHaveLength(1);
      expect(h.state.seen[0]).toMatchObject({ summary: "普通修改", force: false });
      expect(h.state.scheduled).toHaveLength(1);
      expect(await h.bridge.statusText()).toContain("已安排本轮结束后重启");
    } finally {
      await h.stop();
    }
  });

  test("generic blocker wording supports non-builtin extension sources and does not overstate force consequences", async () => {
    const h = await createHarness({ block: true });
    try {
      h.state.source = "deploy-lock";
      h.state.message = "数据库迁移进行中，重启会中断迁移";
      const error = await h.callApply({ summary: "修改扩展" }).then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      expect(error).toContain("应用被阻止：有扩展登记了阻止原因。");
      expect(error).not.toContain("正在运行的子代理或工作流");
      expect(error).toContain("- deploy-lock：数据库迁移进行中，重启会中断迁移");
      expect(error).toContain("确认可以接受相应后果");
      expect(error).toContain("force: true");
      expect(h.applyRequests).toEqual([]);
      expect(h.state.scheduled).toEqual([]);
      const applyTool = h.tools.get("bearbot_apply");
      expect(applyTool?.executionMode).toBe("sequential");
      expect(applyTool?.description).not.toContain("默认先检查是否有正在运行的子代理或工作流");
    } finally {
      await h.stop();
    }
  });

  test("emitApplyBefore trims blockers and ignores empty source or message", async () => {
    const h = await createHarness({ block: true });
    try {
      h.state.message = "  有 1 个正在运行的子代理：sa-test  ";
      const blockers = emitApplyBefore(h.pi, { ...REQUEST, summary: "  测试  " });
      expect(blockers).toEqual([{
        source: "bearbot-subagent",
        message: "有 1 个正在运行的子代理：sa-test",
      }]);
      expect(h.state.seen[0]?.summary).toBe("  测试  ");
    } finally {
      await h.stop();
    }
  });
});
