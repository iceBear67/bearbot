import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
  CONTACT_SUPERVISOR_TOOL,
  parseDefinitionFile,
  resolveAcpHostToolsDetailed,
  type SubagentDefinition,
} from "../src/definitions.ts";
import { AcpHostToolset, createAcpHostTools } from "../src/acp-tools.ts";
import { acpStopReasonError, buildAcpChildEnv, buildSshReverseForwardArgs, isSshCommand, redactSecrets } from "../src/acp.ts";
import { SubagentReporter, type SubagentEvent } from "../src/report.ts";
import { buildAcpFreshResumePrompt, buildResumePrompt, findRunRecord, isSubagentSessionFile, readRunRecord, subagentSessionDir, type RunRecord } from "../src/resume.ts";
import { SubagentRun, type SubagentCompletion, type SubagentRunDeps } from "../src/runner.ts";

const MOCK_AGENT = fileURLToPath(new URL("./mock-acp-agent.mjs", import.meta.url));
const dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "bb-subagent-acp-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
});

class CaptureReporter extends SubagentReporter {
  readonly events: SubagentEvent[] = [];
  constructor() {
    super("", true);
  }
  override publish(event: SubagentEvent): void {
    this.events.push(event);
  }
}

interface TraceServer {
  type?: string;
  name?: string;
  command?: string;
  hasCommand?: boolean;
  argCount?: number;
  hasInlineScript?: boolean;
  url?: string;
  headerNames?: string[];
  hasBearerToken?: boolean;
  envNames?: string[];
}

interface TraceEvent {
  event?: string;
  text?: string;
  sessionId?: string;
  tools?: string[];
  cwd?: string;
  mcpServers?: TraceServer[];
  mcpCapabilities?: { http?: boolean };
  systemPrompt?: unknown;
  envHasParentSecret?: boolean;
  envHasDefinitionSecret?: boolean;
  pid?: number;
}


