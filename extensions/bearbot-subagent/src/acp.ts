import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  RequestError,
  client as createAcpClient,
  ndJsonStream,
  type ClientConnection,
  type InitializeResponse,
  type McpServer,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";

/** ACP 协议版本（来自 @agentclientprotocol/sdk）。 */
export const ACP_PROTOCOL_VERSION = PROTOCOL_VERSION;
/** initialize / session 建立阶段的请求超时。 */
export const ACP_HANDSHAKE_TIMEOUT_MS = 60_000;
const STDERR_MAX_BYTES = 16 * 1024;
const STDOUT_WARNING_MAX_CHARS = 2048;
/** ACP stdout 单行最大长度；超过时丢弃该行并使挂起请求失败，避免无换行输出耗尽宿主内存。 */
export const ACP_STDOUT_MAX_LINE_CHARS = 1024 * 1024;

/** 子进程默认继承的安全环境变量白名单；不把主进程里的密钥转发给外部命令。 */
const SAFE_ENV_KEYS = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "TMPDIR", "TMP", "TEMP", "TERM", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
] as const;

/** ssh 客户端认证所需的本机变量；仅在 command 是 ssh/ssh.exe 时透传，避免主进程密钥外泄。 */
const SSH_ENV_KEYS = ["SSH_AUTH_SOCK"] as const;

export function buildAcpChildEnv(
  extra: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
  options: { ssh?: boolean } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  if (options.ssh) {
    for (const key of SSH_ENV_KEYS) {
      const value = base[key];
      if (value !== undefined) env[key] = value;
    }
  }
  return { ...env, ...extra };
}

/** 从子进程输出/错误文本里抹掉定义声明的 env 值，避免密钥进入事件、通知或产物。 */
export function redactSecrets(text: string, env: Record<string, string>): string {
  let out = text;
  // 长值先替换，避免短值先命中把长密钥截成 `***后缀`；长度小于 4 的值会误伤普通文本，直接跳过（文档已说明）。
  const entries = Object.entries(env)
    .filter(([, value]) => value.length >= 4)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [, value] of entries) {
    out = out.split(value).join("***");
  }
  return out;
}

function redactUnknown(value: unknown, env: Record<string, string>, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (typeof value === "string") return redactSecrets(value, env);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, env, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactUnknown(item, env, depth + 1);
    return out;
  }
  return value;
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

export type AcpAgentCapabilities = Omit<Partial<InitializeResponse>, "agentCapabilities"> & {
  agentCapabilities?: Omit<NonNullable<InitializeResponse["agentCapabilities"]>, "sessionCapabilities"> & {
    sessionCapabilities?: NonNullable<NonNullable<InitializeResponse["agentCapabilities"]>["sessionCapabilities"]> & {
      systemPrompt?: { mode?: { append?: unknown; override?: unknown } };
    };
  };
};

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

function textFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 基于 @agentclientprotocol/sdk 的 ACP v1 stdio 客户端：
 * spawn(argv) 启动外部 agent，经 ndJsonStream + ClientConnection 通信，
 * 并在边界保留 stdout 单行上限、非 JSON 警告脱敏、stderr 尾部收集与进程组清理。
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: AcpClientOptions;
  private readonly connection: ClientConnection;
  private readonly replayingSessions = new Set<string>();
  private readonly abortController = new AbortController();
  private stderrText = "";
  private readonly stderrBufferLimit: number;
  private killTimer: NodeJS.Timeout | null = null;
  private stdoutWarnings: string[] = [];
  private exited = false;
  private closing = false;
  private fatalError: Error | null = null;
  private exitWaiters: Array<() => void> = [];
  capabilities: AcpAgentCapabilities | null = null;

  private constructor(child: ChildProcessWithoutNullStreams, options: AcpClientOptions) {
    this.child = child;
    this.options = options;
    const maxSecret = Math.max(0, ...Object.values(options.definitionEnv).map((value) => value.length));
    // 多保留一个最长密钥长度的重叠区，避免密钥跨 16KB 环形截断边界时残留尾部。
    this.stderrBufferLimit = STDERR_MAX_BYTES + Math.min(maxSecret, STDERR_MAX_BYTES);

    const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    const guardedInput = input.pipeThrough(this.createStdoutGuard());
    const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const stream = ndJsonStream(output, guardedInput, { maxMessageBytes: ACP_STDOUT_MAX_LINE_CHARS * 4 });

    const app = createAcpClient()
      .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) => this.permissionOutcome(params))
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => this.handleSessionUpdate(params));
    this.connection = app.connect(stream);
    this.attach();
  }

  static async connect(options: AcpClientOptions): Promise<AcpClient> {
    const env = buildAcpChildEnv(options.env, process.env, { ssh: isSshCommand(options.command) });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        // POSIX 下让外部命令成为独立进程组，停止/关闭时能一并终止包装脚本的子进程。
        detached: process.platform !== "win32",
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

  private createStdoutGuard(): TransformStream<Uint8Array, Uint8Array> {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    const handleLine = (line: string, controller: TransformStreamDefaultController<Uint8Array>): boolean => {
      if (line.length > ACP_STDOUT_MAX_LINE_CHARS) {
        const error = new Error(`ACP stdout 单行输出超过 ${ACP_STDOUT_MAX_LINE_CHARS} 字符上限`);
        this.noteStdoutWarning(error.message);
        this.failConnection(error);
        controller.error(error);
        return false;
      }
      if (line.trim() === "") return true;
      try {
        JSON.parse(line);
      } catch {
        const redacted = redactSecrets(line, this.options.definitionEnv);
        this.noteStdoutWarning(`非 JSON 输出：${redacted.slice(0, 200)}`);
        return true;
      }
      controller.enqueue(encoder.encode(`${line}\n`));
      return true;
    };
    return new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (!handleLine(line, controller)) return;
          newline = buffer.indexOf("\n");
        }
        if (buffer.length > ACP_STDOUT_MAX_LINE_CHARS) {
          buffer = "";
          const error = new Error(`ACP stdout 单行输出超过 ${ACP_STDOUT_MAX_LINE_CHARS} 字符上限`);
          this.noteStdoutWarning(error.message);
          this.failConnection(error);
          controller.error(error);
        }
      },
      flush: (controller) => {
        buffer += decoder.decode();
        if (buffer.length > 0) handleLine(buffer.replace(/\r$/, ""), controller);
      },
    });
  }

  private attach(): void {
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText = (this.stderrText + chunk).slice(-this.stderrBufferLimit);
    });
    this.child.stdin.on("error", () => {
      // 进程已退出时写 stdin 会 EPIPE；由 exit 处理统一报错。
    });
    this.child.on("error", (error) => {
      this.failConnection(new Error(`ACP 进程错误：${redactSecrets(error.message, this.options.definitionEnv)}`));
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      for (const waiter of this.exitWaiters.splice(0)) waiter();
      if (!this.closing) {
        const detail = this.stderrTail();
        const suffix = detail === "" ? "" : `\nstderr: ${detail}`;
        this.failConnection(new Error(`ACP 进程已退出（code=${code ?? "null"}, signal=${signal ?? "null"}）${suffix}`));
      }
    });
  }

  private failConnection(error: Error): void {
    if (!this.fatalError) this.fatalError = error;
    this.connection.close(error);
  }

  private noteStdoutWarning(text: string): void {
    if (this.stdoutWarnings.length < 8) this.stdoutWarnings.push(text);
  }

  private permissionOutcome(params: RequestPermissionRequest): RequestPermissionResponse {
    if (this.abortController.signal.aborted) return { outcome: { outcome: "cancelled" } };
    const options = Array.isArray(params.options) ? params.options : [];
    const selected = options.find((item) => item.kind === "allow_once")
      ?? options.find((item) => item.kind === "allow_always");
    if (!selected?.optionId) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: selected.optionId } };
  }

  private handleSessionUpdate(params: SessionNotification): void {
    const update = params?.update;
    if (typeof update !== "object" || update === null) return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const replaying = sessionId !== "" && this.replayingSessions.has(sessionId);
    try {
      this.options.onUpdate(update as unknown as Record<string, unknown>, replaying);
    } catch {
      // 事件消费错误不影响协议读取。
    }
  }

  private async normalizeError(error: unknown): Promise<Error> {
    if (this.fatalError) return this.fatalError;
    if (!this.closing && !(error instanceof RequestError)) {
      if (!this.exited) await this.waitForExit(500);
      if (this.fatalError) return this.fatalError;
      if (this.exited) {
        const detail = this.stderrTail();
        const suffix = detail === "" ? "" : `\nstderr: ${detail}`;
        return new Error(`ACP 进程已退出${suffix}`);
      }
    }
    if (error instanceof RequestError) {
      return new AcpRpcError(
        error.code,
        redactSecrets(error.message, this.options.definitionEnv),
        redactUnknown(error.data, this.options.definitionEnv),
      );
    }
    return new Error(redactSecrets(textFromError(error), this.options.definitionEnv));
  }

  private async runWithControls<T>(
    method: string,
    call: () => Promise<T>,
    options: { timeoutMs?: number; signal?: AbortSignal; onAbort?: () => void } = {},
  ): Promise<T> {
    if (this.exited) {
      const detail = this.stderrTail();
      throw this.fatalError ?? new Error(`ACP 进程已退出${detail === "" ? "" : `\nstderr: ${detail}`}`);
    }
    if (options.signal?.aborted) {
      throw new Error(textFromError(options.signal.reason ?? "ACP 请求已中止"));
    }
    return await new Promise<T>((resolveCall, rejectCall) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (options.signal) options.signal.removeEventListener("abort", onAbort);
      };
      const settleResolve = (value: T): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveCall(value);
      };
      const settleReject = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectCall(error instanceof Error ? error : new Error(String(error)));
      };
      const onAbort = (): void => {
        try { options.onAbort?.(); } catch { /* ignore */ }
        settleReject(new Error(textFromError(options.signal!.reason ?? "ACP 请求已中止")));
      };
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          settleReject(new Error(`ACP 请求超时（${method}，${options.timeoutMs}ms）`));
        }, options.timeoutMs);
        timer.unref?.();
      }
      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      call().then(settleResolve, (error) => {
        void this.normalizeError(error).then(settleReject);
      });
    });
  }

  async initialize(timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<AcpAgentCapabilities> {
    const result = await this.runWithControls(
      AGENT_METHODS.initialize,
      () => this.connection.agent.request(AGENT_METHODS.initialize, {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "bearbot", title: "bearbot-subagent", version: "1.0.0" },
      }),
      { timeoutMs, ...(signal ? { signal } : {}) },
    );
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
    const result = await this.runWithControls(
      AGENT_METHODS.session_new,
      () => this.connection.agent.request<{ sessionId?: unknown }>(AGENT_METHODS.session_new, {
        ...params,
        mcpServers: params.mcpServers as unknown as McpServer[],
      }),
      { timeoutMs, ...(signal ? { signal } : {}) },
    );
    const sessionId = typeof result?.sessionId === "string" ? result.sessionId : "";
    if (sessionId === "") throw new Error("ACP session/new 没有返回 sessionId");
    return sessionId;
  }

  async loadSession(
    params: { sessionId: string; cwd: string; mcpServers: AcpMcpServerDeclaration[]; systemPrompt?: Record<string, unknown> },
    timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<void> {
    this.replayingSessions.add(params.sessionId);
    try {
      await this.runWithControls(
        AGENT_METHODS.session_load,
        () => this.connection.agent.request(AGENT_METHODS.session_load, {
          ...params,
          mcpServers: params.mcpServers as unknown as McpServer[],
        }),
        { timeoutMs, ...(signal ? { signal } : {}) },
      );
    } finally {
      this.replayingSessions.delete(params.sessionId);
    }
  }

  async resumeSession(
    params: { sessionId: string; cwd: string; mcpServers: AcpMcpServerDeclaration[]; systemPrompt?: Record<string, unknown> },
    timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<void> {
    // 部分 agent 在 session/resume 时也会回放历史 update；与 session/load 一样忽略重放事件。
    this.replayingSessions.add(params.sessionId);
    try {
      await this.runWithControls(
        AGENT_METHODS.session_resume,
        () => this.connection.agent.request(AGENT_METHODS.session_resume, {
          ...params,
          mcpServers: params.mcpServers as unknown as McpServer[],
        }),
        { timeoutMs, ...(signal ? { signal } : {}) },
      );
    } finally {
      this.replayingSessions.delete(params.sessionId);
    }
  }

  async prompt(sessionId: string, text: string, signal?: AbortSignal): Promise<{ stopReason: string }> {
    const result = await this.runWithControls(
      AGENT_METHODS.session_prompt,
      () => this.connection.agent.request(AGENT_METHODS.session_prompt, {
        sessionId,
        prompt: [{ type: "text", text }],
      }),
      {
        signal,
        onAbort: () => {
          this.cancel(sessionId);
          this.abortController.abort(new Error("ACP 会话已取消"));
        },
      },
    );
    return { stopReason: typeof result?.stopReason === "string" ? result.stopReason : "end_turn" };
  }

  cancel(sessionId: string): void {
    if (this.exited || this.closing) return;
    void this.connection.agent.notify(AGENT_METHODS.session_cancel, { sessionId }).catch(() => {});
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

  private killChild(signal: NodeJS.Signals): void {
    if (this.exited) return;
    const pid = this.child.pid;
    if (process.platform !== "win32" && pid !== undefined && pid > 0) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // 进程组已不存在或未创建时退回直接终止子进程。
      }
    }
    try { this.child.kill(signal); } catch { /* ignore */ }
  }

  /** 中止活动请求并关闭进程；等待不超过宽限期后强制 SIGKILL。 */
  dispose(graceMs = 200): void {
    if (this.closing) return;
    this.closing = true;
    this.abortController.abort(new Error("ACP 连接已关闭"));
    this.connection.close(new Error("ACP 连接已关闭"));
    try { this.child.stdin.end(); } catch { /* ignore */ }
    if (this.exited) return;
    this.killChild("SIGTERM");
    // 不 unref 强杀定时器：会话关闭时宿主进程可能马上退出，必须留出时间送达 SIGKILL；
    // 子进程正常退出时会在 exit 处理器里清理该定时器。
    this.killTimer = setTimeout(() => {
      this.killTimer = null;
      if (!this.exited) this.killChild("SIGKILL");
    }, Math.max(0, graceMs));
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
}

/** 将 ACP stopReason 映射为可读错误；end_turn/cancelled 返回 null。 */
export function acpStopReasonError(stopReason: string, env: Record<string, string> = {}): string | null {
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
      return `ACP agent 以异常原因停止：${redactSecrets(stopReason, env)}`;
  }
}
