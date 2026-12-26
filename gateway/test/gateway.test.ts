import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import type { Readable } from "node:stream";
import Database from "better-sqlite3";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { openDb } from "../src/db/index.ts";
import { MessageLog } from "../src/message-log.ts";
import { Repo } from "../src/repo.ts";
import {
  CLOCK,
  GATEWAY_DIR,
  GatewayProcess,
  PNG,
  RpcPeer,
  connectBridge,
  connectDaemon,
  gatewayDate,
  gatewayHarness,
  makeEnv,
  putBinding,
  removeEnv,
  requireBuild,
  sleep,
  waitFor,
  writeConfig,
} from "./helpers.ts";

const ISO_LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
const ID = /^\d+-\d+$/;

beforeAll(() => requireBuild());

const { cleanups, cleanup, track, start } = gatewayHarness();
afterEach(cleanup);

function nthOf(gw: GatewayProcess): number {
  return gw.consoleOut.length;
}

describe("hello, agent.state and console messages", () => {
  test("a console message reaches bearbot-im with the WireMessage fields, ack, post/edit/react/delete output", async () => {
    const { env, gw } = await start();
    await gw.waitConsole(new RegExp(`^\\[${CLOCK} 状态\\] 控制台已连接\\n`));
    const ctl = track(await connectDaemon(env));
    await gw.waitConsole(new RegExp(`\\[${CLOCK} 状态\\] agent：running\\n`));

    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(hello).toEqual({
      bindings: [
        { channel: "console:main", name: "控制台", platform: "console", trigger: "all", prefix: null, replyMode: "final", interrupt: "queue" },
      ],
      admins: ["console:operator"],
      classifier: { enabled: true, rules: [] },
      self: { console: "bearbot" },
      extensions: [],
    });

    gw.type("hello world");
    const m = await peer.waitMessage((x) => x.text === "hello world");
    expect(m).toMatchObject({
      seq: [1],
      kind: "message",
      platform: "console",
      channel: { id: "console:main", name: "控制台", isDM: true },
      thread: "console:main",
      sender: { id: "console:operator", name: "控制台", role: "admin", isBot: false },
      mentionsBot: true,
      edited: false,
      stale: false,
      attachments: [],
      trigger: true,
    });
    expect(m.id).toMatch(ID);
    expect(m.time).toMatch(ISO_LOCAL);
    expect(Object.keys(m).sort()).toEqual(
      ["attachments", "channel", "edited", "id", "kind", "mentionsBot", "platform", "sender", "seq", "stale", "text", "thread", "time", "trigger"],
    );
    expect(await peer.request("ack", { seq: 1 })).toEqual({});

    const from = nthOf(gw);
    const { ref } = await peer.request("post", { target: "console:main", markdown: "**你好**\n第二行" });
    expect(ref).toMatch(/^console:main\|\d+-\d+$/);
    const n = ref.split("-").at(-1);
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #${n}\\]\\n\\*\\*你好\\*\\*\\n第二行\\n`), from);

    await peer.request("edit", { ref, markdown: "改过的内容" });
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #${n} 已编辑\\]\\n改过的内容\\n`), from);
    await peer.request("react", { ref, emoji: "thumbs_up" });
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #${n} \\+👍\\]\\n`), from);
    await peer.request("react", { ref, emoji: "👍", remove: true });
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #${n} -👍\\]\\n`), from);
    await peer.request("delete", { ref });
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #${n} 已删除\\]\\n`), from);
    expect(await peer.request("typing", { target: "console:main" })).toEqual({});

    const card = { type: "card", title: "确认", children: [{ type: "text", content: "订单 42" }] };
    const cardRef = await peer.request("post", { target: "console:main", card });
    const cn = cardRef.ref.split("-").at(-1);
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #${cn}\\]\\n  \\{\\n    "type": "card",\\n    "title": "确认",`), from);

    const history = await peer.request("history", { target: "console:main", limit: 10 });
    expect(history.messages.map((x: any) => [x.direction, x.text])).toEqual([
      ["in", "hello world"],
      ["out", "**你好**\n第二行"],
      ["out", ""],
    ]);
    expect(history.messages[1]).toMatchObject({
      kind: "message",
      platform: "console",
      thread: "console:main",
      sender: { id: "console:bot", name: "bearbot", role: "member", isBot: true },
      trigger: false,
      direction: "out",
    });
    const older = await peer.request("history", { target: "console:main", limit: 10, before: String(history.messages[1].seq[0]) });
    expect(older.messages.map((x: any) => x.text)).toEqual(["hello world"]);

    const targets = await peer.request("targets", {});
    expect(targets.targets).toHaveLength(1);
    expect(targets.targets[0]).toMatchObject({ channel: "console:main", name: "控制台", platform: "console", isDM: true });
    expect(targets.targets[0].threads[0].thread).toBe("console:main");
    expect(targets.targets[0].threads[0].lastActiveAt).toMatch(ISO_LOCAL);

    expect(await peer.request("origin", { requesters: null, thread: null })).toEqual({ target: "console:main" });
    expect(await peer.request("origin", { requesters: ["console:operator"], thread: "telegram:1" })).toEqual({ target: "console:main" });
    expect(await peer.request("origin", { requesters: ["telegram:9"], thread: null })).toEqual({ target: null });
    expect(await peer.request("origin", { requesters: null, thread: "console:main" })).toEqual({ target: "console:main" });

    expect(await ctl.request("platforms.status", {})).toMatchObject({ platforms: [{ name: "console", state: "line" }] });
    gw.endInput();
    await waitFor("console input-ended", () => (/console input ended/.test(gw.logOut) ? true : undefined));
    expect(await ctl.request("platforms.status", {})).toMatchObject({ platforms: [{ name: "console", state: "input-ended" }] });
    await peer.request("post", { target: "console:main", markdown: "输入结束后" });
    await gw.waitConsole(/输入结束后\n/, from);
  });

  test("local commands, :: escape and backslash continuation", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    gw.type("::abc");
    expect((await peer.waitMessage((x) => x.text === ":abc")).trigger).toBe(true);
    gw.type("第一行\\");
    gw.type("第二行\\");
    gw.type("第三行");
    await peer.waitMessage((x) => x.text === "第一行\n第二行\n第三行");
    gw.type(":nosuch");
    await gw.waitConsole(new RegExp(`\\[${CLOCK} 错误\\] 未知的本地命令：:nosuch`));
    gw.type(":help");
    await gw.waitConsole(/本地命令：\n  :help/);
    gw.type("   ");
    gw.type("");
    gw.type("last");
    await peer.waitMessage((x) => x.text === "last");
    expect(peer.messages().map((x) => x.text)).toEqual([":abc", "第一行\n第二行\n第三行", "last"]);
  });

  test(":file sends a workspace file as an attachment saved in inbox/<date>/, images carry base64 data", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    mkdirSync(join(env.workspace, "docs"));
    writeFileSync(join(env.workspace, "docs", "a.txt"), "附件内容");
    const png = PNG;
    writeFileSync(join(env.workspace, "p.png"), png);

    gw.type(":file docs/a.txt 看看这个文件");
    const m = await peer.waitMessage((x) => x.text === "看看这个文件");
    expect(m.attachments).toHaveLength(1);
    const a = m.attachments[0];
    expect(a).toMatchObject({ type: "file", name: "a.txt", mimeType: "text/plain", size: Buffer.byteLength("附件内容") });
    expect(a.path).toMatch(new RegExp(`^inbox/\\d{4}-\\d{2}-\\d{2}/${m.id}-a\\.txt$`));
    expect(readFileSync(join(env.workspace, a.path), "utf8")).toBe("附件内容");
    expect(a.data).toBeUndefined();

    gw.type(`:file ${join(env.workspace, "p.png")}`);
    const img = await peer.waitMessage((x) => x.attachments.length === 1 && x.attachments[0].name === "p.png");
    expect(img.text).toBe("");
    expect(img.attachments[0]).toMatchObject({ type: "image", mimeType: "image/png", size: png.length });
    expect(Buffer.from(img.attachments[0].data, "base64").equals(png)).toBe(true);

    gw.type(":file missing.txt");
    await gw.waitConsole(new RegExp(`\\[${CLOCK} 错误\\] 无法读取文件 .*missing\\.txt`));

    writeFileSync(join(env.workspace, "big.bin"), Buffer.alloc(1024 * 1024, 1));
    gw.type(":file big.bin 大文件");
    gw.type("在大文件之后");
    await peer.waitMessage((x) => x.text === "在大文件之后");
    const texts = peer.messages().map((x) => x.text);
    expect(texts.slice(-2)).toEqual(["大文件", "在大文件之后"]);
    const big = peer.messages().find((x) => x.text === "大文件");
    expect(big.attachments[0]).toMatchObject({ type: "file", name: "big.bin", size: 1024 * 1024 });
    expect(big.seq[0]).toBeLessThan(peer.messages().at(-1).seq[0]);
  });

  test("a download slower than attachmentTimeoutMs is sent with an error", async () => {
    const heldResponses = new Set<ServerResponse>();
    let delivered = false;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      const url = req.url ?? "";
      const json = (body: unknown) => {
        const data = JSON.stringify(body);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      };
      if (url.endsWith("/getMe")) {
        json({ ok: true, result: { id: 900, is_bot: true, first_name: "Bearbot", username: "bearbot" } });
        return;
      }
      if (url.endsWith("/getUpdates")) {
        if (!delivered) {
          delivered = true;
          json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10,
                  date: Math.floor(Date.now() / 1000),
                  chat: { id: 111, type: "private", first_name: "Alice" },
                  from: { id: 111, is_bot: false, first_name: "Alice" },
                  caption: "超时",
                  document: {
                    file_id: "slow_doc",
                    file_unique_id: "u_slow",
                    file_name: "slow.bin",
                    mime_type: "application/octet-stream",
                    file_size: 4096,
                  },
                },
              },
            ],
          });
          return;
        }
        heldResponses.add(res);
        res.on("close", () => {
          heldResponses.delete(res);
          if (!res.writableEnded) res.end();
        });
        return;
      }
      if (url.endsWith("/getFile")) {
        json({ ok: true, result: { file_id: "slow_doc", file_unique_id: "u_slow", file_path: "docs/slow.bin" } });
        return;
      }
      if (url.includes("/file/bot")) {
        // Hold download response open past attachmentTimeoutMs
        heldResponses.add(res);
        res.on("close", () => {
          heldResponses.delete(res);
          if (!res.writableEnded) res.end();
        });
        return;
      }
      json({ ok: true, result: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      for (const r of heldResponses) if (!r.writableEnded) r.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { port } = server.address() as AddressInfo;

    const env = makeEnv({
      attachmentTimeoutMs: 80,
      platforms: { telegram: { botToken: "123456:timeout-test-token" } },
    });
    cleanups.push(() => removeEnv(env));
    const db = openDb(env.database);
    putBinding(new Repo(db, { consoleEnabled: true, classifierEnabledDefault: true, platforms: new Set(["console", "telegram"]) }), "telegram:111");
    db.$client.close();

    await start({}, env, { env: { TELEGRAM_API_BASE_URL: `http://127.0.0.1:${port}` } });
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    const m = await peer.waitMessage((x) => x.text === "超时");
    expect(m.attachments).toEqual([
      { type: "file", name: "slow.bin", size: 4096, mimeType: "application/octet-stream", error: "下载超时（80 毫秒）" },
    ]);
  });

  test("other slash commands become kind=command messages", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    gw.type("  /weather 上海  明天");
    const m = await peer.waitMessage((x) => x.kind === "command");
    expect(m).toMatchObject({ command: { name: "/weather", args: "上海  明天" }, text: "/weather 上海  明天", trigger: true, mentionsBot: true });
    expect(m.id).toMatch(ID);
  });
});

