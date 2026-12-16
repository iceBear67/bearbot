// Telegram updates through the real Telegram adapter of the gateway, fed with processUpdate(update,
// { deduplicate: false }), the call its polling loop makes for every update (chat-platforms.md 5.2), on a real Chat
// with the gateway's Ingest, Commands, Repo and database. No network: the Bot API base URL points at a closed local
// port, so getMe, polling and replies fail and are only logged.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { encodeCallbackData } from "@chat-adapter/shared";
import type { TelegramMessage, TelegramUpdate, TelegramUser } from "@chat-adapter/telegram";
import { Chat, type WebhookOptions } from "chat";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { AgentState } from "../src/agent-state.ts";
import { BridgeServer } from "../src/bridge-server.ts";
import { Btw } from "../src/btw.ts";
import { Commands } from "../src/commands.ts";
import { parseConfig } from "../src/config.ts";
import { CtlServer } from "../src/ctl-server.ts";
import { openDb, type Db } from "../src/db/index.ts";
import { Ingest } from "../src/ingest.ts";
import { createLogger, toChatLogger } from "../src/log.ts";
import { MessageLog } from "../src/message-log.ts";
import { Outbound } from "../src/outbound.ts";
import { Platforms } from "../src/platforms.ts";
import { UserProfiles } from "../src/profiles.ts";
import { Repo } from "../src/repo.ts";
import { createSqliteState } from "../src/state/sqlite-state.ts";
import { Tokens } from "../src/tokens.ts";
import { RpcPeer, sleep } from "./helpers.ts";

type UpdateFeed = { processUpdate(update: TelegramUpdate, options?: WebhookOptions): Promise<void>[] | void };

let root: string;
let db: Db;
let repo: Repo;
let log: MessageLog;
let tokens: Tokens;
let platforms: Platforms;
let agentState: AgentState;
let bridge: BridgeServer;
let peer: RpcPeer;
let bot: Chat;
let updateId = 1;
let messageId = 1;

beforeAll(async () => {
  process.env.TELEGRAM_API_BASE_URL = "http://127.0.0.1:9";
  root = mkdtempSync("/tmp/bbtg");
  mkdirSync(join(root, "ws"));
  const cfg = parseConfig(
    "telegram-ingest",
    JSON.stringify({
      logLevel: "error",
      userName: "bearbot",
      gatewaySocket: join(root, "gw.sock"),
      ctlSocket: join(root, "ctl.sock"),
      socketGroupGid: process.getgid!(),
      database: join(root, "gateway.db"),
      consoleFilesDir: join(root, "console-files"),
      workspaceDir: join(root, "ws"),
      tokenTtlMs: 600000,
      replayWindowMs: 600000,
      messageRetentionMs: 2592000000,
      attachmentTimeoutMs: 60000,
      imageMaxBytes: 5242880,
      maintenanceNotice: "bearbot 正在修复，暂时无法回复。",
      classifierEnabledDefault: true,
      http: { listen: "" },
      platforms: { telegram: { botToken: "123456:offline-test-token" } },
    }),
  );
  // The same objects main.ts builds; the sockets are not opened, so bearbotd counts as not connected.
  const logger = createLogger("silent");
  const chatLogger = toChatLogger(logger);
  db = openDb(cfg.database);
  log = new MessageLog(db);
  platforms = new Platforms(cfg, logger, chatLogger);
  repo = new Repo(db, { consoleEnabled: false, classifierEnabledDefault: true, platforms: platforms.names() });
  tokens = new Tokens(db);
  agentState = new AgentState(repo);
  agentState.update("running", null);
  const outbound = new Outbound(platforms, log, repo, logger, cfg.workspaceDir);
  const profiles = new UserProfiles({ cfg, platforms, log, logger });
  bridge = new BridgeServer({ cfg, repo, log, outbound, platforms, profiles, agentState, logger });
  const ctl = new CtlServer({
    cfg,
    repo,
    tokens,
    outbound,
    platforms,
    agentState,
    notifier: bridge,
    drain: () => platforms.stopReceiving(),
    logger,
  });
  const commands = new Commands({ cfg, repo, outbound, platforms, agentState, daemon: ctl, notifier: bridge, logger });
  const btw = new Btw({ repo, outbound, agentState, asker: bridge, logger });
  const ingest = new Ingest({ cfg, repo, log, tokens, commands, btw, outbound, agentState, delivery: bridge, logger });
  bot = new Chat({ userName: cfg.userName, adapters: platforms.adapters, state: createSqliteState(db), concurrency: "concurrent", logger: chatLogger });
  bot.onDirectMessage((thread, message) => ingest.message(thread, message));
  bot.onNewMention((thread, message) => ingest.message(thread, message));
  bot.onNewMessage(/[\s\S]*/, (thread, message) => ingest.message(thread, message));
  bot.onSlashCommand((event) => ingest.command(event));
  bot.onAction((event) => ingest.action(event));
  await bot.initialize();
  await bridge.listen();
  peer = await RpcPeer.connect(cfg.gatewaySocket);
  await peer.request("hello", {});
});

