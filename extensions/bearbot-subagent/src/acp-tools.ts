import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { CONTACT_SUPERVISOR_TOOL, type SubagentDefinition } from "./definitions.ts";
import { AcpRpcError } from "./acp.ts";

const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL("./acp-mcp-bridge.mjs", import.meta.url));
const HOST_SERVER_NAME = "bearbot-host";
const MAX_BRIDGE_BODY_BYTES = 4 * 1024 * 1024;

export interface McpContent {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpError {
  code: number;
  message: string;
  data?: unknown;
}

export interface AcpHostTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<McpToolResult>;
}

export interface AcpHostToolCallbacks {
  /** contact_supervisor 的实现：向父会话发一条非阻塞消息。 */
  contactSupervisor?: (message: string) => Promise<void> | void;
}

const toolError = (message: string): McpToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

function toInputSchema(parameters: unknown): Record<string, unknown> {
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
    return { type: "object", properties: {} };
  }
  const schema = parameters as Record<string, unknown>;
  return { type: "object", ...schema };
}

function extractResultContent(result: unknown): McpContent[] {
  if (typeof result === "string") return [{ type: "text", text: result }];
  if (typeof result !== "object" || result === null) return [];
  const record = result as { content?: unknown; structuredContent?: unknown; details?: unknown };
  const content: McpContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (typeof part !== "object" || part === null) continue;
      const block = part as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
      if (block.type === "text" && typeof block.text === "string") {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
        content.push({ type: "image", data: block.data, mimeType: block.mimeType });
      }
    }
  }
  if (content.length === 0) {
    const extra = record.structuredContent ?? record.details;
    if (extra !== undefined) {
      try {
        content.push({ type: "text", text: JSON.stringify(extra) });
      } catch {
        // 忽略不能序列化的 details，让调用方至少拿到空结果。
      }
    }
  }
  return content;
}

export function createAcpHostTools(
  def: SubagentDefinition,
  parentTools: ExtensionToolContext["tools"],
  allowedToolNames: readonly string[],
  callbacks: AcpHostToolCallbacks = {},
): AcpHostTool[] {
  const byName = new Map(parentTools.map((tool) => [tool.name, tool]));
  const tools: AcpHostTool[] = [];
  for (const name of allowedToolNames) {
    if (name === CONTACT_SUPERVISOR_TOOL) {
      tools.push({
        name: CONTACT_SUPERVISOR_TOOL,
        description: "向父会话（主管）发送一条消息或问题。调用非阻塞，消息会通过普通回合交给父会话，调用立即返回。",
        inputSchema: {
          type: "object",
          properties: {
            message: { type: "string", description: "发送给父会话的消息正文" },
          },
          required: ["message"],
          additionalProperties: false,
        },
        async execute(args) {
          const message = typeof args.message === "string" ? args.message.trim() : "";
          if (message === "") return toolError("contact_supervisor 需要非空 message");
          if (!callbacks.contactSupervisor) return toolError("当前 ACP 子代理没有可用的父会话通知通道");
          try {
            await callbacks.contactSupervisor(message);
            return { content: [{ type: "text", text: "消息已发送给父会话（非阻塞）" }] };
          } catch (error) {
            return toolError(`发送给父会话失败：${error instanceof Error ? error.message : String(error)}`);
          }
        },
      });
      continue;
    }
    const parent = byName.get(name);
    if (!parent) continue;
    tools.push({
      name: parent.name,
      description: parent.description,
      inputSchema: toInputSchema(parent.parameters),
      async execute(args, signal) {
        try {
          const result = await parent.execute(
            `acp-${def.name}-${name}-${randomBytes(4).toString("hex")}`,
            args as never,
            signal,
            undefined,
          );
          const content = extractResultContent(result);
          const isError = typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;
          return {
            content: content.length > 0 ? content : [{ type: "text", text: "" }],
            ...(isError ? { isError: true } : {}),
          };
        } catch (error) {
          if (signal.aborted) return toolError("工具调用已中止");
          return toolError(`工具执行失败：${error instanceof Error ? error.message : String(error)}`);
        }
      },
    });
  }
  return tools;
}

export class AcpHostToolset {
  readonly serverName = HOST_SERVER_NAME;
  readonly serverId: string;
  private readonly tools: AcpHostTool[];
  private bridgeServer: Server | null = null;
  private bridgeClose: (() => void) | null = null;

  constructor(tools: AcpHostTool[], private readonly runId: string) {
    this.tools = tools;
    this.serverId = `bearbot-host:${randomBytes(6).toString("hex")}`;
  }

