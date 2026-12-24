import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { NotImplementedError, parseMarkdown } from "chat";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { AgentState } from "../src/agent-state.ts";
import { loadConfigFromArgs, parseConfig } from "../src/config.ts";
import { ConsoleAdapter } from "../src/console-adapter.ts";
import { openDb } from "../src/db/index.ts";
import { createLogger } from "../src/log.ts";
import { MessageLog } from "../src/message-log.ts";
import { StatusRecorder } from "../src/platform-status.ts";
import { expandQQInboundMentions, formatQQOutboundMentions, qqDisplayNameFromLog } from "../src/qq-mentions.ts";
import { CONSOLE_CHANNEL, CONSOLE_OPERATOR, platformOf, Repo } from "../src/repo.ts";
import {
  connectBridge,
  connectDaemon,
  GATEWAY_DIR,
  gatewayHarness,
  requireBuild,
  sleep,
} from "./helpers.ts";

beforeAll(() => requireBuild());

const { cleanups, cleanup, track, start } = gatewayHarness();
afterEach(cleanup);

function makeTempDir(prefix = "/tmp/bbmisc"): string {
  const dir = mkdtempSync(prefix);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function validRawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    logLevel: "info",
    userName: "bearbot",
    gatewaySocket: "/tmp/gw.sock",
    ctlSocket: "/tmp/ctl.sock",
    socketGroupGid: 1000,
    database: "/tmp/gw.db",
    consoleFilesDir: "/tmp/cf",
    workspaceDir: "/tmp/ws",
    tokenTtlMs: 600_000,
    replayWindowMs: 0,
    messageRetentionMs: 86_400_000,
    attachmentTimeoutMs: 30_000,
    imageMaxBytes: 0,
    maintenanceNotice: "维护中",
    classifierEnabledDefault: true,
    platforms: {},
    ...overrides,
  };
}

describe("config.ts", () => {
  test("parseConfig validates fields, defaults uiThreadEvents, and rejects unknown platform wecom and invalid ranges", () => {
    const ok = parseConfig("test.json", JSON.stringify(validRawConfig()));
    expect(ok.uiThreadEvents).toBe(false);
    expect(ok.replayWindowMs).toBe(0);
    expect(ok.imageMaxBytes).toBe(0);

    const withPlatforms = parseConfig(
      "ok.json",
      JSON.stringify(
        validRawConfig({
          uiThreadEvents: true,
          platforms: {
            telegram: { botToken: "123:abc" },
            qq: { appId: "100", clientSecret: "sec", sandbox: false, markdown: true },
            slack: { botToken: "xoxb-1", appToken: "xapp-1" },
          },
          console: { inputFd: 3, outputFd: 4 },
        }),
      ),
    );
    expect(withPlatforms.uiThreadEvents).toBe(true);
    expect(withPlatforms.platforms.qq?.markdown).toBe(true);

    // Unknown platform `wecom` is rejected by strictObject
    expect(() =>
      parseConfig("wecom.json", JSON.stringify(validRawConfig({ platforms: { wecom: { enabled: true } } }))),
    ).toThrow(/wecom\.json: platforms:/);

    // Invalid enum, types, ranges, empty strings, bad JSON
    expect(() => parseConfig("f.json", JSON.stringify(validRawConfig({ logLevel: "trace" })))).toThrow(/logLevel/);
    expect(() => parseConfig("f.json", JSON.stringify(validRawConfig({ userName: "" })))).toThrow(/userName/);
    expect(() => parseConfig("f.json", JSON.stringify(validRawConfig({ socketGroupGid: -1 })))).toThrow(/socketGroupGid/);
    expect(() => parseConfig("f.json", JSON.stringify(validRawConfig({ tokenTtlMs: 0 })))).toThrow(/tokenTtlMs/);
    expect(() => parseConfig("f.json", JSON.stringify(validRawConfig({ attachmentTimeoutMs: 1.5 })))).toThrow(/attachmentTimeoutMs/);
    expect(() => parseConfig("f.json", JSON.stringify(validRawConfig({ messageRetentionMs: -5 })))).toThrow(/messageRetentionMs/);
    expect(() => parseConfig("f.json", JSON.stringify(validRawConfig({ console: { inputFd: -1, outputFd: 4 } })))).toThrow(/console\.inputFd/);
    expect(() => parseConfig("f.json", "{not-json")).toThrow();
  });

  test("loadConfigFromArgs parses --config file and rejects missing or unknown flags", () => {
    const dir = makeTempDir();
    const file = join(dir, "gateway.json");
    writeFileSync(file, JSON.stringify(validRawConfig()));

    const cfg = loadConfigFromArgs(["--config", file]);
    expect(cfg.userName).toBe("bearbot");

    expect(() => loadConfigFromArgs([])).toThrow("usage: main.js --config <gateway.json>");
    expect(() => loadConfigFromArgs(["--unknown", "1"])).toThrow();
  });
});

