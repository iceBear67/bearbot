import { describe, expect, it } from "vitest";
import type { LiveEvent, LiveSnapshot } from "../src/api/types";
import { applyLiveEvent, buildStreamingItems } from "../src/components/session/liveState";
import { parseSessionEvents } from "../src/components/session/parseSession";

function runEvents(events: LiveEvent[]): LiveSnapshot {
  let snap: LiveSnapshot | null = null;
  for (const ev of events) {
    snap = applyLiveEvent(snap, ev);
  }
  if (!snap) throw new Error("empty events");
  return snap;
}

describe("liveState", () => {
  it("merges persisted multi-step assistant progress with live turnTools without duplicating tools or thinking", () => {
    const userRaw = `<bearbot-turn role="admin" origin="qq:group/429149C6221E1F3210265E65924E28A7" kind="mention">\n<channel id="qq:group/429149C6221E1F3210265E65924E28A7" platform="qq" name="水群贝尔" type="group"/>\n<message id="m-1" from="糯米好粘" time="23:32:06">bb 你可以清理掉残留的 bearbot 仓库检出了</message>\n</bearbot-turn>`;

    const persisted = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: userRaw, timestamp: 1000 } },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Step 1 thinking" },
            { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls -la" } },
          ],
        },
      },
      { id: "r1", type: "message", message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", durationMs: 151, content: "ok1" } },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Step 2 thinking" },
            { type: "toolCall", id: "call_2", name: "bash", arguments: { command: "git status" } },
          ],
        },
      },
      { id: "r2", type: "message", message: { role: "toolResult", toolCallId: "call_2", toolName: "bash", durationMs: 5430, content: "ok2" } },
      {
        id: "a3",
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Step 3 thinking" },
            { type: "toolCall", id: "call_3", name: "bash", arguments: { command: "git fetch" } },
          ],
        },
      },
    ]);

    const live = runEvents([
      { ts: 1000, kind: "message", role: "user", text: userRaw },
      { ts: 1100, kind: "thinking", text: "Step 1 thinking" },
      { ts: 1200, kind: "message", role: "assistant", text: "" },
      { ts: 1210, kind: "tool_start", toolCallId: "call_1", toolName: "bash", argsSummary: '{"command":"ls -la"}' },
      { ts: 1361, kind: "tool_end", toolCallId: "call_1", toolName: "bash", durationMs: 151, isError: false, resultPreview: "ok1" },
      { ts: 1400, kind: "state", phase: "thinking" },
      { ts: 1500, kind: "thinking", text: "Step 2 thinking" },
      { ts: 1600, kind: "message", role: "assistant", text: "" },
      { ts: 1610, kind: "tool_start", toolCallId: "call_2", toolName: "bash", argsSummary: '{"command":"git status"}' },
      { ts: 7040, kind: "tool_end", toolCallId: "call_2", toolName: "bash", durationMs: 5430, isError: false, resultPreview: "ok2" },
      { ts: 7100, kind: "state", phase: "thinking" },
      { ts: 7200, kind: "thinking", text: "Step 3 thinking" },
      { ts: 7300, kind: "message", role: "assistant", text: "" },
      { ts: 7310, kind: "tool_start", toolCallId: "call_3", toolName: "bash", argsSummary: '{"command":"git fetch"}' },
      { ts: 9200, kind: "tool_end", toolCallId: "call_3", toolName: "bash", durationMs: 1890, isError: false, resultPreview: "fetched" },
      { ts: 9250, kind: "state", phase: "thinking" },
      { ts: 9400, kind: "thinking", text: "Local commit is ancestor of remote. Safe to delete." },
      { ts: 9500, kind: "message", role: "assistant", text: "" },
      { ts: 9510, kind: "tool_start", toolCallId: "call_4", toolName: "bash", argsSummary: '{"command":"rm -rf repos/bearbot"}' },
    ]);

    const res = buildStreamingItems(live, persisted.items, "live");
    expect(res.isLiveActive).toBe(true);
    expect(res.streamingUserItem).toBeNull();
    // Persisted assistant item was promoted into streamingAssistantItem, leaving only the user item in items.
    expect(res.items.map((it) => it.kind)).toEqual(["user"]);
    expect(res.streamingAssistantItem).not.toBeNull();

    const steps = res.streamingAssistantItem!.steps;
    expect(steps.map((s) => (s.kind === "tool" ? `tool:${s.toolCallId}:${s.done}` : `${s.kind}:${s.text}`))).toEqual([
      "thinking:Step 1 thinking",
      "tool:call_1:true",
      "thinking:Step 2 thinking",
      "tool:call_2:true",
      "thinking:Step 3 thinking",
      "tool:call_3:true",
      "thinking:Local commit is ancestor of remote. Safe to delete.",
      "tool:call_4:false",
    ]);

    // Tool 3 was upgraded in-place from live tool_end while JSONL hadn't synced toolResult 3 yet.
    const tool3 = steps[5];
    expect(tool3.kind === "tool" && tool3.durationMs).toBe(1890);
    expect(tool3.kind === "tool" && tool3.resultText).toBe("fetched");
  });

  it("does not duplicate thinking or running tool after assistant #4 is persisted and during TTFB before step #5", () => {
    const persisted = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: "clean repo" } },
      {
        id: "a4",
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Short." },
            { type: "toolCall", id: "call_4", name: "bash", arguments: { command: "rm -rf repos/bearbot" } },
          ],
        },
      },
    ]);

    const runningLive = runEvents([
      { ts: 100, kind: "message", role: "user", text: "clean repo" },
      { ts: 200, kind: "thinking", text: "Sho" },
      { ts: 300, kind: "message", role: "assistant", text: "" },
      { ts: 310, kind: "tool_start", toolCallId: "call_4", toolName: "bash", argsSummary: '{"command":"rm -rf repos/bearbot"}' },
    ]);

    const whileRunning = buildStreamingItems(runningLive, persisted.items, "live");
    expect(whileRunning.items.map((it) => it.kind)).toEqual(["user"]);
    expect(whileRunning.streamingAssistantItem!.steps).toHaveLength(2);
    const toolStep = whileRunning.streamingAssistantItem!.steps[1];
    expect(toolStep.kind === "tool" && toolStep.startedAt).toBe(310);

    // Tool ends -> TTFB wait before message_start #5. Still no duplicate thinking!
    const ttfbLive = applyLiveEvent(runningLive, {
      ts: 1310,
      kind: "tool_end",
      toolCallId: "call_4",
      toolName: "bash",
      durationMs: 1000,
      isError: false,
      resultPreview: "",
    });
    const duringTtfb = buildStreamingItems(ttfbLive, persisted.items, "live");
    expect(duringTtfb.streamingAssistantItem!.steps.map((s) => s.kind)).toEqual(["thinking", "tool"]);

    // New assistant message starts -> clears stale thinkingPreview -> streams short "Sho" which must render!
    const step5Start = applyLiveEvent(ttfbLive, { ts: 1400, kind: "state", phase: "thinking" });
    expect(step5Start.thinkingPreview).toBe("");
    const step5Delta = applyLiveEvent(step5Start, { ts: 1500, kind: "thinking", text: "Sho" });
    const duringStep5 = buildStreamingItems(step5Delta, persisted.items, "live");
    expect(duringStep5.streamingAssistantItem!.steps.map((s) => (s.kind === "thinking" ? `t:${s.text}` : s.kind))).toEqual([
      "t:Short.",
      "tool",
      "t:Sho",
    ]);
  });

  it("preserves thinkingPreview when daemon broadcasts agentState while thinking", () => {
    const live1 = runEvents([
      { ts: 100, kind: "state", phase: "thinking" },
      { ts: 200, kind: "thinking", text: "analyzing" },
    ]);
    const live2 = applyLiveEvent(live1, {
      ts: 300,
      kind: "state",
      phase: "thinking",
      agentState: "running",
    });
    expect(live2.thinkingPreview).toBe("analyzing");
  });

  it("does not misidentify two distinct group messages sharing the first 120 chars as the same turn", () => {
    const prefix = `<bearbot-turn role="admin" origin="qq:group/429149C6221E1F3210265E65924E28A7" kind="mention">\n<channel id="qq:group/429149C6221E1F3210265E65924E28A7" platform="qq" name="水群贝尔" type="group"/>\n`;
    const msg1 = `${prefix}<message id="1" from="u" time="23:31:00">first</message>\n</bearbot-turn>`;
    const msg2 = `${prefix}<message id="2" from="u" time="23:32:00">second</message>\n</bearbot-turn>`;

    const persisted = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: msg1 } },
      { id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done 1" }] } },
    ]);

    const live = runEvents([
      { ts: 2000, kind: "message", role: "user", text: msg2 },
      { ts: 2100, kind: "thinking", text: "thinking for second" },
    ]);

    const res = buildStreamingItems(live, persisted.items, "live");
    expect(res.items.map((it) => it.kind)).toEqual(["user", "assistant"]);
    expect(res.streamingUserItem).not.toBeNull();
    expect(res.streamingUserItem!.rawText).toBe(msg2);
    expect(res.streamingAssistantItem!.steps).toEqual([{ kind: "thinking", text: "thinking for second" }]);
  });

  it("does not merge a new turn with identical user text into a completed previous assistant turn", () => {
    const persisted = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: "继续" } },
      { id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已完成" }] } },
    ]);

    const live = runEvents([
      { ts: 2000, kind: "message", role: "user", text: "继续" },
      { ts: 2100, kind: "thinking", text: "第二轮思考" },
    ]);

    const res = buildStreamingItems(live, persisted.items, "live");
    expect(res.items.map((it) => it.kind)).toEqual(["user", "assistant"]);
    expect(res.streamingUserItem).not.toBeNull();
    expect(res.streamingAssistantItem!.steps).toEqual([{ kind: "thinking", text: "第二轮思考" }]);
  });

  it("does not duplicate final thinking or response text when JSONL syncs right before idle", () => {
    const persisted = parseSessionEvents([
      { id: "u1", type: "message", message: { role: "user", content: "hi" } },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "brief" },
            { type: "text", text: "Hello there!" },
          ],
        },
      },
    ]);

    const live = runEvents([
      { ts: 100, kind: "message", role: "user", text: "hi" },
      { ts: 150, kind: "thinking", text: "bri" },
      { ts: 200, kind: "text_delta", text: "Hello there!" },
      { ts: 250, kind: "message", role: "assistant", text: "Hello there!" },
    ]);

    const res = buildStreamingItems(live, persisted.items, "live");
    expect(res.items.map((it) => it.kind)).toEqual(["user"]);
    expect(res.streamingUserItem).toBeNull();
    expect(res.streamingAssistantItem!.steps).toEqual([
      { kind: "thinking", text: "brief", redacted: false },
      { kind: "text", text: "Hello there!" },
    ]);
  });

  it("handles long turns whose user message scrolled past the initial JSONL window without duplicating user bubble", () => {
    const persisted = parseSessionEvents([
      {
        id: "a10",
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Step 10" },
            { type: "toolCall", id: "call_10", name: "bash", arguments: { command: "echo 10" } },
          ],
        },
      },
    ]);

    const live = runEvents([
      { ts: 100, kind: "message", role: "user", text: "big task" },
      { ts: 200, kind: "thinking", text: "Step 10" },
      { ts: 250, kind: "tool_start", toolCallId: "call_10", toolName: "bash", argsSummary: '{"command":"echo 10"}' },
    ]);

    const res = buildStreamingItems(live, persisted.items, "live");
    expect(res.items).toEqual([]);
    expect(res.streamingUserItem).toBeNull();
    expect(res.streamingAssistantItem!.steps.map((s) => s.kind)).toEqual(["thinking", "tool"]);
  });

  it("treats compacting phase as live active and clears all transient turn state on idle", () => {
    const compacting = runEvents([
      { ts: 100, kind: "message", role: "user", text: "summarize" },
      { ts: 150, kind: "thinking", text: "checking context" },
      { ts: 200, kind: "tool_start", toolCallId: "tc-1", toolName: "bash", argsSummary: "ls" },
      { ts: 300, kind: "state", phase: "compacting", threadId: "qq:1" },
    ]);
    expect(compacting.phase).toBe("compacting");
    const whileCompacting = buildStreamingItems(compacting, [], "live");
    expect(whileCompacting.isLiveActive).toBe(true);
    expect(whileCompacting.streamingAssistantItem).not.toBeNull();

    const idle = applyLiveEvent(compacting, { ts: 400, kind: "state", phase: "idle" });
    expect(idle.phase).toBe("idle");
    expect(idle.activeTool).toBeUndefined();
    expect(idle.turnTools).toEqual([]);
    expect(idle.thinkingPreview).toBe("");
    expect(idle.responsePreview).toBe("");
    expect(idle.activeUserText).toBe("");
    expect(idle.activeThreadId).toBe("");

    const persisted = parseSessionEvents([{ id: "u1", type: "message", message: { role: "user", content: "hi" } }]).items;
    const whenIdle = buildStreamingItems(idle, persisted, "live");
    expect(whenIdle).toEqual({
      isLiveActive: false,
      items: persisted,
      streamingUserItem: null,
      streamingAssistantItem: null,
    });
  });

  it("caps turnTools at 50 entries and events ring buffer at 100 entries while handling unmatched tool_end", () => {
    let snap: LiveSnapshot | null = null;
    for (let i = 1; i <= 55; i++) {
      snap = applyLiveEvent(snap, {
        ts: 1000 + i,
        kind: "tool_start",
        toolCallId: `tc-${i}`,
        toolName: "bash",
        argsSummary: `cmd-${i}`,
      });
    }
    expect(snap!.turnTools).toHaveLength(50);
    expect(snap!.turnTools![0].toolCallId).toBe("tc-6");
    expect(snap!.turnTools![49].toolCallId).toBe("tc-55");

    // Push >100 total distinct events to verify 100-item ring buffer cap
    for (let i = 1; i <= 70; i++) {
      snap = applyLiveEvent(snap, {
        ts: 2000 + i,
        kind: "state",
        phase: "thinking",
        agentState: `step-${i}`,
      });
    }
    expect(snap!.events).toHaveLength(100);
    expect(snap!.events[snap!.events.length - 1].agentState).toBe("step-70");

    // Unmatched tool_end creates a completed tool entry and transitions phase to thinking
    const afterOrphanEnd = applyLiveEvent(snap, {
      ts: 3000,
      kind: "tool_end",
      toolCallId: "orphan-99",
      toolName: "read",
      durationMs: 25,
      isError: true,
      resultPreview: "ENOENT",
    });
    expect(afterOrphanEnd.phase).toBe("thinking");
    const lastTool = afterOrphanEnd.turnTools![afterOrphanEnd.turnTools!.length - 1];
    expect(lastTool).toMatchObject({
      toolCallId: "orphan-99",
      toolName: "read",
      durationMs: 25,
      isError: true,
      resultPreview: "ENOENT",
      done: true,
    });
  });
});