describe("delivery rule", () => {
  test("messages wait until the agent is running and bearbot-im connected; replay starts after the acked cursor", async () => {
    const { env, gw } = await start();
    const ctl = track(await connectDaemon(env, "starting"));
    gw.type("m1");
    gw.type("m2");
    const { peer } = await connectBridge(env);
    track(peer);
    await waitFor("both messages ingested", () => (gw.logOut.split('"Direct message received').length - 1 >= 2 ? true : undefined));
    await peer.request("targets", {});
    expect(peer.messages()).toHaveLength(0);
    await ctl.request("agent.state", { state: "running", reason: null });
    await peer.waitMessage((x) => x.text === "m2");
    expect(peer.messages().map((x) => x.seq[0])).toEqual([1, 2]);
    await peer.request("ack", { seq: 1 });
    gw.type("m3");
    await peer.waitMessage((x) => x.text === "m3");
    await peer.close();

    const second = await connectBridge(env);
    track(second.peer);
    await second.peer.waitMessage((x) => x.text === "m3");
    expect(second.peer.messages().map((x) => x.text)).toEqual(["m2", "m3"]);
    await second.peer.close();

    const third = await connectBridge(env, 3);
    track(third.peer);
    gw.type("m4");
    await third.peer.waitMessage((x) => x.text === "m4");
    expect(third.peer.messages().map((x) => x.text)).toEqual(["m4"]);
  });

  test("seqs bearbot-im completed above the acked cursor are not sent again", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    for (const text of ["m1", "m2", "m3"]) gw.type(text);
    await peer.waitMessage((x) => x.text === "m3");
    expect(peer.messages().map((x) => x.seq[0])).toEqual([1, 2, 3]);
    expect(await peer.request("ack", { seq: 1, done: [3] })).toEqual({});
    await peer.close();

    const second = await connectBridge(env);
    track(second.peer);
    gw.type("m4");
    await second.peer.waitMessage((x) => x.text === "m4");
    expect(second.peer.messages().map((x) => x.text)).toEqual(["m2", "m4"]);
    await second.peer.close();

    const third = await connectBridge(env, 1, [2]);
    track(third.peer);
    gw.type("m5");
    await third.peer.waitMessage((x) => x.text === "m5");
    expect(third.peer.messages().map((x) => x.text)).toEqual(["m4", "m5"]);
    await expect(third.peer.request("ack", { seq: 5, done: [0] })).rejects.toThrow("done must be an array of integers >= 1");
  });

  test("rows older than replayWindowMs are sent with trigger false and stale true", async () => {
    const { env, gw } = await start({ replayWindowMs: 150 });
    track(await connectDaemon(env));
    gw.type("old message");
    await gw.waitLog(/"Direct message received/);
    await sleep(220);
    const { peer } = await connectBridge(env);
    track(peer);
    const old = await peer.waitMessage((x) => x.text === "old message");
    expect(old).toMatchObject({ stale: true, trigger: false });
    gw.type("fresh");
    expect(await peer.waitMessage((x) => x.text === "fresh")).toMatchObject({ stale: false, trigger: true });
  });

  test("delivery survives a gateway restart (same database)", async () => {
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    const first = await start({}, env);
    const ctl1 = track(await connectDaemon(env, "repairing"));
    first.gw.type("before restart");
    await waitFor("inbound persisted", async () => {
      const stats = await ctl1.request("threads.stats", {});
      return stats.totalInbound >= 1 ? true : undefined;
    });
    await first.gw.stop();
    expect(first.gw.exitCode).toBe(0);

    const second = await start({}, env);
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    expect((await peer.waitMessage((x) => x.text === "before restart")).seq).toEqual([1]);
    second.gw.type("after restart");
    expect((await peer.waitMessage((x) => x.text === "after restart")).seq).toEqual([3]);
    expect(peer.messages().map((x) => x.text)).toEqual(["before restart", "after restart"]);
  });

  test("a message recorded before SIGKILL is delivered after the restart", async () => {
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    const first = await start({}, env);
    track(await connectDaemon(env, "repairing"));
    first.gw.type("before kill");
    await first.gw.waitConsole(/bearbot 正在修复，暂时无法回复。\n/);
    await first.gw.kill();
    expect(first.gw.exitSignal).toBe("SIGKILL");

    await start({}, env);
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    expect((await peer.waitMessage((x) => x.text === "before kill")).seq).toEqual([1]);
  });

  test("an attachment download cut off by SIGKILL is delivered with an error after the restart", async () => {
    const heldResponses = new Set<ServerResponse>();
    let delivered = false;
    let downloadInFlight = false;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      const url = req.url ?? "";
      const json = (body: unknown) => {
        const data = JSON.stringify(body);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
        res.end(data);
      };
      if (url.endsWith("/getMe")) {
        json({ ok: true, result: { id: 900, is_bot: true, first_name: "Bearbot", username: "bearbot" } });
        return;
      }
      if (url.endsWith("/getUpdates")) {
        if (!delivered) {
          delivered = true;
          json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 20,
                  date: Math.floor(Date.now() / 1000),
                  chat: { id: 111, type: "private", first_name: "Alice" },
                  from: { id: 111, is_bot: false, first_name: "Alice" },
                  caption: "大文件",
                  document: {
                    file_id: "cut_doc",
                    file_unique_id: "u_cut",
                    file_name: "cut.bin",
                    mime_type: "application/octet-stream",
                    file_size: 8192,
                  },
                },
              },
            ],
          });
          return;
        }
        heldResponses.add(res);
        res.on("close", () => {
          heldResponses.delete(res);
          if (!res.writableEnded) res.end();
        });
        return;
      }
      if (url.endsWith("/getFile")) {
        json({ ok: true, result: { file_id: "cut_doc", file_unique_id: "u_cut", file_path: "docs/cut.bin" } });
        return;
      }
      if (url.includes("/file/bot")) {
        downloadInFlight = true;
        heldResponses.add(res);
        res.on("close", () => {
          heldResponses.delete(res);
          if (!res.writableEnded) res.end();
        });
        return;
      }
      json({ ok: true, result: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const closeServer = async () => {
      for (const r of heldResponses) if (!r.writableEnded) r.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    cleanups.push(closeServer);
    const { port } = server.address() as AddressInfo;

    const env = makeEnv({
      attachmentTimeoutMs: 600_000,
      platforms: { telegram: { botToken: "123456:sigkill-test-token" } },
    });
    cleanups.push(() => removeEnv(env));
    const db = openDb(env.database);
    putBinding(new Repo(db, { consoleEnabled: true, classifierEnabledDefault: true, platforms: new Set(["console", "telegram"]) }), "telegram:111");
    db.$client.close();

    const first = await start({}, env, { env: { TELEGRAM_API_BASE_URL: `http://127.0.0.1:${port}` } });
    track(await connectDaemon(env, "repairing"));
    await waitFor("attachment download in-flight", () => (downloadInFlight ? true : undefined));
    await first.gw.kill();
    expect(first.gw.exitSignal).toBe("SIGKILL");

    const second = await start({}, env, { env: { TELEGRAM_API_BASE_URL: "http://127.0.0.1:9" } });
    await second.gw.waitLog(/"msg":"attachment download interrupted by a restart"/);
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    const m = await peer.waitMessage((x) => x.text === "大文件");
    expect(m.attachments).toEqual([
      { type: "file", name: "cut.bin", size: 8192, mimeType: "application/octet-stream", error: "gateway 重启，附件没有下载完成" },
    ]);
  });
});

