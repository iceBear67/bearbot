import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { BEARBOT_CONNECT_EVENT, type BearbotApi, type BearbotConnectRequest, type PromptRequest, type TurnInfo } from "../../../sdk/index.ts";
import { BEARBOT_CLASSIFIER_CONNECT_EVENT, type ClassifierConnectRequest, type ClassifierRuntimeApi } from "../../shared/classifier-bridge.ts";
import bearbotSubagent from "../../bearbot-subagent/index.ts";
import bearbotWorkflow from "../index.ts";
import { readWorkflowRecord, workflowStoreDir } from "../src/store.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ACP_WORKER_PATH = resolve(TEST_DIR, "test-acp-worker.mjs");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface ModelHit {
  provider: string;
  model: string;
  userText: string;
}

async function startMultiModelServer(): Promise<{
  baseUrlFor: (provider: string) => string;
  hits: ModelHit[];
}> {
  const hits: ModelHit[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const match = /^\/([^/]+)\/v1\//.exec(req.url ?? "");
      const provider = match?.[1] ?? "unknown";
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const model = parsed.model ?? "";
      const lastUser = [...(parsed.messages ?? [])].reverse().find((m) => m.role === "user");
      const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
      hits.push({ provider, model, userText });

      if (userText.includes("[FAIL_WHEN_MODEL:") && userText.includes(`[FAIL_WHEN_MODEL:${provider}/${model}]`)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `forced fail on ${provider}/${model}` } }));
        return;
      }

      const now = Math.floor(Date.now() / 1000);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "close",
      });
      const content = `${provider}/${model}`;
      for (const chunk of [
        {
          id: `chatcmpl-${hits.length}`,
          object: "chat.completion.chunk",
          created: now,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        },
        {
          id: `chatcmpl-${hits.length}`,
          object: "chat.completion.chunk",
          created: now,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        },
      ]) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrlFor: (provider: string) => `http://127.0.0.1:${port}/${provider}/v1`,
    hits,
  };
}

