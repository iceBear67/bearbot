#!/usr/bin/env node
// 测试用 ACP agent：stdio JSON-RPC，支持 session/new、session/load、session/resume、
// session/cancel、系统提示，并通过 ACP 原生 mcpServers（stdio 或 http）调用宿主工具；
// 状态落到 MOCK_ACP_STATE_DIR。
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, writeSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import readline from "node:readline";

const stateDir = process.env.MOCK_ACP_STATE_DIR ?? "";
const tracePath = process.env.MOCK_ACP_TRACE ?? "";
const flags = {
  loadSession: process.env.MOCK_ACP_LOAD_SESSION === "1",
  resume: process.env.MOCK_ACP_RESUME === "1",
  httpMcp: process.env.MOCK_ACP_HTTP_MCP === "1",
  systemPrompt: process.env.MOCK_ACP_SYSTEM_PROMPT === "1",
  systemPromptNoOverride: process.env.MOCK_ACP_SYSTEM_PROMPT_NO_OVERRIDE === "1",
  callHostTools: process.env.MOCK_ACP_CALL_HOST_TOOLS === "1",
  stdoutOverflow: process.env.MOCK_ACP_STDOUT_OVERFLOW === "1",
  stdoutOverflowNewline: process.env.MOCK_ACP_STDOUT_OVERFLOW_NEWLINE === "1",
  resumeFail: process.env.MOCK_ACP_RESUME_FAIL === "1",
  ignoreSigterm: process.env.MOCK_ACP_IGNORE_SIGTERM === "1",
  ignoreCancel: process.env.MOCK_ACP_IGNORE_CANCEL === "1",
  permOnCancel: process.env.MOCK_ACP_PERM_ON_CANCEL === "1",
};
const holdMs = Number.parseInt(process.env.MOCK_ACP_HOLD_MS ?? "0", 10) || 0;
const protocolVersionOverride = process.env.MOCK_ACP_PROTOCOL_VERSION !== undefined
  ? Number(process.env.MOCK_ACP_PROTOCOL_VERSION)
  : 1;
const stopReasonOverride = process.env.MOCK_ACP_STOP_REASON ?? "";
const grandchildPidFile = process.env.MOCK_ACP_GRANDCHILD_PID_FILE ?? "";
const callToolAlias = process.env.MOCK_ACP_CALL_TOOL_ALIAS ?? "";
const callToolName = callToolAlias === "1" ? "deepseek_search" : (process.env.MOCK_ACP_CALL_TOOL ?? "");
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
const requestClientRaw = (method, params) => new Promise((resolve) => {
  const id = `mock-${process.pid}-${++nextId}`;
  pending.set(id, {
    resolve: (msg) => resolve(msg),
    reject: (err) => resolve({ error: { code: err?.code ?? -32603, message: err?.message ?? String(err) } }),
  });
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
  command: typeof server?.command === "string" ? server.command : undefined,
  hasCommand: typeof server?.command === "string",
  argCount: Array.isArray(server?.args) ? server.args.length : 0,
  hasInlineScript: Array.isArray(server?.args) && server.args.includes("-e"),
  url: typeof server?.url === "string" ? server.url : undefined,
  headerNames: Array.isArray(server?.headers) ? server.headers.map((entry) => entry?.name) : [],
  hasBearerToken: Array.isArray(server?.headers) && server.headers.some((entry) =>
    entry?.name === "Authorization" && typeof entry?.value === "string" && entry.value.startsWith("Bearer ")),
  envNames: Array.isArray(server?.env) ? server.env.map((entry) => entry?.name) : [],
}));

const activePrompts = new Map();

const serverHeaders = (server) => {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  for (const entry of Array.isArray(server.headers) ? server.headers : []) {
    if (typeof entry?.name === "string" && typeof entry?.value === "string") headers[entry.name] = entry.value;
  }
  return headers;
};