afterAll(async () => {
  await peer.close();
  await bridge.close();
  await platforms.stopReceiving();
  await bot.shutdown();
  db.$client.close();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const identity of repo.adminIdentities()) repo.removeAdmin(identity);
  repo.setClassifierEnabled(true, "test");
});

/** Feeds one message update and waits for the handlers. */
async function feed(message: Omit<TelegramMessage, "message_id" | "date"> & { message_id?: number }): Promise<TelegramMessage> {
  const full: TelegramMessage = { message_id: messageId++, date: Math.floor(Date.now() / 1000), ...message };
  const tasks = (platforms.telegram as unknown as UpdateFeed).processUpdate({ update_id: updateId++, message: full }, { deduplicate: false });
  await Promise.all(tasks ?? []);
  return full;
}

/** A message that starts with a bot command entity, as Telegram sends it for "/bb ...". */
function command(text: string): Pick<TelegramMessage, "text" | "entities"> {
  return { text, entities: [{ type: "bot_command", offset: 0, length: 3 }] };
}

const ALICE: TelegramUser = { id: 111, is_bot: false, first_name: "Alice" };
const TOPIC_CREATOR: TelegramUser = { id: 999, is_bot: false, first_name: "Creator" };
const BOB: TelegramUser = { id: 555, is_bot: false, first_name: "Bob" };
// The fake senders Telegram puts into `from` for messages sent on behalf of a chat; the same in every chat.
const GROUP_ANONYMOUS_BOT: TelegramUser = { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };
const CHANNEL_BOT: TelegramUser = { id: 136817688, is_bot: true, first_name: "Channel", username: "Channel_Bot" };
const FORUM = { id: -100777, type: "supergroup" as const, title: "forum", is_forum: true };

/** Admin identities, sorted (admins added within the same millisecond have no fixed order). */
function admins(): string[] {
  return repo.adminIdentities().sort();
}

test("an admin can detach a group from a private chat or detach the current group", async () => {
  const channelId = `telegram:${FORUM.id}`;
  const dm = { id: ALICE.id, type: "private" as const };
  repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  await feed({ chat: FORUM, from: ALICE, ...command("/bb attach") });
  await feed({ chat: { id: BOB.id, type: "private" }, from: BOB, ...command(`/bb detach ${channelId}`) });
  expect(repo.binding(channelId)).toBeDefined();
  await feed({ chat: dm, from: ALICE, ...command(`/bb detach ${channelId}`) });
  expect(repo.binding(channelId)).toBeUndefined();

  await feed({ chat: FORUM, from: ALICE, ...command("/bb attach") });
  expect(repo.binding(channelId)).toBeDefined();
  await feed({ chat: FORUM, from: ALICE, ...command("/bb detach") });
  expect(repo.binding(channelId)).toBeUndefined();
});

