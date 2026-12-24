import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionError,
  type ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, test } from "vitest";
import {
  BEARBOT_CONNECT_EVENT,
  type BearbotApi,
  type BearbotConnectRequest,
  type PromptRequest,
  type TurnInfo,
} from "../../../sdk/index.ts";
import bearbotIm from "../../bearbot-im/index.ts";
import { agentEnv } from "../../bearbot-im/test/helpers.ts";
import bearbotTaskMonitor from "../index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedSession {
  prompts: PromptRequest[];
  diagnostics: { level: "error" | "warning"; message: string; detail?: string }[];
  triggerTurnStart: (turn: TurnInfo) => void;
  triggerTurnEnd: () => void;
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  errors: ExtensionError[];
}

async function createTestSession(workspace: string, agentDir: string): Promise<RecordedSession> {
  const prompts: PromptRequest[] = [];
  const diagnostics: { level: "error" | "warning"; message: string; detail?: string }[] = [];
  const turnStartListeners: ((turn: TurnInfo) => void)[] = [];
  const turnEndListeners: ((turn: TurnInfo, result: { text: string; aborted: boolean; error?: string }) => void)[] = [];

  const harness: ExtensionFactory = (pi: ExtensionAPI) => {
    const api: BearbotApi = {
      apiVersion: 1,
      workspace: { dir: workspace },
      trial: false,
      onMessage: () => () => {},
      onAction: () => () => {},
      onTurnStart: (listener) => {
        turnStartListeners.push(listener);
        return () => {
          const idx = turnStartListeners.indexOf(listener);
          if (idx >= 0) turnStartListeners.splice(idx, 1);
        };
      },
      onTurnEnd: (listener) => {
        turnEndListeners.push(listener);
        return () => {
          const idx = turnEndListeners.indexOf(listener);
          if (idx >= 0) turnEndListeners.splice(idx, 1);
        };
      },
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
      isAdmin: () => false,
      diagnostic: (entry) => {
        diagnostics.push(entry);
      },
    };
    pi.events.on(BEARBOT_CONNECT_EVENT, (data: unknown) => {
      const req = data as BearbotConnectRequest;
      req.resolve(api);
    });
  };

  const loader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    extensionFactories: [
      { name: "harness", factory: harness },
      { name: "bearbot-task-monitor", factory: bearbotTaskMonitor },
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
  const errors: ExtensionError[] = [];
  await session.bindExtensions({ onError: (err) => errors.push(err) });

  return {
    prompts,
    diagnostics,
    triggerTurnStart: (turn) => {
      for (const fn of turnStartListeners) fn(turn);
    },
    triggerTurnEnd: () => {
      const dummy: TurnInfo = { origin: "", role: "member", senders: [], messages: [] };
      for (const fn of turnEndListeners) fn(dummy, { text: "", aborted: false });
    },
    session,
    errors,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timed out");
}

function toolText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map((c) => c.text ?? "").join("\n");
}

function getTool(session: RecordedSession["session"], name: string) {
  const tool = session.agent.state.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  return tool;
}

describe("bearbot-task-monitor", () => {
  test("loads cleanly alongside bearbot-im in trial mode and rejects task_run", async () => {
    const root = makeTempDir("bbtm-trial-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(root, "home"), { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# test\n");
    const prevTrial = process.env.BEARBOT_TRIAL;
    Object.assign(process.env, agentEnv(root, workspace, { BEARBOT_TRIAL: "1" }));
    try {
      const loader = new DefaultResourceLoader({
        cwd: workspace,
        agentDir,
        extensionFactories: [
          { name: "bearbot-im", factory: bearbotIm },
          { name: "bearbot-task-monitor", factory: bearbotTaskMonitor },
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
      const errors: ExtensionError[] = [];
      await session.bindExtensions({ onError: (err) => errors.push(err) });
      expect(errors).toEqual([]);
      const names = session.agent.state.tools.map((t) => t.name);
      expect(names).toContain("task_run");
      expect(names).toContain("task_list");
      expect(names).toContain("task_output");
      expect(names).toContain("task_kill");
      expect(session.systemPrompt).toContain("task_run");
      expect(session.systemPrompt).toContain("不要用 bash sleep、task_list、task_output 或 tmux 循环轮询等待结果");
      expect(session.systemPrompt).toContain("bearbot_apply");
      expect(session.systemPrompt).toContain("SIGTERM");

      const runTool = getTool(session, "task_run");
      await expect(
        runTool.execute("tc-1", { command: "echo hi" }, undefined, undefined),
      ).rejects.toThrow("试运行中不能启动后台任务");
      session.dispose();
    } finally {
      if (prevTrial === undefined) delete process.env.BEARBOT_TRIAL;
      else process.env.BEARBOT_TRIAL = prevTrial;
    }
  });

  test("inherits admin role from the originating admin turn and preserves output/status", async () => {
    const root = makeTempDir("bbtm-run-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    try {
      expect(ctx.errors).toEqual([]);
      ctx.triggerTurnStart({
        origin: "telegram:-100123",
        role: "admin",
        senders: [],
        messages: [],
      });

      const runTool = getTool(ctx.session, "task_run");
      const listTool = getTool(ctx.session, "task_list");
      const outputTool = getTool(ctx.session, "task_output");

      const startRes = await runTool.execute(
        "tc-start",
        { command: "echo hello-stdout && echo hello-stderr >&2", label: "demo-job" },
        undefined,
        undefined,
      );
      expect(toolText(startRes)).toContain("task-1");

      await waitFor(() => ctx.prompts.length === 1);
      expect(ctx.prompts[0].role).toBe("admin");
      expect(ctx.prompts[0].origin).toBe("telegram:-100123");
      expect(ctx.prompts[0].text).toContain("task-1");
      expect(ctx.prompts[0].text).toContain("demo-job");
      expect(ctx.prompts[0].text).toContain("completed");
      expect(ctx.prompts[0].text).toContain("hello-stdout");
      expect(ctx.prompts[0].text).toContain("hello-stderr");

      const listRes = await listTool.execute("tc-list", { status: "completed" }, undefined, undefined);
      expect(toolText(listRes)).toContain("task-1 [completed]");

      const outRes = await outputTool.execute("tc-out", { id: "task-1", stream: "both" }, undefined, undefined);
      expect(toolText(outRes)).toContain("hello-stdout");
      expect(toolText(outRes)).toContain("hello-stderr");
    } finally {
      ctx.session.dispose();
    }
  });

  test("wakes agent with failed status on non-zero exit and timed_out on timeout", async () => {
    const root = makeTempDir("bbtm-fail-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    try {
      const runTool = getTool(ctx.session, "task_run");
      await runTool.execute("tc-fail", { command: "echo oops >&2; exit 7" }, undefined, undefined);
      await waitFor(() => ctx.prompts.length === 1);
      expect(ctx.prompts[0].role).toBe("member");
      expect(ctx.prompts[0].origin).toBeUndefined();
      expect(ctx.prompts[0].text).toContain("failed");
      expect(ctx.prompts[0].text).toContain("退出码：7");
      expect(ctx.prompts[0].text).toContain("oops");

      await runTool.execute(
        "tc-timeout",
        { command: "sleep 30", timeout_seconds: 1, label: "slow-job" },
        undefined,
        undefined,
      );
      await waitFor(() => ctx.prompts.length === 2, 8000);
      expect(ctx.prompts[1].role).toBe("member");
      expect(ctx.prompts[1].text).toContain("timed_out");
      expect(ctx.prompts[1].text).toContain("slow-job");
    } finally {
      ctx.session.dispose();
    }
  });

  test("falls back to member role for member/system turns and when no turn is active", async () => {
    const root = makeTempDir("bbtm-role-fallback-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    try {
      const runTool = getTool(ctx.session, "task_run");

      ctx.triggerTurnStart({ origin: "telegram:-100123", role: "member", senders: [], messages: [] });
      await runTool.execute("tc-member", { command: "echo member-job" }, undefined, undefined);
      await waitFor(() => ctx.prompts.length === 1);
      expect(ctx.prompts[0].role).toBe("member");
      expect(ctx.prompts[0].origin).toBe("telegram:-100123");
      expect(ctx.prompts[0].text).toContain("member-job");

      ctx.triggerTurnEnd();
      ctx.triggerTurnStart({ origin: "system:cron", role: "system", senders: [], messages: [] });
      await runTool.execute("tc-system", { command: "echo system-job" }, undefined, undefined);
      await waitFor(() => ctx.prompts.length === 2);
      expect(ctx.prompts[1].role).toBe("member");
      expect(ctx.prompts[1].origin).toBe("system:cron");

      ctx.triggerTurnEnd();
      await runTool.execute("tc-no-turn", { command: "echo no-turn-job" }, undefined, undefined);
      await waitFor(() => ctx.prompts.length === 3);
      expect(ctx.prompts[2].role).toBe("member");
      expect(ctx.prompts[2].origin).toBeUndefined();
    } finally {
      ctx.session.dispose();
    }
  });

  test("failure and timeout wake paths keep the role recorded at task creation", async () => {
    const root = makeTempDir("bbtm-role-inherit-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    try {
      const runTool = getTool(ctx.session, "task_run");

      ctx.triggerTurnStart({ origin: "telegram:-100123", role: "admin", senders: [], messages: [] });
      await runTool.execute(
        "tc-admin-fail",
        { command: "sleep 0.2; echo oops >&2; exit 7" },
        undefined,
        undefined,
      );
      ctx.triggerTurnEnd();
      ctx.triggerTurnStart({ origin: "telegram:-100123", role: "member", senders: [], messages: [] });
      await waitFor(() => ctx.prompts.length === 1);
      expect(ctx.prompts[0].role).toBe("admin");
      expect(ctx.prompts[0].origin).toBe("telegram:-100123");
      expect(ctx.prompts[0].text).toContain("failed");
      expect(ctx.prompts[0].text).toContain("退出码：7");
      expect(ctx.prompts[0].text).toContain("oops");

      ctx.triggerTurnEnd();
      ctx.triggerTurnStart({ origin: "telegram:-100123", role: "admin", senders: [], messages: [] });
      await runTool.execute(
        "tc-admin-timeout",
        { command: "sleep 30", timeout_seconds: 1, label: "slow-admin-job" },
        undefined,
        undefined,
      );
      ctx.triggerTurnEnd();
      ctx.triggerTurnStart({ origin: "telegram:-100123", role: "member", senders: [], messages: [] });
      await waitFor(() => ctx.prompts.length === 2, 8000);
      expect(ctx.prompts[1].role).toBe("admin");
      expect(ctx.prompts[1].origin).toBe("telegram:-100123");
      expect(ctx.prompts[1].text).toContain("timed_out");
      expect(ctx.prompts[1].text).toContain("slow-admin-job");
    } finally {
      ctx.session.dispose();
    }
  });

  test("task_kill stops a running task without waking the agent", async () => {
    const root = makeTempDir("bbtm-kill-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    try {
      const runTool = getTool(ctx.session, "task_run");
      const killTool = getTool(ctx.session, "task_kill");
      const listTool = getTool(ctx.session, "task_list");

      await runTool.execute("tc-long", { command: "sleep 30" }, undefined, undefined);
      const killRes = await killTool.execute("tc-kill", { id: "task-1" }, undefined, undefined);
      expect(toolText(killRes)).toContain("已向任务 task-1");

      let killed = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const listRes = await listTool.execute("tc-list", { status: "killed" }, undefined, undefined);
        if (toolText(listRes).includes("task-1 [killed]")) {
          killed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(killed).toBe(true);
      expect(ctx.prompts).toHaveLength(0);
    } finally {
      ctx.session.dispose();
    }
  });
});
