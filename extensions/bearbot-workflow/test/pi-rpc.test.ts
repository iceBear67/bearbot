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
import { commandNames, createIsolatedInstallDir, toolProbeSource } from "../../shared/test-helpers.ts";

const SUBAGENT_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-subagent");
const WORKFLOW_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-workflow");
const PROBE = toolProbeSource("workflowprobe");

afterAll(removeTempDirs);

const running: RpcProcess[] = [];
afterEach(async () => {
  for (const proc of running.splice(0)) await proc.stop();
});

async function runProbe(prefix: string, extensionDirs: string[]) {
  const layout = piLayout(prefix, { "probe.ts": PROBE });
  const env = agentEnv(layout.root, layout.workspace, { BEARBOT_TRIAL: "1" });
  const proc = new RpcProcess(
    ["--no-session", "--tools", "+grep,+find,+ls", ...extensionDirs.flatMap((dir) => ["-e", dir])],
    { cwd: layout.workspace, env },
  );
  running.push(proc);
  const state = await proc.request("boot", { type: "get_state" });
  expect(state.success).toBe(true);
  const cmdsResp = await proc.request("cmds", { type: "get_commands" });
  expect(cmdsResp.success).toBe(true);
  expect(commandNames(cmdsResp)).toContain("skill:bearbot-workflow");
  const before = proc.notifications().length;
  const response = await proc.request("probe", { type: "prompt", message: "/workflowprobe" });
  expect(response.success).toBe(true);
  const message = await proc.waitFor(() => proc.notifications()[before], "workflowprobe 结果");
  expect(proc.records.some((record) => record.type === "extension_error")).toBe(false);
  expect(proc.stderr).not.toContain("bearbot-workflow");
  return JSON.parse(message) as { tools: string[]; active: string[] };
}

describe("bearbot-workflow in the real pi (trial mode)", () => {
  test("loads with bearbot-im and bearbot-subagent, registers all workflow tools in trial mode", async () => {
    const result = await runProbe("bb-workflow-rpc-", [IM_EXTENSION_DIR, SUBAGENT_EXTENSION_DIR, WORKFLOW_EXTENSION_DIR]);
    for (const tool of ["workflow_run", "workflow_list", "workflow_status", "workflow_reply", "workflow_cancel", "workflow_resume"]) {
      expect(result.tools).toContain(tool);
      expect(result.active).toContain(tool);
    }
  }, 60_000);

  test("loads from an isolated /opt/bearbot container layout using /opt/bearbot/node_modules", async () => {
    const installDir = createIsolatedInstallDir(tempDir("bb-workflow-install-"), {
      extensions: ["bearbot-im", "bearbot-subagent", "bearbot-workflow"],
      skills: ["bearbot-workflow"],
      nodeModules: ["@agentclientprotocol/sdk", "zod", "quickjs-wasi"],
    });
    const result = await runProbe("bb-workflow-isolated-", [
      join(installDir, "extensions", "bearbot-im"),
      join(installDir, "extensions", "bearbot-subagent"),
      join(installDir, "extensions", "bearbot-workflow"),
    ]);
    expect(result.tools).toContain("workflow_run");
    expect(result.active).toContain("workflow_run");
  }, 60_000);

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
  }, 60_000);

  test("workspace extension can register and unregister custom workflow sandbox methods in real pi", async () => {
    const sdkPath = join(REPO, "sdk", "index.ts");
    const registerProbe = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWorkflowMethod } from ${JSON.stringify(sdkPath)};

export default function (pi: ExtensionAPI) {
  const unsub = registerWorkflowMethod(pi, {
    extension: "rpc-custom-probe",
    namespace: "probe",
    name: "ping",
    description: "测试自定义沙盒方法",
    execute: () => "pong",
  });

  pi.registerCommand("regprobe", {
    description: "probe bearbot-workflow:register-method conflict and unsubscribe",
    handler: async (_args, ctx) => {
      let conflictErr = "";
      try {
        registerWorkflowMethod(pi, {
          extension: "rpc-custom-probe",
          namespace: "probe",
          name: "ping",
          execute: () => "dup",
        });
      } catch (error) {
        conflictErr = error instanceof Error ? error.message : String(error);
      }
      unsub();
      const unsub2 = registerWorkflowMethod(pi, {
        extension: "rpc-custom-probe",
        namespace: "probe",
        name: "ping",
        execute: () => "pong2",
      });
      unsub2();
      ctx.ui.notify(JSON.stringify({ ok: true, conflictErr }), "info");
    },
  });
}
`;
    const layout = piLayout("bb-workflow-reg-rpc-", { "register-probe.ts": registerProbe });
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
    const response = await proc.request("probe", { type: "prompt", message: "/regprobe" });
    expect(response.success).toBe(true);
    const message = await proc.waitFor(() => proc.notifications()[before], "regprobe 结果");
    const result = JSON.parse(message) as { ok: boolean; conflictErr: string };
    expect(result.ok).toBe(true);
    expect(result.conflictErr).toContain("probe.ping 已被扩展 rpc-custom-probe 注册");
    expect(proc.records.some((record) => record.type === "extension_error")).toBe(false);
  }, 60_000);
});
