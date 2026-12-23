export interface SessionImage {
  data: string;
  mimeType: string;
}

export interface NestedToolCall {
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
  argumentsBytes?: number;
  status: "ok" | "error" | "unfinished";
  durationMs?: number;
  error?: string;
}

export interface ParsedAttachment {
  type: string;
  name?: string;
  path?: string;
  size?: string;
  mimeType?: string;
  error?: string;
}

export interface ParsedTurnMessage {
  id?: string;
  from?: string;
  senderRole?: string;
  time?: string;
  mention?: boolean;
  isBot?: boolean;
  edited?: boolean;
  command?: string;
  args?: string;
  kind?: string;
  emoji?: string;
  replyTo?: { from?: string; text: string };
  text: string;
  attachments: ParsedAttachment[];
}

export interface ParsedBearbotTurn {
  role: string;
  origin?: string;
  kind?: string;
  extension?: string;
  channel?: {
    id?: string;
    platform?: string;
    name?: string;
    type?: string;
  };
  observedLines: string[];
  messages: ParsedTurnMessage[];
  contexts: Array<{ from?: string; text: string }>;
  promptText?: string;
  systemBody?: string;
}

export type AssistantStep =
  | { kind: "thinking"; text: string; redacted?: boolean }
  | {
      kind: "tool";
      toolCallId: string;
      toolName: string;
      args?: unknown;
      argsSummary?: string;
      argsError?: string;
      resultText?: string;
      resultImages?: SessionImage[];
      isError?: boolean;
      durationMs?: number;
      startedAt?: number;
      nestedCalls?: NestedToolCall[];
      done: boolean;
    }
  | { kind: "text"; text: string };

export interface AssistantUsageSummary {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costUsd: number;
}

export interface AssistantCallSpeed {
  outputTokens: number;
  durationMs?: number;
  ttftMs?: number;
  decodeMs?: number;
  tps?: number;
  tpsKind?: "decode" | "overall";
  overallTps?: number;
}

export interface AssistantSpeedSummary {
  ttftMs?: number;
  firstTtftMs?: number;
  tps?: number;
  tpsKind?: "decode" | "overall";
  overallTps?: number;
  outputTokens: number;
  durationMs: number;
  decodeMs?: number;
  calls: AssistantCallSpeed[];
}

export type ChatItem =
  | {
      id: string;
      kind: "user";
      timestamp?: string | number;
      rawText: string;
      parsedTurn: ParsedBearbotTurn | null;
      images: SessionImage[];
    }
  | {
      id: string;
      kind: "assistant";
      timestamp?: string | number;
      provider?: string;
      model?: string;
      steps: AssistantStep[];
      usage?: AssistantUsageSummary;
      durationMs?: number;
      speed?: AssistantSpeedSummary;
      stopReason?: string;
      errorMessage?: string;
    }
  | {
      id: string;
      kind: "bash";
      timestamp?: string | number;
      command: string;
      output: string;
      exitCode?: number;
      cancelled?: boolean;
      truncated?: boolean;
      excludeFromContext?: boolean;
    }
  | {
      id: string;
      kind: "summary";
      summaryKind: "compaction" | "branch";
      timestamp?: string | number;
      summary: string;
      tokensBefore?: number;
    }
  | {
      id: string;
      kind: "custom";
      timestamp?: string | number;
      customType: string;
      text: string;
      images: SessionImage[];
      display: boolean;
    }
  | {
      id: string;
      kind: "divider";
      dividerKind: "session" | "model" | "thinking" | "info";
      timestamp?: string | number;
      title: string;
      detail?: string;
    }
  | {
      id: string;
      kind: "internal";
      entryType: string;
      timestamp?: string | number;
      preview: string;
    };

export interface ParsedSessionResult {
  items: ChatItem[];
  hasSessionHeader: boolean;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]] = unescapeXml(m[2]);
  }
  return attrs;
}

