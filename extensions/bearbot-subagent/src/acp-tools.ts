import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { CONTACT_SUPERVISOR_TOOL, type SubagentDefinition } from "./definitions.ts";
import type { AcpMcpServerDeclaration } from "./acp.ts";

const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL("./acp-mcp-bridge.mjs", import.meta.url));
const BRIDGE_SCRIPT_SOURCE = readFileSync(BRIDGE_SCRIPT_PATH, "utf8").replace(/^#![^\n]*\n/, "");
export const HOST_SERVER_NAME = "bearbot-host";
export const HOST_MCP_HTTP_PATH = "/mcp";
export const HOST_BRIDGE_RPC_PATH = "/rpc";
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

export interface AcpMcpServerSelectionOptions {
  /** ACP agent 是否声明 mcpCapabilities.http；未声明时按规范回退到所有 agent 必须支持的 stdio。 */
  supportsHttp: boolean;
  /** 外部命令是否经 ssh 在远端执行，需要通过 SSH 反向转发访问宿主回环服务。 */
  remote: boolean;
  /** remote 为 true 时 ssh 在远端监听的端口（映射到宿主本地端口）。 */
  remotePort?: number;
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

function authorizationMatches(header: string | string[] | undefined, token: string): boolean {
  const auth = Array.isArray(header) ? header[0] ?? "" : header ?? "";
  const expected = `Bearer ${token}`;
  const authBytes = Buffer.from(auth, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (authBytes.length !== expectedBytes.length) return false;
  try {
    return timingSafeEqual(authBytes, expectedBytes);
  } catch {
    return false;
  }
}

export class AcpHostToolset {
  readonly serverName = HOST_SERVER_NAME;
  private readonly tools: AcpHostTool[];
  private server: Server | null = null;
  private abortController: AbortController | null = null;
  private token = "";
  private localPort = 0;

  constructor(tools: AcpHostTool[], private readonly runId: string) {
    this.tools = tools;
  }

  get port(): number {
    return this.localPort;
  }

  /** 本次运行的宿主 MCP bearer token；仅供 runner 加入错误文本脱敏集合，不作为对外能力暴露。 */
  get authToken(): string {
    return this.token;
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
      case "initialize": {
        const requested = typeof p.protocolVersion === "string" && p.protocolVersion !== "" ? p.protocolVersion : "2025-06-18";
        return {
          result: {
            protocolVersion: requested,
            capabilities: { tools: {} },
            serverInfo: { name: HOST_SERVER_NAME, version: "1.0.0" },
          },
        };
      }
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
        return { result: { supportedVersions: ["2025-06-18", "2025-03-26", "2024-11-05"], serverInfo: { name: HOST_SERVER_NAME, version: "1.0.0" } } };
      case "ping":
        return { result: {} };
      default:
        return { error: { code: -32601, message: `不支持的 MCP 方法：${method}` } };
    }
  }

  /**
   * 启动本地回环 HTTP 服务：
   * - `/mcp`：标准 MCP Streamable HTTP JSON-RPC 端点，供声明 mcpCapabilities.http 的 agent 原生连接；
   * - `/rpc`：内部 JSON 端点，供本地或命令侧注入的 stdio bridge 转发工具调用。
   */
  async start(): Promise<{ port: number; close: () => void }> {
    if (this.server) throw new Error("ACP 宿主 MCP 服务已经启动");
    const token = randomBytes(24).toString("hex");
    this.token = token;
    const signalController = new AbortController();
    this.abortController = signalController;
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res, token, signalController.signal).catch((error: unknown) => {
        try {
          if (res.writableEnded) return;
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          });
          res.writeHead(500, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
          res.end(payload);
        } catch {
          // 响应已经无法写入时忽略。
        }
      });
    });
    // 回环 bridge 只在单次本地请求内通信，给出有界请求/头超时，避免异常客户端长时间占用连接。
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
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
      throw new Error("无法取得 ACP 宿主 MCP 服务监听地址");
    }
    this.server = server;
    this.localPort = address.port;
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      signalController.abort();
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      server.close();
      if (this.server === server) {
        this.server = null;
        this.localPort = 0;
      }
      if (this.abortController === signalController) this.abortController = null;
    };
    return { port: this.localPort, close };
  }

  private remoteLoopbackBase(options: AcpMcpServerSelectionOptions): string {
    const port = options.remote ? options.remotePort : this.localPort;
    if (!port || port <= 0) {
      throw new Error(options.remote ? "SSH 反向转发端口未配置，无法暴露宿主 MCP 服务" : "ACP 宿主 MCP 服务尚未启动");
    }
    return `http://127.0.0.1:${port}`;
  }

  /** 按 ACP v1 规范与 agent 能力生成 session/new·load·resume 的 mcpServers 声明。 */
  mcpServers(options: AcpMcpServerSelectionOptions): AcpMcpServerDeclaration[] {
    const base = this.remoteLoopbackBase(options);
    if (options.supportsHttp) {
      return [{
        type: "http",
        name: HOST_SERVER_NAME,
        url: `${base}${HOST_MCP_HTTP_PATH}`,
        headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
      }];
    }
    const env = [
      { name: "BEARBOT_ACP_MCP_URL", value: `${base}${HOST_BRIDGE_RPC_PATH}` },
      { name: "BEARBOT_ACP_MCP_TOKEN", value: this.token },
    ];
    if (options.remote) {
      // 远端主机看不到宿主的脚本路径与本机回环，改为命令侧注入可执行的 node MCP bridge，
      // 通过 SSH 反向转发访问宿主回环 HTTP 服务。
      return [{
        name: HOST_SERVER_NAME,
        command: "node",
        args: ["--input-type=module", "-e", BRIDGE_SCRIPT_SOURCE],
        env,
      }];
    }
    return [{
      name: HOST_SERVER_NAME,
      command: process.execPath,
      args: [BRIDGE_SCRIPT_PATH],
      env,
    }];
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse, token: string, signal: AbortSignal): Promise<void> {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      if (res.writableEnded) return;
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        ...headers,
      });
      res.end(payload);
    };
    const sendEmpty = (status: number, headers: Record<string, string> = {}): void => {
      if (res.writableEnded) return;
      res.writeHead(status, headers);
      res.end();
    };
    if (!authorizationMatches(req.headers.authorization, token)) {
      send(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } });
      return;
    }
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === HOST_MCP_HTTP_PATH) {
      await this.handleMcpHttpRequest(req, res, signal, send, sendEmpty);
      return;
    }
    if (path === HOST_BRIDGE_RPC_PATH) {
      await this.handleBridgeRpcRequest(req, res, signal, send);
      return;
    }
    sendEmpty(404);
  }

  private async readJsonBody(req: IncomingMessage, res: ServerResponse, send: (status: number, body: unknown) => void): Promise<{ ok: true; value: unknown } | { ok: false }> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BRIDGE_BODY_BYTES) {
        send(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Payload too large" } });
        req.destroy();
        return { ok: false };
      }
      chunks.push(buf);
    }
    try {
      return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
    } catch {
      send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } });
      return { ok: false };
    }
  }

  private async handleBridgeRpcRequest(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
    send: (status: number, body: unknown) => void,
  ): Promise<void> {
    if (req.method !== "POST") {
      send(405, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Method not allowed" } });
      return;
    }
    try {
      const parsed = await this.readJsonBody(req, res, send);
      if (!parsed.ok) return;
      const body = typeof parsed.value === "object" && parsed.value !== null ? parsed.value as { method?: unknown; params?: unknown } : {};
      const method = typeof body.method === "string" ? body.method : "";
      if (method === "") {
        send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "缺少 method" } });
        return;
      }
      const outcome = await this.handleMcpMethod(method, body.params, signal);
      send(200, outcome);
    } catch (error) {
      send(500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private async handleMcpHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
    send: (status: number, body: unknown, headers?: Record<string, string>) => void,
    sendEmpty: (status: number, headers?: Record<string, string>) => void,
  ): Promise<void> {
    if (req.method === "DELETE") {
      sendEmpty(204);
      return;
    }
    if (req.method !== "POST") {
      sendEmpty(405, { allow: "POST, DELETE" });
      return;
    }
    try {
      const parsed = await this.readJsonBody(req, res, send);
      if (!parsed.ok) return;
      const message = parsed.value;
      if (typeof message !== "object" || message === null || Array.isArray(message)) {
        send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        return;
      }
      const body = message as Record<string, unknown>;
      const method = typeof body.method === "string" ? body.method : "";
      if (method === "") {
        send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "缺少 method" } });
        return;
      }
      const hasId = Object.prototype.hasOwnProperty.call(body, "id") && body.id !== undefined;
      if (!hasId) {
        // notifications/initialized 等通知无需响应，按 MCP Streamable HTTP 返回 202。
        sendEmpty(202);
        return;
      }
      const id = body.id;
      if (method === "notifications/initialized") {
        sendEmpty(202);
        return;
      }
      const outcome = await this.handleMcpMethod(method, body.params, signal);
      if (outcome.error) {
        send(200, { jsonrpc: "2.0", id, error: outcome.error });
        return;
      }
      send(200, { jsonrpc: "2.0", id, result: outcome.result ?? {} });
    } catch (error) {
      send(500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.abortController?.abort();
    this.abortController = null;
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise<void>((resolveClose) => {
      try {
        server.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
    if (this.server === server) {
      this.server = null;
      this.localPort = 0;
    }
  }
}
