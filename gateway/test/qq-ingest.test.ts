import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { QQMessageMention } from "@amatsuka/chat-adapter-qq";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { createLogger, toChatLogger } from "../src/log.ts";
import type { InboundRow } from "../src/message-log.ts";
import { Outbound } from "../src/outbound.ts";
import { Platforms } from "../src/platforms.ts";
import { createInProcessGateway, makeTestConfig, putBinding, sleep, waitFor, type InProcessGateway } from "./helpers.ts";

const GROUP = "qq:group/G_BEARBOT_TEST";
const QQ_TEST_PLATFORM = { qq: { appId: "102000000", clientSecret: "not-a-real-secret", sandbox: true, markdown: true } };

type QQServerOptions = {
  withRefIdx?: boolean;
  onRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown>,
  ) => boolean | void;
};

type QQTestServer = {
  baseUrl: string;
  tokenEndpoint: string;
  sentRequests: { url: string; body: Record<string, unknown> }[];
  close(): Promise<void>;
};

async function startQQServer(options: QQServerOptions = {}): Promise<QQTestServer> {
  const sentRequests: { url: string; body: Record<string, unknown> }[] = [];
  let seq = 1;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      if (req.url === "/app/getAppAccessToken") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "test-access-token", expires_in: 7200 }));
        return;
      }
      if (options.onRequest?.(req, res, parsed) === true) return;
      if ((req.url ?? "").endsWith("/files")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ file_info: `FILE_INFO_${seq++}` }));
        return;
      }
      const id = `SENT_${seq}`;
      const refIdx = `REF_OUT_${seq}`;
      seq += 1;
      sentRequests.push({ url: req.url ?? "", body: parsed });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          timestamp: new Date().toISOString(),
          ...(options.withRefIdx ? { ext_info: { ref_idx: refIdx } } : {}),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    tokenEndpoint: `${baseUrl}/app/getAppAccessToken`,
    sentRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let gw: InProcessGateway;
let frame = 1;
let prevApiBaseUrl: string | undefined;
let prevTokenUrl: string | undefined;

function withQQEndpoints<T>(baseUrl: string, tokenEndpoint: string, fn: () => T): T {
  const prevApi = process.env.QQ_API_BASE_URL;
  const prevTok = process.env.QQ_TOKEN_URL;
  process.env.QQ_API_BASE_URL = baseUrl;
  process.env.QQ_TOKEN_URL = tokenEndpoint;
  const restore = () => {
    if (prevApi === undefined) delete process.env.QQ_API_BASE_URL;
    else process.env.QQ_API_BASE_URL = prevApi;
    if (prevTok === undefined) delete process.env.QQ_TOKEN_URL;
    else process.env.QQ_TOKEN_URL = prevTok;
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(restore) as T;
    }
    restore();
    return result;
  } catch (e) {
    restore();
    throw e;
  }
}

function makeQQOutbound(baseUrl: string, markdown: boolean, name: string): { outbound: Outbound; platforms: Platforms } {
  const logger = createLogger("silent");
  const outCfg = makeTestConfig(gw.root, name, { platforms: { qq: { ...QQ_TEST_PLATFORM.qq, markdown } } });
  const outPlatforms = withQQEndpoints(baseUrl, `${baseUrl}/app/getAppAccessToken`, () => new Platforms(outCfg, logger, toChatLogger(logger)));
  return {
    outbound: new Outbound(outPlatforms, gw.log, gw.repo, logger, join(gw.root, "ws")),
    platforms: outPlatforms,
  };
}

beforeAll(() => {
  prevApiBaseUrl = process.env.QQ_API_BASE_URL;
  prevTokenUrl = process.env.QQ_TOKEN_URL;
  process.env.QQ_API_BASE_URL = "http://127.0.0.1:9";
  process.env.QQ_TOKEN_URL = "http://127.0.0.1:9/app/getAppAccessToken";
});

afterAll(() => {
  if (prevApiBaseUrl === undefined) delete process.env.QQ_API_BASE_URL;
  else process.env.QQ_API_BASE_URL = prevApiBaseUrl;
  if (prevTokenUrl === undefined) delete process.env.QQ_TOKEN_URL;
  else process.env.QQ_TOKEN_URL = prevTokenUrl;
});