describe("StatusRecorder (platform-status.ts)", () => {
  test("tracks connecting, connected, disconnected, reconnect, failed, and error recording", async () => {
    const s = new StatusRecorder("telegram", "connecting");
    const init = s.snapshot();
    expect(init).toMatchObject({
      name: "telegram",
      state: "connecting",
      lastDisconnectAt: null,
      lastReconnectAt: null,
      lastError: null,
      lastErrorAt: null,
    });

    // set() with same state does not change since
    await sleep(10);
    s.set("connecting");
    expect(s.snapshot().since).toBe(init.since);

    // First connected() does not set lastReconnectAt; connecting() while connected is a no-op
    s.connected();
    expect(s.snapshot().state).toBe("connected");
    expect(s.snapshot().lastReconnectAt).toBeNull();
    s.connecting();
    expect(s.snapshot().state).toBe("connected");

    // disconnected() from connected sets lastDisconnectAt and records error
    const errWithCode = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    s.disconnected(errWithCode);
    expect(s.snapshot()).toMatchObject({
      state: "disconnected",
      lastError: "ECONNRESET: reset",
    });
    expect(s.snapshot().lastDisconnectAt).toEqual(expect.any(String));

    // Reconnecting sets lastReconnectAt
    s.connecting();
    expect(s.snapshot().state).toBe("connecting");
    s.connected();
    expect(s.snapshot().state).toBe("connected");
    expect(s.snapshot().lastReconnectAt).toEqual(expect.any(String));

    // failed() from connected updates lastDisconnectAt, lastError, and state="error"
    s.failed("auth revoked");
    expect(s.snapshot()).toMatchObject({
      state: "error",
      lastError: "auth revoked",
    });

    // recordError with non-Error object
    s.recordError(404);
    expect(s.snapshot().lastError).toBe("404");
  });
});

