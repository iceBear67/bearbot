import { createServer, type Server, type Socket } from "node:net";
import { z } from "zod";
import type { AgentState } from "./agent-state.ts";
import type { ChangeNotifier, DaemonClient } from "./commands.ts";
import type { GatewayConfig } from "./config.ts";
import type { PinoLogger } from "./log.ts";
import type { MessageLog, MessageRow, ThreadAggregate } from "./message-log.ts";
import type { Outbound } from "./outbound.ts";
import type { Platforms } from "./platforms.ts";
import { CONSOLE_OPERATOR, platformOf, type Repo } from "./repo.ts";
import { APP_ERROR, JsonRpcConnection, RpcError, closeServer, listenUnix, nonEmptyString, parseParams, type RequestHandler } from "./rpc.ts";
import { isoLocal } from "./time.ts";
import type { Tokens } from "./tokens.ts";
import { AGENT_WIRE_STATES, type InboundPayload, type OutboundPayload } from "./types.ts";

function formatThreadMessage(row: MessageRow) {
  if (row.direction === "in") {
    const p = row.payload as InboundPayload;
    return {
      seq: row.seq,
      direction: row.direction,
      kind: row.kind,
      threadId: row.threadId,
      channelId: row.channelId,
      messageId: row.messageId,
      createdAt: row.createdAt,
      quoteId: row.quoteId,
      platform: p.platform,
      channel: p.channel,
      sender: p.sender,
      time: p.time,
      text: p.text,
      edited: p.edited,
      trigger: p.trigger,
      mentionsBot: p.mentionsBot,
      replyTo: p.replyTo ?? null,
      command: p.command ?? null,
      reaction: p.reaction ?? null,
      attachments: p.attachments ?? [],
    };
  }
  const p = row.payload as OutboundPayload;
  return {
    seq: row.seq,
    direction: row.direction,
    kind: row.kind,
    threadId: row.threadId,
    channelId: row.channelId,
    messageId: row.messageId,
    createdAt: row.createdAt,
    quoteId: row.quoteId,
    platform: p.platform,
    channel: p.channel,
    sender: { id: "bot", name: "bearbot", role: "admin", isBot: true },
    time: isoLocal(new Date(row.createdAt)),
    text: p.text,
    edited: false,
    trigger: false,
    mentionsBot: false,
    replyTo: null,
    command: null,
    reaction: null,
    attachments: p.attachments ?? [],
  };
}

const CHANNEL_NAME_RESOLVE_TIMEOUT_MS = 3000;

function qqC2cNameFromLog(channelId: string, log: MessageLog): string | null {
  if (!channelId.startsWith("qq:c2c/")) return null;
  const openId = channelId.slice("qq:c2c/".length);
  if (openId === "") return null;
  const sender = log.lastSender(`qq:${openId}`);
  return sender && sender.name !== "" && sender.name !== openId ? sender.name : null;
}

function cachedPlatformChannelName(platform: string, channelId: string, platforms: Platforms, log: MessageLog): string | null {
  if (platform === "qq") return platforms.qq?.cachedChannelName(channelId) ?? qqC2cNameFromLog(channelId, log);
  if (platform === "slack") return platforms.slack?.cachedChannelName(channelId) ?? null;
  return null;
}

async function resolveMissingChannelNames(
  aggs: readonly ThreadAggregate[],
  repo: Repo,
  platforms: Platforms,
  log: MessageLog,
  notifier: ChangeNotifier,
): Promise<Map<string, string | null>> {
  let bindingsUpdated = false;
  const cachedNames = new Map<string, string | null>();
  const tasks = new Map<string, Promise<void>>();

  for (const agg of aggs) {
    const b = repo.binding(agg.channelId);
    const platform = b?.platform ?? platformOf(agg.channelId);
    const lastPayloadName =
      agg.lastRow === null
        ? null
        : agg.lastRow.direction === "in"
          ? ((agg.lastRow.payload as InboundPayload).channel.name ?? null)
          : ((agg.lastRow.payload as OutboundPayload).channel.name ?? null);

    if (b?.channelName) continue;
    if (lastPayloadName) continue;

    let cached = cachedNames.get(agg.channelId);
    if (cached === undefined) {
      cached = cachedPlatformChannelName(platform, agg.channelId, platforms, log);
      cachedNames.set(agg.channelId, cached);
    }
    if (cached !== null) {
      if (repo.setBindingChannelNameIfNull(agg.channelId, cached)) bindingsUpdated = true;
      continue;
    }

    if (tasks.has(agg.channelId)) continue;
    const adapter = platform === "qq" ? platforms.qq : platform === "slack" ? platforms.slack : null;
    if (!adapter) continue;

    const channelId = agg.channelId;
    tasks.set(
      channelId,
      adapter.refreshChannelName(channelId).then((resolved) => {
        if (resolved !== null) {
          cachedNames.set(channelId, resolved);
          if (repo.setBindingChannelNameIfNull(channelId, resolved)) {
            bindingsUpdated = true;
          }
        }
      }),
    );
  }

  if (tasks.size > 0) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(tasks.values()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CHANNEL_NAME_RESOLVE_TIMEOUT_MS);
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));
  }

  if (bindingsUpdated) notifier.bindingsChanged();
  return cachedNames;
}