export function parseBearbotTurn(rawText: string): ParsedBearbotTurn | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("<bearbot-turn") || !trimmed.endsWith("</bearbot-turn>")) {
    return null;
  }
  const outer = /^<bearbot-turn([^>]*)>([\s\S]*)<\/bearbot-turn>$/.exec(trimmed);
  if (!outer) return null;

  const turnAttrs = parseAttrs(outer[1]);
  let body = outer[2].trim();

  let channel: ParsedBearbotTurn["channel"];
  body = body.replace(/<channel([^>]*)\/>/g, (_m, attrStr: string) => {
    const a = parseAttrs(attrStr);
    channel = { id: a.id, platform: a.platform, name: a.name, type: a.type };
    return "";
  });

  const observedLines: string[] = [];
  body = body.replace(/<observed>([\s\S]*?)<\/observed>/g, (_m, inner: string) => {
    const lines = inner
      .split("\n")
      .map((line) => unescapeXml(line.trim()))
      .filter((line) => line.length > 0);
    observedLines.push(...lines);
    return "";
  });

  const contexts: Array<{ from?: string; text: string }> = [];
  body = body.replace(/<context([^>]*)>([\s\S]*?)<\/context>/g, (_m, attrStr: string, inner: string) => {
    const a = parseAttrs(attrStr);
    contexts.push({ from: a.from, text: unescapeXml(inner.trim()) });
    return "";
  });

  let promptText: string | undefined;
  body = body.replace(/<prompt>([\s\S]*?)<\/prompt>/g, (_m, inner: string) => {
    promptText = unescapeXml(inner.trim());
    return "";
  });

  const messages: ParsedTurnMessage[] = [];
  body = body.replace(/<message([^>]*)>([\s\S]*?)<\/message>/g, (_m, attrStr: string, inner: string) => {
    const a = parseAttrs(attrStr);
    let content = inner;

    let replyTo: ParsedTurnMessage["replyTo"];
    content = content.replace(/<reply-to([^>]*)>([\s\S]*?)<\/reply-to>/g, (_rm, rAttrs: string, rInner: string) => {
      const ra = parseAttrs(rAttrs);
      replyTo = { from: ra.from, text: unescapeXml(rInner.trim()) };
      return "";
    });

    const attachments: ParsedAttachment[] = [];
    content = content.replace(/<attachment([^>]*)\/>/g, (_am, aAttrs: string) => {
      const aa = parseAttrs(aAttrs);
      attachments.push({
        type: aa.type || "file",
        name: aa.name,
        path: aa.path,
        size: aa.size,
        mimeType: aa["mime-type"],
        error: aa.error,
      });
      return "";
    });

    messages.push({
      id: a.id,
      from: a.from,
      senderRole: a["sender-role"],
      time: a.time,
      mention: a.mention === "true",
      isBot: a.bot === "true",
      edited: a.edited === "true",
      command: a.command,
      args: a.args,
      kind: a.kind,
      emoji: a.emoji,
      replyTo,
      text: unescapeXml(content.trim()),
      attachments,
    });
    return "";
  });

  const leftover = unescapeXml(body.trim());
  const systemBody =
    turnAttrs.role === "system" || (messages.length === 0 && promptText === undefined && leftover.length > 0)
      ? leftover
      : undefined;

  return {
    role: turnAttrs.role || "user",
    origin: turnAttrs.origin,
    kind: turnAttrs.kind,
    extension: turnAttrs.extension,
    channel,
    observedLines,
    messages,
    contexts,
    promptText,
    systemBody,
  };
}

function extractTextAndImages(content: unknown): { text: string; images: SessionImage[] } {
  if (typeof content === "string") {
    return { text: content, images: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", images: [] };
  }
  const texts: string[] = [];
  const images: SessionImage[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      texts.push(b.text);
    } else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
      images.push({ data: b.data, mimeType: b.mimeType });
    }
  }
  return { text: texts.join("\n"), images };
}

