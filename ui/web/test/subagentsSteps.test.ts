import { describe, expect, it } from "vitest";
import type { SubagentEvent, SubagentRun } from "../src/api/types";
import { compareSeqEvents, formatElapsed } from "../src/hooks/useRunDetailStream";
import {
  applyEvent,
  buildSteps,
  compareEntries,
  formatTimeoutLabel,
  mergeEventList,
  resumableStatus,
} from "../src/pages/SubagentsPage";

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

  it("matches tool_end by name when toolCallId is absent and creates step for orphan tool_end", () => {
    const events: SubagentEvent[] = [
      { runId: "sa-4", ts: 10, kind: "tool_start", toolName: "bash", argsSummary: "ls" },
      { runId: "sa-4", ts: 20, kind: "tool_end", toolName: "bash", resultPreview: "files", durationMs: 10 },
      { runId: "sa-4", ts: 30, kind: "tool_end", toolCallId: "orphan", toolName: "read", resultPreview: "err", isError: true },
    ];
    expect(buildSteps(events)).toEqual([
      {
        kind: "tool",
        toolCallId: "tool-10",
        toolName: "bash",
        argsSummary: "ls",
        resultText: "files",
        isError: undefined,
        durationMs: 10,
        startedAt: 10,
        done: true,
      },
      {
        kind: "tool",
        toolCallId: "orphan",
        toolName: "read",
        resultText: "err",
        isError: true,
        durationMs: undefined,
        startedAt: 30,
        done: true,
      },
    ]);
  });
});

