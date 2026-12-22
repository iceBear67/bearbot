#!/usr/bin/env node
import readline from "node:readline";

const url = process.env.BEARBOT_ACP_MCP_URL ?? "";
const token = process.env.BEARBOT_ACP_MCP_TOKEN ?? "";

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const callHost = async (method, params) => {
  if (url === "" || token === "") throw new Error("missing bridge env");
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ method, params }),
  });
  if (!res.ok) throw new Error(`host bridge HTTP ${res.status}`);
  return await res.json();
};

const handle = async (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== "object") return;
  const method = typeof message.method === "string" ? message.method : "";
  const id = message.id;
  if (id === undefined) return; // notification（notifications/initialized 等无需回复）
  if (method === "initialize") {
    const protocolVersion = typeof message.params?.protocolVersion === "string" && message.params.protocolVersion !== ""
      ? message.params.protocolVersion
      : "2024-11-05";
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "bearbot-host", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list" || method === "tools/call" || method === "server/discover") {
    try {
      const outcome = await callHost(method, message.params);
      if (outcome && outcome.error) {
        send({ jsonrpc: "2.0", id, error: outcome.error });
      } else {
        send({ jsonrpc: "2.0", id, result: outcome?.result ?? {} });
      }
    } catch (error) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  void handle(line).catch((error) => {
    try {
      process.stderr.write(`bearbot-host bridge error: ${error instanceof Error ? error.message : String(error)}\n`);
    } catch {
      // ignore
    }
  });
});