describe("maintenance notice", () => {
  test("once per channel per maintenance period, also across a SIGKILL restart; messages are still recorded and replayed", async () => {
    const notice = "bearbot 正在修复，暂时无法回复。";
    const notices = (gw: GatewayProcess) => gw.consoleOut.split(notice).length - 1;
    const { env, gw } = await start();
    const ctl = track(await connectDaemon(env, "repairing"));
    gw.type("one");
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #\\d+\\]\\n${notice}\\n`));
    gw.type("two");
    await ctl.request("agent.state", { state: "resuming", reason: "正在中断修复" });
    await gw.waitConsole(new RegExp(`agent：repairing → resuming（正在中断修复）`));
    await ctl.request("agent.state", { state: "maintenance", reason: "recovery 无法修复" });
    await gw.waitConsole(new RegExp(`agent：resuming → maintenance（recovery 无法修复）`));
    gw.type("three");
    await waitFor("three ingested", () => (gw.logOut.split('"Direct message received').length - 1 >= 3 ? true : undefined));
    await ctl.request("threads.stats", {});
    expect(notices(gw)).toBe(1);

    await gw.kill();
    const again = (await start({}, env)).gw;
    const ctl2 = track(await connectDaemon(env, "maintenance"));
    again.type("after kill");
    await again.waitLog(/"Direct message received/);
    await ctl2.request("threads.stats", {});
    expect(notices(again)).toBe(0);

    await ctl2.request("agent.state", { state: "running", reason: null });
    const { peer } = await connectBridge(env);
    track(peer);
    await peer.waitMessage((x) => x.text === "after kill");
    expect(peer.messages().map((x) => x.text)).toEqual(["one", "two", "three", "after kill"]);

    await ctl2.request("agent.state", { state: "rolling_back", reason: "管理员回滚" });
    again.type("four");
    await waitFor("notice in the new period", () => (notices(again) === 1 ? true : undefined));
    again.type("five");
    await waitFor("five received", () => (again.logOut.split('"Direct message received').length - 1 === 3 ? true : undefined));
    await ctl2.request("threads.stats", {});
    expect(notices(again)).toBe(1);
  });
});

describe("gateway.sock rules", () => {
  test("a second hello is rejected while one connection is active; accepted after it closed", async () => {
    const { env, gw } = await start();
    const first = await connectBridge(env);
    const other = track(await RpcPeer.connect(env.gatewaySocket));
    const err = await other.requestError("hello", {});
    expect(err.code).toBe(-32000);
    expect(err.message).toMatch(/已有 bearbot-im 连接/);
    await first.peer.close();
    await gw.waitLog(/"msg":"bearbot-im disconnected"/);
    const ok = await other.request("hello", {});
    expect(ok.admins).toEqual(["console:operator"]);
  });

  test("requests before hello are refused", async () => {
    const { env } = await start();
    const peer = track(await RpcPeer.connect(env.gatewaySocket));
    expect((await peer.requestError("post", { target: "console:main", markdown: "x" })).message).toMatch(/hello/);
    expect((await peer.requestError("nosuch", {})).code).toBe(-32601);
  });

  test("target validation and file path checks", async () => {
    const { env } = await start();
    const { peer } = await connectBridge(env);
    track(peer);
    for (const target of ["telegram:123", "console:other", "qq:c2c/x", "nonsense"]) {
      const e = await peer.requestError("post", { target, markdown: "x" });
      expect(e.code).toBe(-32000);
      expect(e.message).toMatch(/不是已绑定的频道/);
    }
    expect((await peer.requestError("typing", { target: "telegram:1" })).message).toMatch(/不是已绑定的频道/);
    expect((await peer.requestError("history", { target: "telegram:1", limit: 5 })).message).toMatch(/不是已绑定的频道/);
    expect((await peer.requestError("edit", { ref: "telegram:1|5", markdown: "x" })).message).toMatch(/不是已绑定的频道/);
    expect((await peer.requestError("post", { target: "console:main" })).code).toBe(-32602);
    expect((await peer.requestError("history", { target: "console:main", limit: 0 })).code).toBe(-32602);
    expect((await peer.requestError("post", { target: "console:main", card: { title: "no type" } })).code).toBe(-32602);

    writeFileSync(join(env.root, "outside.txt"), "secret");
    symlinkSync(join(env.root, "outside.txt"), join(env.workspace, "link.txt"));
    for (const path of [join(env.root, "outside.txt"), "../outside.txt", "link.txt"]) {
      const e = await peer.requestError("post", { target: "console:main", markdown: "x", files: [{ path }] });
      expect(e.message).toMatch(/文件不在工作区目录内/);
    }
    expect((await peer.requestError("post", { target: "console:main", files: [{ path: "nope.txt" }] })).message).toMatch(/无法读取文件/);
  });

  test("user and avatar: a platform that is not enabled and a malformed identity are refused", async () => {
    const { env } = await start();
    const { peer } = await connectBridge(env);
    track(peer);
    expect((await peer.requestError("user", { identity: "telegram:1" })).message).toMatch(/平台 telegram 没有启用/);
    expect((await peer.requestError("avatar", { identity: "qq:MEMBER" })).message).toMatch(/平台 qq 没有启用/);
    expect((await peer.requestError("user", { identity: "nocolon" })).code).toBe(-32602);
    expect((await peer.requestError("user", {})).code).toBe(-32602);

    const user = await peer.request("user", { identity: "console:operator" });
    expect(user).toEqual({
      user: { identity: "console:operator", userId: "operator", fullName: "控制台", userName: "operator", isBot: false },
    });
    expect(await peer.request("avatar", { identity: "console:operator" })).toEqual({ avatar: null });
  });

  test("files are saved under consoleFilesDir/<date>/<msgid>-<name> and listed in the output", async () => {
    const { env, gw } = await start();
    const { peer } = await connectBridge(env);
    track(peer);
    writeFileSync(join(env.workspace, "report.pdf"), Buffer.alloc(2048, 7));
    const from = nthOf(gw);
    const { ref } = await peer.request("post", {
      target: "console:main",
      markdown: "报告见附件",
      files: [{ path: "report.pdf" }, { path: join(env.workspace, "report.pdf"), name: "副本.pdf" }],
    });
    const id = ref.split("|")[1];
    const m = await gw.waitConsole(
      new RegExp(`报告见附件\\n  \\[文件\\] report\\.pdf，2048 字节，application/pdf → (\\S+)\\n  \\[文件\\] 副本\\.pdf，2048 字节，application/pdf → (\\S+)\\n`),
      from,
    );
    expect(m[1]).toMatch(new RegExp(`^${env.consoleFilesDir}/\\d{4}-\\d{2}-\\d{2}/${id}-report\\.pdf$`));
    expect(readFileSync(m[1]!).equals(Buffer.alloc(2048, 7))).toBe(true);
    expect(statSync(m[2]!).size).toBe(2048);
  });

  test("duplicate filenames in one console message do not overwrite each other (#40)", async () => {
    const { env, gw } = await start();
    const { peer } = await connectBridge(env);
    track(peer);
    mkdirSync(join(env.workspace, "dir1"), { recursive: true });
    mkdirSync(join(env.workspace, "dir2"), { recursive: true });
    writeFileSync(join(env.workspace, "dir1", "dup.txt"), "first");
    writeFileSync(join(env.workspace, "dir2", "dup.txt"), "second");
    const from = nthOf(gw);
    const { ref } = await peer.request("post", {
      target: "console:main",
      markdown: "同名附件",
      files: [{ path: "dir1/dup.txt" }, { path: "dir2/dup.txt" }],
    });
    const id = ref.split("|")[1];
    const m = await gw.waitConsole(
      new RegExp(`同名附件\\n  \\[文件\\] dup\\.txt，5 字节，text/plain → (\\S+)\\n  \\[文件\\] dup\\.txt，6 字节，text/plain → (\\S+)\\n`),
      from,
    );
    expect(m[1]).not.toBe(m[2]);
    expect(m[1]).toMatch(new RegExp(`^${env.consoleFilesDir}/\\d{4}-\\d{2}-\\d{2}/${id}-dup\\.txt$`));
    expect(m[2]).toMatch(new RegExp(`^${env.consoleFilesDir}/\\d{4}-\\d{2}-\\d{2}/${id}-2-dup\\.txt$`));
    expect(readFileSync(m[1]!, "utf8")).toBe("first");
    expect(readFileSync(m[2]!, "utf8")).toBe("second");
  });

  test("origin uses an IM admin's notify_thread before the console admin's (DESIGN 6.2.4)", async () => {
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    const db = openDb(env.database);
    new Repo(db, { consoleEnabled: true, classifierEnabledDefault: true, platforms: new Set(["telegram", "console"]) }).putAdmin({
      identity: "telegram:42",
      displayName: "甲",
      notifyThread: "telegram:42",
      addedBy: "console:operator",
    });
    db.$client.close();
    await start({}, env);
    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(hello.admins).toEqual(["telegram:42", "console:operator"]);
    expect(await peer.request("origin", { requesters: null, thread: null })).toEqual({ target: "telegram:42" });
    expect(await peer.request("origin", { requesters: ["console:operator"], thread: null })).toEqual({ target: "console:main" });
    expect(await peer.request("origin", { requesters: ["telegram:42"], thread: "console:main" })).toEqual({ target: "console:main" });
  });

  test("an image whose inbox file the agent replaced is sent again without the replacement's content", async () => {
    const { env, gw } = await start({ imageMaxBytes: 1000 });
    track(await connectDaemon(env));
    writeFileSync(join(env.workspace, "p.png"), PNG);
    writeFileSync(join(env.root, "gateway.json.copy"), '{"platforms":{"telegram":{"botToken":"123:secret"}}}');
    const first = await connectBridge(env);
    const texts = ["第一张", "第二张", "第三张", "第四张"];
    for (const t of texts) gw.type(`:file p.png ${t}`);
    await first.peer.waitMessage((x) => x.text === "第四张");
    const sent = texts.map((t) => first.peer.messages().find((x) => x.text === t));
    for (const m of sent) {
      expect(Buffer.from(m.attachments[0].data, "base64").equals(PNG)).toBe(true);
    }
    await first.peer.close();
    const inboxFile = (i: number) => join(env.workspace, sent[i].attachments[0].path);
    unlinkSync(inboxFile(0));
    symlinkSync(join(env.root, "gateway.json.copy"), inboxFile(0));
    unlinkSync(inboxFile(1));
    execFileSync("mkfifo", [inboxFile(1)]);
    writeFileSync(inboxFile(2), Buffer.alloc(1001, 1));
    unlinkSync(inboxFile(3));

    const second = await connectBridge(env);
    track(second.peer);
    await second.peer.waitMessage((x) => x.text === "第四张");
    const again = texts.map((t) => second.peer.messages().find((x) => x.text === t).attachments[0]);
    const withoutData = (i: number, extra: object) => {
      const { data: _data, ...saved } = sent[i].attachments[0];
      return { ...saved, ...extra };
    };
    expect(again).toEqual([
      withoutData(0, { error: "文件已被替换，没有读取" }),
      withoutData(1, { error: "文件已被替换，没有读取" }),
      withoutData(2, {}),
      withoutData(3, { error: "文件已不存在" }),
    ]);
  });

  test("an image whose inbox directory or file triggers ENOTDIR or EACCES replays with an attachment error and does not crash gateway", async () => {
    const { env, gw } = await start({ imageMaxBytes: 1000 });
    track(await connectDaemon(env));
    writeFileSync(join(env.workspace, "p.png"), PNG);
    const first = await connectBridge(env);
    gw.type(":file p.png 权限测试");
    await first.peer.waitMessage((x) => x.text === "权限测试");
    const msg1 = first.peer.messages().find((x) => x.text === "权限测试");
    await first.peer.close();

    const file1 = join(env.workspace, msg1.attachments[0].path);
    chmodSync(file1, 0o000);
    const second = await connectBridge(env);
    await second.peer.waitMessage((x) => x.text === "权限测试");
    const replayed1 = second.peer.messages().find((x) => x.text === "权限测试").attachments[0];
    expect(replayed1.data).toBeUndefined();
    expect(typeof replayed1.error).toBe("string");
    chmodSync(file1, 0o644);
    await second.peer.close();

    const dateDir = join(env.workspace, msg1.attachments[0].path, "..");
    rmSync(dateDir, { recursive: true, force: true });
    writeFileSync(dateDir, "regular-file-blocking-dir");

    const third = await connectBridge(env);
    track(third.peer);
    await third.peer.waitMessage((x) => x.text === "权限测试");
    const replayed2 = third.peer.messages().find((x) => x.text === "权限测试").attachments[0];
    expect(replayed2.data).toBeUndefined();
    expect(replayed2.error).toBe("文件已不存在");

    rmSync(dateDir, { force: true });
    gw.type("恢复后正常消息");
    await third.peer.waitMessage((x) => x.text === "恢复后正常消息");
  });

  test("attachments are not written through symlinks the agent put into the inbox", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    writeFileSync(join(env.workspace, "a.txt"), "附件内容");
    const db = join(env.root, "outside.db");
    writeFileSync(db, "管理员与绑定");
    const outsideDir = join(env.root, "outside-dir");
    mkdirSync(outsideDir);

    gw.type("first");
    const m1 = await peer.waitMessage((x) => x.text === "first");
    const [base, n] = m1.id.split("-");
    const nextId = `${base}-${Number(n) + 1}`;
    const date = gatewayDate();
    mkdirSync(join(env.workspace, "inbox", date), { recursive: true });
    symlinkSync(db, join(env.workspace, "inbox", date, `${nextId}-a.txt`));
    gw.type(":file a.txt 第二条");
    const m2 = await peer.waitMessage((x) => x.text === "第二条");
    expect(m2.id).toBe(nextId);
    expect(m2.attachments).toEqual([{ type: "file", name: "a.txt", size: Buffer.byteLength("附件内容"), mimeType: "text/plain", path: `inbox/${date}/${nextId}-a.txt` }]);
    expect(readFileSync(db, "utf8")).toBe("管理员与绑定");
    const saved = join(env.workspace, m2.attachments[0].path);
    expect(lstatSync(saved).isFile()).toBe(true);
    expect(readFileSync(saved, "utf8")).toBe("附件内容");
    expect(readdirSync(join(env.workspace, "inbox", date))).toEqual([`${nextId}-a.txt`]);

    rmSync(join(env.workspace, "inbox"), { recursive: true });
    symlinkSync(outsideDir, join(env.workspace, "inbox"));
    gw.type(":file a.txt 第三条");
    const m3 = await peer.waitMessage((x) => x.text === "第三条");
    expect(m3.attachments).toHaveLength(1);
    expect(m3.attachments[0].path).toBeUndefined();
    expect(m3.attachments[0].error).toMatch(/inbox 不是目录，附件没有保存$/);
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  test("a directory swapped for a symlink while a file is being sent does not lead outside the workspace", async () => {
    const { env, gw } = await start();
    const { peer } = await connectBridge(env);
    track(peer);
    const outside = join(env.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "f.txt"), "SECRET-SECRET-SECRET");
    mkdirSync(join(env.workspace, "a"));
    writeFileSync(join(env.workspace, "a", "f.txt"), "inside");

    // Deterministic check: directory symlink pointing outside workspace is explicitly rejected.
    renameSync(join(env.workspace, "a"), join(env.workspace, "a.real"));
    symlinkSync(outside, join(env.workspace, "a"));
    const directErr = await peer.requestError("post", { target: "console:main", markdown: "直接符号链接", files: [{ path: "a/f.txt" }] });
    expect(directErr.message).toMatch(/文件不在工作区目录内：a\/f\.txt/);
    unlinkSync(join(env.workspace, "a"));
    renameSync(join(env.workspace, "a.real"), join(env.workspace, "a"));

    // Concurrent TOCTOU stress loop: wait until swapper is actively swapping and observe both successes and rejections.
    const readyFlag = join(env.root, "swapper.ready");
    const swapper = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"); const [ws, outside, flag] = process.argv.slice(1);
         fs.writeFileSync(flag, "ready");
         for (;;) { fs.renameSync(ws + "/a", ws + "/a.real"); fs.symlinkSync(outside, ws + "/a"); fs.unlinkSync(ws + "/a"); fs.renameSync(ws + "/a.real", ws + "/a"); }`,
        env.workspace,
        outside,
        readyFlag,
      ],
      { stdio: "ignore" },
    );
    const swapperExited = new Promise((r) => swapper.on("exit", r));
    cleanups.push(async () => {
      swapper.kill("SIGKILL");
      await swapperExited;
    });
    await waitFor("swapper ready", () => (existsSync(readyFlag) ? true : undefined));

    let sent = 0;
    let rejected = 0;
    for (let i = 0; i < 600 && (sent < 5 || rejected < 5); i++) {
      try {
        await peer.request("post", { target: "console:main", markdown: `第 ${i} 次`, files: [{ path: "a/f.txt" }] });
        sent += 1;
      } catch (e) {
        rejected += 1;
        expect((e as Error).message).toMatch(/文件不在工作区目录内：a\/f\.txt|无法读取文件 a\/f\.txt/);
      }
    }
    expect(sent).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
    await peer.request("post", { target: "console:main", markdown: "结束" });
    await gw.waitConsole(/\n结束\n/);
    const sizes = [...gw.consoleOut.matchAll(/\[文件\] f\.txt，(\d+) 字节/g)].map((m) => Number(m[1]));
    expect(sizes).toHaveLength(sent);
    expect(new Set(sizes)).toEqual(new Set([6]));
  });

  test("sending to the console fails once its output is gone; platforms.status shows the error", async () => {
    const { env, gw } = await start();
    const ctl = track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    await peer.request("post", { target: "console:main", markdown: "visible" });
    await gw.waitConsole(/visible\n/);
    (gw.child.stdio[4] as Readable).destroy();
    expect((await peer.requestError("post", { target: "console:main", markdown: "lost-1" })).message).toMatch(/^发送失败：/);
    expect((await peer.requestError("post", { target: "console:main", markdown: "lost-2" })).message).toMatch(
      /^发送失败：控制台输出已失败：/,
    );
    const { platforms } = await ctl.request("platforms.status", {});
    expect(platforms).toEqual([expect.objectContaining({ name: "console", state: "line", lastError: expect.any(String), lastErrorAt: expect.any(String) })]);
    const history = await peer.request("history", { target: "console:main", limit: 10 });
    expect(history.messages.map((x: any) => [x.direction, x.text])).toEqual([["out", "visible"]]);
    gw.type("still typing");
    await peer.waitMessage((x) => x.text === "still typing");
  });
});

describe("gateway-ctl.sock", () => {
  test("second connection refused, tokens, admins, notify", async () => {
    const { env, gw } = await start();
    const ctl = track(await connectDaemon(env));
    const second = await new Promise<string>((resolve) => {
      const s = connect(env.ctlSocket);
      s.on("close", () => resolve("closed"));
      s.on("error", () => resolve("closed"));
    });
    expect(second).toBe("closed");
    await gw.waitLog(/second gateway-ctl.sock connection refused/);

    const { peer } = await connectBridge(env);
    track(peer);

    const created = await ctl.request("admin.createToken", { ttlMs: 60_000 });
    expect(created.token).toMatch(/^bearbot-[a-z2-7]{26}$/);
    expect(created.expiresAt).toMatch(ISO_LOCAL);
    const from = nthOf(gw);
    gw.type(`  ${created.token}  `);
    await gw.waitConsole(/控制台用户是内置管理员，不需要领取令牌/, from);
    gw.type("after token");
    await peer.waitMessage((x) => x.text === "after token");
    expect(peer.messages().map((x) => x.text)).toEqual(["after token"]);

    expect(await ctl.request("admin.list", {})).toEqual({
      admins: [{ identity: "console:operator", displayName: "控制台", notifyThread: "console:main", addedBy: null, addedAt: null, builtin: true }],
    });
    const builtin = await ctl.requestError("admin.revoke", { identity: "console:operator" });
    expect(builtin).toEqual({ code: -32000, message: "内置管理员不能撤销" });
    expect((await ctl.requestError("admin.revoke", { identity: "telegram:5" })).message).toMatch(/不是管理员/);

    gw.type("/bb admin add telegram:42");
    await gw.waitConsole(/已添加管理员 telegram:42/, from);
    await peer.waitNotification("admins.changed", (p) => p.admins.length === 2);
    const list = await ctl.request("admin.list", {});
    expect(list.admins.map((a: any) => [a.identity, a.builtin, a.addedBy])).toEqual([
      ["telegram:42", false, "console:operator"],
      ["console:operator", true, null],
    ]);
    expect(await ctl.request("admin.revoke", { identity: "telegram:42" })).toEqual({});
    await peer.waitNotification("admins.changed", (p) => p.admins.length === 1);

    expect(await ctl.request("notify", { text: "管理员通知：故障 inc-1" })).toEqual({});
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #\\d+\\]\\n管理员通知：故障 inc-1\\n`), from);

    expect((await ctl.requestError("agent.state", { state: "bogus" })).code).toBe(-32602);
    expect((await ctl.requestError("nosuch", {})).code).toBe(-32601);
  });

  test("drain stops reading the console, sending keeps working, SIGTERM exits 0", async () => {
    const { env, gw } = await start();
    const ctl = track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    gw.type("before drain");
    await peer.waitMessage((x) => x.text === "before drain");
    expect(await ctl.request("drain", {})).toEqual({});
    gw.type("after drain");
    await sleep(100);
    expect(peer.messages().map((x) => x.text)).toEqual(["before drain"]);
    const from = nthOf(gw);
    await peer.request("post", { target: "console:main", markdown: "最终回复" });
    await gw.waitConsole(/最终回复\n/, from);
    // Signal re-entrancy: sending SIGTERM twice runs shutdown once and exits 0 cleanly.
    gw.child.kill("SIGTERM");
    gw.child.kill("SIGTERM");
    await gw.exited;
    expect(gw.exitCode).toBe(0);
    expect(gw.logOut.match(/"msg":"shutting down"/g)).toHaveLength(1);
    expect(gw.logOut).toMatch(/"msg":"gateway stopped"/);
    expect(existsSync(env.database)).toBe(true);
  });
});

