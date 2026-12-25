import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { extractText } from "../../shared/stream-utils.ts";
import {
  createTestScope,
  startJsonHttpServer,
  waitFor,
  writeOpenAISse,
  writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import { buildDaemon, Daemon, TestRoot } from "./daemon-env.ts";
import { removeTempDirs, tempDir } from "./helpers.ts";

const ACP_WORKER = fileURLToPath(new URL("../../bearbot-workflow/test/test-acp-worker.mjs", import.meta.url));
const scope = createTestScope();
let daemonBin = "";

beforeAll(async () => {
  daemonBin = await buildDaemon(tempDir("bbim-guard-bin-"));
}, 600_000);

afterAll(removeTempDirs);

const roots: TestRoot[] = [];
const daemons: Daemon[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const r of roots.splice(0)) r.remove();
  await scope.cleanup();
});

function writeWorkerAgent(env: TestRoot): void {
  env.writeWorkspaceFile(
    ".pi/agents/worker.md",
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
  );
}

function writeLocalModel(env: TestRoot, baseUrl: string, modelId = "guard-model"): void {
  env.writeAgentProfileFile(
    "models.json",
    JSON.stringify({
      providers: {
        localtest: {
          baseUrl,
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: modelId }],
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
      defaultModel: modelId,
    }),
  );
}

type ToolCallSpec = { id: string; name: string; args: Record<string, unknown> };

function sendToolCallSse(
  res: import("node:http").ServerResponse,
  id: string,
  model: string,
  call: ToolCallSpec,
): void {
  const created = Math.floor(Date.now() / 1000);
  writeOpenAISse(res, [
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
  ]);
}

