import { describe, expect, it } from "vitest";
import { parseBearbotTurn, parseSessionEvents } from "../src/components/session/parseSession";

describe("parseSessionEvents speed metrics", () => {
  it("matches bearbot-telemetry:timing to an assistant message and computes TTFT and decode TPS", () => {
    const parsed = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: "hello", timestamp: 1000 } },
      {
        id: "t1",
        type: "custom",
        customType: "bearbot-telemetry:timing",
        data: { messageTimestamp: 2000, ttftMs: 1000 },
      },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet",
          timestamp: 2000,
          durationMs: 5000,
          usage: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: { total: 0.01 } },
          content: [{ type: "text", text: "world" }],
        },
      },
    ]);

    const visible = parsed.items.filter((it) => it.kind !== "internal");
    expect(visible.map((it) => it.kind)).toEqual(["user", "assistant"]);

    const timingInternal = parsed.items.find((it) => it.kind === "internal");
    expect(timingInternal).toMatchObject({ kind: "internal", entryType: "custom · bearbot-telemetry:timing" });

    const assistant = visible[1];
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind !== "assistant") return;
    expect(assistant.speed).toBeDefined();
    expect(assistant.speed?.ttftMs).toBe(1000);
    expect(assistant.speed?.firstTtftMs).toBe(1000);
    expect(assistant.speed?.tpsKind).toBe("decode");
    expect(assistant.speed?.decodeMs).toBe(4000);
    expect(assistant.speed?.tps).toBeCloseTo(50, 5);
    expect(assistant.speed?.overallTps).toBeCloseTo(40, 5);
    expect(assistant.speed?.calls).toHaveLength(1);
  });

  it("computes overall TPS for historical assistant messages without timing entries", () => {
    const parsed = parseSessionEvents([
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 2000,
          durationMs: 4000,
          usage: { input: 50, output: 120, totalTokens: 170 },
          content: [{ type: "text", text: "legacy reply" }],
        },
      },
    ]);

    const assistant = parsed.items[0];
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind !== "assistant") return;
    expect(assistant.speed?.ttftMs).toBeUndefined();
    expect(assistant.speed?.tpsKind).toBe("overall");
    expect(assistant.speed?.tps).toBeCloseTo(30, 5);
    expect(assistant.speed?.overallTps).toBeCloseTo(30, 5);
  });

  it("avoids division by zero when TTFT equals duration or only 1 token was produced", () => {
    const parsed = parseSessionEvents([
      {
        id: "t1",
        type: "custom",
        customType: "bearbot-telemetry:timing",
        data: { messageTimestamp: 3000, ttftMs: 1200 },
      },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 3000,
          durationMs: 1000,
          usage: { input: 10, output: 1, totalTokens: 11 },
          content: [{ type: "text", text: "ok" }],
        },
      },
    ]);

    const assistant = parsed.items.find((it) => it.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (!assistant || assistant.kind !== "assistant") return;
    expect(assistant.speed?.ttftMs).toBe(1000);
    expect(assistant.speed?.tpsKind).toBe("overall");
    expect(assistant.speed?.tps).toBeCloseTo(1, 5);
  });

  it("aggregates TTFT and weighted decode TPS across merged multi-call tool turns", () => {
    const parsed = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: "check repo", timestamp: 1000 } },
      {
        id: "t1",
        type: "custom",
        customType: "bearbot-telemetry:timing",
        data: { messageTimestamp: 2000, ttftMs: 1000 },
      },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 2000,
          durationMs: 3000,
          stopReason: "toolUse",
          usage: { input: 100, output: 100, totalTokens: 200 },
          content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }],
        },
      },
      {
        id: "r1",
        type: "message",
        message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", durationMs: 10000, content: "ok" },
      },
      {
        id: "t2",
        type: "custom",
        customType: "bearbot-telemetry:timing",
        data: { messageTimestamp: 15000, ttftMs: 500 },
      },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 15000,
          durationMs: 5000,
          stopReason: "stop",
          usage: { input: 200, output: 300, totalTokens: 500 },
          content: [{ type: "text", text: "done" }],
        },
      },
    ]);

    const assistant = parsed.items.find((it) => it.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (!assistant || assistant.kind !== "assistant") return;
    expect(assistant.durationMs).toBe(8000);
    expect(assistant.speed?.ttftMs).toBe(750);
    expect(assistant.speed?.firstTtftMs).toBe(1000);
    expect(assistant.speed?.tpsKind).toBe("decode");
    expect(assistant.speed?.decodeMs).toBe(6500);
    expect(assistant.speed?.tps).toBeCloseTo(400 / 6.5, 5);
    expect(assistant.speed?.overallTps).toBeCloseTo(50, 5);
    expect(assistant.speed?.calls).toHaveLength(2);
    expect(assistant.speed?.calls[0].tps).toBeCloseTo(50, 5);
    expect(assistant.speed?.calls[1].tps).toBeCloseTo(300 / 4.5, 5);
  });

  it("uses overall TPS when only a subset of merged calls has TTFT", () => {
    const parsed = parseSessionEvents([
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 2000,
          durationMs: 2000,
          stopReason: "toolUse",
          usage: { input: 50, output: 100, totalTokens: 150 },
          content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: {} }],
        },
      },
      {
        id: "r1",
        type: "message",
        message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", durationMs: 500, content: "ok" },
      },
      {
        id: "t2",
        type: "custom",
        customType: "bearbot-telemetry:timing",
        data: { messageTimestamp: 5000, ttftMs: 400 },
      },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 5000,
          durationMs: 3000,
          stopReason: "stop",
          usage: { input: 100, output: 150, totalTokens: 250 },
          content: [{ type: "text", text: "done" }],
        },
      },
    ]);

    const assistant = parsed.items.find((it) => it.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (!assistant || assistant.kind !== "assistant") return;
    expect(assistant.speed?.ttftMs).toBe(400);
    expect(assistant.speed?.tpsKind).toBe("overall");
    expect(assistant.speed?.tps).toBeCloseTo(250 / 5, 5);
  });

  it("omits TPS when output tokens are zero while preserving TTFT if available", () => {
    const parsed = parseSessionEvents([
      {
        id: "t1",
        type: "custom",
        customType: "bearbot-telemetry:timing",
        data: { messageTimestamp: 4000, ttftMs: 600 },
      },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 4000,
          durationMs: 1200,
          stopReason: "aborted",
          usage: { input: 50, output: 0, totalTokens: 50 },
          content: [],
        },
      },
      { id: "u2", type: "message", message: { role: "user", content: "retry", timestamp: 6000 } },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          timestamp: 7000,
          durationMs: 500,
          stopReason: "error",
          errorMessage: "upstream failed",
          usage: { input: 0, output: 0, totalTokens: 0 },
          content: [],
        },
      },
    ]);

    const assistants = parsed.items.filter((it): it is Extract<typeof it, { kind: "assistant" }> => it.kind === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0].speed?.ttftMs).toBe(600);
    expect(assistants[0].speed?.tps).toBeUndefined();
    expect(assistants[1].speed).toBeUndefined();
  });
});