describe("/bb commands from the console", () => {
  async function setup() {
    const { env, gw } = await start();
    const ctl = track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    return { env, gw, ctl, peer };
  }

  test("attach changes and persists the console binding, detach is refused, bindings.changed", async () => {
    const { env, gw, peer } = await setup();
    gw.type("/bb attach --reply each --interrupt steer");
    await gw.waitConsole(/已更新绑定 console:main（控制台）：trigger=all，reply=each，interrupt=steer/);
    const changed = await peer.waitNotification("bindings.changed");
    expect(changed.bindings[0]).toMatchObject({ channel: "console:main", replyMode: "each", interrupt: "steer" });
    gw.type("/bb attach --trigger prefix");
    await gw.waitConsole(/trigger 为 prefix 时需要用 --prefix 指定前缀/);
    gw.type("/bb attach --trigger bogus");
    await gw.waitConsole(/--trigger 的取值只能是 mention、all、prefix/);
    gw.type("/bb attach --foo");
    await gw.waitConsole(/多余的参数：--foo/);
    gw.type("/bb detach telegram:-100123 extra");
    await gw.waitConsole(/多余的参数：extra\n/);
    gw.type("/bb detach telegram:-100123");
    await gw.waitConsole(/频道 telegram:-100123 没有绑定\n/);
    gw.type("/bb detach console:main");
    await gw.waitConsole(/控制台频道始终绑定/);
    const beforeDetach = nthOf(gw);
    gw.type("/bb detach");
    await gw.waitConsole(/控制台频道始终绑定/, beforeDetach);
    gw.type("/bb here");
    await gw.waitConsole(/频道：console:main（控制台）\n会话串：console:main\n私聊：是\n绑定：trigger=all，reply=each，interrupt=steer\nagent 状态：running/);

    gw.type("/bb attach --trigger prefix --prefix '!bot'");
    await gw.waitConsole(/trigger=prefix，prefix=!bot/);
    gw.type("!bot 你好");
    gw.type("no prefix");
    await peer.waitMessage((x) => x.text === "no prefix");
    expect(peer.messages().map((x) => [x.text, x.trigger])).toEqual([
      ["你好", true],
      ["no prefix", false],
    ]);

    await gw.stop();
    const again = new GatewayProcess(env);
    cleanups.push(() => again.kill());
    await again.ready();
    const second = await connectBridge(env);
    track(second.peer);
    expect(second.hello.bindings[0]).toMatchObject({ trigger: "prefix", prefix: "!bot", replyMode: "each", interrupt: "steer" });
  });

  test("admin list/add/remove", async () => {
    const { gw, peer } = await setup();
    gw.type("/bb admin list");
    await gw.waitConsole(/管理员：\n  console:operator（控制台）：内置，通知会话串 console:main/);
    gw.type("/bb admin remove console:operator");
    await gw.waitConsole(/内置管理员 console:operator 不能移除/);
    gw.type("/bb admin add console:operator");
    await gw.waitConsole(/console:operator 是内置管理员，不需要添加/);
    gw.type("/bb admin add nonsense");
    await gw.waitConsole(/身份格式不正确：nonsense/);
    gw.type("/bb admin add");
    await gw.waitConsole(/用法：\/bb admin add <身份>/);
    gw.type("/bb admin add qq:OPENID");
    await gw.waitConsole(/已添加管理员 qq:OPENID/);
    gw.type("/bb admin add qq:OPENID");
    await gw.waitConsole(/qq:OPENID 已经是管理员/);
    gw.type("/bb admin list");
    await gw.waitConsole(/  qq:OPENID：通知会话串 无，由 console:operator 添加于 [\s\S]*?\n  console:operator（控制台）：内置/);
    gw.type("/bb admin remove qq:OPENID");
    await gw.waitConsole(/已移除管理员 qq:OPENID/);
    gw.type("/bb admin remove qq:OPENID");
    await gw.waitConsole(/qq:OPENID 不是管理员/);
    await peer.waitNotification("admins.changed", (p) => p.admins.length === 1);
  });

  test("classifier on/off/allow/deny/clear/status with classifier.changed", async () => {
    const { env, gw, peer } = await setup();
    gw.type("/bb classifier status");
    await gw.waitConsole(/classifier：开启（配置文件默认值）\n规则：\n  （无）\nCLASSIFIER\.md：不存在/);
    gw.type("/bb classifier off");
    await gw.waitConsole(/classifier 已关闭/);
    expect(await peer.waitNotification("classifier.changed", (p) => p.enabled === false)).toEqual({ enabled: false, rules: [] });
    gw.type("/bb classifier allow bash 'mcp:*' my_tool");
    await gw.waitConsole(/已添加放行规则：bash、mcp:\*、my_tool/);
    gw.type("/bb classifier deny web_*");
    await gw.waitConsole(/已添加拒绝规则：web_\*/);
    const last = await peer.waitNotification("classifier.changed", (p) => p.rules.length === 4);
    expect(last.rules).toEqual([
      { pattern: "bash", action: "allow" },
      { pattern: "mcp:*", action: "allow" },
      { pattern: "my_tool", action: "allow" },
      { pattern: "web_*", action: "deny" },
    ]);
    gw.type("/bb classifier clear my_tool nothere");
    await gw.waitConsole(/已删除规则：my_tool\n没有这些规则：nothere/);
    writeFileSync(join(env.workspace, "CLASSIFIER.md"), "# 规则\n");
    gw.type("/bb classifier on");
    await gw.waitConsole(/classifier 已开启/);
    gw.type("/bb classifier status");
    await gw.waitConsole(
      /classifier：开启（数据库设置，console:operator 修改于 [^）]+）\n规则：\n  allow bash\n  allow mcp:\*\n  deny web_\*\nCLASSIFIER\.md：存在（普通文件），9 字节，修改时间 /,
    );
    gw.type("/bb classifier allow");
    await gw.waitConsole(/用法：\/bb classifier allow <工具模式…>/);
  });

  test("attach takes an option value that starts with '-'; a missing or repeated value is refused", async () => {
    const { gw, peer } = await setup();
    gw.type("/bb attach --trigger prefix --prefix -ai");
    await gw.waitConsole(/已更新绑定 console:main（控制台）：trigger=prefix，prefix=-ai，reply=final，interrupt=queue\n/);
    gw.type("-ai 你好");
    expect(await peer.waitMessage((x) => x.text === "你好")).toMatchObject({ trigger: true });
    gw.type("/bb attach --reply");
    await gw.waitConsole(/参数 --reply 需要一个值\n/);
    gw.type("/bb attach --prefix=");
    await gw.waitConsole(/参数 --prefix 需要一个值\n/);
    gw.type("/bb attach --reply each --reply final");
    await gw.waitConsole(/参数 --reply 只能给一次\n/);
    gw.type("/bb here --reply");
    await gw.waitConsole(/\/bb here 不接受参数 --reply\n/);
    gw.type("/bb attach --trigger prefix --prefix --reply");
    await gw.waitConsole(/已更新绑定 console:main（控制台）：trigger=prefix，prefix=--reply，reply=final，interrupt=queue\n/);
    gw.type("/bb attach --prefix --reply --reply final");
    await gw.waitConsole(/已更新绑定 console:main（控制台）：trigger=prefix，prefix=--reply，reply=final，interrupt=queue\n/);
    gw.type("/bb detach --prefix=x");
    await gw.waitConsole(/\/bb detach 不接受参数 --prefix\n/);
  });

  test("help, unknown commands and usage errors need no bearbotd; compact and repair notes keep option words; --force only right after repair", async () => {
    const { gw, ctl, peer } = await setup();
    gw.type("/bb snapshot diff");
    await gw.waitConsole(/用法：\/bb snapshot diff <引用> \[引用\]/);
    gw.type("/bb help");
    await gw.waitConsole(/bearbot 管理命令（只有管理员可以使用）：/);
    gw.type("/bb nosuch");
    await gw.waitConsole(/未知的命令：\/bb nosuch，发送 \/bb help 查看命令列表/);
    expect(ctl.requests).toEqual([]);

    gw.type("/bb compact 保留 --reply 记忆");
    expect(await ctl.waitRequest("session")).toEqual({ action: "compact", instructions: "保留 --reply 记忆" });
    gw.type("/bb repair 检查 --prefix=x 参数");
    expect(await ctl.waitRequest("repair")).toEqual({ note: "检查 --prefix=x 参数" });
    gw.type("/bb repair --force  先看  queue");
    expect((await ctl.waitRequestEntry("repair", 1)).params).toEqual({ note: "先看  queue", force: true });
    gw.type("/bb repair 检查 --force");
    expect((await ctl.waitRequestEntry("repair", 2)).params).toEqual({ note: "检查 --force" });
    gw.type("/bb repair --force");
    expect((await ctl.waitRequestEntry("repair", 3)).params).toEqual({ force: true });
    gw.type("/bb repair --prefix x --force 说明");
    expect((await ctl.waitRequestEntry("repair", 4)).params).toEqual({ note: "--prefix x --force 说明" });
    gw.type("/bb rollback -x");
    expect(await ctl.waitRequest("rollback")).toEqual({ requester: "console:operator", thread: "console:main", snapshot: "-x" });
    expect(peer.messages()).toHaveLength(0);
  });

  test("commands answer that bearbotd is not connected when the ctl connection is missing", async () => {
    const { gw } = await start();
    gw.type("/bb new");
    await gw.waitConsole(/bearbotd 没有连接 gateway，请稍后再试/);
  });
});

