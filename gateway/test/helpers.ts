import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Chat } from "chat";
import { AgentState } from "../src/agent-state.ts";
import { BridgeServer } from "../src/bridge-server.ts";
import { Btw } from "../src/btw.ts";
import { Commands } from "../src/commands.ts";
import { parseConfig, type GatewayConfig } from "../src/config.ts";
import { CtlServer } from "../src/ctl-server.ts";
import { openDb, type Db } from "../src/db/index.ts";
import { Ingest } from "../src/ingest.ts";
import { createLogger, toChatLogger, type PinoLogger } from "../src/log.ts";
import { MessageLog } from "../src/message-log.ts";
import { Outbound } from "../src/outbound.ts";
import { createPlatformExtensions, type PlatformExtensions } from "../src/platform-extensions.ts";
import { Platforms } from "../src/platforms.ts";
import { UserProfiles } from "../src/profiles.ts";
import { platformOf, Repo } from "../src/repo.ts";
import { createLineReader } from "../src/rpc.ts";
import { createSqliteState } from "../src/state/sqlite-state.ts";
import { Tokens } from "../src/tokens.ts";

export const GATEWAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const MAIN_JS = join(GATEWAY_DIR, "dist", "main.js");
export const GATEWAY_TZ = process.env.TZ ?? "Asia/Shanghai";
export const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

export function gatewayDate(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: GATEWAY_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function requireBuild(): void {
  if (!existsSync(MAIN_JS)) {
    throw new Error(`${MAIN_JS} is missing: run "npm run build -w gateway" first`);
  }
}

export type Env = {
  root: string;
  workspace: string;
  dataDir: string;
  consoleFilesDir: string;
  configPath: string;
  gatewaySocket: string;
  ctlSocket: string;
  database: string;
  config: Record<string, unknown>;
};

export function makeEnv(overrides: Record<string, unknown> = {}): Env {
  const root = mkdtempSync("/tmp/bbgw");
  const workspace = join(root, "ws");
  const dataDir = join(root, "data");
  mkdirSync(workspace);
  mkdirSync(dataDir);
  const env: Env = {
    root,
    workspace,
    dataDir,
    consoleFilesDir: join(dataDir, "console-files"),
    configPath: join(root, "gateway.json"),
    gatewaySocket: join(root, "gw.sock"),
    ctlSocket: join(root, "ctl.sock"),
    database: join(dataDir, "gateway.db"),
    config: {},
  };
  env.config = {
    logLevel: "debug",
    userName: "bearbot",
    gatewaySocket: env.gatewaySocket,
    ctlSocket: env.ctlSocket,
    socketGroupGid: process.getgid!(),
    database: env.database,
    consoleFilesDir: env.consoleFilesDir,
    workspaceDir: workspace,
    tokenTtlMs: 600000,
    replayWindowMs: 600000,
    messageRetentionMs: 2592000000,
    attachmentTimeoutMs: 60000,
    imageMaxBytes: 5242880,
    maintenanceNotice: "bearbot 正在修复，暂时无法回复。",
    classifierEnabledDefault: true,
    uiThreadEvents: false,
    platforms: {},
    console: { inputFd: 3, outputFd: 4 },
    ...overrides,
  };
  writeConfig(env);
  return env;
}

export function writeConfig(env: Env): void {
  writeFileSync(env.configPath, JSON.stringify(env.config, null, 2));
}

export function removeEnv(env: Env): void {
  rmSync(env.root, { recursive: true, force: true });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitFor<T>(what: string, check: () => Promise<T | undefined> | T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v !== undefined) {
      return v;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await sleep(20);
  }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b[=>]|\r/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

export class GatewayProcess {
  readonly child: ChildProcess;
  consoleOut = "";
  logOut = "";
  exitCode: number | null = null;
  exitSignal: NodeJS.Signals | null = null;
  readonly exited: Promise<void>;

  constructor(
    readonly env: Env,
    options: { console?: boolean; env?: Record<string, string> } = {},
  ) {
    const withConsole = options.console ?? true;
    this.child = spawn(process.execPath, [MAIN_JS, "--config", env.configPath], {
      cwd: GATEWAY_DIR,
      stdio: withConsole ? ["ignore", "pipe", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: env.dataDir, TZ: GATEWAY_TZ, ...options.env },
    });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (d: string) => (this.logOut += d));
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (d: string) => (this.logOut += d));
    if (withConsole) {
      const out = this.child.stdio[4] as Readable;
      out.setEncoding("utf8");
      out.on("data", (d: string) => (this.consoleOut += d));
    }
    this.exited = new Promise((resolve) => {
      this.child.on("exit", (code, signal) => {
        this.exitCode = code;
        this.exitSignal = signal;
        resolve();
      });
    });
  }

  get consoleIn(): Writable {
    return this.child.stdio[3] as Writable;
  }

  type(line: string): void {
    this.consoleIn.write(`${line}\n`);
  }

  endInput(): void {
    this.consoleIn.end();
  }

  async waitConsole(pattern: RegExp, from = 0, timeoutMs = 10_000): Promise<RegExpMatchArray> {
    return waitFor(`console output ${pattern} in:\n${this.consoleOut.slice(from)}\n--- log tail ---\n${this.logOut.slice(-3000)}`, () => {
      const m = this.consoleOut.slice(from).match(pattern);
      return m ?? undefined;
    }, timeoutMs);
  }

  async waitLog(pattern: RegExp, timeoutMs = 10_000): Promise<void> {
    await waitFor(`log ${pattern}`, () => (pattern.test(this.logOut) ? true : undefined), timeoutMs);
  }

  async ready(): Promise<void> {
    await this.waitLog(/"msg":"gateway ready"/);
  }

  async stop(): Promise<void> {
    if (this.exitCode === null && this.exitSignal === null) {
      this.child.kill("SIGTERM");
      await this.exited;
    }
  }

  kill(): Promise<void> {
    if (this.exitCode === null && this.exitSignal === null) {
      this.child.kill("SIGKILL");
    }
    return this.exited;
  }
}