const fakeSshSource = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import net from "node:net";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
let forward = "";
let destination = null;
let commandStart = -1;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "-R" || arg === "-o") {
    if (arg === "-R") forward = args[i + 1] ?? "";
    i += 1;
    continue;
  }
  if (arg.startsWith("-")) {
    if (arg === "-p" || arg === "-i" || arg === "-l" || arg === "-F") i += 1;
    continue;
  }
  destination = arg;
  commandStart = i + 1;
  break;
}
const parts = forward.split(":");
const remotePort = Number(parts[1] ?? "0");
const localPort = Number(parts[3] ?? "0");
const logPath = process.env.FAKE_SSH_LOG ?? "";
if (logPath !== "") {
  try {
    appendFileSync(logPath, JSON.stringify({ ts: Date.now(), args, destination, remotePort, localPort, sshAuthSock: process.env.SSH_AUTH_SOCK ?? null }) + "\\n");
  } catch {}
}
if (process.env.FAKE_SSH_FAIL_FORWARD === "1") {
  process.stderr.write("Error: remote port forwarding failed for listen port " + remotePort + "\\n");
  process.exit(255);
}
if (destination === null || commandStart < 0) {
  process.stderr.write("fake ssh: missing destination\\n");
  process.exit(2);
}
const server = net.createServer((socket) => {
  const upstream = net.connect(localPort, "127.0.0.1");
  socket.pipe(upstream);
  upstream.pipe(socket);
  socket.on("error", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
});
server.on("error", (error) => {
  process.stderr.write("Error: remote port forwarding failed for listen port " + remotePort + ": " + error.message + "\\n");
  process.exit(255);
});
server.listen(remotePort, "127.0.0.1", () => {
  const command = args.slice(commandStart);
  if (command.length === 0) {
    process.stderr.write("fake ssh: missing remote command\\n");
    process.exit(2);
  }
  const child = spawn(command[0], command.slice(1), { stdio: "inherit", env: process.env, shell: false });
  child.on("error", (error) => {
    process.stderr.write("fake ssh spawn error: " + error.message + "\\n");
    server.close();
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    server.close();
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
  process.on("SIGTERM", () => child.kill("SIGTERM"));
});
`;

const writeFakeSsh = (root: string): string => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const path = join(bin, "ssh");
  writeFileSync(path, fakeSshSource, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
};

const readTrace = (path: string): TraceEvent[] => {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as TraceEvent);
};

const waitFor = async (check: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const rawHttpRequest = (port: number, payload: Buffer): Promise<string> => new Promise((resolve, reject) => {
  const socket = connect(port, "127.0.0.1", () => {
    socket.write(payload);
  });
  let data = "";
  socket.on("data", (chunk) => { data += chunk.toString("latin1"); });
  socket.on("end", () => resolve(data));
  socket.on("error", reject);
  socket.setTimeout(3000, () => { socket.destroy(); reject(new Error("raw HTTP 超时")); });
});

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const acpDefinition = (
  name: string,
  env: Record<string, string>,
  patch: Partial<SubagentDefinition> = {},
): SubagentDefinition => ({
  name,
  description: `${name} acp agent`,
  systemPrompt: "你是远程 ACP 开发代理。",
  sourcePath: "",
  tools: null,
  denyTools: [],
  inheritTools: false,
  agentsMd: true,
  skills: [],
  thinking: null,
  systemPromptMode: "append",
  inheritProjectContext: null,
  inheritSkills: false,
  defaultContext: "fresh",
  timeoutMs: null,
  transport: "acp",
  acp: { command: process.execPath, args: [MOCK_AGENT], cwd: null, env },
  ...patch,
});

interface Harness {
  workspace: string;
  agentDir: string;
  sessionDir: string;
  tracePath: string;
  stateDir: string;
  toolCalls: Array<Record<string, unknown>>;
  supervisorMessages: string[];
  reporter: CaptureReporter;
  deps: SubagentRunDeps;
}

const makeHarness = (): Harness => {
  const root = temp();
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const sessionDir = subagentSessionDir(agentDir, workspace);
  const tracePath = join(root, "trace.ndjson");
  const stateDir = join(root, "state");
  const toolCalls: Array<Record<string, unknown>> = [];
  const supervisorMessages: string[] = [];
  const searchTool = {
    name: "deepseek_search",
    label: "search",
    description: "测试用宿主搜索工具",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    async execute(_id: string, params: { query?: string }) {
      toolCalls.push({ name: "deepseek_search", ...params });
      return { content: [{ type: "text", text: `搜索结果:${params.query ?? ""}` }], details: undefined };
    },
  };
  const chromeTool = {
    name: "mcp__chrome__navigate",
    label: "navigate",
    description: "测试用宿主 MCP 工具",
    parameters: { type: "object", properties: { url: { type: "string" } } },
    async execute(_id: string, params: { url?: string }) {
      toolCalls.push({ name: "mcp__chrome__navigate", ...params });
      return { content: [{ type: "text", text: `已打开:${params.url ?? ""}` }], details: undefined };
    },
  };
  const builtinRead = {
    name: "read",
    label: "read",
    description: "宿主内建 read（ACP 模式不应暴露）",
    parameters: { type: "object", properties: {} },
    async execute() {
      toolCalls.push({ name: "read" });
      return { content: [{ type: "text", text: "不应调用" }], details: undefined };
    },
  };
  const parentTools = [searchTool, chromeTool, builtinRead] as unknown as ExtensionToolContext["tools"];
  const reporter = new CaptureReporter();
  const deps: SubagentRunDeps = {
    cwd: workspace,
    agentDir,
    workspaceDir: workspace,
    sessionDir,
    parentTools,
    model: undefined,
    modelRegistry: {} as ExtensionToolContext["modelRegistry"],
    thinkingLevel: undefined,
    parentSessionFile: null,
    contactSupervisor: (message) => {
      supervisorMessages.push(message);
    },
  };
  return { workspace, agentDir, sessionDir, tracePath, stateDir, toolCalls, supervisorMessages, reporter, deps };
};

interface RunHandle {
  run: SubagentRun;
  settled: Promise<void>;
  completion: () => SubagentCompletion | null;
}

const beginRun = (
  harness: Harness,
  def: SubagentDefinition,
  task: string,
  options: {
    timeoutMs?: number;
    resume?: { record: RunRecord; prompt: string; instruction?: string };
  } = {},
): RunHandle => {
  let settledResolve!: () => void;
  const settled = new Promise<void>((resolve) => { settledResolve = resolve; });
  let completion: SubagentCompletion | null = null;
  const run = new SubagentRun({
    def,
    task,
    origin: "telegram:1",
    deps: harness.deps,
    reporter: harness.reporter,
    onComplete: (result) => { completion = result; },
    onSettled: () => { settledResolve(); },
    timeoutMs: options.timeoutMs ?? 5000,
    ...(options.resume
      ? {
        resumeRecord: options.resume.record,
        prompt: options.resume.prompt,
        ...(options.resume.instruction === undefined ? {} : { resumeInstruction: options.resume.instruction }),
      }
      : {}),
  });
  const toolNames = resolveAcpHostToolsDetailed(def, harness.deps.parentTools.map((tool) => tool.name)).tools;
  run.start(toolNames);
  return { run, settled, completion: () => completion };
};

const baseEnv = (harness: Harness, extra: Record<string, string> = {}): Record<string, string> => ({
  MOCK_ACP_STATE_DIR: harness.stateDir,
  MOCK_ACP_TRACE: harness.tracePath,
  ...extra,
});

describe("ACP definition frontmatter", () => {
  test("parses transport/command/args/cwd/env and defaults existing definitions to pi", () => {
    const dir = temp();
    const piFile = join(dir, "worker.md");
    writeFileSync(piFile, "---\nname: worker\ndescription: 本地子代理\ntools: read, grep\n---\n本地\n");
    const piDef = parseDefinitionFile(piFile, "worker").def;
    expect(piDef?.transport).toBe("pi");
    expect(piDef?.acp).toBeNull();

    const acpFile = join(dir, "remote.md");
    writeFileSync(acpFile, [
      "---",
      "name: remote-dev",
      "description: 远程服务器开发代理",
      "transport: acp",
      `command: ${JSON.stringify(process.execPath)}`,
      `args: ${JSON.stringify([MOCK_AGENT, "--flag"])}`,
      "cwd: /srv/app",
      `env: ${JSON.stringify({ MOCK_ACP_STATE_DIR: "/tmp/state", REMOTE_TOKEN: "secret-value" })}`,
      "tools: [read, bash, deepseek_search, mcp:chrome, subagent, codemode]",
      "timeoutMs: 600000",
      "---",
      "",
      "你是远程开发 agent。",
    ].join("\n"));
    const parsed = parseDefinitionFile(acpFile, "remote");
    expect(parsed.error).toBeUndefined();
    expect(parsed.def).toMatchObject({
      name: "remote-dev",
      transport: "acp",
      acp: {
        command: process.execPath,
        args: [MOCK_AGENT, "--flag"],
        cwd: "/srv/app",
        env: { MOCK_ACP_STATE_DIR: "/tmp/state", REMOTE_TOKEN: "secret-value" },
      },
      timeoutMs: 600000,
    });
  });

  test("accepts legacy pi-only fields on ACP definitions and ignores them for host tool resolution", () => {
    const dir = temp();
    const file = join(dir, "remote-legacy.md");
    writeFileSync(file, [
      "---",
      "name: remote-legacy",
      "description: 带旧字段的 ACP 代理",
      "transport: acp",
      `command: ${JSON.stringify(process.execPath)}`,
      `args: ${JSON.stringify([MOCK_AGENT])}`,
      "skills: demo",
      "thinking: high",
      "inheritProjectContext: false",
      "inheritSkills: true",
      "agentsMd: false",
      "defaultContext: fresh",
      "tools: deepseek_search",
      "---",
      "正文",
    ].join("\n"));
    const parsed = parseDefinitionFile(file, "remote-legacy");
    expect(parsed.error).toBeUndefined();
    expect(parsed.def?.transport).toBe("acp");
    expect(parsed.def?.skills).toEqual(["demo"]);
    const resolved = resolveAcpHostToolsDetailed(parsed.def!, ["deepseek_search", "read"]);
    expect(resolved).toEqual({ tools: ["deepseek_search", CONTACT_SUPERVISOR_TOOL], unresolved: [] });
  });

  test("rejects invalid ACP fields and inheritTools with acp", () => {
    const dir = temp();
    const cases: Array<[string, string, RegExp]> = [
      ["bad-transport", "transport: ssh\ndescription: d", /transport/],
      ["missing-command", "transport: acp\ndescription: d", /command/],
      ["bad-args", "transport: acp\ndescription: d\ncommand: node\nargs: \"a b\"", /args/],
      ["bad-env", "transport: acp\ndescription: d\ncommand: node\nenv: [a]", /env/],
      ["bad-env-value", "transport: acp\ndescription: d\ncommand: node\nenv: { TOKEN: 123 }", /env\.TOKEN/],
      ["bad-env-key", "transport: acp\ndescription: d\ncommand: node\nenv: { \"BAD-KEY\": x }", /env/],
      ["inherit-tools", "transport: acp\ndescription: d\ncommand: node\ninheritTools: true", /inheritTools/],
    ];
    for (const [name, frontmatter, pattern] of cases) {
      const file = join(dir, `${name}.md`);
      writeFileSync(file, `---\nname: ${name}\n${frontmatter.split("\n").join("\n")}\n---\n`);
      const parsed = parseDefinitionFile(file, name);
      expect(parsed.error, name).toMatch(pattern);
    }
  });
});

describe("ACP host tool exposure", () => {
  test("only exposes explicitly declared host tools plus contact_supervisor and strips builtins/forbidden", () => {
    const base: SubagentDefinition = {
      name: "remote", description: "d", systemPrompt: "", sourcePath: "", tools: null, denyTools: [],
      inheritTools: false, agentsMd: true, skills: [], thinking: null, systemPromptMode: "append",
      inheritProjectContext: null, inheritSkills: false, defaultContext: "fresh", timeoutMs: null,
      transport: "acp", acp: { command: "node", args: [], cwd: null, env: {} },
    };
    const available = [
      "deepseek_search",
      "mcp__chrome__navigate",
      "read",
      "bash",
      "subagent",
      "codemode",
      "tool_search",
    ];
    expect(resolveAcpHostToolsDetailed(base, available)).toEqual({ tools: [CONTACT_SUPERVISOR_TOOL], unresolved: [] });
    const declared = resolveAcpHostToolsDetailed({
      ...base,
      tools: ["read", "bash", "mcp:chrome", "deepseek_search", "subagent", "subagent_stop", "codemode"],
    }, available);
    expect(declared).toEqual({
      tools: ["mcp__chrome__navigate", "deepseek_search", CONTACT_SUPERVISOR_TOOL],
      unresolved: [],
    });
    const denied = resolveAcpHostToolsDetailed({ ...base, tools: ["deepseek_search", "mcp:chrome"], denyTools: ["mcp:chrome"] }, available);
    expect(denied.tools).toEqual(["deepseek_search", CONTACT_SUPERVISOR_TOOL]);
    const missing = resolveAcpHostToolsDetailed({ ...base, tools: ["mcp:missing"] }, available);
    expect(missing).toEqual({ tools: [CONTACT_SUPERVISOR_TOOL], unresolved: ["mcp:missing"] });

    const withExtra = resolveAcpHostToolsDetailed(base, available, [
      "deepseek_search",
      "mcp:chrome",
      "read",
      "bash",
      "subagent_resume",
      "codemode",
      "tool_search",
    ]);
    expect(withExtra).toEqual({
      tools: ["deepseek_search", "mcp__chrome__navigate", CONTACT_SUPERVISOR_TOOL],
      unresolved: [],
    });
    const extraDenied = resolveAcpHostToolsDetailed({ ...base, denyTools: ["mcp:chrome"] }, available, ["deepseek_search", "mcp:chrome"]);
    expect(extraDenied).toEqual({ tools: ["deepseek_search", CONTACT_SUPERVISOR_TOOL], unresolved: [] });
    const wildcardExtra = resolveAcpHostToolsDetailed(
      { ...base, denyTools: ["mcp:chrome/nav*"] },
      available,
      ["mcp:chrome/nav*", "mcp:chrome/take*"],
    );
    expect(wildcardExtra.tools).toEqual([CONTACT_SUPERVISOR_TOOL]);
    const extraMissing = resolveAcpHostToolsDetailed(base, available, ["not-a-host-tool", "mcp:missing"]);
    expect(extraMissing).toEqual({ tools: [CONTACT_SUPERVISOR_TOOL], unresolved: ["not-a-host-tool", "mcp:missing"] });
  });

  test("ssh reverse-forward helpers preserve argv and detect ssh commands", () => {
    expect(isSshCommand("ssh")).toBe(true);
    expect(isSshCommand("/usr/bin/ssh")).toBe(true);
    expect(isSshCommand("SSH.EXE")).toBe(true);
    expect(isSshCommand("sshpass")).toBe(false);
    expect(buildSshReverseForwardArgs(["dev@example.com", "agent", "--stdio"], 41000, 42000)).toEqual([
      "-R", "127.0.0.1:42000:127.0.0.1:41000",
      "-o", "ExitOnForwardFailure=yes",
      "dev@example.com", "agent", "--stdio",
    ]);
  });

  test("buildAcpChildEnv preserves SSH_AUTH_SOCK only for ssh and never leaks other parent secrets", () => {
    const base = { PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/agent.sock", PARENT_SECRET: "parent-secret-value" };
    const local = buildAcpChildEnv({ DEFINED: "value" }, base);
    expect(local).toMatchObject({ PATH: "/usr/bin", DEFINED: "value" });
    expect(local.SSH_AUTH_SOCK).toBeUndefined();
    expect(local.PARENT_SECRET).toBeUndefined();

    const ssh = buildAcpChildEnv({ DEFINED: "value" }, base, { ssh: true });
    expect(ssh.SSH_AUTH_SOCK).toBe("/tmp/agent.sock");
    expect(ssh.PARENT_SECRET).toBeUndefined();
    expect(ssh.DEFINED).toBe("value");
  });
});

describe("ACP native mcpServers declarations", () => {
  const startToolset = async (harness: Harness): Promise<AcpHostToolset> => {
    const def = acpDefinition("remote", {});
    const tools = createAcpHostTools(def, harness.deps.parentTools, ["deepseek_search", CONTACT_SUPERVISOR_TOOL], {
      contactSupervisor: (message) => { harness.supervisorMessages.push(message); },
    });
    const toolset = new AcpHostToolset(tools, "sa-native");
    await toolset.start();
    return toolset;
  };

  test("uses native HTTP only when mcpCapabilities.http is true, otherwise stdio; supports remote port mapping", async () => {
    const harness = makeHarness();
    const toolset = await startToolset(harness);
    try {
      const http = toolset.mcpServers({ supportsHttp: true, remote: false });
      expect(http).toHaveLength(1);
      expect(http[0]).toMatchObject({ type: "http", name: "bearbot-host" });
      const httpDecl = http[0] as { type: string; url: string; headers: Array<{ name: string; value: string }> };
      expect(httpDecl.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(httpDecl.headers[0]?.name).toBe("Authorization");
      expect(httpDecl.headers[0]?.value).toMatch(/^Bearer [0-9a-f]{48}$/);

      const localStdio = toolset.mcpServers({ supportsHttp: false, remote: false });
      expect(localStdio[0]).toMatchObject({ name: "bearbot-host", command: process.execPath });
      const localDecl = localStdio[0] as { command: string; args: string[]; env: Array<{ name: string; value: string }> };
      expect(localDecl.args[0]).toMatch(/acp-mcp-bridge\.mjs$/);
      expect(localDecl.env.map((entry) => entry.name)).toEqual(["BEARBOT_ACP_MCP_URL", "BEARBOT_ACP_MCP_TOKEN"]);

      const remoteStdio = toolset.mcpServers({ supportsHttp: false, remote: true, remotePort: 34567 });
      expect(remoteStdio[0]).toMatchObject({ name: "bearbot-host", command: "node" });
      const remoteDecl = remoteStdio[0] as { command: string; args: string[]; env: Array<{ name: string; value: string }> };
      expect(remoteDecl.args.slice(0, 2)).toEqual(["--input-type=module", "-e"]);
      expect(remoteDecl.args[2]).toContain("BEARBOT_ACP_MCP_URL");
      expect(remoteDecl.env[0]?.value).toBe("http://127.0.0.1:34567/mcp");

      const remoteHttp = toolset.mcpServers({ supportsHttp: true, remote: true, remotePort: 34567 });
      expect(remoteHttp[0]).toMatchObject({ type: "http", name: "bearbot-host", url: "http://127.0.0.1:34567/mcp" });
      expect(() => toolset.mcpServers({ supportsHttp: true, remote: true })).toThrow(/端口/);
    } finally {
      await toolset.stop();
    }
  });

  test("serves standard MCP Streamable HTTP on /mcp with bearer auth and reports errors clearly", async () => {
    const harness = makeHarness();
    const toolset = await startToolset(harness);
    try {
      const declaration = toolset.mcpServers({ supportsHttp: true, remote: false })[0] as {
        url: string;
        headers: Array<{ name: string; value: string }>;
      };
      const auth = declaration.headers[0]!.value;
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: auth };

      const unauthorized = await fetch(declaration.url, { method: "POST", body: "{}" });
      expect(unauthorized.status).toBe(401);
      const wrongToken = await fetch(declaration.url, {
        method: "POST",
        headers: { authorization: "Bearer wrong" },
        body: "{}",
      });
      expect(wrongToken.status).toBe(401);

      // 与期望长度相同但含多字节字符的 Authorization 头必须得到 401，且不能让 timingSafeEqual 抛异常。
      const badAuthHeader = Buffer.concat([
        Buffer.from("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: close\r\nAuthorization: Bearer ", "latin1"),
        Buffer.alloc(48, 0xe9),
        Buffer.from("\r\n\r\n{}", "latin1"),
      ]);
      const rawResponse = await rawHttpRequest(toolset.port, badAuthHeader);
      expect(rawResponse).toContain("401");

      const oversized = await fetch(declaration.url, {
        method: "POST",
        headers,
        body: `{"x":"${"a".repeat(4 * 1024 * 1024 + 16)}"}`,
      });
      expect(oversized.status).toBe(413);

      const init = await fetch(declaration.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        }),
      });
      expect(init.status).toBe(200);
      expect(await init.json()).toMatchObject({
        jsonrpc: "2.0", id: 1,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "bearbot-host" } },
      });

      const notification = await fetch(declaration.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
      });
      expect(notification.status).toBe(202);

      const listed = await fetch(declaration.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listedBody = await listed.json() as { result: { tools: Array<{ name: string }> } };
      expect(listedBody.result.tools.map((tool) => tool.name)).toEqual(["deepseek_search", CONTACT_SUPERVISOR_TOOL]);

      const unknown = await fetch(declaration.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "missing_tool", arguments: {} } }),
      });
      const unknownBody = await unknown.json() as { error: { code: number; message: string } };
      expect(unknownBody.error).toMatchObject({ code: -32602 });
      expect(unknownBody.error.message).toContain("未知宿主工具");

      const called = await fetch(declaration.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0", id: 4, method: "tools/call",
          params: { name: "contact_supervisor", arguments: { message: "native mcp ping" } },
        }),
      });
      const calledBody = await called.json() as { result: { content: Array<{ text: string }> } };
      expect(calledBody.result.content[0]?.text).toContain("非阻塞");
      expect(harness.supervisorMessages).toEqual(["native mcp ping"]);
    } finally {
      await toolset.stop();
    }
  });
});

describe("ACP subagent runs with mock agent", () => {
  test("exposes declared host tools and contact_supervisor via native HTTP MCP and completes non-blockingly", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, {
      MOCK_ACP_HTTP_MCP: "1",
      MOCK_ACP_SYSTEM_PROMPT: "1",
      MOCK_ACP_CALL_HOST_TOOLS: "1",
      MOCK_ACP_CALL_TOOL_ALIAS: "1",
      MOCK_ACP_CALL_ARGS: JSON.stringify({ query: "acp" }),
    });
    const def = acpDefinition("remote-dev", env, {
      tools: ["read", "bash", "mcp:chrome", "deepseek_search", "subagent", "codemode"],
    });
    const handle = beginRun(harness, def, "实现 ACP 支持");
    expect(handle.completion()).toBeNull();
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("completed");
    expect(completion?.summary).toContain("DEV_RESULT");
    expect(completion?.summary).toContain("tools=[mcp__chrome__navigate,deepseek_search,contact_supervisor]");
    expect(completion?.summary).toContain("declared=[搜索结果:acp]");
    expect(completion?.summary).toContain("supervisor=[消息已发送给父会话（非阻塞）]");
    expect(harness.toolCalls).toEqual([{ name: "deepseek_search", query: "acp" }]);
    expect(harness.supervisorMessages).toEqual([expect.stringContaining("mock supervisor message")]);

    const trace = readTrace(harness.tracePath);
    expect(trace.find((entry) => entry.event === "initialize")?.mcpCapabilities).toEqual({ http: true });
    const newSession = trace.find((entry) => entry.event === "session/new");
    expect(newSession?.cwd).toBe(harness.deps.cwd);
    expect(newSession?.mcpServers?.[0]).toMatchObject({
      type: "http",
      name: "bearbot-host",
      headerNames: ["Authorization"],
      hasBearerToken: true,
    });
    expect(newSession?.mcpServers?.[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(JSON.stringify(newSession?.systemPrompt)).toContain("你是远程 ACP 开发代理");
    const toolEvents = harness.reporter.events.filter((event) => event.kind === "tool_start" || event.kind === "tool_end");
    expect(toolEvents.map((event) => event.kind)).toEqual(["tool_start", "tool_end"]);
    expect(harness.reporter.events.some((event) => event.kind === "thinking")).toBe(true);
    expect(harness.reporter.events.some((event) => event.kind === "text")).toBe(true);
    const record = readRunRecord(harness.sessionDir, handle.run.runId);
    expect(record?.backend).toBe("acp");
    expect(record?.acpSessionId).toMatch(/^mock-/);
    expect(record?.status).toBe("completed");
    expect(record?.sessionFile).toMatch(/_subagent-sa-[^/]+\.jsonl$/);
    expect(existsSync(record!.sessionFile)).toBe(true);
    expect(isSubagentSessionFile(record!.sessionFile)).toBe(true);
    expect(findRunRecord(harness.sessionDir, record!.sessionFile, harness.workspace)?.record.runId).toBe(handle.run.runId);
    const artifact = readFileSync(join(harness.workspace, completion!.artifactPath), "utf8");
    expect(artifact).toContain("- 后端：ACP");
    expect(artifact).toContain(`- ACP 会话：${record?.acpSessionId}`);
  });

  test("uses native stdio MCP bridge for local agents without mcpCapabilities.http", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, {
      MOCK_ACP_CALL_HOST_TOOLS: "1",
      MOCK_ACP_CALL_TOOL_ALIAS: "1",
      MOCK_ACP_CALL_ARGS: JSON.stringify({ query: "stdio" }),
    });
    const def = acpDefinition("remote-dev", env, { tools: ["deepseek_search", "mcp:chrome"] });
    const handle = beginRun(harness, def, "使用 stdio bridge 调用宿主工具");
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("completed");
    expect(completion?.summary).toContain("tools=[deepseek_search,mcp__chrome__navigate,contact_supervisor]");
    expect(completion?.summary).toContain("declared=[搜索结果:stdio]");
    expect(completion?.summary).toContain("supervisor=[消息已发送给父会话（非阻塞）]");
    const trace = readTrace(harness.tracePath);
    expect(trace.find((entry) => entry.event === "initialize")?.mcpCapabilities).toEqual({});
    const newSession = trace.find((entry) => entry.event === "session/new");
    expect(newSession?.mcpServers?.[0]).toMatchObject({
      type: "stdio",
      name: "bearbot-host",
      command: process.execPath,
      hasCommand: true,
      envNames: ["BEARBOT_ACP_MCP_URL", "BEARBOT_ACP_MCP_TOKEN"],
    });
    expect(newSession?.mcpServers?.[0]?.url).toBeUndefined();
  });

  test("uses SSH reverse forwarding with native HTTP MCP for remote agents advertising mcpCapabilities.http", async () => {
    const harness = makeHarness();
    const sshPath = writeFakeSsh(join(harness.workspace, ".."));
    const sshLog = join(harness.workspace, "..", "ssh-log.ndjson");
    savedEnv.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = "/tmp/bearbot-test-ssh-agent.sock";
    const env = baseEnv(harness, {
      MOCK_ACP_HTTP_MCP: "1",
      MOCK_ACP_CALL_HOST_TOOLS: "1",
      MOCK_ACP_CALL_TOOL_ALIAS: "1",
      MOCK_ACP_CALL_ARGS: JSON.stringify({ query: "remote-http" }),
      FAKE_SSH_LOG: sshLog,
    });
    const def = acpDefinition("remote-ssh-http", env, {
      tools: ["deepseek_search"],
      acp: {
        command: sshPath,
        args: ["dev@example.com", process.execPath, MOCK_AGENT],
        cwd: null,
        env,
      },
    });
    const handle = beginRun(harness, def, "远程 SSH HTTP MCP 调用宿主工具");
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("completed");
    expect(completion?.summary).toContain("tools=[deepseek_search,contact_supervisor]");
    expect(completion?.summary).toContain("declared=[搜索结果:remote-http]");
    expect(completion?.summary).toContain("supervisor=[消息已发送给父会话（非阻塞）]");
    expect(harness.toolCalls).toEqual([{ name: "deepseek_search", query: "remote-http" }]);

    const trace = readTrace(harness.tracePath);
    const newSession = trace.find((entry) => entry.event === "session/new");
    expect(newSession?.mcpServers?.[0]).toMatchObject({ type: "http", name: "bearbot-host", hasBearerToken: true });
    const remoteUrl = newSession?.mcpServers?.[0]?.url ?? "";
    expect(remoteUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const remotePort = Number(new URL(remoteUrl).port);
    const sshLogs = readFileSync(sshLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; remotePort: number; localPort: number; sshAuthSock?: string | null });
    expect(sshLogs).toHaveLength(1);
    expect(sshLogs[0]?.sshAuthSock).toBe("/tmp/bearbot-test-ssh-agent.sock");
    expect(sshLogs[0]?.remotePort).toBe(remotePort);
    expect(sshLogs[0]?.args.slice(0, 4)).toEqual([
      "-R", `127.0.0.1:${remotePort}:127.0.0.1:${sshLogs[0]?.localPort}`,
      "-o", "ExitOnForwardFailure=yes",
    ]);
  });

  test("injects an executable node stdio MCP bridge over SSH when remote agent lacks HTTP MCP capability", async () => {
    const harness = makeHarness();
    const sshPath = writeFakeSsh(join(harness.workspace, ".."));
    const sshLog = join(harness.workspace, "..", "ssh-log.ndjson");
    const env = baseEnv(harness, {
      MOCK_ACP_CALL_HOST_TOOLS: "1",
      MOCK_ACP_CALL_TOOL_ALIAS: "1",
      MOCK_ACP_CALL_ARGS: JSON.stringify({ query: "remote-stdio" }),
      FAKE_SSH_LOG: sshLog,
    });
    const def = acpDefinition("remote-ssh-stdio", env, {
      tools: ["deepseek_search"],
      acp: {
        command: sshPath,
        args: ["dev@example.com", process.execPath, MOCK_AGENT],
        cwd: null,
        env,
      },
    });
    const handle = beginRun(harness, def, "远程 SSH stdio MCP 调用宿主工具");
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("completed");
    expect(completion?.summary).toContain("tools=[deepseek_search,contact_supervisor]");
    expect(completion?.summary).toContain("declared=[搜索结果:remote-stdio]");
    expect(completion?.summary).toContain("supervisor=[消息已发送给父会话（非阻塞）]");
    expect(harness.toolCalls).toEqual([{ name: "deepseek_search", query: "remote-stdio" }]);

    const trace = readTrace(harness.tracePath);
    const newSession = trace.find((entry) => entry.event === "session/new");
    expect(newSession?.mcpServers?.[0]).toMatchObject({
      type: "stdio",
      name: "bearbot-host",
      command: "node",
      hasInlineScript: true,
      envNames: ["BEARBOT_ACP_MCP_URL", "BEARBOT_ACP_MCP_TOKEN"],
    });
    const remoteUrl = newSession?.mcpServers?.[0]?.url;
    expect(remoteUrl).toBeUndefined();
    const sshLogs = readFileSync(sshLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { remotePort: number; localPort: number });
    expect(sshLogs[0]?.remotePort).toBeGreaterThan(0);
    expect(sshLogs[0]?.localPort).toBeGreaterThan(0);
  });

  test("fails clearly when SSH reverse forwarding cannot be established", async () => {
    const harness = makeHarness();
    const sshPath = writeFakeSsh(join(harness.workspace, ".."));
    const env = baseEnv(harness, {
      FAKE_SSH_FAIL_FORWARD: "1",
    });
    const def = acpDefinition("remote-ssh-fail", env, {
      tools: ["deepseek_search"],
      acp: {
        command: sshPath,
        args: ["dev@example.com", process.execPath, MOCK_AGENT],
        cwd: null,
        env,
      },
    });
    const handle = beginRun(harness, def, "远程 SSH 反向转发失败测试");
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("failed");
    expect(completion?.error).toContain("ACP 进程已退出");
    expect(completion?.error).toContain("remote port forwarding failed");
    expect(completion?.error).toContain("SSH 反向转发失败");
  });

  test("does not leak parent or definition env secrets and redacts stderr on failure", async () => {
    const harness = makeHarness();
    savedEnv.BEARBOT_TEST_PARENT_SECRET = process.env.BEARBOT_TEST_PARENT_SECRET;
    process.env.BEARBOT_TEST_PARENT_SECRET = "parent-secret-value";
    const env = baseEnv(harness, { MOCK_SECRET: "defined-secret-value" });
    const def = acpDefinition("remote-dev", env);
    const ok = beginRun(harness, def, "检查环境隔离");
    await ok.settled;
    expect(ok.completion()?.status).toBe("completed");
    const promptTrace = readTrace(harness.tracePath).find((entry) => entry.event === "session/prompt");
    expect(promptTrace?.envHasParentSecret).toBe(false);
    expect(promptTrace?.envHasDefinitionSecret).toBe(true);

    const crashed = beginRun(harness, def, "CRASH 触发失败");
    await crashed.settled;
    const completion = crashed.completion();
    expect(completion?.status).toBe("failed");
    expect(completion?.error).toContain("ACP 进程已退出");
    expect(completion?.error).toContain("mock crash secret=***");
    expect(completion?.error).not.toContain("defined-secret-value");
    expect(completion?.error).not.toContain("parent-secret-value");
    const artifact = readFileSync(join(harness.workspace, completion!.artifactPath), "utf8");
    expect(artifact).not.toContain("defined-secret-value");
    expect(artifact).not.toContain("parent-secret-value");
  });

  test("redacts JSON-RPC errors, unknown stopReason and bridge tokens", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_SECRET: "defined-secret-value" });
    const def = acpDefinition("remote-dev", env);

    const rpcError = beginRun(harness, def, "RPC_ERROR 测试");
    await rpcError.settled;
    expect(rpcError.completion()?.status).toBe("failed");
    expect(rpcError.completion()?.error).toContain("mock rpc error secret=***");
    expect(rpcError.completion()?.error).not.toContain("defined-secret-value");
    const rpcArtifact = readFileSync(join(harness.workspace, rpcError.completion()!.artifactPath), "utf8");
    expect(rpcArtifact).not.toContain("defined-secret-value");

    const badStop = beginRun(harness, def, "BAD_STOP 测试");
    await badStop.settled;
    expect(badStop.completion()?.status).toBe("failed");
    expect(badStop.completion()?.error).toContain("ACP agent 以异常原因停止：weird-***");
    expect(badStop.completion()?.error).not.toContain("defined-secret-value");

    const tokenEcho = beginRun(harness, def, "ECHO_BRIDGE_TOKEN 测试");
    await tokenEcho.settled;
    expect(tokenEcho.completion()?.status).toBe("failed");
    expect(tokenEcho.completion()?.error).toContain("bridge token=***");
    expect(tokenEcho.completion()?.error).not.toMatch(/bridge token=[0-9a-f]{48}/);
  });

  test("redactSecrets replaces longer values first and skips overly short values", () => {
    expect(redactSecrets("a-secret-long a-secret", { SHORT: "a-secret", LONG: "a-secret-long" })).toBe("*** ***");
    expect(redactSecrets("abc normal text", { TOKEN: "abc" })).toBe("abc normal text");
    expect(acpStopReasonError("weird-secret-value", { SECRET: "secret-value" })).toContain("weird-***");
  });

  test("redacts definition env secrets and bridge token in normal output, events, artifacts and contact_supervisor", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, {
      MOCK_SECRET: "defined-secret-value",
      MOCK_ACP_CALL_HOST_TOOLS: "1",
    });
    const def = acpDefinition("remote-dev", env, { tools: ["deepseek_search"] });
    const handle = beginRun(harness, def, "LEAK_SECRET LEAK_TOKEN 正常输出脱敏测试");
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("completed");
    expect(completion?.summary).toContain("secret=***");
    expect(completion?.summary).toContain("token=***");
    expect(completion?.summary).not.toContain("defined-secret-value");
    expect(completion?.summary).not.toMatch(/token=[0-9a-f]{48}/);
    const artifact = readFileSync(join(harness.workspace, completion!.artifactPath), "utf8");
    expect(artifact).not.toContain("defined-secret-value");
    expect(artifact).not.toMatch(/token=[0-9a-f]{48}/);
    const meta = readFileSync(join(harness.sessionDir, `${handle.run.runId}.meta.json`), "utf8");
    expect(meta).not.toContain("defined-secret-value");
    expect(JSON.stringify(harness.reporter.events)).not.toContain("defined-secret-value");
    expect(JSON.stringify(harness.reporter.events)).not.toMatch(/[0-9a-f]{48}/);
    expect(harness.supervisorMessages).toHaveLength(1);
    expect(harness.supervisorMessages[0]).toContain("secret=***");
    expect(harness.supervisorMessages[0]).toContain("token=***");
    expect(harness.supervisorMessages[0]).not.toContain("defined-secret-value");
    expect(harness.supervisorMessages[0]).not.toMatch(/[0-9a-f]{48}/);
  });

  test("redacts non-JSON stdout warnings before truncating the display text", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_SECRET: "defined-secret-value" });
    const def = acpDefinition("remote-dev", env);
    const handle = beginRun(harness, def, "NON_JSON_CRASH 脱敏测试");
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("failed");
    expect(completion?.error).toContain("非 JSON 输出");
    expect(completion?.error).not.toContain("defined-secret-value");
    expect(completion?.error).not.toContain("defined-s");
  });

  test("runs the developer -> reviewer -> fix feedback loop with persistent records and artifacts", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness);
    const dev = acpDefinition("remote-dev", env);
    const reviewer = acpDefinition("remote-reviewer", env);
    const completed: SubagentCompletion[] = [];
    const runTask = async (def: SubagentDefinition, task: string): Promise<SubagentCompletion> => {
      const handle = beginRun(harness, def, task);
      await handle.settled;
      const completion = handle.completion();
      expect(completion).not.toBeNull();
      completed.push(completion!);
      return completion!;
    };

    const devResult = await runTask(dev, "实现登录功能并交付");
    expect(devResult.status).toBe("completed");
    expect(devResult.summary).toContain("DEV_RESULT");

    const reviewResult = await runTask(reviewer, "REVIEW 实现登录功能，检查测试覆盖");
    expect(reviewResult.status).toBe("completed");
    expect(reviewResult.summary).toContain("REVIEW_RESULT: 发现一个问题，需要修复");

    const fixResult = await runTask(dev, `修复 ${reviewResult.summary}`);
    expect(fixResult.status).toBe("completed");
    expect(fixResult.summary).toContain("FIXED_RESULT");

    const trace = readTrace(harness.tracePath);
    const prompts = trace.filter((entry) => entry.event === "session/prompt").map((entry) => entry.text ?? "");
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("REVIEW");
    expect(prompts[2]).toContain("REVIEW_RESULT: 发现一个问题，需要修复");
    expect(prompts[2]).toContain("修复");
    for (const run of completed) {
      expect(run.artifactPath).toMatch(/^subagent-out\/sa-/);
      expect(existsSync(join(harness.workspace, run.artifactPath))).toBe(true);
    }
    expect(new Set(completed.map((run) => run.runId)).size).toBe(3);
  });

  test("times out, stops, and supports resume via session/resume without repeating tasks", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_RESUME: "1" });
    const def = acpDefinition("remote-dev", env);

    const timedOut = beginRun(harness, def, "HANG 等待超时的任务", { timeoutMs: 200 });
    await timedOut.settled;
    const timeoutCompletion = timedOut.completion();
    expect(timeoutCompletion?.status).toBe("timed_out");
    expect(timeoutCompletion?.resumable).toBe(true);
    const timeoutRecord = readRunRecord(harness.sessionDir, timedOut.run.runId);
    expect(timeoutRecord?.status).toBe("timed_out");
    expect(timeoutRecord?.acpSessionId).toMatch(/^mock-/);

    const resumed = beginRun(harness, def, timeoutRecord!.task, {
      resume: {
        record: timeoutRecord!,
        prompt: buildResumePrompt(timeoutRecord!, "继续完成剩余工作"),
        instruction: "继续完成剩余工作",
      },
    });
    await resumed.settled;
    const resumedCompletion = resumed.completion();
    expect(resumedCompletion?.status).toBe("completed");
    expect(resumedCompletion?.summary).toContain("DEV_RESULT");
    expect(resumedCompletion?.summary).not.toContain("REPLAY_SHOULD_BE_IGNORED");
    expect(resumedCompletion?.turns).toBeLessThanOrEqual(2);
    const resumedRecord = readRunRecord(harness.sessionDir, timedOut.run.runId);
    expect(resumedRecord?.resumeCount).toBe(1);
    expect(resumedRecord?.acpSessionId).toBe(timeoutRecord?.acpSessionId);
    expect(resumedRecord?.status).toBe("completed");
    const trace = readTrace(harness.tracePath);
    const resumeSession = trace.find((entry) => entry.event === "session/resume");
    expect(resumeSession).toBeDefined();
    expect(resumeSession?.mcpServers?.[0]).toMatchObject({
      type: "stdio",
      name: "bearbot-host",
      hasCommand: true,
      envNames: ["BEARBOT_ACP_MCP_URL", "BEARBOT_ACP_MCP_TOKEN"],
    });
    const resumePrompt = trace.filter((entry) => entry.event === "session/prompt").at(-1)?.text ?? "";
    expect(resumePrompt).toContain("<subagent-resume");
    expect(resumePrompt).toContain("原任务：HANG 等待超时的任务");
    expect(resumePrompt).toContain("继续完成剩余工作");
    expect(resumePrompt).not.toContain("<subagent-task");

    // stop：不发送完成通知，但保留可恢复元数据
    const stopping = beginRun(harness, def, "HANG 等待手动停止的任务", { timeoutMs: 5000 });
    await waitFor(() => readTrace(harness.tracePath).some((entry) => entry.event === "session/prompt" && (entry.text ?? "").includes("手动停止")));
    stopping.run.stop("stopped", "测试手动停止");
    await stopping.settled;
    expect(stopping.completion()).toBeNull();
    const stoppedRecord = readRunRecord(harness.sessionDir, stopping.run.runId);
    expect(stoppedRecord?.status).toBe("stopped");
    expect(stoppedRecord?.acpSessionId).toMatch(/^mock-/);
  });

  test("resumes via session/load with replay suppressed, and falls back to a fresh ACP session when unsupported", async () => {
    const harness = makeHarness();
    const loadEnv = baseEnv(harness, { MOCK_ACP_LOAD_SESSION: "1" });
    const loadDef = acpDefinition("remote-load", loadEnv);
    const first = beginRun(harness, loadDef, "HANG 等待超时的任务", { timeoutMs: 200 });
    await first.settled;
    const record = readRunRecord(harness.sessionDir, first.run.runId)!;
    const loaded = beginRun(harness, loadDef, record.task, {
      resume: { record, prompt: buildResumePrompt(record, "继续") , instruction: "继续" },
    });
    await loaded.settled;
    const loadedCompletion = loaded.completion();
    expect(loadedCompletion?.status).toBe("completed");
    expect(loadedCompletion?.summary).not.toContain("REPLAY_SHOULD_BE_IGNORED");
    expect(loadedCompletion?.turns).toBeLessThanOrEqual(2);
    const traceAfterLoad = readTrace(harness.tracePath);
    const loadSession = traceAfterLoad.find((entry) => entry.event === "session/load");
    expect(loadSession).toBeDefined();
    expect(loadSession?.mcpServers?.[0]).toMatchObject({ type: "stdio", name: "bearbot-host", hasCommand: true });
    expect(traceAfterLoad.filter((entry) => entry.event === "session/new").length).toBe(1);

    const freshEnv = baseEnv(harness);
    const freshDef = acpDefinition("remote-fresh", freshEnv);
    const firstFresh = beginRun(harness, freshDef, "HANG 等待超时的任务", { timeoutMs: 200 });
    await firstFresh.settled;
    const freshRecord = readRunRecord(harness.sessionDir, firstFresh.run.runId)!;
    const freshPrompt = buildResumePrompt(freshRecord, "补充修复要求");
    expect(freshPrompt).toContain("<subagent-resume");
    expect(buildAcpFreshResumePrompt(freshRecord, "补充修复要求")).toContain('fallback="fresh-session"');
    const freshResumed = beginRun(harness, freshDef, freshRecord.task, {
      resume: { record: freshRecord, prompt: freshPrompt, instruction: "补充修复要求" },
    });
    await freshResumed.settled;
    const freshCompletion = freshResumed.completion();
    expect(freshCompletion?.status).toBe("completed");
    const finalRecord = readRunRecord(harness.sessionDir, firstFresh.run.runId)!;
    expect(finalRecord.acpSessionId).not.toBe(freshRecord.acpSessionId);
    const finalTrace = readTrace(harness.tracePath);
    const lastPrompt = finalTrace.filter((entry) => entry.event === "session/prompt").at(-1)?.text ?? "";
    expect(lastPrompt).toContain('fallback="fresh-session"');
    expect(lastPrompt).toContain("补充修复要求");
    expect(lastPrompt).toContain("原任务：HANG 等待超时的任务");
    expect(finalTrace.filter((entry) => entry.event === "session/new").length).toBe(3);
  });

  test("falls back to a fresh ACP session when session/resume fails with an RPC error", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_RESUME: "1", MOCK_SECRET: "defined-secret-value" });
    const def = acpDefinition("remote-resume-fail", env);
    const failedRecord: RunRecord = {
      runId: "sa-fallback-1",
      sessionId: "subagent-sa-fallback-1",
      sessionFile: join(harness.sessionDir, "x_subagent-sa-fallback-1.jsonl"),
      agent: "remote-resume-fail",
      task: "原任务在远程恢复失败后继续",
      origin: "telegram:1",
      cwd: harness.workspace,
      status: "failed",
      startedAt: 1000,
      updatedAt: 2000,
      endedAt: 2000,
      turns: 1,
      toolCalls: 0,
      totalTokens: 0,
      resumeCount: 0,
      timeoutMs: 5000,
      backend: "acp",
      acpSessionId: "missing-remote-session",
    };
    const resumed = beginRun(harness, def, failedRecord.task, {
      resume: {
        record: failedRecord,
        prompt: buildResumePrompt(failedRecord, "继续修复"),
        instruction: "继续修复",
      },
    });
    await resumed.settled;
    const completion = resumed.completion();
    expect(completion?.status).toBe("completed");
    const record = readRunRecord(harness.sessionDir, failedRecord.runId);
    expect(record?.acpSessionId).not.toBe(failedRecord.acpSessionId);
    const trace = readTrace(harness.tracePath);
    expect(trace.some((entry) => entry.event === "session/resume-failed")).toBe(true);
    expect(trace.some((entry) => entry.event === "session/new")).toBe(true);
    const lastPrompt = trace.filter((entry) => entry.event === "session/prompt").at(-1)?.text ?? "";
    expect(lastPrompt).toContain('fallback="fresh-session"');
    expect(lastPrompt).toContain("上次恢复失败原因：unknown session");
    expect(lastPrompt).not.toContain("defined-secret-value");
  });

  test("falls back from session/resume to session/load before a fresh ACP session", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_RESUME: "1", MOCK_ACP_LOAD_SESSION: "1", MOCK_ACP_RESUME_FAIL: "1" });
    const def = acpDefinition("remote-resume-load", env);
    const first = beginRun(harness, def, "HANG 等待超时的任务", { timeoutMs: 200 });
    await first.settled;
    const record = readRunRecord(harness.sessionDir, first.run.runId)!;
    expect(record.status).toBe("timed_out");
    const resumed = beginRun(harness, def, record.task, {
      resume: { record, prompt: buildResumePrompt(record, "继续"), instruction: "继续" },
    });
    await resumed.settled;
    const completion = resumed.completion();
    expect(completion?.status).toBe("completed");
    const finalRecord = readRunRecord(harness.sessionDir, first.run.runId)!;
    expect(finalRecord.acpSessionId).toBe(record.acpSessionId);
    const trace = readTrace(harness.tracePath);
    expect(trace.some((entry) => entry.event === "session/resume-failed")).toBe(true);
    expect(trace.some((entry) => entry.event === "session/load")).toBe(true);
    expect(trace.filter((entry) => entry.event === "session/new")).toHaveLength(1);
    const lastPrompt = trace.filter((entry) => entry.event === "session/prompt").at(-1)?.text ?? "";
    expect(lastPrompt).not.toContain('fallback="fresh-session"');
  });

  test("caps oversized ACP stdout lines and fails the pending request", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_STDOUT_OVERFLOW: "1" });
    const def = acpDefinition("remote-overflow", env);
    const handle = beginRun(harness, def, "STDOUT_OVERFLOW 测试");
    await handle.settled;
    expect(handle.completion()?.status).toBe("failed");
    expect(handle.completion()?.error).toContain("stdout");
  });

  test("fails the pending request for an oversized ACP stdout line that ends with a newline", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_STDOUT_OVERFLOW_NEWLINE: "1" });
    const def = acpDefinition("remote-overflow-newline", env);
    const handle = beginRun(harness, def, "STDOUT_OVERFLOW 换行测试", { timeoutMs: 2000 });
    await handle.settled;
    expect(handle.completion()?.status).toBe("failed");
    expect(handle.completion()?.error).toContain("stdout");
    expect(handle.completion()?.error).toContain("字符上限");
  });

  test("force-kills an ACP child that ignores SIGTERM during cleanup", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_IGNORE_SIGTERM: "1" });
    const def = acpDefinition("remote-stubborn", env);
    const handle = beginRun(harness, def, "忽略 SIGTERM 的清理测试");
    await handle.settled;
    expect(handle.completion()?.status).toBe("completed");
    const pid = readTrace(harness.tracePath).find((entry) => entry.event === "session/new")?.pid;
    expect(typeof pid).toBe("number");
    await waitFor(() => !isProcessAlive(pid!), 2000);
    expect(isProcessAlive(pid!)).toBe(false);
  });

  test("steers a running ACP subagent live on the same session", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness);
    const def = acpDefinition("remote-steer", env);
    const handle = beginRun(harness, def, "HANG 等待 steer 指令");
    await waitFor(() => readTrace(harness.tracePath).some((entry) => entry.event === "session/prompt"), 2000);
    await handle.run.steer("请直接完成任务并输出最终结果");
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("completed");
    expect(completion?.summary).toContain("DEV_RESULT");
    const trace = readTrace(harness.tracePath);
    const prompts = trace.filter((entry) => entry.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.sessionId).toBe(prompts[0]?.sessionId);
    expect(prompts[1]?.text).toContain("<subagent-steer");
    expect(prompts[1]?.text).toContain("请直接完成任务并输出最终结果");
    expect(trace.some((entry) => entry.event === "cancelled")).toBe(true);
  });

  test("stdio bridge uses node http without the default global fetch timeout", () => {
    const source = readFileSync(new URL("../src/acp-mcp-bridge.mjs", import.meta.url), "utf8");
    expect(source).toContain("node:http");
    expect(source).not.toMatch(/\bfetch\s*\(/);
  });
});