describe("AgentState (agent-state.ts) and Repo (repo.ts)", () => {
  test("AgentState transitions, deduplication, maintenance notices, and clearing on exit", () => {
    const dir = makeTempDir();
    const db = openDb(join(dir, "gw.db"));
    cleanups.push(() => {
      db.$client.close();
    });
    const repo = new Repo(db, { consoleEnabled: true, classifierEnabledDefault: true, platforms: new Set(["console", "telegram"]) });
    const state = new AgentState(repo);

    const changes: Array<{ previous: string | null; state: string; reason: string | null }> = [];
    state.onChange((c) => changes.push(c));

    expect(state.state).toBeNull();
    expect(state.inMaintenance()).toBe(false);
    expect(state.takeNotice("telegram:1")).toBe(false);

    expect(state.update("running", null)).toBe(true);
    expect(state.update("running", null)).toBe(false); // deduplicated
    expect(state.inMaintenance()).toBe(false);

    for (const ms of ["incident", "repairing", "resuming", "rolling_back", "maintenance"] as const) {
      expect(state.update(ms, `reason-${ms}`)).toBe(true);
      expect(state.inMaintenance()).toBe(true);
    }

    // Notice taken once per channel during maintenance
    expect(state.takeNotice("telegram:1")).toBe(true);
    expect(state.takeNotice("telegram:1")).toBe(false);
    expect(state.takeNotice("telegram:2")).toBe(true);

    // Exiting maintenance clears maintenance_notice table
    expect(state.update("running", null)).toBe(true);
    expect(state.inMaintenance()).toBe(false);
    expect(state.takeNotice("telegram:1")).toBe(false);

    // Next maintenance period notifies again
    expect(state.update("repairing", "second")).toBe(true);
    expect(state.takeNotice("telegram:1")).toBe(true);
    expect(changes[0]).toEqual({ previous: null, state: "running", reason: null });
    expect(changes.at(-1)).toEqual({ previous: "running", state: "repairing", reason: "second" });
  });

  test("Repo admins, bindings platform filtering, channel name helpers, classifier rules, and ack monotonicity", () => {
    expect(platformOf("telegram:123")).toBe("telegram");
    expect(platformOf("nocolon")).toBe("nocolon");

    const dir = makeTempDir();
    const db = openDb(join(dir, "gw.db"));
    cleanups.push(() => {
      if (db.$client.open) db.$client.close();
    });

    const repoNoConsole = new Repo(db, { consoleEnabled: false, classifierEnabledDefault: false, platforms: new Set(["telegram"]) });
    expect(repoNoConsole.isBuiltinAdmin(CONSOLE_OPERATOR)).toBe(false);
    expect(repoNoConsole.isAdmin(CONSOLE_OPERATOR)).toBe(false);
    expect(repoNoConsole.classifier()).toEqual({ enabled: false, rules: [] });

    // addAdmin vs putAdmin upsert
    expect(repoNoConsole.addAdmin({ identity: "telegram:1", displayName: "A", addedBy: "cli" })).toBe(true);
    expect(repoNoConsole.addAdmin({ identity: "telegram:1", displayName: "A2", addedBy: "cli" })).toBe(false);
    repoNoConsole.putAdmin({ identity: "telegram:1", displayName: "A-Updated", notifyThread: "telegram:1", addedBy: "cli" });
    expect(repoNoConsole.adminRow("telegram:1")).toMatchObject({ displayName: "A-Updated", notifyThread: "telegram:1" });
    expect(repoNoConsole.notifyThreads()).toEqual(["telegram:1"]);

    // Binding filtering by enabled platforms
    repoNoConsole.putBinding({
      channelId: "telegram:1",
      platform: "telegram",
      channelName: null,
      trigger: "all",
      prefix: null,
      replyMode: "final",
      interrupt: "queue",
      createdBy: "test",
    });
    repoNoConsole.putBinding({
      channelId: "slack:C1",
      platform: "slack",
      channelName: "#disabled",
      trigger: "all",
      prefix: null,
      replyMode: "final",
      interrupt: "queue",
      createdBy: "test",
    });
    expect(repoNoConsole.binding("telegram:1")).toBeDefined();
    expect(repoNoConsole.binding("slack:C1")).toBeUndefined();
    expect(repoNoConsole.bindings().map((b) => b.channelId)).toEqual(["telegram:1"]);

    // setBindingChannelNameIfNull only sets once; updateBindingChannelName overwrites
    expect(repoNoConsole.setBindingChannelNameIfNull("telegram:1", "First")).toBe(true);
    expect(repoNoConsole.setBindingChannelNameIfNull("telegram:1", "Second")).toBe(false);
    expect(repoNoConsole.binding("telegram:1")?.channelName).toBe("First");
    expect(repoNoConsole.updateBindingChannelName("telegram:1", "Renamed")).toBe(true);
    expect(repoNoConsole.binding("telegram:1")?.channelName).toBe("Renamed");

    // Classifier rules upsert & partial clear
    repoNoConsole.putRules(["bash", "read"], "allow", "admin");
    repoNoConsole.putRules(["bash"], "deny", "admin");
    const rules = repoNoConsole.classifier().rules;
    expect(rules).toHaveLength(2);
    expect(rules).toEqual(
      expect.arrayContaining([
        { pattern: "bash", action: "deny" },
        { pattern: "read", action: "allow" },
      ]),
    );
    expect(repoNoConsole.clearRules(["bash", "missing"])).toEqual({ removed: ["bash"], missing: ["missing"] });

    // ack() keeps cursor monotonic and prunes bridge_done <= next
    expect(repoNoConsole.ack(5, [3, 6, 8])).toBe(5);
    expect(repoNoConsole.ack(2, [7])).toBe(5);
    const done1 = db.$client.prepare("SELECT seq FROM bridge_done ORDER BY seq").pluck().all();
    expect(done1).toEqual([6, 7, 8]);
    expect(repoNoConsole.ack(7, [9])).toBe(7);
    const done2 = db.$client.prepare("SELECT seq FROM bridge_done ORDER BY seq").pluck().all();
    expect(done2).toEqual([8, 9]);

    // Closed DB guards return false cleanly
    db.$client.close();
    expect(repoNoConsole.setBindingChannelNameIfNull("telegram:1", "X")).toBe(false);
    expect(repoNoConsole.updateBindingChannelName("telegram:1", "X")).toBe(false);
  });
});

