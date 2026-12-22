#!/usr/bin/env node
// 测试用 ACP agent：stdio JSON-RPC，支持 session/new、session/load、session/resume、
// session/cancel、系统提示、MCP-over-ACP 与 stdio MCP bridge 调用宿主工具，并把状态落到 MOCK_ACP_STATE_DIR。
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import readline from "node:readline";

const stateDir = process.env.MOCK_ACP_STATE_DIR ?? "";
const tracePath = process.env.MOCK_ACP_TRACE ?? "";
const flags = {
  loadSession: process.env.MOCK_ACP_LOAD_SESSION === "1",
  resume: process.env.MOCK_ACP_RESUME === "1",
  acpMcp: process.env.MOCK_ACP_ACP_MCP === "1",
  systemPrompt: process.env.MOCK_ACP_SYSTEM_PROMPT === "1",
  callHostTools: process.env.MOCK_ACP_CALL_HOST_TOOLS === "1",
};
const callToolName = process.env.MOCK_ACP_CALL_TOOL ?? "";
const callToolArgsRaw = process.env.MOCK_ACP_CALL_ARGS ?? "{}";

const trace = (event) => {
  if (tracePath === "") return;
  try {
    mkdirSync(dirname(tracePath), { recursive: true });
    appendFileSync(tracePath, `${JSON.stringify({ ts: Date.now(), ...event })}\n`);
  } catch {
    // ignore trace failures
  }
};

let nextId = 0;
const pending = new Map();
const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const requestClient = (method, params) => new Promise((resolve, reject) => {
  const id = `mock-${process.pid}-${++nextId}`;
  pending.set(id, { resolve, reject });
  send({ jsonrpc: "2.0", id, method, params });
});
const respond = (id, result) => send({ jsonrpc: "2.0", id, result });
const respondError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const notifyClient = (method, params) => send({ jsonrpc: "2.0", method, params });

const sessionFile = (sessionId) => join(stateDir, "sessions", `${encodeURIComponent(sessionId)}.json`);
const saveSession = (session) => {
  mkdirSync(dirname(sessionFile(session.sessionId)), { recursive: true });
  writeFileSync(sessionFile(session.sessionId), JSON.stringify(session, null, 2));
};
const loadSession = (sessionId) => {
  try {
    return JSON.parse(readFileSync(sessionFile(sessionId), "utf8"));
  } catch {
    return null;
  }
};
let newSessionCounter = 0;
const makeSessionId = () => `mock-${process.pid}-${Date.now().toString(36)}-${++newSessionCounter}`;

const normalizeServersForTrace = (mcpServers) => (Array.isArray(mcpServers) ? mcpServers : []).map((server) => ({
  type: typeof server?.type === "string" ? server.type : "stdio",
  name: server?.name,
  serverId: server?.serverId,
  hasCommand: typeof server?.command === "string",
  envNames: Array.isArray(server?.env) ? server.env.map((entry) => entry?.name) : [],
}));

const activePrompts = new Map();

const callHostToolsViaAcp = async (server) => {
  const listed = await requestClient("mcp/message", {
    serverId: server.serverId,
    requestId: `req-${++nextId}`,
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  });
  const tools = listed?.result?.result?.tools ?? listed?.result?.tools ?? [];
  trace({ event: "host-tools-acp-list", tools: tools.map((tool) => tool.name) });
  return tools;
};

const callHostToolViaAcp = async (server, name, args) => {
  const response = await requestClient("mcp/message", {
    serverId: server.serverId,
    requestId: `req-${++nextId}`,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    },
  });
  const outcome = response?.result ?? {};
  if (outcome.error) return `ERROR:${outcome.error.message}`;
  const inner = outcome.result ?? {};
  const text = Array.isArray(inner.content)
    ? inner.content.map((part) => part.type === "text" ? part.text : "").join("")
    : "";
  return inner.isError ? `ERROR:${text}` : text;
};

const bridgeRpc = (child, id, method, params) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`bridge timeout ${method}`)), 10_000);
  const onData = (chunk) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const msg = JSON.parse(line);
        if (msg.id === id) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      } catch {
        // ignore
      }
      nl = buffer.indexOf("\n");
    }
  };
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", onData);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});

