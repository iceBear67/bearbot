import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

/** ACP 协议版本（协议 major 1）。 */
export const ACP_PROTOCOL_VERSION = 1;
/** initialize / session 建立阶段的请求超时。 */
export const ACP_HANDSHAKE_TIMEOUT_MS = 60_000;
const STDERR_MAX_BYTES = 16 * 1024;
const STDOUT_WARNING_MAX_CHARS = 2048;

/** 子进程默认继承的安全环境变量白名单；不把主进程里的密钥转发给外部命令。 */
const SAFE_ENV_KEYS = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "TMPDIR", "TMP", "TEMP", "TERM", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
] as const;

export function buildAcpChildEnv(extra: Record<string, string>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

/** 从子进程 stderr/错误文本里抹掉定义声明的 env 值，避免密钥进入错误、通知或产物。 */
export function redactSecrets(text: string, env: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(env)) {
    if (value === "") continue;
    const secretish = /(KEY|TOKEN|SECRET|PASS|CRED)/i.test(key);
    if (value.length < 4 && !secretish) continue;
    out = out.split(value).join("***");
  }
  return out;
}

export function resolveAcpSessionCwd(configured: string | null, dispatchCwd: string): string {
  if (configured === null || configured.trim() === "") return resolve(dispatchCwd);
  return resolve(dispatchCwd, configured.trim());
}

