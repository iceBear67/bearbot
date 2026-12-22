import { resolve } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { agentEnv, EXTENSION_DIR as IM_EXTENSION_DIR, piLayout, removeTempDirs, RpcProcess, TEST_DIR as IM_TEST_DIR } from "../../bearbot-im/test/helpers.ts";

const SUBAGENT_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-subagent");

afterAll(removeTempDirs);

const PROBE = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("subagentprobe", {
    description: "report subagent extension registration",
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

describe("bearbot-subagent in the real pi (trial mode)", () => {
  test("loads with bearbot-im, registers tools and stays silent in trial mode", async () => {
    const layout = piLayout("bb-subagent-rpc-", { "probe.ts": PROBE });
    const env = agentEnv(layout.root, layout.workspace, { BEARBOT_TRIAL: "1" });
    const proc = new RpcProcess(
      ["--no-session", "--tools", "+grep,+find,+ls", "-e", IM_EXTENSION_DIR, "-e", SUBAGENT_EXTENSION_DIR],
      { cwd: layout.workspace, env },
    );
    running.push(proc);
    const state = await proc.request("boot", { type: "get_state" });
    expect(state.success).toBe(true);
    const before = proc.notifications().length;
    const response = await proc.request("probe", { type: "prompt", message: "/subagentprobe" });
    expect(response.success).toBe(true);
    const message = await proc.waitFor(() => proc.notifications()[before], "subagentprobe 结果");
    const result = JSON.parse(message) as { tools: string[]; active: string[] };
    expect(result.tools).toContain("subagent");
    expect(result.tools).toContain("subagent_list");
    expect(result.tools).toContain("subagent_resume");
    expect(result.tools).toContain("subagent_stop");
    expect(result.active).toContain("subagent");
    expect(result.active).toContain("subagent_list");
    expect(result.active).toContain("subagent_resume");
    expect(result.active).toContain("subagent_stop");
    expect(proc.records.some((record) => record.type === "extension_error")).toBe(false);
    expect(proc.stderr).not.toContain("bearbot-subagent");
  });
});
