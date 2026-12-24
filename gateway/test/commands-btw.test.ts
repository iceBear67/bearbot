import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createInProcessGateway, putBinding, sleep, waitFor } from "./helpers.ts";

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

async function startTelegramCapture() {
  const sent: Array<{ method: string; chatId: string; text?: string }> = [];
  let failTyping = false;
  let seq = 1;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.url ?? "").split("/").at(-1) ?? "";
    const params = await readJson(req);
    const json = (status: number, body: unknown) => {
      const data = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
      res.end(data);
    };
    if (method === "sendChatAction") {
      sent.push({ method, chatId: String(params.chat_id ?? "") });
      if (failTyping) {
        json(500, { ok: false, error_code: 500, description: "typing unavailable" });
        return;
      }
      json(200, { ok: true, result: true });
      return;
    }
    if (method === "sendMessage") {
      sent.push({ method, chatId: String(params.chat_id ?? ""), text: String(params.text ?? "") });
      json(200, {
        ok: true,
        result: {
          message_id: seq++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(params.chat_id), type: "private" },
          text: String(params.text ?? ""),
        },
      });
      return;
    }
    json(404, { ok: false, error_code: 404, description: `Not Found: ${method} not found` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    sent,
    setFailTyping: (v: boolean) => {
      failTyping = v;
    },
  };
}