beforeEach(async () => {
  frame = 1;
  gw = await createInProcessGateway({
    prefix: "/tmp/bbqq",
    name: "qq-ingest",
    config: { platforms: QQ_TEST_PLATFORM },
    listenBridge: true,
  });
  putBinding(gw.repo, GROUP);
});

afterEach(async () => {
  await gw.close();
});

type GroupMessage = {
  id: string;
  member: string | null;
  memberNickname?: string;
  username?: string;
  content: string;
  ext: string[];
  mentions?: QQMessageMention[];
  quoted?: { msgIdx: string; content: string };
  eventType?: "GROUP_MESSAGE_CREATE" | "GROUP_AT_MESSAGE_CREATE" | "C2C_MESSAGE_CREATE";
  groupOpenId?: string;
};

async function feed(m: GroupMessage): Promise<InboundRow> {
  const eventType = m.eventType ?? "GROUP_MESSAGE_CREATE";
  const author: Record<string, unknown> =
    m.member === null
      ? {}
      : eventType === "C2C_MESSAGE_CREATE"
        ? { user_openid: m.member, ...(m.username !== undefined ? { username: m.username } : {}) }
        : {
            member_openid: m.member,
            ...(m.memberNickname !== undefined ? { member_nickname: m.memberNickname } : {}),
            ...(m.username !== undefined ? { username: m.username } : {}),
          };
  const d: Record<string, unknown> = {
    id: m.id,
    content: m.content,
    timestamp: new Date().toISOString(),
    ...(eventType === "C2C_MESSAGE_CREATE" ? {} : { group_openid: m.groupOpenId ?? GROUP.slice("qq:group/".length) }),
    author,
    message_scene: { source: "default", ext: m.ext },
    message_type: m.quoted ? 103 : 0,
  };
  if (m.mentions) d.mentions = m.mentions;
  if (m.quoted) d.msg_elements = [{ msg_idx: m.quoted.msgIdx, content: m.quoted.content, message_type: 0 }];
  const tasks: Promise<unknown>[] = [];
  const s = frame++;
  await gw.platforms.qq!.handleSocketModePayload({ op: 0, s, t: eventType, id: `${eventType}:${s}`, d }, {
    waitUntil: (task) => tasks.push(task),
  });
  await Promise.all(tasks);
  return gw.log.inboundAfter(0, 1000).findLast((row) => row.messageId === m.id)!;
}

test("QQ messages keep their quote index; a quote names the quoted message and its sender", async () => {
  const asked = await feed({ id: "ROBOT1.0_alice", member: "M_ALICE", content: "今天天气怎么样", ext: ["msg_idx=REFIDX_alice"] });
  expect(asked.quoteId).toBe("REFIDX_alice");
  expect(asked.payload.replyTo).toBeUndefined();

  const quoting = await feed({
    id: "ROBOT1.0_bob",
    member: "M_BOB",
    content: "我也想知道",
    ext: ["msg_idx=REFIDX_bob", "ref_msg_idx=REFIDX_alice"],
    quoted: { msgIdx: "REFIDX_alice", content: "今天天气怎么样" },
  });
  expect(quoting.quoteId).toBe("REFIDX_bob");
  expect(quoting.payload.text).toBe("我也想知道");
  expect(quoting.payload.replyTo).toEqual({ id: "ROBOT1.0_alice", sender: "qq:M_ALICE", name: "M_ALICE", text: "今天天气怎么样" });

  const empty = await feed({
    id: "ROBOT1.0_empty_reply",
    member: "M_BOB",
    content: "",
    ext: ["msg_idx=REFIDX_empty_reply", "ref_msg_idx=REFIDX_alice"],
    quoted: { msgIdx: "REFIDX_alice", content: "今天天气怎么样" },
  });
  expect(empty.payload.text).toBe("");
  expect(empty.payload.replyTo).toEqual({ id: "ROBOT1.0_alice", sender: "qq:M_ALICE", name: "M_ALICE", text: "今天天气怎么样" });

  gw.log.insertOutbound({
    threadId: GROUP,
    channelId: GROUP,
    messageId: "ROBOT1.0_bot",
    payload: { platform: "qq", channel: { id: GROUP, isDM: false }, text: "上海 18℃ 小雨", attachments: [] },
    quoteId: "REFIDX_bot",
  });
  const toBot = await feed({
    id: "ROBOT1.0_carol",
    member: "M_CAROL",
    content: "明天呢",
    ext: ["msg_idx=REFIDX_carol", "ref_msg_idx=REFIDX_bot"],
    quoted: { msgIdx: "REFIDX_bot", content: "上海 18℃ 小雨" },
  });
  expect(toBot.payload.text).toBe("明天呢");
  expect(toBot.payload.replyTo).toEqual({ id: "ROBOT1.0_bot", sender: "qq:bot", name: "bearbot", text: "上海 18℃ 小雨" });

  const unknown = await feed({
    id: "ROBOT1.0_dave",
    member: "M_DAVE",
    content: "这是什么",
    ext: ["msg_idx=REFIDX_dave", "ref_msg_idx=REFIDX_old"],
    quoted: { msgIdx: "REFIDX_old", content: "很早的消息" },
  });
  expect(unknown.payload.replyTo).toEqual({ id: "", sender: "", name: "", text: "很早的消息" });

  const plain = await feed({ id: "ROBOT1.0_erin", member: "M_ERIN", content: "没有索引", ext: [] });
  expect(plain.quoteId).toBeNull();
});