describe("!bb from the console", () => {
  test("the question goes to bearbot-im as a btw request and the answer to the thread; !bb never reaches message_log", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    const from = nthOf(gw);

    gw.type("!bb   你在做什么");
    const first = await peer.waitRequestEntry("btw");
    expect(first.params).toEqual({ question: "你在做什么", thread: "console:main", sender: { identity: "console:operator", name: "控制台" } });
    peer.respond(first.id, { result: { answer: "正在运行 **测试**" } });
    await gw.waitConsole(new RegExp(`\\[${CLOCK} bearbot #\\d+\\]\\n正在运行 \\*\\*测试\\*\\*\\n`), from);

    gw.type("!BB@bearbot 进度如何");
    const second = await peer.waitRequestEntry("btw", 1);
    expect(second.params.question).toBe("进度如何");
    peer.respond(second.id, { error: "pi 的运行时当前不可用" });
    await gw.waitConsole(/btw 提问失败：pi 的运行时当前不可用/, from);

    gw.type("!bb@otherbot 不是问 bearbot 的");
    gw.type("!bb");
    await gw.waitConsole(/用法：!bb <问题>，在不打断 agent 的情况下询问它正在做什么/, from);
    gw.type("!bbq 普通消息");
    await peer.waitMessage((m) => m.text === "!bbq 普通消息");
    expect(peer.messages().map((m) => m.text)).toEqual(["!bbq 普通消息"]);
    expect(peer.requests.filter((r) => r.method === "btw")).toHaveLength(2);
    const history = await peer.request("history", { target: "console:main", limit: 20 });
    expect(history.messages.filter((m: any) => m.direction === "in").map((m: any) => m.text)).toEqual(["!bbq 普通消息"]);
  });

  test("!steer is recorded as a trigger message marked steer; an empty one gets the usage, !steerx is a plain message, !bb steer a question", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);
    const from = nthOf(gw);

    gw.type("!steer");
    await gw.waitConsole(/用法：!steer <文本>，把这条消息插入自己正在进行的回合/, from);
    gw.type("!steer@otherbot 不是给 bearbot 的");
    gw.type("!STEER@bearbot   补充一句");
    const steered = await peer.waitMessage((m) => m.text === "补充一句");
    expect(steered).toMatchObject({ trigger: true, steer: true, sender: { id: "console:operator", role: "admin" } });

    gw.type("!bb steer 是一个问题");
    const question = await peer.waitRequestEntry("btw");
    expect(question.params.question).toBe("steer 是一个问题");

    gw.type("!steerx 普通消息");
    const plain = await peer.waitMessage((m) => m.text === "!steerx 普通消息");
    expect(plain.steer).toBeUndefined();
    expect(peer.messages().map((m) => m.text)).toEqual(["补充一句", "!steerx 普通消息"]);
    const history = await peer.request("history", { target: "console:main", limit: 20 });
    expect(history.messages.filter((m: any) => m.direction === "in").map((m: any) => [m.text, m.steer])).toEqual([
      ["补充一句", true],
      ["!steerx 普通消息", undefined],
    ]);
  });

  test("without bearbot-im, and when bearbot-im disconnects before answering", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    gw.type("!bb 在吗");
    await gw.waitConsole(/bearbot-im 没有连接 gateway（agent 状态：running），无法回答/);

    const { peer } = await connectBridge(env);
    const from = nthOf(gw);
    gw.type("!bb 在吗");
    await peer.waitRequestEntry("btw");
    await peer.close();
    await gw.waitConsole(/btw 提问失败：gateway\.sock 连接已断开，请求 btw 没有得到响应/, from);
  });
});

