import { cpSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  agentEnv,
  EXTENSION_DIR as IM_EXTENSION_DIR,
  piLayout,
  removeTempDirs,
  REPO,
  RpcProcess,
  tempDir,
  TEST_DIR as IM_TEST_DIR,
} from "../../bearbot-im/test/helpers.ts";

const SUBAGENT_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-subagent");
const WORKFLOW_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-workflow");

afterAll(removeTempDirs);

const PROBE = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("workflowprobe", {
    description: "report workflow extension registration",
    handler: async (_args, ctx) => {
      ctx.ui.notify(JSON.stringify({
        tools: pi.getAllTools().map((tool) => tool.name),
        active: pi.getActiveTools(),
      }), "info");
    },
  });
}
`;

const running: RpcProcess[] = [];
afterEach(async () => {
  for (const proc of running.splice(0)) await proc.stop();
});

describe("bearbot-workflow in the real pi (trial mode)", () => {
  test("loads with bearbot-im and bearbot-subagent, registers all workflow tools in trial mode", async () => {
    const layout = piLayout("bb-workflow-rpc-", { "probe.ts": PROBE });
    const env = agentEnv(layout.root, layout.workspace, { BEARBOT_TRIAL: "1" });
    const proc = new RpcProcess(
      [
        "--no-session",
        "--tools",
        "+grep,+find,+ls",
        "-e",
        IM_EXTENSION_DIR,
        "-e",
        SUBAGENT_EXTENSION_DIR,
        "-e",
        WORKFLOW_EXTENSION_DIR,
      ],
      { cwd: layout.workspace, env },
    );
    running.push(proc);
    const state = await proc.request("boot", { type: "get_state" });
    expect(state.success).toBe(true);
    const cmdsResp = await proc.request("cmds", { type: "get_commands" });
    expect(cmdsResp.success).toBe(true);
    const cmdNames = ((cmdsResp.data as { commands: Array<{ name: string }> }).commands ?? []).map((c) => c.name);
    expect(cmdNames).toContain("skill:bearbot-workflow");
    const before = proc.notifications().length;
    const response = await proc.request("probe", { type: "prompt", message: "/workflowprobe" });
    expect(response.success).toBe(true);
    const message = await proc.waitFor(() => proc.notifications()[before], "workflowprobe 结果");
    const result = JSON.parse(message) as { tools: string[]; active: string[] };
    for (const tool of ["workflow_run", "workflow_list", "workflow_status", "workflow_cancel", "workflow_resume"]) {
      expect(result.tools).toContain(tool);
      expect(result.active).toContain(tool);
    }
    expect(proc.records.some((record) => record.type === "extension_error")).toBe(false);
    expect(proc.stderr).not.toContain("bearbot-workflow");
  });

  test("loads from an isolated /opt/bearbot container layout using /opt/bearbot/node_modules", async () => {
    const installDir = join(tempDir("bb-workflow-install-"), "opt", "bearbot");
    const skipTests = (src: string) => !src.endsWith("/test");
    cpSync(join(REPO, "extensions", "bearbot-im"), join(installDir, "extensions", "bearbot-im"), { recursive: true, filter: skipTests });
    cpSync(join(REPO, "extensions", "bearbot-subagent"), join(installDir, "extensions", "bearbot-subagent"), { recursive: true, filter: skipTests });
    cpSync(join(REPO, "extensions", "bearbot-workflow"), join(installDir, "extensions", "bearbot-workflow"), { recursive: true, filter: skipTests });
    cpSync(join(REPO, "extensions", "shared"), join(installDir, "extensions", "shared"), { recursive: true });
    cpSync(join(REPO, "sdk"), join(installDir, "sdk"), { recursive: true });
    cpSync(join(REPO, "skills", "bearbot-workflow"), join(installDir, "skills", "bearbot-workflow"), { recursive: true });
    mkdirSync(join(installDir, "node_modules", "@agentclientprotocol"), { recursive: true });
    cpSync(join(REPO, "node_modules", "@agentclientprotocol", "sdk"), join(installDir, "node_modules", "@agentclientprotocol", "sdk"), { recursive: true });
    cpSync(join(REPO, "node_modules", "zod"), join(installDir, "node_modules", "zod"), { recursive: true });
    cpSync(join(REPO, "node_modules", "quickjs-wasi"), join(installDir, "node_modules", "quickjs-wasi"), { recursive: true });

    const layout = piLayout("bb-workflow-isolated-", { "probe.ts": PROBE });
    const env = agentEnv(layout.root, layout.workspace, { BEARBOT_TRIAL: "1" });
    const proc = new RpcProcess(
      [
        "--no-session",
        "--tools",
        "+grep,+find,+ls",
        "-e",
        join(installDir, "extensions", "bearbot-im"),
        "-e",
        join(installDir, "extensions", "bearbot-subagent"),
        "-e",
        join(installDir, "extensions", "bearbot-workflow"),
      ],
      { cwd: layout.workspace, env },
    );
    running.push(proc);
    const state = await proc.request("boot", { type: "get_state" });
    expect(state.success).toBe(true);
    const cmdsResp = await proc.request("cmds", { type: "get_commands" });
    expect(cmdsResp.success).toBe(true);
    const cmdNames = ((cmdsResp.data as { commands: Array<{ name: string }> }).commands ?? []).map((c) => c.name);
    expect(cmdNames).toContain("skill:bearbot-workflow");
    const before = proc.notifications().length;
    const response = await proc.request("probe", { type: "prompt", message: "/workflowprobe" });
    expect(response.success).toBe(true);
    const message = await proc.waitFor(() => proc.notifications()[before], "workflowprobe 结果");
    const result = JSON.parse(message) as { tools: string[]; active: string[] };
    expect(result.tools).toContain("workflow_run");
    expect(result.active).toContain("workflow_run");
    expect(proc.records.some((record) => record.type === "extension_error")).toBe(false);
    expect(proc.stderr).not.toContain("bearbot-workflow");
  });

  test("workspace extension can invoke submitWorkflow via bearbot-workflow:submit in real pi without extension_error", async () => {
    const sdkPath = join(REPO, "sdk", "index.ts");
    const submitProbe = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { submitWorkflow } from ${JSON.stringify(sdkPath)};

export default function (pi: ExtensionAPI) {
  pi.registerCommand("submitprobe", {
    description: "probe bearbot-workflow:submit from a workspace extension",
    handler: async (_args, ctx) => {
      try {
        await submitWorkflow(pi, { name: "rpc-probe", script: "return 1;" });
        ctx.ui.notify(JSON.stringify({ ok: true }), "info");
      } catch (error) {
        ctx.ui.notify(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }), "info");
      }
    },
  });
}
`;
    const layout = piLayout("bb-workflow-submit-rpc-", { "submit-probe.ts": submitProbe });
    const env = agentEnv(layout.root, layout.workspace, { BEARBOT_TRIAL: "1" });
    const proc = new RpcProcess(
      [
        "--no-session",
        "--tools",
        "+grep,+find,+ls",
        "-e",
        IM_EXTENSION_DIR,
        "-e",
        SUBAGENT_EXTENSION_DIR,
        "-e",
        WORKFLOW_EXTENSION_DIR,
      ],
      { cwd: layout.workspace, env },
    );
    running.push(proc);
    const state = await proc.request("boot", { type: "get_state" });
    expect(state.success).toBe(true);
    const before = proc.notifications().length;
    const response = await proc.request("probe", { type: "prompt", message: "/submitprobe" });
    expect(response.success).toBe(true);
    const message = await proc.waitFor(() => proc.notifications()[before], "submitprobe 结果");
    const result = JSON.parse(message) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toContain("试运行中不能启动工作流");
    expect(proc.records.some((record) => record.type === "extension_error")).toBe(false);
  });
});
