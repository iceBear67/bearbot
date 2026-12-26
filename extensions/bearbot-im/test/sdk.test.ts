import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  type ActionEvent,
  type BearbotApi,
  type InboundMiddleware,
  type OutboundMiddleware,
  useBearbot,
} from "../../../sdk/index.ts";
import { resolveUIIngestSocket } from "../../shared/daemon-socket.ts";
import { createTestScope, startExtensionSession, waitFor } from "../../shared/test-helpers.ts";
import bearbotIm from "../index.ts";
import { Bridge, getBridge, readConfig } from "../src/bridge.ts";
import type { WireActionEvent } from "../src/gateway-client.ts";
import { agentEnv, EXTENSION_DIR, removeTempDirs, REPO, tempDir } from "./helpers.ts";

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
      outcome.platformExtensionsBeforeConnect = captureSync(() => bearbot.platformExtensions());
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
        outcome.platformCall = await bearbot.platformCall("qq", "group.mute.get", { target: "qq:group/G1" }).then(() => "ok", (error: Error) => error.message);
        try {
          bearbot.bindings();
        } catch (error) {
          outcome.bindings = (error as Error).message;
        }
        try {
          bearbot.platformExtensions();
        } catch (error) {
          outcome.platformExtensions = (error as Error).message;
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
        b.platformCall("qq", "group.mute.get", { target: "qq:group/G1" }).then(() => "ok", (e: Error) => e.message),
      ]).then(([prompt, post, edit, del, react, history, user, avatar, platformCall]) => {
        preConnectAsyncErrors = { prompt, post, edit, del, react, history, user, avatar, platformCall };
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
    expect(outcome.platformExtensionsBeforeConnect).toContain("尚未连接");
    expect(outcome.diagnosticBeforeConnect).toContain("尚未连接");
    await waitFor(() => Object.keys(preConnectAsyncErrors).length === 9, "pre-connect async rejections");
    for (const [key, msg] of Object.entries(preConnectAsyncErrors)) {
      expect(msg, key).toContain("尚未连接");
    }

    expect(outcome.trial).toBe(true);
    expect(outcome.workspace).toBe(workspace);
    expect(outcome.post).toContain("试运行中不能调用");
    expect(outcome.prompt).toContain("试运行中不能调用");
    expect(outcome.platformCall).toContain("试运行中不能调用");
    expect(outcome.bindings).toContain("试运行中不能调用");
    expect(outcome.platformExtensions).toContain("试运行中不能调用");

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

  test("platformExtensions exposes hello extensions with platform filtering and clone isolation", () => {
    const ownRoot = tempDir("bbim-pext-");
    const ownWs = join(ownRoot, "workspace");
    mkdirSync(ownWs, { recursive: true });
    writeFileSync(join(ownWs, "AGENTS.md"), "# 记忆\n");
    const bridge = new Bridge(readConfig(agentEnv(ownRoot, ownWs), EXTENSION_DIR));
    const gen = bridge.attach();
    bridge.onSessionStart(gen, null as never, null as never);
    bridge.gateway.close();

    let api: BearbotApi | undefined;
    bridge.connectExtension(gen, { apiVersion: 1, name: "pext-consumer", resolve: (a: BearbotApi) => { api = a; } });
    expect(api!.platformExtensions()).toEqual([]);

    bridge.gateway.emit("hello", {
      bindings: [],
      admins: [],
      classifier: { enabled: true, rules: [] },
      self: { qq: "bearbot" },
      extensions: [
        {
          platform: "qq",
          action: "group.mute.get",
          description: "查询群禁言",
          readOnly: true,
          inputSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        },
        {
          platform: "telegram",
          action: "chat.pin",
          description: "置顶消息",
          readOnly: false,
          inputSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        },
      ],
    }, true);

    const all = api!.platformExtensions();
    expect(all.map((e) => `${e.platform}.${e.action}`)).toEqual(["qq.group.mute.get", "telegram.chat.pin"]);
    expect(api!.platformExtensions("qq").map((e) => e.action)).toEqual(["group.mute.get"]);
    expect(api!.platformExtensions("slack")).toEqual([]);

    // Mutating returned schema must not corrupt Bridge's stored descriptors
    (all[0]!.inputSchema as Record<string, unknown>).type = "mutated";
    expect(api!.platformExtensions("qq")[0]!.inputSchema.type).toBe("object");
    bridge.close();
  });

  test("cross-process bearbot-im SDK and tools execute QQ group mute against real gateway process", async () => {
    const root = scope.tempDir("bbim-xproc-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    const consoleFilesDir = join(root, "console-files");
    const dbPath = join(root, "gateway.db");
    const gwSock = join(root, "gateway.sock");
    const ctlSock = join(root, "gateway-ctl.sock");
    const gwConfigPath = join(root, "gateway.json");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(consoleFilesDir, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# 记忆\n");

    const qqRequests: Array<{ method: string; url: string; body: unknown }> = [];
    const qqServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/app/getAppAccessToken") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "xproc-token", expires_in: 7200 }));
          return;
        }
        if (req.url === "/gateway/bot") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "unavailable in test" }));
          return;
        }
        const parsed = raw === "" ? null : JSON.parse(raw);
        qqRequests.push({ method: req.method ?? "GET", url: req.url ?? "", body: parsed });
        if (req.method === "GET" && req.url === "/v2/groups/G_XPROC/restrict_chat_setting") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ global_rule: { mode: "none" }, members: [{ member_openid: "M_1", mute_expire_at: "2099-01-01T00:00:00Z" }] }));
          return;
        }
        if (req.method === "POST" && req.url === "/v2/groups/G_XPROC/restrict_chat_setting") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "not found" }));
      });
    });
    await new Promise<void>((resolve) => qqServer.listen(0, "127.0.0.1", resolve));
    scope.addCleanup(() => new Promise<void>((resolve) => qqServer.close(() => resolve())));
    const { port } = qqServer.address() as AddressInfo;
    const qqBase = `http://127.0.0.1:${port}`;

    writeFileSync(
      gwConfigPath,
      JSON.stringify({
        logLevel: "error",
        userName: "bearbot",
        gatewaySocket: gwSock,
        ctlSocket: ctlSock,
        socketGroupGid: process.getgid!(),
        database: dbPath,
        consoleFilesDir,
        workspaceDir: workspace,
        tokenTtlMs: 600_000,
        replayWindowMs: 300_000,
        messageRetentionMs: 86_400_000,
        attachmentTimeoutMs: 5_000,
        imageMaxBytes: 1_048_576,
        maintenanceNotice: "维护中",
        classifierEnabledDefault: true,
        platforms: { qq: { appId: "102000000", clientSecret: "test-secret", sandbox: true, markdown: true } },
      }),
    );

    const gwProc = spawn(process.execPath, [join(REPO, "gateway", "dist", "main.js"), "--config", gwConfigPath], {
      env: { ...process.env, QQ_API_BASE_URL: qqBase, QQ_TOKEN_URL: `${qqBase}/app/getAppAccessToken` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    scope.addCleanup(async () => {
      if (gwProc.exitCode === null) {
        gwProc.kill("SIGTERM");
        await new Promise<void>((resolve) => gwProc.once("exit", () => resolve()));
      }
    });

    await waitFor(() => existsSync(gwSock), "gateway.sock ready", 10_000);
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "INSERT INTO binding (channel_id, platform, channel_name, trigger, prefix, reply_mode, interrupt, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("qq:group/G_XPROC", "qq", "联调群", "mention", null, "final", "queue", "test", Date.now());
    db.close();

    scope.setEnvs(agentEnv(root, workspace, {
      BEARBOT_GATEWAY_SOCKET: gwSock,
      BEARBOT_UI_INGEST_SOCKET: join(root, "ui-ingest.sock"),
    }));
    scope.addCleanup(() => {
      const store = globalThis as unknown as Record<symbol, Bridge | undefined>;
      store[BRIDGE_SYMBOL]?.close();
      delete store[BRIDGE_SYMBOL];
    });

    let api: BearbotApi | undefined;
    const consumer: ExtensionFactory = (pi: ExtensionAPI) => {
      const b = useBearbot(pi, { name: "xproc-consumer" });
      pi.on("session_start", () => { api = b; });
    };

    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        { name: "bearbot-im", factory: bearbotIm },
        { name: "xproc-consumer", factory: consumer },
      ],
    });
    expect(errors).toEqual([]);
    const bridge = getBridge(EXTENSION_DIR);
    await waitFor(() => bridge.gateway.connected, "bearbot-im connected to real gateway", 10_000);

    // 1. BearbotApi.platformExtensions() + platformCall() positive paths
    expect(api!.platformExtensions("qq").map((e) => [e.action, e.readOnly])).toEqual([
      ["group.mute.get", true],
      ["group.mute.update", false],
    ]);
    const muteState = await api!.platformCall<{ global_rule: { mode: string }; members: unknown[] }>("qq", "group.mute.get", {
      target: "qq:group/G_XPROC",
    });
    expect(muteState.global_rule.mode).toBe("none");

    const futureExpire = new Date(Date.now() + 3_600_000).toISOString();
    const updateResp = await api!.platformCall<{ ok: boolean }>("qq", "group.mute.update", {
      target: "qq:group/G_XPROC",
      members: [{ op: "add", member: "qq:MEM_1", muteExpireAt: futureExpire }],
    });
    expect(updateResp).toEqual({ ok: true });

    // 2. Registered pi tools im_platform_extensions & im_platform_call positive & negative paths
    const tools = new Map(session.extensionRunner!.getAllRegisteredTools().map((t) => [t.definition.name, t.definition]));
    const listTool = tools.get("im_platform_extensions")!;
    const callTool = tools.get("im_platform_call")!;

    const listed = await listTool.execute("tc-list", { platform: "qq" } as never, undefined, undefined, {} as never);
    const listedText = (listed.content[0] as { text: string }).text;
    expect(listedText).toContain("qq.group.mute.get（只读）");
    expect(listedText).toContain("qq.group.mute.update（写操作）");

    const called = await callTool.execute(
      "tc-call",
      { platform: "qq", action: "group.mute.get", params: { target: "qq:group/G_XPROC" } } as never,
      undefined,
      undefined,
      {} as never,
    );
    expect((called.content[0] as { text: string }).text).toContain('"member_openid": "M_1"');

    await expect(
      callTool.execute(
        "tc-unbound",
        { platform: "qq", action: "group.mute.get", params: { target: "qq:group/G_UNBOUND" } } as never,
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow(/不是已绑定的频道/);

    expect(qqRequests).toEqual([
      { method: "GET", url: "/v2/groups/G_XPROC/restrict_chat_setting", body: null },
      {
        method: "POST",
        url: "/v2/groups/G_XPROC/restrict_chat_setting",
        body: { members: [{ member_openid: "MEM_1", mute_expire_at: futureExpire, op: "add" }] },
      },
      { method: "GET", url: "/v2/groups/G_XPROC/restrict_chat_setting", body: null },
    ]);
  }, 30_000);
});
