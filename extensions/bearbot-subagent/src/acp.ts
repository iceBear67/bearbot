import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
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
import { errorMessage, signalProcessGroup } from "../../shared/runtime-utils.ts";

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

export function buildAcpChildEnv(
  extra: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    if (base[key] !== undefined) env[key] = base[key];
  }
  return { ...env, ...extra };
}

/** 从子进程输出/错误文本里抹掉定义声明的 env 值，避免密钥进入事件、通知或产物。 */
export function redactSecrets(text: string, env: Record<string, string>): string {
  // 长值先替换，避免短值先命中把长密钥截成 `***后缀`；长度小于 4 的值会误伤普通文本，直接跳过。
  return Object.values(env)
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length)
    .reduce((out, value) => out.split(value).join("***"), text);
}

function redactUnknown(value: unknown, env: Record<string, string>, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (typeof value === "string") return redactSecrets(value, env);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, env, depth + 1));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactUnknown(v, env, depth + 1)]));
  }
  return value;
}

export function resolveAcpSessionCwd(configured: string | null, dispatchCwd: string): string {
  return configured === null || configured.trim() === "" ? resolve(dispatchCwd) : resolve(dispatchCwd, configured.trim());
}

export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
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

export interface AcpClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  definitionEnv: Record<string, string>;
  onUpdate: (update: Record<string, unknown>, replaying: boolean) => void;
}

type SessionParams = { cwd: string; mcpServers: AcpMcpServerDeclaration[]; systemPrompt?: Record<string, unknown> };

/**
 * 基于 @agentclientprotocol/sdk 的 ACP v1 stdio 客户端：
 * spawn(argv) 启动外部 agent，经 ndJsonStream + ClientConnection 通信，
 * 保留 stdout 单行上限、非 JSON 警告脱敏、stderr 尾部收集与进程组清理。
 */
