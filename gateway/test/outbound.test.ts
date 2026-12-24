import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Message, type CardElement, type Thread } from "chat";
import { afterEach, describe, expect, test } from "vitest";
import { attachmentTypeOf, OutboundError, parseRef, SLACK_MARKDOWN_LIMIT, TELEGRAM_CAPTION_LIMIT } from "../src/outbound.ts";
import { createInProcessGateway, PNG, putBinding, sleep, waitFor } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

describe("outbound helpers and validation", () => {
  test("attachmentTypeOf classifies image, audio, video, and fallback file", () => {
    expect(attachmentTypeOf("image/png")).toBe("image");
    expect(attachmentTypeOf("audio/mpeg")).toBe("audio");
    expect(attachmentTypeOf("video/mp4")).toBe("video");
    expect(attachmentTypeOf("application/pdf")).toBe("file");
    expect(attachmentTypeOf(undefined)).toBe("file");
  });

  test("parseRef validates pipe separator and preserves extra pipes in messageId", () => {
    expect(parseRef("telegram:123|456")).toEqual({ threadId: "telegram:123", messageId: "456" });
    expect(parseRef("slack:C1:1.2|msg|extra")).toEqual({ threadId: "slack:C1:1.2", messageId: "msg|extra" });
    expect(() => parseRef("no-pipe")).toThrow(OutboundError);
    expect(() => parseRef("|leading")).toThrow(OutboundError);
    expect(() => parseRef("trailing|")).toThrow(OutboundError);
  });

  test("empty content and empty edit are rejected with OutboundError", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbout-empty",
      name: "out-empty",
      config: { platforms: { telegram: { botToken: "123:test" } } },
      withChat: false,
      running: false,
    });
    cleanups.push(() => gw.close());
    await expect(gw.outbound.post("telegram:1", {})).rejects.toThrow("没有要发送的内容");
    await expect(gw.outbound.edit("telegram:1|10", {})).rejects.toThrow("edit 需要 markdown 或 card");
    await expect(gw.outbound.post("slack:C1", { text: "hi" })).rejects.toThrow("平台没有启用");
  });
});

