import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionError,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  BEARBOT_CONNECT_EVENT,
  type ActionEvent,
  type BearbotApi,
  type BearbotConnectRequest,
  type PromptRequest,
  type TurnInfo,
} from "../../sdk/index.ts";
import {
  BEARBOT_ADMIN_NOTIFY_CONNECT_EVENT,
  type AdminNotifyRuntimeApi,
} from "./admin-notify-bridge.ts";
import {
  BEARBOT_CLASSIFIER_CONNECT_EVENT,
  type ClassifierConnectRequest,
  type ClassifierRuntimeApi,
} from "./classifier-bridge.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PI_BIN = join(REPO_ROOT, "node_modules", ".bin", "pi");
export const DISABLED_BUILTIN_EXTENSIONS = ["mcp", "codemode", "tool-search", "llama.cpp"];

export type RpcRecord = Record<string, unknown> & { type: string };

export interface PiExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export class RpcProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly records: RpcRecord[] = [];
  stderr = "";
  private buffer = "";
  readonly exited: Promise<PiExit>;
  private listeners = new Set<() => void>();

  constructor(args: string[], options: { cwd: string; env: Record<string, string> }) {
    this.child = spawn(PI_BIN, ["--mode", "rpc", ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let index = this.buffer.indexOf("\n");
      while (index !== -1) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim() !== "") this.records.push(JSON.parse(line) as RpcRecord);
        index = this.buffer.indexOf("\n");
      }
      this.changed();
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
      this.changed();
    });
    this.exited = new Promise((resolveExit) => {
      this.child.on("exit", (code, signal) => {
        this.changed();
        resolveExit({ code, signal });
      });
    });
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  send(command: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  waitFor<T>(find: () => T | undefined, what: string, timeoutMs = 30_000): Promise<T> {
    return new Promise<T>((resolveWait, reject) => {
      const check = () => {
        const found = find();
        if (found !== undefined) {
          cleanup();
          resolveWait(found);
        } else if (this.child.exitCode !== null || this.child.signalCode !== null) {
          cleanup();
          reject(new Error(`pi 已退出（${this.child.exitCode ?? this.child.signalCode}），没有等到 ${what}；stderr：${this.stderr}`));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`等待 ${what} 超时；stderr：${this.stderr}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.listeners.delete(check);
      };
      this.listeners.add(check);
      check();
    });
  }

  waitForRecord(predicate: (record: RpcRecord) => boolean, timeoutMs = 30_000): Promise<RpcRecord> {
    return this.waitFor(() => this.records.find(predicate), "matching RPC record", timeoutMs);
  }

  response(id: string, timeoutMs = 30_000): Promise<RpcRecord> {
    return this.waitFor(() => this.records.find((record) => record.type === "response" && record.id === id), `响应 ${id}`, timeoutMs);
  }

  async request(id: string, command: Record<string, unknown>, timeoutMs = 30_000): Promise<RpcRecord> {
    this.send({ id, ...command });
    return this.response(id, timeoutMs);
  }

  notifications(): string[] {
    return this.records
      .filter((record) => record.type === "extension_ui_request" && record.method === "notify")
      .map((record) => String(record.message));
  }

  async stop(): Promise<PiExit> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.stdin.end();
    return this.exited;
  }

  kill(): void {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
  }
}

export function commandNames(response: RpcRecord): string[] {
  const data = response.data as { commands?: Array<{ name: string }> } | undefined;
  return (data?.commands ?? []).map((command) => command.name);
}

export interface TestScope {
  tempDir(prefix: string, real?: boolean): string;
  setEnv(key: string, value: string | undefined): void;
  setEnvs(entries: Record<string, string | undefined>): void;
  addCleanup(fn: () => Promise<void> | void): void;
  cleanup(): Promise<void>;
}

export function createTestScope(): TestScope {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];
  const savedEnv: Record<string, string | undefined> = {};

  return {
    tempDir(prefix: string, real = false): string {
      const raw = mkdtempSync(join(tmpdir(), prefix));
      const dir = real ? realpathSync(raw) : raw;
      dirs.push(dir);
      return dir;
    },
    setEnv(key: string, value: string | undefined): void {
      if (!(key in savedEnv)) savedEnv[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    },
    setEnvs(entries: Record<string, string | undefined>): void {
      for (const [key, value] of Object.entries(entries)) {
        if (!(key in savedEnv)) savedEnv[key] = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
    addCleanup(fn: () => Promise<void> | void): void {
      cleanups.push(fn);
    },
    async cleanup(): Promise<void> {
      for (const fn of cleanups.splice(0).reverse()) await fn();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const key of Object.keys(savedEnv)) delete savedEnv[key];
    },
  };
}

export async function waitFor<T>(fn: () => T | undefined | null | false, label = "condition", timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`等待超时：${label}`);
}

export function writeOpenAISse(res: ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "close",
  });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

export function writeOpenAITextSse(res: ServerResponse, id: string, model: string, content: string): void {
  const created = Math.floor(Date.now() / 1000);
  writeOpenAISse(res, [
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    },
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  ]);
}

export function listenServer(server: Server, target: string | number): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    if (typeof target === "string") server.listen(target, () => resolveListen());
    else server.listen(target, "127.0.0.1", () => resolveListen());
  });
}

export async function startJsonHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
  scope?: TestScope,
): Promise<{
  server: Server;
  port: number;
  baseUrl: string;
  baseUrlFor: (provider: string) => string;
  close: () => Promise<void>;
}> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8"))).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
  });
  await listenServer(server, 0);
  const close = () =>
    new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections();
    });
  scope?.addCleanup(close);
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    baseUrlFor: (provider: string) => `http://127.0.0.1:${port}/${provider}/v1`,
    close,
  };
}

export async function startDecisionSocket<T = Record<string, unknown>>(
  sockPath: string,
  scope?: TestScope,
): Promise<{ recorded: T[]; close: () => Promise<void> }> {
  const recorded: T[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/classifier/decisions") {
        recorded.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await listenServer(server, sockPath);
  const close = () =>
    new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections();
    });
  scope?.addCleanup(close);
  return { recorded, close };
}

export async function createTestModelRegistry(
  providers: Record<string, { baseUrl: string; apiKey?: string; models: Array<string | { id: string; reasoning?: boolean; maxTokens?: number }> }>,
): Promise<ModelRegistry> {
  const runtime = await ModelRuntime.create({ allowModelNetwork: false });
  for (const [name, cfg] of Object.entries(providers)) {
    runtime.registerProvider(name, {
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey ?? `${name}-key`,
      api: "openai-completions",
      models: cfg.models.map((entry) => {
        const spec = typeof entry === "string" ? { id: entry } : entry;
        return {
          id: spec.id,
          name: spec.id,
          reasoning: spec.reasoning ?? false,
          input: ["text"] as ("text" | "image")[],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: spec.maxTokens ?? 2048,
        };
      }),
    });
  }
  await runtime.refresh({ allowNetwork: false });
  return new ModelRegistry(runtime);
}

export function captureTools(tools: Map<string, ToolDefinition>, factory: ExtensionFactory): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const origRegister = pi.registerTool.bind(pi);
    pi.registerTool = ((def: ToolDefinition) => {
      tools.set(def.name, def);
      return origRegister(def);
    }) as ExtensionAPI["registerTool"];
    return factory(pi);
  };
}

export function createBearbotHarness(options: {
  workspace: string;
  trial?: boolean;
  isAdmin?: (identity: string) => boolean;
  adminTargets?: string[];
  classifier?: "disabled" | ClassifierRuntimeApi;
  setup?: (pi: ExtensionAPI) => void;
}) {
  const prompts: PromptRequest[] = [];
  const posts: Array<{ target: string; message: { markdown?: string; files?: string[]; card?: unknown; replyTo?: string }; ref: string }> = [];
  const edits: Array<{ ref: string; message: { markdown?: string; card?: unknown } }> = [];
  const diagnostics: Array<{ level: "error" | "warning"; message: string; detail?: string }> = [];
  const actionListeners: Array<(event: Readonly<ActionEvent>) => void | Promise<void>> = [];
  const turnStartListeners: Array<(turn: TurnInfo) => void> = [];
  const turnEndListeners: Array<(turn: TurnInfo, result: { text: string; aborted: boolean; error?: string }) => void> = [];
  let postSeq = 0;

  const api: BearbotApi = {
    apiVersion: 1,
    workspace: { dir: options.workspace },
    trial: options.trial === true,
    onMessage: () => () => {},
    onAction: (listener) => {
      actionListeners.push(listener);
      return () => {
        const idx = actionListeners.indexOf(listener);
        if (idx >= 0) actionListeners.splice(idx, 1);
      };
    },
    onTurnStart: (listener) => {
      turnStartListeners.push(listener);
      return () => {
        const idx = turnStartListeners.indexOf(listener);
        if (idx >= 0) turnStartListeners.splice(idx, 1);
      };
    },
    onTurnEnd: (listener) => {
      turnEndListeners.push(listener);
      return () => {
        const idx = turnEndListeners.indexOf(listener);
        if (idx >= 0) turnEndListeners.splice(idx, 1);
      };
    },
    onBindingsChange: () => () => {},
    use: () => () => {},
    useOutbound: () => () => {},
    prompt: async (req) => { prompts.push(req); },
    post: async (target, message) => {
      const ref = `${target}|msg-${++postSeq}`;
      posts.push({ target, message, ref });
      return { ref, held: false };
    },
    edit: async (ref, message) => { edits.push({ ref, message }); },
    delete: async () => {},
    react: async () => {},
    history: async () => [],
    user: async () => null,
    avatar: async () => null,
    bindings: () => [],
    isAdmin: (identity) => (options.isAdmin ? options.isAdmin(identity) : true),
    diagnostic: (entry) => { diagnostics.push(entry); },
  };

  const adminNotifyApi: AdminNotifyRuntimeApi = {
    apiVersion: 1,
    resolveAdminTargets: async () => [...(options.adminTargets ?? [])],
  };

  const classifierApi: ClassifierRuntimeApi | undefined =
    options.classifier === "disabled"
      ? {
          apiVersion: 1,
          isEnabled: () => false,
          captureCurrentContext: () => ({ role: "admin", sourceTurnId: "t-1", messages: [], rules: { kind: "none" } }),
          checkSubagentToolCall: async () => undefined,
        }
      : options.classifier;

  const factory: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.events.on(BEARBOT_CONNECT_EVENT, (raw: unknown) => {
      (raw as BearbotConnectRequest).resolve(api);
    });
    pi.events.on(BEARBOT_ADMIN_NOTIFY_CONNECT_EVENT, (raw: unknown) => {
      (raw as { resolve(api: AdminNotifyRuntimeApi): void }).resolve(adminNotifyApi);
    });
    if (classifierApi) {
      pi.events.on(BEARBOT_CLASSIFIER_CONNECT_EVENT, (raw: unknown) => {
        (raw as ClassifierConnectRequest).resolve(classifierApi);
      });
    }
    options.setup?.(pi);
  };

  return {
    factory,
    prompts,
    posts,
    edits,
    diagnostics,
    async triggerAction(event: ActionEvent): Promise<void> {
      for (const fn of [...actionListeners]) await fn(event);
    },
    triggerTurnStart(turn: TurnInfo): void {
      for (const fn of turnStartListeners) fn(turn);
    },
    triggerTurnEnd(turn: TurnInfo = { origin: "", role: "member", senders: [], messages: [] }): void {
      for (const fn of turnEndListeners) fn(turn, { text: "", aborted: false });
    },
  };
}