export type RpcErrorValue = { code: number; message: string };

export class RpcCallError extends Error {
  constructor(readonly error: RpcErrorValue) {
    super(`${error.code}: ${error.message}`);
  }
}

type Notification = { method: string; params: any };

export class RpcPeer {
  private nextId = 1;
  private readonly pending = new Map<string | number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly notifications: Notification[] = [];
  readonly requests: { id: string | number; method: string; params: any }[] = [];
  closed = false;
  readonly closedPromise: Promise<void>;

  private constructor(
    private readonly socket: Socket,
    private readonly idPrefix: string,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", createLineReader((line) => this.onLine(line)));
    this.closedPromise = new Promise((resolve) => {
      socket.on("close", () => {
        this.closed = true;
        for (const p of this.pending.values()) p.reject(new Error("closed"));
        this.pending.clear();
        resolve();
      });
    });
    socket.on("error", () => {});
  }

  static connect(path: string, idPrefix = ""): Promise<RpcPeer> {
    return new Promise((resolve, reject) => {
      const socket = connect(path);
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(new RpcPeer(socket, idPrefix));
      });
    });
  }

  request(method: string, params: unknown = {}): Promise<any> {
    if (this.closed || this.socket.destroyed) return Promise.reject(new Error("closed"));
    const n = this.nextId++;
    const id = this.idPrefix ? `${this.idPrefix}${n}` : n;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async requestError(method: string, params: unknown = {}): Promise<RpcErrorValue> {
    try {
      const result = await this.request(method, params);
      throw new Error(`expected an error from ${method}, got ${JSON.stringify(result)}`);
    } catch (e) {
      if (e instanceof RpcCallError) {
        return e.error;
      }
      throw e;
    }
  }

  messages(): any[] {
    return this.notifications.filter((n) => n.method === "message").map((n) => n.params);
  }

  async waitNotification(method: string, predicate: (params: any) => boolean = () => true, timeoutMs = 10_000): Promise<any> {
    return waitFor(
      `notification ${method}; got ${JSON.stringify(this.notifications.map((n) => n.method))}`,
      () => this.notifications.find((n) => n.method === method && predicate(n.params))?.params,
      timeoutMs,
    );
  }

  async waitMessage(predicate: (m: any) => boolean, timeoutMs = 10_000): Promise<any> {
    return this.waitNotification("message", predicate, timeoutMs);
  }

  async waitRequest(method: string, timeoutMs = 10_000): Promise<any> {
    return waitFor(`request ${method}`, () => this.requests.find((r) => r.method === method)?.params, timeoutMs);
  }

  async waitRequestEntry(method: string, n = 0, timeoutMs = 10_000): Promise<{ id: string | number; params: any }> {
    return waitFor(`request ${method} #${n}`, () => this.requests.filter((r) => r.method === method)[n], timeoutMs);
  }

  respond(id: string | number, answer: { result: unknown } | { error: string }): void {
    if (this.closed || this.socket.destroyed) return;
    const body = "result" in answer ? { result: answer.result } : { error: { code: -32000, message: answer.error } };
    this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
  }

  close(): Promise<void> {
    if (!this.closed && !this.socket.destroyed) this.socket.end();
    return this.closedPromise;
  }

  private onLine(line: string): void {
    const msg = JSON.parse(line);
    if (typeof msg.method === "string" && msg.id !== undefined) {
      this.requests.push({ id: msg.id, method: msg.method, params: msg.params });
    } else if (typeof msg.method === "string") {
      this.notifications.push({ method: msg.method, params: msg.params });
    } else {
      const p = this.pending.get(msg.id);
      if (!p) throw new Error(`response to unknown id ${msg.id}`);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new RpcCallError(msg.error));
      else p.resolve(msg.result);
    }
  }
}

