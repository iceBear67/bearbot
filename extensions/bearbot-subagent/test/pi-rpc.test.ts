import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  agentEnv,
  EXTENSION_DIR as IM_EXTENSION_DIR,
  piLayout,
  removeTempDirs,
  RpcProcess,
  tempDir,
  TEST_DIR as IM_TEST_DIR,
} from "../../bearbot-im/test/helpers.ts";
import { commandNames, createIsolatedInstallDir, toolProbeSource } from "../../shared/test-helpers.ts";

const SUBAGENT_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-subagent");
const PROBE = toolProbeSource("subagentprobe");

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
  expect(commandNames(cmdsResp)).toContain("skill:bearbot-subagent");
  const before = proc.notifications().length;
  const response = await proc.request("probe", { type: "prompt", message: "/subagentprobe" });
  expect(response.success).toBe(true);
  const message = await proc.waitFor(() => proc.notifications()[before], "subagentprobe 结果");
  expect(proc.records.some((record) => record.type === "extension_error")).toBe(false);
  expect(proc.stderr).not.toContain("bearbot-subagent");
  return JSON.parse(message) as { tools: string[]; active: string[] };
}

describe("bearbot-subagent in the real pi (trial mode)", () => {
  test("loads with bearbot-im, registers tools and stays silent in trial mode", async () => {
    const result = await runProbe("bb-subagent-rpc-", [IM_EXTENSION_DIR, SUBAGENT_EXTENSION_DIR]);
    for (const tool of ["subagent", "subagent_list", "subagent_resume", "subagent_steer", "subagent_stop"]) {
      expect(result.tools).toContain(tool);
      expect(result.active).toContain(tool);
    }
  }, 60_000);

  test("loads from an isolated /opt/bearbot container layout using /opt/bearbot/node_modules", async () => {
    const installDir = createIsolatedInstallDir(tempDir("bb-subagent-install-"), {
      extensions: ["bearbot-im", "bearbot-subagent"],
      skills: ["bearbot-subagent"],
      nodeModules: ["@agentclientprotocol/sdk", "zod"],
    });
    const result = await runProbe("bb-subagent-isolated-", [
      join(installDir, "extensions", "bearbot-im"),
      join(installDir, "extensions", "bearbot-subagent"),
    ]);
    for (const tool of ["subagent", "subagent_list", "subagent_resume", "subagent_steer", "subagent_stop"]) {
      expect(result.tools).toContain(tool);
      expect(result.active).toContain(tool);
    }
  }, 60_000);
});
