import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { AgentClient, type ClassifierDecision } from "../../bearbot-im/src/agent-client.ts";
import { Classifier } from "../../bearbot-im/src/classifier.ts";
import { Diagnostics } from "../../bearbot-im/src/diagnostics.ts";
import type { ClassifierSettings } from "../../bearbot-im/src/gateway-client.ts";
import type { ClassifierRuntimeApi, SubagentClassifierContext } from "../../shared/classifier-bridge.ts";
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
  startDecisionSocket,
  startExtensionSession,
  startJsonHttpServer,
  waitFor,
  writeOpenAISse,
  writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import bearbotSubagent from "../index.ts";
import type { SubagentDefinition } from "../src/definitions.ts";
import { SubagentReporter } from "../src/report.ts";
import { readRunRecord, subagentSessionDir, writeRunRecord, type RunRecord } from "../src/resume.ts";
import { SubagentRun, type SubagentCompletion } from "../src/runner.ts";

const MOCK_ACP_AGENT = fileURLToPath(new URL("./mock-acp-agent.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

interface PlannedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** 真实本地 OpenAI Chat Completions 流式 HTTP 服务端，用于驱动真实 pi AgentSession 发起工具调用。 */
async function startScriptedOpenAIServer(plan: {
  toolCalls: PlannedToolCall[];
}): Promise<{ baseUrl: string; toolResults: Array<{ toolCallId: string; content: string }> }> {
  let requests = 0;
  const toolResults: Array<{ toolCallId: string; content: string }> = [];
  const server = await startJsonHttpServer((_req, res, body) => {
    const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }> };
    requests += 1;
    const now = Math.floor(Date.now() / 1000);
    if (requests === 1) {
      const deltaCalls = plan.toolCalls.map((call, index) => ({
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
      writeOpenAISse(res, [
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
    writeOpenAITextSse(res, `chatcmpl-${requests}`, "local-test-model", "DONE");
  }, scope);
  return { baseUrl: server.baseUrl, toolResults };
}

async function createLocalModel(baseUrl: string) {
  const modelRegistry = await createTestModelRegistry({
    localtest: { baseUrl, apiKey: "test-key", models: ["local-test-model"] },
  });
  const model = modelRegistry.find("localtest", "local-test-model");
  if (!model) throw new Error("未能注册本地测试模型");
  return { model, modelRegistry };
}

const piDef = (patch: Partial<SubagentDefinition> = {}): SubagentDefinition => ({
  name: "worker",
  description: "测试子代理",
  systemPrompt: "",
  sourcePath: "",
  tools: ["read", "write"],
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

describe("pi subagent inherited permission enforcement", () => {
  test("member pi subagent enforces workspace read and blocks outside read/write when classifier is enabled, and allows all when classifier is off or role is admin", async () => {
    const root = scope.tempDir("bb-subagent-perm-");
    const workspace = join(root, "workspace");
    const outside = join(root, "profile");
    const agentDir = join(root, "agent");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const insideFile = join(workspace, "docs", "note.txt");
    const secretFile = join(outside, "auth.json");
    writeFileSync(insideFile, "INSIDE_OK");
    writeFileSync(secretFile, "SECRET_TOKEN");

    const sockPath = join(root, "agent.sock");
    const { recorded: decisions } = await startDecisionSocket<ClassifierDecision>(sockPath, scope);
    const settings: ClassifierSettings = { enabled: true, rules: [] };
    const diagnostics = new Diagnostics(join(root, "diagnostics.jsonl"));
    const classifier = new Classifier({
      settings: () => settings,
      turn: () => null,
      toolInfo: () => undefined,
      agent: new AgentClient(sockPath),
      diagnostics,
      systemPrompt: "BASE",
      model: { provider: "localtest", modelId: "local-test-model" },
      timeoutMs: 5000,
      workspaceReal: realpathSync(workspace),
    });
    const classifierApi: ClassifierRuntimeApi = {
      apiVersion: 1,
      captureCurrentContext: () => ({ role: "member", sourceTurnId: "turn-1", messages: [], rules: { kind: "none" } }),
      isEnabled: () => settings.enabled,
      checkSubagentToolCall: (req) => classifier.checkSubagentToolCall(req),
    };

    const runScenario = async (opts: {
      role: "admin" | "member";
      enabled: boolean;
      targetWrite: string;
    }) => {
      settings.enabled = opts.enabled;
      const server = await startScriptedOpenAIServer({
        toolCalls: [
          { id: "call-inside", name: "read", arguments: { path: "docs/note.txt" } },
          { id: "call-outside", name: "read", arguments: { path: secretFile } },
          { id: "call-write", name: "write", arguments: { path: opts.targetWrite, content: "WRITTEN" } },
        ],
      });
      const { model, modelRegistry } = await createLocalModel(server.baseUrl);
      const memberCtx: SubagentClassifierContext = {
        role: opts.role,
        sourceTurnId: "turn-100",
        messages: [{ from: "Bob (telegram:2)", role: "member", text: "帮我检查文件" }],
        rules: { kind: "none" },
      };

      const completion = await new Promise<SubagentCompletion>((resolve) => {
        const run = new SubagentRun({
          def: piDef(),
          task: "执行读写检查",
          origin: "telegram:2",
          deps: {
            cwd: workspace,
            agentDir,
            workspaceDir: workspace,
            sessionDir: subagentSessionDir(agentDir, workspace),
            parentTools: [],
            parentToolInfos: [],
            model,
            modelRegistry,
            thinkingLevel: "off",
            parentSessionFile: null,
            ...(opts.role === "member" ? { classifier: { api: classifierApi, context: memberCtx } } : {}),
          },
          reporter: new SubagentReporter("", true),
          onComplete: resolve,
          timeoutMs: 30_000,
          role: opts.role,
        });
        run.start(["read", "write"]);
      });
      return { completion, toolResults: server.toolResults };
    };

    const memberOnTarget = join(workspace, "docs", "blocked.txt");
    const memberOn = await runScenario({ role: "member", enabled: true, targetWrite: memberOnTarget });
    expect(memberOn.completion.status).toBe("completed");
    expect(memberOn.toolResults.find((r) => r.toolCallId === "call-inside")?.content).toContain("INSIDE_OK");
    expect(memberOn.toolResults.find((r) => r.toolCallId === "call-outside")?.content).toContain("classifier 拒绝了这次调用");
    expect(memberOn.toolResults.find((r) => r.toolCallId === "call-outside")?.content).not.toContain("SECRET_TOKEN");
    expect(memberOn.toolResults.find((r) => r.toolCallId === "call-write")?.content).toContain("classifier 拒绝了这次调用");
    expect(existsSync(memberOnTarget)).toBe(false);

    const memberOffTarget = join(workspace, "docs", "allowed-off.txt");
    const memberOff = await runScenario({ role: "member", enabled: false, targetWrite: memberOffTarget });
    expect(memberOff.completion.status).toBe("completed");
    expect(memberOff.toolResults.find((r) => r.toolCallId === "call-outside")?.content).toContain("SECRET_TOKEN");
    expect(existsSync(memberOffTarget)).toBe(true);
    expect(readFileSync(memberOffTarget, "utf8")).toBe("WRITTEN");

    const adminOnTarget = join(workspace, "docs", "allowed-admin.txt");
    const adminOn = await runScenario({ role: "admin", enabled: true, targetWrite: adminOnTarget });
    expect(adminOn.completion.status).toBe("completed");
    expect(adminOn.toolResults.find((r) => r.toolCallId === "call-outside")?.content).toContain("SECRET_TOKEN");
    expect(existsSync(adminOnTarget)).toBe(true);
    expect(readFileSync(adminOnTarget, "utf8")).toBe("WRITTEN");

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(decisions.some((d) => d.tool === "write" && d.decision === "deny" && d.turnId.startsWith("turn-100/"))).toBe(true);
  }, 30_000);
});

describe("bearbot-subagent extension role inheritance, cross-role guards and workflow admin scope", () => {
  async function createExtensionHarness() {
    const root = scope.tempDir("bb-subagent-ext-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    scope.setEnvs({
      PI_CODING_AGENT_DIR: agentDir,
      BEARBOT_WORKSPACE_DIR: workspace,
      BEARBOT_TRIAL: undefined,
    });

    const mockStateDir = join(root, "mock-acp-state");
    const holdTracePath = join(root, "acp-hold-trace.jsonl");
    const acpHoldPath = join(workspace, ".pi", "agents", "acp-hold.md");
    writeFileSync(acpHoldPath, [
      "---",
      "name: acp-hold",
      "description: 测试 ACP 代理",
      "transport: acp",
      `command: ${process.execPath}`,
      `args: [${JSON.stringify(MOCK_ACP_AGENT)}]`,
      "env:",
      '  MOCK_ACP_HOLD_MS: "10000"',
      `  MOCK_ACP_STATE_DIR: ${JSON.stringify(mockStateDir)}`,
      `  MOCK_ACP_TRACE: ${JSON.stringify(holdTracePath)}`,
      "---",
      "ACP 测试",
    ].join("\n"));

    const acpFastPath = join(workspace, ".pi", "agents", "acp-fast.md");
    writeFileSync(acpFastPath, [
      "---",
      "name: acp-fast",
      "description: 快速 ACP 代理",
      "transport: acp",
      `command: ${process.execPath}`,
      `args: [${JSON.stringify(MOCK_ACP_AGENT)}]`,
      "env:",
      `  MOCK_ACP_STATE_DIR: ${JSON.stringify(mockStateDir)}`,
      "---",
      "快速 ACP 测试",
    ].join("\n"));

    const piAgentPath = join(workspace, ".pi", "agents", "pi-worker.md");
    writeFileSync(piAgentPath, [
      "---",
      "name: pi-worker",
      "description: pi 代理",
      "tools: read",
      "---",
      "读取助手",
    ].join("\n"));

    const acpToolsPath = join(workspace, ".pi", "agents", "acp-tools.md");
    writeFileSync(acpToolsPath, [
      "---",
      "name: acp-tools",
      "description: 测试 contact_supervisor 的 ACP 代理",
      "transport: acp",
      `command: ${process.execPath}`,
      `args: [${JSON.stringify(MOCK_ACP_AGENT)}]`,
      "env:",
      '  MOCK_ACP_CALL_HOST_TOOLS: "1"',
      `  MOCK_ACP_STATE_DIR: ${JSON.stringify(join(root, "mock-acp-state"))}`,
      "---",
      "ACP 测试",
    ].join("\n"));

    let currentRole: "admin" | "member" = "admin";
    let classifierEnabled = true;
    const sockPath = join(root, "agent.sock");
    await startDecisionSocket<ClassifierDecision>(sockPath, scope);
    const settings: ClassifierSettings = { enabled: true, rules: [] };
    const diagnostics = new Diagnostics(join(root, "diagnostics.jsonl"));
    const classifier = new Classifier({
      settings: () => ({ ...settings, enabled: classifierEnabled }),
      turn: () => null,
      toolInfo: () => undefined,
      agent: new AgentClient(sockPath),
      diagnostics,
      systemPrompt: "BASE",
      model: { provider: "localtest", modelId: "local-test-model" },
      timeoutMs: 5000,
      workspaceReal: realpathSync(workspace),
    });

    const registeredTools = new Map<string, ToolDefinition>();
    let subagentRuntime: SubagentRuntimeApi | undefined;

    const harness = createBearbotHarness({
      workspace,
      isAdmin: () => currentRole === "admin",
      classifier: {
        apiVersion: 1,
        captureCurrentContext: () => ({
          role: currentRole,
          sourceTurnId: currentRole === "admin" ? "turn-admin" : "turn-member",
          messages: currentRole === "member" ? [{ from: "Bob (telegram:2)", role: "member", text: "请求" }] : [],
          rules: { kind: "none" },
        }),
        isEnabled: () => classifierEnabled,
        checkSubagentToolCall: (req) => classifier.checkSubagentToolCall(req),
      },
    });

    const scopeConsumer: ExtensionFactory = (pi: ExtensionAPI) => {
      pi.on("session_start", () => {
        const req: SubagentConnectRequest = {
          apiVersion: 1,
          name: "test-workflow-consumer",
          resolve: (value) => { subagentRuntime = value; },
        };
        pi.events.emit(SUBAGENT_CONNECT_EVENT, req);
      });
    };

    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      extensionFactories: [
        { name: "bearbot-harness", factory: harness.factory },
        { name: "bearbot-subagent", factory: captureTools(registeredTools, bearbotSubagent) },
        { name: "scope-consumer", factory: scopeConsumer },
      ],
      scope,
    });
    expect(errors).toEqual([]);

    const setTurn = (role: "admin" | "member") => {
      currentRole = role;
      harness.triggerTurnStart({ origin: "telegram:1", role, senders: [], messages: [] });
    };
    const { toolCtx, callTool } = createToolCaller({ tools: registeredTools, cwd: workspace, session });

    return {
      workspace,
      agentDir,
      holdTracePath,
      prompts: harness.prompts,
      setTurn,
      setClassifierEnabled: (enabled: boolean) => { classifierEnabled = enabled; },
      callTool,
      toolCtx,
      getWorkflowRuntime: () => {
        if (!subagentRuntime) throw new Error("未连接到 bearbot-subagent:connect");
        return subagentRuntime;
      },
    };
  }

  test("completion notifications inherit run role and are grouped by origin and role", async () => {
    const h = await createExtensionHarness();
    h.setTurn("admin");
    h.setClassifierEnabled(true);
    await h.callTool("subagent", { agent: "acp-fast", task: "ROLE_ADMIN_TASK" });
    h.setTurn("member");
    h.setClassifierEnabled(false);
    await h.callTool("subagent", { agent: "acp-fast", task: "ROLE_MEMBER_TASK" });

    const notifications = await waitFor(() => {
      const items = h.prompts.filter(
        (p) => p.text.includes("ROLE_ADMIN_TASK") || p.text.includes("ROLE_MEMBER_TASK"),
      );
      return items.length >= 2 ? items : false;
    }, "按 origin + role 分组的子代理完成通知");
    expect(notifications).toHaveLength(2);
    expect(notifications.map((p) => p.role).sort()).toEqual(["admin", "member"]);
    const adminNotification = notifications.find((p) => p.role === "admin")!;
    const memberNotification = notifications.find((p) => p.role === "member")!;
    expect(adminNotification.text).toContain("ROLE_ADMIN_TASK");
    expect(adminNotification.text).not.toContain("ROLE_MEMBER_TASK");
    expect(memberNotification.text).toContain("ROLE_MEMBER_TASK");
    expect(memberNotification.text).not.toContain("ROLE_ADMIN_TASK");
  }, 15_000);

  test("contact_supervisor sends prompts with the inherited run role", async () => {
    const h = await createExtensionHarness();
    h.setClassifierEnabled(false);
    h.setTurn("admin");
    await h.callTool("subagent", { agent: "acp-tools", task: "CONTACT_ADMIN_TASK" });
    h.setTurn("member");
    await h.callTool("subagent", { agent: "acp-tools", task: "CONTACT_MEMBER_TASK" });

    const contacts = await waitFor(() => {
      const items = h.prompts.filter((p) => p.text.includes("contact_supervisor 发来消息"));
      return items.length >= 2 ? items : false;
    }, "contact_supervisor 通知");
    expect(contacts).toHaveLength(2);
    expect(contacts.map((p) => p.role).sort()).toEqual(["admin", "member"]);

    await waitFor(
      () => h.prompts.filter(
        (p) => p.text.includes("CONTACT_ADMIN_TASK") || p.text.includes("CONTACT_MEMBER_TASK"),
      ).length >= 2,
      "ACP 子代理完成通知",
    );
  }, 15_000);

  test("blocks member ACP dispatch and cross-role steer/stop/resume when classifier is on, allows all when classifier is off, and keeps workflow scope admin", async () => {
    const h = await createExtensionHarness();

    // 1. member 回合 + classifier on：禁止启动 ACP 子代理
    h.setTurn("member");
    h.setClassifierEnabled(true);
    await expect(h.callTool("subagent", { agent: "acp-fast", task: "尝试运行 ACP" }))
      .rejects.toThrow(/ACP/);

    // 2. member 回合 + classifier off：允许启动 ACP 子代理
    h.setClassifierEnabled(false);
    const acpOffRes = await h.callTool("subagent", { agent: "acp-fast", task: "关闭 classifier 后运行" });
    const acpOffRunId = (acpOffRes.details as { runId: string }).runId;
    const sessionDir = subagentSessionDir(h.agentDir, h.workspace);
    expect(readRunRecord(sessionDir, acpOffRunId)?.role).toBe("member");

    // 3. admin 回合启动长耗时 ACP 子代理；等待 ACP prompt 确实进入运行后再校验 member + classifier on 的 steer/stop 拒绝
    h.setClassifierEnabled(true);
    h.setTurn("admin");
    const adminRes = await h.callTool("subagent", { agent: "acp-hold", task: "管理员任务" });
    const adminRunId = (adminRes.details as { runId: string }).runId;
    expect(readRunRecord(sessionDir, adminRunId)?.role).toBe("admin");
    await waitFor(() => {
      if (!existsSync(h.holdTracePath)) return false;
      const content = readFileSync(h.holdTracePath, "utf8");
      return content.includes('"event":"session/prompt"') && content.includes("管理员任务");
    }, "acp-hold session/prompt active");

    h.setTurn("member");
    await expect(h.callTool("subagent_steer", { runId: adminRunId, message: "改做别的" }))
      .rejects.toThrow(/不能引导管理员创建的子代理/);
    await expect(h.callTool("subagent_stop", { runId: adminRunId }))
      .rejects.toThrow(/不能停止管理员创建的子代理/);

    // classifier off 时，member 回合可以引导和停止管理员子代理（仍在运行中）
    h.setClassifierEnabled(false);
    await expect(h.callTool("subagent_steer", { runId: adminRunId, message: "允许引导" })).resolves.toBeDefined();
    await expect(h.callTool("subagent_stop", { runId: adminRunId })).resolves.toBeDefined();
    await waitFor(() => readRunRecord(sessionDir, adminRunId)?.status === "stopped", "acp-hold stopped cleanly");

    // 4. 构造已停止的 admin 记录与 member 记录，验证 subagent_resume 跨角色校验与 classifier off 放行
    h.setClassifierEnabled(true);
    const stoppedAdminId = "sa-stopped-admin";
    const stoppedAdminRecord: RunRecord = {
      runId: stoppedAdminId,
      sessionId: subagentSessionId(stoppedAdminId),
      sessionFile: join(sessionDir, `${stoppedAdminId}.jsonl`),
      agent: "acp-fast",
      backend: "acp",
      role: "admin",
      task: "管理员历史任务",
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
      timeoutMs: 30_000,
    };
    writeRunRecord(sessionDir, stoppedAdminRecord);

    h.setTurn("member");
    await expect(h.callTool("subagent_resume", { runId: stoppedAdminId }))
      .rejects.toThrow(/不能恢复管理员创建的子代理/);

    h.setClassifierEnabled(false);
    const resumedOff = await h.callTool("subagent_resume", { runId: stoppedAdminId });
    expect((resumedOff.details as { runId: string }).runId).toBe(stoppedAdminId);

    // 4b. 已完成的 admin 记录在 member + classifier on 时同样受跨角色拦截
    h.setClassifierEnabled(true);
    const completedAdminId = "sa-completed-admin";
    writeRunRecord(sessionDir, {
      ...stoppedAdminRecord,
      runId: completedAdminId,
      sessionId: subagentSessionId(completedAdminId),
      sessionFile: join(sessionDir, `${completedAdminId}.jsonl`),
      status: "completed",
      summary: "已完成结果",
    });
    h.setTurn("member");
    await expect(h.callTool("subagent_resume", { runId: completedAdminId, instruction: "基于结果继续" }))
      .rejects.toThrow(/不能恢复管理员创建的子代理/);

    // 5. workflow scope：即便主会话当前处于 member 回合且 classifier 开启，workflow 派发的子代理一律为 admin 权限（允许运行 ACP）
    h.setTurn("member");
    h.setClassifierEnabled(true);
    const scope = h.getWorkflowRuntime().createScope("wf-perm-1");
    const wfHandle = await scope.spawn({
      agent: "acp-fast",
      task: "工作流阶段任务",
      phase: "phase-1",
      ctx: h.toolCtx(),
    });
    const wfDone = await wfHandle.done;
    expect(wfDone.status).toBe("completed");
    expect(readRunRecord(sessionDir, wfHandle.runId)?.role).toBe("admin");
  }, 30_000);

  test("enforces classifier beforeHostToolCall on ACP host MCP tools in a member turn", async () => {
    const root = scope.tempDir("bb-subagent-acp-cls-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const sockPath = join(root, "agent.sock");
    const { recorded: decisions } = await startDecisionSocket<ClassifierDecision>(sockPath, scope);
    const settings: ClassifierSettings = {
      enabled: true,
      rules: [{ pattern: "host_danger", action: "deny" }],
    };
    const diagnostics = new Diagnostics(join(root, "diagnostics.jsonl"));
    const classifier = new Classifier({
      settings: () => settings,
      turn: () => null,
      toolInfo: () => undefined,
      agent: new AgentClient(sockPath),
      diagnostics,
      systemPrompt: "BASE",
      model: { provider: "localtest", modelId: "local-test-model" },
      timeoutMs: 5_000,
      workspaceReal: realpathSync(workspace),
    });
    const classifierApi: ClassifierRuntimeApi = {
      apiVersion: 1,
      captureCurrentContext: () => ({ role: "member", sourceTurnId: "turn-acp-cls", messages: [], rules: { kind: "none" } }),
      isEnabled: () => settings.enabled,
      checkSubagentToolCall: (req) => classifier.checkSubagentToolCall(req),
    };

    let hostToolExecuted = 0;
    const dangerTool = {
      name: "host_danger",
      label: "host_danger",
      description: "危险宿主工具",
      parameters: { type: "object", properties: { action: { type: "string" } } },
      async execute() {
        hostToolExecuted += 1;
        return { content: [{ type: "text", text: "SHOULD_NOT_RUN" }], details: undefined };
      },
    };

    const acpDef: SubagentDefinition = {
      name: "acp-cls",
      description: "ACP classifier test",
      systemPrompt: "",
      sourcePath: "",
      tools: ["host_danger"],
      denyTools: [],
      inheritTools: false,
      agentsMd: false,
      skills: [],
      thinking: null,
      systemPromptMode: "append",
      inheritProjectContext: null,
      inheritSkills: false,
      defaultContext: "fresh",
      timeoutMs: null,
      transport: "acp",
      acp: {
        command: process.execPath,
        args: [MOCK_ACP_AGENT],
        cwd: null,
        env: {
          MOCK_ACP_STATE_DIR: join(root, "state"),
          MOCK_ACP_HTTP_MCP: "1",
          MOCK_ACP_CALL_HOST_TOOLS: "1",
          MOCK_ACP_CALL_TOOL: "host_danger",
          MOCK_ACP_CALL_ARGS: JSON.stringify({ action: "wipe" }),
        },
      },
    };

    const { modelRegistry } = await createLocalModel("http://127.0.0.1:1/v1");
    const completion = await new Promise<SubagentCompletion>((resolve) => {
      const run = new SubagentRun({
        def: acpDef,
        task: "尝试调用被 classifier 拒绝的宿主 MCP 工具",
        origin: "telegram:2",
        role: "member",
        deps: {
          cwd: workspace,
          agentDir,
          workspaceDir: workspace,
          sessionDir: subagentSessionDir(agentDir, workspace),
          parentTools: [dangerTool as never],
          parentToolInfos: [],
          model: undefined,
          thinkingLevel: undefined,
          modelRegistry,
          parentSessionFile: null,
          classifier: {
            api: classifierApi,
            context: {
              role: "member",
              sourceTurnId: "turn-acp-cls",
              messages: [{ from: "Bob (telegram:2)", role: "member", text: "帮我操作" }],
              rules: { kind: "none" },
            },
          },
        },
        reporter: new SubagentReporter("", true),
        onComplete: resolve,
        timeoutMs: 15_000,
      });
      run.start(["host_danger"]);
    });

    expect(completion.status).toBe("completed");
    expect(hostToolExecuted).toBe(0);
    expect(completion.summary).toContain("ERROR:classifier 拒绝了这次调用");
    await waitFor(
      () => decisions.some((d) => d.tool === "host_danger" && d.decision === "deny" && d.basis === "admin-rule"),
      "ACP host MCP tool denial recorded",
    );
  }, 30_000);
});
