import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, type AgentToolResult, type BuildSystemPromptOptions, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
  BEARBOT_WORKFLOW_REGISTER_METHOD_EVENT,
  registerWorkflowMethod,
  submitWorkflow,
  type PromptRequest,
  type Unsubscribe,
  type WorkflowSandboxMethodDefinition,
  type WorkflowSubmitHandle,
  type WorkflowSubmitRequest,
} from "../../../sdk/index.ts";
import bearbotSubagent from "../../bearbot-subagent/index.ts";
import { subagentSessionDir } from "../../bearbot-subagent/src/resume.ts";
import {
  captureTools,
  createBearbotHarness,
  createTestScope,
  createToolCaller,
  startExtensionSession,
  waitFor,
} from "../../shared/test-helpers.ts";
import bearbotWorkflow from "../index.ts";
import { readWorkflowRecord, workflowStoreDir } from "../src/store.ts";

const ACP_WORKER = fileURLToPath(new URL("./test-acp-worker.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

interface CustomMethodsHarness {
  workspace: string;
  agentDir: string;
  prompts: PromptRequest[];
  diagnostics: { level: "error" | "warning"; message: string; detail?: string }[];
  callerPi: ExtensionAPI;
  callTool(name: string, params: Record<string, unknown>, sessionIdOverride?: string): Promise<AgentToolResult<unknown>>;
  submit(request: WorkflowSubmitRequest): Promise<WorkflowSubmitHandle>;
  register(def: WorkflowSandboxMethodDefinition): Unsubscribe;
  triggerTurnStart(origin: string, role?: "admin" | "member"): void;
  emitBeforeAgentStart(): Promise<Record<string, string>>;
  emitShutdown(): Promise<void>;
  shutdown(): Promise<void>;
}

async function createHarness(options: {
  trial?: boolean;
  withWorkflowExtension?: boolean;
  sessionId?: string;
} = {}): Promise<CustomMethodsHarness> {
  const root = scope.tempDir("bb-wf-custom-");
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

  scope.setEnvs({
    PI_CODING_AGENT_DIR: agentDir,
    BEARBOT_WORKSPACE_DIR: workspace,
    BEARBOT_TRIAL: options.trial ? "1" : undefined,
  });

  const registeredTools = new Map<string, ToolDefinition>();
  let callerPi!: ExtensionAPI;
  const harness = createBearbotHarness({ workspace, trial: options.trial });

  const sessionManager = options.sessionId
    ? SessionManager.create(workspace, subagentSessionDir(agentDir, workspace), { id: options.sessionId })
    : undefined;

  const { session, errors } = await startExtensionSession({
    cwd: workspace,
    agentDir,
    ...(sessionManager ? { sessionManager } : {}),
    extensionFactories: [
      { name: "bearbot-harness", factory: harness.factory },
      { name: "bearbot-subagent", factory: captureTools(registeredTools, bearbotSubagent) },
      ...(options.withWorkflowExtension === false ? [] : [{ name: "bearbot-workflow", factory: captureTools(registeredTools, bearbotWorkflow) }]),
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
    workspace,
    agentDir,
    prompts: harness.prompts,
    diagnostics: harness.diagnostics,
    callerPi,
    callTool,
    submit: (request) => submitWorkflow(callerPi, request),
    register: (def) => registerWorkflowMethod(callerPi, def),
    triggerTurnStart: (origin, role = "admin") => harness.triggerTurnStart({ origin, role, senders: [], messages: [] }),
    emitBeforeAgentStart: async () => {
      const result = await session.extensionRunner.emitBeforeAgentStart(
        { messageType: "user", prompt: "test" },
        { sections: {}, contextFiles: [] } as unknown as BuildSystemPromptOptions,
      );
      return result.systemPromptOptions.sections;
    },
    emitShutdown,
    shutdown: async () => {
      if (disposed) return;
      disposed = true;
      await emitShutdown();
      session.dispose();
    },
  };
}

describe("bearbot-workflow custom sandbox methods", () => {
  test("supports direct, namespaced, sync, async, phase, and dual-scoped methods with full context", async () => {
    const h = await createHarness();
    try {
      const captured: Array<{
        tag: string;
        workflowId: string;
        workflowName: string;
        origin: string;
        role: "admin" | "member";
        cwd: string;
        workspaceDir: string;
        phase: { name: string; key: string; index: number } | null;
      }> = [];

      h.register({
        extension: "math-ext",
        name: "add",
        description: "同步求和",
        signature: "(a: number, b: number) => number",
        execute(ctx, a, b) {
          captured.push({
            tag: "add",
            workflowId: ctx.workflowId,
            workflowName: ctx.workflowName,
            origin: ctx.origin,
            role: ctx.role,
            cwd: ctx.cwd,
            workspaceDir: ctx.workspaceDir,
            phase: ctx.phase ? { ...ctx.phase } : null,
          });
          ctx.log("info", "custom-add-called", { a, b });
          return Number(a) + Number(b);
        },
      });

      h.register({
        extension: "kv-ext",
        namespace: "kv",
        name: "echo",
        description: "异步回显",
        async execute(ctx, payload) {
          await new Promise((r) => setTimeout(r, 10));
          return { echoed: payload, wf: ctx.workflowName, phase: ctx.phase?.name ?? null };
        },
      });

      h.register({
        extension: "kv-ext",
        namespace: "kv",
        name: "noop",
        execute() {
          return undefined;
        },
      });

      h.register({
        extension: "kv-ext",
        namespace: "kv",
        name: "asyncNoop",
        async execute() {
          return undefined;
        },
      });

      h.register({
        extension: "phase-ext",
        name: "tagPhase",
        scope: "phase",
        execute(ctx, suffix) {
          return `${ctx.phase?.key}:${ctx.phase?.index}:${String(suffix)}`;
        },
      });

      h.register({
        extension: "both-ext",
        namespace: "dual",
        name: "where",
        scope: "both",
        execute(ctx) {
          return ctx.phase ? `phase:${ctx.phase.name}` : "root";
        },
      });

      const handle = await h.submit({
        name: "custom-methods-run",
        origin: "telegram:custom-chat",
        script: `
          const topSum = wf.add(2, 3);
          const topEcho = await wf.kv.echo({ k: "v" });
          const noopVal = wf.kv.noop();
          const asyncNoopVal = await wf.kv.asyncNoop();
          const hasPhaseOnlyOnWf = typeof wf.tagPhase;
          const topWhere = wf.dual.where();

          let leakedPhaseFn;
          const phaseResult = await wf.phase("step-1", async (p) => {
            leakedPhaseFn = p.tagPhase;
            const inPhaseSum = wf.add(10, 20);
            const inPhaseEcho = await wf.kv.echo("inside");
            const tag = p.tagPhase("ok");
            const whereWf = wf.dual.where();
            const whereP = p.dual.where();
            return { inPhaseSum, inPhaseEcho, tag, whereWf, whereP };
          });

          let staleErr = "";
          try {
            leakedPhaseFn("late");
          } catch (err) {
            staleErr = err.message || String(err);
          }

          return {
            topSum,
            topEcho,
            noopIsUndefined: noopVal === undefined,
            asyncNoopIsUndefined: asyncNoopVal === undefined,
            hasPhaseOnlyOnWf,
            topWhere,
            phaseResult,
            staleErr,
          };
        `,
      });

      const done = await handle.done;
      expect(done.status).toBe("completed");
      expect(done.result).toEqual({
        topSum: 5,
        topEcho: { echoed: { k: "v" }, wf: "custom-methods-run", phase: null },
        noopIsUndefined: true,
        asyncNoopIsUndefined: true,
        hasPhaseOnlyOnWf: "undefined",
        topWhere: "root",
        phaseResult: {
          inPhaseSum: 30,
          inPhaseEcho: { echoed: "inside", wf: "custom-methods-run", phase: "step-1" },
          tag: "step-1:0:ok",
          whereWf: "phase:step-1",
          whereP: "phase:step-1",
        },
        staleErr: expect.stringMatching(/已结束，不能在阶段外调用其方法|ephemeral function handle was disposed/),
      });

      expect(captured).toHaveLength(2);
      expect(captured[0]).toEqual({
        tag: "add",
        workflowId: handle.workflowId,
        workflowName: "custom-methods-run",
        origin: "telegram:custom-chat",
        role: "member",
        cwd: h.workspace,
        workspaceDir: h.workspace,
        phase: null,
      });
      expect(captured[1]?.phase).toEqual({ name: "step-1", key: "step-1", index: 0 });

      const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), handle.workflowId);
      expect(rec?.logs.some((l) => l.message.includes("custom-add-called") && l.phase === undefined)).toBe(true);
      expect(rec?.logs.some((l) => l.message.includes("custom-add-called") && l.phase === "step-1")).toBe(true);
    } finally {
      await h.shutdown();
    }
  });

  test("handles sync errors, async rejections, non-serializable results, and abort signal propagation", async () => {
    const h = await createHarness();
    try {
      h.register({
        extension: "err-ext",
        name: "syncFail",
        execute() {
          throw new Error("sync boom");
        },
      });
      h.register({
        extension: "err-ext",
        name: "asyncFail",
        execute() {
          return Promise.reject(new Error("async boom"));
        },
      });
      h.register({
        extension: "err-ext",
        name: "circularSync",
        execute() {
          const obj: Record<string, unknown> = {};
          obj.self = obj;
          return obj;
        },
      });
      h.register({
        extension: "err-ext",
        name: "circularAsync",
        async execute() {
          const obj: Record<string, unknown> = {};
          obj.self = obj;
          return obj;
        },
      });

      let signalAborted = false;
      let startedWait = false;
      h.register({
        extension: "err-ext",
        name: "waitForCancel",
        execute(ctx) {
          startedWait = true;
          return new Promise<string>((_resolve, reject) => {
            const onAbort = (): void => {
              signalAborted = true;
              reject(new Error("cancelled-by-signal"));
            };
            if (ctx.signal.aborted) {
              onAbort();
              return;
            }
            ctx.signal.addEventListener("abort", onAbort, { once: true });
          });
        },
      });

      const errHandle = await h.submit({
        name: "error-cases",
        script: `
          const catchSync = (fn) => { try { fn(); return ""; } catch (e) { return e.message || String(e); } };
          const catchAsync = async (fn) => { try { await fn(); return ""; } catch (e) { return e.message || String(e); } };
          return {
            syncErr: catchSync(() => wf.syncFail()),
            asyncErr: await catchAsync(() => wf.asyncFail()),
            circSyncErr: catchSync(() => wf.circularSync()),
            circAsyncErr: await catchAsync(() => wf.circularAsync()),
          };
        `,
      });
      const errDone = await errHandle.done;
      expect(errDone.status).toBe("completed");
      const res = errDone.result as Record<string, string>;
      expect(res.syncErr).toContain("sync boom");
      expect(res.asyncErr).toContain("async boom");
      expect(res.circSyncErr).toContain("必须可 JSON 序列化");
      expect(res.circAsyncErr).toContain("必须可 JSON 序列化");

      let afterStopExecuted = false;
      h.register({
        extension: "err-ext",
        name: "afterStop",
        execute() {
          afterStopExecuted = true;
          return "should-not-run";
        },
      });

      const cancelHandle = await h.submit({
        name: "cancel-signal",
        script: `
          try {
            return await wf.waitForCancel();
          } catch (_e) {
            try {
              wf.afterStop();
            } catch (err) {
              wf.log("POST_STOP:" + (err.message || String(err)));
            }
            throw _e;
          }
        `,
      });
      await waitFor(() => startedWait, "waitForCancel 已启动");
      cancelHandle.cancel("手动取消测试");
      const cancelDone = await cancelHandle.done;
      expect(cancelDone.status).toBe("cancelled");
      expect(signalAborted).toBe(true);
      expect(afterStopExecuted).toBe(false);
      const rec = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), cancelHandle.workflowId);
      expect(rec?.status).toBe("cancelled");
      expect(rec?.logs.some((l) => l.message.includes("POST_STOP:手动取消测试"))).toBe(true);
    } finally {
      await h.shutdown();
    }
  });

  test("enforces validation, reserved names, conflict rules, idempotent unsubscribe, and trial checks", async () => {
    const h = await createHarness({ trial: true });
    try {
      expect(() =>
        h.register({ extension: "", name: "ok", execute: () => 1 }),
      ).toThrow(/extension/);
      expect(() =>
        h.register({ extension: "e".repeat(65), name: "ok", execute: () => 1 }),
      ).toThrow(/extension 名称长度不能超过 64/);
      expect(() =>
        h.register({ extension: "ext", name: "a".repeat(65), execute: () => 1 }),
      ).toThrow(/合法的 JavaScript 标识符/);
      expect(() =>
        h.register({ extension: "ext", name: "ok", description: "d".repeat(501), execute: () => 1 }),
      ).toThrow(/description 长度不能超过 500/);
      expect(() =>
        h.register({ extension: "ext", name: "ok", signature: "s".repeat(201), execute: () => 1 }),
      ).toThrow(/signature 长度不能超过 200/);
      expect(() =>
        h.register({ extension: "ext", name: "bad-name", execute: () => 1 }),
      ).toThrow(/合法的 JavaScript 标识符/);
      expect(() =>
        h.register({ extension: "ext", name: "then", execute: () => 1 }),
      ).toThrow(/保留属性名/);
      expect(() =>
        h.register({ extension: "ext", namespace: "__proto__", name: "x", execute: () => 1 }),
      ).toThrow(/保留属性名/);
      expect(() =>
        h.register({ extension: "ext", name: "phase", execute: () => 1 }),
      ).toThrow(/不能覆盖内置属性 wf\.phase/);
      expect(() =>
        h.register({ extension: "ext", name: "spawn", scope: "phase", execute: () => 1 }),
      ).toThrow(/不能覆盖内置阶段属性 p\.spawn/);
      expect(() =>
        h.register({ extension: "ext", namespace: "memory", name: "custom", scope: "both", execute: () => 1 }),
      ).toThrow(/不能覆盖内置属性 wf\.memory/);

      // 试运行中同样执行冲突校验。
      const unsubA = h.register({ extension: "ext-a", name: "ping", scope: "workflow", execute: () => "a" });
      expect(() =>
        h.register({ extension: "ext-b", name: "ping", scope: "workflow", execute: () => "b" }),
      ).toThrow(/已被扩展 ext-a 注册/);

      // 非重叠作用域允许注册同名方法。
      const unsubPhasePing = h.register({ extension: "ext-b", name: "ping", scope: "phase", execute: () => "p" });

      // 顶层方法与命名空间冲突。
      expect(() =>
        h.register({ extension: "ext-c", namespace: "ping", name: "sub", scope: "workflow", execute: () => 1 }),
      ).toThrow(/顶层属性 ping 上冲突/);

      // 同扩展可向同一命名空间注册多个方法；跨扩展禁止占用同一命名空间。
      const unsubNs1 = h.register({ extension: "jira", namespace: "jira", name: "get", execute: () => 1 });
      const unsubNs2 = h.register({ extension: "jira", namespace: "jira", name: "update", execute: () => 2 });
      expect(() =>
        h.register({ extension: "jira", namespace: "jira", name: "get", execute: () => 3 }),
      ).toThrow(/jira\.get 已被扩展 jira 注册/);
      expect(() =>
        h.register({ extension: "other", namespace: "jira", name: "delete", execute: () => 4 }),
      ).toThrow(/已由扩展 jira 占用/);

      // 幂等取消注册后允许重新注册，且重复调用旧取消函数不影响新注册。
      unsubA();
      const unsubNew = h.register({ extension: "ext-b", name: "ping", scope: "workflow", execute: () => "b2" });
      unsubA();
      expect(() =>
        h.register({ extension: "ext-c", name: "ping", scope: "workflow", execute: () => "c" }),
      ).toThrow(/已被扩展 ext-b 注册/);

      // 非法事件载荷与不支持的 apiVersion。
      h.callerPi.events.emit(BEARBOT_WORKFLOW_REGISTER_METHOD_EVENT, { bad: true });
      expect(h.diagnostics.some((d) => d.message.includes("bearbot-workflow:register-method"))).toBe(true);

      let versionErr: Error | undefined;
      h.callerPi.events.emit(BEARBOT_WORKFLOW_REGISTER_METHOD_EVENT, {
        apiVersion: 99,
        definition: { extension: "x", name: "y", execute: () => 1 },
        accept: () => {},
        reject: (err: Error) => { versionErr = err; },
      });
      expect(versionErr?.message).toContain("不支持的 API 版本");

      unsubPhasePing();
      unsubNs1();
      unsubNs2();
      unsubNew();
    } finally {
      await h.shutdown();
    }
  });

  test("throws when bearbot-workflow is not loaded", async () => {
    const h = await createHarness({ withWorkflowExtension: false });
    try {
      expect(() =>
        h.register({ extension: "ext", name: "hello", execute: () => "hi" }),
      ).toThrow("bearbot-workflow 未加载");
    } finally {
      await h.shutdown();
    }
  });

  test("injects system prompt section for main session, skips subagents, works with workflow_run/workflow_resume, and clears on shutdown", async () => {
    const h = await createHarness();
    try {
      // 无注册方法时不注入系统提示段落。
      expect((await h.emitBeforeAgentStart()).workflow_custom_methods).toBeUndefined();

      let attempt = 0;
      const unsub = h.register({
        extension: "deploy-ext",
        namespace: "deploy",
        name: "check",
        scope: "both",
        signature: "(target: string) => { ok: boolean, role: string, attempt: number }",
        description: "检查发布目标状态",
        execute(ctx, target) {
          attempt += 1;
          if (attempt === 1) throw new Error("first-attempt-failed");
          return { ok: true, target: String(target), role: ctx.role, attempt };
        },
      });

      const mainSections = await h.emitBeforeAgentStart();
      expect(mainSections.workflow_custom_methods).toContain("wf.deploy.check / p.deploy.check");
      expect(mainSections.workflow_custom_methods).toContain("检查发布目标状态");
      expect(mainSections.workflow_custom_methods).toContain("deploy-ext");

      // workflow_run 继承 admin 角色，首次失败后用 workflow_resume 复用第一阶段检查点并在第二阶段再次调用自定义方法成功。
      h.triggerTurnStart("telegram:admin-1", "admin");
      const runRes = await h.callTool("workflow_run", {
        name: "deploy-flow",
        script: `
          const p1 = await wf.phase("prepare", async () => ({ ready: true }));
          const p2 = await wf.phase("verify", async (p) => p.deploy.check("prod"));
          return { p1, p2 };
        `,
      });
      const workflowId = (runRes.details as { workflowId: string }).workflowId;
      await waitFor(
        () => readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)?.status === "failed",
        "首次运行失败",
      );

      await h.callTool("workflow_resume", { workflowId });
      await waitFor(
        () => readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId)?.status === "completed",
        "恢复运行完成",
      );
      const completed = readWorkflowRecord(workflowStoreDir(h.agentDir, h.workspace), workflowId);
      expect(completed?.result).toEqual({
        p1: { ready: true },
        p2: { ok: true, target: "prod", role: "admin", attempt: 2 },
      });

      // 取消注册后提示段落消失。
      unsub();
      expect((await h.emitBeforeAgentStart()).workflow_custom_methods).toBeUndefined();

      // 重新注册后 session_shutdown 清空注册表，再次启动前不残留。
      h.register({ extension: "temp-ext", name: "tmpMethod", execute: () => 1 });
      expect((await h.emitBeforeAgentStart()).workflow_custom_methods).toContain("wf.tmpMethod");
      await h.emitShutdown();
      expect((await h.emitBeforeAgentStart()).workflow_custom_methods).toBeUndefined();
    } finally {
      await h.shutdown();
    }
  });

  test("skips injecting system prompt section for real subagent sessions", async () => {
    const subagentHarness = await createHarness({ sessionId: "subagent-sa-real123" });
    try {
      subagentHarness.register({
        extension: "deploy-ext",
        namespace: "deploy",
        name: "check",
        execute: () => "ok",
      });
      const subagentSections = await subagentHarness.emitBeforeAgentStart();
      expect(subagentSections.workflow_custom_methods).toBeUndefined();
    } finally {
      await subagentHarness.shutdown();
    }
  });
});
