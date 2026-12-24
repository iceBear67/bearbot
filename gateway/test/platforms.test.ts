import { closeSync, openSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { NetworkError, ResourceNotFoundError } from "@chat-adapter/shared";
import { Chat } from "chat";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { openDb } from "../src/db/index.ts";
import { createLogger, toChatLogger } from "../src/log.ts";
import { StatusRecorder } from "../src/platform-status.ts";
import { ConnectLoop, GatewayQQAdapter, GatewaySlackAdapter, GatewayTelegramAdapter, Platforms } from "../src/platforms.ts";
import { createSqliteState } from "../src/state/sqlite-state.ts";
import {
  connectBridge,
  connectDaemon,
  gatewayHarness,
  makeEnv,
  makeTestConfig,
  removeEnv,
  requireBuild,
  sleep,
  waitFor,
  type RpcPeer,
} from "./helpers.ts";

beforeAll(() => requireBuild());

const { cleanups, cleanup, track, start } = gatewayHarness();
afterEach(cleanup);

async function waitPlatform(ctl: RpcPeer, name: string, accept: (p: any) => boolean, timeoutMs: number): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { platforms } = await ctl.request("platforms.status", {});
    const p = platforms.find((x: any) => x.name === name);
    if (p && accept(p)) return p;
    if (Date.now() > deadline) throw new Error(`platform ${name} status: ${JSON.stringify(p)}`);
    await sleep(100);
  }
}

describe("a failed first connection does not stop the gateway (contracts 9.4)", () => {
  test("telegram with an unreachable loopback endpoint: recorded as error and retried, console keeps working", async () => {
    const { env, gw } = await start(
      { platforms: { telegram: { botToken: "123456:invalid-token-for-bearbot-tests" } } },
      undefined,
      { env: { TELEGRAM_API_BASE_URL: "http://127.0.0.1:9" } },
    );
    const ctl = track(await connectDaemon(env));
    const tg = await waitPlatform(ctl, "telegram", (p) => p.state === "error", 10_000);
    expect(tg.lastError).toEqual(expect.any(String));
    expect(tg.lastErrorAt).toEqual(expect.any(String));
    await gw.waitLog(/"platform":"telegram".*"msg":"platform connection failed"/);

    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(Object.keys(hello.self).sort()).toEqual(["console", "telegram"]);
    gw.type("console still works");
    await peer.waitMessage((m) => m.text === "console still works");

    await gw.waitLog(/"retryInMs":2000/, 10_000);
    gw.child.kill("SIGTERM");
    await gw.exited;
    expect(gw.exitCode).toBe(0);
  });

  test("qq with unreachable loopback endpoints: recorded as error and retried", async () => {
    const { env, gw } = await start(
      { platforms: { qq: { appId: "102000000", clientSecret: "not-a-real-secret", sandbox: true, markdown: true } } },
      undefined,
      { env: { QQ_API_BASE_URL: "http://127.0.0.1:9", QQ_TOKEN_URL: "http://127.0.0.1:9/app/getAppAccessToken" } },
    );
    const ctl = track(await connectDaemon(env));
    const qq = await waitPlatform(ctl, "qq", (p) => p.state === "error", 10_000);
    expect(qq.lastError).toEqual(expect.any(String));
    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(hello.self.qq).toBe("bearbot");
    gw.type("ok");
    await peer.waitMessage((m) => m.text === "ok");
  });

  test("slack with made-up tokens: recorded as error and retried, console keeps working", async () => {
    const { env, gw } = await start(
      { platforms: { slack: { botToken: "xoxb-not-a-real-token", appToken: "xapp-not-a-real-token" } } },
      undefined,
      { env: { SLACK_API_URL: "http://127.0.0.1:9/" } },
    );
    const ctl = track(await connectDaemon(env));
    const slack = await waitPlatform(ctl, "slack", (p) => p.state === "error", 15_000);
    expect(slack.lastError).toEqual(expect.any(String));
    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(Object.keys(hello.self).sort()).toEqual(["console", "slack"]);

    gw.child.kill("SIGTERM");
    await gw.exited;
    expect(gw.exitCode).toBe(0);
  });
});