function formatThreadSummary(
  agg: ThreadAggregate,
  repo: Repo,
  platforms: Platforms,
  log: MessageLog,
  cachedNames?: ReadonlyMap<string, string | null>,
) {
  const b = repo.binding(agg.channelId);
  const lastRow = agg.lastRow;
  let platform = b?.platform ?? platformOf(agg.channelId);
  let channelName = b?.channelName ?? null;
  let isDM = false;
  let lastText = "";
  let lastSenderName = "";
  let lastDirection: "in" | "out" | null = null;
  if (lastRow) {
    lastDirection = lastRow.direction;
    if (lastRow.direction === "in") {
      const p = lastRow.payload as InboundPayload;
      platform = p.platform || platform;
      channelName = channelName ?? p.channel.name ?? null;
      isDM = p.channel.isDM;
      lastText = p.text;
      lastSenderName = p.sender.name;
    } else {
      const p = lastRow.payload as OutboundPayload;
      platform = p.platform || platform;
      channelName = channelName ?? p.channel.name ?? null;
      isDM = p.channel.isDM;
      lastText = p.text;
      lastSenderName = "bearbot";
    }
  }
  if (channelName === null) {
    if (cachedNames?.has(agg.channelId)) {
      channelName = cachedNames.get(agg.channelId) ?? null;
    } else {
      channelName = cachedPlatformChannelName(platform, agg.channelId, platforms, log);
    }
  }
  return {
    threadId: agg.threadId,
    channelId: agg.channelId,
    platform,
    channelName,
    isDM,
    bound: b !== undefined,
    trigger: b?.trigger ?? null,
    replyMode: b?.replyMode ?? null,
    interrupt: b?.interrupt ?? null,
    lastSeq: agg.lastSeq,
    lastActiveAt: agg.lastActiveAt,
    inboundCount: agg.inboundCount,
    outboundCount: agg.outboundCount,
    messageCount: agg.messageCount,
    lastDirection,
    lastSenderName,
    lastText: lastText.slice(0, 200),
  };
}

export class CtlServer implements DaemonClient {
  private readonly server: Server;
  private conn: JsonRpcConnection | null = null;

  constructor(
    private readonly deps: {
      cfg: GatewayConfig;
      repo: Repo;
      log: MessageLog;
      tokens: Tokens;
      outbound: Outbound;
      platforms: Platforms;
      agentState: AgentState;
      notifier: ChangeNotifier;
      drain: () => Promise<void>;
      logger: PinoLogger;
    },
  ) {
    this.server = createServer((socket) => this.accept(socket));
  }

  async listen(): Promise<void> {
    await listenUnix(this.server, this.deps.cfg.ctlSocket, 0o600);
    this.deps.logger.info({ socket: this.deps.cfg.ctlSocket }, "gateway-ctl.sock listening");
  }

  async close(): Promise<void> {
    this.conn?.destroy();
    await closeServer(this.server);
  }

  async request(method: string, params: object): Promise<unknown> {
    if (!this.conn || this.conn.closed) throw new RpcError(APP_ERROR, "bearbotd 没有连接 gateway，请稍后再试");
    return this.conn.request(method, params);
  }

  notify(method: string, params: unknown): void {
    if (this.conn && !this.conn.closed) this.conn.notify(method, params);
  }

  notifyThreadEvent(row: MessageRow): void {
    if (!this.conn || this.conn.closed) return;
    const agg = this.deps.log.threadSummary(row.threadId);
    const thread = agg ? formatThreadSummary(agg, this.deps.repo, this.deps.platforms, this.deps.log) : null;
    this.notify("ui.threadEvent", { thread, message: formatThreadMessage(row) });
  }

  private accept(socket: Socket): void {
    const { logger } = this.deps;
    if (this.conn && !this.conn.closed) {
      logger.warn("second gateway-ctl.sock connection refused");
      socket.destroy();
      return;
    }
    const conn = new JsonRpcConnection(socket, { name: "gateway-ctl.sock", logger, idPrefix: "g", requests: this.handlers() });
    this.conn = conn;
    logger.info("bearbotd connected to gateway-ctl.sock");
    conn.onClosed(() => {
      if (this.conn === conn) this.conn = null;
      logger.info("bearbotd disconnected from gateway-ctl.sock");
    });
  }