describe("DB migrations 0000 -> 0004 and SQLite CHECK constraints", () => {
  test("step-by-step migration from 0000 to 0004 succeeds and all CHECK constraints reject invalid values", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "migrate.db");
    const drizzleDir = join(GATEWAY_DIR, "drizzle");
    const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string; when: number }[];
    };
    expect(journal.entries.map((e) => e.tag.slice(0, 4))).toEqual(["0000", "0001", "0002", "0003", "0004"]);

    // Apply only 0000 first, insert a row, then let openDb apply 0001..0004
    const raw = new Database(dbPath);
    raw.exec(`CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`);
    const first = journal.entries[0]!;
    for (const stmt of readFileSync(join(drizzleDir, `${first.tag}.sql`), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim() !== "") raw.exec(stmt);
    }
    raw.prepare(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`).run(first.tag, first.when);
    raw.prepare(
      `INSERT INTO message_log (direction, kind, thread_id, channel_id, message_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("in", "message", "console:main", "console:main", "m0", JSON.stringify({ kind: "message", text: "from-0000" }), 1000);
    raw.close();

    const db = openDb(dbPath);
    cleanups.push(() => {
      db.$client.close();
    });
    const s = db.$client;

    const migrated = new MessageLog(db).history({ threadId: "console:main" }, 10);
    expect(migrated).toHaveLength(1);
    expect(migrated[0]!.quoteId).toBeNull();

    // CHECK constraints on binding
    const insBinding = s.prepare(
      `INSERT INTO binding (channel_id, platform, channel_name, trigger, prefix, reply_mode, interrupt, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    expect(() => insBinding.run("c1", "telegram", null, "bogus", null, "final", "queue", "t", 1)).toThrow(/CHECK/);
    expect(() => insBinding.run("c2", "telegram", null, "all", null, "bogus", "queue", "t", 1)).toThrow(/CHECK/);
    expect(() => insBinding.run("c3", "telegram", null, "all", null, "final", "bogus", "t", 1)).toThrow(/CHECK/);
    expect(() => insBinding.run("c4", "telegram", null, "prefix", null, "final", "queue", "t", 1)).toThrow(/CHECK/);
    expect(() => insBinding.run("c5", "telegram", null, "prefix", "", "final", "queue", "t", 1)).toThrow(/CHECK/);

    // CHECK constraints on message_log
    const insMsg = s.prepare(
      `INSERT INTO message_log (direction, kind, thread_id, channel_id, message_id, payload, created_at, quote_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    expect(() => insMsg.run("sideways", "message", "t", "c", "m", "{}", 1, null)).toThrow(/CHECK/);
    expect(() => insMsg.run("in", "action", "t", "c", "m", "{}", 1, null)).toThrow(/CHECK/);

    // CHECK constraints on single-row tables & classifier_rule
    expect(() => s.prepare(`INSERT INTO bridge_cursor (id, acked_seq) VALUES (2, 0)`).run()).toThrow(/CHECK/);
    expect(() => s.prepare(`INSERT INTO classifier_setting (id, enabled, updated_by, updated_at) VALUES (2, 1, 'a', 1)`).run()).toThrow(/CHECK/);
    expect(() => s.prepare(`INSERT INTO classifier_rule (pattern, action, created_by, created_at) VALUES ('x', 'maybe', 'a', 1)`).run()).toThrow(/CHECK/);
  });
});