test("in a forum topic only an explicit reply selects the user for /bb admin add", async () => {
  repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  const root = { message_id: 7, date: 1, chat: FORUM, from: TOPIC_CREATOR, text: "topic" };
  // Not a reply: Telegram still sets reply_to_message to the topic's first message.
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
  repo.putBinding({
    channelId: "telegram:-100333",
    platform: "telegram",
    channelName: "btw",
    trigger: "all",
    prefix: null,
    replyMode: "final",
    interrupt: "queue",
    createdBy: "test",
  });
  repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  await feed({ chat: group, from: BOB, text: "!bb 你在做什么" });
  await feed({ chat: group, from: ALICE, text: "!bb@other_bot 你在做什么" });
  await feed({ chat: group, from: BOB, text: "普通消息" });
  const texts = log
    .inboundAfter(0, 100)
    .filter((r) => r.payload.channel.id === "telegram:-100333")
    .map((r) => r.payload.text);
  expect(texts).toEqual(["普通消息"]);
});

test("!steer of an admin triggers without a mention and keeps entities as markdown; edited, formatted, non-admin and unbound ones", async () => {
  const group = { id: -100444, type: "supergroup" as const, title: "steer" };
  const unbound = { id: -100445, type: "supergroup" as const, title: "unbound" };
  repo.putBinding({
    channelId: "telegram:-100444",
    platform: "telegram",
    channelName: "steer",
    trigger: "mention",
    prefix: null,
    replyMode: "final",
    interrupt: "queue",
    createdBy: "test",
  });
  repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  await feed({ chat: group, from: ALICE, text: "!steer 换成表格" });
  // The link entity covers "这个文档" (UTF-16 offset 8); the body has it as markdown, like the text of other messages.
  await feed({
    chat: group,
    from: ALICE,
    text: "!steer 按这个文档改",
    entities: [{ type: "text_link", offset: 8, length: 4, url: "https://example.com/doc" }],
  });
  // "!steer" itself in bold: the body cannot be taken from the parsed text, the admin is told (the reply fails here).
  await feed({ chat: group, from: ALICE, text: "!steer 加粗的命令", entities: [{ type: "bold", offset: 0, length: 6 }] });
  await feed({ chat: group, from: ALICE, text: "!steer 编辑过", edit_date: Math.floor(Date.now() / 1000) });
  await feed({ chat: group, from: BOB, text: "!steer 我也要插入" });
  await feed({ chat: unbound, from: ALICE, text: "!steer 未绑定" });
  await feed({ chat: group, from: ALICE, text: "没有提及" });
  const rows = log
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

  // An admin of "legit" claims a token while posting anonymously.
  const { token } = tokens.create(600_000);
  await feed({ chat: legit, sender_chat: legit, from: GROUP_ANONYMOUS_BOT, text: token });
  expect(admins()).toEqual(["telegram:chat:-100111"]);
  expect(repo.adminRow("telegram:chat:-100111")).toMatchObject({ displayName: "legit", notifyThread: "telegram:-100111" });

  // An anonymous admin of another group is not that admin: no /bb, as a slash command or as plain text.
  await feed({ chat: other, sender_chat: other, from: GROUP_ANONYMOUS_BOT, ...command("/bb classifier off") });
  await feed({ chat: other, sender_chat: other, from: GROUP_ANONYMOUS_BOT, text: "/bb@bearbot classifier off" });
  expect(repo.classifier().enabled).toBe(true);
  await feed({ chat: legit, sender_chat: legit, from: GROUP_ANONYMOUS_BOT, ...command("/bb classifier off") });
  expect(repo.classifier().enabled).toBe(false);

  // Reply-based /bb admin add on an anonymous message adds that chat.
  repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  const anonymous = { message_id: 30, date: 1, chat: other, sender_chat: other, from: GROUP_ANONYMOUS_BOT, text: "我是匿名管理员" };
  await feed({ chat: other, from: ALICE, reply_to_message: anonymous, ...command("/bb admin add") });
  expect(admins()).toEqual(["telegram:111", "telegram:chat:-100111", "telegram:chat:-100222"]);

  // In a bound channel: sender, role and replyTo come from sender_chat.
  repo.putBinding({
    channelId: "telegram:-100111",
    platform: "telegram",
    channelName: "legit",
    trigger: "all",
    prefix: null,
    replyMode: "final",
    interrupt: "queue",
    createdBy: "test",
  });
  const channel = { id: -100999, type: "channel" as const, title: "公告频道" };
  const post = { message_id: 40, date: 1, chat: legit, sender_chat: channel, from: CHANNEL_BOT, text: "频道公告" };
  await feed({ chat: legit, sender_chat: legit, from: GROUP_ANONYMOUS_BOT, reply_to_message: post, text: "大家好" });
  const row = log.inboundAfter(0, 10).find((r) => r.payload.text === "大家好")!;
  expect(row.payload.sender).toEqual({ id: "telegram:chat:-100111", name: "legit", role: "admin", isBot: false });
  expect(row.payload.replyTo).toEqual({ id: "-100111:40", sender: "telegram:chat:-100999", name: "公告频道", text: "频道公告" });
});

