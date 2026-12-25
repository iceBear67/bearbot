import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  BEARBOT_CONNECT_EVENT,
  type ActionEvent,
  type BearbotApi,
  type BearbotConnectRequest,
  type Binding,
  type InboundMiddleware,
  type OutboundMiddleware,
  useBearbot,
} from "../../../sdk/index.ts";
import { resolveUIIngestSocket } from "../../shared/daemon-socket.ts";
import { createTestScope, startExtensionSession, waitFor } from "../../shared/test-helpers.ts";
import bearbotIm from "../index.ts";
import { Bridge, getBridge, readConfig } from "../src/bridge.ts";
import type { WireActionEvent, WireBinding } from "../src/gateway-client.ts";
import { agentEnv, EXTENSION_DIR, removeTempDirs, tempDir } from "./helpers.ts";

const scope = createTestScope();
afterEach(() => scope.cleanup());
afterAll(removeTempDirs);

const BRIDGE_SYMBOL = Symbol.for("bearbot-im.bridge");

function setupTrialEnv() {
  const root = scope.tempDir("bbim-sdk-", true);
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, "agent"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(workspace, "AGENTS.md"), "# 记忆\n");
  scope.setEnvs(agentEnv(root, workspace, {
    BEARBOT_TRIAL: "1",
    BEARBOT_UI_INGEST_SOCKET: join(root, "ui-ingest.sock"),
  }));
  scope.addCleanup(() => {
    const store = globalThis as unknown as Record<symbol, Bridge | undefined>;
    store[BRIDGE_SYMBOL]?.close();
    delete store[BRIDGE_SYMBOL];
  });
  return { root, workspace, agentDir: join(root, "agent") };
}