describe("files, sockets, retention", () => {
  test("socket modes: gateway.sock 0660 with the configured group, gateway-ctl.sock 0600", async () => {
    const { env } = await start();
    const gwSock = statSync(env.gatewaySocket);
    expect(gwSock.isSocket()).toBe(true);
    expect(gwSock.mode & 0o777).toBe(0o660);
    expect(gwSock.gid).toBe(process.getgid!());
    expect(statSync(env.ctlSocket).mode & 0o777).toBe(0o600);
  });

  test("a stale socket file is replaced; another file at the socket path stops the gateway", async () => {
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    const first = await start({}, env);
    await first.gw.kill();
    expect(existsSync(env.gatewaySocket)).toBe(true);
    const second = await start({}, env);
    await second.gw.stop();
    writeFileSync(env.ctlSocket, "not a socket");
    const third = new GatewayProcess(env);
    cleanups.push(() => third.kill());
    await third.exited;
    expect(third.exitCode).not.toBe(0);
    expect(third.logOut).toMatch(/exists and is not a socket/);
  });

  test("retention removes old message_log rows and old console-files date directories", async () => {
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    const first = await start({}, env);
    const ctl1 = track(await connectDaemon(env));
    first.gw.type("will be purged");
    await waitFor("row persisted", async () => {
      const stats = await ctl1.request("threads.stats", {});
      return stats.totalInbound >= 1 ? true : undefined;
    });
    await first.gw.stop();

    mkdirSync(join(env.consoleFilesDir, "2020-01-01"), { recursive: true });
    writeFileSync(join(env.consoleFilesDir, "2020-01-01", "1-old.txt"), "old");
    const todayDir = gatewayDate();
    mkdirSync(join(env.consoleFilesDir, todayDir), { recursive: true });
    env.config.messageRetentionMs = 150;
    writeConfig(env);
    await sleep(220);

    const second = await start({}, env);
    await second.gw.waitLog(/"msg":"retention purge"/);
    expect(existsSync(join(env.consoleFilesDir, "2020-01-01"))).toBe(false);
    expect(existsSync(join(env.consoleFilesDir, todayDir))).toBe(true);
    const { peer } = await connectBridge(env);
    track(peer);
    expect((await peer.request("history", { target: "console:main", limit: 10 })).messages).toEqual([]);
  });

});

