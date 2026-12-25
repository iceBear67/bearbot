import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { WebhookOptions } from "chat";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createLogger, toChatLogger } from "../src/log.ts";
import type { InboundRow } from "../src/message-log.ts";
import { StatusRecorder } from "../src/platform-status.ts";
import { GatewaySlackAdapter, type ChannelNameCache } from "../src/platforms.ts";
import { createInProcessGateway, PNG, putBinding, sleep, waitFor, type InProcessGateway } from "./helpers.ts";

type SocketFeed = {
  routeSocketEvent(
    body: Record<string, unknown>,
    eventType: string,
    ack: (response?: Record<string, unknown>) => Promise<void>,
    options?: WebhookOptions,
    retryNum?: number,
  ): Promise<void>;
};

const BOT_USER_ID = "U_BEARBOT";
const BOT_ID = "B_BEARBOT";
const ALICE = "U_ALICE";
const BOB = "U_BOB";
const CHANNEL = "C_BEARBOT_TEST";

type PostedSlackMessage = {
  channel: string;
  thread_ts?: string;
  text?: string;
  blocks?: unknown;
  markdown_text?: string;
};

type SlackApiServer = {
  baseUrl: string;
  posted: PostedSlackMessage[];
  conversationsInfoCalls: Map<string, number>;
  usersInfoCalls: Map<string, number>;
  channelOverrides: Map<string, () => Promise<Record<string, unknown>> | Record<string, unknown>>;
  userOverrides: Map<string, Record<string, unknown>>;
  close(): Promise<void>;
};

function wsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return {};
  const ct = String(req.headers["content-type"] ?? "");
  if (ct.includes("application/json")) return JSON.parse(text) as Record<string, unknown>;
  return Object.fromEntries(new URLSearchParams(text).entries());
}

