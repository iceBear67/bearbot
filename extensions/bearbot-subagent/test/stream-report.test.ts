import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { ThrottledStreamEmitter } from "../src/backend.ts";
import type { SubagentDefinition } from "../src/definitions.ts";
import { SubagentReporter, type SubagentEvent } from "../src/report.ts";
import { subagentSessionDir } from "../src/resume.ts";
import { SubagentRun } from "../src/runner.ts";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const temp = (prefix = "bb-subagent-stream-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check: () => boolean, timeoutMs = 4000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("等待条件超时");
    await sleep(15);
  }
};

describe("ThrottledStreamEmitter", () => {
  test("flushes pending thinking tail before emitting text and does not duplicate on repeated flush", async () => {
    const emitted: Array<{ kind: "thinking" | "text"; text: string }> = [];
    let transformCalls = 0;
    const stream = new ThrottledStreamEmitter(
      (kind, text) => emitted.push({ kind, text }),
      (text) => {
        transformCalls += 1;
        return text;
      },
    );

    stream.thinking("第一段思考");
    stream.thinking("第一段思考补充"); // 在 200ms 节流窗口内，挂起定时器
    stream.text("明白"); // 切换为正文前必须先同步发送未推送的思考尾部
    stream.text("明白，继续执行");
    stream.flush();
    // 模拟 message_end -> tool_execution_start -> tool_execution_end -> message_start 连续 flush
    stream.flush();
    stream.flush();
    stream.resetBuffers();

    // 等待超过思考节流窗口，确认没有迟到的定时器事件
    await sleep(260);

    expect(emitted).toEqual([
      { kind: "thinking", text: "第一段思考" },
      { kind: "thinking", text: "第一段思考补充" },
      { kind: "text", text: "明白" },
      { kind: "text", text: "明白，继续执行" },
    ]);
    expect(transformCalls).toBe(4);
  });

  test("flushes pending text tail before switching back to thinking and allows identical text in a later block", async () => {
    const emitted: Array<{ kind: "thinking" | "text"; text: string }> = [];
    const stream = new ThrottledStreamEmitter((kind, text) => emitted.push({ kind, text }));

    stream.text("A");
    stream.text("AB"); // 在 150ms 节流窗口内挂起
    stream.thinking("二次思考");
    stream.flush();

    // 工具调用后的新区块即使文本相同也应正常发送
    stream.text("AB");
    stream.flush();
    await sleep(200);

    expect(emitted).toEqual([
      { kind: "text", text: "A" },
      { kind: "text", text: "AB" },
      { kind: "thinking", text: "二次思考" },
      { kind: "text", text: "AB" },
    ]);
  });
});

