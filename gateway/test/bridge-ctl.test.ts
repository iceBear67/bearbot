import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { APP_ERROR, INVALID_PARAMS } from "../src/rpc.ts";
import { createInProcessGateway, putBinding, RpcPeer, sleep, waitFor } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
}

describe("BridgeServer edge cases", () => {
  test("onTurn updates agentState.turn, ignores invalid role / non-active conn, and resets on disconnect", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbbr-turn",
      name: "br-turn",
      config: { platforms: { telegram: { botToken: "123:x" } } },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());

    const active = gw.peer!;
    const intruder = await RpcPeer.connect(gw.cfg.gatewaySocket);
    cleanups.push(() => intruder.close());

    // Non-active connection's turn notification is ignored
    intruder.notify("turn", { active: true, origin: "telegram:1", role: "admin", startedAt: "2026-12-24T10:00:00+08:00" });
    await sleep(30);
    expect(gw.agentState.turn).toEqual({ active: false });

    // Valid active turn with each role
    active.notify("turn", { active: true, origin: "telegram:1", role: "admin", startedAt: "2026-12-24T10:00:00+08:00" });
    await waitFor("admin turn active", () => (gw.agentState.turn.active ? true : undefined));
    expect(gw.agentState.turn).toEqual({ active: true, origin: "telegram:1", role: "admin", startedAt: "2026-12-24T10:00:00+08:00" });

    // Invalid role is ignored (preserves previous turn state)
    active.notify("turn", { active: true, origin: "telegram:2", role: "superadmin", startedAt: "2026-12-24T10:01:00+08:00" });
    await active.request("targets", {});
    expect(gw.agentState.turn).toEqual({ active: true, origin: "telegram:1", role: "admin", startedAt: "2026-12-24T10:00:00+08:00" });

    // System turn with omitted origin/startedAt defaults cleanly
    active.notify("turn", { active: true, role: "system" });
    await waitFor("system turn", () => (gw.agentState.turn.active && gw.agentState.turn.role === "system" ? true : undefined));
    expect(gw.agentState.turn).toMatchObject({ active: true, origin: null, role: "system" });

    // active: false resets turn
    active.notify("turn", { active: false });
    await waitFor("turn inactive", () => (!gw.agentState.turn.active ? true : undefined));

    // Active turn resets automatically when active bridge connection disconnects
    active.notify("turn", { active: true, origin: "telegram:1", role: "member", startedAt: "2026-12-24T10:02:00+08:00" });
    await waitFor("member turn active", () => (gw.agentState.turn.active ? true : undefined));
    await active.close();
    await waitFor("turn reset on disconnect", () => (!gw.agentState.turn.active ? true : undefined));
  });

  test("duplicate hello, invalid hello params, edit/delete/react/history/origin edge cases", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbbr-edge",
      name: "br-edge",
      config: { platforms: { slack: { botToken: "xoxb-1", appToken: "xapp-1" } } },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());

    const peer = gw.peer!;
    // Duplicate hello on the same active connection
    expect(await peer.requestError("hello", {})).toMatchObject({ code: APP_ERROR, message: "这条连接已经发送过 hello" });

    // Invalid hello params on a fresh connection after active closes
    await peer.close();
    const bad = await RpcPeer.connect(gw.cfg.gatewaySocket);
    cleanups.push(() => bad.close());
    await waitFor("bad can try hello", async () => {
      const err = await bad.requestError("hello", { ackedSeq: -1 });
      return err.code === INVALID_PARAMS ? true : undefined;
    });
    expect((await bad.requestError("hello", { done: [0] })).code).toBe(INVALID_PARAMS);

    // Valid hello on bad
    await bad.request("hello", {});
    putBinding(gw.repo, "slack:C1", { channelName: "#general" });

    // edit missing markdown and card -> INVALID_PARAMS
    expect((await bad.requestError("edit", { ref: "slack:C1:1.1|1.1" })).code).toBe(INVALID_PARAMS);
    // malformed ref on edit/delete/react -> INVALID_PARAMS
    expect((await bad.requestError("edit", { ref: "no-pipe", markdown: "x" })).code).toBe(INVALID_PARAMS);
    expect((await bad.requestError("delete", { ref: "|missing-thread" })).code).toBe(INVALID_PARAMS);
    expect((await bad.requestError("react", { ref: "missing-id|", emoji: "thumbs_up" })).code).toBe(INVALID_PARAMS);
    // history invalid before -> INVALID_PARAMS
    expect((await bad.requestError("history", { target: "slack:C1", limit: 10, before: "not-a-number" })).code).toBe(INVALID_PARAMS);

    // history channel target vs thread target
    const insertSlack = (threadId: string, id: string, text: string) =>
      gw.log.insertInbound({
        kind: "message",
        threadId,
        channelId: "slack:C1",
        messageId: id,
        payload: {
          kind: "message",
          id,
          platform: "slack",
          channel: { id: "slack:C1", name: "#general", isDM: false },
          thread: threadId,
          sender: { id: "slack:U1", name: "Alice", role: "member", isBot: false },
          time: "2026-12-24T12:00:00+08:00",
          text,
          mentionsBot: false,
          edited: false,
          attachments: [],
          trigger: true,
        },
        createdAt: Date.now(),
        quoteId: null,
      });
    insertSlack("slack:C1:100.1", "100.1", "thread-1-a");
    insertSlack("slack:C1:200.1", "200.1", "thread-2-a");
    insertSlack("slack:C1:100.1", "100.2", "thread-1-b");

    const byChannel = await bad.request("history", { target: "slack:C1", limit: 10 });
    expect(byChannel.messages.map((m: any) => m.text)).toEqual(["thread-1-a", "thread-2-a", "thread-1-b"]);
    const byThread = await bad.request("history", { target: "slack:C1:100.1", limit: 10 });
    expect(byThread.messages.map((m: any) => m.text)).toEqual(["thread-1-a", "thread-1-b"]);

    // origin: bound thread wins, unbound thread falls through to requesters, skipping requester without notifyThread
    gw.repo.addAdmin({ identity: "slack:U_NO_NOTIFY", displayName: "NoNotify", addedBy: "test" });
    gw.repo.putAdmin({ identity: "slack:U_ADMIN", displayName: "Admin", notifyThread: "slack:D_ADMIN:", addedBy: "test" });
    expect(await bad.request("origin", { requesters: ["slack:U_ADMIN"], thread: "slack:C1:100.1" })).toEqual({ target: "slack:C1:100.1" });
    expect(await bad.request("origin", { requesters: ["slack:U_NO_NOTIFY", "slack:U_ADMIN"], thread: "slack:C_UNBOUND:1.1" })).toEqual({
      target: "slack:D_ADMIN:",
    });
    expect(await bad.request("origin", { requesters: ["slack:U_NO_NOTIFY"], thread: null })).toEqual({ target: null });
    expect(await bad.request("origin", { requesters: null, thread: null })).toEqual({ target: "slack:D_ADMIN:" });
  });

  test("PUMP_BATCH = 200 pagination delivers >200 queued inbound rows in exact seq order", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbbr-batch",
      name: "br-batch",
      config: { platforms: { telegram: { botToken: "123:x" } } },
      withChat: false,
      running: true,
      listenBridge: false,
    });
    cleanups.push(() => gw.close());
    putBinding(gw.repo, "telegram:1");

    const total = 250;
    for (let i = 1; i <= total; i += 1) {
      gw.log.insertInbound({
        kind: "message",
        threadId: "telegram:1",
        channelId: "telegram:1",
        messageId: `1:${i}`,
        payload: {
          kind: "message",
          id: `1:${i}`,
          platform: "telegram",
          channel: { id: "telegram:1", isDM: true },
          thread: "telegram:1",
          sender: { id: "telegram:1", name: "Alice", role: "member", isBot: false },
          time: "2026-12-24T12:00:00+08:00",
          text: `msg-${i}`,
          mentionsBot: false,
          edited: false,
          attachments: [],
          trigger: true,
        },
        createdAt: Date.now(),
        quoteId: null,
      });
    }

    await gw.bridge.listen();
    const peer = await RpcPeer.connect(gw.cfg.gatewaySocket);
    cleanups.push(() => peer.close());
    await peer.request("hello", {});
    await peer.waitMessage((m) => m.text === `msg-${total}`);
    const msgs = peer.messages();
    expect(msgs).toHaveLength(total);
    expect(msgs.map((m) => m.seq[0])).toEqual(Array.from({ length: total }, (_, idx) => idx + 1));
  });
});