describe("bearbot_apply force guard against real bearbotd, bearbot-im, bearbot-subagent, and bearbot-workflow", () => {
  test("rejects apply for running subagent, running workflow with pendingAsk, and custom before-apply listener; force: true proceeds with warnings and restarts", async () => {
    const env = new TestRoot();
    roots.push(env);
    writeWorkerAgent(env);

    // Add a real workspace extension registering a generic bearbot:before-apply listener.
    env.writeWorkspaceFile(
      ".pi/extensions/custom-guard.ts",
      `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.events.on("bearbot:before-apply", (raw: unknown) => {
    const ev = raw as { apiVersion?: number; force?: boolean; reject?: (reason: string) => void; warn?: (msg: string) => void } | null;
    if (!ev || ev.apiVersion !== 1) return;
    ev.reject?.("自定义后台扩展拒绝重启");
    if (ev.force) ev.warn?.("自定义后台扩展将在重启时中止任务");
  });
}
`,
    );

    const toolResults = new Map<string, string>();
    let step = 0;
    let standaloneRunId = "";
    let askWorkflowId = "";
    let childWorkflowId = "";

    const llmServer = await startJsonHttpServer(async (_req, res, body) => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; tool_call_id?: string; content: unknown }> };
      for (const msg of parsed.messages) {
        if (msg.role === "tool" && msg.tool_call_id) {
          toolResults.set(msg.tool_call_id, extractText(msg.content));
        }
      }
      step += 1;

      if (step === 1) {
        // Spawn standalone subagent
        sendToolCallSse(res, "g-1", "guard-model", {
          id: "tc-sub",
          name: "subagent",
          args: { agent: "worker", task: "[DELAY:30000] standalone-task" },
        });
        return;
      }
      if (step === 2) {
        const subText = toolResults.get("tc-sub") ?? "";
        standaloneRunId = /sa-[a-z0-9-]+/i.exec(subText)?.[0] ?? "";
        // Start a workflow that enters pendingAsk via wf.ask(...)
        sendToolCallSse(res, "g-2", "guard-model", {
          id: "tc-wf-ask",
          name: "workflow_run",
          args: {
            name: "ask-pipeline",
            script: `return await wf.phase("approve", async (p) => { return await p.ask({ question: "确认发布到生产环境吗？" }); });`,
          },
        });
        return;
      }
      if (step === 3) {
        const wfText = toolResults.get("tc-wf-ask") ?? "";
        askWorkflowId = /wf-[a-z0-9-]+/i.exec(wfText)?.[0] ?? "";
        // Start a workflow spawning a child subagent
        sendToolCallSse(res, "g-3", "guard-model", {
          id: "tc-wf-child",
          name: "workflow_run",
          args: {
            name: "build-pipeline",
            script: `return await wf.phase("build", async (p) => { return await p.spawn({ agent: "worker", task: "[DELAY:30000] wf-child" }); });`,
          },
        });
        return;
      }
      if (step === 4) {
        const wfChildText = toolResults.get("tc-wf-child") ?? "";
        childWorkflowId = /wf-[a-z0-9-]+/i.exec(wfChildText)?.[0] ?? "";
        // Wait until ask-pipeline reaches pendingAsk and build-pipeline spawns its child subagent
        await waitFor(
          () => {
            const logText = env.readLog(join(env.path("/bearbot/profile/agent/workflow-runs"), `${askWorkflowId}.json`));
            const childText = env.readLog(join(env.path("/bearbot/profile/agent/workflow-runs"), `${childWorkflowId}.json`));
            return logText.includes("approve") && /"runId":\s*"sa-/.test(childText);
          },
          "workflows entered approve/build with child subagent",
          15_000,
        );
        // Poll workflow_status on askWorkflowId to confirm pendingAsk is active before calling bearbot_apply
        sendToolCallSse(res, "g-4", "guard-model", {
          id: "tc-wf-status",
          name: "workflow_status",
          args: { workflowId: askWorkflowId },
        });
        return;
      }
      if (step === 5) {
        // Attempt bearbot_apply without force -> must be rejected by subagent, workflows (including pendingAsk), and custom-guard
        sendToolCallSse(res, "g-5", "guard-model", {
          id: "tc-apply-reject",
          name: "bearbot_apply",
          args: { summary: "combined guard test" },
        });
        return;
      }
      if (step === 6) {
        // Verify bearbot_status does NOT report pending restart
        sendToolCallSse(res, "g-6", "guard-model", {
          id: "tc-status-before",
          name: "bearbot_status",
          args: {},
        });
        return;
      }
      if (step === 7) {
        // Call bearbot_apply with force: true -> must proceed with resumption warnings and schedule restart
        sendToolCallSse(res, "g-7", "guard-model", {
          id: "tc-apply-force",
          name: "bearbot_apply",
          args: { summary: "combined guard test", force: true },
        });
        return;
      }
      if (step === 8) {
        sendToolCallSse(res, "g-8", "guard-model", {
          id: "tc-status-after",
          name: "bearbot_status",
          args: {},
        });
        return;
      }
      writeOpenAITextSse(res, `g-done-${step}`, "guard-model", "apply guard verification complete");
    }, scope);

    writeLocalModel(env, llmServer.baseUrl);
    const d = await Daemon.start(daemonBin, env);
    daemons.push(d);
    await d.waitLine("控制台已连接", 90_000);
    const first = await d.waitRunning(90_000);
    await d.waitReady(1, 60_000);

    const mark = d.lines.length;
    d.send("run apply guard test");
    await d.waitLine("apply guard verification complete", 120_000, mark);

    // Daemon must restart after the turn finishes because force: true accepted apply/1
    await d.waitRunning(90_000, first.pid);
    await d.waitReady(2, 60_000);

    expect(standaloneRunId).toMatch(/^sa-/);
    expect(askWorkflowId).toMatch(/^wf-/);
    expect(childWorkflowId).toMatch(/^wf-/);

    const rejectMsg = toolResults.get("tc-apply-reject") ?? "";
    expect(rejectMsg).toContain("bearbot_apply 已被拒绝");
    expect(rejectMsg).toContain(standaloneRunId);
    expect(rejectMsg).toContain("subagent_resume");
    expect(rejectMsg).toContain(askWorkflowId);
    expect(rejectMsg).toContain("ask-pipeline");
    expect(rejectMsg).toContain("等待答复(");
    expect(rejectMsg).toContain(childWorkflowId);
    expect(rejectMsg).toContain("build-pipeline");
    expect(rejectMsg).toContain("当前阶段：build");
    expect(rejectMsg).toContain("workflow_resume");
    expect(rejectMsg).toContain("自定义后台扩展拒绝重启");
    expect(rejectMsg).toContain("force: true");

    expect(toolResults.get("tc-status-before")).not.toContain("已安排本轮结束后重启");

    const forcedMsg = toolResults.get("tc-apply-force") ?? "";
    expect(forcedMsg).toContain("已安排，本轮结束后重启（快照 apply/1）");
    expect(forcedMsg).toContain(standaloneRunId);
    expect(forcedMsg).toContain("subagent_resume");
    expect(forcedMsg).toContain(askWorkflowId);
    expect(forcedMsg).toContain(childWorkflowId);
    expect(forcedMsg).toContain("workflow_resume");
    expect(forcedMsg).toContain("自定义后台扩展将在重启时中止任务");

    expect(toolResults.get("tc-status-after")).toContain("已安排本轮结束后重启");
  }, 240_000);
});