  descriptors(): McpToolDescriptor[] {
    return this.tools.map((tool) => ({
      name: tool.name,
      title: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }

  toolNames(): string[] {
    return this.tools.map((tool) => tool.name);
  }

  private findTool(name: string): AcpHostTool | undefined {
    return this.tools.find((tool) => tool.name === name);
  }

  private async executeTool(name: string, rawArgs: unknown, signal: AbortSignal): Promise<{ result?: McpToolResult; error?: McpError }> {
    const tool = this.findTool(name);
    if (!tool) return { error: { code: -32602, message: `未知宿主工具：${name}` } };
    const args = typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
      ? rawArgs as Record<string, unknown>
      : {};
    try {
      return { result: await tool.execute(args, signal) };
    } catch (error) {
      return { result: toolError(`工具执行失败：${error instanceof Error ? error.message : String(error)}`) };
    }
  }

  private async handleMcpMethod(
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<{ result?: unknown; error?: McpError }> {
    const p = typeof params === "object" && params !== null ? params as Record<string, unknown> : {};
    switch (method) {
      case "tools/list":
        return { result: { tools: this.descriptors() } };
      case "tools/call": {
        const name = typeof p.name === "string" ? p.name : "";
        if (name === "") return { error: { code: -32602, message: "tools/call 需要 name" } };
        const outcome = await this.executeTool(name, p.arguments, signal);
        if (outcome.error) return { error: outcome.error };
        return { result: outcome.result };
      }
      case "server/discover":
        return { result: { supportedVersions: ["2026-07-28"], serverInfo: { name: HOST_SERVER_NAME, version: "1.0.0" } } };
      case "ping":
        return { result: {} };
      default:
        return { error: { code: -32601, message: `不支持的 MCP 方法：${method}` } };
    }
  }

  /** 处理 agent 经 ACP `mcp/message` 发来的宿主工具调用（MCP-over-ACP 草案）。 */
  async handleAcpMcpMessage(params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const serverId = typeof params.serverId === "string" ? params.serverId : "";
    if (serverId !== this.serverId) throw new AcpRpcError(-33001, "宿主 MCP 服务器未注册");
    const method = typeof params.method === "string" ? params.method : "";
    if (method === "") throw new AcpRpcError(-32602, "mcp/message 需要 method");
    const outcome = await this.handleMcpMethod(method, params.params, signal);
    if (outcome.error) return { error: outcome.error };
    const inner = typeof outcome.result === "object" && outcome.result !== null ? outcome.result as Record<string, unknown> : {};
    return { result: { resultType: "complete", ...inner } };
  }

  /** 启动本地回环 HTTP 服务并生成 stdio MCP bridge 声明，供只支持 stdio MCP 的 ACP agent 使用。 */
  async startStdioBridge(): Promise<{ declaration: Record<string, unknown>; close: () => void }> {
    if (this.bridgeServer) throw new Error("ACP 宿主 MCP stdio bridge 已经启动");
    const token = randomBytes(24).toString("hex");
    const signalController = new AbortController();
    const server = createServer((req, res) => {
      void this.handleBridgeRequest(req, res, token, signalController.signal);
    });
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    await new Promise<void>((resolveListening, rejectListening) => {
      server.once("error", rejectListening);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectListening);
        resolveListening();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("无法取得 ACP 宿主 MCP bridge 监听地址");
    }
    this.bridgeServer = server;
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      signalController.abort();
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      server.close();
      this.bridgeServer = null;
      this.bridgeClose = null;
    };
    this.bridgeClose = close;
    const url = `http://127.0.0.1:${address.port}/rpc`;
    return {
      declaration: {
        name: HOST_SERVER_NAME,
        command: process.execPath,
        args: [BRIDGE_SCRIPT_PATH],
        env: [
          { name: "BEARBOT_ACP_MCP_URL", value: url },
          { name: "BEARBOT_ACP_MCP_TOKEN", value: token },
        ],
      },
      close,
    };
  }

  private async handleBridgeRequest(req: IncomingMessage, res: ServerResponse, token: string, signal: AbortSignal): Promise<void> {
    const send = (status: number, body: unknown): void => {
      if (res.writableEnded) return;
      const payload = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
    };
    if (req.method !== "POST" || req.url !== "/rpc") {
      send(405, { error: { code: -32600, message: "Method not allowed" } });
      return;
    }
    const auth = req.headers.authorization ?? "";
    const expected = `Bearer ${token}`;
    if (auth.length !== expected.length || !timingSafeEqual(Buffer.from(auth), Buffer.from(expected))) {
      send(403, { error: { code: -32600, message: "Forbidden" } });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_BRIDGE_BODY_BYTES) {
          send(413, { error: { code: -32600, message: "Payload too large" } });
          return;
        }
        chunks.push(buf);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: unknown; params?: unknown };
      const method = typeof body.method === "string" ? body.method : "";
      if (method === "") {
        send(400, { error: { code: -32600, message: "缺少 method" } });
        return;
      }
      const outcome = await this.handleMcpMethod(method, body.params, signal);
      send(200, outcome);
    } catch (error) {
      send(500, { error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  async stop(): Promise<void> {
    this.bridgeClose?.();
  }
}
