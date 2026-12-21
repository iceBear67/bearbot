import { pino, type Logger as PinoLogger } from "pino";
import type { Logger as ChatLogger } from "chat";

export type { PinoLogger };
export type LogObserver = (level: "debug" | "info" | "warn" | "error", message: string, args: unknown[]) => void;

export function createLogger(level: string): PinoLogger {
  return pino({
    level,
    base: { component: "gateway" },
    serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
  });
}

function fields(args: unknown[]): object {
  if (args.length === 0) return {};
  if (args.length === 1) {
    const [only] = args;
    if (only instanceof Error) return { error: only };
    if (typeof only === "object" && only !== null) return only;
  }
  return { args };
}

export function toChatLogger(base: PinoLogger): ChatLogger {
  return {
    child: (prefix: string) => toChatLogger(base.child({ scope: prefix })),
    debug: (message: string, ...args: unknown[]) => base.debug(fields(args), message),
    info: (message: string, ...args: unknown[]) => base.info(fields(args), message),
    warn: (message: string, ...args: unknown[]) => base.warn(fields(args), message),
    error: (message: string, ...args: unknown[]) => base.error(fields(args), message),
  };
}

export function observedLogger(inner: ChatLogger, observer: LogObserver): ChatLogger {
  const wrap = (level: "debug" | "info" | "warn" | "error") => (message: string, ...args: unknown[]) => {
    inner[level](message, ...args);
    observer(level, message, args);
  };
  return {
    child: (prefix: string) => observedLogger(inner.child(prefix), observer),
    debug: wrap("debug"),
    info: wrap("info"),
    warn: wrap("warn"),
    error: wrap("error"),
  };
}

export function errorText(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    return typeof code === "string" && code !== "" && !e.message.includes(code) ? `${code}: ${e.message}` : e.message;
  }
  return String(e);
}
