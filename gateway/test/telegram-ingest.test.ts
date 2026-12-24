import { encodeCallbackData } from "@chat-adapter/shared";
import type { TelegramMessage, TelegramUpdate, TelegramUser } from "@chat-adapter/telegram";
import type { WebhookOptions } from "chat";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createInProcessGateway, putBinding, sleep, type InProcessGateway } from "./helpers.ts";

type UpdateFeed = { processUpdate(update: TelegramUpdate, options?: WebhookOptions): Promise<void>[] | void };

let gw: InProcessGateway;
let updateId = 1;
let messageId = 1;

beforeAll(async () => {
  process.env.TELEGRAM_API_BASE_URL = "http://127.0.0.1:9";
  gw = await createInProcessGateway({
    prefix: "/tmp/bbtg",
    name: "telegram-ingest",
    config: { platforms: { telegram: { botToken: "123456:offline-test-token" } } },
    listenBridge: true,
  });
});

afterAll(() => gw.close());

beforeEach(() => {
  for (const identity of gw.repo.adminIdentities()) gw.repo.removeAdmin(identity);
  gw.repo.setClassifierEnabled(true, "test");
});

async function feed(message: Omit<TelegramMessage, "message_id" | "date"> & { message_id?: number }): Promise<TelegramMessage> {
  const full: TelegramMessage = { message_id: messageId++, date: Math.floor(Date.now() / 1000), ...message };
  const tasks = (gw.platforms.telegram as unknown as UpdateFeed).processUpdate({ update_id: updateId++, message: full }, { deduplicate: false });
  await Promise.all(tasks ?? []);
  return full;
}

function command(text: string): Pick<TelegramMessage, "text" | "entities"> {
  return { text, entities: [{ type: "bot_command", offset: 0, length: 3 }] };
}

const ALICE: TelegramUser = { id: 111, is_bot: false, first_name: "Alice" };
const TOPIC_CREATOR: TelegramUser = { id: 999, is_bot: false, first_name: "Creator" };
const BOB: TelegramUser = { id: 555, is_bot: false, first_name: "Bob" };
const GROUP_ANONYMOUS_BOT: TelegramUser = { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };
const CHANNEL_BOT: TelegramUser = { id: 136817688, is_bot: true, first_name: "Channel", username: "Channel_Bot" };
const FORUM = { id: -100777, type: "supergroup" as const, title: "forum", is_forum: true };

function admins(): string[] {
  return gw.repo.adminIdentities().sort();
}

test("an admin can detach a group from a private chat or detach the current group", async () => {
  const channelId = `telegram:${FORUM.id}`;
  const dm = { id: ALICE.id, type: "private" as const };
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  await feed({ chat: FORUM, from: ALICE, ...command("/bb attach") });
  await feed({ chat: { id: BOB.id, type: "private" }, from: BOB, ...command(`/bb detach ${channelId}`) });
  expect(gw.repo.binding(channelId)).toBeDefined();
  await feed({ chat: dm, from: ALICE, ...command(`/bb detach ${channelId}`) });
  expect(gw.repo.binding(channelId)).toBeUndefined();

  await feed({ chat: FORUM, from: ALICE, ...command("/bb attach") });
  expect(gw.repo.binding(channelId)).toBeDefined();
  await feed({ chat: FORUM, from: ALICE, ...command("/bb detach") });
  expect(gw.repo.binding(channelId)).toBeUndefined();
});

test("in a forum topic only an explicit reply selects the user for /bb admin add", async () => {
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  const root = { message_id: 7, date: 1, chat: FORUM, from: TOPIC_CREATOR, text: "topic" };
  const inTopic = { chat: FORUM, from: ALICE, is_topic_message: true, message_thread_id: 7, reply_to_message: root };
  await feed({ ...inTopic, ...command("/bb admin add") });
  await feed({ ...inTopic, text: "/bb@bearbot admin add" });
  expect(admins()).toEqual(["telegram:111"]);

  const reply = { message_id: 20, date: 1, chat: FORUM, from: BOB, is_topic_message: true, message_thread_id: 7, reply_to_message: root, text: "hi" };
  await feed({ ...inTopic, reply_to_message: reply, ...command("/bb admin add") });
  expect(admins()).toEqual(["telegram:111", "telegram:555"]);
});