describe("Commands", () => {
  test("/bb status renders all StatusInfo fields and falls back to cached agentState when bearbotd is unreachable", async () => {
    const tg = await startTelegramCapture();
    const prevTg = process.env.TELEGRAM_API_BASE_URL;
    process.env.TELEGRAM_API_BASE_URL = tg.baseUrl;
    cleanups.push(() => {
      if (prevTg === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = prevTg;
    });

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbcmd-status",
      name: "cmd-status",
      config: { platforms: { telegram: { botToken: "123:cmd" } } },
      withChat: false,
      listenCtl: true,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());

    gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
    putBinding(gw.repo, "telegram:111", { channelName: "Alice", trigger: "prefix", prefix: "!" });
    gw.platforms.telegram!.status.connected();
    gw.platforms.telegram!.status.disconnected(new Error("net glitch"));
    gw.platforms.telegram!.status.connected();
    gw.agentState.setTurn({ active: true, origin: "telegram:111", role: "admin", startedAt: "2026-12-24T10:00:00+08:00" });

    // Full StatusInfo from daemon
    const runStatus = gw.commands.run({
      adapter: gw.platforms.telegram!,
      platform: "telegram",
      threadId: "telegram:111",
      channelId: "telegram:111",
      isDM: true,
      sender: { identity: "telegram:111", name: "Alice" },
      args: "status",
      channelName: "Alice",
      replyTarget: null,
    });
    const req = await gw.ctlPeer!.waitRequestEntry("status", 0);
    gw.ctlPeer!.respond(req.id, {
      result: {
        state: "running",
        reason: "热重载后",
        pid: 4321,
        startedAt: "2026-12-24T09:00:00+08:00",
        restarts: 2,
        crashesInWindow: 1,
        probationUntil: "2026-12-24T09:10:00+08:00",
        sessionId: "sess-1",
        runningSnapshot: "snap-2",
        lastGood: "snap-1",
        pendingApply: { snapshot: "snap-3", summary: "add tool" },
        incident: { id: "inc-7", trigger: "crash", attempts: 2 },
        maintenance: { reason: "manual", incidentId: "inc-7", since: "2026-12-24T09:30:00+08:00" },
        rollback: { id: 4, target: "snap-1", notified: false },
        console: true,
      },
    });
    await runStatus;
    const text1 = tg.sent.at(-1)!.text!;
    expect(text1).toContain("agent：running（热重载后）");
    expect(text1).toContain("pid 4321");
    expect(text1).toContain("观察期：至");
    expect(text1).toContain("待应用：snap-3：add tool");
    expect(text1).toContain("当前故障：inc-7，触发：crash，已尝试修复 2 次");
    expect(text1).toContain("维护状态：manual（故障 inc-7）");
    expect(text1).toContain("回滚记录：#4，目标 snap-1，尚未通知 agent");
    expect(text1).toContain("控制台：启用");
    expect(text1).toContain("当前回合：telegram:111，角色 admin");
    expect(text1).toContain("最近断开");
    expect(text1).toContain("最近重连");
    expect(text1).toContain("最近错误");
    expect(text1).toContain("trigger=prefix，prefix=!");

    // Daemon disconnected -> fallback to agentState
    await gw.ctlPeer!.close();
    await waitFor("ctl disconnected", () => (gw.ctlPeer!.closed ? true : undefined));
    gw.agentState.update("maintenance", "无法启动");
    await gw.commands.run({
      adapter: gw.platforms.telegram!,
      platform: "telegram",
      threadId: "telegram:111",
      channelId: "telegram:111",
      isDM: true,
      sender: { identity: "telegram:111", name: "Alice" },
      args: "status",
      channelName: "Alice",
      replyTarget: null,
    });
    const text2 = tg.sent.at(-1)!.text!;
    expect(text2).toContain("无法取得 bearbotd 的状态");
    expect(text2).toContain("agent（gateway 最近收到的状态）：maintenance（无法启动）");
  });

  test("/bb stop formats inactive turn, channel-origin turn, and extension-origin turn; /bb snapshot & daemon error", async () => {
    const tg = await startTelegramCapture();
    const prevTg = process.env.TELEGRAM_API_BASE_URL;
    process.env.TELEGRAM_API_BASE_URL = tg.baseUrl;
    cleanups.push(() => {
      if (prevTg === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = prevTg;
    });

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbcmd-stop",
      name: "cmd-stop",
      config: { platforms: { telegram: { botToken: "123:cmd" } } },
      withChat: false,
      listenCtl: true,
    });
    cleanups.push(() => gw.close());
    gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });
    putBinding(gw.repo, "telegram:-1001", { channelName: "研发群" });

    const runCmd = (args: string) =>
      gw.commands.run({
        adapter: gw.platforms.telegram!,
        platform: "telegram",
        threadId: "telegram:111",
        channelId: "telegram:111",
        isDM: true,
        sender: { identity: "telegram:111", name: "Alice" },
        args,
        channelName: "Alice",
        replyTarget: null,
      });

    // 1. Inactive turn
    gw.agentState.setTurn({ active: false });
    const p1 = runCmd("stop");
    const r1 = await gw.ctlPeer!.waitRequestEntry("session", 0);
    expect(r1.params).toEqual({ action: "abort" });
    gw.ctlPeer!.respond(r1.id, { result: { text: "没有正在进行的回合" } });
    await p1;
    expect(tg.sent.at(-1)!.text).toBe("没有正在进行的回合");

    // 2. Active turn with bound channel origin
    gw.agentState.setTurn({ active: true, origin: "telegram:-1001", role: "member", startedAt: "2026-12-24T10:00:00+08:00" });
    const p2 = runCmd("stop");
    const r2 = await gw.ctlPeer!.waitRequestEntry("session", 1);
    gw.ctlPeer!.respond(r2.id, { result: { text: "已中止当前回合" } });
    await p2;
    expect(tg.sent.at(-1)!.text).toContain("已中止当前回合\n该回合由 telegram:-1001（研发群） 发起（角色 member");

    // 3. Active turn with origin: null (extension-initiated)
    gw.agentState.setTurn({ active: true, origin: null, role: "system", startedAt: "2026-12-24T10:05:00+08:00" });
    const p3 = runCmd("stop");
    const r3 = await gw.ctlPeer!.waitRequestEntry("session", 2);
    gw.ctlPeer!.respond(r3.id, { result: { text: "已中止当前回合" } });
    await p3;
    expect(tg.sent.at(-1)!.text).toContain("该回合由扩展发起，没有回复目标（角色 system");

    // 4. Snapshot list / diff with 1 & 2 refs + invalid response missing text
    const pSnap = runCmd("snapshot diff v1 v2");
    const rSnap = await gw.ctlPeer!.waitRequestEntry("snapshot.diff", 0);
    expect(rSnap.params).toEqual({ ref: "v1", ref2: "v2" });
    gw.ctlPeer!.respond(rSnap.id, { result: { badField: true } });
    await pSnap;
    expect(tg.sent.at(-1)!.text).toContain("bearbotd 的响应中没有 text");
  });

  test("/bb attach auto-resolves QQ group channel name, /bb classifier clear no-op, and CLASSIFIER.md symlink/dir reporting", async () => {
    const GROUP_OPENID = "0DF780A20E77E1852D35CD7414C16105";
    const sentQQ: string[] = [];
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readJson(req);
      const json = (payload: unknown) => {
        const data = JSON.stringify(payload);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      };
      if (req.url === "/app/getAppAccessToken") {
        json({ access_token: "tok", expires_in: 7200 });
        return;
      }
      if (req.url === `/v2/groups/${GROUP_OPENID}/info`) {
        json({ group_openid: GROUP_OPENID, group_name: "自动解析群" });
        return;
      }
      sentQQ.push(String(body.content ?? ""));
      json({ id: `M_${sentQQ.length}`, timestamp: new Date().toISOString() });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbcmd-qq",
      name: "cmd-qq",
      config: { platforms: { qq: { appId: "102000000", clientSecret: "secret", sandbox: true, markdown: false } } },
      withChat: false,
      listenBridge: true,
      beforeInit: ({ platforms }) => {
        const ep = platforms.qq as unknown as { apiBaseUrl: string; tokenEndpoint: string };
        ep.apiBaseUrl = `http://127.0.0.1:${port}`;
        ep.tokenEndpoint = `http://127.0.0.1:${port}/app/getAppAccessToken`;
      },
    });
    cleanups.push(() => gw.close());
    gw.repo.putAdmin({ identity: "qq:M_ADMIN", displayName: "Admin", notifyThread: `qq:group/${GROUP_OPENID}`, addedBy: "test" });

    const runQQ = (args: string) =>
      gw.commands.run({
        adapter: gw.platforms.qq!,
        platform: "qq",
        threadId: `qq:group/${GROUP_OPENID}`,
        channelId: `qq:group/${GROUP_OPENID}`,
        isDM: false,
        sender: { identity: "qq:M_ADMIN", name: "Admin" },
        args,
        channelName: null,
        replyTarget: null,
      });

    // Invalid option values
    await runQQ("attach --reply bad");
    expect(sentQQ.at(-1)).toContain("--reply 的取值只能是 final、each");
    await runQQ("attach --interrupt bad");
    expect(sentQQ.at(-1)).toContain("--interrupt 的取值只能是 queue、steer");

    // Auto-resolves QQ group channel name during /bb attach
    await runQQ("attach");
    expect(sentQQ.at(-1)).toContain(`已绑定 qq:group/${GROUP_OPENID}（自动解析群）：trigger=mention`);
    expect(gw.repo.binding(`qq:group/${GROUP_OPENID}`)?.channelName).toBe("自动解析群");

    // /bb classifier clear with only nonexistent rules is a no-op and does not send classifier.changed
    gw.peer!.notifications.length = 0;
    await runQQ("classifier clear nope1 nope2");
    expect(sentQQ.at(-1)).toBe("没有这些规则：nope1、nope2");
    await gw.peer!.request("targets", {});
    expect(gw.peer!.notifications.filter((n) => n.method === "classifier.changed")).toHaveLength(0);

    // CLASSIFIER.md symlink detection
    const targetFile = join(gw.root, "outside-rules.md");
    writeFileSync(targetFile, "# rules");
    symlinkSync(targetFile, join(gw.cfg.workspaceDir, "CLASSIFIER.md"));
    await runQQ("classifier status");
    expect(sentQQ.at(-1)).toContain("CLASSIFIER.md：存在（符号链接）");

    // CLASSIFIER.md directory detection
    const gw2 = await createInProcessGateway({
      prefix: "/tmp/bbcmd-dir",
      name: "cmd-dir",
      config: { platforms: { qq: { appId: "102000000", clientSecret: "secret", sandbox: true, markdown: false } } },
      withChat: false,
      beforeInit: ({ platforms }) => {
        const ep = platforms.qq as unknown as { apiBaseUrl: string; tokenEndpoint: string };
        ep.apiBaseUrl = `http://127.0.0.1:${port}`;
        ep.tokenEndpoint = `http://127.0.0.1:${port}/app/getAppAccessToken`;
      },
    });
    cleanups.push(() => gw2.close());
    gw2.repo.putAdmin({ identity: "qq:M_ADMIN", displayName: "Admin", notifyThread: `qq:group/${GROUP_OPENID}`, addedBy: "test" });
    mkdirSync(join(gw2.cfg.workspaceDir, "CLASSIFIER.md"));
    await gw2.commands.run({
      adapter: gw2.platforms.qq!,
      platform: "qq",
      threadId: `qq:group/${GROUP_OPENID}`,
      channelId: `qq:group/${GROUP_OPENID}`,
      isDM: false,
      sender: { identity: "qq:M_ADMIN", name: "Admin" },
      args: "classifier status",
      channelName: null,
      replyTarget: null,
    });
    expect(sentQQ.at(-1)).toContain("CLASSIFIER.md：存在（目录）");
  });
});