export async function startExtensionSession(options: {
  cwd: string;
  agentDir: string;
  extensionFactories: Array<{ name: string; factory: ExtensionFactory }>;
  scope?: TestScope;
}) {
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    extensionFactories: options.extensionFactories,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    disabledBuiltinExtensions: DISABLED_BUILTIN_EXTENSIONS,
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
  });
  options.scope?.addCleanup(() => session.dispose());
  const errors: ExtensionError[] = [];
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  return { session, errors };
}

export function createToolCaller(options: {
  tools: Map<string, ToolDefinition>;
  cwd: string;
  session: { sessionManager: { getSessionId(): string; getSessionFile(): string | undefined } };
  model?: Model<Api>;
  modelRegistry?: ModelRegistry;
}) {
  const toolCtx = (sessionIdOverride?: string): ExtensionToolContext =>
    ({
      cwd: options.cwd,
      model: options.model,
      modelRegistry: options.modelRegistry,
      thinkingLevel: "off",
      tools: [],
      sessionManager: {
        getSessionId: () => sessionIdOverride ?? options.session.sessionManager.getSessionId(),
        getSessionFile: () => options.session.sessionManager.getSessionFile(),
      },
    }) as unknown as ExtensionToolContext;

  const callTool = async (
    name: string,
    params: Record<string, unknown>,
    sessionIdOverride?: string,
  ): Promise<AgentToolResult<unknown>> => {
    const def = options.tools.get(name);
    if (!def) throw new Error(`未注册工具：${name}`);
    return await def.execute("tc-1", params as never, undefined, undefined, toolCtx(sessionIdOverride));
  };

  return { toolCtx, callTool };
}

