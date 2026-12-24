import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import bearbotSubagent from "../index.ts";
import { formatModelRef, normalizeModelSpec, resolveModelFromRegistry, resolveSubagentModel } from "../src/model.ts";
import { readRunRecord, subagentSessionDir } from "../src/resume.ts";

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

interface RecordedRequest {
  provider: string;
  model: string;
  userText: string;
  messages: Array<{ role?: string; content?: unknown }>;
}

async function startMultiModelServer(options: { failFirst?: boolean } = {}): Promise<{
  baseUrlFor: (provider: string) => string;
  requests: RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
  let failedOnce = false;

  const sendSse = (res: ServerResponse, model: string, content: string): void => {
    const now = Math.floor(Date.now() / 1000);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "close",
    });
    const chunks = [
      {
        id: `chatcmpl-${requests.length}`,
        object: "chat.completion.chunk",
        created: now,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
      },
      {
        id: `chatcmpl-${requests.length}`,
        object: "chat.completion.chunk",
        created: now,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
    ];
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const bodyChunks: Buffer[] = [];
    req.on("data", (c: Buffer) => bodyChunks.push(c));
    req.on("end", () => {
      const match = /^\/([^/]+)\/v1\//.exec(req.url ?? "");
      const provider = match?.[1] ?? "unknown";
      const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as {
        model?: string;
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const model = parsed.model ?? "";
      const lastUser = [...(parsed.messages ?? [])].reverse().find((m) => m.role === "user");
      const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
      requests.push({ provider, model, userText, messages: parsed.messages ?? [] });
      if (options.failFirst && !failedOnce) {
        failedOnce = true;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "simulated first failure" } }));
        return;
      }
      sendSse(res, model, `MODEL_REPLY:${provider}/${model}`);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrlFor: (provider: string) => `http://127.0.0.1:${port}/${provider}/v1`,
    requests,
  };
}

async function createMultiModelRegistry(baseUrlFor: (provider: string) => string): Promise<ModelRegistry> {
  const runtime = await ModelRuntime.create({ allowModelNetwork: false });
  const modelDef = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 2048,
  });

  runtime.registerProvider("alpha", {
    baseUrl: baseUrlFor("alpha"),
    apiKey: "alpha-key",
    api: "openai-completions",
    models: [modelDef("main-model"), modelDef("def-model"), modelDef("shared-model")],
  });
  runtime.registerProvider("beta", {
    baseUrl: baseUrlFor("beta"),
    apiKey: "beta-key",
    api: "openai-completions",
    models: [modelDef("override/v2"), modelDef("unique-fast"), modelDef("shared-model")],
  });
  await runtime.refresh({ allowNetwork: false });
  return new ModelRegistry(runtime);
}