describe("ConnectLoop", () => {
  test("stop resolves cleanly after a failed first attempt and propagates stopReceiving error", async () => {
    const logger = createLogger("silent");
    const status = new StatusRecorder("slack", "connecting");
    const loop = new ConnectLoop(status, logger);
    let stoppedCalled = false;
    loop.start(async () => {
      throw new Error("recoverable_first_failure");
    });
    await waitFor("status error", () => (status.snapshot().state === "error" ? true : undefined));
    await loop.stop(async () => {
      stoppedCalled = true;
    });
    expect(stoppedCalled).toBe(true);
    expect(status.snapshot().state).toBe("error");
    expect(status.snapshot().lastError).toBe("recoverable_first_failure");

    const loop2 = new ConnectLoop(new StatusRecorder("qq", "connecting"), logger);
    loop2.start(async () => {});
    await expect(loop2.stop(async () => { throw new Error("teardown boom"); })).rejects.toThrow("teardown boom");
  });

  test("transient failure retries and succeeds; duplicate start throws; stop mid-attempt waits then stops", async () => {
    const logger = createLogger("silent");
    const status = new StatusRecorder("telegram", "connecting");
    const loop = new ConnectLoop(status, logger);
    let attempts = 0;
    loop.start(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary glitch");
    });
    expect(() => loop.start(async () => {})).toThrow("telegram: connection loop already started");
    await waitFor("connected after retry", () => (status.snapshot().state === "connected" ? true : undefined), 5000);
    expect(attempts).toBe(2);
    await loop.stop(async () => {});

    // stop() while attempt is still in flight waits for attempt, does not retry, then calls stopReceiving
    const status2 = new StatusRecorder("qq", "connecting");
    const loop2 = new ConnectLoop(status2, logger);
    let releaseAttempt!: () => void;
    let attemptStarted = false;
    let secondAttempt = false;
    let stopRecvRan = false;
    let calls = 0;
    loop2.start(async () => {
      calls += 1;
      if (calls > 1) secondAttempt = true;
      attemptStarted = true;
      await new Promise<void>((r) => {
        releaseAttempt = r;
      });
      throw new Error("failed mid-stop");
    });
    await waitFor("attempt started", () => (attemptStarted ? true : undefined));
    let stopResolved = false;
    const stopPromise = loop2
      .stop(async () => {
        stopRecvRan = true;
      })
      .then(() => {
        stopResolved = true;
      });
    await sleep(30);
    expect(stopResolved).toBe(false);
    expect(stopRecvRan).toBe(false);
    releaseAttempt();
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(stopRecvRan).toBe(true);
    expect(secondAttempt).toBe(false);
  });
});

