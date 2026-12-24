import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { BEARBOT_CONNECT_EVENT, type BearbotApi, type BearbotConnectRequest, type PromptRequest } from "../../../sdk/index.ts";
import bearbotIm from "../../bearbot-im/index.ts";
import type { Bridge } from "../../bearbot-im/src/bridge.ts";
import { agentEnv } from "../../bearbot-im/test/helpers.ts";
import {
  createBearbotHarness,
  createTestScope,
  startExtensionSession,
  waitFor as waitUntil,
} from "../../shared/test-helpers.ts";
import bearbotTaskMonitor from "../index.ts";

const scope = createTestScope();
afterEach(() => scope.cleanup());

const BRIDGE_SYMBOL = Symbol.for("bearbot-im.bridge");

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function createTestSession(workspace: string, agentDir: string) {
  const harness = createBearbotHarness({ workspace, isAdmin: () => false });
  const { session, errors } = await startExtensionSession({
    cwd: workspace,
    agentDir,
    scope,
    extensionFactories: [
      { name: "harness", factory: harness.factory },
      { name: "bearbot-task-monitor", factory: bearbotTaskMonitor },
    ],
  });
  return { ...harness, session, errors };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  await waitUntil(predicate, "waitFor timed out", timeoutMs);
}

function toolText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map((c) => c.text ?? "").join("\n");
}

function getTool(session: Awaited<ReturnType<typeof createTestSession>>["session"], name: string) {
  const tool = session.agent.state.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  return tool;
}

