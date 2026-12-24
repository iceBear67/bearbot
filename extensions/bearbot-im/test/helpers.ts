import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { PI_BIN, REPO_ROOT, RpcProcess, type RpcRecord } from "../../shared/test-helpers.ts";
import type { WireMessage } from "../src/gateway-client.ts";

export { PI_BIN, RpcProcess, type RpcRecord };
export const TEST_DIR = dirname(fileURLToPath(import.meta.url));
export const EXTENSION_DIR = resolve(TEST_DIR, "..");
export const REPO = REPO_ROOT;
export const SDK_FILE = join(REPO, "sdk", "index.ts");

const createdDirs: string[] = [];

export function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

let seqCounter = 0;

export function wire(overrides: Partial<WireMessage> & { seq?: number[] } = {}): WireMessage {
  seqCounter += 1;
  return {
    seq: [seqCounter],
    kind: "message",
    id: `m${seqCounter}`,
    platform: "telegram",
    channel: { id: "telegram:-100123", name: "测试群", isDM: false },
    thread: "telegram:-100123",
    sender: { id: "telegram:123", name: "Alice", role: "member", isBot: false },
    time: "2026-10-26T14:02:11+08:00",
    text: `text ${seqCounter}`,
    mentionsBot: true,
    edited: false,
    stale: false,
    attachments: [],
    trigger: true,
    ...overrides,
  };
}

export function agentEnv(root: string, workspace: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_SKIP_VERSION_CHECK: "1",
    PI_OFFLINE: "1",
    BEARBOT_WORKSPACE_DIR: workspace,
    BEARBOT_GATEWAY_SOCKET: join(root, "gateway.sock"),
    BEARBOT_AGENT_SOCKET: join(root, "agent.sock"),
    BEARBOT_CLASSIFIER_MODEL: "anthropic/claude-haiku-4-5-20251001",
    BEARBOT_CLASSIFIER_TIMEOUT: "15000",
    BEARBOT_CLASSIFIER_RULES_MAX_BYTES: "32768",
    BEARBOT_OBSERVE_LIMIT: "30",
    BEARBOT_QUEUED_SUMMARY_AFTER: "10",
    BEARBOT_HOLD_WARN_AFTER: "600000",
    BEARBOT_ERROR_NOTICE: "处理时出现错误，已通知管理员。",
    ...extra,
  };
}

export interface PiLayout {
  root: string;
  workspace: string;
}

export function piLayout(prefix: string, extensions: Record<string, string>): PiLayout {
  const root = tempDir(prefix);
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".pi", "extensions"), { recursive: true });
  mkdirSync(join(root, "agent"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(root, "agent", "settings.json"), JSON.stringify({ quietStartup: true, defaultProjectTrust: "never" }));
  writeFileSync(join(workspace, "AGENTS.md"), "# 记忆\n");
  for (const [name, source] of Object.entries(extensions)) writeFileSync(join(workspace, ".pi", "extensions", name), source);
  return { root, workspace };
}

export function agentArgs(): string[] {
  return ["--tools", "+grep,+find,+ls", "-e", EXTENSION_DIR];
}

const TOOLS_PROBE = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("bbtools", {
    description: "report the registered tools",
    handler: async (_args, ctx) => {
      ctx.ui.notify(JSON.stringify(pi.getAllTools()), "info");
    },
  });
}
`;

export async function piToolInfos(extensions: Record<string, string>): Promise<ToolInfo[]> {
  const own = piLayout("bbim-tools-", { "tools-probe.ts": TOOLS_PROBE, ...extensions });
  const pi = new RpcProcess(["--no-session", ...agentArgs()], { cwd: own.workspace, env: agentEnv(own.root, own.workspace, { BEARBOT_TRIAL: "1" }) });
  try {
    await pi.request("boot", { type: "get_state" });
    const response = await pi.request("tools", { type: "prompt", message: "/bbtools" });
    if (response.success !== true) throw new Error(`/bbtools 失败：${JSON.stringify(response)}`);
    return JSON.parse(await pi.waitFor(() => pi.notifications()[0], "工具列表")) as ToolInfo[];
  } finally {
    await pi.stop();
  }
}
