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
  } else if (item.kind === "state") {
    if (base.phase === "idle") {
      base.activeTool = undefined;
      base.turnTools = [];
      base.thinkingPreview = "";
      base.responsePreview = "";
      base.activeUserText = "";
      base.activeThreadId = "";
    } else if (item.phase === "thinking" && !item.agentState) {
      base.thinkingPreview = "";
      base.responsePreview = "";
    }
  }

  return base;
}

export interface StreamingChatItems {
  isLiveActive: boolean;
  items: ChatItem[];
  streamingUserItem: Extract<ChatItem, { kind: "user" }> | null;
  streamingAssistantItem: Extract<ChatItem, { kind: "assistant" }> | null;
}

function matchesLivePreview(persisted: string, livePreview: string): boolean {
  const p = persisted.trim();
  const l = livePreview.trim();
  if (!p || !l) return false;
  if (p === l) return true;
  return l.length >= 24 && (p.startsWith(l) || p.endsWith(l) || p.includes(l));
}

function isAssistantInCurrentLiveTurn(
  assistant: Extract<ChatItem, { kind: "assistant" }>,
  live: LiveSnapshot,
): boolean {
  const liveToolIds = new Set<string>();
  for (const t of live.turnTools ?? []) {
    if (t.toolCallId) liveToolIds.add(t.toolCallId);
  }
  if (live.activeTool?.toolCallId) {
    liveToolIds.add(live.activeTool.toolCallId);
  }

  let lastThinkingText = "";
  let lastText = "";
  for (const step of assistant.steps) {
    if (step.kind === "tool") {
      if (!step.done) return true;
      if (step.toolCallId && liveToolIds.has(step.toolCallId)) return true;
    } else if (step.kind === "thinking") {
      lastThinkingText = step.text;
    } else if (step.kind === "text") {
      lastText = step.text;
    }
  }
  if (assistant.stopReason === "toolUse") return true;
  if (live.responsePreview && matchesLivePreview(lastText, live.responsePreview)) return true;
  if (live.thinkingPreview && matchesLivePreview(lastThinkingText, live.thinkingPreview)) return true;
  return false;
}

function toolStepFromLive(t: TurnTool): Extract<AssistantStep, { kind: "tool" }> {
  return {
    kind: "tool",
    toolCallId: t.toolCallId,
    toolName: t.toolName,
    argsSummary: t.argsSummary,
    startedAt: t.startedAt,
    durationMs: t.durationMs,
    isError: t.isError,
    resultText: t.resultPreview,
    done: t.done,
  };
}

