import { createServer as createHttpServer, type Server } from "node:http";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  agentEnv,
  removeTempDirs,
  RpcProcess,
  tempDir,
  TEST_DIR as IM_TEST_DIR,
} from "../../bearbot-im/test/helpers.ts";
import { parseSessionEvents } from "../../../ui/web/src/components/session/parseSession.ts";

const TELEMETRY_EXTENSION_DIR = resolve(IM_TEST_DIR, "..", "..", "bearbot-telemetry");

afterAll(removeTempDirs);

const runningProcs: RpcProcess[] = [];
const runningServers: Server[] = [];

afterEach(async () => {
  for (const proc of runningProcs.splice(0)) await proc.stop();
  for (const srv of runningServers.splice(0)) {
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }
});

function listenServer(server: Server, target: string | number): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    if (typeof target === "string") {
      server.listen(target, () => resolveListen());
    } else {
      server.listen(target, "127.0.0.1", () => resolveListen());
    }
  });
}

describe("bearbot-telemetry TTFT capture in real pi", () => {
  test("persists bearbot-telemetry:timing entry in session JSONL and parses into TTFT and decode TPS", async () => {
    const root = tempDir("bb-telemetry-ttft-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(root, "home"), { recursive: true });

    const agentSock = join(root, "agent.sock");
    const sockServer = createHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await listenServer(sockServer, agentSock);
    runningServers.push(sockServer);

    const llmServer = createHttpServer((req, res) => {
      req.resume();
      req.on("end", async () => {
        // Simulate prefill latency before emitting the first token chunk.
        await new Promise((r) => setTimeout(r, 80));
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const chunk1 = {
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "local-test",
          choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);

        await new Promise((r) => setTimeout(r, 80));
        const chunk2 = {
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "local-test",
          choices: [{ index: 0, delta: { content: " world!" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 },
        };
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await listenServer(llmServer, 0);
    runningServers.push(llmServer);
    const addr = llmServer.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected llmServer address");

    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          localtest: {
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            api: "openai-completions",
            apiKey: "test-key",
            models: [{ id: "local-test" }],
          },
        },
      }),
    );
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        quietStartup: true,
        defaultProjectTrust: "never",
        defaultProvider: "localtest",
        defaultModel: "local-test",
      }),
    );

    const env = agentEnv(root, workspace, {
      BEARBOT_AGENT_SOCKET: agentSock,
    });
    const proc = new RpcProcess(
      [
        "--session-id",
        "telemetry-ttft-test",
        "--session-dir",
        sessionDir,
        "--tools",
        "+grep,+find,+ls",
        "-e",
        TELEMETRY_EXTENSION_DIR,
      ],
      { cwd: workspace, env },
    );
    runningProcs.push(proc);

    const state = await proc.request("boot", { type: "get_state" });
    expect(state.success).toBe(true);

    const promptRes = await proc.request("ask", { type: "prompt", message: "say hello" });
    expect(promptRes.success).toBe(true);

    await proc.waitFor(
      () => proc.records.find((r) => r.type === "agent_end"),
      "agent_end 事件",
      30_000,
    );
    expect(proc.records.some((r) => r.type === "extension_error")).toBe(false);

    const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(sessionDir, files[0]), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const timingEntry = lines.find(
      (entry) => entry.type === "custom" && entry.customType === "bearbot-telemetry:timing",
    );
    expect(timingEntry).toBeDefined();

    const parsed = parseSessionEvents(lines);
    const assistant = parsed.items.find((it) => it.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (!assistant || assistant.kind !== "assistant") return;

    expect(assistant.durationMs).toBeGreaterThanOrEqual(120);
    expect(assistant.speed).toBeDefined();
    expect(assistant.speed?.ttftMs).toBeGreaterThanOrEqual(50);
    expect(assistant.speed?.ttftMs).toBeLessThanOrEqual(assistant.durationMs!);
    expect(assistant.speed?.tpsKind).toBe("decode");
    expect(assistant.speed?.tps).toBeGreaterThan(0);
    expect(assistant.speed?.overallTps).toBeGreaterThan(0);
    expect(assistant.speed!.tps!).toBeGreaterThan(assistant.speed!.overallTps!);
  });
});