test("!bb from a non-admin and !bb for another bot reach neither bearbot-im nor message_log", async () => {
  const group = { id: -100333, type: "supergroup" as const, title: "btw" };
  putBinding(gw.repo, "telegram:-100333", { channelName: "btw" });
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  await feed({ chat: group, from: BOB, text: "!bb 你在做什么" });
  await feed({ chat: group, from: ALICE, text: "!bb@other_bot 你在做什么" });
  await feed({ chat: group, from: BOB, text: "普通消息" });
  const texts = gw.log
    .inboundAfter(0, 100)
    .filter((r) => r.payload.channel.id === "telegram:-100333")
    .map((r) => r.payload.text);
  expect(texts).toEqual(["普通消息"]);
});

test("!steer of an admin triggers without a mention and keeps entities as markdown; edited, formatted, non-admin and unbound ones", async () => {
  const group = { id: -100444, type: "supergroup" as const, title: "steer" };
  const unbound = { id: -100445, type: "supergroup" as const, title: "unbound" };
  putBinding(gw.repo, "telegram:-100444", { channelName: "steer", trigger: "mention" });
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  await feed({ chat: group, from: ALICE, text: "!steer 换成表格" });
  await feed({
    chat: group,
    from: ALICE,
    text: "!steer 按这个文档改",
    entities: [{ type: "text_link", offset: 8, length: 4, url: "https://example.com/doc" }],
  });
  await feed({ chat: group, from: ALICE, text: "!steer 加粗的命令", entities: [{ type: "bold", offset: 0, length: 6 }] });
  await feed({ chat: group, from: ALICE, text: "!steer 编辑过", edit_date: Math.floor(Date.now() / 1000) });
  await feed({ chat: group, from: BOB, text: "!steer 我也要插入" });
  await feed({ chat: unbound, from: ALICE, text: "!steer 未绑定" });
  await feed({ chat: group, from: ALICE, text: "没有提及" });
  const rows = gw.log
    .inboundAfter(0, 100)
    .filter((r) => r.payload.channel.id === "telegram:-100444" || r.payload.channel.id === "telegram:-100445")
    .map((r) => ({ text: r.payload.text, trigger: r.payload.trigger, steer: r.payload.steer, role: r.payload.sender.role }));
  expect(rows).toEqual([
    { text: "换成表格", trigger: true, steer: true, role: "admin" },
    { text: "按[这个文档](https://example.com/doc)改", trigger: true, steer: true, role: "admin" },
    { text: "编辑过", trigger: false, steer: undefined, role: "admin" },
    { text: "没有提及", trigger: false, steer: undefined, role: "admin" },
  ]);
});

