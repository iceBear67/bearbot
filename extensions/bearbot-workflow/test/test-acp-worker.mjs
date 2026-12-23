#!/usr/bin/env node
/**
 * 供 bearbot-workflow 集成测试使用的轻量真实 ACP v1 stdio 外部进程。
 * 依据收到的 prompt 指令执行真实 JSON-RPC 2.0 交互（支持 plan / work / fail / slow / resume）。
 */
import { createInterface } from "node:readline";

let sessionSeq = 0;
const sessions = new Map();
const pendingTimers = new Map();

const send = (msg) => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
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
          mcpCapabilities: { http: false },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    sessionSeq += 1;
    const sessionId = `acp-wf-${process.pid}-${sessionSeq}`;
    sessions.set(sessionId, { turns: 0, history: [] });
    send({ jsonrpc: "2.0", id, result: { sessionId } });
    return;
  }

  if (method === "session/resume" || method === "session/load") {
    const sessionId = params?.sessionId || `acp-wf-${process.pid}-resumed`;
    if (!sessions.has(sessionId)) sessions.set(sessionId, { turns: 1, history: [] });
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
    const state = sessions.get(sid) ?? { turns: 0, history: [] };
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

    const finishPrompt = () => {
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

    const timer = setTimeout(finishPrompt, delayMs);
    pendingTimers.set(sid, { timer, reqId: id });
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `未知方法：${method}` } });
  }
});