describe("GatewayTelegramAdapter, GatewaySlackAdapter, GatewayQQAdapter, and Platforms", () => {
  test("Slack Web API failure after connection updates platform status (#36)", async () => {
    const prevApiUrl = process.env.SLACK_API_URL;
    process.env.SLACK_API_URL = "http://127.0.0.1:9/";
    cleanups.push(() => {
      if (prevApiUrl === undefined) delete process.env.SLACK_API_URL;
      else process.env.SLACK_API_URL = prevApiUrl;
    });
    const logger = createLogger("silent");
    const status = new StatusRecorder("slack", "connecting");
    const adapter = new GatewaySlackAdapter(
      {
        botToken: "xoxb-not-a-real-token",
        appToken: "xapp-not-a-real-token",
        mode: "socket",
        userName: "bearbot",
        logger: toChatLogger(logger).child("slack"),
        webClientOptions: { retryConfig: { retries: 0 }, timeout: 2000 },
      },
      status,
      logger,
    );
    status.connected();
    await expect(adapter.postMessage("slack:C_TEST", { raw: "hello" })).rejects.toThrow();
    const snap = status.snapshot();
    expect(snap.lastError).toEqual(expect.any(String));
    expect(snap.lastErrorAt).toEqual(expect.any(String));
  });

  test("Platforms.stopReceiving stops initialized console input immediately before IM platforms finish (#38) and is idempotent", async () => {
    let releaseGetMe!: () => void;
    let getMeReceived = false;
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      for await (const _ of req) {
      }
      if ((req.url ?? "").endsWith("/getMe")) {
        getMeReceived = true;
        new Promise<void>((r) => {
          releaseGetMe = r;
        }).then(() => {
          const data = JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" });
          res.writeHead(401, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
          res.end(data);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const prevTgUrl = process.env.TELEGRAM_API_BASE_URL;
    process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${port}`;
    cleanups.push(() => {
      if (prevTgUrl === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = prevTgUrl;
    });

    const env = makeEnv({ platforms: { telegram: { botToken: "123456:hold-test-token" } } });
    cleanups.push(() => removeEnv(env));
    const inFd = openSync("/dev/null", "r");
    const outFd = openSync("/dev/null", "w");
    let fdsOwnedByConsole = false;
    cleanups.push(() => {
      if (!fdsOwnedByConsole) {
        try {
          closeSync(inFd);
        } catch {}
        try {
          closeSync(outFd);
        } catch {}
      }
    });
    const cfg = makeTestConfig(env.root, "platforms-stop", {
      platforms: { telegram: { botToken: "123456:hold-test-token" } },
      console: { inputFd: inFd, outputFd: outFd },
    });
    const db = openDb(cfg.database);
    cleanups.push(() => {
      db.$client.close();
    });
    const logger = createLogger("silent");
    const chatLogger = toChatLogger(logger);
    const platforms = new Platforms(cfg, logger, chatLogger);
    const bot = new Chat({ userName: "bearbot", adapters: platforms.adapters, state: createSqliteState(db), logger: chatLogger });
    await bot.initialize();
    fdsOwnedByConsole = true;
    cleanups.push(() => {
      const out = (platforms.console as unknown as { output: { destroy(): void } | null })?.output;
      out?.destroy();
    });
    cleanups.push(() => bot.shutdown());

    await waitFor("telegram getMe in-flight", () => (getMeReceived ? true : undefined));
    let stopFinished = false;
    const stopPromise = platforms.stopReceiving();
    const samePromise = platforms.stopReceiving();
    expect(samePromise).toBe(stopPromise);
    void stopPromise.then(() => {
      stopFinished = true;
    });

    // Console input must already be stopped synchronously before Telegram's in-flight getMe finishes.
    const consolePriv = platforms.console as unknown as { inputStopped: boolean; input: { destroyed: boolean } | null };
    expect(consolePriv.inputStopped).toBe(true);
    expect(consolePriv.input?.destroyed).toBe(true);
    await sleep(30);
    expect(stopFinished).toBe(false);

    releaseGetMe();
    await stopPromise;
    expect(stopFinished).toBe(true);
  });

  test("GatewayTelegramAdapter getUpdates status transitions and downloadFileBytes error paths", async () => {
    let getUpdatesMode: "ok" | "500" | "401" | "hang" = "ok";
    let getFileMode: "missing_path" | "bad_download" = "missing_path";
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      for await (const _ of req) {
      }
      const url = req.url ?? "";
      const json = (status: number, body: unknown) => {
        const data = JSON.stringify(body);
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      };
      if (url.endsWith("/getUpdates")) {
        if (getUpdatesMode === "ok") {
          json(200, { ok: true, result: [] });
        } else if (getUpdatesMode === "500") {
          json(500, { ok: false, error_code: 500, description: "Internal Server Error" });
        } else if (getUpdatesMode === "401") {
          json(401, { ok: false, error_code: 401, description: "Unauthorized" });
        } else {
          res.on("close", () => {
            if (!res.writableEnded) res.end();
          });
        }
        return;
      }
      if (url.endsWith("/getFile")) {
        if (getFileMode === "missing_path") {
          json(200, { ok: true, result: { file_id: "f1", file_unique_id: "u1" } });
        } else {
          json(200, { ok: true, result: { file_id: "f2", file_unique_id: "u2", file_path: "docs/missing.bin" } });
        }
        return;
      }
      res.writeHead(502);
      res.end("bad gateway");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const logger = createLogger("silent");
    const status = new StatusRecorder("telegram", "connecting");
    const adapter = new GatewayTelegramAdapter(
      { botToken: "123456:tg-status-test", apiBaseUrl: `http://127.0.0.1:${port}`, mode: "polling", logger: toChatLogger(logger) },
      status,
      logger,
      5000,
    );
    const tgFetch = (method: string, payload?: Record<string, unknown>, req?: { signal?: AbortSignal }) =>
      (adapter as unknown as { telegramFetch: (m: string, p?: Record<string, unknown>, r?: { signal?: AbortSignal }) => Promise<unknown> })
        .telegramFetch(method, payload, req);

    // 200 -> connected
    await tgFetch("getUpdates", { timeout: 0 });
    expect(status.snapshot().state).toBe("connected");

    // 500 -> disconnected
    getUpdatesMode = "500";
    await expect(tgFetch("getUpdates", { timeout: 0 })).rejects.toThrow();
    expect(status.snapshot().state).toBe("disconnected");
    expect(status.snapshot().lastDisconnectAt).toEqual(expect.any(String));

    // 200 again -> connected with lastReconnectAt
    getUpdatesMode = "ok";
    await tgFetch("getUpdates", { timeout: 0 });
    expect(status.snapshot().state).toBe("connected");
    expect(status.snapshot().lastReconnectAt).toEqual(expect.any(String));

    // AbortError -> does NOT overwrite connected state
    getUpdatesMode = "hang";
    const ac = new AbortController();
    const aborting = tgFetch("getUpdates", { timeout: 10 }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(aborting).rejects.toThrow();
    expect(status.snapshot().state).toBe("connected");

    // 401 -> AuthenticationError -> failed ("error")
    getUpdatesMode = "401";
    await expect(tgFetch("getUpdates", { timeout: 0 })).rejects.toThrow();
    expect(status.snapshot().state).toBe("error");

    // downloadFileBytes errors
    getFileMode = "missing_path";
    await expect(adapter.downloadFileBytes("f1")).rejects.toBeInstanceOf(ResourceNotFoundError);
    getFileMode = "bad_download";
    await expect(adapter.downloadFileBytes("f2")).rejects.toBeInstanceOf(NetworkError);
  });

  test("GatewaySlackAdapter initialize validates auth.test and nextSlackTs is strictly monotonic", async () => {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      for await (const _ of req) {
      }
      const path = (req.url ?? "").replace(/^\/+/, "");
      const json = (body: unknown) => {
        const data = JSON.stringify(body);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      };
      if (path === "auth.test") {
        json({ ok: true, bot_id: "B_NO_USER" });
        return;
      }
      json({ ok: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const logger = createLogger("silent");
    const status = new StatusRecorder("slack", "connecting");
    const adapter = new GatewaySlackAdapter(
      {
        botToken: "xoxb-test",
        appToken: "xapp-test",
        apiUrl: `http://127.0.0.1:${port}/`,
        mode: "socket",
        userName: "bearbot",
        logger: toChatLogger(logger).child("slack"),
        webClientOptions: { retryConfig: { retries: 0 }, timeout: 2000 },
      },
      status,
      logger,
    );
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    const db = openDb(env.database);
    cleanups.push(() => {
      db.$client.close();
    });
    const bot = new Chat({ userName: "bearbot", adapters: { slack: adapter }, state: createSqliteState(db), logger: toChatLogger(logger) });
    await bot.initialize();
    cleanups.push(() => bot.shutdown());
    cleanups.push(() => adapter.stopReceiving());

    await waitFor("auth.test missing user_id recorded", () =>
      status.snapshot().lastError?.includes("没有返回 user_id") ? true : undefined,
    );
    expect(status.snapshot().state).toBe("error");

    // Monotonic ts generation across rapid slash command parses
    const ids: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const msg = adapter.parseMessage({ command: "/ping", text: String(i), channel_id: "C1", user_id: "U1" } as never);
      ids.push(msg.id);
    }
    for (let i = 1; i < ids.length; i += 1) {
      expect(ids[i]! > ids[i - 1]!).toBe(true);
    }
  });

  test("GatewayQQAdapter status observer transitions and rememberUser LRU eviction", async () => {
    const env = makeEnv({
      platforms: { qq: { appId: "102000000", clientSecret: "secret", sandbox: true, markdown: true } },
    });
    cleanups.push(() => removeEnv(env));
    const cfg = makeTestConfig(env.root, "qq-observer", {
      platforms: { qq: { appId: "102000000", clientSecret: "secret", sandbox: true, markdown: true } },
    });
    const logger = createLogger("silent");
    const platforms = new Platforms(cfg, logger, toChatLogger(logger));
    const qq = platforms.qq!;
    const qqLogger = (qq as unknown as { logger: { info: (m: string, ...a: unknown[]) => void; warn: (m: string, ...a: unknown[]) => void; error: (m: string, ...a: unknown[]) => void } }).logger;

    qqLogger.info("QQ gateway connected");
    expect(qq.status.snapshot().state).toBe("connected");

    qqLogger.warn("QQ gateway socket error", new Error("ws reset"));
    expect(qq.status.snapshot().lastError).toBe("QQ gateway socket error ws reset");

    qqLogger.warn("QQ gateway closed");
    expect(qq.status.snapshot().state).toBe("disconnected");

    qqLogger.error("QQ gateway closed with a terminal configuration/authentication code", { code: 4004 });
    expect(qq.status.snapshot().state).toBe("error");
    expect(qq.status.snapshot().lastError).toContain("4004");

    // Once stopReceiving starts, further QQ logs are suppressed
    await platforms.stopReceiving();
    qqLogger.info("QQ gateway connected");
    expect(qq.status.snapshot().state).toBe("error");

    // rememberUser semantics and LRU cap (10_000)
    const qq2 = new GatewayQQAdapter(
      { appId: "102000000", clientSecret: "secret", mode: "socket", sandbox: true, apiBaseUrl: "http://127.0.0.1:9", tokenEndpoint: "http://127.0.0.1:9/tok" },
      true,
      new StatusRecorder("qq", "connecting"),
      logger,
    );
    qq2.rememberUser("U0", "Alice");
    qq2.rememberUser("U0", null);
    qq2.rememberUser("U0", "U0");
    expect(qq2.cachedUserName("U0")).toBe("Alice");

    for (let i = 1; i <= 10_000; i += 1) {
      qq2.rememberUser(`U${i}`, `Name${i}`);
    }
    // U0 was the oldest and should be evicted
    expect(qq2.hasUser("U0")).toBe(false);
    expect(qq2.hasUser("U1")).toBe(true);
    // Refresh U1 so U2 becomes oldest, then insert U10001
    qq2.rememberUser("U1", "Name1");
    qq2.rememberUser("U10001", "Name10001");
    expect(qq2.hasUser("U1")).toBe(true);
    expect(qq2.hasUser("U2")).toBe(false);
    expect(qq2.cachedUserName("U10001")).toBe("Name10001");
  });
});
