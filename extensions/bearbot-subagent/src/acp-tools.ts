import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../../shared/runtime-utils.ts";
import type { SubagentInjectedTool, SubagentInjectedToolMeta } from "../../shared/subagent-bridge.ts";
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
  contactSupervisor?: (message: string) => Promise<void> | void;
  beforeHostToolCall?: (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ block?: boolean; reason?: string } | undefined>;
  injectedTools?: readonly SubagentInjectedTool[];
  injectedToolMeta?: SubagentInjectedToolMeta;
  redactText?: (text: string) => string;
}

export interface AcpMcpServerSelectionOptions {
  supportsHttp: boolean;
}

const toolError = (message: string): McpToolResult => ({ content: [{ type: "text", text: message }], isError: true });

const toInputSchema = (parameters: unknown): Record<string, unknown> =>
  typeof parameters === "object" && parameters !== null && !Array.isArray(parameters)
    ? { type: "object", ...(parameters as Record<string, unknown>) }
    : { type: "object", properties: {} };

function extractResultContent(result: unknown): McpContent[] {
  if (typeof result === "string") return [{ type: "text", text: result }];
  if (typeof result !== "object" || result === null) return [];
  const record = result as { content?: unknown; structuredContent?: unknown; details?: unknown };
  const content: McpContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (typeof part !== "object" || part === null) continue;
      const b = part as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
      if (b.type === "text" && typeof b.text === "string") content.push({ type: "text", text: b.text });
      else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
        content.push({ type: "image", data: b.data, mimeType: b.mimeType });
      }
    }
  }
  if (content.length === 0) {
    const extra = record.structuredContent ?? record.details;
    if (extra !== undefined) {
      try { content.push({ type: "text", text: JSON.stringify(extra) }); } catch { /* ignore */ }
    }
  }
  return content;
}

const redactValue = (value: unknown, redact: (text: string) => string): unknown => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, redact));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactValue(v, redact);
    return out;
  }
  return value;
};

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
          properties: { message: { type: "string", description: "发送给父会话的消息正文" } },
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
            return toolError(`发送给父会话失败：${errorMessage(error)}`);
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
          const verdict = await callbacks.beforeHostToolCall?.(parent.name, args, signal);
          if (verdict?.block) return toolError(verdict.reason ?? `classifier 拒绝了工具调用 ${parent.name}`);
          const result = await parent.execute(`acp-${def.name}-${name}-${randomBytes(4).toString("hex")}`, args as never, signal, undefined);
          const content = extractResultContent(result);
          const isError = typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;
          return { content: content.length > 0 ? content : [{ type: "text", text: "" }], ...(isError ? { isError: true } : {}) };
        } catch (error) {
          return toolError(signal.aborted ? "工具调用已中止" : `工具执行失败：${errorMessage(error)}`);
        }
      },
    });
  }
  if (callbacks.injectedTools && callbacks.injectedTools.length > 0) {
    const seen = new Set(tools.map((t) => t.name));
    const meta = callbacks.injectedToolMeta ?? { runId: "", agent: def.name, phase: "" };
    const redact = callbacks.redactText;
    for (const injected of callbacks.injectedTools) {
      if (seen.has(injected.name)) continue;
      seen.add(injected.name);
      tools.push({
        name: injected.name,
        description: injected.description,
        inputSchema: toInputSchema(injected.parameters),
        async execute(args, signal) {
          try {
            const safeArgs = redact ? (redactValue(args, redact) as Record<string, unknown>) : args;
            const res = await injected.execute(safeArgs, signal, meta);
            const content: McpContent[] = res.content.length > 0 ? res.content : [{ type: "text", text: "" }];
            return { content, ...(res.isError ? { isError: true } : {}) };
          } catch (error) {
            return toolError(signal.aborted ? "工具调用已中止" : `工具执行失败：${errorMessage(error)}`);
          }
        },
      });
    }
  }
  return tools;
}

function authorizationMatches(header: string | string[] | undefined, token: string): boolean {
  const auth = Buffer.from(Array.isArray(header) ? header[0] ?? "" : header ?? "", "utf8");
  const expected = Buffer.from(`Bearer ${token}`, "utf8");
  return auth.length === expected.length && timingSafeEqual(auth, expected);
}

