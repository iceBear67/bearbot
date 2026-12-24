import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DaemonEventReporter, resolveAgentSocket } from "../shared/daemon-socket.ts";
import {
  extractText,
  summarizeArgs,
  summarizeResult,
  TEXT_THROTTLE_MS,
  THOUGHT_THROTTLE_MS,
  ThrottledDeltaBuffer,
} from "../shared/stream-utils.ts";

const PHASE_EVENT = "bearbot:telemetry:phase";
const TIMING_ENTRY_TYPE = "bearbot-telemetry:timing";
const THINKING_MAX_CHARS = 4000;
const TEXT_MAX_CHARS = 16000;
const USER_TEXT_MAX_CHARS = 8000;
const LIVE_PATH = "/v1/telemetry/live";

interface PhaseEventPayload {
  kind?: string;
  phase?: string;
  turnId?: string;
  threadId?: string;
  channelId?: string;
  queueWaitMs?: number;
  durationMs?: number;
  settleMs?: number;
  sendMs?: number;
  status?: string;
}

interface TurnAcc {
  turnId: string;
  threadId: string;
  channelId: string;
  startedAt: number;
  modelMs: number;
  toolMs: number;
  queueWaitMs: number;
  classifierMs: number;
  settleMs: number;
  sendMs: number;
  toolCalls: number;
  fromIm: boolean;
  flushed: boolean;
}

