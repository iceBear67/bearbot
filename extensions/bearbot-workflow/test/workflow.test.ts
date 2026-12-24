import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionError,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
  BEARBOT_APPLY_BEFORE_EVENT,
  BEARBOT_CONNECT_EVENT,
  BEARBOT_WORKFLOW_SUBMIT_EVENT,
  emitApplyBefore,
  emitApplyScheduled,
  submitWorkflow,
  type BearbotApi,
  type BearbotConnectRequest,
  type PromptRequest,
  type TurnInfo,
  type WorkflowSubmitHandle,
  type WorkflowSubmitRequest,
} from "../../../sdk/index.ts";
import { Type } from "typebox";
import bearbotSubagent from "../../bearbot-subagent/index.ts";
import bearbotWorkflow from "../index.ts";
import { readWorkflowRecord, workflowStoreDir, writeWorkflowRecord, type WorkflowRecord } from "../src/store.ts";

const ACP_WORKER = fileURLToPath(new URL("./test-acp-worker.mjs", import.meta.url));
const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k];
});

interface TestHarness {
  workspace: string;
  agentDir: string;
  prompts: PromptRequest[];
  diagnostics: { level: "error" | "warning"; message: string; detail?: string }[];
  tools: Map<string, ToolDefinition>;
  callerPi: ExtensionAPI;
  callTool(name: string, params: Record<string, unknown>, sessionIdOverride?: string): Promise<AgentToolResult<unknown>>;
  submit(request: WorkflowSubmitRequest): Promise<WorkflowSubmitHandle>;
  prompt(text: string): Promise<void>;
  triggerTurnStart(origin: string, role?: "admin" | "member"): void;
  emitShutdown(): Promise<void>;
  shutdown(): Promise<void>;
}

type SessionModelOptions = Pick<
  NonNullable<Parameters<typeof createAgentSession>[0]>,
  "model" | "modelRuntime"
>;

async function createWorkflowHarness(options: {
  trial?: boolean;
  maxWorkflows?: number;
  withWorkflowExtension?: boolean;
  withApplyTool?: boolean;
  agentModel?: SessionModelOptions;
} = {}): Promise<TestHarness> {
  const root = makeTempDir("bb-wf-");
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });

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

  setEnv("PI_CODING_AGENT_DIR", agentDir);
  setEnv("BEARBOT_WORKSPACE_DIR", workspace);
  setEnv("BEARBOT_TRIAL", options.trial ? "1" : undefined);
  setEnv("BEARBOT_WORKFLOW_MAX_RUNS", options.maxWorkflows === undefined ? undefined : String(options.maxWorkflows));
  setEnv("BEARBOT_AGENT_SOCKET", "");

  const prompts: PromptRequest[] = [];
  const diagnostics: { level: "error" | "warning"; message: string; detail?: string }[] = [];
  const turnStartListeners: ((turn: TurnInfo) => void)[] = [];
  const registeredTools = new Map<string, ToolDefinition>();
  let callerPi!: ExtensionAPI;

  const bearbotHarness: ExtensionFactory = (pi: ExtensionAPI) => {
    const api: BearbotApi = {
      apiVersion: 1,
      workspace: { dir: workspace },
      trial: options.trial === true,
      onMessage: () => () => {},
      onAction: () => () => {},
      onTurnStart: (listener) => {
        turnStartListeners.push(listener);
        return () => {
          const i = turnStartListeners.indexOf(listener);
          if (i >= 0) turnStartListeners.splice(i, 1);
        };
      },
      onTurnEnd: () => () => {},
      onBindingsChange: () => () => {},
      use: () => () => {},
      useOutbound: () => () => {},
      prompt: async (req) => {
        prompts.push(req);
      },
      post: async () => ({ ref: "test|1", held: false }),
      edit: async () => {},
      delete: async () => {},
      react: async () => {},
      history: async () => [],
      user: async () => null,
      avatar: async () => null,
      bindings: () => [],
      isAdmin: () => true,
      diagnostic: (entry) => {
        diagnostics.push(entry);
      },
    };
    pi.events.on(BEARBOT_CONNECT_EVENT, (data: unknown) => {
      (data as BearbotConnectRequest).resolve(api);
    });
    pi.registerTool({
      name: "host_deferred_ping",
      label: "延迟加载宿主工具",
      description: "测试非工具上下文提交工作流时通过 prepareLoadout 捕获 deferred 工具",
      exposure: "deferred",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "pong" }], details: undefined };
      },
    });
    if (options.withApplyTool) {
      pi.registerTool({
        name: "bearbot_apply",
        label: "测试应用",
        description: "并行批次测试用的 apply 工具，行为与 bearbot_apply 的阻止/安排重启一致",
        parameters: Type.Object({ summary: Type.String(), force: Type.Optional(Type.Boolean()) }),
        executionMode: "sequential",
        async execute(_id, params) {
          const request = {
            summary: params.summary,
            origin: "telegram:-100123",
            requester: "telegram:123",
            force: params.force === true,
          };
          const blockers = emitApplyBefore(pi, request);
          if (!request.force && blockers.length > 0) {
            throw new Error([
              "应用被阻止：有扩展登记了阻止原因。",
              ...blockers.map((blocker) => `- ${blocker.source}：${blocker.message}`),
              "仅在确认可以接受相应后果后再传入 force: true。",
            ].join("\n"));
          }
          emitApplyScheduled(pi, request);
          return { content: [{ type: "text", text: "已安排，本轮结束后重启（测试快照）" }], details: { applied: true } };
        },
      });
    }
  };

  const callerHarness: ExtensionFactory = (pi: ExtensionAPI) => {
    callerPi = pi;
  };

  const captureTools = (factory: ExtensionFactory): ExtensionFactory => (pi: ExtensionAPI) => {
    const origRegister = pi.registerTool.bind(pi);
    pi.registerTool = ((def: ToolDefinition) => {
      registeredTools.set(def.name, def);
      return origRegister(def);
    }) as ExtensionAPI["registerTool"];
    return factory(pi);
  };

  const extensionFactories = [
    { name: "bearbot-harness", factory: bearbotHarness },
    { name: "bearbot-subagent", factory: captureTools(bearbotSubagent) },
    ...(options.withWorkflowExtension === false ? [] : [{ name: "bearbot-workflow", factory: captureTools(bearbotWorkflow) }]),
    { name: "caller-harness", factory: callerHarness },
  ];

  const loader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    extensionFactories,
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
    ...(options.agentModel ?? {}),
  });
  const errors: ExtensionError[] = [];
  await session.bindExtensions({ onError: (err) => errors.push(err) });
  expect(errors).toEqual([]);

  const triggerTurnStart = (origin: string, role: "admin" | "member" = "admin"): void => {
    const turn: TurnInfo = { origin, role, senders: [], messages: [] };
    for (const listener of turnStartListeners) listener(turn);
  };

  const callTool = async (
    name: string,
    params: Record<string, unknown>,
    sessionIdOverride?: string,
  ): Promise<AgentToolResult<unknown>> => {
    const def = registeredTools.get(name);
    if (!def) throw new Error(`未注册工具：${name}`);
    const fakeCtx = {
      cwd: workspace,
      model: undefined,
      modelRegistry: undefined,
      thinkingLevel: "off",
      tools: [],
      sessionManager: {
        getSessionId: () => sessionIdOverride ?? session.sessionManager.getSessionId(),
        getSessionFile: () => session.sessionManager.getSessionFile(),
      },
    } as unknown as ExtensionToolContext;
    return await def.execute("tc-1", params, undefined, undefined, fakeCtx);
  };

  let shutdownEmitted = false;
  let disposed = false;
  const emitShutdown = async (): Promise<void> => {
    if (shutdownEmitted) return;
    shutdownEmitted = true;
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  };
  return {
    workspace,
    agentDir,
    prompts,
    diagnostics,
    tools: registeredTools,
    callerPi,
    callTool,
    submit: (request) => submitWorkflow(callerPi, request),
    prompt: async (text: string) => {
      await session.prompt(text);
    },
    triggerTurnStart,
    emitShutdown,
    shutdown: async () => {
      if (disposed) return;
      disposed = true;
      await emitShutdown();
      session.dispose();
    },
  };
}