test("a QQ message without an openid is not processed, so no sender gets the shared identity qq:unknown", async () => {
  await feed({ id: "ROBOT1.0_anon", member: null, content: "没有发送者", ext: ["msg_idx=REFIDX_anon"] });
  const { token } = gw.tokens.create(600000);
  await feed({ id: "ROBOT1.0_anon_token", member: null, content: token, ext: [] });
  const ids = gw.log.inboundAfter(0, 1000).map((row) => row.messageId);
  expect(ids).not.toContain("ROBOT1.0_anon");
  expect(gw.repo.isAdmin("qq:unknown")).toBe(false);
  await feed({ id: "ROBOT1.0_frank_token", member: "M_FRANK", content: token, ext: [] });
  expect(gw.repo.isAdmin("qq:M_FRANK")).toBe(true);
});

test("a QQ slash command keeps its quote index and strips leading mention in GROUP_AT_MESSAGE_CREATE", async () => {
  const row = await feed({ id: "ROBOT1.0_cmd", member: "M_ALICE", content: "/weather 上海", ext: ["msg_idx=REFIDX_cmd"] });
  expect(row.kind).toBe("command");
  expect(row.quoteId).toBe("REFIDX_cmd");

  const BOT_ID = "00000000000000000000000000000001";
  const atCmd = await feed({
    id: "ROBOT1.0_at_cmd",
    member: "M_ALICE",
    content: `<@${BOT_ID}> /ask 杭州天气`,
    ext: ["msg_idx=REFIDX_at_cmd"],
    eventType: "GROUP_AT_MESSAGE_CREATE",
    mentions: [{ member_openid: BOT_ID, is_you: true }],
  });
  expect(atCmd.kind).toBe("command");
  expect(atCmd.payload.command).toEqual({ name: "/ask", args: "杭州天气" });
  expect(atCmd.quoteId).toBe("REFIDX_at_cmd");

  gw.repo.putAdmin({ identity: "qq:M_ALICE", displayName: "Alice", notifyThread: GROUP, addedBy: "test" });
  await feed({
    id: "ROBOT1.0_at_bb",
    member: "M_ALICE",
    content: `<@${BOT_ID}> /bb classifier off`,
    ext: [],
    eventType: "GROUP_AT_MESSAGE_CREATE",
    mentions: [{ member_openid: BOT_ID, is_you: true }],
  });
  expect(gw.repo.classifier().enabled).toBe(false);
});

test("QQ trigger modes: mention and prefix across group and DM", async () => {
  putBinding(gw.repo, GROUP, { trigger: "mention" });
  const noMention = await feed({ id: "ROBOT1.0_nom", member: "M_ALICE", content: "普通群聊", ext: [] });
  expect(noMention.payload.trigger).toBe(false);

  const atMention = await feed({
    id: "ROBOT1.0_atm",
    member: "M_ALICE",
    content: "艾特机器人",
    ext: [],
    eventType: "GROUP_AT_MESSAGE_CREATE",
  });
  expect(atMention.payload.trigger).toBe(true);

  const dmChannel = "qq:c2c/M_DM_USER";
  putBinding(gw.repo, dmChannel, { trigger: "mention" });
  const dmMsg = await feed({
    id: "ROBOT1.0_dm",
    member: "M_DM_USER",
    content: "私聊不用艾特",
    ext: [],
    eventType: "C2C_MESSAGE_CREATE",
  });
  expect(dmMsg.payload.channel.isDM).toBe(true);
  expect(dmMsg.payload.trigger).toBe(true);

  putBinding(gw.repo, GROUP, { trigger: "prefix", prefix: "!ask" });
  const matched = await feed({ id: "ROBOT1.0_pref_ok", member: "M_ALICE", content: "  !ask 问题内容", ext: [] });
  expect(matched.payload.trigger).toBe(true);
  expect(matched.payload.text).toBe("问题内容");

  const unmatched = await feed({ id: "ROBOT1.0_pref_no", member: "M_ALICE", content: "没有前缀", ext: [] });
  expect(unmatched.payload.trigger).toBe(false);
  expect(unmatched.payload.text).toBe("没有前缀");
});