describe("CtlServer edge cases", () => {
  test("ctl reconnect, multi-admin notify partial failure isolation, and admin.createToken validation", async () => {
    const delivered: Array<{ chatId: string; text: string }> = [];
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const params = await readJson(req);
      const chatId = String(params.chat_id ?? "");
      if (chatId === "999") {
        const err = JSON.stringify({ ok: false, error_code: 500, description: "Simulated failure" });
        res.writeHead(500, { "content-type": "application/json", "content-length": Buffer.byteLength(err) });
        res.end(err);
        return;
      }
      delivered.push({ chatId, text: String(params.text ?? "") });
      const ok = JSON.stringify({
        ok: true,
        result: { message_id: delivered.length, date: Math.floor(Date.now() / 1000), chat: { id: Number(chatId), type: "private" }, text: String(params.text ?? "") },
      });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(ok) });
      res.end(ok);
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
      prefix: "/tmp/bbctl-edge",
      name: "ctl-edge",
      config: { platforms: { telegram: { botToken: "123:ctl" } }, tokenTtlMs: 120_000 },
      withChat: false,
      listenCtl: true,
    });
    cleanups.push(() => gw.close());

    // First ctl disconnects, second ctl reconnects cleanly
    const ctl1 = gw.ctlPeer!;
    expect(await ctl1.request("hello", {})).toEqual({});
    await ctl1.close();
    const ctl2 = await RpcPeer.connect(gw.cfg.ctlSocket, "d");
    cleanups.push(() => ctl2.close());
    await waitFor("ctl2 accepted after ctl1 disconnect", async () => {
      try {
        await ctl2.request("hello", {});
        return true;
      } catch {
        return undefined;
      }
    });

    // Multi-admin notify: one fails (chat 999 -> 500), one succeeds (chat 111)
    gw.repo.putAdmin({ identity: "telegram:999", displayName: "Fail", notifyThread: "telegram:999", addedBy: "test" });
    gw.repo.putAdmin({ identity: "telegram:111", displayName: "Ok", notifyThread: "telegram:111", addedBy: "test" });
    expect(await ctl2.request("notify", { text: "系统告警" })).toEqual({});
    expect(delivered).toEqual([{ chatId: "111", text: "系统告警" }]);

    // admin.createToken default ttlMs and invalid ttlMs
    const defTok = await ctl2.request("admin.createToken", {});
    expect(defTok.token).toMatch(/^bearbot-[a-z2-7]{26}$/);
    const diff = new Date(defTok.expiresAt).getTime() - (Date.now() + 120_000);
    expect(Math.abs(diff)).toBeLessThan(3000);

    expect((await ctl2.requestError("admin.createToken", { ttlMs: 0 })).code).toBe(INVALID_PARAMS);
    expect((await ctl2.requestError("admin.createToken", { ttlMs: -10 })).code).toBe(INVALID_PARAMS);
    expect((await ctl2.requestError("admin.createToken", { ttlMs: "bad" })).code).toBe(INVALID_PARAMS);
  });

  test("threads.list search, QQ c2c log fallback, threads.messages LIKE escaping, and threads.rename edge cases", async () => {
    const prevQqApi = process.env.QQ_API_BASE_URL;
    const prevQqTok = process.env.QQ_TOKEN_URL;
    process.env.QQ_API_BASE_URL = "http://127.0.0.1:9";
    process.env.QQ_TOKEN_URL = "http://127.0.0.1:9/tok";
    cleanups.push(() => {
      if (prevQqApi === undefined) delete process.env.QQ_API_BASE_URL;
      else process.env.QQ_API_BASE_URL = prevQqApi;
      if (prevQqTok === undefined) delete process.env.QQ_TOKEN_URL;
      else process.env.QQ_TOKEN_URL = prevQqTok;
    });

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbctl-threads",
      name: "ctl-threads",
      config: {
        platforms: {
          qq: { appId: "102000000", clientSecret: "secret", sandbox: true, markdown: true },
          telegram: { botToken: "123:x" },
        },
      },
      withChat: false,
      listenCtl: true,
    });
    cleanups.push(() => gw.close());
    const ctl = gw.ctlPeer!;

    const qqC2c = "qq:c2c/OPENID_FALLBACK";
    putBinding(gw.repo, qqC2c);
    putBinding(gw.repo, "telegram:-1001", { channelName: "告警群" });

    const insertMsg = (threadId: string, channelId: string, platform: string, id: string, senderId: string, senderName: string, text: string) =>
      gw.log.insertInbound({
        kind: "message",
        threadId,
        channelId,
        messageId: id,
        payload: {
          kind: "message",
          id,
          platform,
          channel: { id: channelId, isDM: threadId.startsWith("qq:c2c/") },
          thread: threadId,
          sender: { id: senderId, name: senderName, role: "member", isBot: false },
          time: "2026-12-24T12:00:00+08:00",
          text,
          mentionsBot: false,
          edited: false,
          attachments: [],
          trigger: true,
        },
        createdAt: Date.now(),
        quoteId: null,
      });

    // QQ c2c message populates log sender name; cold adapter cache falls back to qqDisplayNameFromLog!
    insertMsg(qqC2c, qqC2c, "qq", "q1", "qq:OPENID_FALLBACK", "老王", "普通消息");
    insertMsg("telegram:-1001", "telegram:-1001", "telegram", "t1", "telegram:1", "Alice", "进度 100% 完成");
    insertMsg("telegram:-1001", "telegram:-1001", "telegram", "t2", "telegram:1", "Alice", "编号 1000 完成");
    insertMsg("telegram:-1001", "telegram:-1001", "telegram", "t3", "telegram:1", "Alice", "变量 foo_bar 值");
    insertMsg("telegram:-1001", "telegram:-1001", "telegram", "t4", "telegram:1", "Alice", "变量 fooxbar 值");
    insertMsg("telegram:-1001", "telegram:-1001", "telegram", "t5", "telegram:1", "Alice", "路径 C:\\temp\\a");
    insertMsg("telegram:-1001", "telegram:-1001", "telegram", "t6", "telegram:1", "Alice", "路径 C:tempa");

    // threads.list resolves QQ c2c channelName from message_log fallback and persists it
    const listAll = await ctl.request("threads.list", { limit: 20 });
    const qqThread = listAll.threads.find((t: any) => t.threadId === qqC2c);
    expect(qqThread.channelName).toBe("老王");
    expect(gw.repo.binding(qqC2c)?.channelName).toBe("老王");

    // threads.list search by channelName and lastText
    const byName = await ctl.request("threads.list", { search: "告警群" });
    expect(byName.threads.map((t: any) => t.threadId)).toEqual(["telegram:-1001"]);
    const byText = await ctl.request("threads.list", { search: "普通消息" });
    expect(byText.threads.map((t: any) => t.threadId)).toEqual([qqC2c]);

    // threads.messages search escapes SQL LIKE wildcards %, _, and \
    const pct = await ctl.request("threads.messages", { threadId: "telegram:-1001", search: "100%" });
    expect(pct.messages.map((m: any) => m.text)).toEqual(["进度 100% 完成"]);

    const under = await ctl.request("threads.messages", { threadId: "telegram:-1001", search: "foo_bar" });
    expect(under.messages.map((m: any) => m.text)).toEqual(["变量 foo_bar 值"]);

    const slash = await ctl.request("threads.messages", { threadId: "telegram:-1001", search: "C:\\temp" });
    expect(slash.messages.map((m: any) => m.text)).toEqual(["路径 C:\\temp\\a"]);

    // nonexistent thread returns null summary and empty messages
    expect(await ctl.request("threads.messages", { threadId: "telegram:does-not-exist" })).toEqual({
      thread: null,
      messages: [],
      hasMore: false,
    });

    // threads.rename on unbound channel fails with APP_ERROR
    expect(await ctl.requestError("threads.rename", { threadId: "telegram:-9999", channelName: "新名字" })).toMatchObject({
      code: APP_ERROR,
      message: "该频道当前未绑定，无法修改名称",
    });

    // threads.rename with whitespace-only string resets binding channelName to null
    const cleared = await ctl.request("threads.rename", { threadId: "telegram:-1001", channelName: "   " });
    expect(cleared.thread.channelName).toBeNull();
    expect(gw.repo.binding("telegram:-1001")?.channelName).toBeNull();
  });
});