describe("qq-mentions.ts edge cases", () => {
  test("cold-cache qqDisplayNameFromLog, inbound mention variants, and outbound code-fence/backtick/edge parsing", () => {
    const dir = makeTempDir();
    const db = openDb(join(dir, "qqm.db"));
    cleanups.push(() => {
      db.$client.close();
    });
    const log = new MessageLog(db);

    const OPENID = "AABBCCDDEEFF00112233445566778899";
    const SELF_NAMED = "11111111111111111111111111111111";
    expect(qqDisplayNameFromLog(OPENID, log)).toBeNull();

    const insert = (id: string, name: string) =>
      log.insertInbound({
        kind: "message",
        threadId: "qq:group/G1",
        channelId: "qq:group/G1",
        messageId: id,
        payload: {
          kind: "message",
          id,
          platform: "qq",
          channel: { id: "qq:group/G1", isDM: false },
          thread: "qq:group/G1",
          sender: { id: `qq:${id}`, name, role: "member", isBot: false },
          time: "2026-12-24T12:00:00+08:00",
          text: "hi",
          mentionsBot: false,
          edited: false,
          attachments: [],
          trigger: true,
        },
        createdAt: Date.now(),
        quoteId: null,
      });

    insert(OPENID, "小赵");
    insert(SELF_NAMED, SELF_NAMED);
    expect(qqDisplayNameFromLog(OPENID, log)).toBe("小赵");
    expect(qqDisplayNameFromLog(SELF_NAMED, log)).toBeNull();

    const lookup = {
      nameOf: (id: string) => (id === "CUSTOM_USER" ? "自定义" : qqDisplayNameFromLog(id, log)),
      has: (id: string) => id === "CUSTOM_USER" || log.lastSender(`qq:${id}`) !== undefined,
    };

    // Inbound fast path (no '<') and all tag variants
    expect(expandQQInboundMentions("no tags here", {} as never, "bearbot", lookup)).toBe("no tags here");
    expect(
      expandQQInboundMentions(
        `<qqbot-at-everyone /> <@!everyone> <qqbot-at-user id='${OPENID}' /> <qqbot-at-user id="   " /> <@!CUSTOM_USER>`,
        { mentions: [{ user_openid: "CUSTOM_USER", nick: "小自" }] } as never,
        "bearbot",
        lookup,
      ),
    ).toBe(`@全体成员 @全体成员 @小赵<${OPENID}> <qqbot-at-user id="   " /> @小自<CUSTOM_USER>`);

    // Outbound fast path (no '@' and no '<')
    expect(formatQQOutboundMentions("plain text", "markdown", lookup)).toBe("plain text");

    // Outbound protects tilde fences, multi-backtick spans, unclosed backticks, emails, and empty tags
    const input = [
      `外层 @${OPENID} <@!${OPENID}> <qqbot-at-user id='${OPENID}' /> @CUSTOM_USER <qqbot-at-user id="  " />`,
      `双反引号 \`\`@${OPENID}\`\` 未闭合 \`@${OPENID}`,
      `邮箱 a@${OPENID}.org`,
      "~~~md",
      `围栏内 @${OPENID}`,
      "~~~~",
      `围栏后 @${OPENID}`,
    ].join("\n");

    const md = formatQQOutboundMentions(input, "markdown", lookup);
    const tag = `<qqbot-at-user id="${OPENID}" />`;
    expect(md).toBe(
      [
        `外层 ${tag} ${tag} ${tag} <qqbot-at-user id="CUSTOM_USER" /> <qqbot-at-user id="  " />`,
        `双反引号 \`\`@${OPENID}\`\` 未闭合 \`${tag}`,
        `邮箱 a@${OPENID}.org`,
        "~~~md",
        `围栏内 @${OPENID}`,
        "~~~~",
        `围栏后 ${tag}`,
      ].join("\n"),
    );

    const plain = formatQQOutboundMentions(`通知 @CUSTOM_USER 和 <@!${OPENID}>`, "plain", lookup);
    expect(plain).toBe("通知 @自定义 和 @小赵");
  });
});

