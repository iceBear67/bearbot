#!/usr/bin/env node
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import readline from "node:readline";

const url = process.env.BEARBOT_ACP_MCP_URL ?? "";
const token = process.env.BEARBOT_ACP_MCP_TOKEN ?? "";

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const callHost = (method, params) => new Promise((resolve, reject) => {
  if (url === "" || token === "") {
    reject(new Error("missing bridge env"));
    return;
  }
  let target;
  try {
    target = new URL(url);
  } catch (error) {
    reject(error);
    return;
  }
  const payload = JSON.stringify({ method, params });
  const requester = target.protocol === "https:" ? httpsRequest : httpRequest;
  const req = requester(target, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
      authorization: `Bearer ${token}`,
    },
  }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    res.on("error", reject);
    res.on("end", () => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        reject(new Error(`host bridge HTTP ${status}`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
  });
  // 不设置默认 5 分钟超时：宿主工具可能运行很久，生命周期由 ACP 运行超时与取消控制。
  req.setTimeout(0);
  req.on("error", reject);
  req.end(payload);
});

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
