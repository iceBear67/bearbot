import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import bearbotIm from "../../bearbot-im/index.ts";
import { getBridge, type Bridge } from "../../bearbot-im/src/bridge.ts";
import { buildDaemon, Daemon, TestRoot, waitFor as waitAsync } from "../../bearbot-im/test/daemon-env.ts";
import { agentEnv, EXTENSION_DIR, removeTempDirs, tempDir } from "../../bearbot-im/test/helpers.ts";
import { extractText } from "../../shared/stream-utils.ts";
import {
  createTestScope,
  startExtensionSession,
  startJsonHttpServer,
  waitFor,
  writeOpenAISse,
  writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import bearbotTaskMonitor from "../index.ts";

const scope = createTestScope();
const runningDaemons: Daemon[] = [];
const daemonRoots: TestRoot[] = [];

afterEach(async () => {
  for (const d of runningDaemons.splice(0)) await d.stop();
  for (const r of daemonRoots.splice(0)) r.remove();
  await scope.cleanup();
});
afterAll(removeTempDirs);

const BRIDGE_SYMBOL = Symbol.for("bearbot-im.bridge");

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function resetBridgeSingleton(): void {
  const store = globalThis as unknown as Record<symbol, Bridge | undefined>;
  store[BRIDGE_SYMBOL]?.close();
  delete store[BRIDGE_SYMBOL];
}

async function createRealSession(options: { trial?: boolean } = {}) {
  const root = scope.tempDir("bbtm-", true);
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(workspace, "AGENTS.md"), "# test\n");
  scope.setEnvs(agentEnv(root, workspace, options.trial ? { BEARBOT_TRIAL: "1" } : {}));
  scope.addCleanup(resetBridgeSingleton);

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

  const bridge = getBridge(EXTENSION_DIR);
  if (!options.trial) {
    // Stop background reconnect attempts to the non-existent gateway socket while keeping the real Bridge and TurnQueue.
    bridge.gateway.close();
  }
  return { root, workspace, agentDir, session, bridge };
}

function toolText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map((c) => c.text ?? "").join("\n");
}

function getTool(session: Awaited<ReturnType<typeof createRealSession>>["session"], name: string) {
  const tool = session.agent.state.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  return tool;
}

type QueuedPrompt = Extract<NonNullable<ReturnType<Bridge["queue"]["takeNext"]>>, { kind: "prompt" }>;

async function drainPrompts(bridge: Bridge, expectedCount: number, timeoutMs = 15_000): Promise<QueuedPrompt[]> {
  const batches: QueuedPrompt[] = [];
  await waitFor(() => {
    while (bridge.queue.size > 0) {
      const next = bridge.queue.takeNext();
      if (next?.kind === "prompt") batches.push(next);
    }
    return batches.length >= expectedCount;
  }, `expected ${expectedCount} queued wake prompts`, timeoutMs);
  return batches;
}

