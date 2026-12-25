import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildDaemon, buildUI, Daemon, TestRoot, waitFor } from "../../bearbot-im/test/daemon-env.ts";
import { removeTempDirs, tempDir } from "../../bearbot-im/test/helpers.ts";
import {
  createTestScope,
  DISABLED_BUILTIN_EXTENSIONS,
  startJsonHttpServer,
  writeOpenAISse,
} from "../../shared/test-helpers.ts";
import { parseSessionEvents } from "../../../ui/web/src/components/session/parseSession.ts";
import bearbotTelemetry from "../index.ts";

const scope = createTestScope();
let daemonBin = "";
let uiBin = "";

beforeAll(async () => {
  const binDir = tempDir("bb-telemetry-bins-");
  [daemonBin, uiBin] = await Promise.all([buildDaemon(binDir), buildUI(binDir)]);
}, 600_000);

afterAll(removeTempDirs);

const runningDaemons: Daemon[] = [];
const roots: TestRoot[] = [];

afterEach(async () => {
  for (const d of runningDaemons.splice(0)) await d.stop();
  for (const r of roots.splice(0)) r.remove();
  await scope.cleanup();
});

async function pickFreePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function authenticateUI(baseUrl: string, daemon: Daemon): Promise<string> {
  await waitFor(
    "bearbot-ui HTTP server ready",
    30_000,
    async () => {
      try {
        const res = await fetch(`${baseUrl}/ui/api/v1/auth/config`);
        return res.status === 200;
      } catch {
        return false;
      }
    },
  );

  const chRes = await fetch(`${baseUrl}/ui/api/v1/auth/token/challenge`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl, "x-bearbot-ui": "1" },
    body: "{}",
  });
  expect(chRes.status).toBe(200);
  const chCookie = (chRes.headers.get("set-cookie") ?? "").split(";")[0];
  const ch = (await chRes.json()) as { id: string; token: string };

  await daemon.cli("ui", "approve", ch.token);

  const waitRes = await fetch(`${baseUrl}/ui/api/v1/auth/challenges/${ch.id}/wait`, {
    headers: chCookie ? { cookie: chCookie } : {},
  });
  expect(waitRes.status).toBe(200);
  const setCookie = waitRes.headers.get("set-cookie");
  expect(setCookie).toContain("bbui_session=");
  return setCookie!.split(";")[0];
}

interface OverviewPayload {
  telemetry: {
    total: {
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      messages: number;
    };
    recentTurns: Array<{
      threadId: string;
      channelId: string;
      totalMs: number;
      modelMs: number;
      toolMs: number;
      queueWaitMs: number;
      classifierMs: number;
      settleMs: number;
      sendMs: number;
      toolCalls: number;
      status: string;
    }>;
  };
  live: {
    phase: string;
    events: Array<{
      kind: string;
      phase?: string;
      role?: string;
      text?: string;
      provider?: string;
      modelId?: string;
      toolName?: string;
      isError?: boolean;
      resultPreview?: string;
    }>;
  };
}