describe("ConsoleAdapter edge cases", () => {
  test(":file quotes, spaces, empty path, directory rejection, CRLF, and EOF trailing partial/continuation lines", async () => {
    const { env, gw } = await start();
    track(await connectDaemon(env));
    const { peer } = await connectBridge(env);
    track(peer);

    mkdirSync(join(env.workspace, "dir with space"));
    writeFileSync(join(env.workspace, "dir with space", "a b.txt"), "spaced-1");
    writeFileSync(join(env.workspace, "dir with space", "c d.txt"), "spaced-2");

    // Double-quoted and single-quoted paths with spaces
    gw.type(':file "dir with space/a b.txt" 双引号文字');
    const m1 = await peer.waitMessage((m) => m.text === "双引号文字");
    expect(m1.attachments[0]).toMatchObject({ name: "a b.txt", size: 8 });

    gw.type(":file 'dir with space/c d.txt' 单引号文字");
    const m2 = await peer.waitMessage((m) => m.text === "单引号文字");
    expect(m2.attachments[0]).toMatchObject({ name: "c d.txt", size: 8 });

    // Empty path / usage error and directory rejection
    gw.type(':file ""');
    await gw.waitConsole(/用法：:file <路径> \[文字\]/);
    gw.type(':file "dir with space"');
    await gw.waitConsole(/不是普通文件：.*dir with space/);

    // CRLF line ending + trailing continuation flushed cleanly on EOF without trailing newline
    gw.consoleIn.write("crlf-line\r\n");
    await peer.waitMessage((m) => m.text === "crlf-line");

    gw.consoleIn.write("cont-1\\\ncont-2\\");
    gw.endInput();
    await peer.waitMessage((m) => m.text === "cont-1\ncont-2");
  });

  test("ConsoleAdapter direct interface guards (handleWebhook, fetchThread, decodeThreadId, fetchMessages, renderFormatted)", async () => {
    const dir = makeTempDir();
    const adapter = new ConsoleAdapter({
      inputFd: 0,
      outputFd: 1,
      filesDir: join(dir, "files"),
      workspaceDir: dir,
      userName: "bearbot",
      logger: createLogger("silent"),
    });
    expect(() => adapter.handleWebhook(new Request("http://127.0.0.1"))).toThrow(NotImplementedError);
    await expect(adapter.fetchThread()).rejects.toBeInstanceOf(NotImplementedError);
    expect(adapter.encodeThreadId({})).toBe(CONSOLE_CHANNEL);
    expect(adapter.decodeThreadId(CONSOLE_CHANNEL)).toEqual({});
    expect(() => adapter.decodeThreadId("telegram:1")).toThrow(/not a console thread id/);
    expect(() => adapter.channelIdFromThreadId("telegram:1")).toThrow(/not a console thread id/);
    expect(await adapter.fetchMessages(CONSOLE_CHANNEL)).toEqual({ messages: [] });
    expect(adapter.renderFormatted(parseMarkdown("**bold**")).trim()).toBe("**bold**");
  });
});