describe("useBearbot", () => {
  test("buffers registrations until session_start, applies them in order, and supports post-flush & idempotent unsubscribe", async () => {
    const { workspace, agentDir } = setupTrialEnv();
    const outcome: Record<string, unknown> = {};
    let handle: BearbotApi | undefined;
    const late: InboundMiddleware = (msg, next) => next(msg);
    const early: InboundMiddleware = (msg, next) => next(msg);
    const outbound: OutboundMiddleware = (reply, next) => next(reply);
    let preFlushMsgUnsub: (() => void) | undefined;
    let preFlushBindingsUnsub: (() => void) | undefined;

    const probe: ExtensionFactory = (pi: ExtensionAPI) => {
      const bearbot = useBearbot(pi, { name: "probe" });
      handle = bearbot;

      // Verify pre-connect NOT_CONNECTED errors on workspace, trial, and all runtime methods.
      const captureSync = (fn: () => unknown): string => {
        try {
          fn();
          return "no error";
        } catch (error) {
          return (error as Error).message;
        }
      };
      outcome.trialBeforeConnect = captureSync(() => bearbot.trial);
      outcome.workspaceBeforeConnect = captureSync(() => bearbot.workspace);
      outcome.bindingsBeforeConnect = captureSync(() => bearbot.bindings());
      outcome.isAdminBeforeConnect = captureSync(() => bearbot.isAdmin("telegram:1"));
      outcome.diagnosticBeforeConnect = captureSync(() => bearbot.diagnostic({ level: "warning", message: "early" }));

      bearbot.use(late, { order: 20 });
      bearbot.use(early, { order: 10 });
      const cancelled = bearbot.onMessage(() => {});
      cancelled();
      cancelled(); // idempotent before flush
      preFlushMsgUnsub = bearbot.onMessage(() => {});
      preFlushBindingsUnsub = bearbot.onBindingsChange(() => {});
      const cancelledAction = bearbot.onAction(() => {});
      cancelledAction();
      bearbot.onAction(() => {});
      bearbot.useOutbound(outbound, { order: 1 });
      bearbot.onTurnEnd(() => {});
      pi.on("session_start", async () => {
        outcome.sessionStarts = Number(outcome.sessionStarts ?? 0) + 1;
        outcome.trial = bearbot.trial;
        outcome.workspace = bearbot.workspace.dir;
        outcome.post = await bearbot.post("telegram:1", { markdown: "x" }).then(() => "sent", (error: Error) => error.message);
        outcome.prompt = await bearbot.prompt({ text: "x", role: "member" }).then(() => "queued", (error: Error) => error.message);
        try {
          bearbot.bindings();
        } catch (error) {
          outcome.bindings = (error as Error).message;
        }
      });
    };

    // Pre-connect async methods must also reject with NOT_CONNECTED before session_start fires.
    let preConnectAsyncErrors: Record<string, string> = {};
    const asyncProbe: ExtensionFactory = (pi: ExtensionAPI) => {
      const b = useBearbot(pi, { name: "async-probe" });
      void Promise.all([
        b.prompt({ text: "a", role: "admin" }).then(() => "ok", (e: Error) => e.message),
        b.post("t:1", { markdown: "a" }).then(() => "ok", (e: Error) => e.message),
        b.edit("t:1|1", { markdown: "b" }).then(() => "ok", (e: Error) => e.message),
        b.delete("t:1|1").then(() => "ok", (e: Error) => e.message),
        b.react("t:1|1", "👍").then(() => "ok", (e: Error) => e.message),
        b.history("t:1").then(() => "ok", (e: Error) => e.message),
        b.user("t:1").then(() => "ok", (e: Error) => e.message),
        b.avatar("t:1").then(() => "ok", (e: Error) => e.message),
      ]).then(([prompt, post, edit, del, react, history, user, avatar]) => {
        preConnectAsyncErrors = { prompt, post, edit, del, react, history, user, avatar };
      });
    };

    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        { name: "bearbot-im", factory: bearbotIm },
        { name: "probe", factory: probe },
        { name: "async-probe", factory: asyncProbe },
      ],
    });
    expect(errors).toEqual([]);
    expect(outcome.trialBeforeConnect).toContain("尚未连接");
    expect(outcome.workspaceBeforeConnect).toContain("尚未连接");
    expect(outcome.bindingsBeforeConnect).toContain("尚未连接");
    expect(outcome.isAdminBeforeConnect).toContain("尚未连接");
    expect(outcome.diagnosticBeforeConnect).toContain("尚未连接");
    await waitFor(() => Object.keys(preConnectAsyncErrors).length === 8, "pre-connect async rejections");
    for (const [key, msg] of Object.entries(preConnectAsyncErrors)) {
      expect(msg, key).toContain("尚未连接");
    }

    expect(outcome.trial).toBe(true);
    expect(outcome.workspace).toBe(workspace);
    expect(outcome.post).toContain("试运行中不能调用");
    expect(outcome.prompt).toContain("试运行中不能调用");
    expect(outcome.bindings).toContain("试运行中不能调用");

    const bridge = getBridge(EXTENSION_DIR);
    expect(process.env.BEARBOT_AGENT_SOCKET).toBeUndefined();
    expect(process.env.BEARBOT_GATEWAY_SOCKET).toBeUndefined();
    expect(process.env.BEARBOT_UI_INGEST_SOCKET).toBeUndefined();
    expect(resolveUIIngestSocket()).toBe(bridge.config.uiIngestSocket);
    expect(bridge.middleware.list().map((entry) => [entry.owner.name, entry.order])).toEqual([["probe", 10], ["probe", 20]]);
    expect(bridge.middleware.list().map((entry) => entry.fn)).toEqual([early, late]);
    expect(bridge.subscribers.list()).toHaveLength(1);
    expect(bridge.bindingListeners.list()).toHaveLength(1);
    expect(bridge.actionListeners.list()).toHaveLength(1);
    expect(bridge.outboundMiddleware.list().map((entry) => entry.fn)).toEqual([outbound]);
    expect(bridge.turnEndListeners.list()).toHaveLength(1);

    // Unsubscribe registrations created BEFORE session_start AFTER flush, and call twice (idempotent).
    preFlushMsgUnsub?.();
    preFlushMsgUnsub?.();
    preFlushBindingsUnsub?.();
    preFlushBindingsUnsub?.();
    expect(bridge.subscribers.list()).toHaveLength(0);
    expect(bridge.bindingListeners.list()).toHaveLength(0);

    const unsubscribe = handle?.use((msg, next) => next(msg), { order: 15 });
    const unsubAction = handle?.onAction(() => {});
    expect(bridge.middleware.list().map((entry) => entry.order)).toEqual([10, 15, 20]);
    expect(bridge.actionListeners.list()).toHaveLength(2);
    unsubscribe?.();
    unsubAction?.();
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    expect(outcome.sessionStarts).toBe(2);
    expect(errors).toEqual([]);
    expect(bridge.middleware.list().map((entry) => entry.order)).toEqual([10, 20]);
    expect(bridge.actionListeners.list()).toHaveLength(1);
  }, 20_000);

  test("throws 'bearbot-im 未加载' in session_start when bearbot-im is missing", async () => {
    const { workspace, agentDir } = setupTrialEnv();
    const lonely: ExtensionFactory = (pi: ExtensionAPI) => {
      useBearbot(pi, { name: "lonely" }).onMessage(() => {});
    };
    const { errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [{ name: "lonely", factory: lonely }],
    });
    expect(errors.map((error) => [error.event, error.error])).toEqual([["session_start", "bearbot-im 未加载"]]);
  }, 20_000);

  test("rejects missing options or invalid/empty name in the factory", async () => {
    const { workspace, agentDir } = setupTrialEnv();
    const cases: Array<{ label: string; arg: unknown }> = [
      { label: "empty-space", arg: { name: "   " } },
      { label: "undefined-options", arg: undefined },
      { label: "non-string-name", arg: { name: 123 } },
    ];
    for (const c of cases) {
      const loader = new DefaultResourceLoader({
        cwd: workspace,
        agentDir,
        extensionFactories: [{ name: c.label, factory: (pi) => { useBearbot(pi, c.arg as { name: string }); } }],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
      });
      await loader.reload();
      const failures = loader.getExtensions().errors.map((entry) => entry.error);
      expect(failures.some((error) => error.includes("useBearbot 需要非空的 name")), c.label).toBe(true);
    }
  }, 20_000);

  test("keeps first responder when duplicate bearbot:connect listeners answer", async () => {
    const { workspace, agentDir } = setupTrialEnv();
    const fakeApi = (dir: string): BearbotApi => ({
      apiVersion: 1,
      workspace: { dir },
      trial: false,
      onMessage: () => () => {},
      onAction: () => () => {},
      onTurnStart: () => () => {},
      onTurnEnd: () => () => {},
      onBindingsChange: () => () => {},
      use: () => () => {},
      useOutbound: () => () => {},
      prompt: async () => {},
      post: async () => ({ ref: "r", held: false }),
      edit: async () => {},
      delete: async () => {},
      react: async () => {},
      history: async () => [],
      user: async () => null,
      avatar: async () => null,
      bindings: () => [],
      isAdmin: () => false,
      diagnostic: () => {},
    });

    let resolvedDir = "";
    const { errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        {
          name: "first-responder",
          factory: (pi) => {
            pi.events.on(BEARBOT_CONNECT_EVENT, (raw) => {
              (raw as BearbotConnectRequest).resolve(fakeApi("/first-wins"));
            });
          },
        },
        {
          name: "second-responder",
          factory: (pi) => {
            pi.events.on(BEARBOT_CONNECT_EVENT, (raw) => {
              (raw as BearbotConnectRequest).resolve(fakeApi("/second-ignored"));
            });
          },
        },
        {
          name: "consumer",
          factory: (pi) => {
            const bearbot = useBearbot(pi, { name: "consumer" });
            pi.on("session_start", () => {
              resolvedDir = bearbot.workspace.dir;
            });
          },
        },
      ],
    });
    expect(errors).toEqual([]);
    expect(resolvedDir).toBe("/first-wins");
  }, 20_000);

  test("proxies onBindingsChange, edit, delete, and react through real Bridge and GatewayClient", async () => {
    const root = scope.tempDir("bbim-sdk-proxy-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# 记忆\n");

    const gatewaySock = join(root, "gateway.sock");
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const sockets = new Set<Socket>();
    const initialBindings: WireBinding[] = [
      { channel: "telegram:-100", name: "初始群", platform: "telegram", trigger: "mention", prefix: null, replyMode: "final", interrupt: "queue" },
    ];
    let serverConn: Socket | null = null;
    const server = createServer((conn) => {
      serverConn = conn;
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const idx = buf.indexOf("\n");
          if (idx < 0) break;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          rpcCalls.push({ method: req.method, params: req.params ?? {} });
          if (req.method === "hello") {
            conn.write(`${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { bindings: initialBindings, admins: ["telegram:1"], classifier: { enabled: true, rules: [] }, self: { telegram: "bot" } },
            })}\n`);
          } else {
            conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(gatewaySock, resolve));
    scope.addCleanup(async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const bridge = new Bridge(readConfig(agentEnv(root, workspace, { BEARBOT_GATEWAY_SOCKET: gatewaySock }), EXTENSION_DIR));
    scope.addCleanup(() => bridge.close());
    const gen = bridge.attach();

    let api!: BearbotApi;
    const bindingUpdates: Binding[][] = [];

    const { errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        {
          name: "bridge-host",
          factory: (pi) => {
            pi.events.on(BEARBOT_CONNECT_EVENT, (data) => bridge.connectExtension(gen, data));
            pi.on("session_start", (_e, ctx) => bridge.onSessionStart(gen, pi, ctx));
          },
        },
        {
          name: "proxy-consumer",
          factory: (pi) => {
            api = useBearbot(pi, { name: "proxy-consumer" });
            api.onBindingsChange((list) => bindingUpdates.push(list));
          },
        },
      ],
    });
    expect(errors).toEqual([]);

    await waitFor(() => bindingUpdates.length >= 1, "initial bindings received");
    expect(bindingUpdates[0]).toEqual([
      { channel: "telegram:-100", name: "初始群", platform: "telegram", trigger: "mention", replyMode: "final" },
    ]);

    // Push bindings.changed notification and verify listener receives updated copy.
    const nextBindings: WireBinding[] = [
      { channel: "slack:C1", name: null, platform: "slack", trigger: "all", prefix: null, replyMode: "each", interrupt: "steer" },
    ];
    serverConn!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "bindings.changed", params: { bindings: nextBindings } })}\n`);
    await waitFor(() => bindingUpdates.length === 2, "bindings.changed delivered");
    expect(bindingUpdates[1]).toEqual([
      { channel: "slack:C1", platform: "slack", trigger: "all", replyMode: "each" },
    ]);
    expect(api.bindings()).toEqual(bindingUpdates[1]);
    expect(api.isAdmin("telegram:1")).toBe(true);
    expect(api.isAdmin("telegram:999")).toBe(false);

    // Exercise edit, delete, react (both with and without remove flag)
    await api.edit("telegram:-100|42", { markdown: "updated text" });
    await api.delete("telegram:-100|42");
    await api.react("telegram:-100|42", "👍");
    await api.react("telegram:-100|42", "👍", true);

    expect(rpcCalls.filter((c) => c.method === "edit")).toEqual([
      { method: "edit", params: { ref: "telegram:-100|42", markdown: "updated text" } },
    ]);
    expect(rpcCalls.filter((c) => c.method === "delete")).toEqual([
      { method: "delete", params: { ref: "telegram:-100|42" } },
    ]);
    expect(rpcCalls.filter((c) => c.method === "react")).toEqual([
      { method: "react", params: { ref: "telegram:-100|42", emoji: "👍" } },
      { method: "react", params: { ref: "telegram:-100|42", emoji: "👍", remove: true } },
    ]);
  }, 20_000);

  test("onAction delivers frozen ActionEvents independently of message pipeline and isolates listener errors", async () => {
    const ownRoot = tempDir("bbim-act-");
    const ownWs = join(ownRoot, "workspace");
    mkdirSync(ownWs, { recursive: true });
    writeFileSync(join(ownWs, "AGENTS.md"), "# 记忆\n");
    const bridge = new Bridge(readConfig(agentEnv(ownRoot, ownWs), EXTENSION_DIR));
    const gen = bridge.attach();
    bridge.onSessionStart(gen, null as never, null as never);
    bridge.gateway.close();

    const connect = (name: string): BearbotApi => {
      let resolved: BearbotApi | undefined;
      bridge.connectExtension(gen, { apiVersion: 1, name, resolve: (api: BearbotApi) => { resolved = api; } });
      return resolved!;
    };
    const good = connect("good-ext");
    const syncFail = connect("sync-fail");
    const asyncFail = connect("async-fail");

    const received: ActionEvent[] = [];
    let messageCalled = 0;
    let middlewareCalled = 0;
    let frozenError: unknown;
    good.onMessage(() => { messageCalled += 1; });
    good.use((msg, next) => { middlewareCalled += 1; next(msg); }, { order: 1 });
    syncFail.onAction(() => { throw new Error("sync boom"); });
    asyncFail.onAction(async () => { throw new Error("async boom"); });
    good.onAction((event) => {
      received.push(event);
      try {
        (event as { actionId: string }).actionId = "mutated";
      } catch (error) {
        frozenError = error;
      }
    });

    const wireAction: WireActionEvent = {
      platform: "telegram",
      channel: { id: "telegram:-100555", name: "buttons", isDM: false },
      thread: "telegram:-100555",
      messageId: "-100555:77",
      actionId: "approve",
      value: "42",
      sender: { id: "telegram:555", name: "Bob", role: "member", isBot: false },
      time: "2026-10-26T14:02:11+08:00",
    };
    bridge.gateway.emit("action", wireAction);
    await waitFor(() => bridge.diagnostics.tail(10).length === 2, "sync and async listener errors recorded");

    expect(received).toEqual([wireAction]);
    expect(frozenError).toBeInstanceOf(TypeError);
    expect(Object.isFrozen(received[0].sender)).toBe(true);
    expect(Object.isFrozen(received[0].channel)).toBe(true);
    expect(messageCalled).toBe(0);
    expect(middlewareCalled).toBe(0);

    const diagnostics = bridge.diagnostics.tail(10);
    expect(diagnostics.map((d) => [d.source, d.level, d.message])).toEqual([
      ["listener:sync-fail", "error", "扩展 sync-fail 的 onAction 监听函数处理按钮 approve 时抛出异常"],
      ["listener:async-fail", "error", "扩展 async-fail 的 onAction 监听函数处理按钮 approve 时抛出异常"],
    ]);

    bridge.onSessionShutdown(gen, {} as never);
    bridge.gateway.emit("action", { ...wireAction, actionId: "after_shutdown" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toHaveLength(1);
    bridge.close();
  });
});