/** 本地存在该目录才作为子进程 cwd；远程路径不存在时退回派发目录。 */
export function resolveAcpSpawnCwd(sessionCwd: string, dispatchCwd: string): string {
  try {
    if (existsSync(sessionCwd) && statSync(sessionCwd).isDirectory()) return sessionCwd;
  } catch {
    // fall through
  }
  return resolve(dispatchCwd);
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface AcpAgentCapabilities {
  protocolVersion?: number;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    sessionCapabilities?: {
      resume?: unknown;
      close?: unknown;
      systemPrompt?: { mode?: { append?: unknown; override?: unknown } };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  agentInfo?: { name?: string; title?: string; version?: string };
  authMethods?: Array<{ id?: string; name?: string; description?: string }>;
}

export interface AcpMcpStdioServerDeclaration {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface AcpMcpHttpServerDeclaration {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export type AcpMcpServerDeclaration = AcpMcpStdioServerDeclaration | AcpMcpHttpServerDeclaration;

/** 只有直接通过 ssh/ssh.exe 启动的外部命令才自动注入反向转发参数（保持 argv，不经过 shell）。 */
export function isSshCommand(command: string): boolean {
  return /^ssh(?:\.exe)?$/i.test(basename(command));
}

/** 为 ssh 命令追加远端回环端口转发与失败即退出选项，保证宿主 MCP 服务可达且不会静默失效。 */
export function buildSshReverseForwardArgs(args: readonly string[], localPort: number, remotePort: number): string[] {
  return [
    "-R", `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`,
    "-o", "ExitOnForwardFailure=yes",
    ...args,
  ];
}

/** 远端回环端口：随机高位端口，避免与本机回环端口冲突。 */
export function pickRemoteForwardPort(localPort: number): number {
  let port = localPort;
  while (port === localPort) {
    port = 20000 + (randomBytes(2).readUInt16BE(0) % 40000);
  }
  return port;
}

export interface AcpClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** 定义声明的环境变量（用于 stderr 脱敏）。 */
  definitionEnv: Record<string, string>;
  onUpdate: (update: Record<string, unknown>, replaying: boolean) => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  cleanupAbort?: () => void;
}

function textFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * ACP v1 over stdio 的最小客户端：spawn(argv) 启动外部 agent，按换行分隔的 JSON-RPC 2.0 通信，
 * 处理 session/update 通知、session/request_permission、退出与超时。宿主工具只通过 session 的
 * 原生 mcpServers 声明暴露。
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: AcpClientOptions;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly replayingSessions = new Set<string>();
  private readonly abortController = new AbortController();
  private nextId = 1;
  private buffer = "";
  private stderrText = "";
  private stdoutWarnings: string[] = [];
  private exited = false;
  private closing = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private exitWaiters: Array<() => void> = [];
  capabilities: AcpAgentCapabilities | null = null;

  private constructor(child: ChildProcessWithoutNullStreams, options: AcpClientOptions) {
    this.child = child;
    this.options = options;
    this.attach();
  }

  static async connect(options: AcpClientOptions): Promise<AcpClient> {
    const env = buildAcpChildEnv(options.env);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw new Error(`启动 ACP agent 失败（${basename(options.command)}）：${textFromError(error)}`);
    }
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const onSpawn = (): void => {
        child.off("error", onError);
        resolveSpawn();
      };
      const onError = (error: Error): void => {
        child.off("spawn", onSpawn);
        rejectSpawn(new Error(`启动 ACP agent 失败（${basename(options.command)}）：${error.message}`));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    return new AcpClient(child, options);
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get processExited(): boolean {
    return this.exited;
  }

  private attach(): void {
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText = (this.stderrText + chunk).slice(-STDERR_MAX_BYTES);
    });
    this.child.stdin.on("error", () => {
      // 进程已退出时写 stdin 会 EPIPE；由 exit 处理统一报错。
    });
    this.child.on("error", (error) => {
      this.failPending(new Error(`ACP 进程错误：${redactSecrets(error.message, this.options.definitionEnv)}`));
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
      for (const waiter of this.exitWaiters.splice(0)) waiter();
      if (!this.closing) {
        const detail = this.stderrTail();
        const suffix = detail === "" ? "" : `\nstderr: ${detail}`;
        this.failPending(new Error(`ACP 进程已退出（code=${code ?? "null"}, signal=${signal ?? "null"}）${suffix}`));
      }
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() !== "") this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.noteStdoutWarning(`非 JSON 输出：${line.slice(0, 200)}`);
      return;
    }
    if (typeof message !== "object" || message === null) return;
    const msg = message as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === "string" ? msg.method : null;
    if (method !== null) {
      if (hasId) {
        void this.handleRequest(msg.id, method, msg.params);
      } else {
        this.handleNotification(method, msg.params);
      }
      return;
    }
    if (!hasId) return;
    const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
    const pending = Number.isFinite(id) ? this.pending.get(id) : undefined;
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.cleanupAbort?.();
    if (msg.error !== undefined && msg.error !== null) {
      const err = msg.error as { code?: unknown; message?: unknown; data?: unknown };
      pending.reject(new AcpRpcError(
        typeof err.code === "number" ? err.code : -32603,
        typeof err.message === "string" ? err.message : "ACP 请求失败",
        err.data,
      ));
      return;
    }
    pending.resolve(msg.result ?? {});
  }

  private noteStdoutWarning(text: string): void {
    if (this.stdoutWarnings.length < 8) this.stdoutWarnings.push(text);
  }

  private async handleRequest(id: unknown, method: string, rawParams: unknown): Promise<void> {
    const respond = (result: unknown): void => {
      this.write({ jsonrpc: "2.0", id, result });
    };
    const respondError = (code: number, message: string, data?: unknown): void => {
      this.write({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
    };
    const params = typeof rawParams === "object" && rawParams !== null ? rawParams as Record<string, unknown> : {};
    try {
      if (method === "session/request_permission") {
        respond(this.permissionOutcome(params));
        return;
      }
      respondError(-32601, `Method not found: ${method}`);
    } catch (error) {
      if (error instanceof AcpRpcError) respondError(error.code, error.message, error.data);
      else respondError(-32603, redactSecrets(textFromError(error), this.options.definitionEnv));
    }
  }

  private permissionOutcome(params: Record<string, unknown>): Record<string, unknown> {
    if (this.abortController.signal.aborted) return { outcome: { outcome: "cancelled" } };
    const options = Array.isArray(params.options) ? params.options : [];
    const typed = options.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
    const selected = typed.find((item) => item.kind === "allow_once")
      ?? typed.find((item) => item.kind === "allow_always");
    const optionId = selected && typeof selected.optionId === "string" ? selected.optionId : "";
    if (optionId === "") return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId } };
  }

  private handleNotification(method: string, rawParams: unknown): void {
    if (method !== "session/update") return;
    const params = typeof rawParams === "object" && rawParams !== null ? rawParams as Record<string, unknown> : {};
    const update = params.update;
    if (typeof update !== "object" || update === null) return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const replaying = sessionId !== "" && this.replayingSessions.has(sessionId);
    try {
      this.options.onUpdate(update as Record<string, unknown>, replaying);
    } catch {
      // 事件消费错误不影响协议读取。
    }
  }

  private write(message: Record<string, unknown>): void {
    if (this.exited || this.closing) return;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // exit 事件统一处理。
    }
  }

  request(
    method: string,
    params: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal; onAbort?: () => void } = {},
  ): Promise<unknown> {
    if (this.exited) {
      const detail = this.stderrTail();
      return Promise.reject(new Error(`ACP 进程已退出${detail === "" ? "" : `\nstderr: ${detail}`}`));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(textFromError(options.signal.reason ?? "ACP 请求已中止")));
    }
    const id = this.nextId++;
    return new Promise((resolveRequest, rejectRequest) => {
      const pending: PendingRequest = {
        method,
        resolve: resolveRequest,
        reject: rejectRequest,
        timer: null,
      };
      if (options.timeoutMs !== undefined) {
        pending.timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          pending.cleanupAbort?.();
          rejectRequest(new Error(`ACP 请求超时（${method}，${options.timeoutMs}ms）`));
        }, options.timeoutMs);
        pending.timer.unref?.();
      }
      if (options.signal) {
        const onAbort = (): void => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          if (pending.timer) clearTimeout(pending.timer);
          try { options.onAbort?.(); } catch { /* ignore */ }
          rejectRequest(new Error(textFromError(options.signal!.reason ?? "ACP 请求已中止")));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanupAbort = () => options.signal!.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, pending);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  async initialize(timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<AcpAgentCapabilities> {
    const result = await this.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "bearbot", title: "bearbot-subagent", version: "1.0.0" },
    }, { timeoutMs, ...(signal ? { signal } : {}) });
    const capabilities = (typeof result === "object" && result !== null ? result : {}) as AcpAgentCapabilities;
    const version = capabilities.protocolVersion;
    if (typeof version === "number" && version !== ACP_PROTOCOL_VERSION) {
      throw new Error(`ACP agent 不支持协议版本 ${ACP_PROTOCOL_VERSION}（返回 ${version}）`);
    }
    this.capabilities = capabilities;
    return capabilities;
  }

  async newSession(
    params: { cwd: string; mcpServers: AcpMcpServerDeclaration[]; systemPrompt?: Record<string, unknown> },
    timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await this.request("session/new", params, { timeoutMs, ...(signal ? { signal } : {}) });
    const sessionId = typeof result === "object" && result !== null ? (result as { sessionId?: unknown }).sessionId : undefined;
    if (typeof sessionId !== "string" || sessionId === "") throw new Error("ACP session/new 没有返回 sessionId");
    return sessionId;
  }

  async loadSession(
    params: { sessionId: string; cwd: string; mcpServers: AcpMcpServerDeclaration[]; systemPrompt?: Record<string, unknown> },
    timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<void> {
    this.replayingSessions.add(params.sessionId);
    try {
      await this.request("session/load", params, { timeoutMs, ...(signal ? { signal } : {}) });
    } finally {
      this.replayingSessions.delete(params.sessionId);
    }
  }

  async resumeSession(
    params: { sessionId: string; cwd: string; mcpServers: AcpMcpServerDeclaration[]; systemPrompt?: Record<string, unknown> },
    timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request("session/resume", params, { timeoutMs, ...(signal ? { signal } : {}) });
  }

  async prompt(sessionId: string, text: string, signal?: AbortSignal): Promise<{ stopReason: string }> {
    const result = await this.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    }, {
      signal,
      onAbort: () => {
        this.notify("session/cancel", { sessionId });
        this.abortController.abort(new Error("ACP 会话已取消"));
      },
    });
    const stopReason = typeof result === "object" && result !== null
      ? (result as { stopReason?: unknown }).stopReason
      : undefined;
    return { stopReason: typeof stopReason === "string" ? stopReason : "end_turn" };
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  stderrTail(): string {
    const parts: string[] = [];
    if (this.stdoutWarnings.length > 0) {
      parts.push(redactSecrets(this.stdoutWarnings.join("\n"), this.options.definitionEnv).slice(-STDOUT_WARNING_MAX_CHARS));
    }
    const stderr = this.stderrText.trim();
    if (stderr !== "") parts.push(redactSecrets(stderr, this.options.definitionEnv).slice(-4000));
    return parts.join("\n").trim();
  }

  /** 中止活动请求并关闭进程；等待不超过宽限期后强制 SIGKILL。 */
  dispose(graceMs = 200): void {
    if (this.closing) return;
    this.closing = true;
    this.abortController.abort(new Error("ACP 连接已关闭"));
    this.failPending(new Error("ACP 连接已关闭"));
    try { this.child.stdin.end(); } catch { /* ignore */ }
    if (this.exited) return;
    try { this.child.kill("SIGTERM"); } catch { /* ignore */ }
    const timer = setTimeout(() => {
      if (!this.exited) {
        try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }, Math.max(0, graceMs));
    timer.unref?.();
  }

  /** 等待进程退出（测试与收尾用）。 */
  async waitForExit(timeoutMs = 2000): Promise<void> {
    if (this.exited) return;
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, timeoutMs);
      timer.unref?.();
      this.exitWaiters.push(() => {
        clearTimeout(timer);
        resolveWait();
      });
    });
  }

  private failPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.reject(error);
    }
  }
}

/** 将 ACP stopReason 映射为可读错误；end_turn/cancelled 返回 null。 */
export function acpStopReasonError(stopReason: string): string | null {
  switch (stopReason) {
    case "end_turn":
    case "cancelled":
      return null;
    case "max_tokens":
      return "ACP agent 达到 token 上限（max_tokens）";
    case "max_turn_requests":
      return "ACP agent 达到单轮请求上限（max_turn_requests）";
    case "refusal":
      return "ACP agent 拒绝继续（refusal）";
    default:
      return `ACP agent 以异常原因停止：${stopReason}`;
  }
}