describe("Btw", () => {
  test("sends typing, warns on typing failure, rejects empty/invalid answer, and ignores non-admin", async () => {
    const tg = await startTelegramCapture();
    const prevTg = process.env.TELEGRAM_API_BASE_URL;
    process.env.TELEGRAM_API_BASE_URL = tg.baseUrl;
    cleanups.push(() => {
      if (prevTg === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = prevTg;
    });

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbbtw",
      name: "btw-test",
      config: { platforms: { telegram: { botToken: "123:btw" } } },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());
    gw.repo.putAdmin({ identity: "telegram:111", displayName: "Alice", notifyThread: "telegram:111", addedBy: "test" });

    // Non-admin is ignored without sending typing or btw request
    await gw.btw.run({ threadId: "telegram:111", sender: { identity: "telegram:555", name: "Bob" }, question: "hi" });
    expect(gw.peer!.requests).toHaveLength(0);
    expect(tg.sent).toHaveLength(0);

    // Valid btw triggers typing immediately and posts markdown answer
    const p1 = gw.btw.run({ threadId: "telegram:111", sender: { identity: "telegram:111", name: "Alice" }, question: "进度" });
    const req1 = await gw.peer!.waitRequestEntry("btw", 0);
    await waitFor("typing sent", () => tg.sent.find((s) => s.method === "sendChatAction"));
    gw.peer!.respond(req1.id, { result: { answer: "一切正常" } });
    await p1;
    expect(tg.sent.at(-1)).toMatchObject({ method: "sendMessage", text: "一切正常" });

    // Typing failure does not fail the btw answer, and empty/non-string answer produces an error reply
    tg.setFailTyping(true);
    const p2 = gw.btw.run({ threadId: "telegram:111", sender: { identity: "telegram:111", name: "Alice" }, question: "空响应" });
    const req2 = await gw.peer!.waitRequestEntry("btw", 1);
    gw.peer!.respond(req2.id, { result: { answer: "   " } });
    await p2;
    expect(tg.sent.at(-1)!.text).toContain("bearbot-im 的响应中没有回答");

    const p3 = gw.btw.run({ threadId: "telegram:111", sender: { identity: "telegram:111", name: "Alice" }, question: "无字段" });
    const req3 = await gw.peer!.waitRequestEntry("btw", 2);
    gw.peer!.respond(req3.id, { result: {} });
    await p3;
    expect(tg.sent.at(-1)!.text).toContain("bearbot-im 的响应中没有回答");
    await sleep(20);
  });
});