describe("SubagentReporter", () => {
  test("delivers events for a run in strict FIFO order without concurrent overlap and coalesces queued stream updates", async () => {
    const dir = temp("bb-subagent-sock-");
    const socketPath = join(dir, "agent.sock");
    const received: SubagentEvent[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const ev = JSON.parse(Buffer.concat(chunks).toString("utf8")) as SubagentEvent;
        // 给早期事件更大延迟，如果发送方并发发出将会乱序到达
        const delayMs = ev.kind === "started" ? 50 : ev.kind === "thinking" ? 25 : 0;
        setTimeout(() => {
          received.push(ev);
          inFlight -= 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
        }, delayMs);
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const reporter = new SubagentReporter(socketPath, false);
    reporter.publish({ runId: "sa-order", ts: 1, kind: "started", agent: "worker", task: "t" });
    reporter.publish({ runId: "sa-order", ts: 2, kind: "thinking", text: "思1" });
    reporter.publish({ runId: "sa-order", ts: 3, kind: "thinking", text: "思1+2" });
    reporter.publish({ runId: "sa-order", ts: 4, kind: "text", text: "答1" });
    reporter.publish({ runId: "sa-order", ts: 5, kind: "text", text: "答1+2" });
    reporter.publish({ runId: "sa-order", ts: 6, kind: "tool_start", toolCallId: "tc-1", toolName: "bash" });
    reporter.publish({ runId: "sa-order", ts: 7, kind: "tool_end", toolCallId: "tc-1", toolName: "bash" });
    reporter.publish({ runId: "sa-order", ts: 8, kind: "completed", summary: "ok" });

    await waitFor(() => received.some((ev) => ev.kind === "completed"));

    expect(maxInFlight).toBe(1);
    expect(received.map((ev) => `${ev.kind}:${ev.text ?? ev.toolName ?? ""}`)).toEqual([
      "started:",
      "thinking:思1+2",
      "text:答1+2",
      "tool_start:bash",
      "tool_end:bash",
      "completed:",
    ]);
  });
});

describe("piSubagentBackend event stream ordering", () => {
  test("does not duplicate thinking or text across tool execution and second turn", async () => {
    let requests = 0;
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests += 1;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "close",
        });
        const send = (chunk: unknown): void => {
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        };
        const now = Math.floor(Date.now() / 1000);
        if (requests === 1) {
          send({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "第一轮思考前半" }, finish_reason: null }],
          });
          // 紧接着发出思考后半与正文，复现思考节流窗口内切到正文以及随后工具调用的场景
          send({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: { reasoning_content: "和后半" }, finish_reason: null }],
          });
          send({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: { content: "明白" }, finish_reason: null }],
          });
          send({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: { content: "，开始检查。" }, finish_reason: null }],
          });
          send({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "echo_probe", arguments: JSON.stringify({ value: "hi" }) },
                }],
              },
              finish_reason: null,
            }],
          });
          send({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          });
        } else {
          send({
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "第二轮思考" }, finish_reason: null }],
          });
          send({
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: { content: "检查完成。" }, finish_reason: null }],
          });
          send({
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: now,
            model: "stream-test",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          });
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    const root = temp("bb-subagent-pi-stream-");
    const workspace = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const sessionDir = subagentSessionDir(agentDir, workspace);

    const runtime = await ModelRuntime.create({ allowModelNetwork: false });
    runtime.registerProvider("localstream", {
      baseUrl,
      apiKey: "test-key",
      api: "openai-completions",
      models: [{
        id: "stream-test",
        name: "Stream Test",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 4096,
      }],
    });
    await runtime.refresh({ allowNetwork: false });
    const registry = new ModelRegistry(runtime);
    const model = registry.find("localstream", "stream-test");
    if (!model) throw new Error("missing localstream/stream-test model");

    const received: SubagentEvent[] = [];
    const sockPath = join(root, "agent.sock");
    const agentServer: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as SubagentEvent);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => agentServer.listen(sockPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => agentServer.close(() => resolve())));

    const echoTool = {
      name: "echo_probe",
      label: "echo_probe",
      description: "测试工具",
      parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      async execute(_id: string, params: { value?: string }) {
        await sleep(30);
        return { content: [{ type: "text", text: `echo:${params.value ?? ""}` }], details: undefined };
      },
    };
    const def: SubagentDefinition = {
      name: "worker",
      description: "worker",
      systemPrompt: "",
      sourcePath: "",
      tools: ["echo_probe"],
      denyTools: [],
      inheritTools: true,
      agentsMd: false,
      skills: [],
      thinking: "high",
      systemPromptMode: "append",
      inheritProjectContext: false,
      inheritSkills: false,
      defaultContext: "fresh",
      timeoutMs: null,
      transport: "pi",
      acp: null,
    };

    let doneResolve!: () => void;
    const settled = new Promise<void>((resolve) => { doneResolve = resolve; });
    const run = new SubagentRun({
      def,
      task: "测试流式顺序",
      origin: "telegram:1",
      role: "admin",
      deps: {
        cwd: workspace,
        agentDir,
        workspaceDir: workspace,
        sessionDir,
        parentTools: [echoTool] as unknown as ExtensionToolContext["tools"],
        model: model as ExtensionContext["model"],
        modelRegistry: registry as unknown as ExtensionContext["modelRegistry"],
        thinkingLevel: "high",
        parentSessionFile: null,
      },
      reporter: new SubagentReporter(sockPath, false),
      onComplete: () => {},
      onSettled: () => doneResolve(),
      timeoutMs: 15_000,
    });
    run.start(["echo_probe"]);
    await settled;
    await waitFor(() => received.some((ev) => ev.kind === "completed"));

    // 模拟 daemon Store 合并相邻同类事件
    const collapsed: Array<{ kind: string; text?: string; toolName?: string }> = [];
    for (const ev of received) {
      const last = collapsed[collapsed.length - 1];
      if ((ev.kind === "thinking" || ev.kind === "text") && last && last.kind === ev.kind) {
        last.text = ev.text;
      } else {
        collapsed.push({
          kind: ev.kind,
          ...(ev.text !== undefined ? { text: ev.text } : {}),
          ...(ev.toolName !== undefined ? { toolName: ev.toolName } : {}),
        });
      }
    }

    expect(collapsed).toEqual([
      { kind: "started" },
      { kind: "thinking", text: "第一轮思考前半和后半" },
      { kind: "text", text: "明白，开始检查。" },
      { kind: "tool_start", toolName: "echo_probe" },
      { kind: "tool_end", toolName: "echo_probe" },
      { kind: "thinking", text: "第二轮思考" },
      { kind: "text", text: "检查完成。" },
      { kind: "completed" },
    ]);
  });
});