describe("Telegram outbound media groups, caption split, replyTo, and whenIdle", () => {
  test("10-file media group batching, <=1024 vs >1024 caption split, replyTo on first part only, and whenIdle", async () => {
    const requests: Array<{ method: string; contentType: string; body: string }> = [];
    let holdNextSend = false;
    let releaseSend!: () => void;
    let sendInFlight = false;
    let msgId = 100;

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const method = (req.url ?? "").split("/").at(-1) ?? "";
      const body = await readRawBody(req);
      const contentType = String(req.headers["content-type"] ?? "");
      requests.push({ method, contentType, body });

      if (holdNextSend && method === "sendMessage") {
        holdNextSend = false;
        sendInFlight = true;
        await new Promise<void>((r) => {
          releaseSend = r;
        });
      }

      const id = msgId++;
      const single = { message_id: id, date: Math.floor(Date.now() / 1000), chat: { id: 111, type: "private" }, text: "ok" };
      const result = method === "sendMediaGroup" ? [single, { ...single, message_id: msgId++ }] : single;
      const data = JSON.stringify({ ok: true, result });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
      res.end(data);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const prevTg = process.env.TELEGRAM_API_BASE_URL;
    process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${port}`;
    cleanups.push(() => {
      if (prevTg === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = prevTg;
    });

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbout-tg",
      name: "out-tg",
      config: { platforms: { telegram: { botToken: "123456:out-token" } } },
      withChat: false,
      running: false,
    });
    cleanups.push(() => gw.close());
    putBinding(gw.repo, "telegram:111");

    // 12 images + short caption (<= 1024): batched into 2 media groups (10 + 2); caption and replyTo only on first batch
    const files12 = Array.from({ length: 12 }, (_, i) => ({
      data: PNG,
      filename: `img-${i}.png`,
      mimeType: "image/png",
    }));
    requests.length = 0;
    await gw.outbound.post("telegram:111", { text: "短说明", files: files12, replyTo: "111:55" });
    expect(requests.map((r) => r.method)).toEqual(["sendMediaGroup", "sendMediaGroup"]);
    expect(requests[0]!.body).toContain("短说明");
    expect(requests[0]!.body).toContain('"message_id":55');
    expect(requests[0]!.body).toContain("img-9.png");
    expect(requests[0]!.body).not.toContain("img-10.png");
    expect(requests[1]!.body).toContain("img-10.png");
    expect(requests[1]!.body).toContain("img-11.png");
    expect(requests[1]!.body).not.toContain("短说明");
    expect(requests[1]!.body).not.toContain("reply_parameters");
    expect(requests[1]!.body).not.toContain("reply_to_message_id");

    // Long caption (> 1024) + 2 images: text sent first via sendMessage (with replyTo), then media group without caption/replyTo
    requests.length = 0;
    const longText = "长".repeat(TELEGRAM_CAPTION_LIMIT + 50);
    await gw.outbound.post("telegram:111", { text: longText, files: files12.slice(0, 2), replyTo: "111:77" });
    expect(requests.map((r) => r.method)).toEqual(["sendMessage", "sendMediaGroup"]);
    expect(requests[0]!.body).toContain('"message_id":77');
    expect(requests[1]!.body).not.toContain("reply_parameters");
    expect(requests[1]!.body).not.toContain("reply_to_message_id");

    // whenIdle() resolves immediately when inflight === 0, and waits when inflight > 0
    await gw.outbound.whenIdle();
    holdNextSend = true;
    const postPromise = gw.outbound.post("telegram:111", { text: "slow" });
    await waitFor("sendMessage in-flight", () => (sendInFlight ? true : undefined));
    let idleDone = false;
    const idlePromise = gw.outbound.whenIdle().then(() => {
      idleDone = true;
    });
    await sleep(30);
    expect(idleDone).toBe(false);
    releaseSend();
    await Promise.all([postPromise, idlePromise]);
    expect(idleDone).toBe(true);
  });
});

describe("Slack outbound text+files split and QQ outbound replyTo edge cases", () => {
  test("Slack splits long markdown with files so files attach to the first part only", async () => {
    const calls: Array<{ method: string; body: string }> = [];
    let port = 0;
    let tsSeq = 1;
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const method = (req.url ?? "").replace(/^\/+/, "").split("?")[0] ?? "";
      const body = await readRawBody(req);
      calls.push({ method, body });
      const json = (payload: unknown) => {
        const data = JSON.stringify(payload);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      };
      if (method === "files.getUploadURLExternal") {
        json({ ok: true, upload_url: `http://127.0.0.1:${port}/upload-bin`, file_id: "F_TEST_1" });
        return;
      }
      if (method === "upload-bin") {
        res.writeHead(200);
        res.end("OK");
        return;
      }
      if (method === "files.completeUploadExternal") {
        json({ ok: true, files: [{ id: "F_TEST_1", title: "note.txt" }] });
        return;
      }
      json({ ok: true, channel: "C_SPLIT", ts: `1720000000.${String(tsSeq++).padStart(6, "0")}` });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    port = (server.address() as AddressInfo).port;

    const prevSlack = process.env.SLACK_API_URL;
    process.env.SLACK_API_URL = `http://127.0.0.1:${port}/`;
    cleanups.push(() => {
      if (prevSlack === undefined) delete process.env.SLACK_API_URL;
      else process.env.SLACK_API_URL = prevSlack;
    });

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbout-slack",
      name: "out-slack",
      config: { platforms: { slack: { botToken: "xoxb-split", appToken: "xapp-split" } } },
      withChat: false,
      running: false,
    });
    cleanups.push(() => gw.close());
    putBinding(gw.repo, "slack:C_SPLIT");

    const longMd = Array.from({ length: 300 }, (_, i) => `line-${i}-${"x".repeat(50)}`).join("\n");
    expect(longMd.length).toBeGreaterThan(SLACK_MARKDOWN_LIMIT);
    await gw.outbound.post("slack:C_SPLIT", {
      markdown: longMd,
      files: [{ data: Buffer.from("hello file"), filename: "note.txt", mimeType: "text/plain" }],
    });

    const postCalls = calls.filter((c) => c.method === "chat.postMessage");
    const uploadCalls = calls.filter((c) => c.method === "files.getUploadURLExternal");
    expect(postCalls.length).toBeGreaterThanOrEqual(2);
    expect(uploadCalls).toHaveLength(1);
    const outRows = gw.log.history({ channelId: "slack:C_SPLIT" }, 20);
    expect(outRows.length).toBe(postCalls.length);
    expect(outRows[0]!.payload.attachments).toHaveLength(1);
    expect(outRows[1]!.payload.attachments).toHaveLength(0);
  });

  test("QQ replyTo with quoteId === null sends without message_reference; replyTo with card is rejected", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const raw = await readRawBody(req);
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const json = (payload: unknown) => {
        const data = JSON.stringify(payload);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      };
      if (req.url === "/app/getAppAccessToken") {
        json({ access_token: "tok", expires_in: 7200 });
        return;
      }
      sent.push(parsed);
      json({ id: `MSG_${sent.length}`, timestamp: new Date().toISOString() });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbout-qq",
      name: "out-qq",
      config: { platforms: { qq: { appId: "102000000", clientSecret: "secret", sandbox: true, markdown: true } } },
      withChat: false,
      running: false,
      beforeInit: ({ platforms }) => {
        const ep = platforms.qq as unknown as { apiBaseUrl: string; tokenEndpoint: string };
        ep.apiBaseUrl = `http://127.0.0.1:${port}`;
        ep.tokenEndpoint = `http://127.0.0.1:${port}/app/getAppAccessToken`;
      },
    });
    cleanups.push(() => gw.close());
    const group = "qq:group/G_OUT";
    putBinding(gw.repo, group);

    const insertIn = (id: string, quoteId: string | null) =>
      gw.log.insertInbound({
        kind: "message",
        threadId: group,
        channelId: group,
        messageId: id,
        payload: {
          kind: "message",
          id,
          platform: "qq",
          channel: { id: group, isDM: false },
          thread: group,
          sender: { id: "qq:M1", name: "M1", role: "member", isBot: false },
          time: "2026-12-24T12:00:00+08:00",
          text: "hi",
          mentionsBot: false,
          edited: false,
          attachments: [],
          trigger: true,
        },
        createdAt: Date.now(),
        quoteId,
      });

    insertIn("NO_QUOTE_MSG", null);
    insertIn("WITH_QUOTE_MSG", "REF_1");

    // quoteId === null -> succeeds without message_reference
    await gw.outbound.post(group, { text: "回复无索引消息", replyTo: "NO_QUOTE_MSG" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message_reference).toBeUndefined();

    // card + replyTo with quoteId !== null -> rejected before sending
    const card: CardElement = { type: "card", title: "确认", children: [{ type: "text", content: "内容" }] };
    await expect(gw.outbound.post(group, { card, replyTo: "WITH_QUOTE_MSG" })).rejects.toThrow("QQ 不能引用回复卡片消息");
    expect(sent).toHaveLength(1);
  });
});

