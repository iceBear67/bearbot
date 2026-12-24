import { mkdirSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
  captureTools,
  createTestScope,
  createToolCaller,
  listenServer,
  startExtensionSession,
  waitFor,
} from "../../shared/test-helpers.ts";
import type { ApplyResult, CheckReport, SnapshotResult, StatusInfo } from "../src/agent-client.ts";
import { Bridge, readConfig } from "../src/bridge.ts";
import type { TargetsResult, WireAvatar, WireMessage, WireUserInfo } from "../src/gateway-client.ts";
import { formatCheckReport, registerTools } from "../src/tools.ts";
import { agentEnv, EXTENSION_DIR, wire } from "./helpers.ts";

const scope = createTestScope();
afterEach(() => scope.cleanup());

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function makeCheckReport(overrides: Partial<CheckReport> = {}): CheckReport {
  return {
    id: "chk-1",
    passed: true,
    location: { passed: true, violations: [], message: "" },
    typecheck: { ran: true, passed: true, errors: [], output: "" },
    trial: { ran: true, passed: true, exitCode: 0, signal: null, timedOut: false, stderr: "", extensionErrors: [], warnings: [] },
    reportPath: "/bearbot/profile/bearbot/checks/chk-1.json",
    ...overrides,
  };
}

describe("formatCheckReport", () => {
  test("covers passed, location violations, typecheck branches, and trial branches", () => {
    const passed = formatCheckReport(makeCheckReport());
    expect(passed).toContain("检查 chk-1：通过");
    expect(passed).toContain("位置检查：通过");
    expect(passed).toContain("类型检查：通过");
    expect(passed).toContain("试运行：通过");
    expect(passed).toContain("报告文件：/bearbot/profile/bearbot/checks/chk-1.json");

    const skipped = formatCheckReport(makeCheckReport({
      id: "chk-loc",
      passed: false,
      location: { passed: false, violations: ["workspace/bad.ts"], message: "发现越界文件" },
      typecheck: { ran: false, passed: false, errors: [], output: "" },
      trial: { ran: false, passed: false, exitCode: null, signal: null, timedOut: false, stderr: "", extensionErrors: [], warnings: [] },
    }));
    expect(skipped).toContain("检查 chk-loc：不通过");
    expect(skipped).toContain("位置检查：不通过。发现越界文件");
    expect(skipped).toContain("  workspace/bad.ts");
    expect(skipped).toContain("类型检查：没有运行");
    expect(skipped).toContain("试运行：没有运行");

    const tcErrors = formatCheckReport(makeCheckReport({
      id: "chk-tc",
      passed: false,
      typecheck: {
        ran: true,
        passed: false,
        errors: [
          { file: "src/a.ts", line: 12, column: 4, code: "TS2322", message: "type mismatch" },
          { file: null, line: null, column: null, code: "TS18003", message: "no inputs" },
        ],
        output: "ignored because errors non-empty",
      },
      trial: {
        ran: true,
        passed: false,
        exitCode: 1,
        signal: "SIGTERM",
        timedOut: true,
        stderr: "fatal crash\n",
        extensionErrors: [{ extensionPath: "ext/foo.ts", event: "session_start", error: "boom" }],
        warnings: ["deprecated hook"],
      },
    }));
    expect(tcErrors).toContain("类型检查：不通过（2 个错误）");
    expect(tcErrors).toContain("  src/a.ts(12,4): TS2322 type mismatch");
    expect(tcErrors).toContain("  TS18003 no inputs");
    expect(tcErrors).toContain("试运行：不通过（退出码 1，信号 SIGTERM，超时）");
    expect(tcErrors).toContain("  extension_error ext/foo.ts session_start：boom");
    expect(tcErrors).toContain("  警告：deprecated hook");
    expect(tcErrors).toContain("  stderr：\nfatal crash");

    const tcRawOutput = formatCheckReport(makeCheckReport({
      id: "chk-raw",
      passed: false,
      typecheck: { ran: true, passed: false, errors: [], output: "raw tsc failure output" },
      trial: { ran: false, passed: false, exitCode: null, signal: null, timedOut: false, stderr: "", extensionErrors: [], warnings: [] },
    }));
    expect(tcRawOutput).toContain("类型检查：不通过（0 个错误）");
    expect(tcRawOutput).toContain("raw tsc failure output");
  });
});

