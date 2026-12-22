import type { LiveEvent, LiveSnapshot, TurnTool } from "../../api/types";

function appendLiveEvent(prevEvents: LiveEvent[], item: LiveEvent): LiveEvent[] {
  const last = prevEvents[prevEvents.length - 1];
  if (
    last &&
    (item.kind === "thinking" || item.kind === "text_delta") &&
    last.kind === item.kind &&
    (last.threadId ?? "") === (item.threadId ?? "")
  ) {
    return [...prevEvents.slice(0, -1), item];
  }
  return [...prevEvents.slice(-99), item];
}

export function applyLiveEvent(prev: LiveSnapshot | null, item: LiveEvent): LiveSnapshot {
  const base: LiveSnapshot = prev
    ? {
        ...prev,
        turnTools: [...(prev.turnTools ?? [])],
        events: appendLiveEvent(prev.events, item),
      }
    : {
        phase: item.phase || "idle",
        provider: item.provider || "",
        modelId: item.modelId || "",
        thinkingLevel: item.thinkingLevel || "",
        turnTools: [],
        thinkingPreview: "",
        responsePreview: "",
        activeUserText: "",
        activeThreadId: item.threadId || "",
        updatedAt: item.ts || Date.now(),
        events: [item],
      };

  base.updatedAt = item.ts || Date.now();
  if (item.provider) base.provider = item.provider;
  if (item.modelId) base.modelId = item.modelId;
  if (item.thinkingLevel) base.thinkingLevel = item.thinkingLevel;
  if (item.context) base.context = item.context;
  if (item.phase) base.phase = item.phase;
  if (item.threadId) base.activeThreadId = item.threadId;

  const tools: TurnTool[] = base.turnTools ?? [];

  if (item.kind === "tool_start") {
    base.phase = "tool_running";
    const startedAt = item.ts || Date.now();
    base.activeTool = {
      toolCallId: item.toolCallId || "",
      toolName: item.toolName || "",
      argsSummary: item.argsSummary || "",
      startedAt,
    };
    const idx = item.toolCallId ? tools.findIndex((t) => t.toolCallId === item.toolCallId) : -1;
    if (idx >= 0) {
      tools[idx] = {
        ...tools[idx],
        toolName: item.toolName || tools[idx].toolName,
        argsSummary: item.argsSummary || tools[idx].argsSummary,
        startedAt,
        done: false,
      };
    } else {
      tools.push({
        toolCallId: item.toolCallId || `live-tool-${Date.now()}`,
        toolName: item.toolName || "tool",
        argsSummary: item.argsSummary || "",
        startedAt,
        done: false,
      });
      if (tools.length > 50) tools.shift();
    }
    base.turnTools = tools;
  } else if (item.kind === "tool_end") {
    if (base.activeTool && (!item.toolCallId || base.activeTool.toolCallId === item.toolCallId)) {
      base.activeTool = undefined;
    }
    let matched = false;
    for (let i = tools.length - 1; i >= 0; i--) {
      const t = tools[i];
      if ((item.toolCallId && t.toolCallId === item.toolCallId) || (!item.toolCallId && !t.done && t.toolName === item.toolName)) {
        tools[i] = {
          ...t,
          durationMs: item.durationMs,
          isError: item.isError,
          resultPreview: item.resultPreview,
          done: true,
        };
        matched = true;
        break;
      }
    }
    if (!matched && item.toolName) {
      tools.push({
        toolCallId: item.toolCallId || `live-tool-${Date.now()}`,
        toolName: item.toolName,
        argsSummary: "",
        startedAt: item.ts || Date.now(),
        durationMs: item.durationMs,
        isError: item.isError,
        resultPreview: item.resultPreview,
        done: true,
      });
    }
    base.turnTools = tools;
    base.phase = item.phase || "thinking";
  } else if (item.kind === "thinking") {
    base.phase = "thinking";
    base.thinkingPreview = item.text || "";
  } else if (item.kind === "text_delta") {
    base.phase = "responding";
    base.responsePreview = item.text || "";
  } else if (item.kind === "message") {
    if (item.role === "user") {
      base.activeUserText = item.text || "";
      base.thinkingPreview = "";
      base.responsePreview = "";
      base.activeTool = undefined;
      base.turnTools = [];
    } else if (item.role === "assistant") {
      base.responsePreview = item.text || "";
    }
  } else if (item.kind === "state" && base.phase === "idle") {
    base.activeTool = undefined;
    base.turnTools = [];
    base.thinkingPreview = "";
    base.responsePreview = "";
    base.activeUserText = "";
    base.activeThreadId = "";
  }

  return base;
}