function localDateStr(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export default function bearbotTelemetry(pi: ExtensionAPI): void {
  const socketPath = resolveAgentSocket();
  if (!socketPath || process.env.BEARBOT_TRIAL === "1" || process.env.BEARBOT_TELEMETRY_DISABLED === "1") return;

  const reporter = new DaemonEventReporter(socketPath, "bearbot-telemetry");
  const postLive = (body: unknown): void => reporter.post(LIVE_PATH, body, { queueKey: LIVE_PATH });

  let provider = "";
  let modelId = "";
  let thinkingLevel = "";
  let currentPhase = "idle";
  let turn: TurnAcc | null = null;
  let pendingImContext: { turnId: string; threadId: string; channelId: string; queueWaitMs: number } | null = null;
  let assistantMsgStart = 0;
  let assistantFirstDeltaAt: number | null = null;
  let assistantFirstBlockAt: number | null = null;
  const toolStarts = new Map<string, number>();

  const thinkingBuf = new ThrottledDeltaBuffer(THOUGHT_THROTTLE_MS, THINKING_MAX_CHARS, (text, ts) => {
    postLive({ ts, kind: "thinking", phase: "thinking", threadId: turn?.threadId ?? "", text });
  });
  const textBuf = new ThrottledDeltaBuffer(TEXT_THROTTLE_MS, TEXT_MAX_CHARS, (text, ts) => {
    postLive({ ts, kind: "text_delta", phase: "responding", threadId: turn?.threadId ?? "", text });
  }, true);

  const resetStreamBuffers = (): void => {
    thinkingBuf.reset();
    textBuf.reset();
    assistantFirstDeltaAt = null;
    assistantFirstBlockAt = null;
  };

  const syncModelInfo = (ctx: ExtensionContext): void => {
    if (ctx.model) {
      provider = ctx.model.provider;
      modelId = ctx.model.id;
    }
    if (ctx.thinkingLevel) thinkingLevel = ctx.thinkingLevel;
  };

  const contextField = (ctx: ExtensionContext) => {
    const usage = ctx.getContextUsage();
    return usage ? { context: { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent } } : {};
  };

  const syncContext = (ctx: ExtensionContext, kind = "context"): void => {
    syncModelInfo(ctx);
    postLive({
      ts: Date.now(),
      kind,
      phase: currentPhase,
      provider,
      modelId,
      thinkingLevel,
      threadId: turn?.threadId ?? "",
      ...contextField(ctx),
    });
  };

  const ensureTurn = (): TurnAcc => {
    if (!turn) {
      const im = pendingImContext;
      pendingImContext = null;
      turn = {
        turnId: im?.turnId ?? "",
        threadId: im?.threadId ?? "",
        channelId: im?.channelId ?? "",
        startedAt: Date.now(),
        modelMs: 0,
        toolMs: 0,
        queueWaitMs: im?.queueWaitMs ?? 0,
        classifierMs: 0,
        settleMs: 0,
        sendMs: 0,
        toolCalls: 0,
        fromIm: im !== null,
        flushed: false,
      };
    }
    return turn;
  };

  const flushTurn = (t: TurnAcc, status: string): void => {
    if (t.flushed) return;
    t.flushed = true;
    reporter.post("/v1/telemetry/turn", {
      ts: Date.now(),
      threadId: t.threadId,
      channelId: t.channelId,
      totalMs: Math.max(0, Date.now() - t.startedAt) + t.queueWaitMs,
      modelMs: t.modelMs,
      toolMs: t.toolMs,
      queueWaitMs: t.queueWaitMs,
      classifierMs: t.classifierMs,
      settleMs: t.settleMs,
      sendMs: t.sendMs,
      toolCalls: t.toolCalls,
      status,
    });
  };

  pi.events.on(PHASE_EVENT, (raw) => {
    const ev = raw as PhaseEventPayload | null;
    if (!ev || typeof ev !== "object") return;
    if (ev.kind === "turn_context") {
      pendingImContext = {
        turnId: ev.turnId ?? "",
        threadId: ev.threadId ?? "",
        channelId: ev.channelId ?? "",
        queueWaitMs: ev.queueWaitMs ?? 0,
      };
      if (turn && !turn.flushed && turn.turnId === "") {
        Object.assign(turn, pendingImContext, { fromIm: true });
        pendingImContext = null;
      }
      return;
    }
    if (ev.kind === "phase") {
      const cur = turn;
      if (!cur) return;
      const dur = typeof ev.durationMs === "number" && ev.durationMs > 0 ? ev.durationMs : 0;
      if (ev.phase === "classifier") cur.classifierMs += dur;
      else if (ev.phase === "send") cur.sendMs += dur;
      else if (ev.phase === "settle") cur.settleMs += dur;
      return;
    }
    if (ev.kind === "turn_settled" && turn && !turn.flushed) {
      if (typeof ev.settleMs === "number") turn.settleMs = ev.settleMs;
      if (typeof ev.sendMs === "number") turn.sendMs = Math.max(turn.sendMs, ev.sendMs);
      if (ev.threadId) turn.threadId = ev.threadId;
      if (ev.channelId) turn.channelId = ev.channelId;
      flushTurn(turn, ev.status ?? "completed");
      turn = null;
    }
  });

  pi.on("session_start", (_event, ctx) => {
    currentPhase = "idle";
    toolStarts.clear();
    assistantMsgStart = 0;
    assistantFirstDeltaAt = null;
    assistantFirstBlockAt = null;
    syncContext(ctx, "state");
  });

  pi.on("model_select", (event, ctx) => {
    provider = event.model.provider;
    modelId = event.model.id;
    if (ctx.isIdle()) currentPhase = "idle";
    syncContext(ctx, "context");
  });

  pi.on("thinking_level_select", (event, ctx) => {
    thinkingLevel = event.level;
    if (ctx.isIdle()) currentPhase = "idle";
    syncContext(ctx, "context");
  });

  pi.on("before_agent_start", (_event, ctx) => {
    ensureTurn();
    syncModelInfo(ctx);
    thinkingBuf.reset();
  });

  pi.on("agent_start", () => {
    const t = ensureTurn();
    currentPhase = "thinking";
    postLive({ ts: Date.now(), kind: "state", phase: "thinking", threadId: t.threadId, provider, modelId, thinkingLevel });
  });

  pi.on("turn_start", () => { ensureTurn(); });

  pi.on("message_start", (event) => {
    if (event.message.role === "user") {
      resetStreamBuffers();
      postLive({
        ts: Date.now(),
        kind: "message",
        role: "user",
        threadId: turn?.threadId ?? "",
        text: extractText((event.message as { content?: unknown }).content).slice(0, USER_TEXT_MAX_CHARS),
      });
    } else if (event.message.role === "assistant") {
      assistantMsgStart = Date.now();
      resetStreamBuffers();
      currentPhase = "thinking";
      postLive({ ts: assistantMsgStart, kind: "state", phase: "thinking", threadId: turn?.threadId ?? "" });
    }
  });

  pi.on("message_update", (event) => {
    const sub = event.assistantMessageEvent;
    if (!sub) return;
    if (
      assistantFirstDeltaAt === null &&
      (sub.type === "thinking_delta" || sub.type === "text_delta" || sub.type === "toolcall_delta") &&
      typeof sub.delta === "string" &&
      sub.delta.length > 0
    ) {
      assistantFirstDeltaAt = Date.now();
    }
    if (
      assistantFirstBlockAt === null &&
      (sub.type === "thinking_start" || sub.type === "text_start" || sub.type === "toolcall_start")
    ) {
      assistantFirstBlockAt = Date.now();
    }
    if (sub.type === "thinking_delta" && typeof sub.delta === "string") {
      currentPhase = "thinking";
      thinkingBuf.append(sub.delta);
    } else if (sub.type === "text_delta" && typeof sub.delta === "string") {
      currentPhase = "responding";
      textBuf.append(sub.delta);
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const msg = event.message as AssistantMessage;
    const now = Date.now();
    const firstTokenAt = assistantFirstDeltaAt ?? assistantFirstBlockAt;
    assistantFirstDeltaAt = null;
    assistantFirstBlockAt = null;
    if (firstTokenAt !== null && typeof msg.timestamp === "number" && msg.timestamp > 0) {
      let ttftMs = Math.max(0, Math.round(firstTokenAt - msg.timestamp));
      if (typeof msg.durationMs === "number" && msg.durationMs >= 0) ttftMs = Math.min(ttftMs, msg.durationMs);
      pi.appendEntry(TIMING_ENTRY_TYPE, { messageTimestamp: msg.timestamp, ttftMs });
    }
    if (assistantMsgStart > 0) {
      ensureTurn().modelMs += Math.max(0, now - assistantMsgStart);
      assistantMsgStart = 0;
    }
    thinkingBuf.cancelTimer();
    textBuf.cancelTimer();
    provider = msg.provider || ctx.model?.provider || provider;
    modelId = msg.model || ctx.model?.id || modelId;
    if (ctx.thinkingLevel) thinkingLevel = ctx.thinkingLevel;

    const u = msg.usage;
    if (u) {
      reporter.post("/v1/telemetry/usage", {
        ts: now,
        dateLocal: localDateStr(now),
        provider,
        model: modelId,
        thinkingLevel,
        inputTokens: u.input ?? 0,
        outputTokens: u.output ?? 0,
        cacheReadTokens: u.cacheRead ?? 0,
        cacheWriteTokens: u.cacheWrite ?? 0,
        totalTokens: u.totalTokens ?? (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
        costUsd: u.cost?.total ?? 0,
        threadId: turn?.threadId ?? "",
      });
    }
    postLive({
      ts: now,
      kind: "message",
      role: "assistant",
      threadId: turn?.threadId ?? "",
      text: extractText(msg.content).slice(0, TEXT_MAX_CHARS),
      provider,
      modelId,
      thinkingLevel,
    });
    syncContext(ctx, "context");
  });

  pi.on("tool_execution_start", (event) => {
    const cur = ensureTurn();
    const now = Date.now();
    toolStarts.set(event.toolCallId, now);
    cur.toolCalls += 1;
    currentPhase = "tool_running";
    postLive({
      ts: now,
      kind: "tool_start",
      phase: "tool_running",
      threadId: cur.threadId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      argsSummary: summarizeArgs(event.args),
    });
  });

  pi.on("tool_execution_update", () => { currentPhase = "tool_running"; });

  pi.on("tool_execution_end", (event) => {
    const now = Date.now();
    const started = toolStarts.get(event.toolCallId);
    toolStarts.delete(event.toolCallId);
    const dur = typeof event.durationMs === "number" ? event.durationMs : started ? Math.max(0, now - started) : 0;
    if (turn) turn.toolMs += dur;
    currentPhase = toolStarts.size > 0 ? "tool_running" : "thinking";
    postLive({
      ts: now,
      kind: "tool_end",
      phase: currentPhase,
      threadId: turn?.threadId ?? "",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      durationMs: dur,
      isError: event.isError,
      resultPreview: summarizeResult(event.result),
    });
  });

  pi.on("session_before_compact", () => {
    currentPhase = "compacting";
    postLive({ ts: Date.now(), kind: "state", phase: "compacting", threadId: turn?.threadId ?? "" });
  });

  const onCompactSettled = (_event: unknown, ctx: ExtensionContext): void => {
    currentPhase = ctx.isIdle() ? "idle" : "thinking";
    syncContext(ctx, "context");
  };
  pi.on("session_compact", onCompactSettled);
  pi.on("session_compact_failed", onCompactSettled);

  pi.on("agent_settled", (event, ctx) => {
    resetStreamBuffers();
    toolStarts.clear();
    assistantMsgStart = 0;
    currentPhase = "idle";
    if (turn && !turn.flushed && !turn.fromIm) {
      flushTurn(turn, event.aborted ? "aborted" : "completed");
      turn = null;
    }
    postLive({ ts: Date.now(), kind: "state", phase: "idle", provider, modelId, thinkingLevel, ...contextField(ctx) });
  });
}