describe("bearbot-task-monitor", () => {
  test("loads cleanly alongside bearbot-im in trial mode and rejects task_run", async () => {
    const root = scope.tempDir("bbtm-trial-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(root, "home"), { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# test\n");
    scope.setEnvs(agentEnv(root, workspace, { BEARBOT_TRIAL: "1" }));
    scope.addCleanup(() => {
      const store = globalThis as unknown as Record<symbol, Bridge | undefined>;
      store[BRIDGE_SYMBOL]?.close();
      delete store[BRIDGE_SYMBOL];
    });

    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        { name: "bearbot-im", factory: bearbotIm },
        { name: "bearbot-task-monitor", factory: bearbotTaskMonitor },
      ],
    });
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
  }, 30_000);

  test("inherits admin role from the originating admin turn and preserves output/status", async () => {
    const root = scope.tempDir("bbtm-run-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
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
  }, 30_000);

  test("wakes agent with failed status on non-zero exit and timed_out on timeout", async () => {
    const root = scope.tempDir("bbtm-fail-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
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
    await waitFor(() => ctx.prompts.length === 2, 10_000);
    expect(ctx.prompts[1].role).toBe("member");
    expect(ctx.prompts[1].text).toContain("timed_out");
    expect(ctx.prompts[1].text).toContain("slow-job");
  }, 30_000);

  test("falls back to member role for member/system turns and when no turn is active", async () => {
    const root = scope.tempDir("bbtm-role-fallback-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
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
  }, 30_000);

  test("failure and timeout wake paths keep the role recorded at task creation", async () => {
    const root = scope.tempDir("bbtm-role-inherit-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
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
    await waitFor(() => ctx.prompts.length === 2, 10_000);
    expect(ctx.prompts[1].role).toBe("admin");
    expect(ctx.prompts[1].origin).toBe("telegram:-100123");
    expect(ctx.prompts[1].text).toContain("timed_out");
    expect(ctx.prompts[1].text).toContain("slow-admin-job");
  }, 30_000);

  test("task_kill stops a running task without waking, rejects unknown ID, and reports already-settled tasks", async () => {
    const root = scope.tempDir("bbtm-kill-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    const runTool = getTool(ctx.session, "task_run");
    const killTool = getTool(ctx.session, "task_kill");
    const listTool = getTool(ctx.session, "task_list");

    await expect(killTool.execute("tc-missing", { id: "task-999" }, undefined, undefined)).rejects.toThrow("找不到后台任务：task-999");

    await runTool.execute("tc-long", { command: "sleep 30" }, undefined, undefined);
    const killRes = await killTool.execute("tc-kill", { id: "task-1" }, undefined, undefined);
    expect(toolText(killRes)).toContain("已向任务 task-1");

    const deadline = Date.now() + 5_000;
    let settledKilled = false;
    while (Date.now() < deadline) {
      const listRes = await listTool.execute("tc-list", { status: "killed" }, undefined, undefined);
      if (toolText(listRes).includes("task-1 [killed]")) {
        settledKilled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(settledKilled).toBe(true);

    const alreadySettled = await killTool.execute("tc-kill-again", { id: "task-1" }, undefined, undefined);
    expect(toolText(alreadySettled)).toContain("任务 task-1 已经结束（状态：killed）");
    expect(ctx.prompts).toHaveLength(0);
  }, 30_000);

  test("256 KiB StreamBuffer ring truncation, notice, stream filters, empty output, cwd resolution, and list filters", async () => {
    const root = scope.tempDir("bbtm-ring-", true);
    const workspace = join(root, "workspace");
    const subDir = join(workspace, "nested");
    const agentDir = join(root, "agent");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    const runTool = getTool(ctx.session, "task_run");
    const listTool = getTool(ctx.session, "task_list");
    const outputTool = getTool(ctx.session, "task_output");

    // Empty list messages
    expect(toolText(await listTool.execute("l0", {}, undefined, undefined))).toBe("当前没有后台任务。");
    expect(toolText(await listTool.execute("l1", { status: "running" }, undefined, undefined))).toBe("当前没有状态为 running 的后台任务。");

    // Task 1: emits > 300 KiB to stdout in multiple chunks + final tail marker, empty stderr
    await runTool.execute(
      "tc-big",
      {
        command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("H".repeat(200000)); process.stdout.write("M".repeat(120000)); process.stdout.write("TAIL_MARKER\\n");'`,
      },
      undefined,
      undefined,
    );
    await waitFor(() => ctx.prompts.length === 1);
    expect(ctx.prompts[0].text).toContain("部分输出已超过缓冲区上限被丢弃");
    expect(ctx.prompts[0].text).toContain("TAIL_MARKER");

    const outStdout = toolText(await outputTool.execute("o1", { id: "task-1", stream: "stdout" }, undefined, undefined));
    expect(outStdout).toContain("--- stdout（已截断，总计 320012 字节） ---");
    expect(outStdout).toContain("TAIL_MARKER");
    expect(outStdout).not.toContain("--- stderr");

    const outStderr = toolText(await outputTool.execute("o2", { id: "task-1", stream: "stderr" }, undefined, undefined));
    expect(outStderr).toContain("--- stderr ---\n（空）");
    expect(outStderr).not.toContain("--- stdout");

    // Task 2: relative cwd resolves against workspace
    await runTool.execute("tc-rel", { command: "pwd", cwd: "nested" }, undefined, undefined);
    await waitFor(() => ctx.prompts.length === 2);
    expect(ctx.prompts[1].text).toContain(subDir);

    // Task 3: nonexistent cwd fails via child error event
    await runTool.execute("tc-badcwd", { command: "echo nope", cwd: "does-not-exist-dir" }, undefined, undefined);
    await waitFor(() => ctx.prompts.length === 3);
    expect(ctx.prompts[2].text).toContain("状态：failed");
    expect(ctx.prompts[2].text).toContain("错误：");

    // Verify status filters
    const completedList = toolText(await listTool.execute("l2", { status: "completed" }, undefined, undefined));
    expect(completedList).toContain("task-1 [completed]");
    expect(completedList).toContain("task-2 [completed]");
    expect(completedList).not.toContain("task-3");

    const failedList = toolText(await listTool.execute("l3", { status: "failed" }, undefined, undefined));
    expect(failedList).toContain("task-3 [failed]");
    expect(failedList).not.toContain("task-1");
  }, 30_000);

  test("evicts oldest finished tasks beyond MAX_FINISHED_TASKS = 50", async () => {
    const root = scope.tempDir("bbtm-evict-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    const runTool = getTool(ctx.session, "task_run");
    const listTool = getTool(ctx.session, "task_list");
    const outputTool = getTool(ctx.session, "task_output");

    // Finish task-1 and task-2 first so their eviction order is deterministic.
    await runTool.execute("tc-1", { command: "echo job-1" }, undefined, undefined);
    await runTool.execute("tc-2", { command: "echo job-2" }, undefined, undefined);
    await waitFor(() => ctx.prompts.length === 2, 10_000);

    for (let i = 3; i <= 52; i += 1) {
      await runTool.execute(`tc-${i}`, { command: `echo job-${i}` }, undefined, undefined);
    }
    await waitFor(() => ctx.prompts.length === 52, 20_000);

    const listRes = await listTool.execute("l-all", { status: "all" }, undefined, undefined);
    const listed = (listRes.details as { tasks: Array<{ id: string }> }).tasks;
    expect(listed).toHaveLength(50);
    expect(listed.some((t) => t.id === "task-1")).toBe(false);
    expect(listed.some((t) => t.id === "task-2")).toBe(false);
    expect(listed.some((t) => t.id === "task-52")).toBe(true);

    await expect(outputTool.execute("o-old", { id: "task-1" }, undefined, undefined)).rejects.toThrow("找不到后台任务：task-1");
    await expect(outputTool.execute("o-old2", { id: "task-2" }, undefined, undefined)).rejects.toThrow("找不到后台任务：task-2");
    expect(toolText(await outputTool.execute("o-new", { id: "task-52" }, undefined, undefined))).toContain("job-52");
  }, 45_000);

  test("kills grandchild process group and escalates SIGTERM-ignoring process to SIGKILL", async () => {
    const root = scope.tempDir("bbtm-pg-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    const runTool = getTool(ctx.session, "task_run");
    const killTool = getTool(ctx.session, "task_kill");
    const listTool = getTool(ctx.session, "task_list");

    const pidFile = join(workspace, "grandchild.pid");
    // Spawn a bash job that ignores SIGTERM and spawns a grandchild that installs its SIGTERM handler before writing its PID.
    const grandScript = `const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const cmd = `trap "" TERM; ${JSON.stringify(process.execPath)} -e ${JSON.stringify(grandScript)} & wait`;
    const startRes = await runTool.execute("tc-sigkill", { command: cmd }, undefined, undefined);
    const childPid = (startRes.details as { pid: number }).pid;

    await waitFor(() => {
      try {
        return readFileSync(pidFile, "utf8").trim().length > 0;
      } catch {
        return false;
      }
    }, 5_000);
    const grandPid = Number(readFileSync(pidFile, "utf8").trim());
    scope.addCleanup(() => {
      for (const p of [grandPid, childPid]) {
        try { process.kill(p, "SIGKILL"); } catch { /* already dead */ }
      }
    });
    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(grandPid)).toBe(true);

    await killTool.execute("tc-kill-pg", { id: "task-1" }, undefined, undefined);
    // Both ignore SIGTERM, so both must still be alive briefly before the 5s SIGKILL escalation fires.
    await new Promise((r) => setTimeout(r, 300));
    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(grandPid)).toBe(true);

    // Escalation happens after 5s KILL_GRACE_MS -> both child and grandchild must be terminated by SIGKILL.
    await waitFor(() => !isPidAlive(childPid) && !isPidAlive(grandPid), 15_000);
    const killDeadline = Date.now() + 5_000;
    let markedKilled = false;
    while (Date.now() < killDeadline) {
      const listRes = await listTool.execute("l-k", { status: "killed" }, undefined, undefined);
      if (toolText(listRes).includes("task-1 [killed]")) {
        markedKilled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(markedKilled).toBe(true);
    expect(ctx.prompts).toHaveLength(0);
  }, 30_000);

  test("session_shutdown kills running tasks and suppresses wake notifications", async () => {
    const root = scope.tempDir("bbtm-shut-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const ctx = await createTestSession(workspace, agentDir);
    const runTool = getTool(ctx.session, "task_run");
    const startRes = await runTool.execute("tc-shut", { command: "sleep 30" }, undefined, undefined);
    const pid = (startRes.details as { pid: number }).pid;
    expect(isPidAlive(pid)).toBe(true);

    await ctx.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await waitFor(() => !isPidAlive(pid), 5_000);
    await new Promise((r) => setTimeout(r, 150));
    expect(ctx.prompts).toHaveLength(0);
  }, 30_000);

  test("records error diagnostic when bearbot.prompt rejects during wake", async () => {
    const root = scope.tempDir("bbtm-wakeerr-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const diagnostics: Array<{ level: "error" | "warning"; message: string; detail?: string }> = [];
    const failingApi: BearbotApi = {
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
      prompt: async (_req: PromptRequest) => { throw new Error("prompt queue unavailable"); },
      post: async () => ({ ref: "x", held: false }),
      edit: async () => {},
      delete: async () => {},
      react: async () => {},
      history: async () => [],
      user: async () => null,
      avatar: async () => null,
      bindings: () => [],
      isAdmin: () => false,
      diagnostic: (entry) => diagnostics.push(entry),
    };

    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        {
          name: "failing-prompt-harness",
          factory: (pi: ExtensionAPI) => {
            pi.events.on(BEARBOT_CONNECT_EVENT, (raw) => {
              (raw as BearbotConnectRequest).resolve(failingApi);
            });
          },
        },
        { name: "bearbot-task-monitor", factory: bearbotTaskMonitor },
      ],
    });
    expect(errors).toEqual([]);

    const runTool = getTool(session, "task_run");
    await runTool.execute("tc-werr", { command: "echo wake-fail" }, undefined, undefined);
    await waitFor(() => diagnostics.length === 1);
    expect(diagnostics[0].level).toBe("error");
    expect(diagnostics[0].message).toContain("后台任务 task-1 结束后唤醒 agent 失败");
    expect(diagnostics[0].detail).toContain("prompt queue unavailable");
  }, 30_000);
});
