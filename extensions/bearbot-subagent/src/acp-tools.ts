import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { CONTACT_SUPERVISOR_TOOL, type SubagentDefinition } from "./definitions.ts";
import type { AcpMcpServerDeclaration } from "./acp.ts";

const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL("./acp-mcp-bridge.mjs", import.meta.url));
export const HOST_SERVER_NAME = "bearbot-host";
export const HOST_MCP_HTTP_PATH = "/mcp";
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
  /** 执行宿主扩展/MCP 工具前的权限检查钩子（member 子代理接入 classifier）。 */
  beforeHostToolCall?: (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ block?: boolean; reason?: string } | undefined>;
}

export interface AcpMcpServerSelectionOptions {
  /** ACP agent 是否声明 mcpCapabilities.http；未声明时按规范回退到所有 agent 必须支持的 stdio。 */
  supportsHttp: boolean;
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
          if (callbacks.beforeHostToolCall) {
            const verdict = await callbacks.beforeHostToolCall(parent.name, args, signal);
            if (verdict?.block) {
              return toolError(verdict.reason ?? `classifier 拒绝了工具调用 ${parent.name}`);
            }
          }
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

type SendJson = (status: number, body: unknown, headers?: Record<string, string>) => void;
type SendEmpty = (status: number, headers?: Record<string, string>) => void;

interface RegisteredAcpRoute {
  token: string;
  signal: AbortSignal;
  handle: (req: IncomingMessage, res: ServerResponse, signal: AbortSignal, send: SendJson, sendEmpty: SendEmpty) => Promise<void>;
}

/**
 * 进程内共享的本地回环 ACP 宿主 MCP HTTP 服务器：
 * 多个并发 ACP 子代理复用同一个 127.0.0.1 端口，按 URL 路径 `/mcp/<runId>` 与每次运行独立的 Bearer token 路由并隔离工具集；
 * 当所有注册的子代理都停止后自动关闭监听端口。
 */
class SharedAcpMcpServer {
  private server: Server | null = null;
  private localPort = 0;
  private starting: Promise<number> | null = null;
  private closing: Promise<void> | null = null;
  private readonly routes = new Map<string, RegisteredAcpRoute>();

  async register(routePath: string, route: RegisteredAcpRoute): Promise<number> {
    while (this.closing) {
      await this.closing;
    }
    if (this.routes.has(routePath)) {
      throw new Error(`ACP 宿主 MCP 路由已注册：${routePath}`);
    }
    this.routes.set(routePath, route);
    try {
      return await this.ensureStarted();
    } catch (error) {
      this.routes.delete(routePath);
      throw error;
    }
  }

  async unregister(routePath: string): Promise<void> {
    this.routes.delete(routePath);
    if (this.routes.size > 0) return;
    if (this.starting) {
      try { await this.starting; } catch { /* ignore */ }
    }
    if (this.routes.size > 0 || !this.server) return;
    const server = this.server;
    this.server = null;
    this.localPort = 0;
    const closePromise = (async (): Promise<void> => {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise<void>((resolveClose) => {
        try {
          server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    })();
    this.closing = closePromise;
    try {
      await closePromise;
    } finally {
      if (this.closing === closePromise) this.closing = null;
    }
  }

  private async ensureStarted(): Promise<number> {
    if (this.server && this.localPort > 0) return this.localPort;
    if (this.starting) return await this.starting;
    const startPromise = (async (): Promise<number> => {
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch((error: unknown) => {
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
      return this.localPort;
    })();
    this.starting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.starting === startPromise) this.starting = null;
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send: SendJson = (status, body, headers = {}) => {
      if (res.writableEnded) return;
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        ...headers,
      });
      res.end(payload);
    };
    const sendEmpty: SendEmpty = (status, headers = {}) => {
      if (res.writableEnded) return;
      res.writeHead(status, headers);
      res.end();
    };
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const route = this.routes.get(path);
    if (!route) {
      sendEmpty(404);
      return;
    }
    if (!authorizationMatches(req.headers.authorization, route.token)) {
      send(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } });
      return;
    }
    await route.handle(req, res, route.signal, send, sendEmpty);
  }
}

const sharedAcpMcpServer = new SharedAcpMcpServer();

export class AcpHostToolset {
  readonly serverName = HOST_SERVER_NAME;
  private readonly tools: AcpHostTool[];
  private readonly routePath: string;
  private abortController: AbortController | null = null;
  private token = "";
  private localPort = 0;
  private started = false;

  constructor(tools: AcpHostTool[], private readonly runId: string) {
    const trimmedRunId = runId.trim();
    if (trimmedRunId === "") throw new Error("ACP 宿主 MCP 工具集需要非空 runId");
    this.tools = tools;
    this.routePath = `${HOST_MCP_HTTP_PATH}/${encodeURIComponent(trimmedRunId)}`;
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
   * 在共享本地回环 HTTP 服务上注册本次运行的 `/mcp/<runId>` 端点（按需启动服务），
   * 供 HTTP 能力 agent 与 stdio bridge 共用。
   */
  async start(): Promise<{ port: number; close: () => void }> {
    if (this.started) throw new Error("ACP 宿主 MCP 服务已经启动");
    const token = randomBytes(24).toString("hex");
    const signalController = new AbortController();
    const port = await sharedAcpMcpServer.register(this.routePath, {
      token,
      signal: signalController.signal,
      handle: (req, res, signal, send, sendEmpty) => this.handleMcpHttpRequest(req, res, signal, send, sendEmpty),
    });
    this.token = token;
    this.abortController = signalController;
    this.localPort = port;
    this.started = true;
    const close = (): void => {
      void this.stop();
    };
    return { port: this.localPort, close };
  }

  private loopbackBase(): string {
    if (this.localPort <= 0) {
      throw new Error("ACP 宿主 MCP 服务尚未启动");
    }
    return `http://127.0.0.1:${this.localPort}`;
  }

  /** 按 ACP v1 规范与 agent 能力生成 session/new·load·resume 的 mcpServers 声明。 */
  mcpServers(options: AcpMcpServerSelectionOptions): AcpMcpServerDeclaration[] {
    const base = this.loopbackBase();
    const url = `${base}${this.routePath}`;
    if (options.supportsHttp) {
      return [{
        type: "http",
        name: HOST_SERVER_NAME,
        url,
        headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
      }];
    }
    const env = [
      { name: "BEARBOT_ACP_MCP_URL", value: url },
      { name: "BEARBOT_ACP_MCP_TOKEN", value: this.token },
    ];
    return [{
      name: HOST_SERVER_NAME,
      command: process.execPath,
      args: [BRIDGE_SCRIPT_PATH],
      env,
    }];
  }

  private async readJsonBody(req: IncomingMessage, res: ServerResponse, send: SendJson): Promise<{ ok: true; value: unknown } | { ok: false }> {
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

  private async handleMcpHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
    send: SendJson,
    sendEmpty: SendEmpty,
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
    if (!this.started) return;
    this.started = false;
    this.localPort = 0;
    this.abortController?.abort();
    this.abortController = null;
    await sharedAcpMcpServer.unregister(this.routePath);
  }
}
