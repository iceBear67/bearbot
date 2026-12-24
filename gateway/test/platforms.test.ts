import { openSync, closeSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { createLogger, toChatLogger } from "../src/log.ts";
import { StatusRecorder } from "../src/platform-status.ts";
import { ConnectLoop, GatewaySlackAdapter, Platforms } from "../src/platforms.ts";
import {
  connectBridge,
  connectDaemon,
  gatewayHarness,
  makeEnv,
  makeTestConfig,
  removeEnv,
  requireBuild,
  sleep,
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
    await sleep(250);
  }
}

describe("a failed first connection does not stop the gateway (contracts 9.4)", () => {
  test("telegram with an invalid token: recorded as error and retried, console keeps working", async () => {
    const { env, gw } = await start({ platforms: { telegram: { botToken: "123456:invalid-token-for-bearbot-tests" } } });
    const ctl = track(await connectDaemon(env));
    const tg = await waitPlatform(ctl, "telegram", (p) => p.state === "error", 30_000);
    expect(tg.lastError).toEqual(expect.any(String));
    expect(tg.lastErrorAt).toEqual(expect.any(String));
    await gw.waitLog(/"platform":"telegram".*"msg":"platform connection failed"/);

    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(Object.keys(hello.self).sort()).toEqual(["console", "telegram"]);
    gw.type("console still works");
    await peer.waitMessage((m) => m.text === "console still works");

    await gw.waitLog(/"retryInMs":2000/, 20_000);
    gw.child.kill("SIGTERM");
    await gw.exited;
    expect(gw.exitCode).toBe(0);
  });

  test("qq with made-up credentials: recorded as error and retried", async () => {
    const { env, gw } = await start({ platforms: { qq: { appId: "102000000", clientSecret: "not-a-real-secret", sandbox: true, markdown: true } } });
    const ctl = track(await connectDaemon(env));
    const qq = await waitPlatform(ctl, "qq", (p) => p.state === "error", 30_000);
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
    const slack = await waitPlatform(ctl, "slack", (p) => p.state === "error", 30_000);
    expect(slack.lastError).toEqual(expect.any(String));
    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(Object.keys(hello.self).sort()).toEqual(["console", "slack"]);

    gw.child.kill("SIGTERM");
    await gw.exited;
    expect(gw.exitCode).toBe(0);
  });

  test("ConnectLoop.stop resolves cleanly after a failed first attempt", async () => {
    const logger = createLogger("silent");
    const status = new StatusRecorder("slack", "connecting");
    const loop = new ConnectLoop(status, logger);
    let stoppedCalled = false;
    loop.start(async () => {
      throw new Error("recoverable_first_failure");
    });
    while (status.snapshot().state !== "error") {
      await sleep(10);
    }
    await loop.stop(async () => {
      stoppedCalled = true;
    });
    expect(stoppedCalled).toBe(true);
    expect(status.snapshot().state).toBe("error");
    expect(status.snapshot().lastError).toBe("recoverable_first_failure");
  });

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

  test("Platforms.stopReceiving stops console input immediately before IM platforms finish (#38)", async () => {
    const env = makeEnv({ platforms: { telegram: { botToken: "123456:invalid-token-for-bearbot-tests" } } });
    cleanups.push(() => removeEnv(env));
    const inFd = openSync("/dev/null", "r");
    const outFd = openSync("/dev/null", "w");
    cleanups.push(() => {
      try {
        closeSync(inFd);
      } catch {
      }
      try {
        closeSync(outFd);
      } catch {
      }
    });
    const cfg = makeTestConfig(env.root, "platforms-stop", {
      platforms: { telegram: { botToken: "123456:invalid-token-for-bearbot-tests" } },
      console: { inputFd: inFd, outputFd: outFd },
    });
    const logger = createLogger("silent");
    const platforms = new Platforms(cfg, logger, toChatLogger(logger));
    const stopPromise = platforms.stopReceiving();
    expect((platforms.console as unknown as { inputStopped: boolean }).inputStopped).toBe(true);
    await stopPromise;
  });
});