describe("bearbot-telemetry with real bearbot-im, bearbotd, and bearbot-ui", () => {
  test("resolves ingest.sock after bearbot-im deletes BEARBOT_UI_INGEST_SOCKET, posts thinking/error-tool/turn/usage payloads, and records TTFT", async () => {
    const port = await pickFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = new TestRoot({ ui: { bin: uiBin, port, passkey: false } });
    roots.push(env);

    // Register a workspace extension with a failing tool and an env probe verifying BEARBOT_UI_INGEST_SOCKET cleanup.
    env.writeWorkspaceFile(
      ".pi/extensions/telemetry-probe.ts",
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_e, ctx) => {
    writeFileSync(
      join(ctx.cwd, "env-check.json"),
      JSON.stringify({ uiIngestSocket: process.env.BEARBOT_UI_INGEST_SOCKET ?? null }),
    );
  });
  pi.registerTool({
    name: "fail_tool",
    label: "fail_tool",
    description: "always fails",
    parameters: Type.Object({}),
    async execute() {
      throw new Error("boom tool failure");
    },
  });
}
`,
    );

    let llmStep = 0;
    const llmServer = await startJsonHttpServer(async (_req, res) => {
      llmStep += 1;
      const created = Math.floor(Date.now() / 1000);
      if (llmStep === 1) {
        // Step 1: emit thinking delta + failing tool call
        await new Promise((r) => setTimeout(r, 80));
        writeOpenAISse(res, [
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created,
            model: "local-test",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", reasoning_content: "planning telemetry check" },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created,
            model: "local-test",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_fail_1", type: "function", function: { name: "fail_tool", arguments: "{}" } },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created,
            model: "local-test",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          },
        ]);
        return;
      }

      // Step 2: simulate prefill + decode latency before emitting final answer
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({
        id: "chatcmpl-2",
        object: "chat.completion.chunk",
        created,
        model: "local-test",
        choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
      })}\n\n`);

      await new Promise((r) => setTimeout(r, 80));
      res.write(`data: ${JSON.stringify({
        id: "chatcmpl-2",
        object: "chat.completion.chunk",
        created,
        model: "local-test",
        choices: [{ index: 0, delta: { content: " world!" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }, scope);

    env.writeAgentProfileFile(
      "models.json",
      JSON.stringify({
        providers: {
          localtest: {
            baseUrl: llmServer.baseUrl,
            api: "openai-completions",
            apiKey: "test-key",
            models: [{ id: "local-test", reasoning: true }],
          },
        },
      }),
    );
    env.writeAgentProfileFile(
      "settings.json",
      JSON.stringify({
        quietStartup: true,
        defaultProjectTrust: "never",
        defaultProvider: "localtest",
        defaultModel: "local-test",
      }),
    );

    const d = await Daemon.start(daemonBin, env);
    runningDaemons.push(d);
    await d.waitLine("控制台已连接", 90_000);
    await d.waitRunning(90_000);
    await d.waitReady(1, 60_000);

    const cookie = await authenticateUI(baseUrl, d);

    // getBridge() must have deleted BEARBOT_UI_INGEST_SOCKET before workspace extensions ran
    const envCheck = JSON.parse(readFileSync(join(env.workspace, "env-check.json"), "utf8")) as { uiIngestSocket: string | null };
    expect(envCheck.uiIngestSocket).toBeNull();

    const mark = d.lines.length;
    d.send("say hello");
    await d.waitLine("Hello world!", 60_000, mark);

    let overview!: OverviewPayload;
    await waitFor(
      "bearbot-ui received usage, turn, and idle live telemetry over ingest.sock",
      20_000,
      async () => {
        const res = await fetch(`${baseUrl}/ui/api/v1/overview`, { headers: { cookie } });
        if (res.status !== 200) return false;
        overview = (await res.json()) as OverviewPayload;
        return (
          overview.telemetry.recentTurns.length >= 1
          && overview.telemetry.total.messages >= 2
          && overview.live.phase === "idle"
          && overview.live.events.some((e) => e.kind === "message" && e.role === "assistant" && e.text === "Hello world!")
        );
      },
    );

    const liveEvents = overview.live.events;
    expect(liveEvents.some((e) => e.kind === "thinking" && e.phase === "thinking" && String(e.text).includes("planning telemetry check"))).toBe(true);
    expect(liveEvents.some((e) => e.kind === "tool_start" && e.toolName === "fail_tool")).toBe(true);
    expect(liveEvents.some((e) => e.kind === "tool_end" && e.toolName === "fail_tool" && e.isError === true && String(e.resultPreview).includes("boom tool failure"))).toBe(true);
    expect(liveEvents.some((e) => e.kind === "text_delta" && e.phase === "responding" && String(e.text).includes("Hello"))).toBe(true);
    expect(liveEvents.some((e) => e.kind === "message" && e.role === "assistant" && e.text === "Hello world!" && e.provider === "localtest" && e.modelId === "local-test")).toBe(true);
    expect(liveEvents.some((e) => e.kind === "state" && e.phase === "idle")).toBe(true);

    expect(overview.telemetry.total).toMatchObject({
      inputTokens: 22,
      outputTokens: 28,
      totalTokens: 50,
      messages: 2,
    });

    const turn = overview.telemetry.recentTurns[0];
    expect(turn).toMatchObject({
      threadId: "console:main",
      channelId: "console:main",
      toolCalls: 1,
      status: "completed",
    });
    expect(turn.modelMs).toBeGreaterThanOrEqual(50);
    expect(turn.totalMs).toBeGreaterThanOrEqual(50);

    // Verify bearbot-telemetry:timing entry in the real session JSONL and parseSessionEvents TTFT/decode TPS
    const files = readdirSync(env.sessionDir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(env.sessionDir, files[0]), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const timingEntries = lines.filter(
      (entry) => entry.type === "custom" && entry.customType === "bearbot-telemetry:timing",
    );
    expect(timingEntries.length).toBeGreaterThanOrEqual(2);

    const parsed = parseSessionEvents(lines);
    const finalAssistant = [...parsed.items].reverse().find((it) => it.kind === "assistant");
    expect(finalAssistant?.kind).toBe("assistant");
    if (!finalAssistant || finalAssistant.kind !== "assistant") return;

    expect(finalAssistant.durationMs).toBeGreaterThanOrEqual(120);
    expect(finalAssistant.speed).toBeDefined();
    expect(finalAssistant.speed?.ttftMs).toBeGreaterThanOrEqual(50);
    expect(finalAssistant.speed?.ttftMs).toBeLessThanOrEqual(finalAssistant.durationMs!);
    expect(finalAssistant.speed?.tpsKind).toBe("decode");
    expect(finalAssistant.speed?.tps).toBeGreaterThan(0);
    expect(finalAssistant.speed?.overallTps).toBeGreaterThan(0);
    expect(finalAssistant.speed!.tps!).toBeGreaterThan(finalAssistant.speed!.overallTps!);
  }, 180_000);

  test("disable gates skip registration when ingest socket is missing or BEARBOT_TRIAL=1", async () => {
    const dir = scope.tempDir("bb-tel-gates-", true);
    const agentDir = join(dir, "agent");
    mkdirSync(agentDir, { recursive: true });

    const cases: Array<Record<string, string | undefined>> = [
      { BEARBOT_UI_INGEST_SOCKET: undefined, BEARBOT_TRIAL: undefined },
      { BEARBOT_UI_INGEST_SOCKET: join(dir, "ingest.sock"), BEARBOT_TRIAL: "1" },
    ];

    for (const env of cases) {
      scope.setEnvs(env);
      const loader = new DefaultResourceLoader({
        cwd: dir,
        agentDir,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        disabledBuiltinExtensions: DISABLED_BUILTIN_EXTENSIONS,
        extensionFactories: [{ name: "bearbot-telemetry", factory: bearbotTelemetry }],
      });
      await loader.reload();
      const { session } = await createAgentSession({
        cwd: dir,
        agentDir,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(dir),
      });
      await session.bindExtensions({});
      expect(session.extensionRunner.hasHandlers("session_start")).toBe(false);
      expect(session.extensionRunner.hasHandlers("agent_start")).toBe(false);
      expect(session.extensionRunner.hasHandlers("message_end")).toBe(false);
      session.dispose();
    }
  }, 20_000);
});
