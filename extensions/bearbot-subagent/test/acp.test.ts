import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { SubagentReporter, type SubagentEvent } from "../src/report.ts";
import { buildAcpFreshResumePrompt, buildResumePrompt, readRunRecord, subagentSessionDir, type RunRecord } from "../src/resume.ts";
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

interface TraceEvent {
  event?: string;
  text?: string;
  sessionId?: string;
  tools?: string[];
  cwd?: string;
  mcpServers?: Array<{ type?: string; name?: string; serverId?: string; envNames?: string[] }>;
  systemPrompt?: unknown;
  envHasParentSecret?: boolean;
  envHasDefinitionSecret?: boolean;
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
  });
});

describe("ACP subagent runs with mock agent", () => {
  test("uses MCP-over-ACP to expose declared host tools and contact_supervisor, and completes non-blockingly", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, {
      MOCK_ACP_ACP_MCP: "1",
      MOCK_ACP_SYSTEM_PROMPT: "1",
      MOCK_ACP_CALL_HOST_TOOLS: "1",
      MOCK_ACP_CALL_TOOL: "deepseek_search",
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
    const newSession = trace.find((entry) => entry.event === "session/new");
    expect(newSession?.cwd).toBe(harness.deps.cwd);
    expect(newSession?.mcpServers?.[0]).toMatchObject({ type: "acp", name: "bearbot-host" });
    expect(newSession?.mcpServers?.[0]?.serverId).toMatch(/^bearbot-host:/);
    expect(JSON.stringify(newSession?.systemPrompt)).toContain("你是远程 ACP 开发代理");
    const toolEvents = harness.reporter.events.filter((event) => event.kind === "tool_start" || event.kind === "tool_end");
    expect(toolEvents.map((event) => event.kind)).toEqual(["tool_start", "tool_end"]);
    expect(harness.reporter.events.some((event) => event.kind === "thinking")).toBe(true);
    expect(harness.reporter.events.some((event) => event.kind === "text")).toBe(true);
    const record = readRunRecord(harness.sessionDir, handle.run.runId);
    expect(record?.backend).toBe("acp");
    expect(record?.acpSessionId).toMatch(/^mock-/);
    expect(record?.status).toBe("completed");
    const artifact = readFileSync(join(harness.workspace, completion!.artifactPath), "utf8");
    expect(artifact).toContain("- 后端：ACP");
    expect(artifact).toContain(`- ACP 会话：${record?.acpSessionId}`);
  });

  test("falls back to a stdio MCP bridge for agents without mcpCapabilities.acp", async () => {
    const harness = makeHarness();
    const env = baseEnv(harness, {
      MOCK_ACP_CALL_HOST_TOOLS: "1",
      MOCK_ACP_CALL_TOOL: "deepseek_search",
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
    const newSession = readTrace(harness.tracePath).find((entry) => entry.event === "session/new");
    expect(newSession?.mcpServers?.[0]).toMatchObject({ name: "bearbot-host", hasCommand: true, envNames: ["BEARBOT_ACP_MCP_URL", "BEARBOT_ACP_MCP_TOKEN"] });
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
    const resumedRecord = readRunRecord(harness.sessionDir, timedOut.run.runId);
    expect(resumedRecord?.resumeCount).toBe(1);
    expect(resumedRecord?.acpSessionId).toBe(timeoutRecord?.acpSessionId);
    expect(resumedRecord?.status).toBe("completed");
    const trace = readTrace(harness.tracePath);
    expect(trace.some((entry) => entry.event === "session/resume")).toBe(true);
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
    expect(traceAfterLoad.some((entry) => entry.event === "session/load")).toBe(true);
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
});
