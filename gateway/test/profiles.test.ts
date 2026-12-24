import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createLogger, toChatLogger } from "../src/log.ts";
import { Platforms } from "../src/platforms.ts";
import { qqAvatarUrl, UserProfiles } from "../src/profiles.ts";
import type { InboundPayload } from "../src/types.ts";
import { createInProcessGateway, makeTestConfig, PNG, type InProcessGateway } from "./helpers.ts";

let gw: InProcessGateway;
let server: Server;
const calls: string[] = [];
const chats: Record<string, unknown> = {};

beforeAll(async () => {
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake Bot API did not bind");
  }
  process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${address.port}`;
  gw = await createInProcessGateway({
    prefix: "/tmp/bbprof",
    name: "profiles",
    running: false,
    withChat: false,
    config: {
      platforms: {
        telegram: { botToken: "123456:offline-test-token" },
        qq: { appId: "102000000", clientSecret: "not-a-real-secret", sandbox: true, markdown: true },
      },
    },
  });
});

afterAll(async () => {
  await gw.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.TELEGRAM_API_BASE_URL;
});

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? "";
  const method = url.split("/").at(-1) ?? "";
  calls.push(url);
  const reply = (value: unknown): void => {
    const data = JSON.stringify(value);
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
    res.end(data);
  };
  if (method === "getChat") {
    const chatId = String((await body(req)).chat_id);
    const chat = chats[chatId];
    if (chat === undefined) {
      reply({ ok: false, error_code: 400, description: "Bad Request: chat not found" });
      return;
    }
    reply({ ok: true, result: chat });
    return;
  }
  if (method === "getUserProfilePhotos") {
    if ((await body(req)).user_id !== "123") {
      reply({ ok: true, result: { total_count: 0, photos: [] } });
      return;
    }
    reply({ ok: true, result: { total_count: 1, photos: [[{ file_id: "small", width: 160, height: 160 }, { file_id: "big", width: 640, height: 640 }]] } });
    return;
  }
  if (method === "getFile") {
    reply({ ok: true, result: { file_id: "big", file_unique_id: "u", file_path: "photos/file_1.png" } });
    return;
  }
  if (url.endsWith("/file/bot123456:offline-test-token/photos/file_1.png")) {
    calls.push("file body");
    res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
    res.end(PNG);
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: false, error_code: 404, description: "Not Found" }));
}

test("telegram: the profile comes from getChat, the avatar from getUserProfilePhotos", async () => {
  chats["123"] = { id: 123, type: "private", first_name: "Alice", last_name: "Chen", username: "alice" };
  const info = await gw.profiles.info("telegram:123");
  expect(info).toEqual({ identity: "telegram:123", userId: "123", fullName: "Alice Chen", userName: "alice", isBot: false });

  const avatar = await gw.profiles.avatar("telegram:123");
  expect(avatar).toMatchObject({ identity: "telegram:123", mimeType: "image/png", size: PNG.length });
  expect(avatar!.path).toMatch(/^inbox\/\d{4}-\d{2}-\d{2}\/telegram:123-avatar\.png$/);
  expect(readFileSync(join(gw.root, "ws", avatar!.path)).equals(PNG)).toBe(true);
  expect(calls).toContain(`/bot123456:offline-test-token/getUserProfilePhotos`);
  expect(calls).toContain("file body");
});

test("telegram: telegram:chat:<id> is a group, its avatar is the chat photo", async () => {
  chats["-100123"] = {
    id: -100123,
    type: "supergroup",
    title: "测试群",
    username: "test_group",
    photo: { small_file_id: "s", big_file_id: "b" },
  };
  const info = await gw.profiles.info("telegram:chat:-100123");
  expect(info).toEqual({ identity: "telegram:chat:-100123", userId: "-100123", fullName: "测试群", userName: "test_group", isBot: false });

  const avatar = await gw.profiles.avatar("telegram:chat:-100123");
  expect(avatar).toMatchObject({ identity: "telegram:chat:-100123", mimeType: "image/png", size: PNG.length });
});

test("telegram: a user without a profile photo gets null, even when getChat has the chat photo", async () => {
  chats["456"] = { id: 456, type: "private", first_name: "Bob", photo: { small_file_id: "s", big_file_id: "b" } };
  expect(await gw.profiles.avatar("telegram:456")).toBeNull();
});

test("telegram: a chat the bot does not know falls back to the name in message_log", async () => {
  const payload: InboundPayload = {
    kind: "message",
    id: "1-1",
    platform: "telegram",
    channel: { id: "telegram:-100999", isDM: false },
    thread: "telegram:-100999",
    sender: { id: "telegram:999", name: "Bob", role: "member", isBot: false },
    time: "2026-11-02T10:00:00+08:00",
    text: "hi",
    mentionsBot: true,
    edited: false,
    attachments: [],
    trigger: true,
  };
  gw.log.insertInbound({ kind: "message", threadId: payload.thread, channelId: "telegram:-100999", messageId: payload.id, payload, createdAt: Date.now(), quoteId: null });

  expect(await gw.profiles.info("telegram:999")).toEqual({ identity: "telegram:999", userId: "999", fullName: "Bob", userName: "Bob", isBot: false });
  expect(await gw.profiles.avatar("telegram:999")).toBeNull();
});

test("qq: no profile interface, message_log gives the name; the avatar URL is the qlogo workaround", async () => {
  const payload: InboundPayload = {
    kind: "message",
    id: "1-2",
    platform: "qq",
    channel: { id: "qq:group/G1", isDM: false },
    thread: "qq:group/G1",
    sender: { id: "qq:MEMBER_OPENID", name: "小明", role: "member", isBot: false },
    time: "2026-11-02T10:00:00+08:00",
    text: "hi",
    mentionsBot: true,
    edited: false,
    attachments: [],
    trigger: true,
  };
  gw.log.insertInbound({ kind: "message", threadId: payload.thread, channelId: "qq:group/G1", messageId: payload.id, payload, createdAt: Date.now(), quoteId: null });

  expect(await gw.profiles.info("qq:MEMBER_OPENID")).toEqual({
    identity: "qq:MEMBER_OPENID",
    userId: "MEMBER_OPENID",
    fullName: "小明",
    userName: "小明",
    isBot: false,
  });
  expect(qqAvatarUrl("102000000", "MEMBER_OPENID")).toBe("https://q.qlogo.cn/qqapp/102000000/MEMBER_OPENID/640");
});

test("console: the builtin admin has no platform lookup and no avatar", async () => {
  const cfg = makeTestConfig(gw.root, "profiles-console", {
    gatewaySocket: join(gw.root, "gw2.sock"),
    ctlSocket: join(gw.root, "ctl2.sock"),
    database: join(gw.root, "gateway2.db"),
    console: { inputFd: 3, outputFd: 4 },
  });
  const logger = createLogger("silent");
  const consolePlatforms = new Platforms(cfg, logger, toChatLogger(logger));
  const consoleProfiles = new UserProfiles({ cfg, platforms: consolePlatforms, log: gw.log, logger });
  expect(await consoleProfiles.info("console:operator")).toEqual({
    identity: "console:operator",
    userId: "operator",
    fullName: "控制台",
    userName: "operator",
    isBot: false,
  });
  expect(await consoleProfiles.avatar("console:operator")).toBeNull();
  await consolePlatforms.stopReceiving();
  await expect(consoleProfiles.info("telegram:1")).rejects.toThrow(/平台 telegram 没有启用/);
});
