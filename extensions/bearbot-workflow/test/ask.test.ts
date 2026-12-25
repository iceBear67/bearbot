import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, BuildSystemPromptOptions, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
  submitWorkflow,
  type ActionEvent,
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
import { WORKFLOW_ASK_ACTION_ID } from "../src/ask.ts";
import type { WorkflowDaemonCommand, WorkflowDaemonCommandResult } from "../src/commands.ts";
import { readWorkflowRecord, workflowStoreDir, writeWorkflowRecord, type WorkflowRecord } from "../src/store.ts";

const ACP_WORKER = fileURLToPath(new URL("./test-acp-worker.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

interface AskHarness {
  root: string;
  workspace: string;
  agentDir: string;
  prompts: PromptRequest[];
  posts: Array<{ target: string; message: { markdown?: string; files?: string[]; card?: unknown; replyTo?: string }; ref: string }>;
  edits: Array<{ ref: string; message: { markdown?: string; card?: unknown } }>;
  diagnostics: { level: "error" | "warning"; message: string; detail?: string }[];
  tools: Map<string, ToolDefinition>;
  callerPi: ExtensionAPI;
  callTool(name: string, params: Record<string, unknown>, sessionIdOverride?: string): Promise<AgentToolResult<unknown>>;
  submit(request: WorkflowSubmitRequest): Promise<WorkflowSubmitHandle>;
  triggerTurnStart(origin: string, role?: "admin" | "member"): void;
  triggerTurnEnd(): void;
  triggerAction(event: ActionEvent): Promise<void>;
  emitBeforeAgentStart(): Promise<unknown>;
  emitShutdown(): Promise<void>;
  shutdown(): Promise<void>;
}

async function createAskHarness(options: {
  root?: string;
  adminTargets?: string[];
  isAdmin?: (identity: string) => boolean;
  uiUrl?: string;
  agentSocket?: string;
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
    BEARBOT_UI_URL: options.uiUrl,
    BEARBOT_AGENT_SOCKET: options.agentSocket,
    BEARBOT_TRIAL: undefined,
  });

  const registeredTools = new Map<string, ToolDefinition>();
  let callerPi!: ExtensionAPI;
  const harness = createBearbotHarness({
    workspace,
    adminTargets: options.adminTargets ?? ["telegram:admin-dm"],
    isAdmin: options.isAdmin ?? ((id) => id === "telegram:admin-1"),
  });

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
    posts: harness.posts,
    edits: harness.edits,
    diagnostics: harness.diagnostics,
    tools: registeredTools,
    callerPi,
    callTool,
    submit: (request) => submitWorkflow(callerPi, request),
    triggerTurnStart: (origin, role = "admin") => harness.triggerTurnStart({ origin, role, senders: [], messages: [] }),
    triggerTurnEnd: () => harness.triggerTurnEnd(),
    triggerAction: (event) => harness.triggerAction(event),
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

function getStatusRecord(res: AgentToolResult<unknown>): WorkflowRecord {
  return (res.details as { workflow: WorkflowRecord }).workflow;
}

describe("bearbot-workflow ask supervisor", () => {
  test("p.ask suspends in waiting without creating a waiting phase, keeps running subagent alive, and resumes via workflow_reply", async () => {
    const h = await createAskHarness({ uiUrl: "https://ui.example.com" });
    try {
      h.triggerTurnStart("telegram:admin-chat", "admin");
      const runRes = await h.callTool("workflow_run", {
        name: "decision-in-phase",
        script: `
          const out = await wf.phase("decide", async (p) => {
            const bg = await p.start({ agent: "worker", label: "bg-work", task: "[DELAY:250] bg-done" });
            const choice = await p.ask({
              question: "检测到两种可行方案，选哪个？",
              options: [
                { id: "opt-a", label: "方案 A", description: "改动小", style: "primary" },
                { id: "opt-b", label: "方案 B", description: "统一重构" },
              ],
              context: "影响 3 个模块",
            });
            const bgRes = await bg.wait();
            return {
              choice,
              bgOk: bgRes.ok,
              bgSummary: bgRes.summary,
            };
          });
          return out;
        `,
      });
      const workflowId = (runRes.details as { workflowId: string }).workflowId;

      // 等待工作流进入 waiting 并发送卡片
      const waitingRec = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId);
        return rec?.status === "waiting" && rec.pendingAsk ? rec : null;
      }, "workflow waiting");

      // 不注册新的 waiting phase：阶段仍只有 decide 且状态为 running
      expect(waitingRec.phases.length).toBe(1);
      expect(waitingRec.phases[0]!.name).toBe("decide");
      expect(waitingRec.phases[0]!.status).toBe("running");
      expect(waitingRec.pendingAsk?.phase).toBe("decide");

      // 发出带按钮和 Web UI 链接的交互卡片，但不主动触发 LLM prompt 回合
      await waitFor(() => h.posts.length > 0, "ask card posted");
      expect(h.prompts.length).toBe(0);
      expect(h.posts[0]!.target).toBe("telegram:admin-chat");
      const card = h.posts[0]!.message.card as {
        type: string;
        children: Array<{ type: string; children?: Array<{ type: string; id?: string; value?: string; url?: string }> }>;
      };
      expect(card.type).toBe("card");
      const actions = card.children.find((c) => c.type === "actions")!.children!;
      const btnA = actions[0]!;
      expect(btnA.id).toBe(WORKFLOW_ASK_ACTION_ID);
      // Telegram callback_data 限制校验（id + ":" + value 远小于 64 字节）
      expect(Buffer.byteLength(`${btnA.id}:${btnA.value}`, "utf8")).toBeLessThan(64);
      const linkBtn = actions.find((a) => a.type === "link-button");
      expect(linkBtn?.url).toBe(`https://ui.example.com/ui/workflows/${workflowId}`);

      // workflow_status 可见 waiting 状态与待答复问题
      const statusText = (await h.callTool("workflow_status", { workflowId })).content[0];
      expect(statusText && statusText.type === "text" ? statusText.text : "").toContain("等待答复");
      expect(statusText && statusText.type === "text" ? statusText.text : "").toContain("检测到两种可行方案");

      // before_agent_start 在 admin 回合注入待答复摘要；member 回合不注入
      const adminBefore = await h.emitBeforeAgentStart() as { messages?: Array<{ customType: string; content: string }> } | undefined;
      expect(adminBefore?.messages?.some((m) => m.customType === "bearbot-workflow-pending-asks" && m.content.includes(workflowId))).toBe(true);
      h.triggerTurnStart("telegram:member-chat", "member");
      const memberBefore = await h.emitBeforeAgentStart() as { messages?: Array<{ customType: string }> } | undefined;
      expect(memberBefore?.messages?.some((m) => m.customType === "bearbot-workflow-pending-asks")).toBeFalsy();

      // 非 admin 回合调用 workflow_reply 被拒；子代理会话调用也被拒
      await expect(
        h.callTool("workflow_reply", { workflowId, option: "opt-a" }),
      ).rejects.toThrow(/仅管理员回合/);
      h.triggerTurnStart("telegram:admin-chat", "admin");
      await expect(
        h.callTool("workflow_reply", { workflowId, option: "opt-a" }, "subagent-sa-123"),
      ).rejects.toThrow(/子代理会话不能/);
      expect(FORBIDDEN_SUBAGENT_TOOLS).toContain("workflow_reply");

      // 管理员通过 workflow_reply 提交选项并附带补充说明
      await h.callTool("workflow_reply", {
        workflowId,
        askId: waitingRec.pendingAsk!.askId,
        option: "opt-b",
        note: "同时保留兼容层",
      });

      // 原卡片应收到 edit 更新移除按钮
      await waitFor(() => h.edits.length > 0, "ask card edited");
      expect(h.edits[0]!.ref).toBe(h.posts[0]!.ref);

      // 等待工作流自然完成：运行中的子代理照常完成且不丢失结果
      const doneRec = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId);
        return rec?.status === "completed" ? rec : null;
      }, "workflow completed");

      const result = doneRec.result as {
        choice: { answered: boolean; timedOut: boolean; answer: string; selectedOption?: { id: string; label: string }; note?: string; source: string };
        bgOk: boolean;
        bgSummary: string;
      };
      expect(result.choice.answered).toBe(true);
      expect(result.choice.timedOut).toBe(false);
      expect(result.choice.answer).toBe("方案 B");
      expect(result.choice.selectedOption).toEqual({ id: "opt-b", label: "方案 B", description: "统一重构" });
      expect(result.choice.note).toBe("同时保留兼容层");
      expect(result.choice.source).toBe("tool");
      expect(result.bgOk).toBe(true);
      expect(result.bgSummary).toBe("OK:1");
      expect(doneRec.asks?.length).toBe(1);

      // 产物文件包含提问记录，且仅在完成时唤醒主会话一次
      const artifact = readFileSync(join(h.workspace, doneRec.artifactPath!), "utf8");
      expect(artifact).toContain("## 主管提问与决策记录");
      expect(artifact).toContain("方案 B");
      await waitFor(() => h.prompts.length === 1, "completion prompt");
    } finally {
      await h.shutdown();
    }
  }, 30_000);

  test("chat button reply enforces admin authorization, supports root wf.ask and allowFreeText=false", async () => {
    const h = await createAskHarness();
    try {
      h.triggerTurnStart("telegram:group-1", "admin");
      const runRes = await h.callTool("workflow_run", {
        name: "button-decision",
        script: `
          const res = await wf.ask({
            question: "确认发布到生产环境？",
            options: [
              { id: "yes", label: "确认发布", style: "primary" },
              { id: "no", label: "取消发布", style: "danger" },
            ],
            allowFreeText: false,
          });
          return { selected: res.selectedOption?.id, answeredBy: res.answeredBy, source: res.source };
        `,
      });
      const workflowId = (runRes.details as { workflowId: string }).workflowId;
      const waitingRec = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId);
        return rec?.status === "waiting" && rec.pendingAsk ? rec : null;
      }, "waiting root ask");
      await waitFor(() => h.posts.length > 0, "button card posted");

      // 禁止自由文本时，输入不匹配选项的文本应报错
      await expect(
        h.callTool("workflow_reply", { workflowId, answer: "随便写点什么" }),
      ).rejects.toThrow(/不允许自由文本/);

      // 非管理员点击按钮被拒绝，工作流仍保持 waiting
      await h.triggerAction({
        platform: "telegram",
        channel: { id: "telegram:group-1", isDM: false },
        thread: "telegram:group-1",
        messageId: "msg-1",
        actionId: WORKFLOW_ASK_ACTION_ID,
        value: `${waitingRec.pendingAsk!.askId}:0`,
        sender: { id: "telegram:member-9", name: "普通成员", role: "member", isBot: false },
        time: new Date().toISOString(),
      });
      const stillWaiting = getStatusRecord(await h.callTool("workflow_status", { workflowId }));
      expect(stillWaiting.status).toBe("waiting");

      // 管理员点击按钮成功答复
      await h.triggerAction({
        platform: "telegram",
        channel: { id: "telegram:group-1", isDM: false },
        thread: "telegram:group-1",
        messageId: "msg-1",
        actionId: WORKFLOW_ASK_ACTION_ID,
        value: `${waitingRec.pendingAsk!.askId}:0`,
        sender: { id: "telegram:admin-1", name: "管理员", role: "admin", isBot: false },
        time: new Date().toISOString(),
      });

      const doneRec = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId);
        return rec?.status === "completed" ? rec : null;
      }, "button workflow completed");
      expect(doneRec.result).toEqual({ selected: "yes", answeredBy: "telegram:admin-1", source: "button" });
    } finally {
      await h.shutdown();
    }
  }, 30_000);

  test("member-initiated or programmatic workflows only notify admin threads and never trigger admin prompt turns", async () => {
    const h = await createAskHarness({ adminTargets: ["telegram:admin-dm"] });
    try {
      const handle = await h.submit({
        name: "programmatic-ask",
        origin: "telegram:member-group",
        script: `
          const res = await wf.ask({
            question: "是否允许执行敏感操作？",
            options: ["允许", "拒绝"],
            wakeSupervisor: true,
          });
          return res.answer;
        `,
      });

      await waitFor(() => h.posts.length > 0, "admin notify card");
      // 仅推送给管理员私聊，绝不推送给 member-group，也绝不发起 admin prompt
      expect(h.posts.map((p) => p.target)).toEqual(["telegram:admin-dm"]);
      expect(h.prompts.length).toBe(0);

      h.triggerTurnStart("telegram:admin-dm", "admin");
      await h.callTool("workflow_reply", { workflowId: handle.workflowId, option: "1" });
      const finalRes = await handle.done;
      expect(finalRes.status).toBe("completed");
      expect(finalRes.result).toBe("允许");
      expect(h.prompts.length).toBe(0);
    } finally {
      await h.shutdown();
    }
  }, 30_000);

  test("handles ask timeout strategies (default, return, fail), concurrent ask rejection, and cancelling a waiting workflow", async () => {
    const h = await createAskHarness();
    try {
      h.triggerTurnStart("telegram:admin-dm", "admin");

      // 1) default & return 超时策略均允许脚本继续执行；并发重复 ask 报错
      const res1 = await h.callTool("workflow_run", {
        name: "timeout-strategies",
        script: `
          const a = await wf.ask({
            question: "默认选项测试",
            options: [{ id: "fast", label: "快速模式" }, { id: "safe", label: "安全模式" }],
            timeoutMs: 80,
            onTimeout: "default",
            defaultAnswer: "safe",
          });
          const b = await wf.ask({
            question: "返回超时结果测试",
            timeoutMs: 80,
            onTimeout: "return",
          });
          let failMsg = "";
          try {
            await wf.ask({ question: "超时抛错测试", timeoutMs: 80, onTimeout: "fail" });
          } catch (e) {
            failMsg = String(e.message || e);
          }
          let concurrentMsg = "";
          const firstAsk = wf.ask({ question: "首个提问", timeoutMs: 120, onTimeout: "return" });
          try {
            await wf.ask({ question: "并发重复提问" });
          } catch (e) {
            concurrentMsg = String(e.message || e);
          }
          await firstAsk;
          return { a, b, failMsg, concurrentMsg };
        `,
      });
      const wf1 = (res1.details as { workflowId: string }).workflowId;
      const done1 = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wf1);
        return rec?.status === "completed" ? rec : null;
      }, "timeout strategies done");
      const out1 = done1.result as {
        a: { answered: boolean; timedOut: boolean; answer: string; selectedOption?: { id: string } };
        b: { answered: boolean; timedOut: boolean; answer: string };
        failMsg: string;
        concurrentMsg: string;
      };
      expect(out1.a.answered).toBe(false);
      expect(out1.a.timedOut).toBe(true);
      expect(out1.a.answer).toBe("安全模式");
      expect(out1.a.selectedOption?.id).toBe("safe");
      expect(out1.b.answered).toBe(false);
      expect(out1.b.timedOut).toBe(true);
      expect(out1.b.answer).toBe("");
      expect(out1.failMsg).toContain("超时");
      expect(out1.concurrentMsg).toContain("不能并发发起多个提问");

      // 2) workflow_cancel 可以取消等待中的工作流
      const res2 = await h.callTool("workflow_run", {
        name: "cancel-waiting",
        script: `
          await wf.ask({ question: "等待取消" });
          return "unreachable";
        `,
      });
      const wf2 = (res2.details as { workflowId: string }).workflowId;
      await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wf2);
        return rec?.status === "waiting" ? rec : null;
      }, "wf2 waiting");

      await h.callTool("workflow_cancel", { workflowId: wf2, reason: "管理员中止等待" });
      const cancelled = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), wf2);
        return rec?.status === "cancelled" ? rec : null;
      }, "wf2 cancelled");
      expect(cancelled.pendingAsk).toBeUndefined();
      expect(cancelled.error).toContain("管理员中止等待");
    } finally {
      await h.shutdown();
    }
  }, 30_000);

  test("persists waiting state across session restart, restores in session_start, and resumes via daemon command stream without re-asking", async () => {
    const root = scope.tempDir("bb-wf-restart-");
    const sockPath = join(root, "agent.sock");
    const events: Array<Record<string, unknown>> = [];
    let activeCmdRes: ServerResponse | null = null;
    const cmdResults = new Map<string, WorkflowDaemonCommandResult>();

    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/workflows/commands") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.flushHeaders();
        activeCmdRes = res;
        req.on("close", () => {
          if (activeCmdRes === res) activeCmdRes = null;
        });
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.method === "POST" && req.url === "/v1/workflows/event") {
          events.push(JSON.parse(body) as Record<string, unknown>);
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
          return;
        }
        const match = /^\/v1\/workflows\/commands\/([^/]+)\/result$/.exec(req.url ?? "");
        if (req.method === "POST" && match) {
          cmdResults.set(decodeURIComponent(match[1]!), JSON.parse(body) as WorkflowDaemonCommandResult);
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
          return;
        }
        res.writeHead(404);
        res.end("{}");
      });
    });
    await listenServer(server, sockPath);
    scope.addCleanup(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));

    // 第一个会话：完成阶段 1，在阶段 2 中进入 waiting，然后关闭会话模拟重启
    const h1 = await createAskHarness({ root, agentSocket: sockPath });
    let workflowId = "";
    let askId = "";
    try {
      h1.triggerTurnStart("telegram:admin-dm", "admin");
      const runRes = await h1.callTool("workflow_run", {
        name: "restart-waiting-flow",
        script: `
          const p1 = await wf.phase("prepare", async () => {
            wf.memory.append("phase1-ran");
            return { ready: true };
          });
          const p2 = await wf.phase("confirm", async (p) => {
            const ans = await p.ask({
              question: "重启后请确认部署环境",
              options: [
                { id: "staging", label: "预发环境" },
                { id: "prod", label: "生产环境" },
              ],
            });
            return { ready: p1.ready, env: ans.selectedOption?.id, answeredBy: ans.answeredBy, source: ans.source };
          });
          return p2;
        `,
      });
      workflowId = (runRes.details as { workflowId: string }).workflowId;
      const waitingRec = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h1.agentDir, h1.workspace), workflowId);
        return rec?.status === "waiting" && rec.pendingAsk ? rec : null;
      }, "h1 waiting");
      askId = waitingRec.pendingAsk!.askId;
    } finally {
      await h1.shutdown();
    }

    // 确认关闭后磁盘上仍完整保留 waiting 状态与 pendingAsk
    const persistedAfterShutdown = readWorkflowRecord(workflowStoreDir(join(root, "agent"), join(root, "workspace")), workflowId);
    expect(persistedAfterShutdown?.status).toBe("waiting");
    expect(persistedAfterShutdown?.pendingAsk?.askId).toBe(askId);
    expect(persistedAfterShutdown?.phases[0]?.status).toBe("completed");

    // 第二个会话（模拟重启）：session_start 恢复 waiting 状态并连上命令流
    const h2 = await createAskHarness({ root, agentSocket: sockPath });
    try {
      await waitFor(() => activeCmdRes !== null, "command stream connected");

      const statusRes = await h2.callTool("workflow_status", { workflowId });
      expect(getStatusRecord(statusRes).status).toBe("waiting");

      // 在重启后调用 workflow_resume 应提示先用 workflow_reply 答复
      h2.triggerTurnStart("telegram:admin-dm", "admin");
      await expect(h2.callTool("workflow_resume", { workflowId })).rejects.toThrow(/workflow_reply/);

      // 通过真实 daemon 命令流（Web UI 通道）发送答复
      const cmd: WorkflowDaemonCommand = {
        commandId: "cmd-web-1",
        action: "reply",
        workflowId,
        askId,
        option: "prod",
        answeredBy: "web-ui:MacBook",
      };
      activeCmdRes!.write(`${JSON.stringify(cmd)}\n`);

      const cmdRes = await waitFor(() => cmdResults.get("cmd-web-1"), "command result received");
      expect(cmdRes.ok).toBe(true);

      // 自动拉起工作流完成：阶段 1 走检查点跳过（不重复写共享记忆），阶段 2 命中 askKey 缓存不重复发卡片
      const finalRec = await waitFor(() => {
        const rec = readWorkflowRecord(workflowStoreDir(h2.agentDir, h2.workspace), workflowId);
        return rec?.status === "completed" ? rec : null;
      }, "h2 completed after restart reply");

      expect(finalRec.result).toEqual({
        ready: true,
        env: "prod",
        answeredBy: "web-ui:MacBook",
        source: "web_ui",
      });
      // 重启后未重复发卡片
      expect(h2.posts.length).toBe(0);
      // 阶段 1 未重复执行（共享记忆仅有一条 phase1-ran）
      const memContent = readFileSync(join(h2.agentDir, "workflow-runs", `${workflowId}.memory`, "default.md"), "utf8");
      expect(memContent.match(/phase1-ran/g)?.length).toBe(1);
      expect(events.some((e) => e.workflowId === workflowId && e.kind === "ask_created")).toBe(true);
      expect(events.some((e) => e.workflowId === workflowId && e.kind === "ask_resolved")).toBe(true);
    } finally {
      await h2.shutdown();
    }
  }, 30_000);

  test("session_start converges expired waiting workflows (fail and default strategies)", async () => {
    const root = scope.tempDir("bb-wf-expired-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const storeDir = workflowStoreDir(agentDir, workspace);
    const past = Date.now() - 5_000;

    // 1) 已过期的 fail 策略等待记录
    const expiredFail: WorkflowRecord = {
      workflowId: "wf-expired-fail",
      name: "expired-fail",
      origin: "telegram:admin-dm",
      role: "admin",
      cwd: workspace,
      script: 'await wf.ask({ question: "q" }); return 1;',
      status: "waiting",
      startedAt: past - 10_000,
      updatedAt: past,
      timeoutMs: 600_000,
      maxSubagents: 8,
      maxConcurrency: 2,
      resumeCount: 0,
      subagentCount: 0,
      turns: 0,
      toolCalls: 0,
      totalTokens: 0,
      phases: [],
      logs: [],
      pendingAsk: {
        askId: "a11111111",
        askKey: "__root__:ask#1",
        question: "过期失败测试",
        options: [],
        allowFreeText: true,
        onTimeout: "fail",
        askedAt: past - 5_000,
        expiresAt: past,
      },
    };
    writeWorkflowRecord(storeDir, expiredFail);

    // 2) 已过期的 default 策略等待记录（启动后自动用默认答案继续跑完）
    const expiredDefault: WorkflowRecord = {
      workflowId: "wf-expired-default",
      name: "expired-default",
      origin: "telegram:admin-dm",
      role: "admin",
      cwd: workspace,
      script: 'const r = await wf.ask({ question: "过期默认", options: ["A", "B"], timeoutMs: 100, onTimeout: "default", defaultAnswer: "B" }); return r.answer;',
      status: "waiting",
      startedAt: past - 10_000,
      updatedAt: past,
      timeoutMs: 600_000,
      maxSubagents: 8,
      maxConcurrency: 2,
      resumeCount: 0,
      subagentCount: 0,
      turns: 0,
      toolCalls: 0,
      totalTokens: 0,
      phases: [],
      logs: [],
      pendingAsk: {
        askId: "a22222222",
        askKey: "__root__:ask#1",
        question: "过期默认",
        options: [{ id: "opt_1", label: "A" }, { id: "opt_2", label: "B" }],
        allowFreeText: true,
        onTimeout: "default",
        defaultAnswer: "B",
        askedAt: past - 5_000,
        expiresAt: past,
      },
    };
    writeWorkflowRecord(storeDir, expiredDefault);

    const h = await createAskHarness({ root });
    try {
      const failRec = await waitFor(() => {
        const rec = readWorkflowRecord(storeDir, "wf-expired-fail");
        return rec?.status === "failed" ? rec : null;
      }, "expired fail converged");
      expect(failRec.pendingAsk).toBeUndefined();
      expect(failRec.error).toContain("超时");

      const defaultRec = await waitFor(() => {
        const rec = readWorkflowRecord(storeDir, "wf-expired-default");
        return rec?.status === "completed" ? rec : null;
      }, "expired default resumed and completed");
      expect(defaultRec.result).toBe("B");
    } finally {
      await h.shutdown();
    }
  }, 30_000);
});