export class AcpClient {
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

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly options: AcpClientOptions,
  ) {
    const maxSecret = Math.max(0, ...Object.values(options.definitionEnv).map((v) => v.length));
    // 多保留一个最长密钥长度的重叠区，避免密钥跨 16KB 环形截断边界时残留尾部。
    this.stderrBufferLimit = STDERR_MAX_BYTES + Math.min(maxSecret, STDERR_MAX_BYTES);

    const guardedInput = (Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>).pipeThrough(this.createStdoutGuard());
    const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const stream = ndJsonStream(output, guardedInput, { maxMessageBytes: ACP_STDOUT_MAX_LINE_CHARS * 4 });

    this.connection = createAcpClient()
      .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) => this.permissionOutcome(params))
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => this.handleSessionUpdate(params))
      .connect(stream);
    this.attach();
  }

  static async connect(options: AcpClientOptions): Promise<AcpClient> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env: buildAcpChildEnv(options.env, process.env),
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw new Error(`启动 ACP agent 失败（${basename(options.command)}）：${errorMessage(error)}`);
    }
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const onSpawn = (): void => { child.off("error", onError); resolveSpawn(); };
      const onError = (error: Error): void => {
        child.off("spawn", onSpawn);
        rejectSpawn(new Error(`启动 ACP agent 失败（${basename(options.command)}）：${error.message}`));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    return new AcpClient(child, options);
  }

  get signal(): AbortSignal { return this.abortController.signal; }
  get pid(): number | undefined { return this.child.pid; }
  get processExited(): boolean { return this.exited; }

  private createStdoutGuard(): TransformStream<Uint8Array, Uint8Array> {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    const failOverflow = (controller: TransformStreamDefaultController<Uint8Array>): void => {
      const error = new Error(`ACP stdout 单行输出超过 ${ACP_STDOUT_MAX_LINE_CHARS} 字符上限`);
      this.noteStdoutWarning(error.message);
      this.failConnection(error);
      controller.error(error);
    };
    const emitLine = (line: string, controller: TransformStreamDefaultController<Uint8Array>): boolean => {
      if (line.length > ACP_STDOUT_MAX_LINE_CHARS) { failOverflow(controller); return false; }
      if (line.trim() === "") return true;
      try {
        JSON.parse(line);
      } catch {
        this.noteStdoutWarning(`非 JSON 输出：${redactSecrets(line, this.options.definitionEnv).slice(0, 200)}`);
        return true;
      }
      controller.enqueue(encoder.encode(`${line}\n`));
      return true;
    };
    return new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        buffer += decoder.decode(chunk, { stream: true });
        for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (!emitLine(line, controller)) return;
        }
        if (buffer.length > ACP_STDOUT_MAX_LINE_CHARS) { buffer = ""; failOverflow(controller); }
      },
      flush: (controller) => {
        buffer += decoder.decode();
        if (buffer.length > 0) emitLine(buffer.replace(/\r$/, ""), controller);
      },
    });
  }

  private attach(): void {
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText = (this.stderrText + chunk).slice(-this.stderrBufferLimit);
    });
    this.child.stdin.on("error", () => { /* 进程已退出时写 stdin 会 EPIPE；由 exit 处理统一报错。 */ });
    this.child.on("error", (error) => {
      this.failConnection(new Error(`ACP 进程错误：${redactSecrets(error.message, this.options.definitionEnv)}`));
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
      for (const waiter of this.exitWaiters.splice(0)) waiter();
      if (!this.closing) {
        const detail = this.stderrTail();
        this.failConnection(new Error(`ACP 进程已退出（code=${code ?? "null"}, signal=${signal ?? "null"}）${detail === "" ? "" : `\nstderr: ${detail}`}`));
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
    const selected = options.find((item) => item.kind === "allow_once") ?? options.find((item) => item.kind === "allow_always");
    return selected?.optionId ? { outcome: { outcome: "selected", optionId: selected.optionId } } : { outcome: { outcome: "cancelled" } };
  }

  private handleSessionUpdate(params: SessionNotification): void {
    const update = params?.update;
    if (typeof update !== "object" || update === null) return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    try {
      this.options.onUpdate(update as unknown as Record<string, unknown>, sessionId !== "" && this.replayingSessions.has(sessionId));
    } catch { /* 事件消费错误不影响协议读取。 */ }
  }

  private async normalizeError(error: unknown): Promise<Error> {
    if (this.fatalError) return this.fatalError;
    if (!this.closing && !(error instanceof RequestError)) {
      if (!this.exited) await this.waitForExit(500);
      if (this.fatalError) return this.fatalError;
      if (this.exited) {
        const detail = this.stderrTail();
        return new Error(`ACP 进程已退出${detail === "" ? "" : `\nstderr: ${detail}`}`);
      }
    }
    if (error instanceof RequestError) {
      return new AcpRpcError(
        error.code,
        redactSecrets(error.message, this.options.definitionEnv),
        redactUnknown(error.data, this.options.definitionEnv),
      );
    }
    return new Error(redactSecrets(errorMessage(error), this.options.definitionEnv));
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
    const abortError = (): Error => new Error(errorMessage(options.signal?.reason ?? "ACP 请求已中止"));
    if (options.signal?.aborted) throw abortError();
    const timeoutSignal = options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
    const combined = timeoutSignal && options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : (timeoutSignal ?? options.signal);
    const run = call().catch(async (error) => { throw await this.normalizeError(error); });
    if (!combined) return run;
    return await new Promise<T>((resolveCall, rejectCall) => {
      const onAbort = (): void => {
        if (options.signal?.aborted) {
          try { options.onAbort?.(); } catch { /* ignore */ }
          rejectCall(abortError());
        } else {
          rejectCall(new Error(`ACP 请求超时（${method}，${options.timeoutMs}ms）`));
        }
      };
      combined.addEventListener("abort", onAbort, { once: true });
      run.then(
        (value) => { combined.removeEventListener("abort", onAbort); resolveCall(value); },
        (error) => { combined.removeEventListener("abort", onAbort); rejectCall(error); },
      );
    });
  }

  async initialize(timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<AcpAgentCapabilities> {
    const result = await this.runWithControls(
      AGENT_METHODS.initialize,
      () => this.connection.agent.request(AGENT_METHODS.initialize, {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "bearbot", title: "bearbot-subagent", version: "1.0.0" },
      }),
      { timeoutMs, ...(signal ? { signal } : {}) },
    );
    const capabilities = (typeof result === "object" && result !== null ? result : {}) as AcpAgentCapabilities;
    if (typeof capabilities.protocolVersion === "number" && capabilities.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(`ACP agent 不支持协议版本 ${ACP_PROTOCOL_VERSION}（返回 ${capabilities.protocolVersion}）`);
    }
    this.capabilities = capabilities;
    return capabilities;
  }

  async newSession(params: SessionParams, timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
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

  private async restoreSession(
    method: typeof AGENT_METHODS.session_load | typeof AGENT_METHODS.session_resume,
    params: SessionParams & { sessionId: string },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    // session/load 与 session/resume 都可能回放历史 update；期间屏蔽重放事件。
    this.replayingSessions.add(params.sessionId);
    try {
      await this.runWithControls(
        method,
        () => this.connection.agent.request(method, { ...params, mcpServers: params.mcpServers as unknown as McpServer[] }),
        { timeoutMs, ...(signal ? { signal } : {}) },
      );
    } finally {
      this.replayingSessions.delete(params.sessionId);
    }
  }

  loadSession(params: SessionParams & { sessionId: string }, timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    return this.restoreSession(AGENT_METHODS.session_load, params, timeoutMs, signal);
  }

  resumeSession(params: SessionParams & { sessionId: string }, timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    return this.restoreSession(AGENT_METHODS.session_resume, params, timeoutMs, signal);
  }

  async prompt(sessionId: string, text: string, signal?: AbortSignal): Promise<{ stopReason: string }> {
    const result = await this.runWithControls(
      AGENT_METHODS.session_prompt,
      () => this.connection.agent.request(AGENT_METHODS.session_prompt, { sessionId, prompt: [{ type: "text", text }] }),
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
    if (!signalProcessGroup(this.child.pid, signal)) {
      try { this.child.kill(signal); } catch { /* ignore */ }
    }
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
    // 不 unref 强杀定时器：会话关闭时宿主进程可能马上退出，必须留出时间送达 SIGKILL；子进程正常退出时清理。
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
      this.exitWaiters.push(() => { clearTimeout(timer); resolveWait(); });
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
