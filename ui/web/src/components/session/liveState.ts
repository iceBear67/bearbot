import type { LiveEvent, LiveSnapshot, TurnTool } from "../../api/types";
import { parseBearbotTurn, type AssistantStep, type ChatItem } from "./parseSession";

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

export interface StreamingChatItems {
  isLiveActive: boolean;
  streamingUserItem: Extract<ChatItem, { kind: "user" }> | null;
  streamingAssistantItem: Extract<ChatItem, { kind: "assistant" }> | null;
}

export function buildStreamingItems(
  live: LiveSnapshot | null,
  persistedItems: ChatItem[],
  idPrefix = "live",
): StreamingChatItems {
  const isLiveActive = Boolean(live && live.phase && live.phase !== "idle");
  if (!isLiveActive || !live) {
    return { isLiveActive: false, streamingUserItem: null, streamingAssistantItem: null };
  }

  let streamingUserItem: Extract<ChatItem, { kind: "user" }> | null = null;
  if (live.activeUserText?.trim()) {
    const probe = live.activeUserText.trim().slice(0, 120);
    const tail = persistedItems.slice(-3);
    const alreadyPersisted = tail.some(
      (it) => it.kind === "user" && it.rawText.trim().startsWith(probe),
    );
    if (!alreadyPersisted) {
      streamingUserItem = {
        id: `${idPrefix}-user`,
        kind: "user",
        timestamp: live.updatedAt,
        rawText: live.activeUserText,
        parsedTurn: parseBearbotTurn(live.activeUserText),
        images: [],
      };
    }
  }

  const steps: AssistantStep[] = [];
  if (live.thinkingPreview?.trim()) {
    steps.push({ kind: "thinking", text: live.thinkingPreview });
  }
  for (const t of live.turnTools ?? []) {
    steps.push({
      kind: "tool",
      toolCallId: t.toolCallId,
      toolName: t.toolName,
      argsSummary: t.argsSummary,
      startedAt: t.startedAt,
      durationMs: t.durationMs,
      isError: t.isError,
      resultText: t.resultPreview,
      done: t.done,
    });
  }
  if (live.responsePreview?.trim()) {
    const lastItem = persistedItems[persistedItems.length - 1];
    const lastTextStep =
      lastItem?.kind === "assistant"
        ? [...lastItem.steps]
            .reverse()
            .find((s): s is Extract<AssistantStep, { kind: "text" }> => s.kind === "text")
        : undefined;
    const duplicated =
      lastTextStep &&
      lastTextStep.text.trim() === live.responsePreview.trim() &&
      !live.activeTool;
    if (!duplicated) {
      steps.push({ kind: "text", text: live.responsePreview });
    }
  }

  const streamingAssistantItem: Extract<ChatItem, { kind: "assistant" }> = {
    id: `${idPrefix}-assistant`,
    kind: "assistant",
    provider: live.provider || undefined,
    model: live.modelId || undefined,
    steps,
  };

  return { isLiveActive: true, streamingUserItem, streamingAssistantItem };
}