describe("bearbot-im 12 tools end-to-end over real Unix sockets", () => {
  async function setupToolsHarness() {
    const root = scope.tempDir("bbim-tools-e2e-", true);
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(join(workspace, "inbox"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# 记忆\n");
    writeFileSync(join(workspace, "note.txt"), "hello attachment");
    const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    writeFileSync(join(workspace, "inbox", "alice.png"), pngBytes);

    const gatewaySock = join(root, "gateway.sock");
    const agentSock = join(root, "agent.sock");

    const gatewayCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const agentCalls: Array<{ method: string; url: string; body: unknown }> = [];

    const state = {
      historyMessages: [] as WireMessage[],
      userResult: null as WireUserInfo | null,
      avatarResult: null as WireAvatar | null,
      targetsResult: { targets: [] } as TargetsResult,
      logsByKind: { stderr: [] as string[], rpc: [] as string[], exits: [] as string[] },
      checkReport: makeCheckReport(),
      applyResult: { accepted: true, snapshot: "apply/7" } as ApplyResult,
      snapshotResult: { text: "apply/7 initial" } as SnapshotResult,
      statusInfo: {
        state: "running",
        reason: null,
        pid: 4321,
        startedAt: "2026-10-26T14:00:00+08:00",
        restarts: 1,
        crashesInWindow: 0,
        probationUntil: null,
        sessionId: "sess-1",
        runningSnapshot: "apply/6",
        lastGood: "apply/6",
        pendingApply: null,
        incident: null,
        maintenance: null,
      } as StatusInfo,
    };

    const gwSockets = new Set<Socket>();
    const gwServer = createNetServer((conn) => {
      gwSockets.add(conn);
      conn.on("close", () => gwSockets.delete(conn));
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const idx = buf.indexOf("\n");
          if (idx < 0) break;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          gatewayCalls.push({ method: req.method, params: req.params ?? {} });
          const reply = (result: unknown) => conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
          if (req.method === "hello") {
            reply({
              bindings: [
                { channel: "telegram:-100", name: "工作群", platform: "telegram", trigger: "mention", prefix: null, replyMode: "final", interrupt: "queue" },
              ],
              admins: ["telegram:1"],
              classifier: { enabled: true, rules: [{ pattern: "mcp__*", action: "allow" }] },
              self: { telegram: "bearbot" },
            });
          } else if (req.method === "post") {
            reply({ ref: `${String(req.params?.target)}|900` });
          } else if (req.method === "edit" || req.method === "delete" || req.method === "typing" || req.method === "ack") {
            reply({});
          } else if (req.method === "history") {
            reply({ messages: state.historyMessages });
          } else if (req.method === "user") {
            reply({ user: state.userResult });
          } else if (req.method === "avatar") {
            reply({ avatar: state.avatarResult });
          } else if (req.method === "targets") {
            reply(state.targetsResult);
          } else {
            reply({});
          }
        }
      });
    });
    await new Promise<void>((resolveListen) => gwServer.listen(gatewaySock, resolveListen));
    scope.addCleanup(async () => {
      for (const s of gwSockets) s.destroy();
      await new Promise<void>((resolveClose) => gwServer.close(() => resolveClose()));
    });

    const openEventStreams: ServerResponse[] = [];
    const agentServer = createHttpServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/v1/bridge/events") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.flushHeaders();
        openEventStreams.push(res);
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw === "" ? undefined : JSON.parse(raw);
        agentCalls.push({ method: req.method ?? "", url, body });
        const json = (payload: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (url === "/v1/bridge/ready") return json({});
        if (url === "/v1/status") return json(state.statusInfo);
        if (url.startsWith("/v1/logs")) {
          const parsed = new URL(url, "http://localhost");
          const kind = parsed.searchParams.get("kind") as "stderr" | "rpc" | "exits";
          return json({ lines: state.logsByKind[kind] ?? [] });
        }
        if (url === "/v1/check") return json(state.checkReport);
        if (url === "/v1/apply") return json(state.applyResult);
        if (url === "/v1/snapshot") return json(state.snapshotResult);
        res.writeHead(404);
        res.end("{}");
      });
    });
    await listenServer(agentServer, agentSock);
    scope.addCleanup(async () => {
      for (const stream of openEventStreams) if (!stream.writableEnded) stream.end();
      await new Promise<void>((resolveClose) => {
        agentServer.close(() => resolveClose());
        agentServer.closeAllConnections();
      });
    });

    const bridge = new Bridge(
      readConfig(
        agentEnv(root, workspace, {
          BEARBOT_GATEWAY_SOCKET: gatewaySock,
          BEARBOT_AGENT_SOCKET: agentSock,
          BEARBOT_HOLD_WARN_AFTER: "600000",
        }),
        EXTENSION_DIR,
      ),
    );
    scope.addCleanup(() => bridge.close());

    const gen = bridge.attach();
    const tools = new Map<string, ToolDefinition>();
    const { session, errors } = await startExtensionSession({
      cwd: workspace,
      agentDir,
      scope,
      extensionFactories: [
        {
          name: "bearbot-im-tools-test",
          factory: captureTools(tools, (pi) => {
            pi.on("session_start", (_e, ctx) => bridge.onSessionStart(gen, pi, ctx));
            registerTools(pi, bridge);
          }),
        },
      ],
    });
    expect(errors).toEqual([]);
    await waitFor(() => bridge.gateway.connected && agentCalls.some((c) => c.url === "/v1/bridge/ready"), "bridge connected and ready");

    const { callTool } = createToolCaller({ tools, cwd: workspace, session });
    return { workspace, bridge, tools, callTool, gatewayCalls, agentCalls, state, pngBytes };
  }

  test("executes im_send, im_edit, im_delete, im_history, im_user, im_avatar, im_targets", async () => {
    const h = await setupToolsHarness();
    expect([...h.tools.keys()].sort()).toEqual([
      "bearbot_apply",
      "bearbot_check",
      "bearbot_logs",
      "bearbot_snapshot",
      "bearbot_status",
      "im_avatar",
      "im_delete",
      "im_edit",
      "im_history",
      "im_send",
      "im_targets",
      "im_user",
    ]);

    // im_send validation failures
    await expect(h.callTool("im_send", { text: "hi" })).rejects.toThrow("没有发送目标");
    await expect(h.callTool("im_send", { target: "telegram:-100", text: "   " })).rejects.toThrow("text 与 files 不能同时为空");
    await expect(h.callTool("im_send", { target: "telegram:-100", text: "hi", replyTo: "" })).rejects.toThrow("replyTo 不能为空字符串");

    // im_send with text + relative file + replyTo
    const sendRes = await h.callTool("im_send", {
      target: "telegram:-100",
      text: "附上文档",
      files: ["note.txt"],
      replyTo: "orig-42",
    });
    expect(textOf(sendRes)).toBe("已发送到 telegram:-100（ref telegram:-100|900）");
    expect(sendRes.details).toEqual({ ref: "telegram:-100|900" });
    const postCall = h.gatewayCalls.filter((c) => c.method === "post").at(-1)!;
    expect(postCall.params).toEqual({
      target: "telegram:-100",
      markdown: "附上文档",
      files: [{ path: resolve(h.workspace, "note.txt") }],
      replyTo: "orig-42",
    });

    // im_send dropped by outbound middleware
    const unsubDrop = h.bridge.outboundMiddleware.add((_r, _next, ctl) => ctl.drop("合规拦截"), 10, { name: "guard", generation: 1 });
    const droppedRes = await h.callTool("im_send", { target: "telegram:-100", text: "blocked" });
    expect(textOf(droppedRes)).toBe("出站中间件 guard 丢弃了这条消息：合规拦截");
    expect(droppedRes.details).toEqual({ kind: "dropped", by: "guard", reason: "合规拦截" });
    unsubDrop();

    // im_send held by outbound middleware
    const unsubHold = h.bridge.outboundMiddleware.add(() => {}, 10, { name: "approval", generation: 1 });
    const heldRes = await h.callTool("im_send", { target: "telegram:-100", text: "pending" });
    expect(textOf(heldRes)).toBe("消息被出站中间件 approval 扣留，目标 telegram:-100");
    expect(heldRes.details).toEqual({ kind: "held", middleware: "approval", thread: "telegram:-100" });
    unsubHold();

    // im_edit validation & success
    await expect(h.callTool("im_edit", { ref: "telegram:-100|900", text: "   " })).rejects.toThrow("text 不能为空");
    const editRes = await h.callTool("im_edit", { ref: "telegram:-100|900", text: "更新正文" });
    expect(textOf(editRes)).toBe("已编辑消息 telegram:-100|900");
    expect(h.gatewayCalls.filter((c) => c.method === "edit").at(-1)?.params).toEqual({
      ref: "telegram:-100|900",
      markdown: "更新正文",
    });

    // im_delete
    const delRes = await h.callTool("im_delete", { ref: "telegram:-100|900" });
    expect(textOf(delRes)).toBe("已删除消息 telegram:-100|900");
    expect(h.gatewayCalls.filter((c) => c.method === "delete").at(-1)?.params).toEqual({ ref: "telegram:-100|900" });

    // im_history validation, empty, and non-empty (in + out with ref)
    await expect(h.callTool("im_history", {})).rejects.toThrow("没有目标");
    h.state.historyMessages = [];
    const emptyHist = await h.callTool("im_history", { target: "telegram:-100" });
    expect(textOf(emptyHist)).toBe("telegram:-100 没有聊天记录");

    h.state.historyMessages = [
      wire({ seq: [10], id: "m10", text: "hello", thread: "telegram:-100", direction: "in" }),
      wire({ seq: [11], id: "m11", text: "bot reply", thread: "telegram:-100", direction: "out", sender: { id: "telegram:bot", name: "bearbot", role: "member", isBot: true } }),
    ];
    const histRes = await h.callTool("im_history", { target: "telegram:-100", limit: 10, before: "12" });
    const histText = textOf(histRes);
    expect(histText).toContain('<history target="telegram:-100">');
    expect(histText).toContain('direction="in"');
    expect(histText).toContain('direction="out"');
    expect(histText).toContain('ref="telegram:-100|m11"');
    expect(histRes.details).toEqual({ count: 2 });
    expect(h.gatewayCalls.filter((c) => c.method === "history").at(-1)?.params).toEqual({
      target: "telegram:-100",
      limit: 10,
      before: "12",
    });

    // im_user null & found
    h.state.userResult = null;
    expect(textOf(await h.callTool("im_user", { identity: "telegram:404" }))).toBe("查询不到 telegram:404 的资料");
    h.state.userResult = {
      identity: "slack:U1",
      userId: "U1",
      fullName: "Alice <Admin>",
      userName: "alice",
      isBot: false,
      email: "alice@example.com",
      avatarUrl: "https://example.com/a.png",
    };
    const userRes = await h.callTool("im_user", { identity: "slack:U1" });
    expect(textOf(userRes)).toContain('<user identity="slack:U1" user-id="U1">');
    expect(textOf(userRes)).toContain("名字：Alice &lt;Admin&gt;");
    expect(textOf(userRes)).toContain("邮箱：alice@example.com");
    expect(textOf(userRes)).toContain("头像地址：https://example.com/a.png");

    // im_avatar null & image
    h.state.avatarResult = null;
    expect(textOf(await h.callTool("im_avatar", { identity: "telegram:404" }))).toBe("telegram:404 没有头像");
    h.state.avatarResult = { identity: "telegram:123", path: "inbox/alice.png", mimeType: "image/png", size: h.pngBytes.length };
    const avatarRes = await h.callTool("im_avatar", { identity: "telegram:123" });
    expect(textOf(avatarRes)).toBe(`telegram:123 的头像：inbox/alice.png（image/png，${h.pngBytes.length} 字节）`);
    expect(avatarRes.content[1]).toEqual({
      type: "image",
      data: h.pngBytes.toString("base64"),
      mimeType: "image/png",
    });

    // im_targets empty & populated
    h.state.targetsResult = { targets: [] };
    expect(textOf(await h.callTool("im_targets", {}))).toBe("没有已绑定的频道");
    h.state.targetsResult = {
      targets: [
        {
          channel: "telegram:-100",
          name: "工作群",
          platform: "telegram",
          isDM: false,
          threads: [{ thread: "telegram:-100:5", lastActiveAt: "2026-10-26T14:00:00+08:00" }],
        },
        {
          channel: "slack:D1",
          name: null,
          platform: "slack",
          isDM: true,
          threads: [],
        },
      ],
    };
    const targetsRes = await h.callTool("im_targets", {});
    expect(textOf(targetsRes)).toContain("- telegram:-100（工作群，telegram，群）");
    expect(textOf(targetsRes)).toContain("  会话串 telegram:-100:5，最近活动 2026-10-26T14:00:00+08:00");
    expect(textOf(targetsRes)).toContain("- slack:D1（slack，私聊）");
  }, 30_000);

  test("executes bearbot_status, bearbot_logs, bearbot_check, bearbot_apply, bearbot_snapshot", async () => {
    const h = await setupToolsHarness();

    // bearbot_status
    const statusRes = await h.callTool("bearbot_status", {});
    const statusText = textOf(statusRes);
    expect(statusText).toContain("agent 状态：running；PID 4321");
    expect(statusText).toContain("gateway：已连接；bot 用户名 telegram:bearbot");
    expect(statusText).toContain("classifier：开启");
    expect(statusText).toContain("mcp__* allow");

    // bearbot_logs (diagnostics empty/non-empty + stderr/rpc/exits empty/non-empty)
    expect(textOf(await h.callTool("bearbot_logs", { source: "diagnostics" }))).toBe("没有诊断记录");
    h.bridge.diagnostics.warn("test-src", "测试诊断");
    const diagLog = textOf(await h.callTool("bearbot_logs", { source: "diagnostics", n: 5 }));
    expect(diagLog).toContain('"source":"test-src"');
    expect(diagLog).toContain('"message":"测试诊断"');

    expect(textOf(await h.callTool("bearbot_logs", { source: "stderr", n: 20 }))).toBe("（没有内容）");
    h.state.logsByKind.stderr = ["line 1", "line 2"];
    h.state.logsByKind.rpc = ['{"type":"agent_start"}'];
    h.state.logsByKind.exits = ["exit code 0"];
    expect(textOf(await h.callTool("bearbot_logs", { source: "stderr", n: 20 }))).toBe("line 1\nline 2");
    expect(textOf(await h.callTool("bearbot_logs", { source: "rpc", n: 10 }))).toBe('{"type":"agent_start"}');
    expect(textOf(await h.callTool("bearbot_logs", { source: "exits", n: 10 }))).toBe("exit code 0");

    // bearbot_check
    h.state.checkReport = makeCheckReport({ id: "chk-42", passed: true });
    const checkRes = await h.callTool("bearbot_check", {});
    expect(textOf(checkRes)).toContain("检查 chk-42：通过");

    // bearbot_apply: no active turn error
    await expect(h.callTool("bearbot_apply", { summary: "add feature" })).rejects.toThrow("没有进行中的回合");

    // Simulate an active turn via dispatcher state (for bearbot_apply)
    (h.bridge.dispatcher as unknown as { current: unknown }).current = {
      id: "turn-1",
      kind: "message",
      systemKind: null,
      origin: "telegram:-100",
      role: "admin",
      senders: [{ id: "telegram:1", name: "Root", role: "admin", isBot: false }],
      messages: [wire({ sender: { id: "telegram:1", name: "Root", role: "admin", isBot: false } })],
      seqs: [1],
      mainText: "apply it",
      startedAt: "2026-10-26T14:00:00+08:00",
      phase: "running",
      listenersStarted: false,
      replyMode: "final",
      lastAssistant: null,
      lastAssistantReplied: false,
      classifier: null,
      eachChain: Promise.resolve(),
      typingTimer: null,
      typingFailed: false,
      watchdog: null,
      idleTicks: 0,
      channelId: "telegram:-100",
      queueWaitMs: 0,
      sendMs: 0,
    };

    // empty summary error
    await expect(h.callTool("bearbot_apply", { summary: "   " })).rejects.toThrow("summary 不能为空");

    // rejected apply
    h.state.applyResult = {
      accepted: false,
      report: makeCheckReport({
        id: "chk-fail",
        passed: false,
        typecheck: { ran: true, passed: false, errors: [{ file: "a.ts", line: 1, column: 1, code: "TS1", message: "bad" }], output: "" },
      }),
    };
    const rejectedApply = await h.callTool("bearbot_apply", { summary: "bad change" });
    expect(textOf(rejectedApply)).toContain("检查没有通过，改动没有应用");
    expect(textOf(rejectedApply)).toContain("检查 chk-fail：不通过");
    expect(textOf(await h.callTool("bearbot_status", {}))).not.toContain("已安排本轮结束后重启");

    // accepted apply sets restartPending and sends origin + requester
    h.state.applyResult = { accepted: true, snapshot: "apply/9" };
    const acceptedApply = await h.callTool("bearbot_apply", { summary: "good change" });
    expect(textOf(acceptedApply)).toContain("已安排，本轮结束后重启（快照 apply/9）");
    expect(h.agentCalls.filter((c) => c.url === "/v1/apply").at(-1)?.body).toEqual({
      summary: "good change",
      origin: { thread: "telegram:-100", requester: "telegram:1" },
    });
    expect(textOf(await h.callTool("bearbot_status", {}))).toContain("已安排本轮结束后重启");

    // im_send with active turn falls back to turn.origin
    const fallbackSend = await h.callTool("im_send", { text: "uses turn origin" });
    expect(textOf(fallbackSend)).toBe("已发送到 telegram:-100（ref telegram:-100|900）");

    // bearbot_snapshot: list, diff, restore (empty & non-empty)
    h.state.snapshotResult = { text: "apply/9 good change\napply/8 prev" };
    expect(textOf(await h.callTool("bearbot_snapshot", { action: "list" }))).toContain("apply/9 good change");

    h.state.snapshotResult = { text: "diff --git a/x b/x" };
    expect(textOf(await h.callTool("bearbot_snapshot", { action: "diff", ref: "apply/8", ref2: "apply/9" }))).toBe("diff --git a/x b/x");
    expect(h.agentCalls.filter((c) => c.url === "/v1/snapshot").at(-1)?.body).toEqual({
      action: "diff",
      ref: "apply/8",
      ref2: "apply/9",
    });

    h.state.snapshotResult = { text: "无变更", restored: [] };
    const restoreEmpty = await h.callTool("bearbot_snapshot", { action: "restore", ref: "apply/8", paths: [] });
    expect(textOf(restoreEmpty)).toContain("恢复的文件：无");
    expect(textOf(restoreEmpty)).toContain("恢复的改动需要再次调用 bearbot_check 与 bearbot_apply 才会生效");

    h.state.snapshotResult = { text: "已恢复", restored: ["workspace/.pi/extensions/a.ts"] };
    const restoreNonEmpty = await h.callTool("bearbot_snapshot", {
      action: "restore",
      ref: "apply/8",
      paths: ["workspace/.pi/extensions/a.ts"],
    });
    expect(textOf(restoreNonEmpty)).toContain("恢复的文件：workspace/.pi/extensions/a.ts");
  }, 30_000);
});
