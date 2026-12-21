import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";

const nonEmpty = z.string().min(1);
const nonNegInt = z.int().min(0);
const posInt = z.int().min(1);

const GatewayConfigSchema = z.object({
  logLevel: z.enum(["debug", "info", "warn", "error"]),
  userName: nonEmpty,
  gatewaySocket: nonEmpty,
  ctlSocket: nonEmpty,
  socketGroupGid: nonNegInt,
  database: nonEmpty,
  consoleFilesDir: nonEmpty,
  workspaceDir: nonEmpty,
  tokenTtlMs: posInt,
  replayWindowMs: nonNegInt,
  messageRetentionMs: posInt,
  attachmentTimeoutMs: posInt,
  imageMaxBytes: nonNegInt,
  maintenanceNotice: nonEmpty,
  classifierEnabledDefault: z.boolean(),
  uiThreadEvents: z.boolean().default(false),
  http: z.object({ listen: z.string() }),
  platforms: z.strictObject({
    telegram: z.object({ botToken: nonEmpty }).optional(),
    qq: z.object({ appId: nonEmpty, clientSecret: nonEmpty, sandbox: z.boolean(), markdown: z.boolean() }).optional(),
    slack: z.object({ botToken: nonEmpty, appToken: nonEmpty }).optional(),
  }),
  console: z.object({ inputFd: nonNegInt, outputFd: nonNegInt }).optional(),
});

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;

class ConfigError extends Error {
  constructor(file: string, message: string) {
    super(`${file}: ${message}`);
    this.name = "ConfigError";
  }
}

export function parseConfig(file: string, text: string): GatewayConfig {
  const result = GatewayConfigSchema.safeParse(JSON.parse(text));
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    throw new ConfigError(file, `${path}${issue.message}`);
  }
  return result.data;
}

export function loadConfigFromArgs(argv: string[]): GatewayConfig {
  const { values } = parseArgs({ args: argv, options: { config: { type: "string" } }, strict: true });
  if (!values.config) {
    throw new Error("usage: main.js --config <gateway.json>");
  }
  return parseConfig(values.config, readFileSync(values.config, "utf8"));
}