export function buildStreamingItems(
  live: LiveSnapshot | null,
  persistedItems: ChatItem[],
  idPrefix = "live",
): StreamingChatItems {
  const isLiveActive = Boolean(live && live.phase && live.phase !== "idle");
  if (!isLiveActive || !live) {
    return {
      isLiveActive: false,
      items: persistedItems,
      streamingUserItem: null,
      streamingAssistantItem: null,
    };
  }

  let lastAssistantIdx = -1;
  for (let i = persistedItems.length - 1; i >= 0; i--) {
    const it = persistedItems[i];
    if (it.kind === "assistant") {
      lastAssistantIdx = i;
      break;
    }
    if (it.kind === "user" || it.kind === "summary" || it.kind === "bash") {
      break;
    }
  }

  let lastUserIdx = -1;
  const userScanStart = lastAssistantIdx >= 0 ? lastAssistantIdx - 1 : persistedItems.length - 1;
  for (let i = userScanStart; i >= 0; i--) {
    const it = persistedItems[i];
    if (it.kind === "user") {
      lastUserIdx = i;
      break;
    }
    if (it.kind === "assistant" || it.kind === "summary" || it.kind === "bash") {
      break;
    }
  }

  const activeUserTrimmed = live.activeUserText?.trim() ?? "";
  const lastUser = lastUserIdx >= 0 ? persistedItems[lastUserIdx] : null;
  const lastUserMatches = Boolean(
    activeUserTrimmed &&
      lastUser &&
      lastUser.kind === "user" &&
      lastUser.rawText.trim().startsWith(activeUserTrimmed),
  );
  const lastAssistant =
    lastAssistantIdx >= 0 && persistedItems[lastAssistantIdx].kind === "assistant"
      ? (persistedItems[lastAssistantIdx] as Extract<ChatItem, { kind: "assistant" }>)
      : null;
  const assistantMatches = Boolean(lastAssistant && isAssistantInCurrentLiveTurn(lastAssistant, live));

  const mergeAssistant = Boolean(
    lastAssistant && assistantMatches && (!activeUserTrimmed || lastUserMatches || lastUserIdx < 0),
  );
  const userAlreadyPersisted = Boolean(
    activeUserTrimmed && (mergeAssistant || (lastAssistantIdx < 0 && lastUserMatches)),
  );

  let streamingUserItem: Extract<ChatItem, { kind: "user" }> | null = null;
  if (activeUserTrimmed && !userAlreadyPersisted) {
    streamingUserItem = {
      id: `${idPrefix}-user`,
      kind: "user",
      timestamp: live.updatedAt,
      rawText: live.activeUserText ?? "",
      parsedTurn: parseBearbotTurn(live.activeUserText ?? ""),
      images: [],
    };
  }

  const baseAssistant = mergeAssistant ? lastAssistant : null;
  const items = mergeAssistant
    ? persistedItems.filter((_, idx) => idx !== lastAssistantIdx)
    : persistedItems;

  const liveTools = live.turnTools ?? [];
  const liveToolsById = new Map<string, TurnTool>();
  for (const t of liveTools) {
    if (t.toolCallId) liveToolsById.set(t.toolCallId, t);
  }

  const persistedToolIds = new Set<string>();
  let lastPersistedThinking = "";
  let lastPersistedText = "";

  const steps: AssistantStep[] = baseAssistant
    ? baseAssistant.steps.map((step) => {
        if (step.kind === "thinking") {
          lastPersistedThinking = step.text;
          return step;
        }
        if (step.kind === "text") {
          lastPersistedText = step.text;
          return step;
        }
        if (step.toolCallId) {
          persistedToolIds.add(step.toolCallId);
        }
        const liveTool = step.toolCallId ? liveToolsById.get(step.toolCallId) : undefined;
        if (!liveTool) return step;
        if (!step.done && liveTool.done) {
          return {
            ...step,
            startedAt: step.startedAt ?? liveTool.startedAt,
            durationMs: step.durationMs ?? liveTool.durationMs,
            isError: step.isError ?? liveTool.isError,
            resultText: step.resultText ?? liveTool.resultPreview,
            done: true,
          };
        }
        if (!step.done && liveTool.startedAt && !step.startedAt) {
          return { ...step, startedAt: liveTool.startedAt };
        }
        return step;
      })
    : [];

  const events = live.events ?? [];
  let lastThinkingEvIdx = -1;
  let lastTextEvIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (lastThinkingEvIdx < 0 && ev.kind === "thinking") {
      lastThinkingEvIdx = i;
    }
    if (
      lastTextEvIdx < 0 &&
      (ev.kind === "text_delta" ||
        (ev.kind === "message" && ev.role === "assistant" && (ev.text?.trim() ?? "") !== ""))
    ) {
      lastTextEvIdx = i;
    }
    if (lastThinkingEvIdx >= 0 && lastTextEvIdx >= 0) break;
  }

  const toolIdsAfterThinking = new Set<string>();
  let thinkingSupersedingToolPersisted = false;
  let assistantMsgEndedAfterThinking = false;
  if (lastThinkingEvIdx >= 0) {
    for (let i = lastThinkingEvIdx + 1; i < events.length; i++) {
      const ev = events[i];
      if ((ev.kind === "tool_start" || ev.kind === "tool_end") && ev.toolCallId) {
        toolIdsAfterThinking.add(ev.toolCallId);
        if (persistedToolIds.has(ev.toolCallId)) {
          thinkingSupersedingToolPersisted = true;
        }
      } else if (ev.kind === "message" && ev.role === "assistant") {
        assistantMsgEndedAfterThinking = true;
      }
    }
  }

  let textSupersedingToolPersisted = false;
  if (lastTextEvIdx >= 0) {
    for (let i = lastTextEvIdx + 1; i < events.length; i++) {
      const ev = events[i];
      if ((ev.kind === "tool_start" || ev.kind === "tool_end") && ev.toolCallId) {
        if (persistedToolIds.has(ev.toolCallId)) {
          textSupersedingToolPersisted = true;
          break;
        }
      }
    }
  }

  const activeToolPersisted = Boolean(
    live.activeTool?.toolCallId && persistedToolIds.has(live.activeTool.toolCallId),
  );

  let thinkingAlreadyPersisted = false;
  if (live.thinkingPreview?.trim()) {
    if (thinkingSupersedingToolPersisted) {
      thinkingAlreadyPersisted = true;
    } else if (lastThinkingEvIdx < 0) {
      thinkingAlreadyPersisted =
        activeToolPersisted || matchesLivePreview(lastPersistedThinking, live.thinkingPreview);
    } else if (assistantMsgEndedAfterThinking) {
      thinkingAlreadyPersisted =
        activeToolPersisted ||
        matchesLivePreview(lastPersistedThinking, live.thinkingPreview) ||
        Boolean(live.responsePreview?.trim() && matchesLivePreview(lastPersistedText, live.responsePreview));
    }
  }

  let responseAlreadyPersisted = false;
  if (live.responsePreview?.trim()) {
    responseAlreadyPersisted =
      textSupersedingToolPersisted ||
      (lastTextEvIdx < 0 && activeToolPersisted) ||
      matchesLivePreview(lastPersistedText, live.responsePreview);
  }

  const unpersistedTools = liveTools.filter(
    (t) => !t.toolCallId || !persistedToolIds.has(t.toolCallId),
  );
  const showThinking = Boolean(live.thinkingPreview?.trim() && !thinkingAlreadyPersisted);
  const toolsBeforeThinking: TurnTool[] = [];
  const toolsAfterThinking: TurnTool[] = [];
  if (showThinking && lastThinkingEvIdx >= 0) {
    for (const t of unpersistedTools) {
      if (t.toolCallId && toolIdsAfterThinking.has(t.toolCallId)) {
        toolsAfterThinking.push(t);
      } else if (t.done) {
        toolsBeforeThinking.push(t);
      } else {
        toolsAfterThinking.push(t);
      }
    }
  } else {
    toolsAfterThinking.push(...unpersistedTools);
  }

  for (const t of toolsBeforeThinking) {
    steps.push(toolStepFromLive(t));
  }
  if (showThinking) {
    steps.push({ kind: "thinking", text: live.thinkingPreview });
  }
  for (const t of toolsAfterThinking) {
    steps.push(toolStepFromLive(t));
  }
  if (live.responsePreview?.trim() && !responseAlreadyPersisted) {
    steps.push({ kind: "text", text: live.responsePreview });
  }

  const streamingAssistantItem: Extract<ChatItem, { kind: "assistant" }> = baseAssistant
    ? {
        ...baseAssistant,
        provider: live.provider || baseAssistant.provider,
        model: live.modelId || baseAssistant.model,
        steps,
      }
    : {
        id: `${idPrefix}-assistant`,
        kind: "assistant",
        provider: live.provider || undefined,
        model: live.modelId || undefined,
        steps,
      };

  return { isLiveActive: true, items, streamingUserItem, streamingAssistantItem };
}
