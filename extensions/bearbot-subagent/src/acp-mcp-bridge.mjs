#!/usr/bin/env node
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import readline from "node:readline";

const url = process.env.BEARBOT_ACP_MCP_URL ?? "";
const token = process.env.BEARBOT_ACP_MCP_TOKEN ?? "";

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const forwardToHost = (payload) => new Promise((resolve, reject) => {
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
      if (status === 202 || status === 204) {
        resolve(null);
        return;
      }
      if (status < 200 || status >= 300) {
        reject(new Error(`host bridge HTTP ${status}`));
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8").trim();
      resolve(body === "" ? null : body);
    });
  });
  // 不设置默认 5 分钟超时：宿主工具可能运行很久，生命周期由 ACP 运行超时与取消控制。
  req.setTimeout(0);
  req.on("error", reject);
  req.end(payload);
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message === null || typeof message !== "object") return;
  void forwardToHost(trimmed)
    .then((responseText) => {
      if (responseText !== null) process.stdout.write(`${responseText}\n`);
    })
    .catch((error) => {
      if (message.id !== undefined) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
        return;
      }
      try {
        process.stderr.write(`bearbot-host bridge error: ${error instanceof Error ? error.message : String(error)}\n`);
      } catch {
        // ignore
      }
    });
});