const callHostToolsViaStdio = async (server) => {
  const env = {};
  for (const entry of Array.isArray(server.env) ? server.env : []) {
    if (typeof entry?.name === "string" && typeof entry?.value === "string") env[entry.name] = entry.value;
  }
  const child = spawn(server.command, Array.isArray(server.args) ? server.args : [], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  try {
    const init = await bridgeRpc(child, 1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mock-acp-agent", version: "1.0" },
    });
    if (!init || !init.capabilities) throw new Error("bad bridge initialize");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const listed = await bridgeRpc(child, 2, "tools/list", {});
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    trace({ event: "host-tools-stdio-list", tools: tools.map((tool) => tool.name) });
    return tools;
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  }
};

const callHostToolViaStdio = async (server, name, args) => {
  const env = {};
  for (const entry of Array.isArray(server.env) ? server.env : []) {
    if (typeof entry?.name === "string" && typeof entry?.value === "string") env[entry.name] = entry.value;
  }
  const child = spawn(server.command, Array.isArray(server.args) ? server.args : [], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  try {
    await bridgeRpc(child, 1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mock-acp-agent", version: "1.0" },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const result = await bridgeRpc(child, 2, "tools/call", { name, arguments: args });
    const text = Array.isArray(result?.content)
      ? result.content.map((part) => part.type === "text" ? part.text : "").join("")
      : "";
    return result?.isError ? `ERROR:${text}` : text;
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  }
};

const executePrompt = async (session, promptText, requestId) => {
  if (promptText.includes("CRASH")) {
    process.stderr.write(`mock crash secret=${process.env.MOCK_SECRET ?? ""}\n`);
    process.exit(7);
  }
  if (promptText.includes("HANG") && !promptText.includes("<subagent-resume")) {
    activePrompts.set(session.sessionId, { requestId, session });
    session.history.push({ prompt: promptText, response: "REPLAY_SHOULD_BE_IGNORED" });
    saveSession(session);
    notifyClient("session/update", {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "hang-msg",
        content: { type: "text", text: `正在处理：${promptText.slice(0, 60)}` },
      },
    });
    return;
  }
  let hostInfo = "";
  const server = Array.isArray(session.mcpServers) ? session.mcpServers[0] : null;
  if (flags.callHostTools && server) {
    const tools = server.type === "acp" ? await callHostToolsViaAcp(server) : await callHostToolsViaStdio(server);
    const names = tools.map((tool) => tool.name);
    const call = async (name, args) => server.type === "acp"
      ? await callHostToolViaAcp(server, name, args)
      : await callHostToolViaStdio(server, name, args);
    let supervisorResult = "";
    if (names.includes("contact_supervisor")) {
      supervisorResult = await call("contact_supervisor", { message: `mock supervisor message from ${session.sessionId}` });
    }
    let declaredResult = "";
    if (callToolName !== "" && names.includes(callToolName)) {
      let args = {};
      try { args = JSON.parse(callToolArgsRaw); } catch { args = {}; }
      declaredResult = await call(callToolName, args);
    }
    hostInfo = ` tools=[${names.join(",")}] supervisor=[${supervisorResult}] declared=[${declaredResult}]`;
  }
  notifyClient("session/update", {
    sessionId: session.sessionId,
    update: {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "mock thinking" },
    },
  });
  notifyClient("session/update", {
    sessionId: session.sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "mock tool",
      name: "mock_tool",
      kind: "other",
      status: "pending",
      rawInput: { promptLength: promptText.length },
    },
  });
  notifyClient("session/update", {
    sessionId: session.sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "mock tool done" } }],
    },
  });
  let summary = `DEV_RESULT: ${promptText.split("\n")[0].slice(0, 80)}`;
  if (promptText.includes("REVIEW")) summary = `REVIEW_RESULT: 发现一个问题，需要修复`;
  if (promptText.includes("修复")) summary = `FIXED_RESULT: 已修复问题`;
  const text = `${summary}${hostInfo}`;
  notifyClient("session/update", {
    sessionId: session.sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "msg-1",
      content: { type: "text", text },
    },
  });
  session.history.push({ prompt: promptText, response: text });
  saveSession(session);
  trace({ event: "prompt-done", sessionId: session.sessionId, text: promptText, response: text });
  respond(requestId, { stopReason: "end_turn" });
};