const mcpHttpRpc = async (server, id, method, params) => {
  const response = await fetch(server.url, {
    method: "POST",
    headers: serverHeaders(server),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message ?? "MCP error");
  return payload.result;
};

const mcpHttpNotify = async (server, method, params) => {
  const response = await fetch(server.url, {
    method: "POST",
    headers: serverHeaders(server),
    body: JSON.stringify({ jsonrpc: "2.0", method, params }),
  });
  if (response.status !== 202 && !response.ok) throw new Error(`MCP HTTP notify ${response.status}`);
};

const mcpHttpInit = async (server) => {
  const result = await mcpHttpRpc(server, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mock-acp-agent", version: "1.0" },
  });
  if (!result || !result.capabilities) throw new Error("bad MCP initialize");
  await mcpHttpNotify(server, "notifications/initialized", {});
};

const callHostToolsViaHttp = async (server) => {
  await mcpHttpInit(server);
  const listed = await mcpHttpRpc(server, 2, "tools/list", {});
  const tools = Array.isArray(listed?.tools) ? listed.tools : [];
  trace({ event: "host-tools-http-list", tools: tools.map((tool) => tool.name) });
  return tools;
};

const callHostToolViaHttp = async (server, name, args) => {
  await mcpHttpInit(server);
  const result = await mcpHttpRpc(server, 2, "tools/call", { name, arguments: args });
  const text = Array.isArray(result?.content)
    ? result.content.map((part) => part.type === "text" ? part.text : "").join("")
    : "";
  return result?.isError ? `ERROR:${text}` : text;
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

const stdioEnv = (server) => {
  const env = { PATH: process.env.PATH ?? "" };
  for (const entry of Array.isArray(server.env) ? server.env : []) {
    if (typeof entry?.name === "string" && typeof entry?.value === "string") env[entry.name] = entry.value;
  }
  return env;
};

const callHostToolsViaStdio = async (server) => {
  const env = stdioEnv(server);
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
  const env = stdioEnv(server);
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

const serverAuthToken = (session) => {
  const server = Array.isArray(session.mcpServers) ? session.mcpServers[0] : null;
  if (!server) return "";
  if (Array.isArray(server.env)) {
    const entry = server.env.find((item) => item?.name === "BEARBOT_ACP_MCP_TOKEN");
    if (typeof entry?.value === "string") return entry.value;
  }
  if (Array.isArray(server.headers)) {
    const entry = server.headers.find((item) => item?.name === "Authorization");
    if (typeof entry?.value === "string") return entry.value.replace(/^Bearer /, "");
  }
  return "";
};

const executePrompt = async (session, promptText, requestId) => {
  if (promptText.includes("NON_JSON_CRASH")) {
    // 让 secret 跨越 200 字符展示边界，验证先脱敏再截断。
    writeSync(1, `${"y".repeat(190)}${process.env.MOCK_SECRET ?? ""}\n`);
    process.stderr.write(`mock crash secret=${process.env.MOCK_SECRET ?? ""}\n`);
    process.exit(7);
  }
  if (promptText.includes("CRASH")) {
    process.stderr.write(`mock crash secret=${process.env.MOCK_SECRET ?? ""}\n`);
    process.exit(7);
  }
  if (promptText.includes("RPC_ERROR")) {
    respondError(requestId, -32000, `mock rpc error secret=${process.env.MOCK_SECRET ?? ""}`);
    return;
  }
  if (promptText.includes("ECHO_BRIDGE_TOKEN")) {
    respondError(requestId, -32000, `bridge token=${serverAuthToken(session)}`);
    return;
  }
  if (grandchildPidFile !== "") {
    const grandScript = flags.ignoreSigterm
      ? `const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`
      : `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const grand = spawn(process.execPath, ["-e", grandScript], { stdio: "ignore" });
    await new Promise((resolveReady) => {
      const check = () => {
        if (existsSync(grandchildPidFile) && readFileSync(grandchildPidFile, "utf8").trim() !== "") resolveReady();
        else setTimeout(check, 15);
      };
      check();
    });
    trace({ event: "grandchild-spawned", pid: grand.pid });
  }
  if (holdMs > 0 && !promptText.includes("<subagent-steer") && !promptText.includes("<subagent-resume")) {
    let cancelled = false;
    await new Promise((resolveHold) => {
      const timer = setTimeout(() => {
        activePrompts.delete(session.sessionId);
        resolveHold();
      }, holdMs);
      activePrompts.set(session.sessionId, {
        requestId,
        session,
        onCancel: () => {
          cancelled = true;
          clearTimeout(timer);
          resolveHold();
        },
      });
    });
    if (cancelled) return;
  }
  if (promptText.includes("BAD_STOP")) {
    respond(requestId, { stopReason: `weird-${process.env.MOCK_SECRET ?? ""}` });
    return;
  }
  if (stopReasonOverride !== "") {
    respond(requestId, { stopReason: stopReasonOverride });
    return;
  }
  if (promptText.includes("STDOUT_OVERFLOW")) {
    if (flags.stdoutOverflow) {
      process.stdout.write("x".repeat(1024 * 1024 + 4096));
      activePrompts.set(session.sessionId, { requestId, session });
      return;
    }
    if (flags.stdoutOverflowNewline) {
      process.stdout.write(`${"x".repeat(1024 * 1024 + 4096)}\n`);
      activePrompts.set(session.sessionId, { requestId, session });
      return;
    }
  }
  if (promptText.includes("TEST_CLIENT_REQUESTS")) {
    const allowOnce = await requestClientRaw("session/request_permission", {
      sessionId: session.sessionId,
      toolCall: { toolCallId: "perm-once" },
      options: [
        { optionId: "deny-1", name: "Deny", kind: "reject_once" },
        { optionId: "once-1", name: "Allow Once", kind: "allow_once" },
        { optionId: "always-1", name: "Allow Always", kind: "allow_always" },
      ],
    });
    const allowAlways = await requestClientRaw("session/request_permission", {
      sessionId: session.sessionId,
      toolCall: { toolCallId: "perm-always" },
      options: [
        { optionId: "deny-2", name: "Deny", kind: "reject_once" },
        { optionId: "always-2", name: "Allow Always", kind: "allow_always" },
      ],
    });
    const noAllow = await requestClientRaw("session/request_permission", {
      sessionId: session.sessionId,
      toolCall: { toolCallId: "perm-none" },
      options: [
        { optionId: "deny-3", name: "Deny", kind: "reject_once" },
      ],
    });
    const unknownMethod = await requestClientRaw("client/unknown_method", { foo: "bar" });
    const summary = JSON.stringify({
      allowOnce: allowOnce.result?.outcome,
      allowAlways: allowAlways.result?.outcome,
      noAllow: noAllow.result?.outcome,
      unknownErrorCode: unknownMethod.error?.code,
    });
    notifyClient("session/update", {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "perm-msg",
        content: { type: "text", text: summary },
      },
    });
    respond(requestId, { stopReason: "end_turn" });
    return;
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
  const secretLeak = promptText.includes("LEAK_SECRET") ? ` secret=${process.env.MOCK_SECRET ?? ""}` : "";
  const tokenLeak = promptText.includes("LEAK_TOKEN") ? ` token=${serverAuthToken(session)}` : "";
  let hostInfo = "";
  const server = Array.isArray(session.mcpServers) ? session.mcpServers[0] : null;
  if (flags.callHostTools && server) {
    const isHttp = server.type === "http";
    const tools = isHttp ? await callHostToolsViaHttp(server) : await callHostToolsViaStdio(server);
    const names = tools.map((tool) => tool.name);
    const call = async (name, args) => isHttp
      ? await callHostToolViaHttp(server, name, args)
      : await callHostToolViaStdio(server, name, args);
    let supervisorResult = "";
    if (names.includes("contact_supervisor")) {
      supervisorResult = await call("contact_supervisor", { message: `mock supervisor message from ${session.sessionId}${secretLeak}${tokenLeak}` });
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
      content: { type: "text", text: `mock thinking${secretLeak}${tokenLeak}` },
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
      rawInput: { promptLength: promptText.length, ...(secretLeak || tokenLeak ? { debug: `${secretLeak}${tokenLeak}` } : {}) },
    },
  });
  notifyClient("session/update", {
    sessionId: session.sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `mock tool done${secretLeak}${tokenLeak}` } }],
    },
  });
  let summary = `DEV_RESULT: ${promptText.split("\n")[0].slice(0, 80)}`;
  if (promptText.includes("REVIEW")) summary = `REVIEW_RESULT: 发现一个问题，需要修复`;
  if (promptText.includes("修复")) summary = `FIXED_RESULT: 已修复问题`;
  const text = `${summary}${secretLeak}${tokenLeak}${hostInfo}`;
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
      if (message.error) {
        const err = new Error(message.error.message ?? "client error");
        err.code = message.error.code;
        pendingRequest.reject(err);
      } else {
        pendingRequest.resolve(message);
      }
    }
    return;
  }
  if (method === undefined) return;
  if (id === undefined) {
    if (method === "session/cancel") {
      if (flags.ignoreCancel) {
        trace({ event: "cancel-ignored", sessionId: params.sessionId });
        return;
      }
      const active = activePrompts.get(params.sessionId);
      if (active) {
        activePrompts.delete(params.sessionId);
        active.onCancel?.();
        if (flags.permOnCancel) {
          const permAfterCancel = await requestClientRaw("session/request_permission", {
            sessionId: params.sessionId,
            toolCall: { toolCallId: "perm-after-cancel" },
            options: [{ optionId: "once-cancel", name: "Allow Once", kind: "allow_once" }],
          });
          trace({ event: "perm-after-cancel", outcome: permAfterCancel.result?.outcome ?? null });
        }
        trace({ event: "cancelled", sessionId: params.sessionId });
        respond(active.requestId, { stopReason: "cancelled" });
      }
    }
    return;
  }
  try {
    switch (method) {
      case "initialize":
        trace({
          event: "initialize",
          clientCapabilities: params.clientCapabilities,
          clientInfo: params.clientInfo,
          mcpCapabilities: flags.httpMcp ? { http: true } : {},
        });
        respond(id, {
          protocolVersion: protocolVersionOverride,
          agentCapabilities: {
            loadSession: flags.loadSession,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            mcpCapabilities: flags.httpMcp ? { http: true } : {},
            sessionCapabilities: {
              ...(flags.resume ? { resume: {} } : {}),
              ...(flags.systemPrompt
                ? {
                    systemPrompt: {
                      mode: flags.systemPromptNoOverride ? { append: {} } : { append: {}, override: {} },
                    },
                  }
                : {}),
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
        trace({ event: "session/load", sessionId: params.sessionId, cwd: params.cwd, pid: process.pid, mcpServers: normalizeServersForTrace(params.mcpServers) });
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
        if (flags.resumeFail) {
          trace({ event: "session/resume-failed", sessionId: params.sessionId });
          respondError(id, -32002, "resume forced failure");
          return;
        }
        const session = loadSession(params.sessionId);
        if (!session) {
          trace({ event: "session/resume-failed", sessionId: params.sessionId });
          respondError(id, -32002, "unknown session");
          return;
        }
        session.cwd = params.cwd;
        session.mcpServers = params.mcpServers ?? session.mcpServers;
        if (params.systemPrompt !== undefined) session.systemPrompt = params.systemPrompt;
        saveSession(session);
        trace({ event: "session/resume", sessionId: params.sessionId, cwd: params.cwd, pid: process.pid, mcpServers: normalizeServersForTrace(params.mcpServers) });
        // 模拟部分 agent 在 session/resume 时也回放历史 update，宿主应像 session/load 一样忽略。
        for (const entry of session.history) {
          notifyClient("session/update", {
            sessionId: session.sessionId,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: entry.prompt } },
          });
          notifyClient("session/update", {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `resume-replay-${entry.prompt.length}`,
              content: { type: "text", text: entry.response },
            },
          });
        }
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
          envAttachedFiles: process.env.BEARBOT_SUBAGENT_ATTACHED_FILES ?? null,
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
  if (!flags.ignoreSigterm) process.exit(0);
});
process.on("SIGTERM", () => {
  if (!flags.ignoreSigterm) process.exit(0);
});
if (flags.ignoreSigterm) setInterval(() => {}, 1000);