async function startSlackServer(): Promise<SlackApiServer> {
  const posted: PostedSlackMessage[] = [];
  const conversationsInfoCalls = new Map<string, number>();
  const usersInfoCalls = new Map<string, number>();
  const channelOverrides = new Map<string, () => Promise<Record<string, unknown>> | Record<string, unknown>>();
  const userOverrides = new Map<string, Record<string, unknown>>();
  const sockets = new Set<Duplex>();
  let msgSeq = 1;
  let baseUrl = "";

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    const path = url.split("?")[0] ?? "";
    const json = (payload: unknown) => {
      const data = JSON.stringify(payload);
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
      res.end(data);
    };

    if (path === "/avatar/carol.png") {
      res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
      res.end(PNG);
      return;
    }

    const params = await readBody(req);
    const method = path.replace(/^\/+/, "");

    if (method === "auth.test") {
      json({ ok: true, user_id: BOT_USER_ID, bot_id: BOT_ID, user: "bearbot" });
      return;
    }
    if (method === "apps.connections.open") {
      json({ ok: true, url: baseUrl.replace(/^http/, "ws") + "ws" });
      return;
    }
    if (method === "conversations.info") {
      const ch = String(params.channel ?? "");
      conversationsInfoCalls.set(ch, (conversationsInfoCalls.get(ch) ?? 0) + 1);
      const override = channelOverrides.get(ch);
      if (override) {
        json(await override());
        return;
      }
      if (ch.startsWith("D_")) {
        json({ ok: true, channel: { id: ch, is_im: true, user: ALICE } });
        return;
      }
      json({ ok: true, channel: { id: ch, name: ch.toLowerCase() } });
      return;
    }
    if (method === "users.info") {
      const uid = String(params.user ?? "");
      usersInfoCalls.set(uid, (usersInfoCalls.get(uid) ?? 0) + 1);
      const override = userOverrides.get(uid);
      if (override) {
        json(override);
        return;
      }
      if (uid === "U_CAROL") {
        json({
          ok: true,
          user: {
            id: "U_CAROL",
            name: "carol",
            real_name: "Carol Lin",
            is_bot: false,
            profile: {
              display_name: "carol",
              real_name: "Carol Lin",
              email: "carol@example.com",
              image_192: `${baseUrl}avatar/carol.png`,
            },
          },
        });
        return;
      }
      if (uid === ALICE) {
        json({
          ok: true,
          user: {
            id: ALICE,
            name: "alice",
            real_name: "Alice Chen",
            is_bot: false,
            profile: {
              display_name: "alice",
              real_name: "Alice Chen",
              email: "alice@example.com",
            },
          },
        });
        return;
      }
      if (uid === BOB) {
        json({
          ok: true,
          user: {
            id: BOB,
            name: "bob",
            real_name: "Bob Wang",
            is_bot: false,
            profile: { display_name: "bob", real_name: "Bob Wang" },
          },
        });
        return;
      }
      json({ ok: false, error: "user_not_found" });
      return;
    }
    if (method === "chat.postMessage") {
      const entry: PostedSlackMessage = {
        channel: String(params.channel ?? ""),
        ...(params.thread_ts !== undefined ? { thread_ts: String(params.thread_ts) } : {}),
        ...(params.text !== undefined ? { text: String(params.text) } : {}),
        ...(params.blocks !== undefined ? { blocks: params.blocks } : {}),
        ...(params.markdown_text !== undefined ? { markdown_text: String(params.markdown_text) } : {}),
      };
      posted.push(entry);
      json({ ok: true, channel: entry.channel, ts: `1720099999.${String(msgSeq++).padStart(6, "0")}` });
      return;
    }
    json({ ok: true });
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("data", (chunk: Buffer) => {
      if (chunk.length === 0) return;
      const opcode = chunk[0]! & 0x0f;
      if (opcode === 0x8) {
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      } else if (opcode === 0x9) {
        socket.write(Buffer.from([0x8a, 0x00]));
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    socket.write(wsTextFrame(JSON.stringify({ type: "hello", num_connections: 1 })));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/`;

  return {
    baseUrl,
    posted,
    conversationsInfoCalls,
    usersInfoCalls,
    channelOverrides,
    userOverrides,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let slackApi: SlackApiServer;
let gw: InProcessGateway;
let eventId = 1;
let prevSlackApiUrl: string | undefined;

beforeAll(async () => {
  prevSlackApiUrl = process.env.SLACK_API_URL;
  slackApi = await startSlackServer();
  process.env.SLACK_API_URL = slackApi.baseUrl;
  gw = await createInProcessGateway({
    prefix: "/tmp/bbslack",
    name: "slack-ingest",
    config: { platforms: { slack: { botToken: "xoxb-not-a-real-token", appToken: "xapp-not-a-real-token" } } },
    listenBridge: true,
  });
  await waitFor("slack socket connected", () => (gw.platforms.slack!.status.snapshot().state === "connected" ? true : undefined));
});

afterAll(async () => {
  try {
    await gw.close();
  } finally {
    await slackApi.close();
    if (prevSlackApiUrl === undefined) delete process.env.SLACK_API_URL;
    else process.env.SLACK_API_URL = prevSlackApiUrl;
  }
});

beforeEach(async () => {
  const cache = (gw.platforms.slack! as unknown as { channelNameCache: ChannelNameCache }).channelNameCache;
  await Promise.allSettled([...cache.loads.values()]);
  await gw.outbound.whenIdle();
  await gw.peer!.request("targets", {});
  for (const identity of gw.repo.adminIdentities()) gw.repo.removeAdmin(identity);
  gw.repo.setClassifierEnabled(true, "test");
  gw.db.$client.exec(
    "DELETE FROM binding; DELETE FROM message_log; DELETE FROM maintenance_notice; DELETE FROM admin_token; DELETE FROM classifier_rule; DELETE FROM bridge_done; DELETE FROM sdk_kv; DELETE FROM sdk_lists; DELETE FROM sdk_locks; DELETE FROM sdk_queues; DELETE FROM sdk_subscriptions;",
  );
  gw.agentState.update("running", null);
  cache.names.clear();
  slackApi.posted.length = 0;
  slackApi.conversationsInfoCalls.clear();
  slackApi.usersInfoCalls.clear();
  slackApi.channelOverrides.clear();
  slackApi.userOverrides.clear();
  gw.peer!.notifications.length = 0;
});

type SlackEvent = {
  type?: string;
  subtype?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  channel?: string;
  channel_type?: string;
  ts?: string;
  thread_ts?: string;
  edited?: { user: string; ts: string };
  message?: SlackEvent;
  previous_message?: Record<string, unknown>;
  reaction?: string;
  item?: { type: string; channel: string; ts: string };
};

async function feed(event: SlackEvent, retryNum?: number): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  const body = { type: "event_callback", team_id: "T_BEARBOT", event_id: `Ev${eventId++}`, event: { type: "message", ...event } };
  await (gw.platforms.slack as unknown as SocketFeed).routeSocketEvent(
    body,
    "events_api",
    async () => {},
    { waitUntil: (task: Promise<unknown>) => void tasks.push(task) },
    retryNum,
  );
  await Promise.all(tasks);
}

function message(text: string, extra: Partial<SlackEvent> = {}): SlackEvent {
  const ts = `${Date.now() / 1000}`;
  return { type: "message", user: ALICE, channel: CHANNEL, channel_type: "channel", ts, text, ...extra };
}

function rows(): InboundRow[] {
  return gw.log.inboundAfter(0, 1000).filter((r) => r.payload.platform === "slack");
}

test("a Slack message keeps its thread session, sender and text; leading @bot markup is stripped before /bb detection", async () => {
  putBinding(gw.repo, "slack:C_BEARBOT_TEST");
  const ts = "1720000000.000100";
  await feed(message(`<@${BOT_USER_ID}> 你好`, { ts }));

  const row = rows().find((r) => r.payload.text.includes("你好"))!;
  expect(row.kind).toBe("message");
  expect(row.threadId).toBe(`slack:${CHANNEL}:${ts}`);
  expect(row.payload.channel.id).toBe(`slack:${CHANNEL}`);
  expect(row.payload.sender.id).toBe(`slack:${ALICE}`);
  expect(row.payload.sender.role).toBe("member");
  expect(row.payload.trigger).toBe(true);
});

test("in a thread the session is the thread root, so a reply joins the conversation", async () => {
  putBinding(gw.repo, "slack:C_BEARBOT_TEST");
  const root = "1720000100.000100";
  await feed(message(`<@${BOT_USER_ID}> 第一个问题`, { ts: root }));
  await feed(message("补充一下", { ts: "1720000100.000200", thread_ts: root, user: BOB }));

  const threaded = rows().find((r) => r.payload.text === "补充一下")!;
  expect(threaded.threadId).toBe(`slack:${CHANNEL}:${root}`);
  expect(threaded.payload.sender.id).toBe(`slack:${BOB}`);
});

test("a DM is a DM even when the channel has no thread timestamp", async () => {
  putBinding(gw.repo, "slack:D_DIRECT", { trigger: "mention" });
  await feed({ type: "message", user: ALICE, channel: "D_DIRECT", channel_type: "im", ts: "1720000200.000100", text: "在吗" });
  const row = rows().find((r) => r.payload.text === "在吗")!;
  expect(row.threadId).toBe("slack:D_DIRECT:");
  expect(row.payload.channel.isDM).toBe(true);
  expect(row.payload.trigger).toBe(true);
});

test("a Slack token claimed by a DM makes the sender an admin; identities are slack:<user id>", async () => {
  const { token } = gw.tokens.create(600_000);
  await feed({ type: "message", user: ALICE, channel: "D_CLAIM", channel_type: "im", ts: "1720000300.000100", text: token });
  expect(gw.repo.adminIdentities()).toEqual([`slack:${ALICE}`]);
  expect(rows().some((r) => r.payload.channel.id === "slack:D_CLAIM")).toBe(false);
  await waitFor("token claimed notice", () => slackApi.posted.find((m) => m.text?.includes("已成为 bearbot 管理员")));
});

test("/bb in plain text works without a registered Slack slash command", async () => {
  gw.repo.putAdmin({ identity: `slack:${ALICE}`, displayName: "Alice", notifyThread: "slack:D_ADMIN", addedBy: "test" });
  await feed({ type: "message", user: ALICE, channel: "D_ADMIN", channel_type: "im", ts: "1720000400.000100", text: "/bb classifier off" });
  expect(gw.repo.classifier().enabled).toBe(false);
  expect(rows().some((r) => r.payload.channel.id === "slack:D_ADMIN")).toBe(false);
});

test("an edited Slack message is recorded with edited: true and never triggers; the socket retry of a delivery is dropped", async () => {
  putBinding(gw.repo, "slack:C_BEARBOT_TEST");
  const ts = "1720000500.000100";
  await feed({
    type: "message",
    subtype: "message_changed",
    channel: CHANNEL,
    ts: "1720000500.000200",
    message: { type: "message", user: ALICE, ts, text: "改过的内容", edited: { user: ALICE, ts: "1720000501.000000" } },
    previous_message: { type: "message", user: ALICE, ts, text: "原来的内容" },
  });
  const edited = rows().find((r) => r.payload.text === "改过的内容")!;
  expect(edited.payload.edited).toBe(true);
  expect(edited.payload.trigger).toBe(false);

  const twice = message(`<@${BOT_USER_ID}> 只出现一次`, { ts: "1720000500.000300" });
  await feed(twice);
  await feed(twice, 1);
  expect(rows().filter((r) => r.payload.text.includes("只出现一次"))).toHaveLength(1);
});

test("a message from the bot itself is not recorded", async () => {
  await feed({ type: "message", bot_id: BOT_ID, channel: CHANNEL, channel_type: "channel", ts: "1720000600.000100", text: "自己发的" });
  expect(rows().some((r) => r.payload.text === "自己发的")).toBe(false);
});

test("replyTo to a Slack message that is not in message_log fails before anything is sent", async () => {
  putBinding(gw.repo, "slack:C_BEARBOT_REPLY");
  const target = "slack:C_BEARBOT_REPLY:1720000700.000100";
  const before = gw.log.inboundAfter(0, 1000).length;
  await expect(gw.outbound.post(target, { text: "回答", replyTo: "1720000799.000000" })).rejects.toThrow(
    "找不到要回复的消息：1720000799.000000",
  );
  expect(gw.log.inboundAfter(0, 1000).length).toBe(before);
  expect(gw.log.history({ threadId: target }, 100).filter((r) => r.direction === "out")).toEqual([]);
  expect(slackApi.posted).toEqual([]);
});

test("Slack channel name cache is keyed by channel id and deduplicates concurrent loads (#37)", async () => {
  const slack = gw.platforms.slack!;
  const cache = (slack as unknown as { channelNameCache: ChannelNameCache }).channelNameCache;
  cache.names.set("slack:C_CACHED_TEST", "#general");
  expect(slack.cachedChannelName("slack:C_CACHED_TEST:1720000000.000100")).toBe("#general");
  expect(slack.cachedChannelName("slack:C_CACHED_TEST")).toBe("#general");
  expect(slack.cachedChannelName("slack:C_CACHED_TEST:")).toBe("#general");

  slackApi.channelOverrides.set("C_MISS_CONCURRENT", async () => {
    await sleep(25);
    return { ok: false, error: "channel_not_found" };
  });

  const p1 = slack.refreshChannelName("slack:C_MISS_CONCURRENT:1720000000.000100");
  const p2 = slack.refreshChannelName("slack:C_MISS_CONCURRENT:1720000001.000200");
  expect(cache.loads.size).toBe(1);
  await Promise.all([p1, p2]);
  expect(cache.loads.size).toBe(0);
  expect(slackApi.conversationsInfoCalls.get("C_MISS_CONCURRENT")).toBe(1);
  expect(slack.cachedChannelName("slack:C_MISS_CONCURRENT")).toBeNull();
  expect(slack.status.snapshot().lastError).toEqual(expect.any(String));

  // DM channel name resolves via user display/real name.
  expect(await slack.refreshChannelName("slack:D_RESOLVE_NAME:")).toBe("Alice Chen");
  expect(slack.cachedChannelName("slack:D_RESOLVE_NAME")).toBe("Alice Chen");
});

test("Slack replyTo resolves channel targets, thread replies, and DM top-level messages (#41)", async () => {
  putBinding(gw.repo, "slack:C_REPLY_TARGET");
  putBinding(gw.repo, "slack:D_REPLY_DM");

  const rootTs = "1720000800.000100";
  const replyTs = "1720000800.000200";
  const dmTs = "1720000801.000100";
  await feed({ type: "message", user: ALICE, channel: "C_REPLY_TARGET", channel_type: "channel", ts: rootTs, text: "顶层消息" });
  await feed({ type: "message", user: BOB, channel: "C_REPLY_TARGET", channel_type: "channel", ts: replyTs, thread_ts: rootTs, text: "线程回复" });
  await feed({ type: "message", user: ALICE, channel: "D_REPLY_DM", channel_type: "im", ts: dmTs, text: "私聊顶层" });

  expect(gw.log.findMessageInChannel("slack:C_REPLY_TARGET", rootTs)?.threadId).toBe(`slack:C_REPLY_TARGET:${rootTs}`);
  expect(gw.log.findMessageInChannel("slack:C_REPLY_TARGET", replyTs)?.threadId).toBe(`slack:C_REPLY_TARGET:${rootTs}`);

  slackApi.posted.length = 0;
  await gw.outbound.post("slack:C_REPLY_TARGET", { text: "回复顶层", replyTo: rootTs });
  expect(slackApi.posted.at(-1)).toMatchObject({ channel: "C_REPLY_TARGET", thread_ts: rootTs, text: "回复顶层" });

  await gw.outbound.post(`slack:C_REPLY_TARGET:${rootTs}`, { text: "回复线程内", replyTo: replyTs });
  expect(slackApi.posted.at(-1)).toMatchObject({ channel: "C_REPLY_TARGET", thread_ts: rootTs, text: "回复线程内" });

  await gw.outbound.post("slack:D_REPLY_DM:", { text: "回复私聊", replyTo: dmTs });
  expect(slackApi.posted.at(-1)).toMatchObject({ channel: "D_REPLY_DM", thread_ts: dmTs, text: "回复私聊" });

  const countBefore = slackApi.posted.length;
  await expect(gw.outbound.post("slack:C_REPLY_TARGET", { text: "不存在", replyTo: "1720000999.000000" })).rejects.toThrow(
    "找不到要回复的消息：1720000999.000000",
  );
  expect(slackApi.posted).toHaveLength(countBefore);
});

test("Slack !steer with leading @bot, multi-mention, and <!here> preserves body and other @mentions (#42)", async () => {
  putBinding(gw.repo, `slack:${CHANNEL}`, { trigger: "mention" });
  gw.repo.putAdmin({ identity: `slack:${ALICE}`, displayName: "Alice", notifyThread: "slack:D_ADMIN", addedBy: "test" });

  await feed(message(`<@${BOT_USER_ID}> !steer 补充一句 <@${BOB}>`, { ts: "1720000900.000100" }));
  const steered = rows().find((r) => r.payload.id === "1720000900.000100")!;
  expect(steered).toBeDefined();
  expect(steered.payload.steer).toBe(true);
  expect(steered.payload.trigger).toBe(true);
  expect(steered.payload.text).toBe("补充一句 @bob");

  await feed(message(`<@${BOT_USER_ID}> <@${BOB}> !steer 多重艾特`, { ts: "1720000900.000150" }));
  const multi = rows().find((r) => r.payload.id === "1720000900.000150")!;
  expect(multi.payload.steer).toBe(true);
  expect(multi.payload.text).toBe("多重艾特");

  await feed(message(`<!here> <@${BOT_USER_ID}> !steer 频道提醒后插入`, { ts: "1720000900.000175" }));
  const withHere = rows().find((r) => r.payload.id === "1720000900.000175")!;
  expect(withHere.payload.steer).toBe(true);
  expect(withHere.payload.text).toBe("频道提醒后插入");

  await feed(message(`<@${BOT_USER_ID}> !steer@other_bot 忽略这条`, { ts: "1720000900.000200" }));
  expect(rows().some((r) => r.payload.id === "1720000900.000200")).toBe(false);

  await feed(message(`<@${BOT_USER_ID}> *!steer* 带格式`, { ts: "1720000900.000300" }));
  expect(rows().find((r) => r.payload.id === "1720000900.000300")?.payload.steer).toBeUndefined();

  await feed(message(`<@${BOT_USER_ID}> !steer`, { ts: "1720000900.000400" }));
  await waitFor("empty steer usage notice", () => slackApi.posted.find((m) => m.text?.includes("用法：!steer <文本>")));

  await feed({ type: "message", user: ALICE, channel: "C_UNBOUND_STEER", channel_type: "channel", ts: "1720000900.000500", text: "!steer 未绑定" });
  await waitFor("unbound steer notice", () => slackApi.posted.find((m) => m.text?.includes("当前频道没有绑定，无法插入当前回合")));
});

test("Slack users.info positive cache hit, user_not_found, and API/network error handling (#44)", async () => {
  // Positive path + cache hit (fresh user not yet cached by earlier tests)
  const CAROL = "U_CAROL";
  const info1 = await gw.profiles.info(`slack:${CAROL}`);
  expect(info1).toEqual({
    identity: `slack:${CAROL}`,
    userId: CAROL,
    fullName: "Carol Lin",
    userName: "carol",
    isBot: false,
    email: "carol@example.com",
    avatarUrl: `${slackApi.baseUrl}avatar/carol.png`,
  });
  expect(slackApi.usersInfoCalls.get(CAROL)).toBe(1);
  const info2 = await gw.profiles.info(`slack:${CAROL}`);
  expect(info2).toEqual(info1);
  expect(slackApi.usersInfoCalls.get(CAROL)).toBe(1);

  // User without avatarUrl returns null; internal avatar URL is refused by SSRF protection
  expect(await gw.profiles.avatar(`slack:${BOB}`)).toBeNull();
  await expect(gw.profiles.avatar(`slack:${CAROL}`)).rejects.toThrow(/internal attachment URL/i);

  // user_not_found returns null
  expect(await gw.profiles.info("slack:U_MISSING")).toBeNull();
  expect(await gw.profiles.avatar("slack:U_MISSING")).toBeNull();

  // Platform error is not swallowed as null and updates status
  slackApi.userOverrides.set("U_FAIL_API", { ok: false, error: "internal_error" });
  await expect(gw.profiles.info("slack:U_FAIL_API")).rejects.toThrow(/internal_error/);
  await expect(gw.profiles.avatar("slack:U_FAIL_API")).rejects.toThrow(/internal_error/);
  expect(gw.platforms.slack!.status.snapshot().lastError).toEqual(expect.any(String));

  // Network error with zero retries fails fast and updates status
  const logger = createLogger("silent");
  const status = new StatusRecorder("slack", "connected");
  const offlineSlack = new GatewaySlackAdapter(
    {
      botToken: "xoxb-offline",
      appToken: "xapp-offline",
      apiUrl: "http://127.0.0.1:9/",
      mode: "socket",
      userName: "bearbot",
      logger: toChatLogger(logger).child("slack"),
      webClientOptions: { retryConfig: { retries: 0 }, timeout: 2000 },
    },
    status,
    logger,
  );
  await expect(offlineSlack.getUserStrict("U_OFFLINE")).rejects.toThrow();
  expect(status.snapshot().lastError).toEqual(expect.any(String));
});

test("Slack registered slash command gets non-empty ts id and current timestamp (#46)", async () => {
  putBinding(gw.repo, `slack:${CHANNEL}`);
  const tasks: Promise<unknown>[] = [];
  await (gw.platforms.slack as unknown as SocketFeed).routeSocketEvent(
    {
      command: "/ask",
      text: "hello slash",
      user_id: ALICE,
      channel_id: CHANNEL,
      trigger_id: "trig_slash_1",
    },
    "slash_commands",
    async () => {},
    { waitUntil: (task: Promise<unknown>) => void tasks.push(task) },
  );
  await Promise.all(tasks);

  const cmd = rows().find((r) => r.kind === "command" && r.payload.text === "/ask hello slash");
  expect(cmd).toBeDefined();
  expect(cmd!.payload.id).toMatch(/^\d+\.\d{6}$/);
  expect(new Date(cmd!.payload.time).getFullYear()).toBeGreaterThanOrEqual(2025);
  expect(cmd!.payload.attachments).toEqual([]);
  if (cmd!.payload.kind === "command") {
    expect(cmd!.payload.command).toEqual({ name: "/ask", args: "hello slash" });
  }
});

test("Slack interactive block_actions and reaction events", async () => {
  putBinding(gw.repo, `slack:${CHANNEL}`);
  const tasks: Promise<unknown>[] = [];
  await (gw.platforms.slack as unknown as SocketFeed).routeSocketEvent(
    {
      type: "block_actions",
      user: { id: ALICE, username: "alice", name: "Alice" },
      channel: { id: CHANNEL, name: "general" },
      message: { ts: "1720001000.000100", thread_ts: "1720001000.000050" },
      actions: [{ action_id: "approve_btn", value: "yes-7", type: "button" }],
      trigger_id: "trig_act_1",
    },
    "interactive",
    async () => {},
    { waitUntil: (task: Promise<unknown>) => void tasks.push(task) },
  );
  await Promise.all(tasks);

  const action = await gw.peer!.waitNotification("action", (a) => a.actionId === "approve_btn");
  expect(action).toMatchObject({
    platform: "slack",
    channel: { id: `slack:${CHANNEL}`, isDM: false },
    thread: `slack:${CHANNEL}:1720001000.000050`,
    messageId: "1720001000.000100",
    actionId: "approve_btn",
    value: "yes-7",
    sender: { id: `slack:${ALICE}` },
  });

  // Bound reactions (added + removed)
  const before = rows().length;
  await feed({
    type: "reaction_added",
    user: ALICE,
    reaction: "thumbsup",
    item: { type: "message", channel: CHANNEL, ts: "1720001000.000100" },
  });
  await feed({
    type: "reaction_removed",
    user: ALICE,
    reaction: "thumbsup",
    item: { type: "message", channel: CHANNEL, ts: "1720001000.000100" },
  });
  // Unbound reaction is dropped
  await feed({
    type: "reaction_added",
    user: ALICE,
    reaction: "eyes",
    item: { type: "message", channel: "C_UNBOUND_REACT", ts: "1720001000.000200" },
  });
  const reactRows = rows().slice(before).filter((r) => r.kind === "reaction");
  expect(reactRows).toHaveLength(2);
  expect(reactRows[0]!.payload).toMatchObject({
    kind: "reaction",
    trigger: false,
    reaction: { emoji: "thumbsup", added: true, messageId: "1720001000.000100" },
  });
  expect(reactRows[1]!.payload).toMatchObject({
    kind: "reaction",
    trigger: false,
    reaction: { emoji: "thumbsup", added: false, messageId: "1720001000.000100" },
  });
});

test("Slack trigger prefix mode matches and strips prefix", async () => {
  putBinding(gw.repo, "slack:C_PREFIX", { trigger: "prefix", prefix: "!go" });
  await feed({ type: "message", user: ALICE, channel: "C_PREFIX", channel_type: "channel", ts: "1720001100.000100", text: "!go 部署" });
  await feed({ type: "message", user: ALICE, channel: "C_PREFIX", channel_type: "channel", ts: "1720001100.000200", text: "普通话" });

  const matched = rows().find((r) => r.payload.id === "1720001100.000100")!;
  expect(matched.payload.trigger).toBe(true);
  expect(matched.payload.text).toBe("部署");
  const unmatched = rows().find((r) => r.payload.id === "1720001100.000200")!;
  expect(unmatched.payload.trigger).toBe(false);
  expect(unmatched.payload.text).toBe("普通话");
});