describe("console disabled", () => {
  test("no console binding, no builtin admin, console:main is no target", async () => {
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    delete env.config.console;
    writeConfig(env);
    const gw = new GatewayProcess(env, { console: false });
    cleanups.push(() => gw.kill());
    await gw.ready();
    const ctl = track(await connectDaemon(env));
    const { peer, hello } = await connectBridge(env);
    track(peer);
    expect(hello).toEqual({ bindings: [], admins: [], classifier: { enabled: true, rules: [] }, self: {}, extensions: [] });
    expect((await peer.requestError("post", { target: "console:main", markdown: "x" })).message).toMatch(/不是已绑定的频道/);
    expect((await peer.request("targets", {})).targets).toEqual([]);
    expect(await ctl.request("admin.list", {})).toEqual({ admins: [] });
    expect(await ctl.request("platforms.status", {})).toEqual({ platforms: [] });
    expect(await peer.request("origin", { requesters: null, thread: null })).toEqual({ target: null });
  });
});

describe("migration 0004", () => {
  test("drops legacy kind=action rows while preserving message rows and sqlite_sequence", () => {
    const env = makeEnv();
    cleanups.push(() => removeEnv(env));
    const raw = new Database(env.database);
    const drizzleDir = join(GATEWAY_DIR, "drizzle");
    const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string; when: number }[];
    };
    raw.exec(`CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`);
    for (const entry of journal.entries.filter((e) => !e.tag.startsWith("0004_"))) {
      const sqlText = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
      for (const stmt of sqlText.split("--> statement-breakpoint")) {
        if (stmt.trim() !== "") raw.exec(stmt);
      }
      raw.prepare(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`).run(entry.tag, entry.when);
    }
    const insert = raw.prepare(
      `INSERT INTO message_log (direction, kind, thread_id, channel_id, message_id, payload, created_at, quote_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("in", "message", "telegram:1", "telegram:1", "m1", JSON.stringify({ kind: "message", text: "hi" }), 1000, null);
    insert.run("in", "action", "telegram:1", "telegram:1", "m1", JSON.stringify({ kind: "action", text: "ok" }), 2000, null);
    raw.close();

    const db = openDb(env.database);
    try {
      const log = new MessageLog(db);
      const rows = log.history({ threadId: "telegram:1" }, 10);
      expect(rows.map((r) => [r.seq, r.kind])).toEqual([[1, "message"]]);

      const nextSeq = log.insertInbound({
        kind: "message",
        threadId: "telegram:1",
        channelId: "telegram:1",
        messageId: "m2",
        payload: {
          kind: "message",
          id: "m2",
          platform: "telegram",
          channel: { id: "telegram:1", isDM: true },
          thread: "telegram:1",
          sender: { id: "telegram:1", name: "Alice", role: "member", isBot: false },
          time: "2026-10-26T14:02:11+08:00",
          text: "after",
          mentionsBot: false,
          edited: false,
          attachments: [],
          trigger: true,
        },
        createdAt: 3000,
        quoteId: null,
      });
      expect(nextSeq).toBe(3);

      expect(() =>
        db.$client
          .prepare(
            `INSERT INTO message_log (direction, kind, thread_id, channel_id, message_id, payload, created_at, quote_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("in", "action", "telegram:1", "telegram:1", "m3", "{}", 4000, null),
      ).toThrow();
    } finally {
      db.$client.close();
    }
  });
});
