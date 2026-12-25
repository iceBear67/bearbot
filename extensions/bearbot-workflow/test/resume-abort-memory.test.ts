import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { submitWorkflow, type PromptRequest, type WorkflowSubmitHandle, type WorkflowSubmitRequest } from "../../../sdk/index.ts";
import bearbotSubagent from "../../bearbot-subagent/index.ts";
import { readRunRecord, subagentSessionDir } from "../../bearbot-subagent/src/resume.ts";
import {
  captureTools,
  createBearbotHarness,
  createTestModelRegistry,
  createTestScope,
  createToolCaller,
  startExtensionSession,
  startJsonHttpServer,
  waitFor,
  writeOpenAISse,
  writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import bearbotWorkflow from "../index.ts";
import { MAX_MEMORY_STORE_BYTES, WorkflowMemoryManager, workflowMemoryDir } from "../src/memory.ts";
import { readWorkflowRecord, workflowStoreDir, type WorkflowRecord } from "../src/store.ts";

const ACP_WORKER = fileURLToPath(new URL("./test-acp-worker.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

interface HarnessOptions {
  withPiModel?: boolean;
  onPiRequest?: (body: {
    model?: string;
    messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>;
    tools?: Array<{ function?: { name?: string } }>;
  }, hitIndex: number) => { toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>; text?: string };
}

async function createHarness(options: HarnessOptions = {}) {
  const root = scope.tempDir("bb-wf-ext-", true);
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
      "env:",
      "  SECRET_TOKEN: super-secret-acp-value",
      "---",
      "你是测试 ACP 子代理。",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(workspace, ".pi", "agents", "pi-worker.md"),
    [
      "---",
      "name: pi-worker",
      "description: 测试 pi 子代理",
      "tools: read",
      "---",
      "你是测试 pi 子代理。",
    ].join("\n"),
    "utf8",
  );

  let model: ReturnType<Awaited<ReturnType<typeof createTestModelRegistry>>["find"]> | undefined;
  let modelRegistry: Awaited<ReturnType<typeof createTestModelRegistry>> | undefined;
  const piRequests: Array<{ tools: string[]; messages: Array<{ role?: string; content?: unknown }> }> = [];

  if (options.withPiModel) {
    let hitCount = 0;
    const server = await startJsonHttpServer((_req, res, rawBody) => {
      hitCount += 1;
      const parsed = JSON.parse(rawBody) as {
        model?: string;
        messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const toolNames = (parsed.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean);
      piRequests.push({ tools: toolNames, messages: parsed.messages ?? [] });
      const decision = options.onPiRequest?.(parsed, hitCount) ?? { text: `pi-ok-${hitCount}` };
      if (decision.toolCalls && decision.toolCalls.length > 0) {
        writeOpenAISse(res, [
          {
            id: `chatcmpl-${hitCount}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: parsed.model ?? "test-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: decision.toolCalls.map((tc, index) => ({
                    index,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                  })),
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: `chatcmpl-${hitCount}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: parsed.model ?? "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ]);
        return;
      }
      writeOpenAITextSse(res, `chatcmpl-${hitCount}`, parsed.model ?? "test-model", decision.text ?? `pi-done-${hitCount}`);
    }, scope);

    modelRegistry = await createTestModelRegistry({
      alpha: { baseUrl: server.baseUrlFor("alpha"), models: ["test-model"] },
    });
    model = modelRegistry.find("alpha", "test-model")!;
  }

  scope.setEnvs({
    PI_CODING_AGENT_DIR: agentDir,
    BEARBOT_WORKSPACE_DIR: workspace,
    BEARBOT_TRIAL: undefined,
  });

  const tools = new Map<string, ToolDefinition>();
  let callerPi!: ExtensionAPI;
  const harness = createBearbotHarness({ workspace, classifier: "disabled" });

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

  const { callTool } = createToolCaller({
    tools,
    cwd: workspace,
    session,
    ...(model ? { model } : {}),
    ...(modelRegistry ? { modelRegistry } : {}),
  });

  return {
    root,
    workspace,
    agentDir,
    storeDir: workflowStoreDir(agentDir, workspace),
    prompts: harness.prompts as PromptRequest[],
    piRequests,
    triggerTurnStart: (origin: string, role: "admin" | "member" = "admin") =>
      harness.triggerTurnStart({ origin, role, senders: [], messages: [] }),
    callTool,
    submit: (req: WorkflowSubmitRequest): Promise<WorkflowSubmitHandle> => submitWorkflow(callerPi, req),
  };
}

describe("workflow single-agent resume API (p.startResume & external runId)", () => {
  test("supports non-blocking p.startResume with prompt string, steer/stop, orphan cleanup, and resuming external standalone subagents", async () => {
    const h = await createHarness();
    h.triggerTurnStart("telegram:-100900");

    // 1. Dispatch a standalone subagent outside any workflow and wait for it to finish
    const standalone = await h.callTool("subagent", { agent: "worker", task: "[ECHO:standalone-origin]" });
    const externalRunId = (standalone.details as { runId: string }).runId;
    await waitFor(() => h.prompts.length >= 1, "standalone subagent finished");

    // 2. Workflow resumes that external subagent via p.resume(runId, promptString) and p.startResume(runId, promptString)
    const done = await (await h.submit({
      name: "resume-external-and-startResume",
      input: { externalRunId },
      script: `
        const r1 = await wf.phase("resume-string", async (p) => {
          const resumed = await p.resume(wf.input.externalRunId, "基于独立运行继续处理");
          return { runId: resumed.runId, ok: resumed.ok, summary: resumed.summary.trim() };
        });

        const r2 = await wf.phase("startResume-steer", async (p) => {
          const handle = await p.startResume(wf.input.externalRunId, "[DELAY:5000] 继续并等待引导");
          await wf.sleep(80);
          await handle.steer("改走新方向");
          const res = await handle.wait();
          return { runId: res.runId, summary: res.summary.trim() };
        });

        const r3 = await wf.phase("startResume-orphan", async (p) => {
          const orphan = await p.startResume(wf.input.externalRunId, "[DELAY:8000] 未等待的恢复");
          return { startedId: orphan.runId };
        });

        return { r1, r2, r3 };
      `,
    })).done;

    expect(done.status).toBe("completed");
    expect(done.result).toEqual({
      r1: { runId: externalRunId, ok: true, summary: "RESUMED_OK:2" },
      r2: { runId: externalRunId, summary: "STEERED:改走新方向" },
      r3: { startedId: externalRunId },
    });

    const rec = readWorkflowRecord(h.storeDir, done.workflowId)!;
    expect(rec.logs.some((l) => l.level === "warn" && l.message.includes("仍有未等待的子代理"))).toBe(true);
  }, 30_000);
});

describe("workflow_abort tool for workflow-launched subagents", () => {
  test("ACP subagent calling workflow_abort immediately halts workflow, stops siblings, redacts secrets, notifies supervisor, and preserves checkpoints", async () => {
    const h = await createHarness();
    h.triggerTurnStart("telegram:-100901", "admin");

    const startRes = await h.callTool("workflow_run", {
      name: "abort-from-acp",
      script: `
        const p1 = await wf.phase("prepare", async (p) => {
          const r = await p.spawn({ agent: "worker", label: "prep", task: "[ECHO:prepared]" });
          return { summary: r.summary.trim() };
        });

        // 即使脚本使用 allowFailure + try/catch，子代理调用 workflow_abort 也必须彻底中止整个工作流
        await wf.phase("work", async (p) => {
          try {
            const slow = await p.start({ agent: "worker", label: "sibling", task: "[DELAY:10000][ECHO:never]", allowFailure: true });
            const aborter = await p.start({
              agent: "worker",
              label: "aborter",
              task: '[CALL_TOOL:workflow_abort:{"reason":"依赖接口契约冲突 super-secret-acp-value","details":"需要主管确认版本策略"}]',
              allowFailure: true,
            });
            await Promise.all([slow.wait(), aborter.wait()]);
          } catch {
            // 故意吞掉异常以验证宿主中止不可被脚本绕过
          }
          return "should-not-complete";
        });

        return { p1 };
      `,
    });
    const { workflowId } = startRes.details as { workflowId: string };

    const prompt = await waitFor(() => h.prompts[0], "子代理中止工作流后通知主管");
    expect(prompt.origin).toBe("telegram:-100901");
    expect(prompt.role).toBe("admin");
    expect(prompt.text).toContain("子代理主动中止");
    expect(prompt.text).toContain("依赖接口契约冲突");
    expect(prompt.text).toContain("需要主管确认版本策略");
    expect(prompt.text).not.toContain("super-secret-acp-value");

    const rec = readWorkflowRecord(h.storeDir, workflowId)!;
    expect(rec.status).toBe("failed");
    expect(rec.abortedBy).toBeDefined();
    expect(rec.abortedBy?.agent).toBe("worker");
    expect(rec.abortedBy?.phase).toBe("work");
    expect(rec.abortedBy?.reason).toContain("依赖接口契约冲突");
    expect(rec.abortedBy?.reason).not.toContain("super-secret-acp-value");
    expect(rec.abortedBy?.details).toBe("需要主管确认版本策略");
    expect(rec.phases[0].status).toBe("completed");
    expect(rec.phases[1].status).toBe("failed");

    const statusRes = await h.callTool("workflow_status", { workflowId });
    expect((statusRes.content[0] as { text: string }).text).toContain("子代理主动中止");

    const artifact = readFileSync(join(h.workspace, rec.artifactPath!), "utf8");
    expect(artifact).toContain("## 子代理主动中止");
    expect(artifact).toContain("需要主管确认版本策略");
    expect(artifact).not.toContain("super-secret-acp-value");

    // 已完成阶段检查点被保留，可用 workflow_resume 继续
    await h.callTool("workflow_resume", {
      workflowId,
      script: `
        const p1 = await wf.phase("prepare", async () => { throw new Error("should reuse checkpoint"); });
        const p2 = await wf.phase("work", async (p) => {
          const r = await p.spawn({ agent: "worker", task: "[ECHO:recovered-after-abort]" });
          return { summary: r.summary.trim() };
        });
        return { p1, p2 };
      `,
    });
    const secondPrompt = await waitFor(() => h.prompts[1], "恢复后完成通知");
    expect(secondPrompt.text).toContain("已完成");
    const resumedRec = readWorkflowRecord(h.storeDir, workflowId)!;
    expect(resumedRec.status).toBe("completed");
    expect(resumedRec.result).toEqual({
      p1: { summary: "DONE:prepared" },
      p2: { summary: "DONE:recovered-after-abort" },
    });
  }, 30_000);

  test("submitWorkflow returns structured abortedBy without waking main session", async () => {
    const h = await createHarness();
    h.triggerTurnStart("telegram:-100902", "admin");

    const res = await (await h.submit({
      name: "offload-abort",
      script: `
        return await wf.phase("check", async (p) => {
          return await p.spawn({
            agent: "worker",
            task: '[CALL_TOOL:workflow_abort:{"reason":"上游数据缺失"}]',
          });
        });
      `,
    })).done;

    expect(res.status).toBe("failed");
    expect(res.resumable).toBe(true);
    expect(res.abortedBy?.agent).toBe("worker");
    expect(res.abortedBy?.phase).toBe("check");
    expect(res.abortedBy?.reason).toBe("上游数据缺失");
    expect(h.prompts).toHaveLength(0);
  }, 30_000);
});

describe("workflow shared memory (default store, isolation, persistence, and pi backend)", () => {
  test("shares default text buffer across agents/phases, isolates via wf.memory.use / phase / spec memoryStore, redacts ACP secrets, and persists across workflow_resume", async () => {
    const h = await createHarness();
    h.triggerTurnStart("telegram:-100903", "admin");

    const firstDone = await (await h.submit({
      name: "memory-isolation-and-persistence",
      script: `
        const initialName = wf.memory.name;
        wf.memory.write("# 初始决策\\n- 采用方案 A");

        // 阶段 1：默认使用 "default"，子代理写入并读取；同阶段单个子代理通过 spec.memoryStore 隔离到 "branch-x"
        const p1 = await wf.phase("default-and-branch", async (p) => {
          const writer = await p.spawn({
            agent: "worker",
            label: "writer-default",
            task: '[CALL_TOOL:workflow_memory_write:{"content":"已验证方案 A，不要尝试方案 B（super-secret-acp-value）"}]',
          });
          const readerDefault = await p.spawn({
            agent: "worker",
            label: "reader-default",
            task: '[CALL_TOOL:workflow_memory_read:{}]',
          });
          const writerBranch = await p.spawn({
            agent: "worker",
            label: "writer-branch",
            memoryStore: "branch-x",
            task: '[CALL_TOOL:workflow_memory_write:{"content":"分支 X 的独立记录"}]',
          });
          const readerBranch = await p.spawn({
            agent: "worker",
            label: "reader-branch",
            memoryStore: "branch-x",
            task: '[CALL_TOOL:workflow_memory_read:{}]',
          });
          return {
            phaseStore: p.memory.name,
            writerDefault: wf.parseJson(writer.summary),
            readerDefault: wf.parseJson(readerDefault.summary),
            writerBranch: wf.parseJson(writerBranch.summary),
            readerBranch: wf.parseJson(readerBranch.summary),
          };
        });

        // 切换工作流默认存储到 "review-ctx"，不影响原有 "default"
        const reviewStore = wf.memory.use("review-ctx");
        const switchedName = wf.memory.name;
        reviewStore.append("审查上下文已初始化");

        // 阶段 2：继承切换后的 "review-ctx"；阶段 3 用 options.memoryStore 单独隔离到 "phase-iso"
        const p2 = await wf.phase("uses-switched", async (p) => {
          const r = await p.spawn({ agent: "worker", task: '[CALL_TOOL:workflow_memory_read:{}]' });
          return { store: p.memory.name, read: wf.parseJson(r.summary) };
        });

        const p3 = await wf.phase("phase-isolated", { memoryStore: "phase-iso" }, async (p) => {
          p.memory.write("仅本阶段可见");
          const r = await p.spawn({ agent: "worker", task: '[CALL_TOOL:workflow_memory_read:{}]' });
          return { store: p.memory.name, read: wf.parseJson(r.summary) };
        });

        // 确认 wf.memory.store("default") 不改变当前默认存储名
        const defaultSnapshot = wf.memory.store("default").read();
        const afterStorePeekName = wf.memory.name;
        const stores = wf.memory.stores();

        // 故意在阶段 4 失败以验证 workflow_resume 跨恢复保留共享记忆文件
        await wf.phase("pause-for-resume", async () => {
          throw new Error("checkpoint-pause");
        });

        return { initialName, switchedName, afterStorePeekName, stores, defaultSnapshot, p1, p2, p3 };
      `,
    })).done;

    expect(firstDone.status).toBe("failed");
    const rec1 = readWorkflowRecord(h.storeDir, firstDone.workflowId)!;
    expect(rec1.phases[0].status).toBe("completed");
    expect(rec1.phases[1].status).toBe("completed");
    expect(rec1.phases[2].error).toBeUndefined();
    expect(rec1.phases[2].status).toBe("completed");
    expect(rec1.memoryStores).toEqual(["default", "branch-x", "phase-iso", "review-ctx"]);

    const p1Out = rec1.phases[0].output as {
      phaseStore: string;
      readerDefault: { result: string; listed: string[] };
      readerBranch: { result: string };
    };
    expect(p1Out.phaseStore).toBe("default");
    expect(p1Out.readerDefault.listed).toContain("workflow_memory_read");
    expect(p1Out.readerDefault.listed).toContain("workflow_memory_write");
    expect(p1Out.readerDefault.listed).toContain("workflow_abort");
    expect(p1Out.readerDefault.result).toContain("采用方案 A");
    expect(p1Out.readerDefault.result).toContain("已验证方案 A，不要尝试方案 B");
    expect(p1Out.readerDefault.result).not.toContain("super-secret-acp-value");
    expect(p1Out.readerDefault.result).not.toContain("分支 X 的独立记录");
    expect(p1Out.readerBranch.result).toContain("分支 X 的独立记录");
    expect(p1Out.readerBranch.result).not.toContain("采用方案 A");

    const p2Out = rec1.phases[1].output as { store: string; read: { result: string } };
    expect(p2Out.store).toBe("review-ctx");
    expect(p2Out.read.result).toContain("审查上下文已初始化");
    expect(p2Out.read.result).not.toContain("采用方案 A");

    const p3Out = rec1.phases[2].output as { store: string; read: { result: string } };
    expect(p3Out.store).toBe("phase-iso");
    expect(p3Out.read.result).toContain("仅本阶段可见");
    expect(p3Out.read.result).not.toContain("审查上下文已初始化");

    // 确认内存文件落盘在 <storeDir>/<workflowId>.memory/
    expect(existsSync(join(h.storeDir, `${firstDone.workflowId}.memory`, "default.md"))).toBe(true);
    expect(existsSync(join(h.storeDir, `${firstDone.workflowId}.memory`, "branch-x.md"))).toBe(true);

    // 恢复工作流：验证磁盘上的共享记忆在恢复后依然完整可读，并且可校验非法存储名与体积上限
    await h.callTool("workflow_resume", {
      workflowId: firstDone.workflowId,
      script: `
        await wf.phase("default-and-branch", async () => { throw new Error("skip"); });
        await wf.phase("uses-switched", async () => { throw new Error("skip"); });
        await wf.phase("phase-isolated", { memoryStore: "phase-iso" }, async () => { throw new Error("skip"); });
        return await wf.phase("pause-for-resume", async (p) => {
          const persistedDefault = wf.memory.store("default").read();
          const persistedBranch = wf.memory.store("branch-x").read();
          const agentRead = await p.spawn({ agent: "worker", task: '[CALL_TOOL:workflow_memory_read:{}]' });
          let badNameErr = "";
          try { wf.memory.use("../escape"); } catch (e) { badNameErr = String(e); }
          let oversizeErr = "";
          try { wf.memory.store("big").write("x".repeat(${MAX_MEMORY_STORE_BYTES + 1})); } catch (e) { oversizeErr = String(e); }
          return {
            persistedDefaultHasPlan: persistedDefault.includes("已验证方案 A"),
            persistedBranchHasNote: persistedBranch.includes("分支 X 的独立记录"),
            agentReadHasPlan: wf.parseJson(agentRead.summary).result.includes("已验证方案 A"),
            stores: wf.memory.stores(),
            badNameErr,
            oversizeErr,
          };
        });
      `,
    });

    const resumedRec = await waitFor(() => {
      const r = readWorkflowRecord(h.storeDir, firstDone.workflowId);
      return r && r.resumeCount === 1 && r.status === "completed" ? r : null;
    }, "恢复后共享记忆持久化验证完成");

    const resumedResult = resumedRec.result as {
      persistedDefaultHasPlan: boolean;
      persistedBranchHasNote: boolean;
      agentReadHasPlan: boolean;
      stores: string[];
      badNameErr: string;
      oversizeErr: string;
    };
    expect(resumedResult.persistedDefaultHasPlan).toBe(true);
    expect(resumedResult.persistedBranchHasNote).toBe(true);
    expect(resumedResult.agentReadHasPlan).toBe(true);
    expect(resumedResult.stores).toContain("default");
    expect(resumedResult.stores).toContain("branch-x");
    expect(resumedResult.badNameErr).toContain("名称不合法");
    expect(resumedResult.oversizeErr).toContain("超过上限");
  }, 30_000);

  test("pi backend subagents receive and execute workflow_memory_write, workflow_memory_read, and workflow_abort", async () => {
    const h = await createHarness({
      withPiModel: true,
      onPiRequest: (body) => {
        const messages = body.messages ?? [];
        const hasToolResult = messages.some((m) => m.role === "tool");
        const firstUser = messages.find((m) => m.role === "user");
        const promptText = typeof firstUser?.content === "string" ? firstUser.content : JSON.stringify(firstUser?.content ?? "");
        if (!hasToolResult) {
          if (promptText.includes("PI_WRITE_MEMORY")) {
            return {
              toolCalls: [{ id: "call_mem_w", name: "workflow_memory_write", args: { content: "pi 代理决定使用 SQLite" } }],
            };
          }
          if (promptText.includes("PI_READ_MEMORY")) {
            return {
              toolCalls: [{ id: "call_mem_r", name: "workflow_memory_read", args: {} }],
            };
          }
          if (promptText.includes("PI_ABORT")) {
            return {
              toolCalls: [{ id: "call_abort", name: "workflow_abort", args: { reason: "pi 子代理发现阻塞问题", details: "缺少迁移权限" } }],
            };
          }
        }
        const toolMsg = [...messages].reverse().find((m) => m.role === "tool");
        const toolText = typeof toolMsg?.content === "string" ? toolMsg.content : JSON.stringify(toolMsg?.content ?? "");
        return { text: `TOOL_RESULT:${toolText}` };
      },
    });
    h.triggerTurnStart("telegram:-100904", "admin");

    // 1. pi 子代理通过 workflow_memory_write / workflow_memory_read 共享决策
    const memStart = await h.callTool("workflow_run", {
      name: "pi-shared-memory",
      script: `
        return await wf.phase("pi-collab", async (p) => {
          const w = await p.spawn({ agent: "pi-worker", task: "PI_WRITE_MEMORY" });
          const r = await p.spawn({ agent: "pi-worker", task: "PI_READ_MEMORY" });
          return {
            writerOut: w.summary,
            readerOut: r.summary,
            memoryText: wf.memory.read(),
          };
        });
      `,
    });
    const memWfId = (memStart.details as { workflowId: string }).workflowId;
    await waitFor(() => h.prompts.length >= 1, "pi 共享记忆工作流完成通知");
    const memRun = readWorkflowRecord(h.storeDir, memWfId)!;

    expect(memRun.error).toBeUndefined();
    expect(memRun.status).toBe("completed");
    const memRes = memRun.result as { writerOut: string; readerOut: string; memoryText: string };
    expect(memRes.memoryText).toContain("pi 代理决定使用 SQLite");
    expect(memRes.readerOut).toContain("pi 代理决定使用 SQLite");
    // 确认模型请求里确实注入了三个工作流工具且任务提示包含 <workflow-context>
    expect(h.piRequests[0].tools).toContain("workflow_memory_read");
    expect(h.piRequests[0].tools).toContain("workflow_memory_write");
    expect(h.piRequests[0].tools).toContain("workflow_abort");
    const firstUserPrompt = JSON.stringify(h.piRequests[0].messages.find((m) => m.role === "user")?.content ?? "");
    expect(firstUserPrompt).toContain("<workflow-context");

    // 2. pi 子代理调用 workflow_abort 中止工作流并通知主管
    const abortStart = await h.callTool("workflow_run", {
      name: "pi-abort-wf",
      script: `
        return await wf.phase("pi-abort", async (p) => {
          return await p.spawn({ agent: "pi-worker", task: "PI_ABORT" });
        });
      `,
    });
    const abortWfId = (abortStart.details as { workflowId: string }).workflowId;
    const notify = await waitFor(() => h.prompts[1], "pi 子代理中止通知");
    expect(notify.text).toContain("pi 子代理发现阻塞问题");
    expect(notify.text).toContain("缺少迁移权限");
    const abortRec = readWorkflowRecord(h.storeDir, abortWfId) as WorkflowRecord;
    expect(abortRec.status).toBe("failed");
    expect(abortRec.abortedBy?.agent).toBe("pi-worker");
    expect(abortRec.abortedBy?.reason).toBe("pi 子代理发现阻塞问题");
  }, 30_000);

  test("supports memory.clear(), replace/invalid/oversized workflow_memory_write, parallel p.spawnAll writes, and duplicate workflow_abort", async () => {
    const h = await createHarness({
      withPiModel: true,
      onPiRequest: (body) => {
        const messages = body.messages ?? [];
        const hasToolResult = messages.some((m) => m.role === "tool");
        const firstUser = messages.find((m) => m.role === "user");
        const promptText = typeof firstUser?.content === "string" ? firstUser.content : JSON.stringify(firstUser?.content ?? "");
        if (!hasToolResult && promptText.includes("PI_DOUBLE_ABORT")) {
          return {
            toolCalls: [
              { id: "call_abort_1", name: "workflow_abort", args: { reason: "首次中止" } },
              { id: "call_abort_2", name: "workflow_abort", args: { reason: "重复中止" } },
            ],
          };
        }
        return { text: "ok" };
      },
    });
    h.triggerTurnStart("telegram:-100905", "admin");

    // 1. memory.clear(), mode: "replace", invalid mode, oversize error, and parallel p.spawnAll writes
    const hugePayload = "m".repeat(MAX_MEMORY_STORE_BYTES + 16);
    const memDone = await (await h.submit({
      name: "memory-ops-and-parallel",
      input: { hugePayload },
      script: `
        wf.memory.write("初始内容");
        const beforeClear = wf.memory.read();
        wf.memory.clear();
        const afterClear = wf.memory.read();

        return await wf.phase("mem-edge", async (p) => {
          p.memory.write("阶段旧内容");
          p.memory.clear();
          const afterPhaseClear = p.memory.read();

          const replaced = await p.spawn({
            agent: "worker",
            task: '[CALL_TOOL:workflow_memory_write:{"content":"整篇替换后的内容","mode":"replace"}]',
          });
          const afterReplace = p.memory.read();

          const badMode = await p.spawn({
            agent: "worker",
            task: '[CALL_TOOL:workflow_memory_write:{"content":"x","mode":"overwrite"}]',
          });

          const oversized = await p.spawn({
            agent: "worker",
            task: '[CALL_TOOL:workflow_memory_write:' + JSON.stringify({ content: wf.input.hugePayload, mode: "replace" }) + ']',
          });

          // Parallel concurrent writes via p.spawnAll into a fresh store
          const parallelStore = wf.memory.store("parallel");
          await p.spawnAll([
            { agent: "worker", memoryStore: "parallel", task: '[CALL_TOOL:workflow_memory_write:{"content":"PARALLEL_ITEM_1"}]' },
            { agent: "worker", memoryStore: "parallel", task: '[CALL_TOOL:workflow_memory_write:{"content":"PARALLEL_ITEM_2"}]' },
            { agent: "worker", memoryStore: "parallel", task: '[CALL_TOOL:workflow_memory_write:{"content":"PARALLEL_ITEM_3"}]' },
          ], { concurrency: 3 });

          return {
            beforeClear,
            afterClear,
            afterPhaseClear,
            replaced: wf.parseJson(replaced.summary),
            afterReplace,
            badMode: wf.parseJson(badMode.summary),
            oversized: wf.parseJson(oversized.summary),
            parallelText: parallelStore.read(),
          };
        });
      `,
    })).done;

    expect(memDone.status).toBe("completed");
    const res = memDone.result as {
      beforeClear: string;
      afterClear: string;
      afterPhaseClear: string;
      replaced: { result: string; isError: boolean };
      afterReplace: string;
      badMode: { result: string; isError: boolean };
      oversized: { result: string; isError: boolean };
      parallelText: string;
    };
    expect(res.beforeClear).toBe("初始内容");
    expect(res.afterClear).toBe("");
    expect(res.afterPhaseClear).toBe("");
    expect(res.replaced.isError).toBe(false);
    expect(res.afterReplace).toBe("整篇替换后的内容");
    expect(res.badMode.isError).toBe(true);
    expect(res.badMode.result).toContain("mode 必须是 append 或 replace");
    expect(res.oversized.isError).toBe(true);
    expect(res.oversized.result).toContain("超过上限");
    expect(res.parallelText).toContain("PARALLEL_ITEM_1");
    expect(res.parallelText).toContain("PARALLEL_ITEM_2");
    expect(res.parallelText).toContain("PARALLEL_ITEM_3");

    // 2. Duplicate workflow_abort in a single turn hits alreadyStopping: true
    const dupStart = await h.callTool("workflow_run", {
      name: "duplicate-abort",
      script: `
        return await wf.phase("dup-abort-phase", async (p) => {
          return await p.spawn({ agent: "pi-worker", task: "PI_DOUBLE_ABORT" });
        });
      `,
    });
    const dupWfId = (dupStart.details as { workflowId: string }).workflowId;
    const dupNotify = await waitFor(() => h.prompts[0], "重复中止工作流通知");
    expect(dupNotify.text).toContain("首次中止");
    const dupAbort = readWorkflowRecord(h.storeDir, dupWfId) as WorkflowRecord;
    expect(dupAbort.status).toBe("failed");
    expect(dupAbort.abortedBy?.reason).toBe("首次中止");
    const saRec = readRunRecord(subagentSessionDir(h.agentDir, h.workspace), dupAbort.abortedBy!.runId)!;
    const sessionLog = readFileSync(saRec.sessionFile, "utf8");
    expect(sessionLog).toContain("已中止当前工作流并将异常情况反馈给主管");
    expect(sessionLog).toContain("当前工作流已处于中止流程中");
  }, 30_000);

  test("writeTextAtomic cleans up .tmp file when rename fails", () => {
    const storeDir = scope.tempDir("bb-wf-mem-atomic-", true);
    const wfId = "wf-atomic-fail";
    const memDir = workflowMemoryDir(storeDir, wfId);
    const mgr = new WorkflowMemoryManager(storeDir, wfId);
    mkdirSync(join(memDir, "blocked.md"), { recursive: true });

    expect(() => mgr.store("blocked").write("should fail")).toThrow();
    const leftovers = readdirSync(memDir).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
});
