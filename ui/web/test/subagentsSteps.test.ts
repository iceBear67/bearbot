import { describe, expect, it } from "vitest";
import type { SubagentEvent } from "../src/api/types";
import { buildSteps } from "../src/pages/SubagentsPage";

describe("SubagentsPage buildSteps", () => {
  it("preserves separate thinking and text blocks across resumed runs and tool calls", () => {
    const events: SubagentEvent[] = [
      { runId: "sa-1", ts: 100, seq: 1, kind: "started" },
      { runId: "sa-1", ts: 110, seq: 2, kind: "thinking", text: "第一段思考" },
      { runId: "sa-1", ts: 120, seq: 3, kind: "text", text: "第一段回复" },
      { runId: "sa-1", ts: 130, seq: 4, kind: "stopped", error: "中断" },
      { runId: "sa-1", ts: 140, seq: 5, kind: "resumed" },
      { runId: "sa-1", ts: 150, seq: 6, kind: "text", text: "恢复后的回复" },
      { runId: "sa-1", ts: 160, seq: 7, kind: "tool_start", toolCallId: "tc-1", toolName: "bash", argsSummary: '{"command":"ls"}' },
      { runId: "sa-1", ts: 170, seq: 8, kind: "tool_end", toolCallId: "tc-1", toolName: "bash", resultPreview: "ok", durationMs: 10, isError: false },
      { runId: "sa-1", ts: 180, seq: 9, kind: "thinking", text: "第二段思考" },
      { runId: "sa-1", ts: 190, seq: 10, kind: "text", text: "最终结果" },
    ];

    const steps = buildSteps(events);
    expect(steps).toEqual([
      { kind: "thinking", text: "第一段思考" },
      { kind: "text", text: "第一段回复" },
      { kind: "text", text: "恢复后的回复" },
      {
        kind: "tool",
        toolCallId: "tc-1",
        toolName: "bash",
        argsSummary: '{"command":"ls"}',
        resultText: "ok",
        isError: false,
        durationMs: 10,
        startedAt: 160,
        done: true,
      },
      { kind: "thinking", text: "第二段思考" },
      { kind: "text", text: "最终结果" },
    ]);
  });

  it("merges consecutive unsequenced streaming events but separates blocks around lifecycle events", () => {
    const events: SubagentEvent[] = [
      { runId: "sa-2", ts: 100, kind: "thinking", text: "思" },
      { runId: "sa-2", ts: 110, kind: "thinking", text: "思考完成" },
      { runId: "sa-2", ts: 120, kind: "stopped" },
      { runId: "sa-2", ts: 130, kind: "resumed" },
      { runId: "sa-2", ts: 140, kind: "thinking", text: "恢复后的思考" },
    ];

    expect(buildSteps(events)).toEqual([
      { kind: "thinking", text: "思考完成" },
      { kind: "thinking", text: "恢复后的思考" },
    ]);
  });

  it("separates blocks when resuming a completed run", () => {
    const events: SubagentEvent[] = [
      { runId: "sa-3", ts: 100, seq: 1, kind: "started" },
      { runId: "sa-3", ts: 110, seq: 2, kind: "text", text: "首次完成输出" },
      { runId: "sa-3", ts: 120, seq: 3, kind: "completed", summary: "首次完成输出", resumable: true },
      { runId: "sa-3", ts: 130, seq: 4, kind: "resumed", resumeCount: 1 },
      { runId: "sa-3", ts: 140, seq: 5, kind: "text", text: "基于原上下文的续跑输出" },
      { runId: "sa-3", ts: 150, seq: 6, kind: "completed", summary: "基于原上下文的续跑输出", resumable: true },
    ];

    expect(buildSteps(events)).toEqual([
      { kind: "text", text: "首次完成输出" },
      { kind: "text", text: "基于原上下文的续跑输出" },
    ]);
  });
});