export async function connectDaemon(env: Env, state = "running"): Promise<RpcPeer> {
  const ctl = await RpcPeer.connect(env.ctlSocket, "d");
  await ctl.request("hello", {});
  await ctl.request("agent.state", { state, reason: null });
  return ctl;
}

export async function connectBridge(env: Env, ackedSeq?: number, done?: number[]): Promise<{ peer: RpcPeer; hello: any }> {
  const peer = await RpcPeer.connect(env.gatewaySocket);
  const hello = await peer.request("hello", { ...(ackedSeq === undefined ? {} : { ackedSeq }), ...(done === undefined ? {} : { done }) });
  return { peer, hello };
}

export const CLOCK = "\\d{2}:\\d{2}:\\d{2}";

export function gatewayHarness() {
  const cleanups: (() => Promise<void> | void)[] = [];
  const cleanup = async (): Promise<void> => {
    const errors: unknown[] = [];
    while (cleanups.length > 0) {
      try {
        await cleanups.pop()!();
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "test cleanup failed");
  };
  const track = <T extends { close(): Promise<void> }>(peer: T): T => {
    cleanups.push(() => peer.close());
    return peer;
  };
  const start = async (
    overrides: Record<string, unknown> = {},
    env?: Env,
    processOptions?: { console?: boolean; env?: Record<string, string> },
  ): Promise<{ env: Env; gw: GatewayProcess }> => {
    const e = env ?? makeEnv(overrides);
    if (!env) cleanups.push(() => removeEnv(e));
    const gw = new GatewayProcess(e, processOptions);
    cleanups.push(() => gw.kill());
    await gw.ready();
    return { env: e, gw };
  };
  return { cleanups, cleanup, track, start };
}

export function makeTestConfig(root: string, name: string, overrides: Record<string, unknown> = {}): GatewayConfig {
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  return parseConfig(
    name,
    JSON.stringify({
      logLevel: "error",
      userName: "bearbot",
      gatewaySocket: join(root, "gw.sock"),
      ctlSocket: join(root, "ctl.sock"),
      socketGroupGid: process.getgid!(),
      database: join(root, "gateway.db"),
      consoleFilesDir: join(root, "console-files"),
      workspaceDir: workspace,
      tokenTtlMs: 600000,
      replayWindowMs: 600000,
      messageRetentionMs: 2592000000,
      attachmentTimeoutMs: 60000,
      imageMaxBytes: 5242880,
      maintenanceNotice: "bearbot 正在修复，暂时无法回复。",
      classifierEnabledDefault: true,
      platforms: {},
      ...overrides,
    }),
  );
}

export function putBinding(
  repo: Repo,
  channelId: string,
  overrides: Partial<Omit<Parameters<Repo["putBinding"]>[0], "channelId">> = {},
): void {
  repo.putBinding({
    channelId,
    platform: platformOf(channelId),
    channelName: null,
    trigger: "all",
    prefix: null,
    replyMode: "final",
    interrupt: "queue",
    createdBy: "test",
    ...overrides,
  });
}

export type InProcessGateway = {
  root: string;
  cfg: GatewayConfig;
  logger: PinoLogger;
  db: Db;
  log: MessageLog;
  platforms: Platforms;
  repo: Repo;
  tokens: Tokens;
  agentState: AgentState;
  outbound: Outbound;
  platformExtensions: PlatformExtensions;
  profiles: UserProfiles;
  bridge: BridgeServer;
  ctl: CtlServer;
  commands: Commands;
  btw: Btw;
  ingest: Ingest;
  bot: Chat | null;
  peer: RpcPeer | null;
  ctlPeer: RpcPeer | null;
  close(): Promise<void>;
};

export async function createInProcessGateway(options: {
  prefix: string;
  name: string;
  config?: Record<string, unknown>;
  running?: boolean;
  withChat?: boolean;
  listenBridge?: boolean;
  listenCtl?: boolean;
  beforeInit?: (ctx: { platforms: Platforms; repo: Repo; log: MessageLog; cfg: GatewayConfig }) => void;
}): Promise<InProcessGateway> {
  const root = mkdtempSync(options.prefix);
  const cfg = makeTestConfig(root, options.name, options.config);
  const logger = createLogger("silent");
  const chatLogger = toChatLogger(logger);
  const db = openDb(cfg.database);
  const log = new MessageLog(db);
  const platforms = new Platforms(cfg, logger, chatLogger);
  const repo = new Repo(db, {
    consoleEnabled: cfg.console !== undefined,
    classifierEnabledDefault: cfg.classifierEnabledDefault,
    platforms: platforms.names(),
  });
  if (cfg.console) repo.ensureConsoleBinding();
  const tokens = new Tokens(db);
  const agentState = new AgentState(repo);
  const outbound = new Outbound(platforms, log, repo, logger, cfg.workspaceDir);
  const platformExtensions = createPlatformExtensions({ platforms, repo });
  const profiles = new UserProfiles({ cfg, platforms, log, logger });
  const bridge = new BridgeServer({ cfg, repo, log, outbound, platforms, platformExtensions, profiles, agentState, logger });
  const ctl = new CtlServer({
    cfg,
    repo,
    log,
    tokens,
    outbound,
    platforms,
    agentState,
    notifier: bridge,
    drain: () => platforms.stopReceiving(),
    logger,
  });
  if (cfg.uiThreadEvents) log.onInsert((row) => ctl.notifyThreadEvent(row));
  const commands = new Commands({ cfg, repo, outbound, platforms, agentState, daemon: ctl, notifier: bridge, logger });
  const btw = new Btw({ repo, outbound, agentState, asker: bridge, logger });
  const ingest = new Ingest({ cfg, repo, log, tokens, commands, btw, outbound, agentState, delivery: bridge, logger });

  agentState.onChange(({ previous, state, reason }) => {
    platforms.console?.printStatus(`agent：${previous !== null ? `${previous} → ` : ""}${state}${reason ? `（${reason}）` : ""}`);
    if (state === "running") bridge.pump();
  });
  if (options.running !== false) agentState.update("running", null);

  options.beforeInit?.({ platforms, repo, log, cfg });

  let bot: Chat | null = null;
  if (options.withChat !== false) {
    bot = new Chat({ userName: cfg.userName, adapters: platforms.adapters, state: createSqliteState(db), concurrency: "concurrent", logger: chatLogger });
    const onMsg = (thread: Parameters<Ingest["message"]>[0], message: Parameters<Ingest["message"]>[1]) => ingest.message(thread, message);
    bot.onDirectMessage(onMsg);
    bot.onNewMention(onMsg);
    bot.onNewMessage(/[\s\S]*/, onMsg);
    bot.onMessageUpdated(onMsg);
    bot.onSlashCommand((event) => ingest.command(event));
    bot.onAction((event) => ingest.action(event));
    bot.onReaction((event) => ingest.reaction(event));
    await bot.initialize();
  }

  let peer: RpcPeer | null = null;
  if (options.listenBridge) {
    await bridge.listen();
    peer = await RpcPeer.connect(cfg.gatewaySocket);
    await peer.request("hello", {});
  }

  let ctlPeer: RpcPeer | null = null;
  if (options.listenCtl) {
    await ctl.listen();
    ctlPeer = await RpcPeer.connect(cfg.ctlSocket);
  }

  return {
    root,
    cfg,
    logger,
    db,
    log,
    platforms,
    repo,
    tokens,
    agentState,
    outbound,
    platformExtensions,
    profiles,
    bridge,
    ctl,
    commands,
    btw,
    ingest,
    bot,
    peer,
    ctlPeer,
    async close() {
      const steps: (() => Promise<void> | void)[] = [
        () => peer?.close(),
        () => ctlPeer?.close(),
        () => bridge.close(),
        () => ctl.close(),
        () => platforms.stopReceiving(),
        () => bot?.shutdown(),
        () => db.$client.close(),
        () => rmSync(root, { recursive: true, force: true }),
      ];
      const errors: unknown[] = [];
      for (const step of steps) {
        try {
          await step();
        } catch (e) {
          errors.push(e);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "in-process gateway close failed");
    },
  };
}