export function createIsolatedInstallDir(
  baseDir: string,
  options: { extensions: string[]; skills: string[]; nodeModules: string[] },
): string {
  const installDir = join(baseDir, "opt", "bearbot");
  const skipTests = (src: string) => !src.endsWith("/test");
  for (const ext of options.extensions) {
    cpSync(join(REPO_ROOT, "extensions", ext), join(installDir, "extensions", ext), { recursive: true, filter: skipTests });
  }
  cpSync(join(REPO_ROOT, "extensions", "shared"), join(installDir, "extensions", "shared"), { recursive: true, filter: skipTests });
  cpSync(join(REPO_ROOT, "packages"), join(installDir, "packages"), { recursive: true });
  cpSync(join(REPO_ROOT, "sdk"), join(installDir, "sdk"), { recursive: true });
  for (const skill of options.skills) {
    cpSync(join(REPO_ROOT, "skills", skill), join(installDir, "skills", skill), { recursive: true });
  }
  for (const mod of options.nodeModules) {
    mkdirSync(dirname(join(installDir, "node_modules", mod)), { recursive: true });
    cpSync(join(REPO_ROOT, "node_modules", mod), join(installDir, "node_modules", mod), { recursive: true });
  }
  return installDir;
}

export function toolProbeSource(commandName: string): string {
  return `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand(${JSON.stringify(commandName)}, {
    description: "report extension tool registration",
    handler: async (_args, ctx) => {
      ctx.ui.notify(JSON.stringify({
        tools: pi.getAllTools().map((tool) => tool.name),
        active: pi.getActiveTools(),
      }), "info");
    },
  });
}
`;
}