async function createWorkflowModelHarness() {
  const server = await startMultiModelServer();
  const runtime = await ModelRuntime.create({ allowModelNetwork: false });
  const m = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 2048,
  });
  runtime.registerProvider("alpha", {
    baseUrl: server.baseUrlFor("alpha"),
    apiKey: "alpha-key",
    api: "openai-completions",
    models: [m("main-model"), m("def-model"), m("dup-model")],
  });
  runtime.registerProvider("beta", {
    baseUrl: server.baseUrlFor("beta"),
    apiKey: "beta-key",
    api: "openai-completions",
    models: [m("wf-default"), m("step-override"), m("resume-model"), m("dup-model")],
  });
  await runtime.refresh({ allowNetwork: false });
  const registry = new ModelRegistry(runtime);
  const mainModel = registry.find("alpha", "main-model")!;

  const root = makeTempDir("bearbot-wf-model-");
  const workspace = join(root, "ws");
  const agentDir = join(root, "agent");
  mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  writeFileSync(
    join(workspace, ".pi", "agents", "plain.md"),
    "---\nname: plain\ndescription: 通用 pi 子代理\ntools: read\n---\n直接输出。\n",
  );
  writeFileSync(
    join(workspace, ".pi", "agents", "bound.md"),
    "---\nname: bound\ndescription: 绑定模型的 pi 子代理\nmodel: alpha/def-model\ntools: read\n---\n直接输出。\n",
  );
  writeFileSync(
    join(workspace, ".pi", "agents", "acp-worker.md"),
    [
      "---",
      "name: acp-worker",
      "description: ACP 工作代理",
      "transport: acp",
      `command: ${process.execPath}`,
      `args: ${JSON.stringify([ACP_WORKER_PATH])}`,
      "---",
      "ACP 子代理。",
    ].join("\n"),
  );

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevWorkspace = process.env.BEARBOT_WORKSPACE_DIR;
  const prevSocket = process.env.BEARBOT_AGENT_SOCKET;
  const prevTrial = process.env.BEARBOT_TRIAL;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.BEARBOT_WORKSPACE_DIR = workspace;
  process.env.BEARBOT_AGENT_SOCKET = "";
  process.env.BEARBOT_TRIAL = "0";
  cleanups.push(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevWorkspace === undefined) delete process.env.BEARBOT_WORKSPACE_DIR; else process.env.BEARBOT_WORKSPACE_DIR = prevWorkspace;
    if (prevSocket === undefined) delete process.env.BEARBOT_AGENT_SOCKET; else process.env.BEARBOT_AGENT_SOCKET = prevSocket;
    if (prevTrial === undefined) delete process.env.BEARBOT_TRIAL; else process.env.BEARBOT_TRIAL = prevTrial;
  });

  const prompts: PromptRequest[] = [];
  const turnListeners: Array<(t: TurnInfo) => void> = [];
  const tools = new Map<string, ToolDefinition>();

  const harnessExt = (pi: ExtensionAPI): void => {
    pi.events.on(BEARBOT_CONNECT_EVENT, (raw: unknown) => {
      const req = raw as BearbotConnectRequest;
      const api: BearbotApi = {
        apiVersion: 1,
        workspace: { dir: workspace },
        trial: false,
        onMessage: () => () => {},
        onTurnStart: (cb: (t: TurnInfo) => void) => { turnListeners.push(cb); return () => {}; },
        onTurnEnd: () => () => {},
        onBindingsChange: () => () => {},
        onAction: () => () => {},
        use: () => () => {},
        useOutbound: () => () => {},
        prompt: async (p: PromptRequest) => { prompts.push(p); },
        post: async () => ({ ref: "test|1", held: false }),
        edit: async () => {},
        delete: async () => {},
        react: async () => {},
        history: async () => [],
        user: async () => null,
        avatar: async () => null,
        bindings: () => [],
        isAdmin: () => true,
        diagnostic: () => {},
      };
      req.resolve(api);
    });
    pi.events.on(BEARBOT_CLASSIFIER_CONNECT_EVENT, (raw: unknown) => {
      const req = raw as ClassifierConnectRequest;
      const api: ClassifierRuntimeApi = {
        apiVersion: 1,
        isEnabled: () => false,
        captureCurrentContext: () => ({ role: "admin", sourceTurnId: "t-1", messages: [], rules: { kind: "none" } }),
        checkSubagentToolCall: async () => undefined,
      };
      req.resolve(api);
    });
  };

  const captureTools = (factory: (pi: ExtensionAPI) => void) => (pi: ExtensionAPI) => {
    const orig = pi.registerTool.bind(pi);
    pi.registerTool = ((def: ToolDefinition) => {
      tools.set(def.name, def);
      return orig(def);
    }) as ExtensionAPI["registerTool"];
    return factory(pi);
  };

  const loader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    extensionFactories: [
      { name: "harness", factory: harnessExt },
      { name: "bearbot-subagent", factory: captureTools(bearbotSubagent) },
      { name: "bearbot-workflow", factory: captureTools(bearbotWorkflow) },
    ],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search", "llama.cpp"],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: workspace,
    agentDir,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
  });
  cleanups.push(() => session.dispose());
  await session.bindExtensions({});
  for (const cb of turnListeners) cb({ origin: "telegram:-100777", role: "admin", senders: [], messages: [] });

  const callTool = async (name: string, params: Record<string, unknown>): Promise<AgentToolResult<unknown>> => {
    const tool = tools.get(name)!;
    const ctx = {
      cwd: workspace,
      model: mainModel,
      modelRegistry: registry,
      thinkingLevel: "off",
      tools: [],
      sessionManager: {
        getSessionId: () => session.sessionManager.getSessionId(),
        getSessionFile: () => session.sessionManager.getSessionFile(),
      },
    } as unknown as ExtensionToolContext;
    return await tool.execute("tc-1", params, undefined, undefined, ctx);
  };

  return { workspace, agentDir, prompts, hits: server.hits, callTool };
}

