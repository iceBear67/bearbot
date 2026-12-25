import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, BuildSystemPromptOptions, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
  submitWorkflow,
  type PromptRequest,
  type WorkflowSubmitHandle,
  type WorkflowSubmitRequest,
} from "../../../sdk/index.ts";
import bearbotSubagent from "../../bearbot-subagent/index.ts";
import { FORBIDDEN_SUBAGENT_TOOLS } from "../../bearbot-subagent/src/definitions.ts";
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
import { normalizeAskRequest, resolveAskReply, type WorkflowPendingAsk } from "../src/ask.ts";
import { readWorkflowRecord, workflowStoreDir, type WorkflowRecord } from "../src/store.ts";

const ACP_WORKER = fileURLToPath(new URL("./test-acp-worker.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

interface AskHarness {
  root: string;
  workspace: string;
  agentDir: string;
  prompts: PromptRequest[];
  diagnostics: { level: "error" | "warning"; message: string; detail?: string }[];
  tools: Map<string, ToolDefinition>;
  callerPi: ExtensionAPI;
  callTool(name: string, params: Record<string, unknown>, sessionIdOverride?: string): Promise<AgentToolResult<unknown>>;
  submit(request: WorkflowSubmitRequest): Promise<WorkflowSubmitHandle>;
  triggerTurnStart(origin: string, role?: "admin" | "member"): void;
  triggerTurnEnd(): void;
  emitBeforeAgentStart(): Promise<unknown>;
  emitShutdown(): Promise<void>;
  shutdown(): Promise<void>;
}

async function createAskHarness(options: {
  root?: string;
  uiIngestSocket?: string;
} = {}): Promise<AskHarness> {
  const root = options.root ?? scope.tempDir("bb-wf-ask-");
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const workerPath = join(workspace, ".pi", "agents", "worker.md");
  if (!existsSync(workerPath)) {
    writeFileSync(
      workerPath,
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
  }

  scope.setEnvs({
    PI_CODING_AGENT_DIR: agentDir,
    BEARBOT_WORKSPACE_DIR: workspace,
    BEARBOT_UI_INGEST_SOCKET: options.uiIngestSocket,
    BEARBOT_TRIAL: undefined,
  });

  const registeredTools = new Map<string, ToolDefinition>();
  let callerPi!: ExtensionAPI;
  const harness = createBearbotHarness({ workspace });

  const { session, errors } = await startExtensionSession({
    cwd: workspace,
    agentDir,
    extensionFactories: [
      { name: "bearbot-harness", factory: harness.factory },
      { name: "bearbot-subagent", factory: captureTools(registeredTools, bearbotSubagent) },
      { name: "bearbot-workflow", factory: captureTools(registeredTools, bearbotWorkflow) },
      { name: "caller-harness", factory: (pi: ExtensionAPI) => { callerPi = pi; } },
    ],
  });
  expect(errors).toEqual([]);

  const { callTool } = createToolCaller({ tools: registeredTools, cwd: workspace, session });
  let shutdownEmitted = false;
  let disposed = false;
  const emitShutdown = async (): Promise<void> => {
    if (shutdownEmitted) return;
    shutdownEmitted = true;
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  };
  return {
    root,
    workspace,
    agentDir,
    prompts: harness.prompts,
    diagnostics: harness.diagnostics,
    tools: registeredTools,
    callerPi,
    callTool,
    submit: (request) => submitWorkflow(callerPi, request),
    triggerTurnStart: (origin, role = "admin") => harness.triggerTurnStart({ origin, role, senders: [], messages: [] }),
    triggerTurnEnd: () => harness.triggerTurnEnd(),
    emitBeforeAgentStart: () =>
      session.extensionRunner.emitBeforeAgentStart(
        { messageType: "user", prompt: "继续" },
        { sections: {}, contextFiles: [] } as unknown as BuildSystemPromptOptions,
      ),
    emitShutdown,
    shutdown: async () => {
      if (disposed) return;
      disposed = true;
      await emitShutdown();
      session.dispose();
    },
  };
}

function getStatusDetails(res: AgentToolResult<unknown>): { workflow: WorkflowRecord; pendingAsk?: WorkflowPendingAsk } {
  return res.details as { workflow: WorkflowRecord; pendingAsk?: WorkflowPendingAsk };
}

async function waitForAsync<T>(fn: () => Promise<T | undefined | null | false>, label = "condition", timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`等待超时：${label}`);
}

describe("bearbot-workflow in-process ask", () => {
  test("p.ask suspends in memory, keeps running subagent alive, wakes main session, enforces role isolation, and does not propagate ask events to daemon", async () => {
    const root = scope.tempDir("bb-wf-ask-daemon-");
    const socketPath = join(root, "agent.sock");
    const reportedEvents: Array<{ workflowId: string; kind: string; message?: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/v1/workflows/event") {
          reportedEvents.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { workflowId: string; kind: string; message?: string });
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await listenServer(server, socketPath);
    scope.addCleanup(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));

    const h = await createAskHarness({ root, uiIngestSocket: socketPath });
    try {
      h.triggerTurnStart("telegram:admin-chat", "admin");
      const started = await h.callTool("workflow_run", {
        name: "ask-in-phase",
        script: `
          return await wf.phase("decide", async (p) => {
            const bg = await p.start({ agent: "worker", task: "[DELAY:120] [ECHO:bg-finished]" });
            const choice = await p.ask({
              question: "确认采用哪个方案？",
              context: "影响 2 个模块",
              options: [
                { id: "opt-a", label: "方案 A", description: "改动小" },
                { id: "opt-b", label: "方案 B", description: "统一重构" },
              ],
            });
            const bgRes = await bg.wait();
            return { choice, bgSummary: bgRes.summary };
          });
        `,
      });
      const workflowId = (started.details as { workflowId: string }).workflowId;

      // 等待内存中的 pendingAsk 出现，且磁盘状态保持 running（无 waiting 磁盘态）
      const pending = await waitForAsync(async () => {
        const st = getStatusDetails(await h.callTool("workflow_status", { workflowId }));
        return st.pendingAsk ?? null;
      }, "p.ask pendingAsk");

      expect(pending.phase).toBe("decide");
      expect(pending.question).toBe("确认采用哪个方案？");
      expect(pending.options).toHaveLength(2);

      const statusRes = await h.callTool("workflow_status", { workflowId });
      const statusDetails = getStatusDetails(statusRes);
      expect(statusDetails.workflow.status).toBe("running");
      expect(statusDetails.workflow.phases).toHaveLength(1);
      expect(statusDetails.workflow.phases[0]!.status).toBe("running");
      expect(statusRes.content[0]?.type === "text" ? statusRes.content[0].text : "").toContain("等待答复");

      const listRes = await h.callTool("workflow_list", {});
      expect(listRes.content[0]?.type === "text" ? listRes.content[0].text : "").toContain(`待答复(${pending.askId})`);

      // 主会话收到带继承 admin 角色的唤醒 prompt
      const askPrompt = await waitFor(
        () => h.prompts.find((p) => p.text.includes(pending.askId)) ?? null,
        "ask wakeup prompt",
      );
      expect(askPrompt.role).toBe("admin");
      expect(askPrompt.origin).toBe("telegram:admin-chat");
      expect(askPrompt.text).toContain("workflow_reply");

      // before_agent_start：admin 回合可见，member 回合不可见
      const adminBefore = await h.emitBeforeAgentStart() as { messages?: Array<{ content?: string }> } | undefined;
      expect(JSON.stringify(adminBefore)).toContain(pending.askId);

      h.triggerTurnStart("telegram:member-chat", "member");
      const memberBefore = await h.emitBeforeAgentStart() as { messages?: Array<{ content?: string }> } | undefined;
      expect(JSON.stringify(memberBefore)).not.toContain(pending.askId);

      // member 回合不能答复 admin 工作流，子代理会话也被拒
      await expect(
        h.callTool("workflow_reply", { workflowId, option: "opt-a" }),
      ).rejects.toThrow(/仅管理员回合/);
      await expect(
        h.callTool("workflow_reply", { workflowId, option: "opt-a" }, "subagent-sa-123"),
      ).rejects.toThrow(/子代理会话/);
      expect(FORBIDDEN_SUBAGENT_TOOLS).toContain("workflow_reply");

      // 切回 admin 回合，答复选项并附带补充说明
      h.triggerTurnStart("telegram:admin-chat", "admin");
      await h.callTool("workflow_reply", {
        workflowId,
        askId: pending.askId,
        option: "opt-a",
        note: "先按最小范围改",
      });

      const done = await waitForAsync(async () => {
        const rec = getStatusDetails(await h.callTool("workflow_status", { workflowId })).workflow;
        return rec.status === "completed" ? rec : null;
      }, "workflow completed");

      const result = done.result as {
        choice: {
          askId: string;
          answered: boolean;
          timedOut: boolean;
          answer: string;
          selectedOption?: { id: string; label: string };
          note?: string;
          source: string;
        };
        bgSummary: string;
      };
      expect(result.choice.askId).toBe(pending.askId);
      expect(result.choice.answered).toBe(true);
      expect(result.choice.timedOut).toBe(false);
      expect(result.choice.answer).toBe("方案 A");
      expect(result.choice.selectedOption).toEqual({ id: "opt-a", label: "方案 A", description: "改动小" });
      expect(result.choice.note).toBe("先按最小范围改");
      expect(result.choice.source).toBe("tool");
      expect(result.bgSummary).toContain("bg-finished");

      // 产物文件包含主管提问与决策记录
      expect(done.artifactPath).toBeTruthy();
      const artifact = readFileSync(join(h.workspace, done.artifactPath!), "utf8");
      expect(artifact).toContain("## 主管提问与决策记录");
      expect(artifact).toContain("确认采用哪个方案？");
      expect(artifact).toContain("方案 A — 先按最小范围改");

      // 守护进程事件流不含 ask_created / ask_resolved（只含普通 log 等标准事件）
      await waitFor(
        () => (reportedEvents.some((e) => e.workflowId === workflowId && e.kind === "completed") ? true : null),
        "daemon completed event",
      );
      expect(reportedEvents.some((e) => e.kind === "ask_created" || e.kind === "ask_resolved")).toBe(false);
      expect(reportedEvents.some((e) => e.workflowId === workflowId && e.kind === "log" && e.message?.includes(pending.askId))).toBe(true);
    } finally {
      await h.shutdown();
    }
  });

  test("member workflow wakes with member role, rejects invalid options/askId, and resolves via workflow_reply", async () => {
    const h = await createAskHarness();
    try {
      h.triggerTurnStart("telegram:member-group", "member");
      const started = await h.callTool("workflow_run", {
        name: "member-ask",
        script: `
          const res = await wf.ask({
            question: "选择目标环境？",
            options: ["staging", "prod"],
            allowFreeText: false,
          });
          return res;
        `,
      });
      const workflowId = (started.details as { workflowId: string }).workflowId;

      const pending = await waitForAsync(async () => {
        return getStatusDetails(await h.callTool("workflow_status", { workflowId })).pendingAsk ?? null;
      }, "member ask pending");

      // 唤醒保持 member 角色，不提权到 admin
      const askPrompt = await waitFor(
        () => h.prompts.find((p) => p.text.includes(pending.askId)) ?? null,
        "member ask prompt",
      );
      expect(askPrompt.role).toBe("member");
      expect(askPrompt.origin).toBe("telegram:member-group");

      // member 回合可见该 member 工作流的待答复提问
      const before = await h.emitBeforeAgentStart() as { messages?: Array<{ content?: string }> } | undefined;
      expect(JSON.stringify(before)).toContain(pending.askId);

      // 不允许自由文本、错误的 askId 均被拒绝
      await expect(
        h.callTool("workflow_reply", { workflowId, answer: "dev" }),
      ).rejects.toThrow(/不允许自由文本/);
      await expect(
        h.callTool("workflow_reply", { workflowId, askId: "a00000000", option: "1" }),
      ).rejects.toThrow(/askId 不匹配/);

      // 正在等待答复时调用 workflow_resume 给出明确提示
      await expect(
        h.callTool("workflow_resume", { workflowId }),
      ).rejects.toThrow(/workflow_reply/);

      // 用 1-based 序号答复
      await h.callTool("workflow_reply", { workflowId, option: "2" });

      const done = await waitForAsync(async () => {
        const rec = getStatusDetails(await h.callTool("workflow_status", { workflowId })).workflow;
        return rec.status === "completed" ? rec : null;
      }, "member ask completed");

      expect(done.result).toMatchObject({
        askId: pending.askId,
        answered: true,
        timedOut: false,
        answer: "prod",
        selectedOption: { id: "opt_2", label: "prod" },
        source: "tool",
      });
    } finally {
      await h.shutdown();
    }
  });

  test("timeoutMs honors onTimeout strategies: default, return, and fail", async () => {
    const h = await createAskHarness();
    try {
      h.triggerTurnStart("telegram:admin-chat", "admin");

      const r1 = await h.callTool("workflow_run", {
        name: "ask-timeout-default-and-return",
        script: `
          const a = await wf.ask({
            question: "默认回退测试",
            options: [{ id: "safe", label: "保守方案" }],
            timeoutMs: 80,
            onTimeout: "default",
            defaultAnswer: "safe",
          });
          const b = await wf.ask({
            question: "返回超时态测试",
            timeoutMs: 80,
            onTimeout: "return",
          });
          return { a, b };
        `,
      });
      const id1 = (r1.details as { workflowId: string }).workflowId;
      const done1 = await waitForAsync(async () => {
        const rec = getStatusDetails(await h.callTool("workflow_status", { workflowId: id1 })).workflow;
        return rec.status === "completed" ? rec : null;
      }, "default/return completed");
      expect(done1.result).toMatchObject({
        a: { answered: false, timedOut: true, answer: "保守方案", selectedOption: { id: "safe", label: "保守方案" }, source: "timeout" },
        b: { answered: false, timedOut: true, answer: "", source: "timeout" },
      });

      const r2 = await h.callTool("workflow_run", {
        name: "ask-timeout-fail",
        script: `
          return await wf.ask({
            question: "超时失败测试",
            timeoutMs: 80,
            onTimeout: "fail",
          });
        `,
      });
      const id2 = (r2.details as { workflowId: string }).workflowId;
      const done2 = await waitForAsync(async () => {
        const rec = getStatusDetails(await h.callTool("workflow_status", { workflowId: id2 })).workflow;
        return rec.status === "failed" ? rec : null;
      }, "timeout fail");
      expect(done2.error).toContain("等待答复超时");
    } finally {
      await h.shutdown();
    }
  });

  test("workflow_cancel and session_shutdown cancel pending ask cleanly and preserve completed phase checkpoints", async () => {
    const root = scope.tempDir("bb-wf-ask-cancel-");
    const h = await createAskHarness({ root });
    let shutdownWorkflowId = "";
    try {
      h.triggerTurnStart("telegram:admin-chat", "admin");

      // 1) workflow_cancel 中止正在等待答复的工作流
      const r1 = await h.callTool("workflow_run", {
        name: "ask-cancel",
        script: `return await wf.ask({ question: "等待取消？" });`,
      });
      const id1 = (r1.details as { workflowId: string }).workflowId;
      await waitForAsync(async () => getStatusDetails(await h.callTool("workflow_status", { workflowId: id1 })).pendingAsk ?? null, "ask-cancel pending");
      await h.callTool("workflow_cancel", { workflowId: id1, reason: "人工放弃" });
      const cancelled = await waitForAsync(async () => {
        const rec = getStatusDetails(await h.callTool("workflow_status", { workflowId: id1 })).workflow;
        return rec.status === "cancelled" ? rec : null;
      }, "ask-cancel cancelled");
      expect(cancelled.asks?.[0]?.status).toBe("cancelled");

      // 2) session_shutdown 中止等待中的工作流并保留已完成阶段检查点
      const r2 = await h.callTool("workflow_run", {
        name: "ask-shutdown",
        script: `
          const p1 = await wf.phase("prepare", async () => ({ prepared: true }));
          const decision = await wf.ask({ question: "重启前暂停" });
          return { p1, decision };
        `,
      });
      shutdownWorkflowId = (r2.details as { workflowId: string }).workflowId;
      await waitForAsync(
        async () => getStatusDetails(await h.callTool("workflow_status", { workflowId: shutdownWorkflowId })).pendingAsk ?? null,
        "ask-shutdown pending",
      );
    } finally {
      await h.shutdown();
    }

    const storeDir = workflowStoreDir(h.agentDir, h.workspace);
    const persisted = readWorkflowRecord(storeDir, shutdownWorkflowId);
    expect(persisted?.status).toBe("cancelled");
    expect(persisted?.asks?.[0]?.status).toBe("cancelled");
    expect(persisted?.phases[0]?.name).toBe("prepare");
    expect(persisted?.phases[0]?.status).toBe("completed");
    expect(persisted?.phases[0]?.output).toEqual({ prepared: true });
  });

  test("rejects concurrent wf.ask, aborts p.ask on phase timeout, and validates workflow_reply error states and free-text/label replies", async () => {
    const h = await createAskHarness();
    try {
      h.triggerTurnStart("telegram:admin-chat", "admin");

      // 1) workflow_reply error states: unknown workflowId, completed workflow, running workflow without active ask
      await expect(
        h.callTool("workflow_reply", { workflowId: "wf-does-not-exist", answer: "ok" }),
      ).rejects.toThrow("找不到工作流：wf-does-not-exist");

      const doneHandle = await h.submit({ name: "quick-done", script: `return "ok";` });
      await doneHandle.done;
      await expect(
        h.callTool("workflow_reply", { workflowId: doneHandle.workflowId, answer: "ok" }),
      ).rejects.toThrow("没有待答复的提问");

      const busyHandle = await h.submit({ name: "busy-no-ask", script: `await wf.sleep(5000); return 1;` });
      await expect(
        h.callTool("workflow_reply", { workflowId: busyHandle.workflowId, answer: "ok" }),
      ).rejects.toThrow("当前没有待答复的提问");
      busyHandle.cancel();
      await busyHandle.done;

      // 2) concurrent wf.ask rejected while one ask is already pending
      const concHandle = await h.submit({
        name: "concurrent-ask",
        script: `
          const first = wf.ask({ question: "第一个问题？" });
          let secondErr = "";
          try {
            await wf.ask({ question: "第二个并发问题？" });
          } catch (e) {
            secondErr = String(e);
          }
          const ans = await first;
          return { secondErr, ans };
        `,
      });
      const concPending = await waitForAsync(
        async () => getStatusDetails(await h.callTool("workflow_status", { workflowId: concHandle.workflowId })).pendingAsk ?? null,
        "concurrent ask pending",
      );
      expect(concPending.question).toBe("第一个问题？");
      // Reply using free-text answer (no preset options)
      await expect(
        h.callTool("workflow_reply", { workflowId: concHandle.workflowId, option: "1" }),
      ).rejects.toThrow("当前提问没有预设选项");
      await h.callTool("workflow_reply", {
        workflowId: concHandle.workflowId,
        answer: "自由文本决定",
        note: "附带说明",
      });
      const concDone = await concHandle.done;
      expect(concDone.status).toBe("completed");
      expect(concDone.result).toMatchObject({
        secondErr: expect.stringContaining("同一时刻不能并发发起多个提问"),
        ans: { answered: true, answer: "自由文本决定", note: "附带说明", source: "tool" },
      });

      // 3) phase-level timeoutMs aborts p.ask and records timed_out ask
      const phaseTimeoutHandle = await h.submit({
        name: "phase-timeout-ask",
        script: `
          return await wf.phase("short-phase", { timeoutMs: 80 }, async (p) => {
            return await p.ask({ question: "阶段超时前不会收到答复" });
          });
        `,
      });
      const phaseTimeoutDone = await phaseTimeoutHandle.done;
      expect(phaseTimeoutDone.status).toBe("failed");
      const phaseTimeoutRec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), phaseTimeoutHandle.workflowId)!;
      expect(phaseTimeoutRec.phases[0]?.status).toBe("timed_out");
      expect(phaseTimeoutRec.asks?.[0]?.status).toBe("timed_out");
    } finally {
      await h.shutdown();
    }
  });

  test("normalizeAskRequest and resolveAskReply validate invalid inputs, option labels, and free-text branches", () => {
    expect(() => normalizeAskRequest(null)).toThrow("ask 参数必须是对象");
    expect(() => normalizeAskRequest({ question: "  " })).toThrow("非空字符串 question");
    expect(() => normalizeAskRequest({ question: "q", context: 123 as never })).toThrow("context 必须是字符串");
    expect(() => normalizeAskRequest({ question: "q", options: "bad" as never })).toThrow("options 必须是数组");
    expect(() => normalizeAskRequest({
      question: "q",
      options: [{ id: "dup", label: "A" }, { id: "dup", label: "B" }],
    })).toThrow("重复的 id：dup");
    expect(() => normalizeAskRequest({ question: "q", allowFreeText: false })).toThrow("必须提供至少一个 options");
    expect(() => normalizeAskRequest({ question: "q", timeoutMs: 0 })).toThrow("timeoutMs 必须是正整数");
    expect(() => normalizeAskRequest({ question: "q", onTimeout: "invalid" as never })).toThrow("onTimeout 只能是");
    expect(() => normalizeAskRequest({ question: "q", onTimeout: "default" })).toThrow("必须提供非空 defaultAnswer");
    expect(() => normalizeAskRequest({
      question: "q",
      options: ["A", "B"],
      allowFreeText: false,
      onTimeout: "default",
      defaultAnswer: "C",
    })).toThrow("defaultAnswer 必须匹配预设选项之一");

    const pending: WorkflowPendingAsk = {
      askId: "a12345678",
      question: "选择部署方式",
      options: [
        { id: "canary", label: "灰度发布", description: "先 10%" },
        { id: "full", label: "全量发布" },
      ],
      allowFreeText: true,
      onTimeout: "fail",
      askedAt: 1000,
    };

    // Match by label via answer, with note
    const byLabel = resolveAskReply(pending, { answer: "灰度发布", note: "夜间执行" }, 2000);
    expect(byLabel).toMatchObject({
      status: "answered",
      answer: "灰度发布",
      selectedOption: { id: "canary", label: "灰度发布", description: "先 10%" },
      note: "夜间执行",
    });

    // Match by option with answer serving as note when note omitted
    const optionWithExtra = resolveAskReply(pending, { option: "全量发布", answer: "直接推主干" }, 2000);
    expect(optionWithExtra).toMatchObject({
      answer: "全量发布",
      selectedOption: { id: "full", label: "全量发布" },
      note: "直接推主干",
    });

    // Free-text answer not matching any preset option when allowFreeText=true
    const freeText = resolveAskReply(pending, { answer: "先暂缓发布" }, 2000);
    expect(freeText.answer).toBe("先暂缓发布");
    expect(freeText.selectedOption).toBeUndefined();

    // Invalid option and missing both option/answer
    expect(() => resolveAskReply(pending, { option: "nonexistent" })).toThrow("无效选项");
    expect(() => resolveAskReply(pending, {})).toThrow("请提供 option 或 answer");
  });

  test("submitWorkflow without origin records a diagnostic when asking and resolves via workflow_reply without waking main session on completion", async () => {
    const h = await createAskHarness();
    try {
      const handle = await h.submit({
        name: "programmatic-ask",
        script: `
          const res = await wf.ask({ question: "程序化提问", options: ["同意", "拒绝"] });
          return { answer: res.answer };
        `,
      });

      const pending = await waitForAsync(
        async () => getStatusDetails(await h.callTool("workflow_status", { workflowId: handle.workflowId })).pendingAsk ?? null,
        "programmatic ask pending",
      );
      await waitFor(
        () => h.diagnostics.find((d) => d.message.includes(pending.askId)) ?? null,
        "missing origin diagnostic",
      );
      expect(h.prompts).toHaveLength(0);

      h.triggerTurnStart("telegram:admin-chat", "admin");
      await h.callTool("workflow_reply", { workflowId: handle.workflowId, option: "1" });
      const result = await handle.done;
      expect(result.status).toBe("completed");
      expect(result.result).toEqual({ answer: "同意" });
      expect(h.prompts).toHaveLength(0);
    } finally {
      await h.shutdown();
    }
  });
});
