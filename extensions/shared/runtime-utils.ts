import type { Api, AssistantMessage, Context, Model, Tool } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  ModelRuntime,
  truncateHead,
  type AgentToolResult,
  type CreateAgentSessionOptions,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const errorDetail = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

export function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

// Node.js replaces larger delays with a 1 ms timer.
export const MAX_TIMEOUT_MS = 2_147_483_647;

export function parseTimeoutMs(value: unknown, field = "timeoutMs", defaultMs?: number): number {
  const ms = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof ms === "number" && ms > MAX_TIMEOUT_MS) {
    throw new Error(`${field} 不能超过 ${MAX_TIMEOUT_MS} 毫秒`);
  }
  const parsed = parsePositiveInt(ms) ?? defaultMs;
  if (parsed === undefined) throw new Error(`${field} 必须是正整数（毫秒）`);
  return parsed;
}

export function formatTimeout(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  if (ms % 1000 === 0) return `${ms / 1000} 秒`;
  return `${ms} 毫秒`;
}

export function resolveNotificationOrigin(
  runOrigin: string | null | undefined,
  turnOrigin: string | null | undefined,
  envValue?: string,
): string {
  for (const candidate of [runOrigin, turnOrigin, envValue]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed !== "") return trimmed;
    }
  }
  return "";
}

export const textToolResult = (text: string, details: unknown = undefined): AgentToolResult<unknown> =>
  ({ content: [{ type: "text", text }], details });

export function toolResult(text: string, details: unknown = undefined): AgentToolResult<unknown> {
  const t = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  return textToolResult(t.truncated ? `${t.content}\n…（输出已截断）` : t.content, details);
}

export function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined || pid <= 0) return false;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

interface LimiterWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/** 支持 AbortSignal 取消的并发槽位限制器。 */
export class ConcurrencyLimiter {
  private activeCount = 0;
  private readonly waiters: LimiterWaiter[] = [];

  constructor(private readonly limit: number, private readonly abortFallback = "已取消") {}

  get active(): number {
    return this.activeCount;
  }

  tryAcquire(): boolean {
    if (this.activeCount >= this.limit) return false;
    this.activeCount += 1;
    return true;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(this.abortFallback));
    }
    if (this.tryAcquire()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        waiter.cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error(this.abortFallback));
      };
      const waiter: LimiterWaiter = {
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    while (this.activeCount < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      this.activeCount += 1;
      next.cleanup();
      next.resolve();
    }
  }

  async run<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  rejectAll(error: Error): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(error);
    }
  }

  reset(): void {
    this.activeCount = 0;
  }
}

export async function modelRuntimeOptions(
  modelRegistry: ExtensionContext["modelRegistry"],
  provider: string,
): Promise<Pick<CreateAgentSessionOptions, "modelRuntime">> {
  const nativeProvider = modelRegistry.getRegisteredNativeProvider(provider);
  const providerConfig = modelRegistry.getRegisteredProviderConfig(provider);
  const runtimeKey = modelRegistry.getProviderAuthStatus(provider).source === "runtime";
  if (!nativeProvider && !providerConfig && !runtimeKey) return {};
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
  if (nativeProvider) modelRuntime.registerNativeProvider(nativeProvider);
  else if (providerConfig) modelRuntime.registerProvider(provider, providerConfig);
  await modelRuntime.refresh({ allowNetwork: false });
  if (runtimeKey) {
    const apiKey = await modelRegistry.getApiKeyForProvider(provider);
    if (apiKey === undefined) throw new Error(`服务 ${provider} 的运行时 API key 读取失败`);
    await modelRuntime.setRuntimeApiKey(provider, apiKey);
  }
  return { modelRuntime };
}

type CompleteOptions = NonNullable<Parameters<ExtensionContext["modelRegistry"]["complete"]>[2]>;

export async function completeSingleTurn(
  modelRegistry: ExtensionContext["modelRegistry"],
  model: Model<Api>,
  params: {
    systemPrompt: string;
    text: string;
    tools?: Tool[];
    signal?: AbortSignal;
    timeoutMs?: number;
    options?: Omit<CompleteOptions, "signal">;
  },
): Promise<{ message: AssistantMessage; timedOut: boolean }> {
  const timeout = params.timeoutMs !== undefined ? AbortSignal.timeout(params.timeoutMs) : undefined;
  const signal = timeout && params.signal
    ? AbortSignal.any([timeout, params.signal])
    : (timeout ?? params.signal);
  const context: Context = {
    systemPrompt: params.systemPrompt,
    messages: [{ role: "user", content: [{ type: "text", text: params.text }], timestamp: Date.now() }],
    ...(params.tools ? { tools: params.tools } : {}),
  };
  const message = await modelRegistry.complete(model, context, {
    ...params.options,
    ...(signal ? { signal } : {}),
  });
  return { message, timedOut: timeout?.aborted ?? false };
}

export function createDiagnosticThrottle(
  bearbot: { diagnostic(entry: { level: "error" | "warning"; message: string; detail?: string }): void },
  prefix: string,
  intervalMs = 60_000,
): (message: string, detail?: string) => void {
  let lastDiagnosticAt = 0;
  return (message: string, detail?: string): void => {
    const now = Date.now();
    if (now - lastDiagnosticAt < intervalMs) return;
    lastDiagnosticAt = now;
    try {
      bearbot.diagnostic({
        level: "warning",
        message: `${prefix}：${message}`,
        ...(detail === undefined ? {} : { detail }),
      });
    } catch {
      // 试运行或未连接时丢弃诊断。
    }
  };
}

export function useEventRuntime<T>(
  pi: ExtensionAPI,
  eventName: string,
  options: { name: string; helperName: string; required: { notLoaded: string; notConnected: string } },
): { getRuntime(): T };
export function useEventRuntime<T>(
  pi: ExtensionAPI,
  eventName: string,
  options: { name: string; helperName: string; required?: undefined },
): { getRuntime(): T | null };
export function useEventRuntime<T>(
  pi: ExtensionAPI,
  eventName: string,
  options: { name: string; helperName: string; required?: { notLoaded: string; notConnected: string } },
): { getRuntime(): T | null } {
  if (typeof options?.name !== "string" || options.name.trim() === "") {
    throw new Error(`${options.helperName} 需要非空的 name`);
  }
  const { name, required } = options;
  let api: T | undefined;

  pi.on("session_start", () => {
    if (api) return;
    let answered: T | undefined;
    pi.events.emit(eventName, {
      apiVersion: 1,
      name,
      resolve: (value: T) => {
        if (answered === undefined) answered = value;
      },
    });
    if (!answered) {
      if (required) throw new Error(required.notLoaded);
      return;
    }
    api = answered;
  });

  return {
    getRuntime(): T | null {
      if (!api) {
        if (required) throw new Error(required.notConnected);
        return null;
      }
      return api;
    },
  };
}