async function waitFor<T>(fn: () => T | undefined | null | false, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待超时：${label}`);
}

describe("bearbot-workflow model configuration", () => {
  test("rejects unknown or ambiguous workflow_run default model synchronously", async () => {
    const h = await createWorkflowModelHarness();
    await expect(
      h.callTool("workflow_run", {
        name: "bad-model",
        model: "beta/does-not-exist",
        script: "return 1;",
      }),
    ).rejects.toThrow(/找不到模型/);

    await expect(
      h.callTool("workflow_run", {
        name: "ambiguous-model",
        model: "dup-model",
        script: "return 1;",
      }),
    ).rejects.toThrow(/多个服务商下存在重名/);

    const listRes = await h.callTool("workflow_list", {});
    expect((listRes.details as { workflows: unknown[] }).workflows).toEqual([]);
  });

  test("applies workflow default model, per-call overrides across spawn/start/spawnAll/resume, and ignores default for ACP", async () => {
    const h = await createWorkflowModelHarness();

    // 1) 未设置 workflow default model 时：plain 走主会话 alpha/main-model，bound 走定义 alpha/def-model。
    const noDefaultRes = await h.callTool("workflow_run", {
      name: "without-default",
      script: `
        const defs = await wf.agents();
        const boundDef = defs.find((d) => d.name === "bound");
        return await wf.phase("check", async (p) => {
          const [rPlain, rBound] = await p.spawnAll([
            { agent: "plain", label: "plain", task: "t1" },
            { agent: "bound", label: "bound", task: "t2" },
          ]);
          return {
            wfModel: wf.model,
            boundDefModel: boundDef?.model ?? null,
            plain: { summary: rPlain.summary.trim(), model: rPlain.model },
            bound: { summary: rBound.summary.trim(), model: rBound.model },
          };
        });
      `,
    });
    const wfId1 = (noDefaultRes.details as { workflowId: string }).workflowId;
    await waitFor(() => h.prompts.length >= 1, "无默认模型工作流完成");
    const rec1 = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wfId1)!;
    expect(rec1.status).toBe("completed");
    expect(rec1.result).toEqual({
      wfModel: null,
      boundDefModel: "alpha/def-model",
      plain: { summary: "alpha/main-model", model: "alpha/main-model" },
      bound: { summary: "alpha/def-model", model: "alpha/def-model" },
    });

    // 2) 设置 workflow default model（纯 id "wf-default" 自动规范化为 "beta/wf-default"）：
    //    - bound 未传 model 时使用工作流默认 beta/wf-default（高于定义 alpha/def-model）
    //    - p.start 显式传 model 覆盖为 beta/step-override
    //    - p.spawn 失败后通过 p.resume({ model: "beta/resume-model" }) 切模型成功
    //    - ACP 子代理忽略工作流默认模型正常运行；对 ACP 显式传 model 报错
    const withDefaultRes = await h.callTool("workflow_run", {
      name: "with-default",
      model: "wf-default",
      script: `
        return await wf.phase("run", async (p) => {
          const rBound = await p.spawn({ agent: "bound", label: "uses-wf-default", task: "t3" });
          const started = await p.start({ agent: "plain", label: "uses-override", model: "beta/step-override", task: "t4" });
          const startedModel = started.model;
          const rStarted = await started.wait();

          const failed = await p.spawn({
            agent: "plain",
            label: "will-fail-then-resume",
            task: "[FAIL_WHEN_MODEL:beta/wf-default] recover me",
            allowFailure: true,
          });
          const resumed = await p.resume(failed.runId, {
            model: "beta/resume-model",
            instruction: "switch model",
          });

          const rAcp = await p.spawn({ agent: "acp-worker", label: "acp-ok", task: "[ECHO:acp-hi]" });

          let acpErr = "";
          try {
            await p.spawn({ agent: "acp-worker", model: "beta/step-override", task: "[ECHO:nope]" });
          } catch (e) {
            acpErr = String(e && e.message ? e.message : e);
          }

          return {
            wfModel: wf.model,
            boundModel: rBound.model,
            boundSummary: rBound.summary.trim(),
            startedHandleModel: startedModel,
            startedSummary: rStarted.summary.trim(),
            failedOk: failed.ok,
            resumedModel: resumed.model,
            resumedSummary: resumed.summary.trim(),
            acpSummary: rAcp.summary.trim(),
            acpModel: rAcp.model ?? null,
            acpErr,
          };
        });
      `,
    });
    const wfId2 = (withDefaultRes.details as { workflowId: string; model: string }).workflowId;
    expect((withDefaultRes.details as { model: string }).model).toBe("beta/wf-default");

    await waitFor(() => h.prompts.length >= 2, "带默认模型工作流完成");
    const rec2 = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wfId2)!;
    expect(rec2.status).toBe("completed");
    expect(rec2.model).toBe("beta/wf-default");
    expect(rec2.result).toEqual({
      wfModel: "beta/wf-default",
      boundModel: "beta/wf-default",
      boundSummary: "beta/wf-default",
      startedHandleModel: "beta/step-override",
      startedSummary: "beta/step-override",
      failedOk: false,
      resumedModel: "beta/resume-model",
      resumedSummary: "beta/resume-model",
      acpSummary: "DONE:acp-hi",
      acpModel: null,
      acpErr: expect.stringContaining("ACP 后端子代理"),
    });

    const statusRes = await h.callTool("workflow_status", { workflowId: wfId2 });
    const statusText = statusRes.content[0]?.type === "text" ? statusRes.content[0].text : "";
    expect(statusText).toContain("默认模型：beta/wf-default");
    const artifact = readFileSync(join(h.workspace, rec2.artifactPath!), "utf8");
    expect(artifact).toContain("- 默认模型：beta/wf-default");
  }, 30_000);

  test("workflow_resume preserves original default model when omitted and overrides when provided", async () => {
    const h = await createWorkflowModelHarness();
    const started = await h.callTool("workflow_run", {
      name: "resume-default-model",
      model: "beta/wf-default",
      script: `
        return await wf.phase("only", async (p) => {
          const r = await p.spawn({
            agent: "plain",
            task: "[FAIL_WHEN_MODEL:beta/wf-default] first attempt",
          });
          return { wfModel: wf.model, used: r.summary.trim() };
        });
      `,
    });
    const wfId = (started.details as { workflowId: string }).workflowId;
    await waitFor(() => h.prompts.length >= 1, "首次失败");
    expect(readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wfId)!.status).toBe("failed");

    // 不传 model 恢复：应沿用原记录的 beta/wf-default（因此仍命中 FAIL_WHEN_MODEL 失败）。
    await h.callTool("workflow_resume", { workflowId: wfId });
    await waitFor(() => h.prompts.length >= 2, "沿用默认模型再次失败");
    const recAfterFirstResume = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wfId)!;
    expect(recAfterFirstResume.status).toBe("failed");
    expect(recAfterFirstResume.model).toBe("beta/wf-default");

    // 传入 model: "beta/resume-model" 恢复：覆盖默认模型并成功完成。
    const resumeOverride = await h.callTool("workflow_resume", {
      workflowId: wfId,
      model: "beta/resume-model",
    });
    expect((resumeOverride.details as { model: string }).model).toBe("beta/resume-model");
    await waitFor(() => h.prompts.length >= 3, "覆盖默认模型恢复完成");
    const finalRec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wfId)!;
    expect(finalRec.status).toBe("completed");
    expect(finalRec.model).toBe("beta/resume-model");
    expect(finalRec.result).toEqual({
      wfModel: "beta/resume-model",
      used: "beta/resume-model",
    });
  }, 30_000);
});