async function waitFor<T>(fn: () => T | undefined | null | false, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待超时：${label}`);
}

describe("bearbot-subagent model resolution", () => {
  test("resolves provider/modelId, slashed modelId, unique bare modelId, ambiguity, and ACP constraints", async () => {
    const server = await startMultiModelServer();
    const registry = await createMultiModelRegistry(server.baseUrlFor);
    const mainModel = registry.find("alpha", "main-model")!;

    expect(normalizeModelSpec("  beta/override/v2  ")).toBe("beta/override/v2");
    expect(() => normalizeModelSpec("")).toThrow(/不能为空/);
    expect(() => normalizeModelSpec("bad model")).toThrow(/空白/);
    expect(() => normalizeModelSpec("/abc")).toThrow(/格式非法/);
    expect(() => normalizeModelSpec("abc/")).toThrow(/格式非法/);

    expect(formatModelRef(resolveModelFromRegistry("beta/override/v2", registry))).toBe("beta/override/v2");
    expect(formatModelRef(resolveModelFromRegistry("unique-fast", registry))).toBe("beta/unique-fast");
    expect(() => resolveModelFromRegistry("shared-model", registry)).toThrow(/多个服务商下存在重名/);
    expect(() => resolveModelFromRegistry("alpha/nonexistent", registry)).toThrow(/找不到模型/);

    // 优先级：callModel > workflowModel > defModel > fallbackModel
    expect(
      formatModelRef(
        resolveSubagentModel({
          transport: "pi",
          callModel: "beta/override/v2",
          workflowModel: "beta/unique-fast",
          defModel: "alpha/def-model",
          fallbackModel: mainModel,
          modelRegistry: registry,
        })!,
      ),
    ).toBe("beta/override/v2");

    expect(
      formatModelRef(
        resolveSubagentModel({
          transport: "pi",
          workflowModel: "beta/unique-fast",
          defModel: "alpha/def-model",
          fallbackModel: mainModel,
          modelRegistry: registry,
        })!,
      ),
    ).toBe("beta/unique-fast");

    expect(
      formatModelRef(
        resolveSubagentModel({
          transport: "pi",
          defModel: "alpha/def-model",
          fallbackModel: mainModel,
          modelRegistry: registry,
        })!,
      ),
    ).toBe("alpha/def-model");

    expect(
      formatModelRef(
        resolveSubagentModel({
          transport: "pi",
          fallbackModel: mainModel,
          modelRegistry: registry,
        })!,
      ),
    ).toBe("alpha/main-model");

    // ACP 后端忽略 workflowModel，但显式 callModel 报错。
    expect(
      resolveSubagentModel({
        transport: "acp",
        workflowModel: "beta/unique-fast",
        fallbackModel: mainModel,
        modelRegistry: registry,
      }),
    ).toBeUndefined();

    expect(() =>
      resolveSubagentModel({
        transport: "acp",
        callModel: "beta/unique-fast",
        fallbackModel: mainModel,
        modelRegistry: registry,
      }),
    ).toThrow(/ACP 后端子代理/);
  });

  test("subagent and subagent_resume route real pi requests to definition and override models and persist metadata", async () => {
    const server = await startMultiModelServer({ failFirst: true });
    const registry = await createMultiModelRegistry(server.baseUrlFor);
    const mainModel = registry.find("alpha", "main-model")!;

    const root = makeTempDir("bearbot-subagent-model-");
    const workspace = join(root, "ws");
    const agentDir = join(root, "agent");
    mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    writeFileSync(
      join(workspace, ".pi", "agents", "coder.md"),
      [
        "---",
        "name: coder",
        "description: 代码子代理",
        "model: alpha/def-model",
        "tools: read",
        "---",
        "直接回复结果。",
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
    for (const cb of turnListeners) cb({ origin: "telegram:-10088", role: "admin", senders: [], messages: [] });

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

    // 1) subagent_list 展示定义模型。
    const listRes = await callTool("subagent_list", {});
    expect(listRes.content[0]?.type === "text" ? listRes.content[0].text : "").toContain("模型：alpha/def-model");

    // 2) 不传 model 时使用定义中的 alpha/def-model（首次请求故意 500 失败以便随后测试 resume）。
    const first = await callTool("subagent", { agent: "coder", task: "第一次任务" });
    const firstDetails = first.details as { runId: string; model: string };
    expect(firstDetails.model).toBe("alpha/def-model");
    const firstPrompt = await waitFor(() => prompts[0], "首次失败通知");
    expect(firstPrompt.role).toBe("admin");
    expect(server.requests[0]).toMatchObject({ provider: "alpha", model: "def-model" });

    // 3) subagent_resume 显式覆盖模型为 beta/override/v2。
    const resumed = await callTool("subagent_resume", {
      runId: firstDetails.runId,
      model: "beta/override/v2",
      instruction: "改用新模型继续",
    });
    const resumeDetails = resumed.details as { runId: string; model: string };
    expect(resumeDetails.model).toBe("beta/override/v2");
    const donePrompt = await waitFor(() => prompts[1], "恢复成功通知");
    expect(donePrompt.text).toContain("MODEL_REPLY:beta/override/v2");

    const record = readRunRecord(subagentSessionDir(agentDir, workspace), firstDetails.runId)!;
    expect(record.provider).toBe("beta");
    expect(record.model).toBe("override/v2");
    const artifact = readFileSync(join(workspace, record.artifactPath!), "utf8");
    expect(artifact).toContain("- 模型：beta/override/v2");

    // 4) subagent 显式传入唯一纯 modelId 覆盖定义模型。
    const second = await callTool("subagent", { agent: "coder", model: "unique-fast", task: "第二次任务" });
    const secondDetails = second.details as { runId: string; model: string };
    expect(secondDetails.model).toBe("beta/unique-fast");
    const secondPrompt = await waitFor(() => prompts[2], "第二次完成通知");
    expect(secondPrompt.text).toContain("MODEL_REPLY:beta/unique-fast");
    expect(secondPrompt.text).toContain(`subagent_resume（runId：${secondDetails.runId}`);

    // 5) 已完成的子代理在 subagent_list 中可见；省略 instruction 恢复时直接报错，传入 instruction 时继承完整上下文继续。
    const listAfterDone = await callTool("subagent_list", {});
    const listText = listAfterDone.content[0]?.type === "text" ? listAfterDone.content[0].text : "";
    expect(listText).toContain(secondDetails.runId);
    expect(listText).toContain("已完成");

    await expect(callTool("subagent_resume", { runId: secondDetails.runId }))
      .rejects.toThrow(/instruction/);
    await expect(callTool("subagent_resume", { runId: secondDetails.runId, instruction: "   " }))
      .rejects.toThrow(/instruction/);

    const continued = await callTool("subagent_resume", {
      runId: secondDetails.runId,
      instruction: "基于刚才的结果继续补充验证",
    });
    const continuedDetails = continued.details as { runId: string; resumeCount: number; model: string };
    expect(continuedDetails.runId).toBe(secondDetails.runId);
    expect(continuedDetails.resumeCount).toBe(1);
    const continuedPrompt = await waitFor(() => prompts[3], "已完成子代理继续执行完成通知");
    expect(continuedPrompt.text).toContain("已恢复 1 次");
    expect(continuedPrompt.text).toContain("MODEL_REPLY:alpha/def-model");

    const reqAfterContinue = server.requests.at(-1)!;
    const serializedMessages = JSON.stringify(reqAfterContinue.messages);
    expect(serializedMessages).toContain("第二次任务");
    expect(serializedMessages).toContain("MODEL_REPLY:beta/unique-fast");
    expect(serializedMessages).toContain("上一次任务已经完成");
    expect(serializedMessages).toContain("后续要求：基于刚才的结果继续补充验证");

    const recordAfterContinue = readRunRecord(subagentSessionDir(agentDir, workspace), secondDetails.runId)!;
    expect(recordAfterContinue.status).toBe("completed");
    expect(recordAfterContinue.resumeCount).toBe(1);

    // 6) 再次完成后仍可继续接续（第二次恢复）。
    const continuedAgain = await callTool("subagent_resume", {
      runId: secondDetails.runId,
      instruction: "继续做第三步整理",
    });
    expect((continuedAgain.details as { resumeCount: number }).resumeCount).toBe(2);
    const continuedAgainPrompt = await waitFor(() => prompts[4], "第二次接续完成通知");
    expect(continuedAgainPrompt.text).toContain("已恢复 2 次");
    const serializedThird = JSON.stringify(server.requests.at(-1)!.messages);
    expect(serializedThird).toContain("第二次任务");
    expect(serializedThird).toContain("基于刚才的结果继续补充验证");
    expect(serializedThird).toContain("继续做第三步整理");
  }, 30_000);
});
