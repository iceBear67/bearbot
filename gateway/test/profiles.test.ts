import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createLogger, toChatLogger } from "../src/log.ts";
import { Platforms } from "../src/platforms.ts";
import { UserProfiles } from "../src/profiles.ts";
import type { InboundPayload } from "../src/types.ts";
import { createInProcessGateway, makeTestConfig, PNG, type InProcessGateway } from "./helpers.ts";

let gw: InProcessGateway;
let server: Server;
let prevTelegramApiBaseUrl: string | undefined;
const calls: string[] = [];
const chats: Record<string, unknown> = {};
const chatErrors: Record<string, { status: number; error_code: number; description: string }> = {};
const filePayloads: Record<string, Buffer> = {
  "photos/file_1.png": PNG,
};
let nextFilePath = "photos/file_1.png";

beforeAll(async () => {
  prevTelegramApiBaseUrl = process.env.TELEGRAM_API_BASE_URL;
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
  if (prevTelegramApiBaseUrl === undefined) delete process.env.TELEGRAM_API_BASE_URL;
  else process.env.TELEGRAM_API_BASE_URL = prevTelegramApiBaseUrl;
});

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(chats)) delete chats[key];
  for (const key of Object.keys(chatErrors)) delete chatErrors[key];
  for (const key of Object.keys(filePayloads)) delete filePayloads[key];
  filePayloads["photos/file_1.png"] = PNG;
  nextFilePath = "photos/file_1.png";
  gw.db.$client.exec("DELETE FROM message_log");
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
    const err = chatErrors[chatId];
    if (err !== undefined) {
      const data = JSON.stringify({ ok: false, error_code: err.error_code, description: err.description });
      res.writeHead(err.status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
      res.end(data);
      return;
    }
    const chat = chats[chatId];
    if (chat === undefined) {
      reply({ ok: false, error_code: 400, description: "Bad Request: chat not found" });
      return;
    }
    reply({ ok: true, result: chat });
    return;
  }
  if (method === "getUserProfilePhotos") {
    const uid = String((await body(req)).user_id);
    const err = chatErrors[`photo:${uid}`];
    if (err !== undefined) {
      const data = JSON.stringify({ ok: false, error_code: err.error_code, description: err.description });
      res.writeHead(err.status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
      res.end(data);
      return;
    }
    if (uid !== "123" && !uid.startsWith("70")) {
      reply({ ok: true, result: { total_count: 0, photos: [] } });
      return;
    }
    reply({ ok: true, result: { total_count: 1, photos: [[{ file_id: "small", width: 160, height: 160 }, { file_id: `big-${uid}`, width: 640, height: 640 }]] } });
    return;
  }
  if (method === "getFile") {
    reply({ ok: true, result: { file_id: "big", file_unique_id: "u", file_path: nextFilePath } });
    return;
  }
  const filePrefix = "/file/bot123456:offline-test-token/";
  if (url.startsWith(filePrefix)) {
    const rel = url.slice(filePrefix.length);
    const payload = filePayloads[rel];
    if (payload !== undefined) {
      calls.push("file body");
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": payload.length });
      res.end(payload);
      return;
    }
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

test("qq: no profile interface, message_log gives the name", async () => {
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

test("image format detection supports JPEG, GIF, WebP, and rejects unrecognized bytes", async () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
  const WEBP = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBP", "latin1"), Buffer.from("VP8 ", "latin1")]);
  const GARBAGE = Buffer.from("not an image at all");

  filePayloads["photos/img.jpg"] = JPEG;
  filePayloads["photos/img.gif"] = GIF;
  filePayloads["photos/img.webp"] = WEBP;
  filePayloads["photos/bad.bin"] = GARBAGE;

  try {
    nextFilePath = "photos/img.jpg";
    const jpg = await gw.profiles.avatar("telegram:701");
    expect(jpg).toMatchObject({ identity: "telegram:701", mimeType: "image/jpeg", size: JPEG.length });
    expect(jpg!.path).toMatch(/\.jpg$/);

    nextFilePath = "photos/img.gif";
    const gif = await gw.profiles.avatar("telegram:702");
    expect(gif).toMatchObject({ identity: "telegram:702", mimeType: "image/gif", size: GIF.length });
    expect(gif!.path).toMatch(/\.gif$/);

    nextFilePath = "photos/img.webp";
    const webp = await gw.profiles.avatar("telegram:703");
    expect(webp).toMatchObject({ identity: "telegram:703", mimeType: "image/webp", size: WEBP.length });
    expect(webp!.path).toMatch(/\.webp$/);

    nextFilePath = "photos/bad.bin";
    await expect(gw.profiles.avatar("telegram:704")).rejects.toThrow(/不是可识别的图片/);
  } finally {
    nextFilePath = "photos/file_1.png";
  }
});

test("ignoreTelegramNotFound suppresses 400/403/404 and rethrows 500", async () => {
  chatErrors["801"] = { status: 404, error_code: 404, description: "Not Found" };
  chatErrors["802"] = { status: 403, error_code: 403, description: "Forbidden: bot was blocked" };
  chatErrors["803"] = { status: 500, error_code: 500, description: "Internal Server Error" };
  chatErrors["photo:804"] = { status: 400, error_code: 400, description: "Bad Request: user not found" };

  expect(await gw.profiles.info("telegram:801")).toBeNull();
  expect(await gw.profiles.info("telegram:802")).toBeNull();
  await expect(gw.profiles.info("telegram:803")).rejects.toThrow();
  expect(await gw.profiles.avatar("telegram:804")).toBeNull();
  // Non-numeric Telegram userId skips getUserProfilePhotos and returns null
  expect(await gw.profiles.avatar("telegram:not-a-number")).toBeNull();
});