describe("bearbot-task-monitor", () => {
  test("loads cleanly alongside bearbot-im in trial mode and rejects task_run", async () => {
    const { session } = await createRealSession({ trial: true });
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

  test("inherits admin role and origin from a real admin turn under bearbotd and wakes the agent on completion", async () => {
    const bin = await buildDaemon(tempDir("bbtm-bin-"));
    const env = new TestRoot();
    daemonRoots.push(env);

    let llmStep = 0;
    const seenUserTurns: string[] = [];
    const llmServer = await startJsonHttpServer((_req, res, body) => {
      llmStep += 1;
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> };
      const lastUser = [...parsed.messages].reverse().find((m) => m.role === "user");
      if (lastUser) seenUserTurns.push(extractText(lastUser.content));
      const created = Math.floor(Date.now() / 1000);
      if (llmStep === 1) {
        writeOpenAISse(res, [
          {
            id: "tm-1",
            object: "chat.completion.chunk",
            created,
            model: "tm-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_tm_1",
                      type: "function",
                      function: {
                        name: "task_run",
                        arguments: JSON.stringify({
                          command: "echo hello-stdout && echo hello-stderr >&2",
                          label: "demo-job",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "tm-1",
            object: "chat.completion.chunk",
            created,
            model: "tm-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ]);
        return;
      }
      if (llmStep === 2) {
        writeOpenAITextSse(res, "tm-2", "tm-model", "后台任务已启动");
        return;
      }
      writeOpenAITextSse(res, "tm-3", "tm-model", "后台任务完成汇报");
    }, scope);

    env.writeAgentProfileFile(
      "models.json",
      JSON.stringify({
        providers: {
          localtest: {
            baseUrl: llmServer.baseUrl,
            api: "openai-completions",
            apiKey: "test-key",
            models: [{ id: "tm-model" }],
          },
        },
      }),
    );
    env.writeAgentProfileFile(
      "settings.json",
      JSON.stringify({
        quietStartup: true,
        defaultProjectTrust: "never",
        defaultProvider: "localtest",
        defaultModel: "tm-model",
      }),
    );

    const d = await Daemon.start(bin, env);
    runningDaemons.push(d);
    await d.waitLine("控制台已连接", 90_000);
    await d.waitRunning(90_000);
    await d.waitReady(1, 60_000);

    const mark = d.lines.length;
    d.send("请跑一个后台任务");
    await d.waitLine("后台任务已启动", 60_000, mark);
    await d.waitLine("后台任务完成汇报", 60_000, mark);

    const wakeTurn = seenUserTurns.find((t) => t.includes("后台任务已结束：task-1"));
    expect(wakeTurn).toBeDefined();
    expect(wakeTurn).toContain(`<bearbot-turn role="admin" origin="console:main" kind="prompt" extension="bearbot-task-monitor">`);
    expect(wakeTurn).toContain("demo-job");
    expect(wakeTurn).toContain("状态：completed");
    expect(wakeTurn).toContain("hello-stdout");
    expect(wakeTurn).toContain("hello-stderr");
  }, 180_000);

  test("wakes with failed status on non-zero exit and timed_out on timeout", async () => {
    const { session, bridge } = await createRealSession();
    const runTool = getTool(session, "task_run");

    await runTool.execute("tc-fail", { command: "echo oops >&2; exit 7" }, undefined, undefined);
    const [failed] = await drainPrompts(bridge, 1);
    expect(failed.extension).toBe("bearbot-task-monitor");
    expect(failed.request.role).toBe("member");
    expect(failed.request.origin).toBeUndefined();
    expect(failed.request.text).toContain("failed");
    expect(failed.request.text).toContain("退出码：7");
    expect(failed.request.text).toContain("oops");

    await runTool.execute(
      "tc-timeout",
      { command: "sleep 30", timeout_seconds: 1, label: "slow-job" },
      undefined,
      undefined,
    );
    const [timedOut] = await drainPrompts(bridge, 1, 10_000);
    expect(timedOut.request.role).toBe("member");
    expect(timedOut.request.text).toContain("timed_out");
    expect(timedOut.request.text).toContain("slow-job");
  }, 30_000);

  test("task_kill stops a running task without waking, rejects unknown ID, and reports already-settled tasks", async () => {
    const { session, bridge } = await createRealSession();
    const runTool = getTool(session, "task_run");
    const killTool = getTool(session, "task_kill");
    const listTool = getTool(session, "task_list");

    await expect(killTool.execute("tc-missing", { id: "task-999" }, undefined, undefined)).rejects.toThrow("找不到后台任务：task-999");

    await runTool.execute("tc-long", { command: "sleep 30" }, undefined, undefined);
    const killRes = await killTool.execute("tc-kill", { id: "task-1" }, undefined, undefined);
    expect(toolText(killRes)).toContain("已向任务 task-1");

    await waitAsync(
      "task-1 marked killed",
      5_000,
      async () => toolText(await listTool.execute("tc-list", { status: "killed" }, undefined, undefined)).includes("task-1 [killed]"),
    );

    const alreadySettled = await killTool.execute("tc-kill-again", { id: "task-1" }, undefined, undefined);
    expect(toolText(alreadySettled)).toContain("任务 task-1 已经结束（状态：killed）");
    expect(bridge.queue.size).toBe(0);
  }, 30_000);

  test("256 KiB StreamBuffer ring truncation, notice, stream filters, empty output, cwd resolution, and list filters", async () => {
    const { workspace, session, bridge } = await createRealSession();
    const subDir = join(workspace, "nested");
    mkdirSync(subDir, { recursive: true });

    const runTool = getTool(session, "task_run");
    const listTool = getTool(session, "task_list");
    const outputTool = getTool(session, "task_output");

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
    const [bigWake] = await drainPrompts(bridge, 1);
    expect(bigWake.request.text).toContain("部分输出已超过缓冲区上限被丢弃");
    expect(bigWake.request.text).toContain("TAIL_MARKER");

    const outStdout = toolText(await outputTool.execute("o1", { id: "task-1", stream: "stdout" }, undefined, undefined));
    expect(outStdout).toContain("--- stdout（已截断，总计 320012 字节） ---");
    expect(outStdout).toContain("TAIL_MARKER");
    expect(outStdout).not.toContain("--- stderr");

    const outStderr = toolText(await outputTool.execute("o2", { id: "task-1", stream: "stderr" }, undefined, undefined));
    expect(outStderr).toContain("--- stderr ---\n（空）");
    expect(outStderr).not.toContain("--- stdout");

    // Task 2: relative cwd resolves against workspace
    await runTool.execute("tc-rel", { command: "pwd", cwd: "nested" }, undefined, undefined);
    const [relWake] = await drainPrompts(bridge, 1);
    expect(relWake.request.text).toContain(subDir);

    // Task 3: nonexistent cwd fails via child error event
    await runTool.execute("tc-badcwd", { command: "echo nope", cwd: "does-not-exist-dir" }, undefined, undefined);
    const [badCwdWake] = await drainPrompts(bridge, 1);
    expect(badCwdWake.request.text).toContain("状态：failed");
    expect(badCwdWake.request.text).toContain("错误：");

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
    const { session, bridge } = await createRealSession();
    const runTool = getTool(session, "task_run");
    const listTool = getTool(session, "task_list");
    const outputTool = getTool(session, "task_output");

    await runTool.execute("tc-1", { command: "echo job-1" }, undefined, undefined);
    await runTool.execute("tc-2", { command: "echo job-2" }, undefined, undefined);
    await drainPrompts(bridge, 2, 10_000);

    for (let i = 3; i <= 52; i += 1) {
      await runTool.execute(`tc-${i}`, { command: `echo job-${i}` }, undefined, undefined);
    }
    await drainPrompts(bridge, 50, 20_000);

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
    const { workspace, session, bridge } = await createRealSession();
    const runTool = getTool(session, "task_run");
    const killTool = getTool(session, "task_kill");
    const listTool = getTool(session, "task_list");

    const pidFile = join(workspace, "grandchild.pid");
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
    }, "grandchild pid written", 5_000);
    const grandPid = Number(readFileSync(pidFile, "utf8").trim());
    scope.addCleanup(() => {
      for (const p of [grandPid, childPid]) {
        try { process.kill(p, "SIGKILL"); } catch { /* already dead */ }
      }
    });
    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(grandPid)).toBe(true);

    await killTool.execute("tc-kill-pg", { id: "task-1" }, undefined, undefined);
    // Escalation happens after 5s KILL_GRACE_MS -> both child and grandchild must be terminated by SIGKILL.
    await waitFor(() => !isPidAlive(childPid) && !isPidAlive(grandPid), "process group terminated by SIGKILL", 15_000);
    await waitAsync(
      "task-1 marked killed after SIGKILL",
      5_000,
      async () => toolText(await listTool.execute("l-k", { status: "killed" }, undefined, undefined)).includes("task-1 [killed]"),
    );
    expect(bridge.queue.size).toBe(0);
  }, 30_000);

  test("session_shutdown kills running tasks and suppresses wake notifications", async () => {
    const { session, bridge } = await createRealSession();
    const runTool = getTool(session, "task_run");
    const startRes = await runTool.execute("tc-shut", { command: "sleep 30" }, undefined, undefined);
    const pid = (startRes.details as { pid: number }).pid;
    expect(isPidAlive(pid)).toBe(true);

    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await waitFor(() => !isPidAlive(pid), "running task killed on session_shutdown", 5_000);
    expect(bridge.queue.size).toBe(0);
  }, 30_000);
});