test("a message sent on behalf of a chat has the chat as sender, not the shared fake user", async () => {
  const legit = { id: -100111, type: "supergroup" as const, title: "legit" };
  const other = { id: -100222, type: "supergroup" as const, title: "attacker" };

  const { token } = gw.tokens.create(600_000);
  await feed({ chat: legit, sender_chat: legit, from: GROUP_ANONYMOUS_BOT, text: token });
  expect(admins()).toEqual(["telegram:chat:-100111"]);
  expect(gw.repo.adminRow("telegram:chat:-100111")).toMatchObject({ displayName: "legit", notifyThread: "telegram:-100111" });

  await feed({ chat: other, sender_chat: other, from: GROUP_ANONYMOUS_BOT, ...command("/bb classifier off") });
  await feed({ chat: other, sender_chat: other, from: GROUP_ANONYMOUS_BOT, text: "/bb@bearbot classifier off" });
  expect(gw.repo.classifier().enabled).toBe(true);
  await feed({ chat: legit, sender_chat: legit, from: GROUP_ANONYMOUS_BOT, ...command("/bb classifier off") });
  expect(gw.repo.classifier().enabled).toBe(false);

  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  const anonymous = { message_id: 30, date: 1, chat: other, sender_chat: other, from: GROUP_ANONYMOUS_BOT, text: "我是匿名管理员" };
  await feed({ chat: other, from: ALICE, reply_to_message: anonymous, ...command("/bb admin add") });
  expect(admins()).toEqual(["telegram:111", "telegram:chat:-100111", "telegram:chat:-100222"]);

  putBinding(gw.repo, "telegram:-100111", { channelName: "legit" });
  const channel = { id: -100999, type: "channel" as const, title: "公告频道" };
  const post = { message_id: 40, date: 1, chat: legit, sender_chat: channel, from: CHANNEL_BOT, text: "频道公告" };
  await feed({ chat: legit, sender_chat: legit, from: GROUP_ANONYMOUS_BOT, reply_to_message: post, text: "大家好" });
  const row = gw.log.inboundAfter(0, 10).find((r) => r.payload.text === "大家好")!;
  expect(row.payload.sender).toEqual({ id: "telegram:chat:-100111", name: "legit", role: "admin", isBot: false });
  expect(row.payload.replyTo).toEqual({ id: "-100111:40", sender: "telegram:chat:-100999", name: "公告频道", text: "频道公告" });
});

test("Telegram callback_query emits a standalone action notification without writing to message_log", async () => {
  const group = { id: -100555, type: "supergroup" as const, title: "buttons" };
  const unbound = { id: -100556, type: "supergroup" as const, title: "unbound-buttons" };
  const dm = { id: ALICE.id, type: "private" as const, first_name: "Alice" };
  putBinding(gw.repo, "telegram:-100555", { channelName: "buttons", trigger: "mention" });
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });

  const feedCallback = async (chat: TelegramMessage["chat"], from: TelegramUser, msgId: number, actionId: string, value?: string) => {
    const tasks = (gw.platforms.telegram as unknown as UpdateFeed).processUpdate(
      {
        update_id: updateId++,
        callback_query: {
          id: `cb-${updateId}`,
          from,
          chat_instance: "inst",
          data: encodeCallbackData(actionId, value),
          message: { message_id: msgId, date: Math.floor(Date.now() / 1000), chat, text: "确认卡片" },
        },
      },
      { deduplicate: false },
    );
    await Promise.all(tasks ?? []);
  };

  const countBefore = gw.log.inboundAfter(0, 1000).length;

  await feedCallback(group, BOB, 77, "approve", "42");
  const groupAction = await gw.peer!.waitNotification("action", (a) => a.actionId === "approve" && a.thread === "telegram:-100555");
  expect(groupAction).toMatchObject({
    platform: "telegram",
    channel: { id: "telegram:-100555", name: "buttons", isDM: false },
    thread: "telegram:-100555",
    messageId: "-100555:77",
    actionId: "approve",
    value: "42",
    sender: { id: "telegram:555", name: "Bob", role: "member", isBot: false },
  });

  await feedCallback(dm, ALICE, 88, "ack_alert");
  const dmAction = await gw.peer!.waitNotification("action", (a) => a.actionId === "ack_alert");
  expect(dmAction).toMatchObject({
    platform: "telegram",
    channel: { id: "telegram:111", name: "Alice", isDM: true },
    thread: "telegram:111",
    messageId: "111:88",
    actionId: "ack_alert",
    sender: { id: "telegram:111", name: "Alice", role: "admin", isBot: false },
  });
  expect(dmAction.value).toBeUndefined();

  await feedCallback(unbound, BOB, 99, "ignored_unbound", "1");
  gw.agentState.update("draining", null);
  await feedCallback(group, BOB, 100, "ignored_draining", "2");
  gw.agentState.update("running", null);
  await sleep(50);

  const actions = gw.peer!.notifications.filter((n) => n.method === "action").map((n) => n.params.actionId);
  expect(actions).not.toContain("ignored_unbound");
  expect(actions).not.toContain("ignored_draining");
  expect(gw.log.inboundAfter(0, 1000).length).toBe(countBefore);
});