describe("parseBearbotTurn XML parsing", () => {
  it("returns null for non-turn text and parses full IM turn structure with entity unescaping", () => {
    expect(parseBearbotTurn("hello world")).toBeNull();
    expect(parseBearbotTurn("<bearbot-turn>incomplete")).toBeNull();

    const xml = [
      `<bearbot-turn role="admin" origin="qq:group/123" kind="mention" extension="bearbot-im">`,
      `<channel id="qq:group/123" platform="qq" name="Dev &amp; Ops" type="group"/>`,
      `<observed>`,
      `  Alice: check &lt;tag&gt;`,
      `  Bob: &quot;ok&quot;`,
      `</observed>`,
      `<context from="summary">prior &amp; context</context>`,
      `<prompt>follow &gt; instructions</prompt>`,
      `<message id="m1" from="Alice" sender-role="admin" time="10:00" mention="true" bot="false" edited="true" command="status" args="--full">`,
      `  <reply-to from="Bob">original &lt;msg&gt;</reply-to>`,
      `  <attachment type="image" name="a.png" path="/tmp/a.png" size="12KB" mime-type="image/png"/>`,
      `  <attachment type="file" name="bad.bin" error="too large"/>`,
      `  hello &amp; welcome`,
      `</message>`,
      `</bearbot-turn>`,
    ].join("\n");

    const parsed = parseBearbotTurn(xml);
    expect(parsed).toEqual({
      role: "admin",
      origin: "qq:group/123",
      kind: "mention",
      extension: "bearbot-im",
      channel: { id: "qq:group/123", platform: "qq", name: "Dev & Ops", type: "group" },
      observedLines: ["Alice: check <tag>", 'Bob: "ok"'],
      contexts: [{ from: "summary", text: "prior & context" }],
      promptText: "follow > instructions",
      messages: [
        {
          id: "m1",
          from: "Alice",
          senderRole: "admin",
          time: "10:00",
          mention: true,
          isBot: false,
          edited: true,
          command: "status",
          args: "--full",
          kind: undefined,
          emoji: undefined,
          replyTo: { from: "Bob", text: "original <msg>" },
          text: "hello & welcome",
          attachments: [
            { type: "image", name: "a.png", path: "/tmp/a.png", size: "12KB", mimeType: "image/png", error: undefined },
            { type: "file", name: "bad.bin", path: undefined, size: undefined, mimeType: undefined, error: "too large" },
          ],
        },
      ],
      systemBody: undefined,
    });
  });

  it("extracts systemBody for system turns and turns without messages/prompt", () => {
    const sys = parseBearbotTurn(`<bearbot-turn role="system">subagent completed &amp; reported</bearbot-turn>`);
    expect(sys?.role).toBe("system");
    expect(sys?.systemBody).toBe("subagent completed & reported");
  });
});

