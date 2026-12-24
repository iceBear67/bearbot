import type { WebhookOptions } from "chat";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { InboundRow } from "../src/message-log.ts";
import type { ChannelNameCache } from "../src/platforms.ts";
import { createInProcessGateway, putBinding, type InProcessGateway } from "./helpers.ts";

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

let gw: InProcessGateway;
let eventId = 1;

beforeAll(async () => {
  process.env.SLACK_API_URL = "http://127.0.0.1:9/";
  gw = await createInProcessGateway({
    prefix: "/tmp/bbslack",
    name: "slack-ingest",
    config: { platforms: { slack: { botToken: "xoxb-not-a-real-token", appToken: "xapp-not-a-real-token" } } },
    beforeInit: ({ platforms }) => {
      (platforms.slack as unknown as { _botUserId: string })._botUserId = BOT_USER_ID;
      (platforms.slack as unknown as { _botId: string })._botId = BOT_ID;
    },
  });
});

afterAll(() => gw.close());

beforeEach(() => {
  for (const identity of gw.repo.adminIdentities()) gw.repo.removeAdmin(identity);
  gw.repo.setClassifierEnabled(true, "test");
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
});

test("Slack channel name cache is keyed by channel id and deduplicates concurrent loads (#37)", async () => {
  const slack = gw.platforms.slack!;
  const cache = (slack as unknown as { channelNameCache: ChannelNameCache }).channelNameCache;
  cache.names.set("slack:C_CACHED_TEST", "#general");
  expect(slack.cachedChannelName("slack:C_CACHED_TEST:1720000000.000100")).toBe("#general");
  expect(slack.cachedChannelName("slack:C_CACHED_TEST")).toBe("#general");
  expect(slack.cachedChannelName("slack:C_CACHED_TEST:")).toBe("#general");

  const p1 = slack.refreshChannelName("slack:C_MISS_CONCURRENT:1720000000.000100");
  const p2 = slack.refreshChannelName("slack:C_MISS_CONCURRENT:1720000001.000200");
  expect(cache.loads.size).toBe(1);
  await Promise.all([p1, p2]);
  expect(cache.loads.size).toBe(0);
  expect(slack.cachedChannelName("slack:C_MISS_CONCURRENT")).toBeNull();
  expect(slack.status.snapshot().lastError).toEqual(expect.any(String));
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

  await expect(gw.outbound.post("slack:C_REPLY_TARGET", { text: "回复顶层", replyTo: rootTs })).rejects.toThrow(/ECONNREFUSED|request error/i);
  await expect(gw.outbound.post(`slack:C_REPLY_TARGET:${rootTs}`, { text: "回复线程内", replyTo: replyTs })).rejects.toThrow(
    /ECONNREFUSED|request error/i,
  );
  await expect(gw.outbound.post("slack:D_REPLY_DM:", { text: "回复私聊", replyTo: dmTs })).rejects.toThrow(/ECONNREFUSED|request error/i);
  await expect(gw.outbound.post("slack:C_REPLY_TARGET", { text: "不存在", replyTo: "1720000999.000000" })).rejects.toThrow(
    "找不到要回复的消息：1720000999.000000",
  );
});

test("Slack !steer with leading @bot mention preserves body and other @mentions (#42)", async () => {
  putBinding(gw.repo, `slack:${CHANNEL}`, { trigger: "mention" });
  gw.repo.putAdmin({ identity: `slack:${ALICE}`, displayName: "Alice", notifyThread: "slack:D_ADMIN", addedBy: "test" });

  await feed(message(`<@${BOT_USER_ID}> !steer 补充一句 <@${BOB}>`, { ts: "1720000900.000100" }));
  const steered = rows().find((r) => r.payload.id === "1720000900.000100")!;
  expect(steered).toBeDefined();
  expect(steered.payload.steer).toBe(true);
  expect(steered.payload.trigger).toBe(true);
  expect(steered.payload.text).toBe(`补充一句 @${BOB}`);

  await feed(message(`<@${BOT_USER_ID}> !steer@other_bot 忽略这条`, { ts: "1720000900.000200" }));
  expect(rows().some((r) => r.payload.id === "1720000900.000200")).toBe(false);

  await feed(message(`<@${BOT_USER_ID}> *!steer* 带格式`, { ts: "1720000900.000300" }));
  expect(rows().find((r) => r.payload.id === "1720000900.000300")?.payload.steer).toBeUndefined();
});

test("Slack users.info failure is not swallowed as null in profiles.info/avatar (#44)", async () => {
  await expect(gw.profiles.info(`slack:${ALICE}`)).rejects.toThrow();
  await expect(gw.profiles.avatar(`slack:${ALICE}`)).rejects.toThrow();
  expect(gw.platforms.slack!.status.snapshot().lastError).toEqual(expect.any(String));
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