test("Telegram callback_query emits a standalone action notification without writing to message_log", async () => {
  const group = { id: -100555, type: "supergroup" as const, title: "buttons" };
  const unbound = { id: -100556, type: "supergroup" as const, title: "unbound-buttons" };
  const dm = { id: ALICE.id, type: "private" as const, first_name: "Alice" };
  repo.putBinding({
    channelId: "telegram:-100555",
    platform: "telegram",
    channelName: "buttons",
    trigger: "mention",
    prefix: null,
    replyMode: "final",
    interrupt: "queue",
    createdBy: "test",
  });
  repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });

  const feedCallback = async (chat: TelegramMessage["chat"], from: TelegramUser, msgId: number, actionId: string, value?: string) => {
    const tasks = (platforms.telegram as unknown as UpdateFeed).processUpdate(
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

  const countBefore = log.inboundAfter(0, 1000).length;

  // Bound group channel: delivered as standalone action notification.
  await feedCallback(group, BOB, 77, "approve", "42");
  const groupAction = await peer.waitNotification("action", (a) => a.actionId === "approve" && a.thread === "telegram:-100555");
  expect(groupAction).toMatchObject({
    platform: "telegram",
    channel: { id: "telegram:-100555", name: "buttons", isDM: false },
    thread: "telegram:-100555",
    messageId: "-100555:77",
    actionId: "approve",
    value: "42",
    sender: { id: "telegram:555", name: "Bob", role: "member", isBot: false },
  });

  // Unbound admin notify_thread: also delivered.
  await feedCallback(dm, ALICE, 88, "ack_alert");
  const dmAction = await peer.waitNotification("action", (a) => a.actionId === "ack_alert");
  expect(dmAction).toMatchObject({
    platform: "telegram",
    channel: { id: "telegram:111", name: "Alice", isDM: true },
    thread: "telegram:111",
    messageId: "111:88",
    actionId: "ack_alert",
    sender: { id: "telegram:111", name: "Alice", role: "admin", isBot: false },
  });
  expect(dmAction.value).toBeUndefined();

  // Unbound non-notify channel is ignored, and non-running agent state drops live actions.
  await feedCallback(unbound, BOB, 99, "ignored_unbound", "1");
  agentState.update("draining", null);
  await feedCallback(group, BOB, 100, "ignored_draining", "2");
  agentState.update("running", null);
  await sleep(50);

  const actions = peer.notifications.filter((n) => n.method === "action").map((n) => n.params.actionId);
  expect(actions).not.toContain("ignored_unbound");
  expect(actions).not.toContain("ignored_draining");
  expect(log.inboundAfter(0, 1000).length).toBe(countBefore);
});