function parseUsage(raw: unknown): AssistantUsageSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const input = typeof u.input === "number" ? u.input : 0;
  const output = typeof u.output === "number" ? u.output : 0;
  const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
  const cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
  const totalTokens = typeof u.totalTokens === "number" ? u.totalTokens : input + output + cacheRead + cacheWrite;
  const costObj = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : null;
  const costUsd = costObj && typeof costObj.total === "number" ? costObj.total : 0;
  if (totalTokens === 0 && costUsd === 0 && input === 0 && output === 0) return undefined;
  return { input, output, cacheRead, cacheWrite, totalTokens, costUsd };
}

function mergeUsage(a?: AssistantUsageSummary, b?: AssistantUsageSummary): AssistantUsageSummary | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    costUsd: a.costUsd + b.costUsd,
  };
}

export function parseSessionEvents(events: Array<Record<string, unknown>>): ParsedSessionResult {
  // Collect latest context_edit replacements keyed by targetId and timing records keyed by messageTimestamp.
  const edits = new Map<string, { omitted: boolean; content?: unknown }>();
  const timingsByTimestamp = new Map<number, number[]>();
  for (const entry of events) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      if (entry.replacement === null) {
        edits.set(entry.targetId, { omitted: true });
      } else if (entry.replacement && typeof entry.replacement === "object" && "content" in entry.replacement) {
        edits.set(entry.targetId, { omitted: false, content: (entry.replacement as { content: unknown }).content });
      }
    } else if (
      entry.type === "custom" &&
      entry.customType === "bearbot-telemetry:timing" &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      const data = entry.data as Record<string, unknown>;
      const msgTs =
        typeof data.messageTimestamp === "number" && Number.isFinite(data.messageTimestamp)
          ? data.messageTimestamp
          : null;
      const ttft =
        typeof data.ttftMs === "number" && Number.isFinite(data.ttftMs) && data.ttftMs >= 0 ? data.ttftMs : null;
      if (msgTs !== null && ttft !== null) {
        const queue = timingsByTimestamp.get(msgTs);
        if (queue) queue.push(ttft);
        else timingsByTimestamp.set(msgTs, [ttft]);
      }
    }
  }

  const items: ChatItem[] = [];
  const toolIndex = new Map<string, Extract<AssistantStep, { kind: "tool" }>>();
  const rawCallsByItem = new Map<
    Extract<ChatItem, { kind: "assistant" }>,
    Array<{ outputTokens: number; durationMs?: number; ttftMs?: number }>
  >();
  let hasSessionHeader = false;

  const lastAssistantItem = (): Extract<ChatItem, { kind: "assistant" }> | null => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === "assistant") return it;
      if (it.kind === "user" || it.kind === "summary" || it.kind === "bash") return null;
    }
    return null;
  };

  for (let i = 0; i < events.length; i++) {
    const entry = events[i];
    const type = typeof entry.type === "string" ? entry.type : "entry";
    const entryId = typeof entry.id === "string" ? entry.id : `entry-${i}`;
    const ts = typeof entry.timestamp === "string" || typeof entry.timestamp === "number" ? entry.timestamp : undefined;

    const edit = typeof entry.id === "string" ? edits.get(entry.id) : undefined;
    if (edit?.omitted) {
      items.push({
        id: entryId,
        kind: "internal",
        entryType: `${type} (已从上下文移除)`,
        timestamp: ts,
        preview: JSON.stringify(entry).slice(0, 260),
      });
      continue;
    }

    if (type === "session") {
      hasSessionHeader = true;
      const sid = typeof entry.id === "string" ? entry.id : "";
      const cwd = typeof entry.cwd === "string" ? entry.cwd : "";
      items.push({
        id: `session-${i}`,
        kind: "divider",
        dividerKind: "session",
        timestamp: ts,
        title: `会话开始${sid ? ` · ${sid}` : ""}`,
        detail: cwd || undefined,
      });
      continue;
    }

    if (type === "model_change") {
      const provider = typeof entry.provider === "string" ? entry.provider : "";
      const modelId = typeof entry.modelId === "string" ? entry.modelId : "";
      items.push({
        id: entryId,
        kind: "divider",
        dividerKind: "model",
        timestamp: ts,
        title: `切换模型为 ${provider ? `${provider}/${modelId}` : modelId}`,
      });
      continue;
    }

    if (type === "thinking_level_change") {
      const level = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : "";
      items.push({
        id: entryId,
        kind: "divider",
        dividerKind: "thinking",
        timestamp: ts,
        title: `思考等级调整为 ${level || "off"}`,
      });
      continue;
    }

    if (type === "session_info") {
      const name = typeof entry.name === "string" ? entry.name : "";
      if (name) {
        items.push({
          id: entryId,
          kind: "divider",
          dividerKind: "info",
          timestamp: ts,
          title: `会话名称：${name}`,
        });
      }
      continue;
    }

    if (type === "compaction") {
      items.push({
        id: entryId,
        kind: "summary",
        summaryKind: "compaction",
        timestamp: ts,
        summary: typeof entry.summary === "string" ? entry.summary : "",
        tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : undefined,
      });
      continue;
    }

    if (type === "branch_summary") {
      items.push({
        id: entryId,
        kind: "summary",
        summaryKind: "branch",
        timestamp: ts,
        summary: typeof entry.summary === "string" ? entry.summary : "",
      });
      continue;
    }

    if (type === "custom_message") {
      const rawContent = edit && !edit.omitted && edit.content !== undefined ? edit.content : entry.content;
      const { text, images } = extractTextAndImages(rawContent);
      items.push({
        id: entryId,
        kind: "custom",
        timestamp: ts,
        customType: typeof entry.customType === "string" ? entry.customType : "custom",
        text,
        images,
        display: entry.display !== false,
      });
      continue;
    }

    if (type !== "message" || !entry.message || typeof entry.message !== "object") {
      const entryType =
        type === "custom" && typeof entry.customType === "string" ? `custom · ${entry.customType}` : type;
      items.push({
        id: entryId,
        kind: "internal",
        entryType,
        timestamp: ts,
        preview: JSON.stringify(entry).slice(0, 300),
      });
      continue;
    }

    const msg = entry.message as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : "";
    const msgTs =
      typeof msg.timestamp === "number" || typeof msg.timestamp === "string" ? msg.timestamp : ts;
    const effectiveContent = edit && !edit.omitted && edit.content !== undefined ? edit.content : msg.content;

    if (role === "user") {
      const { text, images } = extractTextAndImages(effectiveContent);
      items.push({
        id: entryId,
        kind: "user",
        timestamp: msgTs,
        rawText: text,
        parsedTurn: parseBearbotTurn(text),
        images,
      });
      continue;
    }

    if (role === "assistant") {
      const steps: AssistantStep[] = [];
      if (Array.isArray(effectiveContent)) {
        for (const block of effectiveContent) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "thinking") {
            const thinkingText = typeof b.thinking === "string" ? b.thinking : "";
            const redacted = b.redacted === true;
            if (thinkingText.trim().length > 0 || redacted) {
              steps.push({ kind: "thinking", text: thinkingText, redacted });
            }
          } else if (b.type === "toolCall") {
            const toolCallId = typeof b.id === "string" ? b.id : `${entryId}-tool-${steps.length}`;
            const step: Extract<AssistantStep, { kind: "tool" }> = {
              kind: "tool",
              toolCallId,
              toolName: typeof b.name === "string" ? b.name : "tool",
              args: b.arguments,
              argsError: typeof b.argumentsError === "string" ? b.argumentsError : undefined,
              done: false,
            };
            steps.push(step);
            toolIndex.set(toolCallId, step);
          } else if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
            steps.push({ kind: "text", text: b.text });
          }
        }
      } else if (typeof effectiveContent === "string" && effectiveContent.length > 0) {
        steps.push({ kind: "text", text: effectiveContent });
      }

      const usage = parseUsage(msg.usage);
      const durationMs =
        typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs >= 0
          ? msg.durationMs
          : undefined;
      let ttftMs: number | undefined;
      if (typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
        const queue = timingsByTimestamp.get(msg.timestamp);
        if (queue && queue.length > 0) {
          ttftMs = queue.shift();
        }
      }
      if (ttftMs !== undefined && durationMs !== undefined) {
        ttftMs = Math.min(ttftMs, durationMs);
      }
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
      const errorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;
      const provider = typeof msg.provider === "string" ? msg.provider : undefined;
      const model = typeof msg.model === "string" ? msg.model : undefined;
      const callTiming = {
        outputTokens: usage?.output ?? 0,
        durationMs,
        ttftMs,
      };

      const existing = lastAssistantItem();
      if (existing) {
        existing.steps.push(...steps);
        existing.usage = mergeUsage(existing.usage, usage);
        if (durationMs !== undefined) {
          existing.durationMs = (existing.durationMs ?? 0) + durationMs;
        }
        if (provider) existing.provider = provider;
        if (model) existing.model = model;
        if (stopReason) existing.stopReason = stopReason;
        if (errorMessage) existing.errorMessage = errorMessage;
        if (msgTs !== undefined) existing.timestamp = msgTs;
        const calls = rawCallsByItem.get(existing);
        if (calls) calls.push(callTiming);
        else rawCallsByItem.set(existing, [callTiming]);
      } else {
        const item: Extract<ChatItem, { kind: "assistant" }> = {
          id: entryId,
          kind: "assistant",
          timestamp: msgTs,
          provider,
          model,
          steps,
          usage,
          durationMs,
          stopReason,
          errorMessage,
        };
        items.push(item);
        rawCallsByItem.set(item, [callTiming]);
      }
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
      const { text, images } = extractTextAndImages(effectiveContent);
      const isError = msg.isError === true;
      const durationMs = typeof msg.durationMs === "number" ? msg.durationMs : undefined;
      const nestedRaw = msg.nestedCalls && typeof msg.nestedCalls === "object" ? (msg.nestedCalls as { calls?: NestedToolCall[] }) : null;
      const nestedCalls = Array.isArray(nestedRaw?.calls) ? nestedRaw.calls : undefined;

      const matched = toolCallId ? toolIndex.get(toolCallId) : undefined;
      if (matched) {
        matched.resultText = text;
        matched.resultImages = images.length > 0 ? images : undefined;
        matched.isError = isError;
        matched.durationMs = durationMs;
        matched.nestedCalls = nestedCalls;
        matched.done = true;
      } else {
        const orphanStep: Extract<AssistantStep, { kind: "tool" }> = {
          kind: "tool",
          toolCallId: toolCallId || entryId,
          toolName,
          resultText: text,
          resultImages: images.length > 0 ? images : undefined,
          isError,
          durationMs,
          nestedCalls,
          done: true,
        };
        const existing = lastAssistantItem();
        if (existing) {
          existing.steps.push(orphanStep);
        } else {
          items.push({
            id: entryId,
            kind: "assistant",
            timestamp: msgTs,
            steps: [orphanStep],
          });
        }
      }
      continue;
    }

    if (role === "bashExecution") {
      items.push({
        id: entryId,
        kind: "bash",
        timestamp: msgTs,
        command: typeof msg.command === "string" ? msg.command : "",
        output: typeof msg.output === "string" ? msg.output : "",
        exitCode: typeof msg.exitCode === "number" ? msg.exitCode : undefined,
        cancelled: msg.cancelled === true,
        truncated: msg.truncated === true,
        excludeFromContext: msg.excludeFromContext === true,
      });
      continue;
    }

    if (role === "custom") {
      const { text, images } = extractTextAndImages(effectiveContent);
      items.push({
        id: entryId,
        kind: "custom",
        timestamp: msgTs,
        customType: typeof msg.customType === "string" ? msg.customType : "custom",
        text,
        images,
        display: msg.display !== false,
      });
      continue;
    }

    if (role === "compactionSummary") {
      items.push({
        id: entryId,
        kind: "summary",
        summaryKind: "compaction",
        timestamp: msgTs,
        summary: typeof msg.summary === "string" ? msg.summary : "",
        tokensBefore: typeof msg.tokensBefore === "number" ? msg.tokensBefore : undefined,
      });
      continue;
    }

    if (role === "branchSummary") {
      items.push({
        id: entryId,
        kind: "summary",
        summaryKind: "branch",
        timestamp: msgTs,
        summary: typeof msg.summary === "string" ? msg.summary : "",
      });
      continue;
    }

    items.push({
      id: entryId,
      kind: "internal",
      entryType: `${type} · ${role || "unknown"}`,
      timestamp: msgTs,
      preview: JSON.stringify(entry).slice(0, 300),
    });
  }

  for (const [assistantItem, rawCalls] of rawCallsByItem) {
    const calls: AssistantCallSpeed[] = [];
    const ttfts: number[] = [];
    let timedOutputTokens = 0;
    let timedDurationMs = 0;
    let timedDecodeMs = 0;
    let allTimedHaveTtft = true;
    let timedCallCount = 0;

    for (const raw of rawCalls) {
      const clampedTtft =
        raw.ttftMs !== undefined && raw.durationMs !== undefined
          ? Math.min(raw.ttftMs, raw.durationMs)
          : raw.ttftMs;
      if (clampedTtft !== undefined) {
        ttfts.push(clampedTtft);
      }

      const hasTimedOutput = raw.outputTokens > 0 && raw.durationMs !== undefined && raw.durationMs > 0;
      if (hasTimedOutput) {
        const dur = raw.durationMs!;
        const overallTps = raw.outputTokens / (dur / 1000);
        timedCallCount += 1;
        timedOutputTokens += raw.outputTokens;
        timedDurationMs += dur;
        if (clampedTtft !== undefined) {
          const decodeMs = Math.max(0, dur - clampedTtft);
          timedDecodeMs += decodeMs;
          if (raw.outputTokens > 1 && decodeMs > 0) {
            calls.push({
              outputTokens: raw.outputTokens,
              durationMs: dur,
              ttftMs: clampedTtft,
              decodeMs,
              tps: raw.outputTokens / (decodeMs / 1000),
              tpsKind: "decode",
              overallTps,
            });
          } else {
            calls.push({
              outputTokens: raw.outputTokens,
              durationMs: dur,
              ttftMs: clampedTtft,
              tps: overallTps,
              tpsKind: "overall",
              overallTps,
            });
          }
        } else {
          allTimedHaveTtft = false;
          calls.push({
            outputTokens: raw.outputTokens,
            durationMs: dur,
            tps: overallTps,
            tpsKind: "overall",
            overallTps,
          });
        }
      } else if (clampedTtft !== undefined) {
        calls.push({
          outputTokens: raw.outputTokens,
          durationMs: raw.durationMs,
          ttftMs: clampedTtft,
        });
      }
    }

    const ttftMs =
      ttfts.length > 0 ? Math.round(ttfts.reduce((sum, v) => sum + v, 0) / ttfts.length) : undefined;
    const firstTtftMs = ttfts.length > 0 ? ttfts[0] : undefined;
    const overallTps =
      timedCallCount > 0 && timedOutputTokens > 0 && timedDurationMs > 0
        ? timedOutputTokens / (timedDurationMs / 1000)
        : undefined;

    let tps: number | undefined;
    let tpsKind: "decode" | "overall" | undefined;
    let decodeMs: number | undefined;
    if (overallTps !== undefined) {
      if (allTimedHaveTtft && timedOutputTokens > 1 && timedDecodeMs > 0) {
        decodeMs = timedDecodeMs;
        tps = timedOutputTokens / (timedDecodeMs / 1000);
        tpsKind = "decode";
      } else {
        tps = overallTps;
        tpsKind = "overall";
      }
    }

    if (ttftMs !== undefined || tps !== undefined) {
      assistantItem.speed = {
        ttftMs,
        firstTtftMs,
        tps,
        tpsKind,
        overallTps,
        outputTokens: timedOutputTokens,
        durationMs: timedDurationMs,
        decodeMs,
        calls,
      };
    }
  }

  return { items, hasSessionHeader };
}
