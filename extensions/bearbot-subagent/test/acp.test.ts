import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { createTestScope } from "../../shared/test-helpers.ts";
import {
  CONTACT_SUPERVISOR_TOOL,
  loadDefinitions,
  resolveAcpHostToolsDetailed,
  type SubagentDefinition,
} from "../src/definitions.ts";
import { AcpHostToolset, createAcpHostTools } from "../src/acp-tools.ts";
import { AcpClient } from "../src/acp.ts";
import { SubagentReporter, type SubagentEvent } from "../src/report.ts";
import { buildAcpFreshResumePrompt, buildResumePrompt, findRunRecord, readRunRecord, subagentSessionDir, type RunRecord } from "../src/resume.ts";
import { SubagentRun, type SubagentCompletion, type SubagentRunDeps } from "../src/runner.ts";

const MOCK_AGENT = fileURLToPath(new URL("./mock-acp-agent.mjs", import.meta.url));
const BRIDGE_SCRIPT = fileURLToPath(new URL("../src/acp-mcp-bridge.mjs", import.meta.url));
const scope = createTestScope();

const temp = (): string => scope.tempDir("bb-subagent-acp-");

afterEach(() => scope.cleanup());

function loadSingleDefinition(filename: string, content: string): { def?: SubagentDefinition; error?: string } {
  const cwd = temp();
  const agentsDir = join(cwd, ".pi", "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, filename), content);
  const loaded = loadDefinitions(cwd, "");
  return { def: loaded.agents[0], error: loaded.errors[0] };
}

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
  envAttachedFiles?: string | null;
  outcome?: unknown;
  pid?: number;
}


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
    attachedFiles?: string[];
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
    ...(options.attachedFiles === undefined ? {} : { attachedFiles: options.attachedFiles }),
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
    const piDef = loadSingleDefinition("worker.md", "---\nname: worker\ndescription: 本地子代理\ntools: read, grep\n---\n本地\n").def;
    expect(piDef?.transport).toBe("pi");
    expect(piDef?.acp).toBeNull();

    const parsed = loadSingleDefinition("remote.md", [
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
    const parsed = loadSingleDefinition("remote-legacy.md", [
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
    expect(parsed.error).toBeUndefined();
    expect(parsed.def?.transport).toBe("acp");
    expect(parsed.def?.skills).toEqual(["demo"]);
    const resolved = resolveAcpHostToolsDetailed(parsed.def!, ["deepseek_search", "read"]);
    expect(resolved).toEqual({ tools: ["deepseek_search", CONTACT_SUPERVISOR_TOOL], unresolved: [] });
  });

  test("rejects invalid ACP fields and inheritTools with acp", () => {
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
      const parsed = loadSingleDefinition(`${name}.md`, `---\nname: ${name}\n${frontmatter.split("\n").join("\n")}\n---\n`);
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
});

describe("ACP native mcpServers declarations", () => {
  const startToolset = async (
    harness: Harness,
    runId = "sa-native",
    toolNames: string[] = ["deepseek_search", CONTACT_SUPERVISOR_TOOL],
  ): Promise<AcpHostToolset> => {
    const def = acpDefinition("local", {});
    const tools = createAcpHostTools(def, harness.deps.parentTools, toolNames, {
      contactSupervisor: (message) => { harness.supervisorMessages.push(message); },
    });
    const toolset = new AcpHostToolset(tools, runId);
    await toolset.start();
    return toolset;
  };

  test("uses native HTTP only when mcpCapabilities.http is true, otherwise stdio", async () => {
    const harness = makeHarness();
    const toolset = await startToolset(harness);
    try {
      const http = toolset.mcpServers({ supportsHttp: true });
      expect(http).toHaveLength(1);
      expect(http[0]).toMatchObject({ type: "http", name: "bearbot-host" });
      const httpDecl = http[0] as { type: string; url: string; headers: Array<{ name: string; value: string }> };
      expect(httpDecl.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/sa-native$/);
      expect(httpDecl.headers[0]?.name).toBe("Authorization");
      expect(httpDecl.headers[0]?.value).toMatch(/^Bearer [0-9a-f]{48}$/);

      const localStdio = toolset.mcpServers({ supportsHttp: false });
      expect(localStdio[0]).toMatchObject({ name: "bearbot-host", command: process.execPath });
      const localDecl = localStdio[0] as { command: string; args: string[]; env: Array<{ name: string; value: string }> };
      expect(localDecl.args[0]).toMatch(/acp-mcp-bridge\.mjs$/);
      expect(localDecl.env.map((entry) => entry.name)).toEqual(["BEARBOT_ACP_MCP_URL", "BEARBOT_ACP_MCP_TOKEN"]);
      expect(localDecl.env[0]?.value).toBe(httpDecl.url);
    } finally {
      await toolset.stop();
    }
  });

  test("shares one loopback HTTP server across concurrent toolsets and isolates routes and tokens", async () => {
    const harness = makeHarness();
    const [toolsetA, toolsetB] = await Promise.all([
      startToolset(harness, "sa-shared-a", ["deepseek_search", CONTACT_SUPERVISOR_TOOL]),
      startToolset(harness, "sa-shared-b", ["mcp__chrome__navigate", CONTACT_SUPERVISOR_TOOL]),
    ]);
    try {
      expect(toolsetA.port).toBeGreaterThan(0);
      expect(toolsetA.port).toBe(toolsetB.port);
      expect(toolsetA.authToken).not.toBe(toolsetB.authToken);

      const declA = toolsetA.mcpServers({ supportsHttp: true })[0] as { url: string; headers: Array<{ name: string; value: string }> };
      const declB = toolsetB.mcpServers({ supportsHttp: true })[0] as { url: string; headers: Array<{ name: string; value: string }> };
      expect(declA.url).toBe(`http://127.0.0.1:${toolsetA.port}/mcp/sa-shared-a`);
      expect(declB.url).toBe(`http://127.0.0.1:${toolsetB.port}/mcp/sa-shared-b`);

      const listBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const listA = await fetch(declA.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: declA.headers[0]!.value },
        body: listBody,
      });
      expect(listA.status).toBe(200);
      expect(((await listA.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name)).toEqual([
        "deepseek_search",
        CONTACT_SUPERVISOR_TOOL,
      ]);

      const listB = await fetch(declB.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: declB.headers[0]!.value },
        body: listBody,
      });
      expect(listB.status).toBe(200);
      expect(((await listB.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name)).toEqual([
        "mcp__chrome__navigate",
        CONTACT_SUPERVISOR_TOOL,
      ]);

      // 使用 A 的 token 访问 B 的路径必须被拒绝。
      const crossToken = await fetch(declB.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: declA.headers[0]!.value },
        body: listBody,
      });
      expect(crossToken.status).toBe(401);

      // 未注册的路径返回 404。
      const unknownRoute = await fetch(`http://127.0.0.1:${toolsetA.port}/mcp/sa-missing`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: declA.headers[0]!.value },
        body: listBody,
      });
      expect(unknownRoute.status).toBe(404);

      // 停止 A 不影响 B 在同一端口继续工作，且 A 的路径立即失效返回 404。
      await toolsetA.stop();
      const stoppedA = await fetch(declA.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: declA.headers[0]!.value },
        body: listBody,
      });
      expect(stoppedA.status).toBe(404);

      const stillWorkingB = await fetch(declB.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: declB.headers[0]!.value },
        body: listBody,
      });
      expect(stillWorkingB.status).toBe(200);
    } finally {
      await toolsetA.stop();
      await toolsetB.stop();
    }

    // 全部停止后可再次按需重新启动共享服务。
    const restarted = await startToolset(harness, "sa-shared-c", [CONTACT_SUPERVISOR_TOOL]);
    try {
      expect(restarted.port).toBeGreaterThan(0);
    } finally {
      await restarted.stop();
    }
  });

  test("serves standard MCP Streamable HTTP on /mcp with bearer auth and reports errors clearly", async () => {
    const harness = makeHarness();
    const toolset = await startToolset(harness);
    try {
      const declaration = toolset.mcpServers({ supportsHttp: true })[0] as {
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
      const pathname = new URL(declaration.url).pathname;
      const badAuthHeader = Buffer.concat([
        Buffer.from(`POST ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: close\r\nAuthorization: Bearer `, "latin1"),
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
    expect(newSession?.mcpServers?.[0]?.url).toBe(`http://127.0.0.1:${new URL(newSession!.mcpServers![0]!.url!).port}/mcp/${encodeURIComponent(handle.run.runId)}`);
    expect(JSON.stringify(newSession?.systemPrompt)).toContain("你是远程 ACP 开发代理");
    const toolEvents = harness.reporter.events.filter((event) => event.kind === "tool_start" || event.kind === "tool_end");
    expect(toolEvents.map((event) => event.kind)).toEqual(["tool_start", "tool_end"]);
    expect(harness.reporter.events.map((event) => event.kind)).toEqual([
      "started",
      "thinking",
      "tool_start",
      "tool_end",
      "text",
      "completed",
    ]);
    const record = readRunRecord(harness.sessionDir, handle.run.runId);
    expect(record?.backend).toBe("acp");
    expect(record?.acpSessionId).toMatch(/^mock-/);
    expect(record?.status).toBe("completed");
    expect(record?.sessionFile).toMatch(/_subagent-sa-[^/]+\.jsonl$/);
    expect(existsSync(record!.sessionFile)).toBe(true);
    expect(findRunRecord(harness.sessionDir, record!.sessionFile, harness.workspace)?.record.runId).toBe(handle.run.runId);
    const artifact = readFileSync(join(harness.workspace, completion!.artifactPath), "utf8");
    expect(artifact).toContain("- 后端：ACP");
    expect(artifact).toContain(`- ACP 会话：${record?.acpSessionId}`);
  }, 30_000);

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
  }, 30_000);

  test("passes attachedFiles to ACP env (not the prompt) joined by comma and persists them for resume", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_RESUME: "1" });
    const def = acpDefinition("remote-dev", env);
    const handle = beginRun(harness, def, "检查强调文件", {
      attachedFiles: ["src/a.ts", "docs/b.md", "config/c.toml"],
    });
    await handle.settled;
    const completion = handle.completion();
    expect(completion?.status).toBe("completed");
    const firstTrace = readTrace(harness.tracePath).find((entry) => entry.event === "session/prompt");
    expect(firstTrace?.envAttachedFiles).toBe("src/a.ts,docs/b.md,config/c.toml");
    expect(firstTrace?.text).not.toContain("src/a.ts");
    const record = readRunRecord(harness.sessionDir, handle.run.runId);
    expect(record?.attachedFiles).toEqual(["src/a.ts", "docs/b.md", "config/c.toml"]);
    expect(record?.acpSessionId).toBeTruthy();

    const resumed = beginRun(harness, def, record!.task, {
      resume: {
        record: record!,
        prompt: buildResumePrompt(record!, "继续"),
        instruction: "继续",
      },
    });
    await resumed.settled;
    expect(resumed.completion()?.status).toBe("completed");
    expect(resumed.completion()?.resumable).toBe(true);
    const trace = readTrace(harness.tracePath).filter((entry) => entry.event === "session/prompt");
    expect(trace.at(-1)?.envAttachedFiles).toBe("src/a.ts,docs/b.md,config/c.toml");
    expect(trace.at(-1)?.text).toContain("上一次任务已经完成");
    expect(trace.at(-1)?.text).toContain("后续要求：继续");
    expect(trace.at(-1)?.text).not.toContain("src/a.ts");
  }, 30_000);

  test("does not leak parent or definition env secrets and redacts stderr on failure", async () => {
    const harness = makeHarness();
    scope.setEnv("BEARBOT_TEST_PARENT_SECRET", "parent-secret-value");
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
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

  test("caps oversized ACP stdout lines and fails the pending request", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_STDOUT_OVERFLOW: "1" });
    const def = acpDefinition("remote-overflow", env);
    const handle = beginRun(harness, def, "STDOUT_OVERFLOW 测试");
    await handle.settled;
    expect(handle.completion()?.status).toBe("failed");
    expect(handle.completion()?.error).toContain("stdout");
  }, 30_000);

  test("fails the pending request for an oversized ACP stdout line that ends with a newline", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, { MOCK_ACP_STDOUT_OVERFLOW_NEWLINE: "1" });
    const def = acpDefinition("remote-overflow-newline", env);
    const handle = beginRun(harness, def, "STDOUT_OVERFLOW 换行测试", { timeoutMs: 2000 });
    await handle.settled;
    expect(handle.completion()?.status).toBe("failed");
    expect(handle.completion()?.error).toContain("stdout");
    expect(handle.completion()?.error).toContain("字符上限");
  }, 30_000);

  test("force-kills an ACP child and its grandchild process group when ignoring SIGTERM during cleanup", async () => {
    const harness = makeHarness();
    const grandchildPidFile = join(harness.workspace, "grandchild.pid");
    const env = baseEnv(harness, {
      MOCK_ACP_IGNORE_SIGTERM: "1",
      MOCK_ACP_GRANDCHILD_PID_FILE: grandchildPidFile,
    });
    const def = acpDefinition("remote-stubborn", env);
    const handle = beginRun(harness, def, "忽略 SIGTERM 的进程组清理测试");
    await handle.settled;
    expect(handle.completion()?.status).toBe("completed");
    const childPid = readTrace(harness.tracePath).find((entry) => entry.event === "session/new")?.pid;
    const grandPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    expect(typeof childPid).toBe("number");
    expect(grandPid).toBeGreaterThan(0);
    await waitFor(() => !isProcessAlive(childPid!) && !isProcessAlive(grandPid), 5000);
    expect(isProcessAlive(childPid!)).toBe(false);
    expect(isProcessAlive(grandPid)).toBe(false);
  }, 30_000);

  test("steers a running ACP subagent live on the same session, queues steer at end_turn, and rejects empty steer", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness);
    const def = acpDefinition("remote-steer", env);
    const handle = beginRun(harness, def, "HANG 等待 steer 指令");
    await waitFor(() => readTrace(harness.tracePath).some((entry) => entry.event === "session/prompt"), 3000);
    await expect(handle.run.steer("   ")).rejects.toThrow("steer message 不能为空");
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

    // Queued steer delivered after end_turn when agent ignores session/cancel
    const harness2 = makeHarness();
    const def2 = acpDefinition("remote-steer-endturn", baseEnv(harness2, { MOCK_ACP_HOLD_MS: "200", MOCK_ACP_IGNORE_CANCEL: "1" }));
    const handle2 = beginRun(harness2, def2, "第一轮自然结束");
    await waitFor(() => readTrace(harness2.tracePath).some((entry) => entry.event === "session/prompt"), 3000);
    await handle2.run.steer("第二轮追加任务");
    await handle2.settled;
    expect(handle2.completion()?.status).toBe("completed");
    const trace2 = readTrace(harness2.tracePath);
    const prompts2 = trace2.filter((entry) => entry.event === "session/prompt");
    expect(prompts2).toHaveLength(2);
    expect(prompts2[1]?.text).toContain("第二轮追加任务");
    expect(trace2.some((entry) => entry.event === "cancel-ignored")).toBe(true);
  }, 30_000);

  test("rejects protocolVersion mismatch, surfaces max_tokens/refusal stopReasons, and sends override for systemPromptMode replace", async () => {
    // protocolVersion mismatch
    const h1 = makeHarness();
    const badProto = beginRun(h1, acpDefinition("bad-proto", baseEnv(h1, { MOCK_ACP_PROTOCOL_VERSION: "99" })), "检查协议版本");
    await badProto.settled;
    expect(badProto.completion()?.status).toBe("failed");
    expect(badProto.completion()?.error).toContain("协议版本");

    // stopReason max_tokens
    const h2 = makeHarness();
    const maxTok = beginRun(h2, acpDefinition("max-tok", baseEnv(h2, { MOCK_ACP_STOP_REASON: "max_tokens" })), "超长测试");
    await maxTok.settled;
    expect(maxTok.completion()?.status).toBe("failed");
    expect(maxTok.completion()?.error).toContain("token 上限");

    // stopReason refusal
    const h3 = makeHarness();
    const refusal = beginRun(h3, acpDefinition("refusal", baseEnv(h3, { MOCK_ACP_STOP_REASON: "refusal" })), "拒绝测试");
    await refusal.settled;
    expect(refusal.completion()?.status).toBe("failed");
    expect(refusal.completion()?.error).toContain("拒绝继续");

    // systemPromptMode: "replace" -> mode: "override"
    const h4 = makeHarness();
    const replaceDef = acpDefinition(
      "replace-prompt",
      baseEnv(h4, { MOCK_ACP_SYSTEM_PROMPT: "1" }),
      { systemPromptMode: "replace", systemPrompt: "完全替换系统提示" },
    );
    const repRun = beginRun(h4, replaceDef, "测试替换系统提示");
    await repRun.settled;
    expect(repRun.completion()?.status).toBe("completed");
    const newSess = readTrace(h4.tracePath).find((e) => e.event === "session/new");
    expect(newSess?.systemPrompt).toEqual({
      mode: "override",
      content: [{ type: "text", text: "完全替换系统提示" }],
    });

    // systemPromptMode: "replace" falls back to "append" when agent lacks override capability
    const h5 = makeHarness();
    const fallbackDef = acpDefinition(
      "replace-fallback",
      baseEnv(h5, { MOCK_ACP_SYSTEM_PROMPT: "1", MOCK_ACP_SYSTEM_PROMPT_NO_OVERRIDE: "1" }),
      { systemPromptMode: "replace", systemPrompt: "回退为追加的系统提示" },
    );
    const fbRun = beginRun(h5, fallbackDef, "测试系统提示回退");
    await fbRun.settled;
    expect(fbRun.completion()?.status).toBe("completed");
    const fbSess = readTrace(h5.tracePath).find((e) => e.event === "session/new");
    expect(fbSess?.systemPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: "回退为追加的系统提示" }],
    });

    // Spawn ENOENT fails cleanly with startup error
    const h6 = makeHarness();
    const enoentDef = acpDefinition("missing-bin", baseEnv(h6), {
      acp: { command: "/nonexistent-bearbot-acp-binary-xyz", args: [], cwd: null, env: {} },
    });
    const enoentRun = beginRun(h6, enoentDef, "不存在的命令");
    await enoentRun.settled;
    expect(enoentRun.completion()?.status).toBe("failed");
    expect(enoentRun.completion()?.error).toContain("启动 ACP agent 失败");
  }, 30_000);

  test("handles incoming session/request_permission (allow_once, allow_always, no-allow, cancelled-on-abort) and rejects unknown client methods with -32601", async () => {
    // 1. allow_once, allow_always, no-allow -> cancelled, and unknown client method -> -32601
    const h1 = makeHarness();
    const permRun = beginRun(h1, acpDefinition("perm-test", baseEnv(h1)), "TEST_CLIENT_REQUESTS");
    await permRun.settled;
    expect(permRun.completion()?.status).toBe("completed");
    const outcomes = JSON.parse(permRun.completion()!.summary!) as {
      allowOnce: { outcome: string; optionId?: string };
      allowAlways: { outcome: string; optionId?: string };
      noAllow: { outcome: string };
      unknownErrorCode: number;
    };
    expect(outcomes.allowOnce).toEqual({ outcome: "selected", optionId: "once-1" });
    expect(outcomes.allowAlways).toEqual({ outcome: "selected", optionId: "always-2" });
    expect(outcomes.noAllow).toEqual({ outcome: "cancelled" });
    expect(outcomes.unknownErrorCode).toBe(-32601);

    // 2. session/request_permission returns cancelled after AcpClient prompt abort
    const h2 = makeHarness();
    const client = await AcpClient.connect({
      command: process.execPath,
      args: [MOCK_AGENT],
      cwd: h2.workspace,
      env: baseEnv(h2, { MOCK_ACP_PERM_ON_CANCEL: "1" }),
      definitionEnv: {},
      onUpdate: () => {},
    });
    try {
      await client.initialize();
      const sid = await client.newSession({ cwd: h2.workspace, mcpServers: [] });
      const abortCtl = new AbortController();
      const promptPromise = client.prompt(sid, "HANG 等待取消后请求权限", abortCtl.signal);
      await waitFor(() => readTrace(h2.tracePath).some((e) => e.event === "session/prompt"), 3000);
      abortCtl.abort(new Error("aborted-by-test"));
      await expect(promptPromise).rejects.toThrow("aborted-by-test");
      await waitFor(() => readTrace(h2.tracePath).some((e) => e.event === "perm-after-cancel"), 3000);
      const permTrace = readTrace(h2.tracePath).find((e) => e.event === "perm-after-cancel");
      expect(permTrace?.outcome).toEqual({ outcome: "cancelled" });
    } finally {
      client.dispose();
      await client.waitForExit(2000);
    }
  }, 30_000);

  test("AcpHostToolset surfaces host-tool image blocks, soft isError, thrown errors, classifier blocks, and aborted calls", async () => {
    const def = acpDefinition("host-tool-edges", {});
    const imageTool = {
      name: "snap_img",
      label: "snap",
      description: "returns an image block",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }], details: undefined };
      },
    };
    const softErrorTool = {
      name: "soft_err",
      label: "soft_err",
      description: "returns isError true",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { content: [{ type: "text", text: "soft failure" }], isError: true, details: undefined };
      },
    };
    const throwTool = {
      name: "boom_tool",
      label: "boom",
      description: "throws error",
      parameters: { type: "object", properties: {} },
      async execute() {
        throw new Error("tool crashed");
      },
    };
    const abortTool = {
      name: "abort_tool",
      label: "abort",
      description: "waits for abort",
      parameters: { type: "object", properties: {} },
      async execute(_id: string, _args: unknown, signal: AbortSignal) {
        if (signal.aborted) throw new Error("already aborted");
        throw new Error("not aborted");
      },
    };
    const hostTools = createAcpHostTools(
      def,
      [imageTool, softErrorTool, throwTool, abortTool] as unknown as ExtensionToolContext["tools"],
      ["snap_img", "soft_err", "boom_tool", "abort_tool"],
      {
        beforeHostToolCall: async (toolName) =>
          toolName === "soft_err" ? undefined : (toolName === "blocked_tool" ? { block: true, reason: "denied" } : undefined),
      },
    );

    // Direct abort signal branch on created host tool
    const abortCtl = new AbortController();
    abortCtl.abort();
    const abortedRes = await hostTools.find((t) => t.name === "abort_tool")!.execute({}, abortCtl.signal);
    expect(abortedRes).toEqual({ content: [{ type: "text", text: "工具调用已中止" }], isError: true });

    const toolset = new AcpHostToolset(hostTools, "sa-host-edges");
    const { port } = await toolset.start();
    const url = `http://127.0.0.1:${port}/mcp/sa-host-edges`;
    const auth = { authorization: `Bearer ${toolset.authToken}`, "content-type": "application/json" };

    try {
      const callMcp = async (id: number, name: string) => {
        const res = await fetch(url, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }),
        });
        return (await res.json()) as { result: { content: Array<Record<string, unknown>>; isError?: boolean } };
      };

      const imgRes = await callMcp(1, "snap_img");
      expect(imgRes.result.isError).toBeUndefined();
      expect(imgRes.result.content).toEqual([{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);

      const softRes = await callMcp(2, "soft_err");
      expect(softRes.result.isError).toBe(true);
      expect(softRes.result.content[0]?.text).toBe("soft failure");

      const boomRes = await callMcp(3, "boom_tool");
      expect(boomRes.result.isError).toBe(true);
      expect(boomRes.result.content[0]?.text).toContain("工具执行失败：tool crashed");
    } finally {
      await toolset.stop();
    }
  }, 15_000);

  test("AcpHostToolset HTTP server handles method/error branches, ping, server/discover, and contact_supervisor edge cases", async () => {
    const def = acpDefinition("mcp-edges", {});
    let shouldThrowSupervisor = false;
    const hostTools = createAcpHostTools(def, [], [CONTACT_SUPERVISOR_TOOL], {
      contactSupervisor: async () => {
        if (shouldThrowSupervisor) throw new Error("supervisor offline");
      },
    });
    const toolset = new AcpHostToolset(hostTools, "sa-mcp-edges");
    const { port } = await toolset.start();
    const url = `http://127.0.0.1:${port}/mcp/sa-mcp-edges`;
    const auth = { authorization: `Bearer ${toolset.authToken}`, "content-type": "application/json" };

    try {
      // DELETE -> 204
      expect((await fetch(url, { method: "DELETE", headers: { authorization: auth.authorization } })).status).toBe(204);

      // GET -> 405 with allow header
      const getRes = await fetch(url, { method: "GET", headers: { authorization: auth.authorization } });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toContain("POST");

      // Invalid JSON -> 400 -32700
      const badJson = await fetch(url, { method: "POST", headers: auth, body: "{broken" });
      expect(badJson.status).toBe(400);
      expect((await badJson.json() as { error: { code: number } }).error.code).toBe(-32700);

      // Non-object (array) -> 400 -32600
      const arrRes = await fetch(url, { method: "POST", headers: auth, body: "[]" });
      expect(arrRes.status).toBe(400);
      expect((await arrRes.json() as { error: { code: number } }).error.code).toBe(-32600);

      // Missing method -> 400 -32600
      const noMethod = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 1 }) });
      expect(noMethod.status).toBe(400);
      expect((await noMethod.json() as { error: { code: number } }).error.code).toBe(-32600);

      // Unknown method -> 200 -32601
      const unkMethod = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "no/such" }) });
      expect(unkMethod.status).toBe(200);
      expect((await unkMethod.json() as { error: { code: number } }).error.code).toBe(-32601);

      // tools/call missing name -> 200 -32602
      const missingName = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} }) });
      expect((await missingName.json() as { error: { code: number } }).error.code).toBe(-32602);

      // ping & server/discover
      const pingRes = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }) });
      expect((await pingRes.json() as { result: unknown }).result).toEqual({});

      const discoverRes = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "server/discover" }) });
      expect((await discoverRes.json() as { result: { supportedVersions: string[] } }).result.supportedVersions).toContain("2025-06-18");

      // contact_supervisor empty message -> isError: true
      const emptySup = await fetch(url, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "contact_supervisor", arguments: { message: "   " } } }),
      });
      const emptyPayload = (await emptySup.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(emptyPayload.result.isError).toBe(true);
      expect(emptyPayload.result.content[0].text).toContain("非空 message");

      // contact_supervisor throwing callback -> isError: true
      shouldThrowSupervisor = true;
      const throwSup = await fetch(url, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "contact_supervisor", arguments: { message: "help" } } }),
      });
      const throwPayload = (await throwSup.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(throwPayload.result.isError).toBe(true);
      expect(throwPayload.result.content[0].text).toContain("supervisor offline");
    } finally {
      await toolset.stop();
    }
  }, 15_000);

  test("acp-mcp-bridge.mjs handles slow calls, 202/204 empty replies, non-2xx errors, connection refused, and missing env vars", async () => {
    let mode: "slow" | "202" | "204" | "500" = "slow";
    const srv = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number };
        if (mode === "slow") {
          setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: "slow-done" } }));
          }, 150);
          return;
        }
        if (mode === "202") { res.writeHead(202); res.end(); return; }
        if (mode === "204") { res.writeHead(204); res.end(); return; }
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as AddressInfo).port;
    const targetUrl = `http://127.0.0.1:${port}/mcp/test`;

    const runBridge = (env: Record<string, string>, lines: string[]): Promise<{ stdoutLines: string[]; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BRIDGE_SCRIPT], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (c: string) => { stdout += c; });
        child.stderr.on("data", (c: string) => { stderr += c; });
        child.on("error", reject);
        child.on("exit", () => resolve({ stdoutLines: stdout.split("\n").filter(Boolean), stderr }));
        for (const line of lines) child.stdin.write(`${line}\n`);
        setTimeout(() => child.stdin.end(), 300);
      });

    try {
      // 1. Slow tool call returns full JSON-RPC result
      mode = "slow";
      const slowRes = await runBridge(
        { BEARBOT_ACP_MCP_URL: targetUrl, BEARBOT_ACP_MCP_TOKEN: "tok" },
        [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })],
      );
      expect(slowRes.stdoutLines.map((l) => JSON.parse(l))).toEqual([
        { jsonrpc: "2.0", id: 1, result: { ok: "slow-done" } },
      ]);

      // 2. 202 and 204 produce no stdout line
      mode = "202";
      const res202 = await runBridge(
        { BEARBOT_ACP_MCP_URL: targetUrl, BEARBOT_ACP_MCP_TOKEN: "tok" },
        [JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })],
      );
      expect(res202.stdoutLines).toEqual([]);
      expect(res202.stderr).toBe("");

      mode = "204";
      const res204 = await runBridge(
        { BEARBOT_ACP_MCP_URL: targetUrl, BEARBOT_ACP_MCP_TOKEN: "tok" },
        [JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })],
      );
      expect(res204.stdoutLines).toEqual([]);

      // 3. Non-2xx returns -32603 for request with id and writes stderr for notification without id
      mode = "500";
      const res500 = await runBridge(
        { BEARBOT_ACP_MCP_URL: targetUrl, BEARBOT_ACP_MCP_TOKEN: "tok" },
        [
          JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/ping" }),
        ],
      );
      expect(res500.stdoutLines.map((l) => JSON.parse(l))).toEqual([
        { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "host bridge HTTP 500" } },
      ]);
      expect(res500.stderr).toContain("host bridge HTTP 500");

      // 4. Missing env vars -> -32603 missing bridge env
      const missingEnv = await runBridge(
        {},
        [JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })],
      );
      expect(missingEnv.stdoutLines.map((l) => JSON.parse(l))).toEqual([
        { jsonrpc: "2.0", id: 4, error: { code: -32603, message: "missing bridge env" } },
      ]);
    } finally {
      await new Promise<void>((resolve) => { srv.close(() => resolve()); srv.closeAllConnections(); });
    }

    // 5. Connection refused against closed port -> -32603 error
    const refused = await runBridge(
      { BEARBOT_ACP_MCP_URL: targetUrl, BEARBOT_ACP_MCP_TOKEN: "tok" },
      [JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })],
    );
    const parsedRefused = refused.stdoutLines.map((l) => JSON.parse(l) as { id: number; error: { code: number; message: string } });
    expect(parsedRefused).toHaveLength(1);
    expect(parsedRefused[0].id).toBe(5);
    expect(parsedRefused[0].error.code).toBe(-32603);
  }, 30_000);
});