const handleMessage = async (message) => {
  if (typeof message !== "object" || message === null) return;
  const { id, method, params = {} } = message;
  if (id !== undefined && method === undefined) {
    const pendingRequest = pending.get(id);
    if (pendingRequest) {
      pending.delete(id);
      if (message.error) pendingRequest.reject(new Error(message.error.message ?? "client error"));
      else pendingRequest.resolve(message);
    }
    return;
  }
  if (method === undefined) return;
  if (id === undefined) {
    if (method === "session/cancel") {
      const active = activePrompts.get(params.sessionId);
      if (active) {
        activePrompts.delete(params.sessionId);
        trace({ event: "cancelled", sessionId: params.sessionId });
        respond(active.requestId, { stopReason: "cancelled" });
      }
    }
    return;
  }
  try {
    switch (method) {
      case "initialize":
        trace({ event: "initialize", clientCapabilities: params.clientCapabilities, clientInfo: params.clientInfo });
        respond(id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: flags.loadSession,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            mcpCapabilities: flags.acpMcp ? { acp: true } : {},
            sessionCapabilities: {
              ...(flags.resume ? { resume: {} } : {}),
              ...(flags.systemPrompt ? { systemPrompt: { mode: { append: {}, override: {} } } } : {}),
            },
          },
          agentInfo: { name: "mock-acp", title: "Mock ACP Agent", version: "1.0.0" },
          authMethods: [],
        });
        return;
      case "session/new": {
        const sessionId = makeSessionId();
        const session = {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          systemPrompt: params.systemPrompt ?? null,
          history: [],
          prompts: [],
        };
        saveSession(session);
        trace({
          event: "session/new",
          sessionId,
          cwd: params.cwd,
          mcpServers: normalizeServersForTrace(params.mcpServers),
          systemPrompt: params.systemPrompt ?? null,
          pid: process.pid,
        });
        respond(id, { sessionId });
        return;
      }
      case "session/load": {
        const session = loadSession(params.sessionId);
        if (!session) {
          respondError(id, -32002, "unknown session");
          return;
        }
        session.cwd = params.cwd;
        session.mcpServers = params.mcpServers ?? session.mcpServers;
        if (params.systemPrompt !== undefined) session.systemPrompt = params.systemPrompt;
        saveSession(session);
        trace({ event: "session/load", sessionId: params.sessionId, cwd: params.cwd, pid: process.pid });
        for (const entry of session.history) {
          notifyClient("session/update", {
            sessionId: session.sessionId,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: entry.prompt } },
          });
          notifyClient("session/update", {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `replay-${entry.prompt.length}`,
              content: { type: "text", text: entry.response },
            },
          });
        }
        respond(id, {});
        return;
      }
      case "session/resume": {
        const session = loadSession(params.sessionId);
        if (!session) {
          respondError(id, -32002, "unknown session");
          return;
        }
        session.cwd = params.cwd;
        session.mcpServers = params.mcpServers ?? session.mcpServers;
        if (params.systemPrompt !== undefined) session.systemPrompt = params.systemPrompt;
        saveSession(session);
        trace({ event: "session/resume", sessionId: params.sessionId, cwd: params.cwd, pid: process.pid });
        respond(id, {});
        return;
      }
      case "session/prompt": {
        const session = loadSession(params.sessionId);
        if (!session) {
          respondError(id, -32002, "unknown session");
          return;
        }
        const promptText = Array.isArray(params.prompt)
          ? params.prompt.filter((block) => block?.type === "text").map((block) => block.text).join("\n")
          : "";
        session.prompts.push(promptText);
        saveSession(session);
        trace({
          event: "session/prompt",
          sessionId: session.sessionId,
          text: promptText,
          pid: process.pid,
          envHasParentSecret: "BEARBOT_TEST_PARENT_SECRET" in process.env,
          envHasDefinitionSecret: "MOCK_SECRET" in process.env,
        });
        await executePrompt(session, promptText, id);
        return;
      }
      default:
        respondError(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    respondError(id, -32603, error instanceof Error ? error.message : String(error));
  }
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  void handleMessage(message);
});
rl.on("close", () => {
  process.exit(0);
});
process.on("SIGTERM", () => process.exit(0));
