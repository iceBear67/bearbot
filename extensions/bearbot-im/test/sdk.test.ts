import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionError,
  type ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type ActionEvent, type BearbotApi, type InboundMiddleware, type OutboundMiddleware, useBearbot } from "../../../sdk/index.ts";
import bearbotIm from "../index.ts";
import { Bridge, getBridge, readConfig } from "../src/bridge.ts";
import type { WireActionEvent } from "../src/gateway-client.ts";
import { EXTENSION_DIR, agentEnv, removeTempDirs, tempDir } from "./helpers.ts";

afterAll(removeTempDirs);

// Real pi sessions in this process: bearbot-im in trial mode plus an extension that uses the SDK.

let root: string;
let workspace: string;

beforeAll(() => {
  root = tempDir("bbim-sdk-");
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, "agent"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(workspace, "AGENTS.md"), "# 记忆\n");
  Object.assign(process.env, agentEnv(root, workspace, { BEARBOT_TRIAL: "1" }));
});

async function startSession(factories: { name: string; factory: ExtensionFactory }[]) {
  const loader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir: join(root, "agent"),
    extensionFactories: factories,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search", "llama.cpp"],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: workspace,
    agentDir: join(root, "agent"),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
  });
  const errors: ExtensionError[] = [];
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  return { session, errors };
}

describe("useBearbot", () => {
  test("buffers registrations until session_start and applies them in order", async () => {
    const outcome: Record<string, unknown> = {};
    let handle: BearbotApi | undefined;
    const late: InboundMiddleware = (msg, next) => next(msg);
    const early: InboundMiddleware = (msg, next) => next(msg);
    const outbound: OutboundMiddleware = (reply, next) => next(reply);

    const probe: ExtensionFactory = (pi: ExtensionAPI) => {
      const bearbot = useBearbot(pi, { name: "probe" });
      handle = bearbot;
      try {
        void bearbot.trial;
        outcome.trialBeforeConnect = "no error";
      } catch (error) {
        outcome.trialBeforeConnect = (error as Error).message;
      }
      bearbot.use(late, { order: 20 });
      bearbot.use(early, { order: 10 });
      const cancelled = bearbot.onMessage(() => {});
      cancelled();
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

    const { session, errors } = await startSession([
      { name: "bearbot-im", factory: bearbotIm },
      { name: "probe", factory: probe },
    ]);
    expect(errors).toEqual([]);
    expect(outcome.trialBeforeConnect).toContain("尚未连接");
    expect(outcome.trial).toBe(true);
    expect(outcome.workspace).toBe(workspace);
    expect(outcome.post).toContain("试运行中不能调用");
    expect(outcome.prompt).toContain("试运行中不能调用");
    expect(outcome.bindings).toContain("试运行中不能调用");

    const bridge = getBridge(EXTENSION_DIR);
    expect(bridge.middleware.list().map((entry) => [entry.owner.name, entry.order])).toEqual([["probe", 10], ["probe", 20]]);
    expect(bridge.middleware.list().map((entry) => entry.fn)).toEqual([early, late]);
    expect(bridge.subscribers.list()).toHaveLength(0);
    expect(bridge.actionListeners.list()).toHaveLength(1);
    expect(bridge.outboundMiddleware.list().map((entry) => entry.fn)).toEqual([outbound]);
    expect(bridge.turnEndListeners.list()).toHaveLength(1);

    // Registrations after the connection go straight to bearbot-im; a repeated session_start changes nothing.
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
    session.dispose();
  });

  test("throws 'bearbot-im 未加载' in session_start when bearbot-im is missing", async () => {
    const lonely: ExtensionFactory = (pi: ExtensionAPI) => {
      useBearbot(pi, { name: "lonely" }).onMessage(() => {});
    };
    const { session, errors } = await startSession([{ name: "lonely", factory: lonely }]);
    expect(errors.map((error) => [error.event, error.error])).toEqual([["session_start", "bearbot-im 未加载"]]);
    session.dispose();
  });

  test("rejects an empty name in the factory", async () => {
    const nameless: ExtensionFactory = (pi: ExtensionAPI) => {
      useBearbot(pi, { name: " " });
    };
    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir: join(root, "agent"),
      extensionFactories: [{ name: "nameless", factory: nameless }],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await loader.reload();
    const failures = loader.getExtensions().errors.map((entry) => entry.error);
    expect(failures.some((error) => error.includes("useBearbot 需要非空的 name"))).toBe(true);
  });

  test("onAction delivers frozen ActionEvents independently of message pipeline and isolates listener errors", async () => {
    const ownRoot = tempDir("bbim-act-");
    const ownWs = join(ownRoot, "workspace");
    mkdirSync(ownWs, { recursive: true });
    writeFileSync(join(ownWs, "AGENTS.md"), "# 记忆\n");
    const bridge = new Bridge(readConfig(agentEnv(ownRoot, ownWs), EXTENSION_DIR));
    const gen = bridge.attach();
    // Connect gateway listeners once, then close the socket so no reconnect timer keeps running.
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
    await new Promise((resolve) => setTimeout(resolve, 20));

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

    // Session shutdown removes the generation's onAction listeners.
    bridge.onSessionShutdown(gen, {} as never);
    bridge.gateway.emit("action", { ...wireAction, actionId: "after_shutdown" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toHaveLength(1);
    bridge.pipeline.close();
  });
});