describe("Ingest non-console attachments: source.data, source.url, duplicate/unnamed names", () => {
  test("saves source.data, deduplicates duplicate/unnamed attachment names, and records error on blocked source.url", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbing-att",
      name: "ingest-att",
      config: { platforms: { telegram: { botToken: "123:test" } } },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());
    putBinding(gw.repo, "telegram:42");

    const thread = {
      id: "telegram:42",
      channelId: "telegram:42",
      isDM: true,
      adapter: gw.platforms.telegram!,
    } as unknown as Thread;

    const msg = new Message({
      id: "42:10",
      threadId: "telegram:42",
      text: "多附件测试",
      formatted: { type: "root", children: [] },
      raw: { message_id: 10, date: Math.floor(Date.now() / 1000), chat: { id: 42, type: "private", first_name: "Alice" }, text: "多附件测试" },
      author: { userId: "42", userName: "alice", fullName: "Alice", isBot: false, isMe: false },
      metadata: { dateSent: new Date(), edited: false },
      attachments: [
        { type: "file", name: "dup.txt", mimeType: "text/plain", data: Buffer.from("first") },
        { type: "file", name: "dup.txt", mimeType: "text/plain", data: new Blob(["second"]) },
        { type: "image", mimeType: "image/png", data: PNG },
        { type: "file", name: "bad-url.txt", url: "http://127.0.0.1:9/internal.txt" },
        { type: "audio", name: "empty.mp3", mimeType: "audio/mpeg" },
      ],
      isMention: false,
    });

    await gw.ingest.message(thread, msg);
    const delivered = await gw.peer!.waitMessage((m) => m.text === "多附件测试");
    expect(delivered.attachments).toHaveLength(5);

    expect(delivered.attachments[0]).toMatchObject({ type: "file", name: "dup.txt", size: 5, mimeType: "text/plain" });
    expect(readFileSync(join(gw.cfg.workspaceDir, delivered.attachments[0].path), "utf8")).toBe("first");

    expect(delivered.attachments[1]).toMatchObject({ type: "file", name: "2-dup.txt", size: 6, mimeType: "text/plain" });
    expect(readFileSync(join(gw.cfg.workspaceDir, delivered.attachments[1].path), "utf8")).toBe("second");

    expect(delivered.attachments[2]).toMatchObject({ type: "image", name: "image-3.png", size: PNG.length, mimeType: "image/png" });
    expect(Buffer.from(delivered.attachments[2].data, "base64").equals(PNG)).toBe(true);

    expect(delivered.attachments[3].name).toBe("bad-url.txt");
    expect(delivered.attachments[3].error).toEqual(expect.any(String));
    expect(delivered.attachments[3].path).toBeUndefined();

    expect(delivered.attachments[4].name).toBe("empty.mp3");
    expect(delivered.attachments[4].error).toContain("平台没有提供附件内容");
  });
});