type SendJson = (status: number, body: unknown, headers?: Record<string, string>) => void;
type SendEmpty = (status: number, headers?: Record<string, string>) => void;

interface RegisteredAcpRoute {
  token: string;
  signal: AbortSignal;
  handle: (req: IncomingMessage, signal: AbortSignal, send: SendJson, sendEmpty: SendEmpty) => Promise<void>;
}

const sendJsonRes = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers });
  res.end(payload);
};

/** 进程内共享的本地回环 ACP 宿主 MCP HTTP 服务器：按 `/mcp/<runId>` 与独立 Bearer token 路由，无路由时自动关闭。 */
class SharedAcpMcpServer {
  private server: Server | null = null;
  private localPort = 0;
  private starting: Promise<number> | null = null;
  private closing: Promise<void> | null = null;
  private readonly routes = new Map<string, RegisteredAcpRoute>();

  async register(routePath: string, route: RegisteredAcpRoute): Promise<number> {
    while (this.closing) await this.closing;
    if (this.routes.has(routePath)) throw new Error(`ACP 宿主 MCP 路由已注册：${routePath}`);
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
    if (this.starting) try { await this.starting; } catch { /* ignore */ }
    if (this.routes.size > 0 || !this.server) return;
    const server = this.server;
    this.server = null;
    this.localPort = 0;
    const closePromise = (async (): Promise<void> => {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise<void>((resolveClose) => { try { server.close(() => resolveClose()); } catch { resolveClose(); } });
    })();
    this.closing = closePromise;
    try { await closePromise; } finally { if (this.closing === closePromise) this.closing = null; }
  }

  private async ensureStarted(): Promise<number> {
    if (this.server && this.localPort > 0) return this.localPort;
    if (this.starting) return await this.starting;
    const startPromise = (async (): Promise<number> => {
      const server = createServer((req, res) => {
        void this.dispatch(req, res).catch((error: unknown) => {
          try { sendJsonRes(res, 500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: errorMessage(error) } }); } catch { /* ignore */ }
        });
      });
      server.requestTimeout = 30_000;
      server.headersTimeout = 10_000;
      await new Promise<void>((resolveListening, rejectListening) => {
        server.once("error", rejectListening);
        server.listen(0, "127.0.0.1", () => { server.off("error", rejectListening); resolveListening(); });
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
    try { return await startPromise; } finally { if (this.starting === startPromise) this.starting = null; }
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send: SendJson = (status, body, headers) => sendJsonRes(res, status, body, headers);
    const sendEmpty: SendEmpty = (status, headers = {}) => { if (!res.writableEnded) { res.writeHead(status, headers); res.end(); } };
    const route = this.routes.get(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    if (!route) { sendEmpty(404); return; }
    if (!authorizationMatches(req.headers.authorization, route.token)) {
      send(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } });
      return;
    }
    await route.handle(req, route.signal, send, sendEmpty);
  }
}

const sharedAcpMcpServer = new SharedAcpMcpServer();

export class AcpHostToolset {
  readonly serverName = HOST_SERVER_NAME;
  private readonly routePath: string;
  private abortController: AbortController | null = null;
  private token = "";
  private localPort = 0;
  private started = false;

  constructor(private readonly tools: AcpHostTool[], runId: string) {
    const trimmed = runId.trim();
    if (trimmed === "") throw new Error("ACP 宿主 MCP 工具集需要非空 runId");
    this.routePath = `${HOST_MCP_HTTP_PATH}/${encodeURIComponent(trimmed)}`;
  }

  get port(): number { return this.localPort; }
  get authToken(): string { return this.token; }
  toolNames(): string[] { return this.tools.map((t) => t.name); }
  descriptors(): McpToolDescriptor[] {
    return this.tools.map(({ name, description, inputSchema }) => ({ name, title: name, description, inputSchema }));
  }