describe("SubagentsPage state reducers and helpers", () => {
  const baseRun = (): SubagentRun => ({
    id: "sa-1",
    agent: "worker",
    task: "initial task",
    origin: "main",
    status: "running",
    provider: "anthropic",
    model: "claude",
    thinkingLevel: "off",
    startedAt: 1000,
    lastEventAt: 1000,
    turns: 0,
    toolCalls: 0,
    totalTokens: 0,
    eventCount: 0,
    events: [],
  });

  it("merges sequenced events in order, replaces duplicate seq, coalesces unsequenced deltas, and caps at 500", () => {
    let list: SubagentEvent[] = [];
    list = mergeEventList(list, { runId: "sa-1", ts: 30, seq: 3, kind: "text", text: "c" });
    list = mergeEventList(list, { runId: "sa-1", ts: 10, seq: 1, kind: "started" });
    list = mergeEventList(list, { runId: "sa-1", ts: 20, seq: 2, kind: "thinking", text: "b" });
    list = mergeEventList(list, { runId: "sa-1", ts: 25, seq: 2, kind: "thinking", text: "b-updated" });
    expect(list.map((e) => [e.seq, e.text])).toEqual([
      [1, undefined],
      [2, "b-updated"],
      [3, "c"],
    ]);

    let unseq: SubagentEvent[] = [];
    unseq = mergeEventList(unseq, { runId: "sa-1", ts: 1, kind: "text", text: "a" });
    unseq = mergeEventList(unseq, { runId: "sa-1", ts: 2, kind: "text", text: "ab" });
    expect(unseq).toHaveLength(1);
    expect(unseq[0].text).toBe("ab");

    let big: SubagentEvent[] = [];
    for (let i = 1; i <= 510; i++) {
      big = mergeEventList(big, { runId: "sa-1", ts: i, seq: i, kind: "text", text: `m-${i}` });
    }
    expect(big).toHaveLength(500);
    expect(big[0].seq).toBe(11);
    expect(big[499].seq).toBe(510);
  });

  it("applies subagent lifecycle events accurately through applyEvent", () => {
    let run = applyEvent(baseRun(), {
      runId: "sa-1",
      ts: 1100,
      seq: 1,
      kind: "started",
      agent: "reviewer",
      task: "review PR",
      workflowId: "wf-1",
      workflowPhase: "audit",
      timeoutMs: 18000000,
    });
    expect(run.agent).toBe("reviewer");
    expect(run.startedAt).toBe(1100);
    expect(run.workflowId).toBe("wf-1");
    expect(run.workflowPhase).toBe("audit");
    expect(run.timeoutMs).toBe(18000000);

    run = applyEvent(run, { runId: "sa-1", ts: 1200, seq: 2, kind: "tool_start", toolName: "bash", toolCalls: 1 });
    expect(run.currentTool).toBe("bash");
    expect(run.toolCalls).toBe(1);

    // Mismatched tool_end does not clear active currentTool
    run = applyEvent(run, { runId: "sa-1", ts: 1250, seq: 3, kind: "tool_end", toolName: "read" });
    expect(run.currentTool).toBe("bash");

    // Matching tool_end clears currentTool
    run = applyEvent(run, { runId: "sa-1", ts: 1300, seq: 4, kind: "tool_end", toolName: "bash" });
    expect(run.currentTool).toBeUndefined();

    run = applyEvent(run, {
      runId: "sa-1",
      ts: 1500,
      seq: 5,
      kind: "failed",
      error: "boom",
      turns: 2,
      totalTokens: 900,
      artifactPath: "/tmp/out.md",
    });
    expect(run).toMatchObject({
      status: "failed",
      endedAt: 1500,
      error: "boom",
      resumable: true,
      turns: 2,
      totalTokens: 900,
      artifactPath: "/tmp/out.md",
    });

    // Resumed clears error/endedAt/summary/resumable and preserves original startedAt
    run = applyEvent(run, { runId: "sa-1", ts: 2000, seq: 6, kind: "resumed", resumeCount: 1 });
    expect(run.status).toBe("running");
    expect(run.startedAt).toBe(1100);
    expect(run.endedAt).toBeUndefined();
    expect(run.error).toBeUndefined();
    expect(run.resumable).toBe(false);
    expect(run.resumeCount).toBe(1);
  });

  it("sorts entries by status and time and formats timeout / resumable / elapsed helpers", () => {
    const entries = [
      { id: "c1", status: "completed", startedAt: 250, lastEventAt: 300 },
      { id: "c2", status: "completed", startedAt: 350, lastEventAt: 380 },
      { id: "r1", status: "running", startedAt: 100, lastEventAt: 150 },
      { id: "f1", status: "failed", startedAt: 200, lastEventAt: 250 },
      { id: "t1", status: "timed_out", startedAt: 500, lastEventAt: 520 },
      { id: "s1", status: "stopped", startedAt: 300, lastEventAt: 320 },
      { id: "r2", status: "running", startedAt: 400, lastEventAt: 450 },
    ];

    expect([...entries].sort((a, b) => compareEntries(a, b, "status", "asc")).map((e) => e.id)).toEqual([
      "r2",
      "r1",
      "c2",
      "c1",
      "t1",
      "s1",
      "f1",
    ]);
    expect([...entries].sort((a, b) => compareEntries(a, b, "status", "desc")).map((e) => e.id)).toEqual([
      "t1",
      "s1",
      "f1",
      "c2",
      "c1",
      "r2",
      "r1",
    ]);
    expect([...entries].sort((a, b) => compareEntries(a, b, "time", "desc")).map((e) => e.id)).toEqual([
      "t1",
      "r2",
      "c2",
      "s1",
      "c1",
      "f1",
      "r1",
    ]);
    expect([...entries].sort((a, b) => compareEntries(a, b, "time", "asc")).map((e) => e.id)).toEqual([
      "r1",
      "f1",
      "c1",
      "s1",
      "c2",
      "r2",
      "t1",
    ]);

    expect(formatTimeoutLabel(5 * 3600000)).toBe("5 小时");
    expect(formatTimeoutLabel(15 * 60000)).toBe("15 分钟");
    expect(formatTimeoutLabel(30 * 1000)).toBe("30 秒");
    expect(formatTimeoutLabel(750)).toBe("750 ms");

    expect(resumableStatus({ status: "running", resumable: false })).toBe(false);
    expect(resumableStatus({ status: "running", resumable: true })).toBe(true);
    expect(resumableStatus({ status: "completed" })).toBe(true);
    expect(resumableStatus({ status: "failed" })).toBe(true);
    expect(resumableStatus({ status: "timed_out" })).toBe(true);
    expect(resumableStatus({ status: "stopped" })).toBe(true);

    expect(compareSeqEvents({ seq: 1, ts: 500, kind: "a" }, { seq: 2, ts: 100, kind: "b" })).toBeLessThan(0);
    expect(compareSeqEvents({ ts: 100, kind: "a" }, { ts: 200, kind: "b" })).toBeLessThan(0);
    expect(formatElapsed({ startedAt: 0 }, 5000)).toBe("—");
    expect(formatElapsed({ startedAt: 1000, endedAt: 3500 }, 9000)).toBe("2.50s");
    expect(formatElapsed({ startedAt: 1000 }, 1500)).toBe("500ms");
  });
});