  private handlers(): Record<string, RequestHandler> {
    const { cfg, repo, log, tokens, outbound, platforms, agentState, notifier, drain, logger } = this.deps;
    const rpc =
      <S extends z.ZodType>(schema: S, fn: (p: z.infer<S>) => unknown): RequestHandler =>
      (params) =>
        fn(parseParams(schema, params));

    return {
      hello: () => ({}),
      "platforms.status": () => ({ platforms: platforms.statuses() }),
      "admin.list": () => ({ admins: repo.adminInfos() }),

      "admin.createToken": rpc(z.object({ ttlMs: z.int().min(1).nullish() }), ({ ttlMs }) => {
        const { token, expiresAt } = tokens.create(ttlMs ?? cfg.tokenTtlMs);
        logger.info({ expiresAt: expiresAt.toISOString() }, "admin token created");
        return { token, expiresAt: isoLocal(expiresAt) };
      }),

      "admin.revoke": rpc(z.object({ identity: nonEmptyString }), ({ identity }) => {
        if (identity === CONSOLE_OPERATOR && repo.isBuiltinAdmin(identity)) throw new RpcError(APP_ERROR, "内置管理员不能撤销");
        if (!repo.removeAdmin(identity)) throw new RpcError(APP_ERROR, `${identity} 不是管理员`);
        notifier.adminsChanged();
        return {};
      }),

      "agent.state": rpc(z.object({ state: z.enum(AGENT_WIRE_STATES), reason: z.string().nullish() }), ({ state, reason }) => {
        agentState.update(state, reason ?? null);
        return {};
      }),

      notify: rpc(z.object({ text: nonEmptyString }), async ({ text }) => {
        await Promise.all(
          repo.notifyThreads().map(async (thread) => {
            try {
              await outbound.post(thread, { text });
            } catch (e) {
              logger.error({ thread, err: e }, "notify to an admin thread failed");
            }
          }),
        );
        return {};
      }),

      drain: async () => {
        await drain();
        logger.info("drained: no more events are received");
        return {};
      },

      "threads.stats": rpc(z.object({}), () => log.threadStats()),

      "threads.list": rpc(z.object({ limit: z.int().min(1).max(500).optional(), search: z.string().optional() }), async ({ limit, search }) => {
        const stats = log.threadStats();
        const q = search?.trim().toLowerCase() ?? "";
        const fetchLimit = q ? 500 : (limit ?? 100);
        const aggs = log.listThreads(fetchLimit);
        const cachedNames = await resolveMissingChannelNames(aggs, repo, platforms, log, notifier);
        let threads = aggs.map((agg) => formatThreadSummary(agg, repo, platforms, log, cachedNames));
        if (q) {
          threads = threads
            .filter(
              (t) =>
                t.threadId.toLowerCase().includes(q) ||
                t.channelId.toLowerCase().includes(q) ||
                (t.channelName ?? "").toLowerCase().includes(q) ||
                t.lastText.toLowerCase().includes(q),
            )
            .slice(0, limit ?? 100);
        }
        return { ...stats, threads };
      }),

      "threads.messages": rpc(
        z.object({
          threadId: nonEmptyString,
          limit: z.int().min(1).max(200).optional(),
          before: z.int().min(1).optional(),
          search: z.string().optional(),
        }),
        async ({ threadId, limit, before, search }) => {
          const agg = log.threadSummary(threadId);
          const cachedNames = agg ? await resolveMissingChannelNames([agg], repo, platforms, log, notifier) : undefined;
          const { rows, hasMore } = log.threadMessages(threadId, limit ?? 50, before, search);
          return {
            thread: agg ? formatThreadSummary(agg, repo, platforms, log, cachedNames) : null,
            messages: rows.map(formatThreadMessage),
            hasMore,
          };
        },
      ),

      "threads.rename": rpc(
        z.object({
          threadId: nonEmptyString,
          channelName: z.string().nullable(),
        }),
        async ({ threadId, channelName }) => {
          const agg = log.threadSummary(threadId);
          const channelId = agg?.channelId ?? platforms.adapterFor(threadId)?.channelIdFromThreadId(threadId) ?? threadId;
          if (!repo.binding(channelId)) {
            throw new RpcError(APP_ERROR, "该频道当前未绑定，无法修改名称");
          }
          const nextName = channelName?.trim() || null;
          repo.updateBindingChannelName(channelId, nextName);
          if (nextName === null && platformOf(channelId) === "qq") {
            platforms.qq?.clearChannelNameFailure(channelId);
          }
          notifier.bindingsChanged();
          const cachedNames = agg && nextName === null ? await resolveMissingChannelNames([agg], repo, platforms, log, notifier) : undefined;
          return {
            thread: agg ? formatThreadSummary(agg, repo, platforms, log, cachedNames) : null,
          };
        },
      ),
    };
  }
}