async function waitFor<T>(fn: () => T | undefined | null | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待超时：${label}`);
}

async function startScriptedOpenAIServer(plan: {
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): Promise<{ baseUrl: string; toolResults: Array<{ toolCallId: string; content: string }>; close: () => Promise<void> }> {
  let requests = 0;
  const toolResults: Array<{ toolCallId: string; content: string }> = [];
  const sendSse = (res: ServerResponse, chunks: unknown[]): void => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "close",
    });
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const bodyChunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as {
        messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
      };
      requests += 1;
      const now = Math.floor(Date.now() / 1000);
      if (requests === 1) {
        const deltaCalls = plan.toolCalls.map((call, index) => ({
          index,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        }));
        sendSse(res, [
          {
            id: `chatcmpl-${requests}`,
            object: "chat.completion.chunk",
            created: now,
            model: "local-test-model",
            choices: [{ index: 0, delta: { role: "assistant", tool_calls: deltaCalls }, finish_reason: null }],
          },
          {
            id: `chatcmpl-${requests}`,
            object: "chat.completion.chunk",
            created: now,
            model: "local-test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ]);
        return;
      }
      for (const msg of parsed.messages ?? []) {
        if (msg.role === "tool" && typeof msg.tool_call_id === "string") {
          toolResults.push({
            toolCallId: msg.tool_call_id,
            content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
          });
        }
      }
      sendSse(res, [
        {
          id: `chatcmpl-${requests}`,
          object: "chat.completion.chunk",
          created: now,
          model: "local-test-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "DONE" }, finish_reason: null }],
        },
        {
          id: `chatcmpl-${requests}`,
          object: "chat.completion.chunk",
          created: now,
          model: "local-test-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        },
      ]);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    toolResults,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createLocalModel(baseUrl: string): Promise<SessionModelOptions> {
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
  modelRuntime.registerProvider("localtest", {
    baseUrl,
    apiKey: "test-key",
    api: "openai-completions",
    models: [{
      id: "local-test-model",
      name: "Local Test Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32_000,
      maxTokens: 2048,
    }],
  });
  await modelRuntime.refresh({ allowNetwork: false });
  const modelRegistry = new ModelRegistry(modelRuntime);
  const model = modelRegistry.find("localtest", "local-test-model");
  if (!model) throw new Error("未能注册本地测试模型");
  return { model, modelRuntime } as SessionModelOptions;
}

describe("bearbot-workflow", () => {
  test("validates JS syntax synchronously before starting a background run", async () => {
    const h = await createWorkflowHarness();
    try {
      await expect(
        h.callTool("workflow_run", {
          name: "syntax-error",
          script: "const x = ;",
        }),
      ).rejects.toThrow(/语法错误/);
      const listRes = await h.callTool("workflow_list", {});
      expect((listRes.details as { workflows: unknown[] }).workflows).toEqual([]);
    } finally {
      await h.shutdown();
    }
  });

  test("executes multi-phase workflow with dynamic subagent fan-out, artifact reading and single completion notification", async () => {
    const h = await createWorkflowHarness();
    try {
      h.triggerTurnStart("telegram:-100999");
      const startRes = await h.callTool("workflow_run", {
        name: "dynamic-fanout",
        input: { modules: "alpha,beta,gamma,delta" },
        maxConcurrency: 2,
        script: `
          const defs = await wf.agents();
          if (!defs.some((d) => d.name === "worker")) throw new Error("missing worker");

          const plan = await wf.phase("plan", async (p) => {
            const r = await p.spawn({
              agent: "worker",
              label: "planner",
              task: "[PLAN:" + wf.input.modules + "]",
            });
            return wf.parseJson(r.summary);
          });

          const impl = await wf.phase("implement", { maxSubagents: 6 }, async (p) => {
            const results = await p.spawnAll(
              plan.items.map((item) => ({
                agent: "worker",
                label: "impl-" + item,
                task: "[ECHO:" + item + "]",
              })),
              { concurrency: 2 },
            );
            const firstArtifact = await wf.readArtifact(results[0].artifactPath, { maxBytes: 4096 });
            return {
              outputs: results.map((r) => r.summary.trim()),
              hasArtifactHeading: firstArtifact.content.includes("# 子代理运行"),
              runIds: results.map((r) => r.runId),
            };
          });

          return { count: impl.outputs.length, outputs: impl.outputs, hasArtifactHeading: impl.hasArtifactHeading };
        `,
      });
      const details = startRes.details as { workflowId: string };
      expect(details.workflowId).toMatch(/^wf-/);

      const prompt = await waitFor(() => h.prompts[0], "工作流完成通知");
      expect(h.prompts).toHaveLength(1);
      expect(prompt.origin).toBe("telegram:-100999");
      expect(prompt.role).toBe("admin");
      expect(prompt.text).toContain("dynamic-fanout");
      expect(prompt.text).toContain("已完成");

      const statusRes = await h.callTool("workflow_status", { workflowId: details.workflowId });
      const rec = (statusRes.details as { workflow: WorkflowRecord }).workflow;
      expect(rec.status).toBe("completed");
      expect(rec.role).toBe("admin");
      expect(rec.phases).toHaveLength(2);
      expect(rec.phases[0].name).toBe("plan");
      expect(rec.phases[0].subagents).toHaveLength(1);
      expect(rec.phases[1].name).toBe("implement");
      expect(rec.phases[1].subagents).toHaveLength(4);
      expect(rec.result).toEqual({
        count: 4,
        outputs: ["DONE:alpha", "DONE:beta", "DONE:gamma", "DONE:delta"],
        hasArtifactHeading: true,
      });
      expect(rec.artifactPath).toBe(`workflow-out/${details.workflowId}.md`);
      const artifactContent = readFileSync(join(h.workspace, rec.artifactPath!), "utf8");
      expect(artifactContent).toContain("dynamic-fanout");
      expect(artifactContent).toContain("DONE:delta");
    } finally {
      await h.shutdown();
    }
  });

  test("supports allowFailure with phase.resume and workflow_resume checkpoint skipping", async () => {
    const h = await createWorkflowHarness();
    try {
      h.triggerTurnStart("telegram:-100888");
      const startRes = await h.callTool("workflow_run", {
        name: "checkpoint-resume",
        script: `
          const p1 = await wf.phase("prepare", async (p) => {
            const r = await p.spawn({ agent: "worker", task: "[ECHO:phase1]" });
            return { text: r.summary.trim(), runId: r.runId };
          });

          const p2 = await wf.phase("execute", async (p) => {
            const first = await p.spawn({ agent: "worker", task: "[FAIL_ONCE]", allowFailure: true });
            if (first.ok) return { recovered: false };
            const recovered = await p.resume(first.runId, { instruction: "继续完成" });
            throw new Error("故意中断以验证 workflow_resume 检查点：" + recovered.summary.trim());
          });

          return { p1, p2 };
        `,
      });
      const { workflowId } = startRes.details as { workflowId: string };
      const firstPrompt = await waitFor(() => h.prompts[0], "首次失败通知");
      expect(firstPrompt.text).toContain("失败");
      expect(firstPrompt.text).toContain("RESUMED_OK");

      const failedRec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)!;
      expect(failedRec.status).toBe("failed");
      expect(failedRec.phases[0].status).toBe("completed");
      const phase1RunId = failedRec.phases[0].subagents[0].runId;
      expect(failedRec.phases[1].status).toBe("failed");

      // 使用修正后的脚本恢复：prepare 阶段应命中检查点直接跳过，不新派发子代理。
      await h.callTool("workflow_resume", {
        workflowId,
        script: `
          const p1 = await wf.phase("prepare", async (p) => {
            const r = await p.spawn({ agent: "worker", task: "[ECHO:should-not-run]" });
            return { text: r.summary.trim(), runId: r.runId };
          });

          const p2 = await wf.phase("execute", async (p) => {
            const prevCount = p.previousRuns.length;
            const r = await p.spawn({ agent: "worker", task: "[ECHO:phase2-fixed]" });
            return { prevCount, text: r.summary.trim() };
          });

          return { p1, p2 };
        `,
      });

      const secondPrompt = await waitFor(() => h.prompts[1], "恢复完成通知");
      expect(secondPrompt.text).toContain("已完成");
      const doneRec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)!;
      expect(doneRec.status).toBe("completed");
      expect(doneRec.resumeCount).toBe(1);
      expect(doneRec.result).toEqual({
        p1: { text: "DONE:phase1", runId: phase1RunId },
        p2: { prevCount: 2, text: "DONE:phase2-fixed" },
      });
      // prepare 阶段仍保持原 runId，未重复派发。
      expect(doneRec.phases[0].subagents).toHaveLength(1);
      expect(doneRec.phases[0].subagents[0].runId).toBe(phase1RunId);
    } finally {
      await h.shutdown();
    }
  });

  test("cancels running workflow and stops active subagents without sending completion notification", async () => {
    const h = await createWorkflowHarness();
    try {
      h.triggerTurnStart("telegram:-100777");
      const startRes = await h.callTool("workflow_run", {
        name: "cancel-me",
        script: `
          return await wf.phase("slow-phase", async (p) => {
            const r = await p.spawn({ agent: "worker", task: "[DELAY:8000][ECHO:slow]" });
            return r.summary;
          });
        `,
      });
      const { workflowId } = startRes.details as { workflowId: string };
      await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId);
        return rec && rec.phases[0]?.subagents.length === 1;
      }, "子代理启动");

      await h.callTool("workflow_cancel", { workflowId, reason: "测试手动取消" });

      const rec = await waitFor(() => {
        const r = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId);
        return r && r.status === "cancelled" ? r : null;
      }, "工作流进入 cancelled");
      expect(rec.error).toContain("测试手动取消");
      await new Promise((r) => setTimeout(r, 100));
      expect(h.prompts).toHaveLength(0);
    } finally {
      await h.shutdown();
    }
  });

  test("guards against infinite loops, nested phases, arbitrary artifact reads and subagent recursion", async () => {
    const h = await createWorkflowHarness();
    try {
      // 子代理会话拒绝调用 workflow_run。
      await expect(
        h.callTool("workflow_run", { name: "blocked", script: "return 1;" }, "subagent-sa-123"),
      ).rejects.toThrow(/子代理会话不能启动工作流/);

      h.triggerTurnStart("telegram:-100666");

      // 嵌套 phase 报错。
      const nestedRes = await h.callTool("workflow_run", {
        name: "nested-phase",
        script: `
          return await wf.phase("outer", async () => {
            return await wf.phase("inner", async () => 1);
          });
        `,
      });
      const nestedId = (nestedRes.details as { workflowId: string }).workflowId;
      const nestedRec = await waitFor(() => {
        const r = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), nestedId);
        return r && r.status === "failed" ? r : null;
      }, "嵌套阶段失败");
      expect(nestedRec.error).toContain("不支持在阶段 outer 内部嵌套阶段 inner");

      // 越权读取工作区文件被拒绝。
      const readRes = await h.callTool("workflow_run", {
        name: "bad-artifact-read",
        script: `return await wf.readArtifact("../../../etc/passwd");`,
      });
      const readId = (readRes.details as { workflowId: string }).workflowId;
      const readRec = await waitFor(() => {
        const r = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), readId);
        return r && r.status === "failed" ? r : null;
      }, "越权读取失败");
      expect(readRec.error).toContain("只能读取本工作流已产生子代理的产物文件");

      // 同步死循环被强制中断，不卡死主进程。
      const loopRes = await h.callTool("workflow_run", {
        name: "infinite-loop",
        script: `while (true) {}`,
      });
      const loopId = (loopRes.details as { workflowId: string }).workflowId;
      const loopRec = await waitFor(() => {
        const r = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), loopId);
        return r && r.status === "failed" ? r : null;
      }, "死循环中断", 6000);
      expect(loopRec.error).toMatch(/超过|interrupted/);

      // eval、Function、AsyncFunction、GeneratorFunction、AsyncGeneratorFunction 均被禁用，常规函数与 instanceof Function 正常。
      const dynRes = await h.callTool("workflow_run", {
        name: "block-dynamic-eval",
        script: `
          const blocked = [];
          const probes = [
            ["eval", () => eval("1 + 1")],
            ["indirect-eval", () => (0, eval)("1 + 1")],
            ["Function", () => Function("return 1")()],
            ["new-Function", () => new Function("return 1")()],
            ["arrow-ctor", () => (() => {}).constructor("return 1")()],
            ["async-ctor", () => (async () => {}).constructor("return 1")()],
            ["gen-ctor", () => (function* () {}).constructor("return 1")()],
            ["async-gen-ctor", () => (async function* () {}).constructor("return 1")()],
          ];
          for (const [label, run] of probes) {
            try {
              run();
            } catch (err) {
              blocked.push({ label, msg: String(err && err.message || err) });
            }
          }
          function* gen() { yield 42; }
          async function* agen() { yield 99; }
          const agenFirst = (await agen().next()).value;
          return {
            blockedCount: blocked.length,
            allMatched: blocked.every((b) => b.msg.includes("禁止使用 eval 或 Function")),
            instanceofOk: (() => 1) instanceof Function,
            genValue: gen().next().value,
            agenValue: agenFirst,
          };
        `,
      });
      const dynId = (dynRes.details as { workflowId: string }).workflowId;
      const dynRec = await waitFor(() => {
        const r = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), dynId);
        return r && r.status === "completed" ? r : null;
      }, "动态求值拦截验证完成");
      expect(dynRec.result).toEqual({
        blockedCount: 8,
        allMatched: true,
        instanceofOk: true,
        genValue: 42,
        agenValue: 99,
      });
    } finally {
      await h.shutdown();
    }
  });

  test("reconciles stale running workflow records on session_start", async () => {
    const root = makeTempDir("bb-wf-stale-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const storeDir = workflowStoreDir(agentDir, workspace);
    writeWorkflowRecord(storeDir, {
      workflowId: "wf-stale-1",
      name: "interrupted-before-restart",
      origin: "telegram:-100555",
      cwd: workspace,
      script: "return 1;",
      status: "running",
      role: "member",
      startedAt: Date.now() - 5000,
      updatedAt: Date.now() - 5000,
      timeoutMs: 60_000,
      maxSubagents: 8,
      maxConcurrency: 2,
      resumeCount: 0,
      subagentCount: 1,
      turns: 0,
      toolCalls: 0,
      totalTokens: 0,
      phases: [
        {
          key: "step1",
          name: "step1",
          index: 0,
          status: "running",
          startedAt: Date.now() - 4000,
          subagents: [
            {
              runId: "sa-stale-1",
              agent: "worker",
              status: "running",
              resumable: false,
              turns: 0,
              toolCalls: 0,
              totalTokens: 0,
              resumeCount: 0,
              startedAt: Date.now() - 4000,
            },
          ],
        },
      ],
      logs: [],
    });

    setEnv("PI_CODING_AGENT_DIR", agentDir);
    setEnv("BEARBOT_WORKSPACE_DIR", workspace);
    setEnv("BEARBOT_TRIAL", undefined);
    setEnv("BEARBOT_AGENT_SOCKET", "");

    const harness: ExtensionFactory = (pi: ExtensionAPI) => {
      pi.events.on(BEARBOT_CONNECT_EVENT, (data: unknown) => {
        (data as BearbotConnectRequest).resolve({
          apiVersion: 1,
          workspace: { dir: workspace },
          trial: false,
          onMessage: () => () => {},
          onAction: () => () => {},
          onTurnStart: () => () => {},
          onTurnEnd: () => () => {},
          onBindingsChange: () => () => {},
          use: () => () => {},
          useOutbound: () => () => {},
          prompt: async () => {},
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
        });
      });
    };

    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir,
      extensionFactories: [
        { name: "bearbot-harness", factory: harness },
        { name: "bearbot-subagent", factory: bearbotSubagent },
        { name: "bearbot-workflow", factory: bearbotWorkflow },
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
    await session.bindExtensions({});
    try {
      const rec = readWorkflowRecord(storeDir, "wf-stale-1")!;
      expect(existsSync(join(storeDir, "wf-stale-1.json"))).toBe(true);
      expect(rec.status).toBe("cancelled");
      expect(rec.phases[0].status).toBe("cancelled");
      expect(rec.phases[0].subagents[0].status).toBe("stopped");
      expect(rec.phases[0].subagents[0].resumable).toBe(true);
    } finally {
      session.dispose();
    }
  });

  test("supports phase.start handle stop, enforces maxSubagents quota, and replays from fromPhase", async () => {
    const h = await createWorkflowHarness();
    try {
      h.triggerTurnStart("telegram:-100444");
      const startRes = await h.callTool("workflow_run", {
        name: "handle-and-quota",
        maxSubagents: 2,
        script: `
          const p1 = await wf.phase("p1", async (p) => {
            const handle = await p.start({ agent: "worker", task: "[DELAY:4000][ECHO:stopme]", allowFailure: true });
            await handle.stop("提前停止");
            const r = await handle.wait();
            return { stoppedRunId: r.runId, status: r.status };
          });

          const p2 = await wf.phase("p2", async (p) => {
            await p.spawn({ agent: "worker", task: "[ECHO:second]" });
            // 第三次超过 maxSubagents: 2 应报错失败
            await p.spawn({ agent: "worker", task: "[ECHO:third]" });
            return "unreachable";
          });

          return { p1, p2 };
        `,
      });
      const { workflowId } = startRes.details as { workflowId: string };
      const failedPrompt = await waitFor(() => h.prompts[0], "超额失败通知");
      expect(failedPrompt.text).toContain("已达上限 2");

      const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)!;
      expect(rec.status).toBe("failed");
      expect(rec.phases[0].status).toBe("completed");
      expect((rec.phases[0].output as { status: string }).status).toBe("stopped");
      expect(rec.phases[1].status).toBe("failed");

      // 使用 fromPhase: "p1" 清除 p1 检查点并重跑（新脚本只用 2 次子代理）。
      await h.callTool("workflow_resume", {
        workflowId,
        fromPhase: "p1",
        script: `
          const p1 = await wf.phase("p1", async (p) => {
            const r = await p.spawn({ agent: "worker", task: "[ECHO:p1-replayed]" });
            return { text: r.summary.trim() };
          });
          const p2 = await wf.phase("p2", async (p) => {
            const r = await p.spawn({ agent: "worker", task: "[ECHO:p2-replayed]" });
            return { text: r.summary.trim() };
          });
          return { p1, p2 };
        `,
      });
      const donePrompt = await waitFor(() => h.prompts[1], "fromPhase 恢复完成通知");
      expect(donePrompt.text).toContain("已完成");
      const doneRec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)!;
      expect(doneRec.result).toEqual({
        p1: { text: "DONE:p1-replayed" },
        p2: { text: "DONE:p2-replayed" },
      });
    } finally {
      await h.shutdown();
    }
  });

  test("inherits workflow role from starting and resuming turns", async () => {
    const h = await createWorkflowHarness();
    try {
      h.triggerTurnStart("telegram:-100333", "member");
      const started = await h.callTool("workflow_run", {
        name: "role-inheritance",
        script: `throw new Error("member start failure");`,
      });
      const { workflowId } = started.details as { workflowId: string };
      const firstPrompt = await waitFor(() => h.prompts[0], "member 启动失败通知");
      expect(firstPrompt.role).toBe("member");
      expect(readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)?.role).toBe("member");

      h.triggerTurnStart("telegram:-100333", "admin");
      await h.callTool("workflow_resume", {
        workflowId,
        script: `throw new Error("admin resume failure");`,
      });
      const secondPrompt = await waitFor(() => h.prompts[1], "admin 恢复失败通知");
      expect(secondPrompt.role).toBe("admin");
      expect(readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)?.role).toBe("admin");

      h.triggerTurnStart("telegram:-100333", "member");
      await h.callTool("workflow_resume", {
        workflowId,
        script: `return { done: true };`,
      });
      const thirdPrompt = await waitFor(() => h.prompts[2], "member 恢复完成通知");
      expect(thirdPrompt.role).toBe("member");
      const finalRec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)!;
      expect(finalRec.status).toBe("completed");
      expect(finalRec.role).toBe("member");
      expect(finalRec.result).toEqual({ done: true });
    } finally {
      await h.shutdown();
    }
  });

  test("falls back to member role for legacy or invalid workflow records", () => {
    const root = makeTempDir("bb-wf-legacy-");
    const storeDir = workflowStoreDir(join(root, "agent"), join(root, "workspace"));
    mkdirSync(storeDir, { recursive: true });
    const base = {
      workflowId: "wf-legacy-1",
      name: "legacy",
      origin: "telegram:1",
      cwd: "",
      script: "return 1;",
      status: "failed",
      startedAt: 1,
      updatedAt: 2,
      timeoutMs: 60_000,
      maxSubagents: 8,
      maxConcurrency: 2,
      resumeCount: 0,
      subagentCount: 0,
      turns: 0,
      toolCalls: 0,
      totalTokens: 0,
      phases: [],
      logs: [],
    };
    writeFileSync(join(storeDir, "wf-legacy-1.json"), JSON.stringify(base));
    expect(readWorkflowRecord(storeDir, "wf-legacy-1")?.role).toBe("member");
    writeFileSync(join(storeDir, "wf-legacy-1.json"), JSON.stringify({ ...base, role: "system" }));
    expect(readWorkflowRecord(storeDir, "wf-legacy-1")?.role).toBe("member");
    writeFileSync(join(storeDir, "wf-legacy-1.json"), JSON.stringify({ ...base, role: "admin" }));
    expect(readWorkflowRecord(storeDir, "wf-legacy-1")?.role).toBe("admin");
  });

  test("allows phase.resume to continue a completed subagent with instruction and rejects empty instruction", async () => {
    const h = await createWorkflowHarness();
    try {
      h.triggerTurnStart("telegram:-100445");
      const startRes = await h.callTool("workflow_run", {
        name: "resume-completed-subagent",
        script: `
          const first = await wf.phase("draft", async (p) => {
            const r = await p.spawn({ agent: "worker", task: "[ECHO:initial-draft]" });
            return { runId: r.runId, resumable: r.resumable, summary: r.summary.trim() };
          });

          const followUp = await wf.phase("polish", async (p) => {
            let missingErr = "";
            try {
              await p.resume(first.runId);
            } catch (err) {
              missingErr = String(err);
            }
            const resumed = await p.resume(first.runId, { instruction: "补充细节并收尾" });
            return {
              missingErr,
              runId: resumed.runId,
              ok: resumed.ok,
              resumable: resumed.resumable,
              resumeCount: resumed.resumeCount,
              summary: resumed.summary.trim(),
            };
          });

          return { first, followUp };
        `,
      });
      const { workflowId } = startRes.details as { workflowId: string };
      const donePrompt = await waitFor(() => h.prompts[0], "已完成子代理继续执行工作流通知");
      expect(donePrompt.text).toContain("已完成");
      const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)!;
      expect(rec.status).toBe("completed");
      const result = rec.result as {
        first: { runId: string; resumable: boolean; summary: string };
        followUp: { missingErr: string; runId: string; ok: boolean; resumable: boolean; resumeCount: number; summary: string };
      };
      expect(result.first.resumable).toBe(true);
      expect(result.followUp.missingErr).toContain("instruction");
      expect(result.followUp.runId).toBe(result.first.runId);
      expect(result.followUp.ok).toBe(true);
      expect(result.followUp.resumable).toBe(true);
      expect(result.followUp.resumeCount).toBe(1);
      expect(result.followUp.summary).toBe("RESUMED_OK:2");
    } finally {
      await h.shutdown();
    }
  });

  test("submitWorkflow offloads execution without waking main session, does not leak lastOrigin, and sees deferred parent tools via prepareLoadout", async () => {
    const h = await createWorkflowHarness();
    try {
      // 主会话此前活跃在某个聊天线程，但程序化提交未传 origin 时绝不串线继承它。
      h.triggerTurnStart("telegram:-100888");
      const handle = await h.submit({
        name: "offload-review",
        input: { target: "module-x" },
        script: `
          const res = await wf.phase("run", async (p) => {
            const r = await p.spawn({
              agent: "worker",
              label: "offload-worker",
              task: "[ECHO:" + wf.input.target + "]",
              extraTools: ["host_deferred_ping"],
            });
            return { runId: r.runId, summary: r.summary.trim() };
          });
          return res;
        `,
      });

      const done = await handle.done;
      expect(done.workflowId).toBe(handle.workflowId);
      expect(done.status).toBe("completed");
      expect(done.resumable).toBe(false);
      expect(done.subagentCount).toBe(1);
      expect(done.result).toMatchObject({ summary: "DONE:module-x" });
      expect(done.artifactPath).toBe(`workflow-out/${handle.workflowId}.md`);
      expect(existsSync(join(h.workspace, done.artifactPath))).toBe(true);

      const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), handle.workflowId)!;
      expect(rec.status).toBe("completed");
      expect(rec.origin).toBe("");
      expect(rec.role).toBe("member");
      expect(h.prompts).toEqual([]);
    } finally {
      await h.shutdown();
    }
  });

  test("submitWorkflow preserves explicit origin, supports cancel via handle, and settles failures without main-session prompt", async () => {
    const h = await createWorkflowHarness();
    try {
      const slow = await h.submit({
        name: "offload-cancel",
        origin: "telegram:-100555",
        script: `
          return await wf.phase("wait", async (p) => {
            await p.spawn({ agent: "worker", task: "[DELAY:8000] [ECHO:slow]" });
            return { ok: true };
          });
        `,
      });

      await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), slow.workflowId);
        return rec && rec.phases.length === 1;
      }, "程序化工作流进入阶段");

      const listRes = await h.callTool("workflow_list", {});
      expect((listRes.content[0] as { text: string }).text).toContain(slow.workflowId);

      slow.cancel("扩展主动取消");
      const cancelled = await slow.done;
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.resumable).toBe(true);
      expect(cancelled.error).toContain("扩展主动取消");

      const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), slow.workflowId)!;
      expect(rec.origin).toBe("telegram:-100555");

      const failing = await h.submit({
        name: "offload-fail",
        script: `throw new Error("boom-from-offload");`,
      });
      const failed = await failing.done;
      expect(failed.status).toBe("failed");
      expect(failed.resumable).toBe(true);
      expect(failed.error).toContain("boom-from-offload");
      expect(h.prompts).toEqual([]);
    } finally {
      await h.shutdown();
    }
  });

  test("bearbot-workflow:submit enforces validation, apiVersion, concurrent maxWorkflows reservation, unloaded, trial, and shutdown checks", async () => {
    // 1. bearbot-workflow 未加载时立即拒绝
    const unloaded = await createWorkflowHarness({ withWorkflowExtension: false });
    try {
      await expect(
        unloaded.submit({ name: "missing", script: "return 1;" }),
      ).rejects.toThrow(/bearbot-workflow 未加载/);
    } finally {
      await unloaded.shutdown();
    }

    // 2. 试运行中拒绝提交
    const trialHarness = await createWorkflowHarness({ trial: true });
    try {
      await expect(
        trialHarness.submit({ name: "in-trial", script: "return 1;" }),
      ).rejects.toThrow(/试运行中不能启动工作流/);
    } finally {
      await trialHarness.shutdown();
    }

    // 3. 校验错误、版本不匹配、并发配额防竞争与会话关闭收敛
    const h = await createWorkflowHarness({ maxWorkflows: 2 });
    try {
      await expect(h.submit({ name: "   ", script: "return 1;" })).rejects.toThrow(/name 不能为空/);
      await expect(h.submit({ name: "a".repeat(81), script: "return 1;" })).rejects.toThrow(/长度不能超过 80/);
      await expect(h.submit({ name: "bad-syntax", script: "const x = ;" })).rejects.toThrow(/语法错误/);

      // 不支持的 apiVersion 通过 accept 拒绝，不抛未捕获异常
      let versionPromise: Promise<WorkflowSubmitHandle> | undefined;
      h.callerPi.events.emit(BEARBOT_WORKFLOW_SUBMIT_EVENT, {
        apiVersion: 2,
        name: "bad-ver",
        script: "return 1;",
        accept: (p: Promise<WorkflowSubmitHandle>) => { versionPromise = p; },
      });
      expect(versionPromise).toBeDefined();
      await expect(versionPromise!).rejects.toThrow(/不支持的 API 版本/);

      // 并发提交 3 个耗时工作流，上限 2 时必须恰好 2 个成功、1 个因上限被拒
      const slowScript = `await wf.sleep(5000); return { ok: true };`;
      const settled = await Promise.allSettled([
        h.submit({ name: "conc-1", script: slowScript }),
        h.submit({ name: "conc-2", script: slowScript }),
        h.submit({ name: "conc-3", script: slowScript }),
      ]);
      const fulfilled = settled.filter((r): r is PromiseFulfilledResult<WorkflowSubmitHandle> => r.status === "fulfilled");
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(fulfilled).toHaveLength(2);
      expect(rejected).toHaveLength(1);
      expect(String(rejected[0].reason)).toContain("已达上限 2");

      // session_shutdown 会中止运行中的工作流并使 done 返回 cancelled，关闭后再提交直接拒绝
      const donePromises = fulfilled.map((f) => f.value.done);
      await h.emitShutdown();
      const afterShutdown = await Promise.all(donePromises);
      for (const item of afterShutdown) {
        expect(item.status).toBe("cancelled");
        expect(item.resumable).toBe(true);
      }
      await expect(h.submit({ name: "after-close", script: "return 1;" })).rejects.toThrow(/尚未就绪或会话已关闭/);
      await h.shutdown();
      await expect(h.submit({ name: "after-dispose", script: "return 1;" })).rejects.toThrow(/stale/);
      expect(h.prompts).toEqual([]);
    } finally {
      await h.shutdown();
    }
  });

  test("apply-before listener blocks only while workflows are running", async () => {
    const h = await createWorkflowHarness();
    try {
      const request = { summary: "修改", origin: "telegram:1", requester: "telegram:1", force: false };
      expect(emitApplyBefore(h.callerPi, request)).toEqual([]);
      h.callerPi.events.emit(BEARBOT_APPLY_BEFORE_EVENT, null);
      h.callerPi.events.emit(BEARBOT_APPLY_BEFORE_EVENT, { apiVersion: 2 });
      expect(emitApplyBefore(h.callerPi, request)).toEqual([]);

      const started = await h.callTool("workflow_run", {
        name: "apply-guard",
        script: "await wf.sleep(5000); return { ok: true };",
      });
      const workflowId = (started.details as { workflowId: string }).workflowId;
      const blockers = emitApplyBefore(h.callerPi, request);
      expect(blockers).toHaveLength(1);
      expect(blockers[0]?.source).toBe("bearbot-workflow");
      expect(blockers[0]?.message).toContain("1 个正在运行的工作流");
      expect(blockers[0]?.message).toContain(workflowId);

      await h.callTool("workflow_cancel", { workflowId, reason: "测试结束" });
      await waitFor(
        () => (emitApplyBefore(h.callerPi, request).length === 0 ? true : undefined),
        "取消工作流后不再登记 blocker",
      );
    } finally {
      await h.shutdown();
    }
  });

  test("apply-before listener blocks during workflow script validation window", async () => {
    const h = await createWorkflowHarness();
    try {
      const request = { summary: "修改", origin: "telegram:1", requester: "telegram:1", force: false };
      // 校验尚未完成时 pendingSubmits > 0，running 仍为空，也必须阻止 apply。
      const pendingRun = h.callTool("workflow_run", { name: "pending-validation", script: "const x = ;" });
      const pendingBlockers = emitApplyBefore(h.callerPi, request);
      expect(pendingBlockers).toHaveLength(1);
      expect(pendingBlockers[0]?.source).toBe("bearbot-workflow");
      expect(pendingBlockers[0]?.message).toContain("正在准备或校验中的工作流");
      await expect(pendingRun).rejects.toThrow(/语法错误/);
      expect(emitApplyBefore(h.callerPi, request)).toEqual([]);

      const pendingSubmit = h.submit({ name: "pending-submit-validation", script: "const x = ;" });
      const submitBlockers = emitApplyBefore(h.callerPi, request);
      expect(submitBlockers).toHaveLength(1);
      expect(submitBlockers[0]?.message).toContain("正在准备或校验中的工作流");
      await expect(pendingSubmit).rejects.toThrow(/语法错误/);
      expect(emitApplyBefore(h.callerPi, request)).toEqual([]);
    } finally {
      await h.shutdown();
    }
  });

  test("launch tools are sequential and reject new work once apply is scheduled", async () => {
    const h = await createWorkflowHarness();
    try {
      expect(h.tools.get("workflow_run")?.executionMode).toBe("sequential");
      expect(h.tools.get("workflow_resume")?.executionMode).toBe("sequential");
      const store = workflowStoreDir(h.agentDir, h.workspace);
      writeWorkflowRecord(store, {
        workflowId: "wf-resume-after-apply",
        name: "resume-after-apply",
        origin: "",
        cwd: h.workspace,
        script: "return 1;",
        status: "failed",
        role: "member",
        startedAt: 1000,
        updatedAt: 1000,
        timeoutMs: 60_000,
        maxSubagents: 8,
        maxConcurrency: 2,
        resumeCount: 0,
        subagentCount: 0,
        turns: 0,
        toolCalls: 0,
        totalTokens: 0,
        phases: [],
        logs: [],
      });
      h.callerPi.events.emit("bearbot:apply-scheduled", {
        apiVersion: 1,
        summary: "测试",
        origin: "telegram:1",
        requester: "telegram:1",
        force: false,
      });
      await expect(h.callTool("workflow_run", { name: "after-apply", script: "return 1;" }))
        .rejects.toThrow(/已安排本轮结束后重启/);
      await expect(h.submit({ name: "after-apply-submit", script: "return 1;" }))
        .rejects.toThrow(/已安排本轮结束后重启/);
      await expect(h.callTool("workflow_resume", { workflowId: "wf-resume-after-apply" }))
        .rejects.toThrow(/已安排本轮结束后重启/);
    } finally {
      await h.shutdown();
    }
  });

  test("same-batch apply then workflow_run rejects launch; workflow_run then apply is blocked", async () => {
    const applyFirstServer = await startScriptedOpenAIServer({
      toolCalls: [
        { id: "call-apply", name: "bearbot_apply", arguments: { summary: "批次修改" } },
        { id: "call-wf", name: "workflow_run", arguments: { name: "blocked-in-batch", script: "return 1;" } },
      ],
    });
    try {
      const h = await createWorkflowHarness({
        withApplyTool: true,
        agentModel: await createLocalModel(applyFirstServer.baseUrl),
      });
      try {
        await h.prompt("apply first");
        const applyResult = applyFirstServer.toolResults.find((r) => r.toolCallId === "call-apply");
        const wfResult = applyFirstServer.toolResults.find((r) => r.toolCallId === "call-wf");
        expect(applyResult?.content).toContain("已安排，本轮结束后重启");
        expect(wfResult?.content).toContain("已安排本轮结束后重启");
        const listRes = await h.callTool("workflow_list", {});
        expect((listRes.details as { workflows: unknown[] }).workflows).toEqual([]);
      } finally {
        await h.shutdown();
      }
    } finally {
      await applyFirstServer.close();
    }

    const launchFirstServer = await startScriptedOpenAIServer({
      toolCalls: [
        { id: "call-wf", name: "workflow_run", arguments: { name: "running-in-batch", script: "await wf.sleep(3000); return 1;" } },
        { id: "call-apply", name: "bearbot_apply", arguments: { summary: "批次修改" } },
      ],
    });
    try {
      const h = await createWorkflowHarness({
        withApplyTool: true,
        agentModel: await createLocalModel(launchFirstServer.baseUrl),
      });
      try {
        await h.prompt("launch first");
        const wfResult = launchFirstServer.toolResults.find((r) => r.toolCallId === "call-wf");
        const applyResult = launchFirstServer.toolResults.find((r) => r.toolCallId === "call-apply");
        expect(wfResult?.content).toContain("已异步启动工作流");
        expect(applyResult?.content).toContain("应用被阻止");
        expect(applyResult?.content).toContain("bearbot-workflow");
      } finally {
        await h.shutdown();
      }
    } finally {
      await launchFirstServer.close();
    }
  }, 30_000);
});
