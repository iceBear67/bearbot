import { describe, expect, it } from "vitest";
import { parseSessionEvents } from "../src/components/session/parseSession";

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
