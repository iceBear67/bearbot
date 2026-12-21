import { createServer, type Server, type Socket } from "node:net";
import { z } from "zod";
import type { AgentState } from "./agent-state.ts";
import type { ChangeNotifier, DaemonClient } from "./commands.ts";
import type { GatewayConfig } from "./config.ts";
import type { PinoLogger } from "./log.ts";
import type { Outbound } from "./outbound.ts";
import type { Platforms } from "./platforms.ts";
import { CONSOLE_OPERATOR, type Repo } from "./repo.ts";
import { APP_ERROR, JsonRpcConnection, RpcError, closeServer, listenUnix, nonEmptyString, parseParams, type RequestHandler } from "./rpc.ts";
import { isoLocal } from "./time.ts";
import type { Tokens } from "./tokens.ts";
import { AGENT_WIRE_STATES } from "./types.ts";

export class CtlServer implements DaemonClient {
  private readonly server: Server;
  private conn: JsonRpcConnection | null = null;

  constructor(
    private readonly deps: {
      cfg: GatewayConfig;
      repo: Repo;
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
    const { cfg, repo, tokens, outbound, platforms, agentState, notifier, drain, logger } = this.deps;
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
    };
  }
}
