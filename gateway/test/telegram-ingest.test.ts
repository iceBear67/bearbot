import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { encodeCallbackData } from "@chat-adapter/shared";
import type { TelegramMessage, TelegramUpdate, TelegramUser } from "@chat-adapter/telegram";
import type { WebhookOptions } from "chat";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createInProcessGateway, PNG, putBinding, RpcPeer, sleep, waitFor, type InProcessGateway } from "./helpers.ts";

type UpdateFeed = { processUpdate(update: TelegramUpdate, options?: WebhookOptions): Promise<void>[] | void };
type SentTelegramMessage = { chat_id: string | number; text: string; reply_to_message_id?: number; parse_mode?: string };

let server: Server;
let gw: InProcessGateway;
let updateId = 1;
let messageId = 1;
let sentMsgSeq = 1;
let prevApiBaseUrl: string | undefined;
const sentMessages: SentTelegramMessage[] = [];
const fileResponses = new Map<string, { status: number; body: Buffer } | ((res: ServerResponse) => void)>();
const pendingPollResponses = new Set<ServerResponse>();

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
}

beforeAll(async () => {
  prevApiBaseUrl = process.env.TELEGRAM_API_BASE_URL;
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    const json = (payload: unknown, status = 200) => {
      const data = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
      res.end(data);
    };
    if (url.includes("/file/bot")) {
      const key = url.split("/").at(-1) ?? "";
      const file = fileResponses.get(key);
      if (typeof file === "function") {
        file(res);
        return;
      }
      if (file) {
        res.writeHead(file.status, { "content-length": file.body.length });
        res.end(file.body);
        return;
      }
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const method = url.split("/").at(-1) ?? "";
    const params = await readJsonBody(req);
    if (method === "getMe") {
      json({ ok: true, result: { id: 900, is_bot: true, first_name: "Bearbot", username: "bearbot" } });
      return;
    }
    if (method === "getUpdates") {
      pendingPollResponses.add(res);
      res.on("close", () => {
        pendingPollResponses.delete(res);
        if (!res.writableEnded) res.end();
      });
      return;
    }
    if (method === "sendMessage") {
      sentMessages.push({
        chat_id: params.chat_id as string | number,
        text: String(params.text ?? ""),
        ...(params.reply_to_message_id !== undefined ? { reply_to_message_id: Number(params.reply_to_message_id) } : {}),
        ...(params.parse_mode !== undefined ? { parse_mode: String(params.parse_mode) } : {}),
      });
      json({
        ok: true,
        result: {
          message_id: sentMsgSeq++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(params.chat_id), type: Number(params.chat_id) < 0 ? "supergroup" : "private" },
          text: String(params.text ?? ""),
        },
      });
      return;
    }
    if (method === "getFile") {
      const fileId = String(params.file_id ?? "");
      json({ ok: true, result: { file_id: fileId, file_unique_id: `u-${fileId}`, file_path: `docs/${fileId}` } });
      return;
    }
    if (method === "answerCallbackQuery" || method === "deleteWebhook" || method === "sendChatAction") {
      json({ ok: true, result: true });
      return;
    }
    json({ ok: false, error_code: 404, description: `Not Found: ${method} not found` }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${port}`;
  gw = await createInProcessGateway({
    prefix: "/tmp/bbtg",
    name: "telegram-ingest",
    config: { platforms: { telegram: { botToken: "123456:offline-test-token" } } },
    listenBridge: true,
  });
});

afterAll(async () => {
  try {
    for (const res of pendingPollResponses) {
      if (!res.writableEnded) {
        const data = JSON.stringify({ ok: true, result: [] });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      }
    }
    await gw.close();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevApiBaseUrl === undefined) delete process.env.TELEGRAM_API_BASE_URL;
    else process.env.TELEGRAM_API_BASE_URL = prevApiBaseUrl;
  }
});

beforeEach(async () => {
  await gw.outbound.whenIdle();
  await gw.peer!.request("targets", {});
  for (const identity of gw.repo.adminIdentities()) gw.repo.removeAdmin(identity);
  gw.repo.setClassifierEnabled(true, "test");
  gw.db.$client.exec(
    "DELETE FROM binding; DELETE FROM message_log; DELETE FROM maintenance_notice; DELETE FROM admin_token; DELETE FROM classifier_rule; DELETE FROM bridge_done; DELETE FROM sdk_kv; DELETE FROM sdk_lists; DELETE FROM sdk_locks; DELETE FROM sdk_queues; DELETE FROM sdk_subscriptions;",
  );
  gw.agentState.update("running", null);
  sentMessages.length = 0;
  fileResponses.clear();
  gw.peer!.notifications.length = 0;
  gw.peer!.requests.length = 0;
});

async function feedUpdate(update: Omit<TelegramUpdate, "update_id">): Promise<void> {
  const tasks = (gw.platforms.telegram as unknown as UpdateFeed).processUpdate({ update_id: updateId++, ...update }, { deduplicate: false });
  await Promise.all(tasks ?? []);
}

async function feed(message: Omit<TelegramMessage, "message_id" | "date"> & { message_id?: number }): Promise<TelegramMessage> {
  const full: TelegramMessage = { message_id: messageId++, date: Math.floor(Date.now() / 1000), ...message };
  await feedUpdate({ message: full });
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

test("edited /bb and !bb follow DESIGN 6.5: admin edits run without entering message_log, non-admin edits are ignored", async () => {
  const group = { id: -100334, type: "supergroup" as const, title: "edited-cmds" };
  const editDate = Math.floor(Date.now() / 1000);
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });

  // Non-admin edited /bb and !bb are ignored and do not bind or enter message_log.
  await feed({ chat: group, from: BOB, text: "/bb attach", edit_date: editDate });
  await feed({ chat: group, from: BOB, text: "!bb 状态如何", edit_date: editDate });
  expect(gw.repo.binding("telegram:-100334")).toBeUndefined();

  // Admin edited /bb attach executes per DESIGN 6.5 ("被编辑的命令") without entering message_log.
  await feed({ chat: group, from: ALICE, text: "/bb attach", edit_date: editDate });
  await waitFor("edited /bb attach binds channel", () => gw.repo.binding("telegram:-100334"));

  // Admin edited !bb dispatches btw to bearbot-im and posts the reply without entering message_log.
  await feed({ chat: group, from: ALICE, text: "!bb 你在做什么", edit_date: editDate });
  const btwReq = await gw.peer!.waitRequestEntry("btw", 0);
  expect(btwReq.params).toMatchObject({
    question: "你在做什么",
    thread: "telegram:-100334",
    sender: { identity: "telegram:111", name: "Alice" },
  });
  gw.peer!.respond(btwReq.id, { result: { answer: "正在处理编辑后的提问" } });
  await waitFor("edited !bb reply", () =>
    sentMessages.find((m) => String(m.chat_id) === String(group.id) && m.text.includes("正在处理编辑后的提问")),
  );

  const logged = gw.log.inboundAfter(0, 100).filter((r) => r.payload.channel.id === "telegram:-100334");
  expect(logged).toEqual([]);
});

test("!steer of an admin triggers without a mention and keeps entities as markdown; edited, formatted, non-admin and unbound notices", async () => {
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
  await feed({ chat: group, from: ALICE, text: "!steer" });
  await feed({ chat: group, from: ALICE, text: "!steer 编辑过", edit_date: Math.floor(Date.now() / 1000) });
  await feed({ chat: group, from: BOB, text: "!steer 我也要插入" });
  await feed({ chat: unbound, from: ALICE, text: "!steer 未绑定" });
  await feed({ chat: group, from: ALICE, text: "没有提及" });

  await waitFor("formatted steer notice", () =>
    sentMessages.find((m) => String(m.chat_id) === String(group.id) && m.text.includes("!steer 本身带有格式")),
  );
  await waitFor("empty steer notice", () =>
    sentMessages.find((m) => String(m.chat_id) === String(group.id) && m.text.includes("用法：!steer <文本>")),
  );
  await waitFor("unbound steer notice", () =>
    sentMessages.find((m) => String(m.chat_id) === String(unbound.id) && m.text.includes("当前频道没有绑定，无法插入当前回合")),
  );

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
  const row = gw.log.inboundAfter(0, 100).find((r) => r.payload.text === "大家好")!;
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
    await feedUpdate({
      callback_query: {
        id: `cb-${updateId}`,
        from,
        chat_instance: "inst",
        data: encodeCallbackData(actionId, value),
        message: { message_id: msgId, date: Math.floor(Date.now() / 1000), chat, text: "确认卡片" },
      },
    });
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

test("Telegram edited_message, caption commands, reactions, tokens, and attachment downloads", async () => {
  const group = { id: -100666, type: "supergroup" as const, title: "media-group" };
  const dm = { id: ALICE.id, type: "private" as const, first_name: "Alice" };
  putBinding(gw.repo, "telegram:-100666", { channelName: "media-group", trigger: "prefix", prefix: "!tg" });
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });

  // Prefix trigger
  await feed({ chat: group, from: BOB, text: "!tg 查询状态" });
  await feed({ chat: group, from: BOB, text: "无前缀消息" });
  const prefixRows = gw.log.inboundAfter(0, 1000).filter((r) => r.channelId === "telegram:-100666");
  expect(prefixRows.find((r) => r.payload.text === "查询状态")?.payload.trigger).toBe(true);
  expect(prefixRows.find((r) => r.payload.text === "无前缀消息")?.payload.trigger).toBe(false);

  // edited_message update
  await feedUpdate({
    edited_message: {
      message_id: messageId++,
      date: Math.floor(Date.now() / 1000),
      edit_date: Math.floor(Date.now() / 1000),
      chat: group,
      from: BOB,
      text: "!tg 修改后不应触发",
    },
  });
  const edited = gw.log.inboundAfter(0, 1000).find((r) => r.payload.text === "修改后不应触发")!;
  expect(edited.payload.edited).toBe(true);
  expect(edited.payload.trigger).toBe(false);

  // Caption with !steer + document attachment download (success and HTTP 500 failure unblocking pump)
  fileResponses.set("doc_ok", { status: 200, body: PNG });
  fileResponses.set("doc_fail", { status: 500, body: Buffer.from("server error") });

  await feed({
    chat: group,
    from: ALICE,
    caption: "!steer 看这张图",
    document: { file_id: "doc_ok", file_unique_id: "u_ok", file_name: "pic.png", mime_type: "image/png", file_size: PNG.length },
  });
  const deliveredOk = await gw.peer!.waitMessage((m) => m.text === "看这张图");
  expect(deliveredOk.steer).toBe(true);
  expect(deliveredOk.attachments).toHaveLength(1);
  expect(deliveredOk.attachments[0]).toMatchObject({ type: "file", name: "pic.png", mimeType: "image/png", size: PNG.length });
  expect(readFileSync(join(gw.root, "ws", deliveredOk.attachments[0].path)).equals(PNG)).toBe(true);

  // Unnamed photo gets image-1 fallback name and inline base64 data
  fileResponses.set("photo_ok", { status: 200, body: PNG });
  await feed({
    chat: group,
    from: ALICE,
    caption: "!tg 无名照片",
    photo: [{ file_id: "photo_ok", file_unique_id: "u_ph", width: 1, height: 1, file_size: PNG.length }],
  });
  const deliveredPhoto = await gw.peer!.waitMessage((m) => m.text === "无名照片");
  expect(deliveredPhoto.attachments[0]).toMatchObject({ type: "image", size: PNG.length });
  expect(Buffer.from(deliveredPhoto.attachments[0].data, "base64").equals(PNG)).toBe(true);

  // Failed attachment download records error and does NOT block subsequent messages
  await feed({
    chat: group,
    from: ALICE,
    caption: "!tg 失败附件",
    document: { file_id: "doc_fail", file_unique_id: "u_fail", file_name: "bad.bin", mime_type: "application/octet-stream", file_size: 10 },
  });
  await feed({ chat: group, from: BOB, text: "!tg 后续消息" });
  const deliveredFail = await gw.peer!.waitMessage((m) => m.text === "失败附件");
  expect(deliveredFail.attachments[0].error).toEqual(expect.any(String));
  expect(deliveredFail.attachments[0].path).toBeUndefined();
  await gw.peer!.waitMessage((m) => m.text === "后续消息");

  // Caption with /bb command
  await feed({
    chat: group,
    from: ALICE,
    caption: "/bb classifier off",
    document: { file_id: "doc_ok", file_unique_id: "u_ok2", file_name: "cfg.txt", mime_type: "text/plain", file_size: 10 },
  });
  expect(gw.repo.classifier().enabled).toBe(false);

  // message_reaction: bound added/removed + unbound dropped
  const reactBefore = gw.log.inboundAfter(0, 1000).length;
  await feedUpdate({
    message_reaction: {
      chat: group,
      message_id: 501,
      user: BOB,
      date: Math.floor(Date.now() / 1000),
      old_reaction: [],
      new_reaction: [{ type: "emoji", emoji: "🔥" }],
    },
  });
  await feedUpdate({
    message_reaction: {
      chat: group,
      message_id: 501,
      user: BOB,
      date: Math.floor(Date.now() / 1000),
      old_reaction: [{ type: "emoji", emoji: "🔥" }],
      new_reaction: [],
    },
  });
  await feedUpdate({
    message_reaction: {
      chat: { id: -100998, type: "supergroup", title: "unbound-react" },
      message_id: 502,
      user: BOB,
      date: Math.floor(Date.now() / 1000),
      old_reaction: [],
      new_reaction: [{ type: "emoji", emoji: "👍" }],
    },
  });
  const reactRows = gw.log.inboundAfter(0, 1000).slice(reactBefore).filter((r) => r.kind === "reaction");
  expect(reactRows).toHaveLength(2);
  expect(reactRows[0]!.payload).toMatchObject({ kind: "reaction", trigger: false, reaction: { emoji: "🔥", added: true } });
  expect(reactRows[1]!.payload).toMatchObject({ kind: "reaction", trigger: false, reaction: { emoji: "🔥", added: false } });

  // Invalid, expired, and reused bearbot-* tokens via Ingest
  sentMessages.length = 0;
  await feed({ chat: dm, from: BOB, text: "bearbot-invalidtokenvalue123456" });
  await waitFor("invalid token notice", () => sentMessages.find((m) => m.text.includes("令牌无效、已经使用或已经过期")));

  const expired = gw.tokens.create(1);
  await sleep(10);
  sentMessages.length = 0;
  await feed({ chat: dm, from: BOB, text: expired.token });
  await waitFor("expired token notice", () => sentMessages.find((m) => m.text.includes("令牌无效、已经使用或已经过期")));

  const valid = gw.tokens.create(60_000);
  sentMessages.length = 0;
  await feed({ chat: dm, from: BOB, text: valid.token });
  await waitFor("claimed token notice", () => sentMessages.find((m) => m.text.includes("已成为 bearbot 管理员")));
  expect(gw.repo.isAdmin("telegram:555")).toBe(true);

  sentMessages.length = 0;
  await feed({ chat: dm, from: ALICE, text: valid.token });
  await waitFor("reused token notice", () => sentMessages.find((m) => m.text.includes("令牌无效、已经使用或已经过期")));
});

test("attachment-only !steer triggers with empty text and delivers the downloaded attachment", async () => {
  const group = { id: -100701, type: "supergroup" as const, title: "steer-att" };
  putBinding(gw.repo, "telegram:-100701", { channelName: "steer-att", trigger: "mention" });
  gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
  fileResponses.set("steer_only_doc", { status: 200, body: PNG });

  await feed({
    chat: group,
    from: ALICE,
    caption: "!steer",
    document: { file_id: "steer_only_doc", file_unique_id: "u_so", file_name: "only.png", mime_type: "image/png", file_size: PNG.length },
  });

  const delivered = await gw.peer!.waitMessage((m) => m.steer === true && m.attachments.length === 1);
  expect(delivered).toMatchObject({
    text: "",
    trigger: true,
    steer: true,
    sender: { id: "telegram:111", role: "admin" },
  });
  expect(delivered.attachments[0]).toMatchObject({ type: "file", name: "only.png", mimeType: "image/png", size: PNG.length });
  expect(readFileSync(join(gw.root, "ws", delivered.attachments[0].path)).equals(PNG)).toBe(true);
  expect(sentMessages.some((m) => m.text.includes("用法：!steer <文本>"))).toBe(false);
});

test("slow non-console attachment download keeps pending: true and head-of-line blocks bridge.pump() until settled", async () => {
  const group = { id: -100702, type: "supergroup" as const, title: "hol-group" };
  putBinding(gw.repo, "telegram:-100702", { channelName: "hol-group", trigger: "all" });

  let downloadStarted = false;
  let heldRes: ServerResponse | null = null;
  fileResponses.set("slow_hol", (res) => {
    downloadStarted = true;
    heldRes = res;
  });

  try {
    await feed({
      chat: group,
      from: ALICE,
      caption: "慢附件消息",
      document: { file_id: "slow_hol", file_unique_id: "u_hol", file_name: "slow.png", mime_type: "image/png", file_size: PNG.length },
    });
    await waitFor("slow attachment download in-flight", () => (downloadStarted ? true : undefined));

    // Second fast text message arrives while first is still pending
    await feed({ chat: group, from: BOB, text: "后续快消息" });

    // Both rows are in message_log (first still pending), yet neither has been pumped to bearbot-im
    const logged = gw.log.inboundAfter(0, 100);
    expect(logged).toHaveLength(2);
    expect(logged[0]!.payload.pending).toBe(true);
    expect(logged[1]!.payload.pending).toBeUndefined();
    await gw.peer!.request("targets", {});
    expect(gw.peer!.messages()).toEqual([]);

    // Release the held attachment download -> both messages flush in exact seq order
    heldRes!.writeHead(200, { "content-length": PNG.length });
    heldRes!.end(PNG);

    await gw.peer!.waitMessage((m) => m.text === "后续快消息");
    const delivered = gw.peer!.messages();
    expect(delivered.map((m) => m.text)).toEqual(["慢附件消息", "后续快消息"]);
    expect(delivered[0]!.seq[0]).toBe(logged[0]!.seq);
    expect(delivered[1]!.seq[0]).toBe(logged[1]!.seq);
    expect(delivered[0]!.seq[0]).toBeLessThan(delivered[1]!.seq[0]);
    expect(delivered[0]!.attachments[0]).toMatchObject({ type: "file", name: "slow.png", size: PNG.length });
    expect(readFileSync(join(gw.root, "ws", delivered[0]!.attachments[0].path)).equals(PNG)).toBe(true);
  } finally {
    if (heldRes !== null && !(heldRes as ServerResponse).writableEnded) (heldRes as ServerResponse).destroy();
  }
});

test("maintenance notice is suppressed on unbound channels and non-triggering messages, sent once on bound triggering channels", async () => {
  const unbound = { id: -100703, type: "supergroup" as const, title: "unbound-maint" };
  const bound = { id: -100704, type: "supergroup" as const, title: "bound-maint" };
  putBinding(gw.repo, "telegram:-100704", { channelName: "bound-maint", trigger: "mention" });

  gw.agentState.update("repairing", "正在修复");

  // Unbound channel: dropped silently without maintenance notice
  await feed({ chat: unbound, from: BOB, text: "@bearbot 你好" });
  // Bound channel, non-triggering message: recorded without maintenance notice
  await feed({ chat: bound, from: BOB, text: "普通闲聊" });
  await sleep(50);
  expect(sentMessages).toEqual([]);

  // Bound channel, triggering message: sends maintenance notice once
  await feed({ chat: bound, from: BOB, text: "@bearbot 帮我看下" });
  await waitFor("bound maintenance notice", () =>
    sentMessages.find((m) => String(m.chat_id) === String(bound.id) && m.text === gw.cfg.maintenanceNotice),
  );

  // Second triggering message on the same bound channel does not send a duplicate notice
  await feed({ chat: bound, from: BOB, text: "@bearbot 再问一次" });
  await sleep(50);
  expect(sentMessages.filter((m) => m.text === gw.cfg.maintenanceNotice)).toHaveLength(1);
  expect(sentMessages.some((m) => String(m.chat_id) === String(unbound.id))).toBe(false);
});

test("Ingest.action drops actions in repairing/maintenance states and when bridge is disconnected without queueing or replaying", async () => {
  const group = { id: -100705, type: "supergroup" as const, title: "action-states" };
  putBinding(gw.repo, "telegram:-100705", { channelName: "action-states" });

  const fireCallback = async (targetGw: InProcessGateway, actionId: string, msgId: number) => {
    const tasks = (targetGw.platforms.telegram as unknown as UpdateFeed).processUpdate(
      {
        update_id: updateId++,
        callback_query: {
          id: `cb-state-${updateId}`,
          from: BOB,
          chat_instance: "inst",
          data: encodeCallbackData(actionId, "v"),
          message: { message_id: msgId, date: Math.floor(Date.now() / 1000), chat: group, text: "card" },
        },
      },
      { deduplicate: false },
    );
    await Promise.all(tasks ?? []);
  };

  // Non-running states: repairing & maintenance
  gw.agentState.update("repairing", "fixing");
  await fireCallback(gw, "act_repairing", 10);
  gw.agentState.update("maintenance", "halted");
  await fireCallback(gw, "act_maintenance", 11);
  gw.agentState.update("running", null);
  await gw.peer!.request("targets", {});
  expect(gw.peer!.notifications.filter((n) => n.method === "action")).toEqual([]);
  expect(gw.log.inboundAfter(0, 100)).toEqual([]);

  // Disconnected bridge while running
  const sub = await createInProcessGateway({
    prefix: "/tmp/bbtg-act",
    name: "tg-action-disconnected",
    config: { platforms: { telegram: { botToken: "123456:offline-test-token" } } },
    listenBridge: true,
  });
  let reconnected: RpcPeer | null = null;
  try {
    putBinding(sub.repo, "telegram:-100705", { channelName: "action-states" });
    await sub.peer!.close();
    await waitFor("bridge peer closed", () => (sub.peer!.closed ? true : undefined));

    await fireCallback(sub, "act_disconnected", 12);
    expect(sub.log.inboundAfter(0, 100)).toEqual([]);

    reconnected = await RpcPeer.connect(sub.cfg.gatewaySocket);
    await reconnected.request("hello", {});
    await reconnected.request("targets", {});
    expect(reconnected.notifications.filter((n) => n.method === "action")).toEqual([]);

    // Once reconnected and running, subsequent actions are delivered normally
    await fireCallback(sub, "act_after_reconnect", 13);
    const delivered = await reconnected.waitNotification("action", (a) => a.actionId === "act_after_reconnect");
    expect(delivered).toMatchObject({ platform: "telegram", thread: "telegram:-100705", actionId: "act_after_reconnect", value: "v" });
  } finally {
    await reconnected?.close();
    await sub.close();
  }
});