  private async handleMcpMethod(method: string, params: unknown, signal: AbortSignal): Promise<{ result?: unknown; error?: McpError }> {
    const p = typeof params === "object" && params !== null ? params as Record<string, unknown> : {};
    switch (method) {
      case "initialize":
        return {
          result: {
            protocolVersion: typeof p.protocolVersion === "string" && p.protocolVersion !== "" ? p.protocolVersion : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: HOST_SERVER_NAME, version: "1.0.0" },
          },
        };
      case "tools/list":
        return { result: { tools: this.descriptors() } };
      case "tools/call": {
        const name = typeof p.name === "string" ? p.name : "";
        if (name === "") return { error: { code: -32602, message: "tools/call 需要 name" } };
        const tool = this.tools.find((t) => t.name === name);
        if (!tool) return { error: { code: -32602, message: `未知宿主工具：${name}` } };
        const args = typeof p.arguments === "object" && p.arguments !== null && !Array.isArray(p.arguments)
          ? p.arguments as Record<string, unknown>
          : {};
        try {
          return { result: await tool.execute(args, signal) };
        } catch (error) {
          return { result: toolError(`工具执行失败：${errorMessage(error)}`) };
        }
      }
      case "server/discover":
        return { result: { supportedVersions: ["2025-06-18", "2025-03-26", "2024-11-05"], serverInfo: { name: HOST_SERVER_NAME, version: "1.0.0" } } };
      case "ping":
        return { result: {} };
      default:
        return { error: { code: -32601, message: `不支持的 MCP 方法：${method}` } };
    }
  }

  async start(): Promise<{ port: number; close: () => void }> {
    if (this.started) throw new Error("ACP 宿主 MCP 服务已经启动");
    const token = randomBytes(24).toString("hex");
    const signalController = new AbortController();
    const port = await sharedAcpMcpServer.register(this.routePath, {
      token,
      signal: signalController.signal,
      handle: (req, signal, send, sendEmpty) => this.handleHttpRequest(req, signal, send, sendEmpty),
    });
    this.token = token;
    this.abortController = signalController;
    this.localPort = port;
    this.started = true;
    return { port, close: () => { void this.stop(); } };
  }

  mcpServers(options: AcpMcpServerSelectionOptions): AcpMcpServerDeclaration[] {
    if (this.localPort <= 0) throw new Error("ACP 宿主 MCP 服务尚未启动");
    const url = `http://127.0.0.1:${this.localPort}${this.routePath}`;
    return options.supportsHttp
      ? [{ type: "http", name: HOST_SERVER_NAME, url, headers: [{ name: "Authorization", value: `Bearer ${this.token}` }] }]
      : [{
          name: HOST_SERVER_NAME,
          command: process.execPath,
          args: [BRIDGE_SCRIPT_PATH],
          env: [{ name: "BEARBOT_ACP_MCP_URL", value: url }, { name: "BEARBOT_ACP_MCP_TOKEN", value: this.token }],
        }];
  }

  private async handleHttpRequest(req: IncomingMessage, signal: AbortSignal, send: SendJson, sendEmpty: SendEmpty): Promise<void> {
    if (req.method === "DELETE") { sendEmpty(204); return; }
    if (req.method !== "POST") { sendEmpty(405, { allow: "POST, DELETE" }); return; }
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if ((total += buf.length) > MAX_BRIDGE_BODY_BYTES) {
          send(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Payload too large" } });
          req.destroy();
          return;
        }
        chunks.push(buf);
      }
      let message: unknown;
      try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }); return; }
      if (typeof message !== "object" || message === null || Array.isArray(message)) {
        send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        return;
      }
      const body = message as Record<string, unknown>;
      const method = typeof body.method === "string" ? body.method : "";
      if (method === "") { send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "缺少 method" } }); return; }
      const hasId = Object.prototype.hasOwnProperty.call(body, "id") && body.id !== undefined;
      if (!hasId || method === "notifications/initialized") { sendEmpty(202); return; }
      const outcome = await this.handleMcpMethod(method, body.params, signal);
      send(200, outcome.error ? { jsonrpc: "2.0", id: body.id, error: outcome.error } : { jsonrpc: "2.0", id: body.id, result: outcome.result ?? {} });
    } catch (error) {
      send(500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: errorMessage(error) } });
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
