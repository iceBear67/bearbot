import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Chat } from "chat";
import { AgentState } from "./agent-state.ts";
import { BridgeServer } from "./bridge-server.ts";
import { Btw } from "./btw.ts";
import { Commands } from "./commands.ts";
import { loadConfigFromArgs, type GatewayConfig } from "./config.ts";
import { CtlServer } from "./ctl-server.ts";
import { openDb } from "./db/index.ts";
import { HttpServer } from "./http-server.ts";
import { Ingest } from "./ingest.ts";
import { createLogger, toChatLogger, type PinoLogger } from "./log.ts";
import { MessageLog } from "./message-log.ts";
import { Outbound } from "./outbound.ts";
import { Platforms } from "./platforms.ts";
import { UserProfiles } from "./profiles.ts";
import { Repo } from "./repo.ts";
import { createSqliteState } from "./state/sqlite-state.ts";
import { endOfLocalDay } from "./time.ts";
import { Tokens } from "./tokens.ts";

const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

function finishInterruptedDownloads(log: MessageLog, logger: PinoLogger): void {
  for (const row of log.pendingInbound()) {
    for (const a of row.payload.attachments) {
      if (a.path === undefined && a.error === undefined) a.error = "gateway 重启，附件没有下载完成";
    }
    delete row.payload.pending;
    log.updatePayload(row.seq, row.payload);
    logger.warn({ seq: row.seq }, "attachment download interrupted by a restart");
  }
}

function purgeRetention(cfg: GatewayConfig, log: MessageLog, logger: PinoLogger): void {
  const cutoff = Date.now() - cfg.messageRetentionMs;
  const rows = log.deleteOlderThan(cutoff);
  const dirs: string[] = [];
  if (existsSync(cfg.consoleFilesDir)) {
    for (const name of readdirSync(cfg.consoleFilesDir)) {
      const end = endOfLocalDay(name);
      if (end !== null && end <= cutoff) {
        rmSync(join(cfg.consoleFilesDir, name), { recursive: true, force: true });
        dirs.push(name);
      }
    }
  }
  if (rows > 0 || dirs.length > 0) logger.info({ rows, consoleFileDirs: dirs }, "retention purge");
}

async function main(): Promise<void> {
  const cfg = loadConfigFromArgs(process.argv.slice(2));
  const logger = createLogger(cfg.logLevel);
  const chatLogger = toChatLogger(logger);
  logger.info({ platforms: Object.keys(cfg.platforms), console: cfg.console !== undefined, pid: process.pid }, "gateway starting");

  const db = openDb(cfg.database);
  const log = new MessageLog(db);
  finishInterruptedDownloads(log, logger);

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
  const profiles = new UserProfiles({ cfg, platforms, log, logger });
  const bridge = new BridgeServer({ cfg, repo, log, outbound, platforms, profiles, agentState, logger });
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
    logger.info({ previous, state, reason }, "agent state");
    platforms.console?.printStatus(`agent：${previous !== null ? `${previous} → ` : ""}${state}${reason ? `（${reason}）` : ""}`);
    if (state === "running") bridge.pump();
  });

  const bot = new Chat({
    userName: cfg.userName,
    adapters: platforms.adapters,
    state: createSqliteState(db),
    concurrency: "concurrent",
    logger: chatLogger,
  });
  const onMsg = (thread: Parameters<Ingest["message"]>[0], message: Parameters<Ingest["message"]>[1]) => ingest.message(thread, message);
  bot.onDirectMessage(onMsg);
  bot.onNewMention(onMsg);
  bot.onNewMessage(/[\s\S]*/, onMsg);
  bot.onMessageUpdated(onMsg);
  bot.onSlashCommand((event) => ingest.command(event));
  bot.onAction((event) => ingest.action(event));
  bot.onReaction((event) => ingest.reaction(event));
  await bot.initialize();

  await ctl.listen();
  await bridge.listen();
  const webhookPlatforms = new Set([...platforms.names()].filter((name) => name !== "console"));
  const http = cfg.http.listen !== "" ? new HttpServer(cfg.http.listen, bot, webhookPlatforms, logger) : null;
  await http?.start();

  purgeRetention(cfg, log, logger);
  setInterval(() => purgeRetention(cfg, log, logger), RETENTION_INTERVAL_MS).unref();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutting down");
    await platforms.stopReceiving();
    await outbound.whenIdle();
    await http?.close();
    await bridge.close();
    await ctl.close();
    await bot.shutdown();
    db.$client.close();
    logger.info("gateway stopped");
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  logger.info("gateway ready");
}

await main();
