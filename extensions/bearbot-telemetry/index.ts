import { request as httpRequest } from "node:http";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PHASE_EVENT = "bearbot:telemetry:phase";
const TIMING_ENTRY_TYPE = "bearbot-telemetry:timing";
const POST_TIMEOUT_MS = 3000;
const THINKING_THROTTLE_MS = 200;
const THINKING_MAX_CHARS = 4000;
const TEXT_THROTTLE_MS = 150;
const TEXT_MAX_CHARS = 16000;
const USER_TEXT_MAX_CHARS = 8000;
const ARGS_MAX_CHARS = 300;
const RESULT_MAX_CHARS = 500;
const WARN_THROTTLE_MS = 60_000;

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
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function summarizeArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  try {
    const s = typeof args === "string" ? args : JSON.stringify(args);
    return s.length > ARGS_MAX_CHARS ? `${s.slice(0, ARGS_MAX_CHARS)}…` : s;
  } catch {
    return "";
  }
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

function summarizeResult(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") {
    return result.length > RESULT_MAX_CHARS ? `${result.slice(0, RESULT_MAX_CHARS)}…` : result;
  }
  if (typeof result === "object" && "content" in result) {
    const text = extractText((result as { content?: unknown }).content);
    if (text) {
      return text.length > RESULT_MAX_CHARS ? `${text.slice(0, RESULT_MAX_CHARS)}…` : text;
    }
  }
  try {
    const s = JSON.stringify(result);
    return s.length > RESULT_MAX_CHARS ? `${s.slice(0, RESULT_MAX_CHARS)}…` : s;
  } catch {
    return "";
  }
}

