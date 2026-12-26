import { readFileSync, realpathSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { isCardElement, type CardElement } from "chat";
import { z } from "zod";
import type { AgentState } from "./agent-state.ts";
import type { BtwAsker, BtwParams } from "./btw.ts";
import type { ChangeNotifier } from "./commands.ts";
import type { GatewayConfig } from "./config.ts";
import type { Delivery } from "./ingest.ts";
import { errorText, type PinoLogger } from "./log.ts";
import type { InboundRow, MessageLog, MessageRow } from "./message-log.ts";
import { OutboundError, parseRef, type LoadedFile, type Outbound } from "./outbound.ts";
import type { PlatformExtensions } from "./platform-extensions.ts";
import type { Platforms } from "./platforms.ts";
import type { UserProfiles } from "./profiles.ts";
import type { Repo } from "./repo.ts";
import { APP_ERROR, INVALID_PARAMS, JsonRpcConnection, RpcError, UnixServer, nonEmptyString, parseParams, type RequestHandler } from "./rpc.ts";
import { readNoFollow } from "./safe-open.ts";
import { isoLocal } from "./time.ts";
import type { InboundPayload, OutboundPayload, TurnInfo, WireActionEvent, WireAttachment, WireMessage } from "./types.ts";

const PUMP_BATCH = 200;
const TARGET_THREADS = 10;
const INBOX_FILE_REPLACED = "文件已被替换，没有读取";

const DONE_ERR = "done must be an array of integers >= 1";
const doneSeqs = z
  .array(z.int({ error: DONE_ERR }).min(1, { error: DONE_ERR }), { error: DONE_ERR })
  .nullish()
  .transform((v) => v ?? []);
const cardSchema = z.custom<CardElement>((v) => isCardElement(v), 'card must be a CardElement (type "card")');
const identitySchema = z.object({ identity: nonEmptyString });

type Active = { conn: JsonRpcConnection; sentSeq: number };

export class BridgeServer implements Delivery, ChangeNotifier, BtwAsker {
  private readonly unix: UnixServer;
  private readonly connections = new Set<JsonRpcConnection>();
  private active: Active | null = null;

  constructor(
    private readonly deps: {
      cfg: GatewayConfig;
      repo: Repo;
      log: MessageLog;
      outbound: Outbound;
      platforms: Platforms;
      platformExtensions: PlatformExtensions;
      profiles: UserProfiles;
      agentState: AgentState;
      logger: PinoLogger;
    },
  ) {
    this.unix = new UnixServer("gateway.sock", deps.cfg.gatewaySocket, 0o660, deps.logger, (socket) => this.accept(socket), deps.cfg.socketGroupGid);
  }

  listen(): Promise<void> {
    return this.unix.listen();
  }

  close(): Promise<void> {
    return this.unix.close(() => {
      for (const c of this.connections) c.destroy();
    });
  }

  bindingsChanged(): void {
    this.active?.conn.notify("bindings.changed", { bindings: this.deps.repo.wireBindings() });
  }

  adminsChanged(): void {
    this.active?.conn.notify("admins.changed", { admins: this.deps.repo.adminIdentities() });
  }

  classifierChanged(): void {
    this.active?.conn.notify("classifier.changed", this.deps.repo.classifier());
  }

  action(event: WireActionEvent): void {
    if (this.active && !this.active.conn.closed && this.deps.agentState.state === "running") {
      this.active.conn.notify("action", event);
    }
  }

  askBtw(params: BtwParams): Promise<unknown> | null {
    return this.active && !this.active.conn.closed ? this.active.conn.request("btw", params) : null;
  }

  pump(): void {
    const { agentState, log, cfg } = this.deps;
    const active = this.active;
    if (!active || active.conn.closed || agentState.state !== "running") return;
    for (;;) {
      const rows = log.inboundToSend(active.sentSeq, PUMP_BATCH);
      for (const row of rows) {
        if (row.payload.pending) return;
        active.conn.notify("message", this.wireInbound(row, Date.now() - cfg.replayWindowMs));
        active.sentSeq = row.seq;
      }
      if (rows.length < PUMP_BATCH) return;
    }
  }

  private accept(socket: Socket): void {
    const conn = new JsonRpcConnection(socket, {
      name: "gateway.sock",
      logger: this.deps.logger,
      requests: this.handlers(),
      notifications: { turn: (params, c) => this.onTurn(params, c) },
    });
    this.connections.add(conn);
    conn.onClosed(() => {
      this.connections.delete(conn);
      if (this.active?.conn === conn) {
        this.active = null;
        this.deps.agentState.setTurn({ active: false });
        this.deps.logger.info("bearbot-im disconnected");
      }
    });
  }

  private channelOf(target: string): string | null {
    const adapter = this.deps.platforms.adapterFor(target);
    if (!adapter) return null;
    try {
      return adapter.channelIdFromThreadId(target);
    } catch (e) {
      this.deps.logger.debug({ target, err: e }, "target is not a valid thread id");
      return null;
    }
  }

  private checkTarget(target: string): void {
    const channel = this.channelOf(target);
    if ((channel !== null && this.deps.repo.binding(channel)) || this.deps.repo.notifyThreads().includes(target)) return;
    throw new RpcError(APP_ERROR, `目标 ${target} 不是已绑定的频道，也不是管理员的通知会话串`);
  }

  private checkRef(ref: string): string {
    let threadId: string;
    try {
      threadId = parseRef(ref).threadId;
    } catch (e) {
      throw new RpcError(INVALID_PARAMS, (e as Error).message);
    }
    this.checkTarget(threadId);
    return ref;
  }

  private async wrapRpc<T>(prefix: string, logMsg: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof RpcError) throw e;
      if (e instanceof OutboundError) throw new RpcError(APP_ERROR, e.message);
      this.deps.logger.warn({ err: e }, logMsg);
      throw new RpcError(APP_ERROR, `${prefix}失败：${errorText(e)}`);
    }
  }

  private onTurn(params: unknown, conn: JsonRpcConnection): void {
    if (this.active?.conn !== conn) return;
    const p = parseParams(z.looseObject({}), params);
    let turn: TurnInfo = { active: false };
    if (p.active === true) {
      if (p.role !== "admin" && p.role !== "member" && p.role !== "system") {
        this.deps.logger.warn({ params }, "turn notification with an invalid role");
        return;
      }
      turn = {
        active: true,
        origin: typeof p.origin === "string" ? p.origin : null,
        role: p.role,
        startedAt: typeof p.startedAt === "string" ? p.startedAt : new Date().toISOString(),
      };
    }
    this.deps.agentState.setTurn(turn);
  }

  private handlers(): Record<string, RequestHandler> {
    const { repo, outbound, platforms, platformExtensions, logger } = this.deps;
    const send = <T>(fn: () => Promise<T>) => this.wrapRpc("发送", "platform send failed", fn);
    const active =
      <S extends z.ZodType>(schema: S, fn: (p: z.infer<S>) => unknown): RequestHandler =>
      (params, conn) => {
        if (this.active?.conn !== conn) throw new RpcError(APP_ERROR, "请先发送 hello");
        return fn(parseParams(schema, params));
      };

    return {
      hello: (params, conn) => {
        if (this.active && this.active.conn !== conn) {
          logger.warn("hello rejected: another bearbot-im connection is active");
          throw new RpcError(APP_ERROR, "已有 bearbot-im 连接，同一时间只接受一条连接");
        }
        if (this.active) throw new RpcError(APP_ERROR, "这条连接已经发送过 hello");
        const { ackedSeq, done } = parseParams(z.object({ ackedSeq: z.int().min(0).nullish(), done: doneSeqs }), params);
        const sentSeq = repo.ack(ackedSeq ?? 0, done);
        this.active = { conn, sentSeq };
        logger.info({ ackedSeq: ackedSeq ?? 0, done: done.length, sentSeq }, "bearbot-im connected");
        setImmediate(() => this.pump());
        return {
          bindings: repo.wireBindings(),
          admins: repo.adminIdentities(),
          classifier: repo.classifier(),
          self: platforms.selfNames(),
          extensions: platformExtensions.list(),
        };
      },

      ack: active(z.object({ seq: z.int().min(0), done: doneSeqs }), ({ seq, done }) => {
        repo.ack(seq, done);
        return {};
      }),

      post: active(
        z.object({
          target: nonEmptyString,
          markdown: z.string().nullish(),
          card: cardSchema.nullish(),
          replyTo: z.string().nullish(),
          files: z.array(z.object({ path: nonEmptyString, name: z.string().nullish() })).nullish(),
        }),
        async (p) => {
          this.checkTarget(p.target);
          const files: LoadedFile[] = (p.files ?? []).map((f) => {
            try {
              return outbound.loadWorkspaceFile(f.path, f.name ?? undefined);
            } catch (e) {
              throw e instanceof OutboundError ? new RpcError(APP_ERROR, e.message) : e;
            }
          });
          if (!p.markdown && files.length === 0 && !p.card) throw new RpcError(INVALID_PARAMS, "post needs markdown, files or card");
          const ref = await send(() =>
            outbound.post(p.target, {
              ...(p.markdown != null ? { markdown: p.markdown } : {}),
              ...(p.card != null ? { card: p.card } : {}),
              ...(p.replyTo != null ? { replyTo: p.replyTo } : {}),
              files,
            }),
          );
          return { ref };
        },
      ),

      edit: active(z.object({ ref: nonEmptyString, markdown: z.string().nullish(), card: cardSchema.nullish() }), async (p) => {
        this.checkRef(p.ref);
        if (p.markdown == null && p.card == null) throw new RpcError(INVALID_PARAMS, "edit needs markdown or card");
        await send(() => outbound.edit(p.ref, p.card != null ? { card: p.card } : { markdown: p.markdown! }));
        return {};
      }),

      delete: active(z.object({ ref: nonEmptyString }), async ({ ref }) => {
        await send(() => outbound.delete(this.checkRef(ref)));
        return {};
      }),

      react: active(z.object({ ref: nonEmptyString, emoji: nonEmptyString, remove: z.boolean().nullish() }), async ({ ref, emoji, remove }) => {
        await send(() => outbound.react(this.checkRef(ref), emoji, remove ?? false));
        return {};
      }),

      typing: active(z.object({ target: nonEmptyString }), async ({ target }) => {
        this.checkTarget(target);
        await send(() => outbound.typing(target));
        return {};
      }),

      history: active(
        z.object({
          target: nonEmptyString,
          limit: z.int().min(1),
          before: z.string().regex(/^\d+$/, "before must be a seq number written as a string").nullish(),
        }),
        ({ target, limit, before }) => {
          this.checkTarget(target);
          const rows = this.deps.log.history(
            this.channelOf(target) === target ? { channelId: target } : { threadId: target },
            limit,
            before != null ? Number(before) : undefined,
          );
          return { messages: rows.map((r) => this.wireHistory(r)) };
        },
      ),

      user: active(identitySchema, async ({ identity }) => ({
        user: await this.wrapRpc("查询用户资料", "查询用户资料 lookup failed", () => this.deps.profiles.info(identity)),
      })),

      avatar: active(identitySchema, async ({ identity }) => ({
        avatar: await this.wrapRpc("获取头像", "获取头像 lookup failed", () => this.deps.profiles.avatar(identity)),
      })),

      targets: active(z.looseObject({}), () => ({
        targets: repo.bindings().map((b) => ({
          channel: b.channelId,
          name: b.channelName,
          platform: b.platform,
          isDM: platforms.adapterFor(b.channelId)?.isDM?.(b.channelId) ?? false,
          threads: this.deps.log
            .threadsOf(b.channelId, TARGET_THREADS)
            .map((t) => ({ thread: t.thread, lastActiveAt: isoLocal(new Date(t.lastActiveAt)) })),
        })),
      })),

      origin: active(z.object({ requesters: z.array(z.string()).nullish(), thread: z.string().nullish() }), ({ requesters, thread }) => ({
        target: this.origin(requesters ?? null, thread ?? null),
      })),

      "platform.list": active(z.object({ platform: nonEmptyString.nullish() }), ({ platform }) => ({
        extensions: platformExtensions.list(platform ?? undefined),
      })),

      "platform.call": active(
        z.object({
          platform: nonEmptyString,
          action: nonEmptyString,
          params: z.record(z.string(), z.unknown()).nullish(),
        }),
        async ({ platform, action, params }) => ({
          result: await this.wrapRpc("平台扩展调用", "platform extension call failed", () =>
            platformExtensions.call(platform, action, params ?? {}),
          ),
        }),
      ),
    };
  }

  private origin(requesters: string[] | null, thread: string | null): string | null {
    const { repo } = this.deps;
    if (thread !== null) {
      const channel = this.channelOf(thread);
      if (channel !== null && repo.binding(channel)) return thread;
    }
    const infos = repo.adminInfos();
    if (requesters !== null) {
      for (const r of requesters) {
        const t = infos.find((a) => a.identity === r)?.notifyThread;
        if (t) return t;
      }
      return null;
    }
    return infos.find((a) => a.notifyThread !== null)?.notifyThread ?? null;
  }

  private withImageData(a: WireAttachment): WireAttachment {
    const { cfg, logger } = this.deps;
    if (a.type !== "image" || !a.path || a.error !== undefined || a.size === undefined || a.size > cfg.imageMaxBytes) return a;
    // The agent can write the inbox: only the regular file at the saved path is read, never a symlink target.
    try {
      const expected = join(realpathSync(cfg.workspaceDir), a.path);
      return readNoFollow(expected, (opened) => {
        if (opened.path !== expected || !opened.stats.isFile()) return { ...a, error: INBOX_FILE_REPLACED };
        if (opened.stats.size > cfg.imageMaxBytes) return a;
        return { ...a, data: readFileSync(opened.fd).toString("base64") };
      });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { ...a, error: "文件已不存在" };
      if (code === "ELOOP" || code === "ENXIO" || code === "EISDIR") return { ...a, error: INBOX_FILE_REPLACED };
      logger.warn({ path: a.path, code, err: e }, "failed to read inbox image");
      return { ...a, error: errorText(e) };
    }
  }

  private wireInbound(row: InboundRow, staleBefore: number): WireMessage {
    const { pending: _pending, ...payload } = row.payload;
    const stale = row.createdAt < staleBefore;
    return {
      ...payload,
      seq: [row.seq],
      stale,
      trigger: stale ? false : payload.trigger,
      attachments: payload.attachments.map((a) => this.withImageData(a)),
    };
  }

  private wireHistory(row: MessageRow): WireMessage {
    if (row.direction === "in") {
      const { pending: _pending, ...payload } = row.payload as InboundPayload;
      return { ...payload, seq: [row.seq], stale: false, direction: "in" };
    }
    const p = row.payload as OutboundPayload;
    return {
      seq: [row.seq],
      kind: "message",
      id: row.messageId,
      platform: p.platform,
      channel: p.channel,
      thread: row.threadId,
      sender: { id: `${p.platform}:bot`, name: this.deps.platforms.selfNames()[p.platform] ?? this.deps.cfg.userName, role: "member", isBot: true },
      time: isoLocal(new Date(row.createdAt)),
      text: p.text,
      mentionsBot: false,
      edited: false,
      stale: false,
      attachments: p.attachments,
      trigger: false,
      direction: "out",
    };
  }
}