test("replyTo to a QQ message that is not in message_log fails before anything is sent", async () => {
  gw.log.insertOutbound({
    threadId: GROUP,
    channelId: GROUP,
    messageId: "ROBOT1.0_existing_out",
    payload: { platform: "qq", channel: { id: GROUP, isDM: false }, text: "已存在", attachments: [] },
    quoteId: "REFIDX_existing",
  });
  await expect(gw.outbound.post(GROUP, { text: "回答", replyTo: "ROBOT1.0_missing" })).rejects.toThrow("找不到要回复的消息：ROBOT1.0_missing");
  expect(gw.log.history({ threadId: GROUP }, 100).filter((row) => row.direction === "out").map((row) => row.messageId)).toEqual([
    "ROBOT1.0_existing_out",
  ]);
});

test("QQ INTERACTION_CREATE emits a standalone action notification without touching message_log or rejecting valid senders", async () => {
  const countBefore = gw.log.inboundAfter(0, 1000).length;
  const feedInteraction = async (d: Record<string, unknown>) => {
    const tasks: Promise<unknown>[] = [];
    const s = frame++;
    await gw.platforms.qq!.handleSocketModePayload({ op: 0, s, t: "INTERACTION_CREATE", id: `INTERACTION_CREATE:${s}`, d }, {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);
  };

  await feedInteraction({
    id: "INT_1",
    type: 11,
    chat_type: 1,
    scene: "group",
    group_openid: GROUP.slice("qq:group/".length),
    group_member_openid: "M_ALICE",
    data: { resolved: { button_id: "confirm", button_data: "order-9", message_id: "ROBOT1.0_card" } },
  });

  const action = await gw.peer!.waitNotification("action", (a) => a.actionId === "confirm");
  expect(action).toMatchObject({
    platform: "qq",
    channel: { id: GROUP, isDM: false },
    thread: GROUP,
    messageId: "ROBOT1.0_card",
    actionId: "confirm",
    value: "order-9",
    sender: { id: "qq:M_ALICE", name: "M_ALICE", role: "member", isBot: false },
  });

  await feedInteraction({
    id: "INT_ANON",
    type: 11,
    chat_type: 1,
    scene: "group",
    group_openid: GROUP.slice("qq:group/".length),
    data: { resolved: { button_id: "anon_btn", button_data: "x", message_id: "ROBOT1.0_card" } },
  });
  await sleep(50);

  expect(gw.peer!.notifications.filter((n) => n.method === "action").map((n) => n.params.actionId)).not.toContain("anon_btn");
  expect(gw.log.inboundAfter(0, 1000).length).toBe(countBefore);
});

test("QQ inbound mentions expand to @name<id> using mentions payload, cache and message_log", async () => {
  const LI_SI = "7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D";
  const WANG_WU = "11223344556677889900AABBCCDDEEFF";
  const ZHAO_LIU = "AABBCCDDEEFF00112233445566778899";
  const BOT_ID = "00000000000000000000000000000001";
  const UNKNOWN_ID = "99999999999999999999999999999999";

  await feed({
    id: "ROBOT1.0_zhao",
    member: ZHAO_LIU,
    memberNickname: "赵六",
    content: "大家好",
    ext: ["msg_idx=REFIDX_zhao"],
  });

  const row = await feed({
    id: "ROBOT1.0_mentions",
    member: "M_ALICE",
    content: `<@${BOT_ID}> 帮我问 <@${LI_SI}>、<qqbot-at-user id="${WANG_WU}" />、<@${ZHAO_LIU}>、<@${UNKNOWN_ID}> 和 <@all>`,
    ext: ["msg_idx=REFIDX_mentions"],
    mentions: [
      { member_openid: BOT_ID, is_you: true },
      { member_openid: LI_SI, member_nickname: "群里李四", username: "李四" },
      { id: WANG_WU, username: "王五" },
      { member_openid: ZHAO_LIU },
    ],
  });
  expect(row.payload.mentionsBot).toBe(true);
  expect(row.payload.text).toBe(
    `@bearbot<${BOT_ID}> 帮我问 @群里李四<${LI_SI}>、@王五<${WANG_WU}>、@赵六<${ZHAO_LIU}>、@<${UNKNOWN_ID}> 和 @全体成员`,
  );

  const quoted = await feed({
    id: "ROBOT1.0_quote_mention",
    member: "M_BOB",
    content: "同意",
    ext: ["msg_idx=REFIDX_qm", "ref_msg_idx=REFIDX_mentions"],
    quoted: { msgIdx: "REFIDX_mentions", content: `问 <@${LI_SI}>` },
  });
  expect(quoted.payload.text).toBe("同意");
  expect(quoted.payload.replyTo?.text).toBe(`问 @群里李四<${LI_SI}>`);

  const cmd = await feed({
    id: "ROBOT1.0_cmd_mention",
    member: "M_BOB",
    content: `/ask <@${LI_SI}> 怎么看`,
    ext: ["msg_idx=REFIDX_cmd_m"],
  });
  expect(cmd.kind).toBe("command");
  expect(cmd.payload.command).toEqual({ name: "/ask", args: `@群里李四<${LI_SI}> 怎么看` });
  expect(cmd.payload.text).toBe(`/ask @群里李四<${LI_SI}> 怎么看`);
});

test("QQ outbound rewrites mentions to <qqbot-at-user> in group markdown and readable @name in plain/quote/DM", async () => {
  const LI_SI = "7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D";
  const SPACE_USER = "1234567890ABCDEF1234567890ABCDEF";
  await feed({ id: "ROBOT1.0_alice", member: "M_ALICE", content: "原消息", ext: ["msg_idx=REFIDX_alice"] });

  const server = await startQQServer();
  const makeOutbound = (markdown: boolean) => {
    const { outbound, platforms } = makeQQOutbound(server.baseUrl, markdown, "qq-outbound");
    platforms.qq!.rememberUser(LI_SI, "李四");
    platforms.qq!.rememberUser(SPACE_USER, "Alice Smith");
    return outbound;
  };

  try {
    const mdOutbound = makeOutbound(true);
    const original = [
      `你好 @李四<${LI_SI}>、@${LI_SI}、@qq:${LI_SI}、@<${LI_SI}>、<@${LI_SI}>`,
      `空格昵称 @Alice Smith<${SPACE_USER}> 与已有 <qqbot-at-user id="${LI_SI}" />`,
      `行内代码 \`@${LI_SI}\`、邮箱 user@${LI_SI}.com、普通词 @bearbot 与 @amatsuka/chat-adapter-qq`,
      "```ts",
      `const x = "@${LI_SI}";`,
      "```",
    ].join("\n");

    await mdOutbound.post(GROUP, { markdown: original });
    const mdReq = server.sentRequests.at(-1)!;
    expect(mdReq.url).toBe(`/v2/groups/${GROUP.slice("qq:group/".length)}/messages`);
    expect(mdReq.body.msg_type).toBe(2);
    const sentMd = (mdReq.body.markdown as { content: string }).content;
    const tagLi = `<qqbot-at-user id="${LI_SI}" />`;
    const tagSpace = `<qqbot-at-user id="${SPACE_USER}" />`;
    expect(sentMd).toBe(
      [
        `你好 ${tagLi}、${tagLi}、${tagLi}、${tagLi}、${tagLi}`,
        `空格昵称 ${tagSpace} 与已有 ${tagLi}`,
        `行内代码 \`@${LI_SI}\`、邮箱 <user@${LI_SI}.com>、普通词 @bearbot 与 @amatsuka/chat-adapter-qq`,
        "",
        "```ts",
        `const x = "@${LI_SI}";`,
        "```",
      ].join("\n"),
    );
    const logged = gw.log.history({ threadId: GROUP }, 10).at(-1)!;
    expect(logged.direction).toBe("out");
    expect((logged.payload as { text: string }).text).toBe(original);

    await mdOutbound.post(GROUP, {
      markdown: `回复 @李四<${LI_SI}> 和 <qqbot-at-user id="${SPACE_USER}" />`,
      replyTo: "ROBOT1.0_alice",
    });
    const quoteReq = server.sentRequests.at(-1)!;
    expect(quoteReq.body.msg_type).toBe(0);
    expect(quoteReq.body.content).toBe("回复 @李四 和 @Alice Smith");
    expect(quoteReq.body.message_reference).toEqual({ message_id: "REFIDX_alice", ignore_get_message_error: true });

    const plainOutbound = makeOutbound(false);
    await plainOutbound.post(GROUP, {
      markdown: `通知 @李四<${LI_SI}> 与 @${LI_SI} 与 <qqbot-at-user id="${LI_SI}" />`,
    });
    const plainReq = server.sentRequests.at(-1)!;
    expect(plainReq.body.msg_type).toBe(0);
    expect(plainReq.body.content).toBe("通知 @李四 与 @李四 与 @李四");

    await mdOutbound.post(`qq:c2c/${LI_SI}`, {
      markdown: `私聊提到 @李四<${LI_SI}>`,
    });
    const dmReq = server.sentRequests.at(-1)!;
    expect(dmReq.url).toBe(`/v2/users/${LI_SI}/messages`);
    expect(dmReq.body.msg_type).toBe(2);
    expect((dmReq.body.markdown as { content: string }).content).toBe("私聊提到 @李四");
  } finally {
    await server.close();
  }
});

test("QQ outbound converts unmatched, renamed, @-containing, and long nicknames (#39) and logs each part (#43)", async () => {
  const UNKNOWN_HEX = "ABCDEF0123456789ABCDEF0123456789";
  const RENAMED_HEX = "11112222333344445555666677778888";
  const LONG_NAME = "A".repeat(80);
  await feed({ id: "ROBOT1.0_alice", member: "M_ALICE", content: "原消息", ext: ["msg_idx=REFIDX_alice"] });

  const server = await startQQServer({ withRefIdx: true });
  const makeOutbound = (markdown: boolean) => {
    const { outbound, platforms } = makeQQOutbound(server.baseUrl, markdown, "qq-outbound-39-43");
    platforms.qq!.rememberUser(RENAMED_HEX, "New Name");
    return outbound;
  };

  try {
    const dirty = await feed({
      id: "ROBOT1.0_dirty_nick",
      member: UNKNOWN_HEX,
      content: `hi <@${UNKNOWN_HEX}>`,
      ext: ["msg_idx=REFIDX_dirty"],
      mentions: [{ member_openid: UNKNOWN_HEX, member_nickname: "Alice<tag>\nBob" }],
    });
    expect(dirty.payload.text).toBe(`hi @Alice tag Bob<${UNKNOWN_HEX}>`);

    const mdOutbound = makeOutbound(true);
    const UNSEEN_HEX = "FEDCBA9876543210FEDCBA9876543210";
    const text = `hi @Old Name<${RENAMED_HEX}> @Space Unmatched<${UNSEEN_HEX}> @foo@bar<${UNSEEN_HEX}> @${LONG_NAME}<${UNSEEN_HEX}>`;
    await mdOutbound.post(GROUP, { markdown: text });
    const mdReq = server.sentRequests.at(-1)!;
    const tagRenamed = `<qqbot-at-user id="${RENAMED_HEX}" />`;
    const tagUnseen = `<qqbot-at-user id="${UNSEEN_HEX}" />`;
    expect((mdReq.body.markdown as { content: string }).content).toBe(
      `hi ${tagRenamed} ${tagUnseen} ${tagUnseen} ${tagUnseen}`,
    );

    const plainOutbound = makeOutbound(false);
    await plainOutbound.post(GROUP, { markdown: text });
    const plainReq = server.sentRequests.at(-1)!;
    expect(plainReq.body.content).toBe(`hi @New Name @Space Unmatched @foo@bar @${LONG_NAME}`);

    await mdOutbound.post(`qq:c2c/${UNSEEN_HEX}`, { markdown: `dm @Space Unmatched<${UNSEEN_HEX}>` });
    expect((server.sentRequests.at(-1)!.body.markdown as { content: string }).content).toBe("dm @Space Unmatched");

    await mdOutbound.post(GROUP, {
      markdown: `quote @Old Name<${RENAMED_HEX}> @Space Unmatched<${UNSEEN_HEX}>`,
      replyTo: "ROBOT1.0_alice",
    });
    expect(server.sentRequests.at(-1)!.body.content).toBe("quote @New Name @Space Unmatched");

    // #43: QQ text + 2 files splits into 3 outbound sends and 3 message_log rows; ref points to the first.
    const beforeCount = server.sentRequests.length;
    const ref = await mdOutbound.post(GROUP, {
      markdown: "附带两个文件",
      files: [
        { data: Buffer.from("one"), filename: "a.txt", mimeType: "text/plain" },
        { data: Buffer.from("two"), filename: "b.txt", mimeType: "text/plain" },
      ],
      replyTo: "ROBOT1.0_alice",
    });
    const newReqs = server.sentRequests.slice(beforeCount);
    expect(newReqs).toHaveLength(3);
    expect(newReqs[0]!.body.message_reference).toEqual({ message_id: "REFIDX_alice", ignore_get_message_error: true });
    expect(newReqs[1]!.body.message_reference).toBeUndefined();
    expect(newReqs[2]!.body.message_reference).toBeUndefined();

    const outRows = gw.log.history({ threadId: GROUP }, 20).filter((r) => r.direction === "out").slice(-3);
    expect(outRows).toHaveLength(3);
    expect(ref).toBe(`${GROUP}|${outRows[0]!.messageId}`);
    expect(outRows[0]!.quoteId).not.toBe(outRows[2]!.quoteId);
    expect((outRows[0]!.payload as { text: string; attachments: unknown[] }).text).toBe("附带两个文件");
    expect((outRows[0]!.payload as { attachments: unknown[] }).attachments).toHaveLength(0);
    expect((outRows[1]!.payload as { attachments: { name: string }[] }).attachments[0]!.name).toBe("a.txt");
    expect((outRows[2]!.payload as { attachments: { name: string }[] }).attachments[0]!.name).toBe("b.txt");
  } finally {
    await server.close();
  }
});

test("QQ /bb admin add quoting an inbound message resolves the quoted member without failing on unknown author", async () => {
  gw.repo.addAdmin({ identity: "qq:M_OWNER", displayName: "Owner", addedBy: "test" });
  await feed({ id: "ROBOT1.0_target", member: "M_CANDIDATE", memberNickname: "候选人", content: "大家好", ext: ["msg_idx=REFIDX_candidate"] });

  const tasks: Promise<unknown>[] = [];
  const s = frame++;
  await gw.platforms.qq!.handleSocketModePayload(
    {
      op: 0,
      s,
      t: "GROUP_MESSAGE_CREATE",
      id: `GROUP_MESSAGE_CREATE:${s}`,
      d: {
        id: "ROBOT1.0_bb_quote",
        content: "/bb admin add",
        timestamp: new Date().toISOString(),
        group_openid: GROUP.slice("qq:group/".length),
        author: { member_openid: "M_OWNER", member_nickname: "Owner" },
        message_scene: { source: "default", ext: ["msg_idx=REFIDX_bb_quote", "ref_msg_idx=REFIDX_candidate"] },
        message_type: 103,
        msg_elements: [{ msg_idx: "REFIDX_candidate", content: "大家好", message_type: 0 }],
      },
    },
    { waitUntil: (task) => tasks.push(task) },
  );
  await Promise.all(tasks);
  await waitFor("quoted QQ member added as admin", () => (gw.repo.isAdmin("qq:M_CANDIDATE") ? true : undefined));
  expect(gw.repo.isAdmin("qq:M_CANDIDATE")).toBe(true);
});

test("QQ channel names resolve via group/user info APIs, persist to binding, and threads.rename clears failure cooldown", async () => {
  const GROUP_OK = "0DF780A20E77E1852D35CD7414C16105";
  const GROUP_DENIED = "11111111111111111111111111111111";
  const USER_OK = "22222222222222222222222222222222";
  let groupInfoCalls = 0;
  let deniedCalls = 0;
  let allowDeniedGroup = false;

  const server = await startQQServer({
    onRequest: (req, res) => {
      if (req.url === `/v2/groups/${GROUP_OK}/info`) {
        groupInfoCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ group_openid: GROUP_OK, group_name: "核心开发群" }));
        return true;
      }
      if (req.url === `/v2/groups/${GROUP_DENIED}/info`) {
        deniedCalls += 1;
        if (!allowDeniedGroup) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: 40184001, message: "permission denied" }));
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ group_openid: GROUP_DENIED, group_name: "恢复权限后的群" }));
        }
        return true;
      }
      if (req.url === `/v2/users/${USER_OK}/info`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ username: "张三", avatar: "", allow_proactive_msg: true }));
        return true;
      }
      return false;
    },
  });

  const sub = await withQQEndpoints(server.baseUrl, server.tokenEndpoint, () =>
    createInProcessGateway({
      prefix: "/tmp/bbqqname",
      name: "qq-names",
      config: { platforms: QQ_TEST_PLATFORM },
      running: false,
      withChat: false,
      listenCtl: true,
    }),
  );
  try {
    const ctlPeer = sub.ctlPeer!;
    const groupOkId = `qq:group/${GROUP_OK}`;
    const groupDeniedId = `qq:group/${GROUP_DENIED}`;
    const userOkId = `qq:c2c/${USER_OK}`;
    for (const channelId of [groupOkId, groupDeniedId, userOkId]) {
      putBinding(sub.repo, channelId);
      sub.log.insertInbound({
        kind: "message",
        threadId: channelId,
        channelId,
        messageId: `M_${channelId}`,
        payload: {
          kind: "message",
          id: `M_${channelId}`,
          platform: "qq",
          channel: { id: channelId, isDM: channelId.startsWith("qq:c2c/") },
          thread: channelId,
          sender: { id: `qq:${USER_OK}`, name: USER_OK, role: "member", isBot: false },
          time: new Date().toISOString(),
          text: "你好",
          mentionsBot: false,
          edited: false,
          attachments: [],
          trigger: true,
        },
        createdAt: Date.now(),
        quoteId: null,
      });
    }

    const list1 = (await ctlPeer.request("threads.list", { limit: 20 })) as {
      threads: Array<{ threadId: string; channelName: string | null }>;
    };
    const byId = new Map(list1.threads.map((t) => [t.threadId, t.channelName]));
    expect(byId.get(groupOkId)).toBe("核心开发群");
    expect(byId.get(userOkId)).toBe("张三");
    expect(byId.get(groupDeniedId)).toBeNull();
    expect(sub.repo.binding(groupOkId)?.channelName).toBe("核心开发群");
    expect(sub.repo.binding(userOkId)?.channelName).toBe("张三");
    expect(groupInfoCalls).toBe(1);
    expect(deniedCalls).toBe(1);

    // Second threads.list hits cache & negative cooldown without redundant API requests.
    allowDeniedGroup = true;
    await ctlPeer.request("threads.list", { limit: 20 });
    expect(groupInfoCalls).toBe(1);
    expect(deniedCalls).toBe(1);

    // Manual rename persists for a group whose API returned 403.
    const renamed = (await ctlPeer.request("threads.rename", { threadId: groupDeniedId, channelName: "运维告警群" })) as {
      thread: { threadId: string; channelName: string | null };
    };
    expect(renamed.thread).toMatchObject({ threadId: groupDeniedId, channelName: "运维告警群" });
    expect(sub.repo.binding(groupDeniedId)?.channelName).toBe("运维告警群");

    // Clearing the custom name on the previously 403-denied group calls clearChannelNameFailure
    // and immediately re-fetches the group name despite the 5-minute negative cooldown.
    const clearedDenied = (await ctlPeer.request("threads.rename", { threadId: groupDeniedId, channelName: null })) as {
      thread: { threadId: string; channelName: string | null };
    };
    expect(deniedCalls).toBe(2);
    expect(clearedDenied.thread.channelName).toBe("恢复权限后的群");
    expect(sub.repo.binding(groupDeniedId)?.channelName).toBe("恢复权限后的群");

    // Clearing a cached group keeps resolving from cache without extra API calls.
    const clearedOk = (await ctlPeer.request("threads.rename", { threadId: groupOkId, channelName: null })) as {
      thread: { threadId: string; channelName: string | null };
    };
    expect(groupInfoCalls).toBe(1);
    expect(clearedOk.thread.channelName).toBe("核心开发群");
    expect(sub.repo.binding(groupOkId)?.channelName).toBe("核心开发群");
  } finally {
    await sub.close();
    await server.close();
  }
});