export default function bearbotTelemetry(pi: ExtensionAPI): void {
  const socketPath = process.env.BEARBOT_AGENT_SOCKET ?? "";
  const isTrial = process.env.BEARBOT_TRIAL === "1";
  const disabled = process.env.BEARBOT_TELEMETRY_DISABLED === "1";
  if (!socketPath || isTrial || disabled) return;

  let lastWarnAt = 0;
  const liveQueue: string[] = [];
  let liveInFlight = false;

  const sendPost = (path: string, payload: string, onDone?: () => void): void => {
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      onDone?.();
    };
    const req = httpRequest(
      {
        socketPath,
        method: "POST",
        path,
        timeout: POST_TIMEOUT_MS,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.resume();
        res.on("end", finish);
        res.on("error", finish);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", (err) => {
      const now = Date.now();
      if (now - lastWarnAt >= WARN_THROTTLE_MS) {
        lastWarnAt = now;
        process.stderr.write(`bearbot-telemetry：上报 ${path} 失败（不影响运行）：${err.message}\n`);
      }
      finish();
    });
    req.end(payload);
  };

  const drainLiveQueue = (): void => {
    if (liveInFlight || liveQueue.length === 0) return;
    const payload = liveQueue.shift()!;
    liveInFlight = true;
    sendPost("/v1/telemetry/live", payload, () => {
      liveInFlight = false;
      drainLiveQueue();
    });
  };

  const postAsync = (path: string, body: unknown): void => {
    let payload: string;
    try {
      payload = JSON.stringify(body);
    } catch {
      return;
    }
    if (path === "/v1/telemetry/live") {
      liveQueue.push(payload);
      drainLiveQueue();
      return;
    }
    sendPost(path, payload);
  };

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

  let thinkingBuf = "";
  let lastThinkingPush = 0;
  let thinkingTimer: NodeJS.Timeout | null = null;

  let textBuf = "";
  let lastTextPush = 0;
  let textTimer: NodeJS.Timeout | null = null;

  const pushThinkingNow = (): void => {
    if (thinkingTimer) {
      clearTimeout(thinkingTimer);
      thinkingTimer = null;
    }
    lastThinkingPush = Date.now();
    postAsync("/v1/telemetry/live", {
      ts: lastThinkingPush,
      kind: "thinking",
      phase: "thinking",
      threadId: turn?.threadId ?? "",
      text: thinkingBuf,
    });
  };

  const scheduleThinkingPush = (delta: string): void => {
    thinkingBuf += delta;
    if (thinkingBuf.length > THINKING_MAX_CHARS) {
      thinkingBuf = thinkingBuf.slice(-THINKING_MAX_CHARS);
    }
    const elapsed = Date.now() - lastThinkingPush;
    if (elapsed >= THINKING_THROTTLE_MS) {
      pushThinkingNow();
    } else if (!thinkingTimer) {
      thinkingTimer = setTimeout(pushThinkingNow, THINKING_THROTTLE_MS - elapsed);
      thinkingTimer.unref();
    }
  };

  const pushTextNow = (): void => {
    if (textTimer) {
      clearTimeout(textTimer);
      textTimer = null;
    }
    lastTextPush = Date.now();
    postAsync("/v1/telemetry/live", {
      ts: lastTextPush,
      kind: "text_delta",
      phase: "responding",
      threadId: turn?.threadId ?? "",
      text: textBuf,
    });
  };

  const scheduleTextPush = (delta: string): void => {
    const firstChunk = textBuf.length === 0;
    textBuf += delta;
    if (textBuf.length > TEXT_MAX_CHARS) {
      textBuf = textBuf.slice(-TEXT_MAX_CHARS);
    }
    const elapsed = Date.now() - lastTextPush;
    if (firstChunk || elapsed >= TEXT_THROTTLE_MS) {
      pushTextNow();
    } else if (!textTimer) {
      textTimer = setTimeout(pushTextNow, TEXT_THROTTLE_MS - elapsed);
      textTimer.unref();
    }
  };

  const syncContext = (ctx: ExtensionContext, kind = "context"): void => {
    if (ctx.model) {
      provider = ctx.model.provider;
      modelId = ctx.model.id;
    }
    if (ctx.thinkingLevel) {
      thinkingLevel = ctx.thinkingLevel;
    }
    const usage = ctx.getContextUsage();
    postAsync("/v1/telemetry/live", {
      ts: Date.now(),
      kind,
      phase: currentPhase,
      provider,
      modelId,
      thinkingLevel,
      threadId: turn?.threadId ?? "",
      ...(usage ? { context: { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent } } : {}),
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
    const totalMs = Math.max(0, Date.now() - t.startedAt) + t.queueWaitMs;
    postAsync("/v1/telemetry/turn", {
      ts: Date.now(),
      threadId: t.threadId,
      channelId: t.channelId,
      totalMs,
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
        turn.turnId = pendingImContext.turnId;
        turn.threadId = pendingImContext.threadId;
        turn.channelId = pendingImContext.channelId;
        turn.queueWaitMs = pendingImContext.queueWaitMs;
        turn.fromIm = true;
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
    if (ev.kind === "turn_settled") {
      const cur = turn;
      if (cur && !cur.flushed) {
        if (typeof ev.settleMs === "number") cur.settleMs = ev.settleMs;
        if (typeof ev.sendMs === "number") cur.sendMs = Math.max(cur.sendMs, ev.sendMs);
        if (ev.threadId) cur.threadId = ev.threadId;
        if (ev.channelId) cur.channelId = ev.channelId;
        flushTurn(cur, ev.status ?? "completed");
        turn = null;
      }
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
    if (ctx.model) {
      provider = ctx.model.provider;
      modelId = ctx.model.id;
    }
    if (ctx.thinkingLevel) thinkingLevel = ctx.thinkingLevel;
    thinkingBuf = "";
  });

  pi.on("agent_start", () => {
    const t = ensureTurn();
    currentPhase = "thinking";
    postAsync("/v1/telemetry/live", {
      ts: Date.now(),
      kind: "state",
      phase: "thinking",
      threadId: t.threadId,
      provider,
      modelId,
      thinkingLevel,
    });
  });

  pi.on("turn_start", () => {
    ensureTurn();
  });

  pi.on("message_start", (event) => {
    if (event.message.role === "user") {
      if (thinkingTimer) {
        clearTimeout(thinkingTimer);
        thinkingTimer = null;
      }
      if (textTimer) {
        clearTimeout(textTimer);
        textTimer = null;
      }
      thinkingBuf = "";
      textBuf = "";
      assistantFirstDeltaAt = null;
      assistantFirstBlockAt = null;
      const userText = extractText((event.message as { content?: unknown }).content);
      postAsync("/v1/telemetry/live", {
        ts: Date.now(),
        kind: "message",
        role: "user",
        threadId: turn?.threadId ?? "",
        text: userText.slice(0, USER_TEXT_MAX_CHARS),
      });
      return;
    }
    if (event.message.role === "assistant") {
      assistantMsgStart = Date.now();
      assistantFirstDeltaAt = null;
      assistantFirstBlockAt = null;
      if (thinkingTimer) {
        clearTimeout(thinkingTimer);
        thinkingTimer = null;
      }
      if (textTimer) {
        clearTimeout(textTimer);
        textTimer = null;
      }
      thinkingBuf = "";
      textBuf = "";
      currentPhase = "thinking";
      postAsync("/v1/telemetry/live", {
        ts: assistantMsgStart,
        kind: "state",
        phase: "thinking",
        threadId: turn?.threadId ?? "",
      });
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
      scheduleThinkingPush(sub.delta);
    } else if (sub.type === "text_delta" && typeof sub.delta === "string") {
      currentPhase = "responding";
      scheduleTextPush(sub.delta);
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
      if (typeof msg.durationMs === "number" && msg.durationMs >= 0) {
        ttftMs = Math.min(ttftMs, msg.durationMs);
      }
      pi.appendEntry(TIMING_ENTRY_TYPE, {
        messageTimestamp: msg.timestamp,
        ttftMs,
      });
    }
    if (assistantMsgStart > 0) {
      const cur = ensureTurn();
      cur.modelMs += Math.max(0, now - assistantMsgStart);
      assistantMsgStart = 0;
    }
    if (thinkingTimer) {
      clearTimeout(thinkingTimer);
      thinkingTimer = null;
    }
    if (textTimer) {
      clearTimeout(textTimer);
      textTimer = null;
    }
    const msgProvider = msg.provider || ctx.model?.provider || provider;
    const msgModel = msg.model || ctx.model?.id || modelId;
    if (msgProvider) provider = msgProvider;
    if (msgModel) modelId = msgModel;
    if (ctx.thinkingLevel) thinkingLevel = ctx.thinkingLevel;

    const u = msg.usage;
    if (u) {
      postAsync("/v1/telemetry/usage", {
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
    const text = extractText(msg.content);
    postAsync("/v1/telemetry/live", {
      ts: now,
      kind: "message",
      role: "assistant",
      threadId: turn?.threadId ?? "",
      text: text.slice(0, TEXT_MAX_CHARS),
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
    postAsync("/v1/telemetry/live", {
      ts: now,
      kind: "tool_start",
      phase: "tool_running",
      threadId: cur.threadId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      argsSummary: summarizeArgs(event.args),
    });
  });

  pi.on("tool_execution_update", () => {
    // Keep phase marked as tool_running without flooding events.
    currentPhase = "tool_running";
  });

  pi.on("tool_execution_end", (event) => {
    const now = Date.now();
    const started = toolStarts.get(event.toolCallId);
    toolStarts.delete(event.toolCallId);
    const dur = typeof event.durationMs === "number" ? event.durationMs : started ? Math.max(0, now - started) : 0;
    if (turn) turn.toolMs += dur;
    const nextPhase = toolStarts.size > 0 ? "tool_running" : "thinking";
    currentPhase = nextPhase;
    postAsync("/v1/telemetry/live", {
      ts: now,
      kind: "tool_end",
      phase: nextPhase,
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
    postAsync("/v1/telemetry/live", {
      ts: Date.now(),
      kind: "state",
      phase: "compacting",
      threadId: turn?.threadId ?? "",
    });
  });

  pi.on("session_compact", (_event, ctx) => {
    currentPhase = ctx.isIdle() ? "idle" : "thinking";
    syncContext(ctx, "context");
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    currentPhase = ctx.isIdle() ? "idle" : "thinking";
    syncContext(ctx, "context");
  });

  pi.on("agent_settled", (event, ctx) => {
    if (thinkingTimer) {
      clearTimeout(thinkingTimer);
      thinkingTimer = null;
    }
    if (textTimer) {
      clearTimeout(textTimer);
      textTimer = null;
    }
    thinkingBuf = "";
    textBuf = "";
    toolStarts.clear();
    assistantMsgStart = 0;
    assistantFirstDeltaAt = null;
    assistantFirstBlockAt = null;
    currentPhase = "idle";
    const cur = turn;
    if (cur && !cur.flushed && !cur.fromIm) {
      flushTurn(cur, event.aborted ? "aborted" : "completed");
      turn = null;
    }
    const usage = ctx.getContextUsage();
    postAsync("/v1/telemetry/live", {
      ts: Date.now(),
      kind: "state",
      phase: "idle",
      provider,
      modelId,
      thinkingLevel,
      ...(usage ? { context: { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent } } : {}),
    });
  });
}
