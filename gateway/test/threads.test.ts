import { afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  GatewayProcess,
  connectBridge,
  connectDaemon,
  makeEnv,
  removeEnv,
  requireBuild,
  waitFor,
  type Env,
} from "./helpers.ts";

beforeAll(() => requireBuild());

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function start(overrides: Record<string, unknown> = {}): Promise<{ env: Env; gw: GatewayProcess }> {
  const env = makeEnv(overrides);
  cleanups.push(() => removeEnv(env));
  const gw = new GatewayProcess(env);
  cleanups.push(() => gw.kill());
  await gw.ready();
  return { env, gw };
}

describe("threads RPC and ui.threadEvent push", () => {
  test("lists threads, paginates messages, pushes ui.threadEvent, and ignores bbui- tokens in chat", async () => {
    const { env, gw } = await start({ uiThreadEvents: true });
    const ctl = await connectDaemon(env);
    cleanups.push(() => void ctl.close());
    const { peer } = await connectBridge(env);
    cleanups.push(() => void peer.close());

    // Send a normal message and a bbui- token message via console; neither should be intercepted as a UI token.
    gw.type("first message");
    const m1 = await peer.waitMessage((x) => x.text === "first message");
    expect(m1.text).toBe("first message");

    const fakeUiToken = "bbui-abcdefghijklmnopqrstuvwxyz";
    gw.type(fakeUiToken);
    const m2 = await peer.waitMessage((x) => x.text === fakeUiToken);
    expect(m2.text).toBe(fakeUiToken);

    await peer.request("post", { target: "console:main", markdown: "bot reply" });

    await waitFor(
      "ui.threadEvent notifications for inbound and outbound messages",
      () => (ctl.notifications.filter((n) => n.method === "ui.threadEvent").length >= 3 ? true : undefined),
      5000,
    );

    const list = (await ctl.request("threads.list", { limit: 20 })) as {
      totalThreads: number;
      totalInbound: number;
      totalOutbound: number;
      threads: Array<{
        threadId: string;
        platform: string;
        channelName: string | null;
        inboundCount: number;
        outboundCount: number;
        lastText: string;
      }>;
    };
    expect(list.totalThreads).toBe(1);
    expect(list.totalInbound).toBe(2);
    expect(list.totalOutbound).toBe(1);
    const stats = (await ctl.request("threads.stats", {})) as {
      totalThreads: number;
      totalInbound: number;
      totalOutbound: number;
    };
    expect(stats).toEqual({ totalThreads: 1, totalInbound: 2, totalOutbound: 1 });
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]).toMatchObject({
      threadId: "console:main",
      platform: "console",
      channelName: "控制台",
      inboundCount: 2,
      outboundCount: 1,
      lastText: "bot reply",
    });

    const page1 = (await ctl.request("threads.messages", { threadId: "console:main", limit: 2 })) as {
      hasMore: boolean;
      messages: Array<{ seq: number; direction: string; text: string }>;
    };
    expect(page1.hasMore).toBe(true);
    expect(page1.messages.map((m) => m.text)).toEqual([fakeUiToken, "bot reply"]);

    const page2 = (await ctl.request("threads.messages", {
      threadId: "console:main",
      limit: 2,
      before: page1.messages[0]!.seq,
    })) as {
      hasMore: boolean;
      messages: Array<{ seq: number; direction: string; text: string }>;
    };
    expect(page2.hasMore).toBe(false);
    expect(page2.messages.map((m) => m.text)).toEqual(["first message"]);

    const searched = (await ctl.request("threads.messages", {
      threadId: "console:main",
      limit: 10,
      search: "reply",
    })) as {
      messages: Array<{ text: string }>;
    };
    expect(searched.messages.map((m) => m.text)).toEqual(["bot reply"]);

    const renamed = (await ctl.request("threads.rename", {
      threadId: "console:main",
      channelName: "本地测试终端",
    })) as {
      thread: { threadId: string; channelName: string | null };
    };
    expect(renamed.thread).toMatchObject({ threadId: "console:main", channelName: "本地测试终端" });

    const listAfter = (await ctl.request("threads.list", { limit: 20 })) as {
      threads: Array<{ threadId: string; channelName: string | null }>;
    };
    expect(listAfter.threads[0]).toMatchObject({ threadId: "console:main", channelName: "本地测试终端" });
  });
});