describe("parseSessionEvents entries, edits, bash, summaries, custom messages and tool results", () => {
  it("handles dividers, context_edit replacement and omission, bashExecution, summaries and custom messages", () => {
    const parsed = parseSessionEvents([
      { type: "session", id: "sess-1", cwd: "/workspace", timestamp: 100 },
      { type: "model_change", id: "mc-1", provider: "openai", modelId: "gpt-5", timestamp: 101 },
      { type: "thinking_level_change", id: "tl-1", thinkingLevel: "high", timestamp: 102 },
      { type: "session_info", id: "si-1", name: "维护会话", timestamp: 103 },
      { type: "session_info", id: "si-empty", name: "", timestamp: 104 },
      { id: "u-edit", type: "message", message: { role: "user", content: "old text", timestamp: 110 } },
      { id: "u-drop", type: "message", message: { role: "user", content: "to omit", timestamp: 111 } },
      { id: "ce-1", type: "context_edit", targetId: "u-edit", replacement: { content: "edited text" } },
      { id: "ce-2", type: "context_edit", targetId: "u-drop", replacement: null },
      {
        id: "b1",
        type: "message",
        message: {
          role: "bashExecution",
          command: "ls -la",
          output: "total 4",
          exitCode: 0,
          cancelled: false,
          truncated: true,
          excludeFromContext: true,
          timestamp: 120,
        },
      },
      { id: "c1", type: "compaction", summary: "compacted summary", tokensBefore: 50000, timestamp: 130 },
      { id: "br1", type: "branch_summary", summary: "branch summary", timestamp: 131 },
      {
        id: "cm1",
        type: "custom_message",
        customType: "notice",
        display: true,
        content: [
          { type: "text", text: "custom notice" },
          { type: "image", mimeType: "image/png", data: "AAAA" },
        ],
        timestamp: 140,
      },
      {
        id: "cm2",
        type: "message",
        message: { role: "custom", customType: "hidden", display: false, content: "secret", timestamp: 141 },
      },
      {
        id: "cs2",
        type: "message",
        message: { role: "compactionSummary", summary: "msg compaction", tokensBefore: 1200, timestamp: 142 },
      },
      {
        id: "bs2",
        type: "message",
        message: { role: "branchSummary", summary: "msg branch", timestamp: 143 },
      },
    ]);

    expect(parsed.hasSessionHeader).toBe(true);

    const dividers = parsed.items.filter((i) => i.kind === "divider");
    expect(dividers.map((d) => [d.dividerKind, d.title])).toEqual([
      ["session", "会话开始 · sess-1"],
      ["model", "切换模型为 openai/gpt-5"],
      ["thinking", "思考等级调整为 high"],
      ["info", "会话名称：维护会话"],
    ]);

    const user = parsed.items.find((i) => i.kind === "user");
    expect(user?.kind === "user" && user.rawText).toBe("edited text");

    const omitted = parsed.items.find((i) => i.id === "u-drop");
    expect(omitted).toMatchObject({ kind: "internal", entryType: "message (已从上下文移除)" });

    const bash = parsed.items.find((i) => i.kind === "bash");
    expect(bash).toMatchObject({
      kind: "bash",
      command: "ls -la",
      output: "total 4",
      exitCode: 0,
      cancelled: false,
      truncated: true,
      excludeFromContext: true,
    });

    const summaries = parsed.items.filter((i) => i.kind === "summary");
    expect(summaries).toEqual([
      { id: "c1", kind: "summary", summaryKind: "compaction", timestamp: 130, summary: "compacted summary", tokensBefore: 50000 },
      { id: "br1", kind: "summary", summaryKind: "branch", timestamp: 131, summary: "branch summary" },
      { id: "cs2", kind: "summary", summaryKind: "compaction", timestamp: 142, summary: "msg compaction", tokensBefore: 1200 },
      { id: "bs2", kind: "summary", summaryKind: "branch", timestamp: 143, summary: "msg branch" },
    ]);

    const customs = parsed.items.filter((i) => i.kind === "custom");
    expect(customs).toEqual([
      {
        id: "cm1",
        kind: "custom",
        timestamp: 140,
        customType: "notice",
        text: "custom notice",
        images: [{ mimeType: "image/png", data: "AAAA" }],
        display: true,
      },
      {
        id: "cm2",
        kind: "custom",
        timestamp: 141,
        customType: "hidden",
        text: "secret",
        images: [],
        display: false,
      },
    ]);
  });

  it("attaches nestedCalls and resultImages to tool calls and handles orphan toolResult entries", () => {
    const parsed = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: "run tool" } },
      {
        id: "orphan-first",
        type: "message",
        message: { role: "toolResult", toolCallId: "missing-1", toolName: "read", content: "orphan-1" },
      },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", redacted: true },
            { type: "toolCall", id: "tc-1", name: "subagent_run", arguments: { task: "x" }, argumentsError: "warn" },
          ],
        },
      },
      {
        id: "r1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-1",
          toolName: "subagent_run",
          durationMs: 250,
          isError: false,
          content: [
            { type: "text", text: "done" },
            { type: "image", mimeType: "image/png", data: "iVBORw==" },
          ],
          nestedCalls: {
            calls: [{ id: "n1", name: "bash", status: "ok", durationMs: 40 }],
          },
        },
      },
      {
        id: "orphan-attached",
        type: "message",
        message: { role: "toolResult", toolCallId: "missing-2", toolName: "bash", isError: true, content: "orphan-2" },
      },
    ]);

    const assistants = parsed.items.filter((i): i is Extract<typeof i, { kind: "assistant" }> => i.kind === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0].steps).toEqual([
      {
        kind: "tool",
        toolCallId: "missing-1",
        toolName: "read",
        resultText: "orphan-1",
        resultImages: undefined,
        isError: false,
        durationMs: undefined,
        nestedCalls: undefined,
        done: true,
      },
      { kind: "thinking", text: "", redacted: true },
      {
        kind: "tool",
        toolCallId: "tc-1",
        toolName: "subagent_run",
        args: { task: "x" },
        argsError: "warn",
        resultText: "done",
        resultImages: [{ mimeType: "image/png", data: "iVBORw==" }],
        isError: false,
        durationMs: 250,
        nestedCalls: [{ id: "n1", name: "bash", status: "ok", durationMs: 40 }],
        done: true,
      },
      {
        kind: "tool",
        toolCallId: "missing-2",
        toolName: "bash",
        resultText: "orphan-2",
        resultImages: undefined,
        isError: true,
        durationMs: undefined,
        nestedCalls: undefined,
        done: true,
      },
    ]);
  });
});
