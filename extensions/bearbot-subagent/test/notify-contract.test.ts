import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
  captureTools,
  createBearbotHarness,
  createTestScope,
  createToolCaller,
  startExtensionSession,
  waitFor,
} from "../../shared/test-helpers.ts";
import bearbotSubagent from "../index.ts";
import { NOTIFY_ORIGIN_ENV } from "../src/runner.ts";

const MOCK_ACP_AGENT = fileURLToPath(new URL("./mock-acp-agent.mjs", import.meta.url));
const scope = createTestScope();
afterEach(() => scope.cleanup());

async function createNotifyHarness(options: {
  notifyOriginEnv?: string;
  role: "admin" | "member";
}) {
  const root = scope.tempDir("bb-subagent-notify-", true);
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  scope.setEnvs({
    PI_CODING_AGENT_DIR: agentDir,
    BEARBOT_WORKSPACE_DIR: workspace,
    BEARBOT_TRIAL: undefined,
    [NOTIFY_ORIGIN_ENV]: options.notifyOriginEnv,
  });

  writeFileSync(
    join(workspace, ".pi", "agents", "fast-acp.md"),
    [
      "---",
      "name: fast-acp",
      "description: 快速 ACP 测试代理",
      "transport: acp",
      `command: ${process.execPath}`,
      `args: [${JSON.stringify(MOCK_ACP_AGENT)}]`,
      "env:",
      `  MOCK_ACP_STATE_DIR: ${JSON.stringify(join(root, "state"))}`,
      "---",
      "测试",
    ].join("\n"),
  );

  const tools = new Map<string, ToolDefinition>();
  const sendMessageCalls: unknown[] = [];

  const harness = createBearbotHarness({
    workspace,
    isAdmin: () => options.role === "admin",
    classifier: {
      apiVersion: 1,
      isEnabled: () => false,
      captureCurrentContext: () => ({ role: options.role, sourceTurnId: "t-1", messages: [], rules: { kind: "none" } }),
      checkSubagentToolCall: async () => undefined,
    },
  });

  const instrumentSubagent = (pi: ExtensionAPI) => {
    const origSendMessage = pi.sendMessage.bind(pi);
    pi.sendMessage = ((...args: Parameters<ExtensionAPI["sendMessage"]>) => {
      sendMessageCalls.push(args);
      return origSendMessage(...args);
    }) as ExtensionAPI["sendMessage"];
    return bearbotSubagent(pi);
  };

  const { session, errors } = await startExtensionSession({
    cwd: workspace,
    agentDir,
    scope,
    extensionFactories: [
      { name: "bearbot-harness", factory: harness.factory },
      { name: "bearbot-subagent", factory: captureTools(tools, instrumentSubagent) },
    ],
  });
  expect(errors).toEqual([]);
  const { callTool } = createToolCaller({ tools, cwd: workspace, session });
  return { harness, callTool, sendMessageCalls };
}

describe("main-loop notification behavioral contract", () => {
  test("wakes parent via bearbot.prompt (never pi.sendMessage) with inherited role and merges completions within MERGE_DELAY_MS", async () => {
    const h = await createNotifyHarness({ role: "admin" });
    h.harness.triggerTurnStart({ origin: "slack:C999", role: "admin", senders: [], messages: [] });

    await h.callTool("subagent", { agent: "fast-acp", task: "BATCH_TASK_ONE" });
    await h.callTool("subagent", { agent: "fast-acp", task: "BATCH_TASK_TWO" });

    await waitFor(() => h.harness.prompts.length >= 1, "merged completion notification via bearbot.prompt");
    expect(h.harness.prompts).toHaveLength(1);
    expect(h.harness.prompts[0].role).toBe("admin");
    expect(h.harness.prompts[0].origin).toBe("slack:C999");
    expect(h.harness.prompts[0].text).toContain("2 个后台子代理任务已结束");
    expect(h.harness.prompts[0].text).toContain("BATCH_TASK_ONE");
    expect(h.harness.prompts[0].text).toContain("BATCH_TASK_TWO");
    expect(h.sendMessageCalls).toEqual([]);
  }, 15_000);

  test("falls back to BEARBOT_SUBAGENT_NOTIFY_ORIGIN env when dispatched without a turn origin", async () => {
    const h = await createNotifyHarness({ role: "member", notifyOriginEnv: "qq:group/env-fallback" });
    await h.callTool("subagent", { agent: "fast-acp", task: "ENV_ORIGIN_TASK" });

    await waitFor(() => h.harness.prompts.length >= 1, "env-fallback notification via bearbot.prompt");
    expect(h.harness.prompts).toHaveLength(1);
    expect(h.harness.prompts[0].role).toBe("member");
    expect(h.harness.prompts[0].origin).toBe("qq:group/env-fallback");
    expect(h.harness.prompts[0].text).toContain("ENV_ORIGIN_TASK");
    expect(h.sendMessageCalls).toEqual([]);
  }, 15_000);

  test("never hardcodes a personal notification target and logs a diagnostic when no origin is configured", async () => {
    const h = await createNotifyHarness({ role: "admin", notifyOriginEnv: undefined });
    await h.callTool("subagent", { agent: "fast-acp", task: "NO_ORIGIN_TASK" });

    await waitFor(
      () => h.harness.diagnostics.some((d) => d.message.includes("没有可用的通知来源")),
      "missing origin diagnostic warning",
    );
    expect(h.harness.prompts).toEqual([]);
    expect(h.sendMessageCalls).toEqual([]);
  }, 15_000);
});
