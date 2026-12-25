#!/usr/bin/env node
/**
 * 供 bearbot-workflow 集成测试使用的轻量真实 ACP v1 stdio 外部进程。
 * 依据收到的 prompt 指令执行真实 JSON-RPC 2.0 交互（支持 plan / work / fail / slow / resume / steer / MCP HTTP host tool call）。
 */
import { createInterface } from "node:readline";

let sessionSeq = 0;
const sessions = new Map();
const pendingTimers = new Map();

const send = (msg) => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

const mcpHeaders = (server) => {
  const headers = { "content-type": "application/json", accept: "application/json" };
  for (const entry of Array.isArray(server?.headers) ? server.headers : []) {
    if (typeof entry?.name === "string" && typeof entry?.value === "string") headers[entry.name] = entry.value;
  }
  return headers;
};

const mcpRpc = async (server, id, method, params) => {
  const res = await fetch(server.url, {
    method: "POST",
    headers: mcpHeaders(server),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
  const payload = await res.json();
  if (payload.error) throw new Error(payload.error.message ?? "MCP error");
  return payload.result;
};

const invokeHostTool = async (mcpServers, toolName, toolArgs = {}) => {
  const server = Array.isArray(mcpServers) ? mcpServers.find((s) => s && s.type === "http" && typeof s.url === "string") : null;
  if (!server) throw new Error("no HTTP MCP server declared");
  await mcpRpc(server, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "workflow-test-acp", version: "1.0.0" },
  });
  await fetch(server.url, {
    method: "POST",
    headers: mcpHeaders(server),
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
  });
  const listed = await mcpRpc(server, 2, "tools/list", {});
  const names = (Array.isArray(listed?.tools) ? listed.tools : []).map((t) => t.name);
  if (!names.includes(toolName)) {
    throw new Error(`tool ${toolName} not in tools/list: [${names.join(",")}]`);
  }
  const called = await mcpRpc(server, 3, "tools/call", { name: toolName, arguments: toolArgs });
  const text = Array.isArray(called?.content)
    ? called.content.map((p) => (p?.type === "text" ? p.text : "")).join("")
    : "";
  return { names, text, isError: called?.isError === true };
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "workflow-test-acp", version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    sessionSeq += 1;
    const sessionId = `acp-wf-${process.pid}-${sessionSeq}`;
    sessions.set(sessionId, { turns: 0, history: [], mcpServers: params?.mcpServers ?? [] });
    send({ jsonrpc: "2.0", id, result: { sessionId } });
    return;
  }

  if (method === "session/resume" || method === "session/load") {
    const sessionId = params?.sessionId || `acp-wf-${process.pid}-resumed`;
    const existing = sessions.get(sessionId);
    if (!existing) {
      sessions.set(sessionId, { turns: 1, history: [], mcpServers: params?.mcpServers ?? [] });
    } else if (params?.mcpServers) {
      existing.mcpServers = params.mcpServers;
    }
    send({ jsonrpc: "2.0", id, result: { sessionId } });
    return;
  }

  if (method === "session/cancel") {
    const sid = params?.sessionId;
    const active = pendingTimers.get(sid);
    if (active) {
      clearTimeout(active.timer);
      pendingTimers.delete(sid);
      send({ jsonrpc: "2.0", id: active.reqId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (method === "session/prompt") {
    const sid = params?.sessionId;
    const text = (params?.prompt ?? [])
      .map((block) => (block && typeof block.text === "string" ? block.text : ""))
      .join("\n");
    const state = sessions.get(sid) ?? { turns: 0, history: [], mcpServers: [] };
    state.turns += 1;
    state.history.push(text);
    sessions.set(sid, state);

    const emitText = (content) => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: content },
          },
        },
      });
    };

    const delayMatch = text.match(/\[DELAY:(\d+)\]/);
    const delayMs = delayMatch ? Number(delayMatch[1]) : 15;

    const finishPrompt = async () => {
      pendingTimers.delete(sid);
      if (text.includes("[FAIL_ONCE]") && !text.includes("<subagent-resume")) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "模拟首轮失败，需恢复继续" },
        });
        return;
      }
      if (text.includes("[ALWAYS_FAIL]")) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "模拟持续失败" },
        });
        return;
      }
      const callToolMatch = text.match(/\[CALL_TOOL:([A-Za-z0-9_:-]+)(?::(\{[\s\S]*?\}))?\]/);
      if (callToolMatch) {
        try {
          const toolArgs = callToolMatch[2] ? JSON.parse(callToolMatch[2]) : {};
          const outcome = await invokeHostTool(state.mcpServers, callToolMatch[1], toolArgs);
          emitText(JSON.stringify({ listed: outcome.names, tool: callToolMatch[1], result: outcome.text, isError: outcome.isError }));
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        } catch (err) {
          send({ jsonrpc: "2.0", id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
        }
        return;
      }
      if (text.includes("<subagent-steer")) {
        const steerBody = text.match(/<subagent-steer[^>]*>\n([\s\S]*?)\n<\/subagent-steer>/)?.[1] ?? "";
        emitText(`STEERED:${steerBody.trim()}`);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      if (text.includes("[PLAN:")) {
        const match = text.match(/\[PLAN:([^\]]+)\]/);
        const items = (match ? match[1] : "a,b").split(",").map((s) => s.trim()).filter(Boolean);
        emitText(`\`\`\`json\n${JSON.stringify({ items })}\n\`\`\``);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      if (text.includes("<subagent-resume")) {
        emitText(`RESUMED_OK:${state.turns}`);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      const echoMatch = text.match(/\[ECHO:([^\]]+)\]/);
      emitText(echoMatch ? `DONE:${echoMatch[1]}` : `OK:${state.turns}`);
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    };

    const timer = setTimeout(() => { void finishPrompt(); }, delayMs);
    pendingTimers.set(sid, { timer, reqId: id });
    if (text.includes("[SIGNAL_MEMORY_READY]")) {
      void invokeHostTool(state.mcpServers, "workflow_memory_write", { mode: "replace", content: "prompt-ready" });
    }
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `未知方法：${method}` } });
  }
});
