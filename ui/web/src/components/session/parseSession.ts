import { tCurrent } from "../../i18n/translate";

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

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const finiteNonNeg = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const asTs = (v: unknown): string | number | undefined =>
  typeof v === "string" || typeof v === "number" ? v : undefined;

function extractTextAndImages(content: unknown): { text: string; images: SessionImage[] } {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const texts: string[] = [];
  const images: SessionImage[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
      images.push({ data: b.data, mimeType: b.mimeType });
    }
  }
  return { text: texts.join("\n"), images };
}

function parseUsage(raw: unknown): AssistantUsageSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const input = num(u.input) ?? 0;
  const output = num(u.output) ?? 0;
  const cacheRead = num(u.cacheRead) ?? 0;
  const cacheWrite = num(u.cacheWrite) ?? 0;
  const totalTokens = num(u.totalTokens) ?? input + output + cacheRead + cacheWrite;
  const costObj = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : null;
  const costUsd = num(costObj?.total) ?? 0;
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
  const edits = new Map<string, { omitted: boolean; content?: unknown }>();
  const timingsByTimestamp = new Map<number, number[]>();
  for (const entry of events) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      if (entry.replacement === null) edits.set(entry.targetId, { omitted: true });
      else if (entry.replacement && typeof entry.replacement === "object" && "content" in entry.replacement) {
        edits.set(entry.targetId, { omitted: false, content: (entry.replacement as { content: unknown }).content });
      }
    } else if (
      entry.type === "custom" &&
      entry.customType === "bearbot-telemetry:timing" &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      const data = entry.data as Record<string, unknown>;
      const msgTs = typeof data.messageTimestamp === "number" && Number.isFinite(data.messageTimestamp) ? data.messageTimestamp : null;
      const ttft = finiteNonNeg(data.ttftMs);
      if (msgTs !== null && ttft !== undefined) {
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

  const pushSummary = (id: string, summaryKind: "compaction" | "branch", timestamp: string | number | undefined, src: Record<string, unknown>) => {
    items.push({
      id,
      kind: "summary",
      summaryKind,
      timestamp,
      summary: str(src.summary),
      ...(summaryKind === "compaction" ? { tokensBefore: num(src.tokensBefore) } : {}),
    });
  };

  const pushCustom = (id: string, timestamp: string | number | undefined, src: Record<string, unknown>, rawContent: unknown) => {
    const { text, images } = extractTextAndImages(rawContent);
    items.push({ id, kind: "custom", timestamp, customType: str(src.customType, "custom"), text, images, display: src.display !== false });
  };

  for (let i = 0; i < events.length; i++) {
    const entry = events[i];
    const type = str(entry.type, "entry");
    const entryId = str(entry.id, `entry-${i}`);
    const ts = asTs(entry.timestamp);
    const edit = typeof entry.id === "string" ? edits.get(entry.id) : undefined;
    const resolveContent = (fallback: unknown) => (edit && !edit.omitted && edit.content !== undefined ? edit.content : fallback);

    if (edit?.omitted) {
      items.push({ id: entryId, kind: "internal", entryType: tCurrent("parse.session.removed", { type }), timestamp: ts, preview: JSON.stringify(entry).slice(0, 260) });
      continue;
    }

    if (type === "session") {
      hasSessionHeader = true;
      const sid = str(entry.id);
      items.push({ id: `session-${i}`, kind: "divider", dividerKind: "session", timestamp: ts, title: `${tCurrent("parse.session.start")}${sid ? ` · ${sid}` : ""}`, detail: optStr(entry.cwd) || undefined });
      continue;
    }
    if (type === "model_change") {
      const provider = str(entry.provider);
      const modelId = str(entry.modelId);
      items.push({ id: entryId, kind: "divider", dividerKind: "model", timestamp: ts, title: tCurrent("parse.modelChange", { model: provider ? `${provider}/${modelId}` : modelId }) });
      continue;
    }
    if (type === "thinking_level_change") {
      items.push({ id: entryId, kind: "divider", dividerKind: "thinking", timestamp: ts, title: tCurrent("parse.thinkingLevel", { level: str(entry.thinkingLevel) || "off" }) });
      continue;
    }
    if (type === "session_info") {
      const name = str(entry.name);
      if (name) items.push({ id: entryId, kind: "divider", dividerKind: "info", timestamp: ts, title: tCurrent("parse.sessionName", { name }) });
      continue;
    }
    if (type === "compaction" || type === "branch_summary") {
      pushSummary(entryId, type === "compaction" ? "compaction" : "branch", ts, entry);
      continue;
    }
    if (type === "custom_message") {
      pushCustom(entryId, ts, entry, resolveContent(entry.content));
      continue;
    }

    if (type !== "message" || !entry.message || typeof entry.message !== "object") {
      const entryType = type === "custom" && typeof entry.customType === "string" ? `custom · ${entry.customType}` : type;
      items.push({ id: entryId, kind: "internal", entryType, timestamp: ts, preview: JSON.stringify(entry).slice(0, 300) });
      continue;
    }

    const msg = entry.message as Record<string, unknown>;
    const role = str(msg.role);
    const msgTs = asTs(msg.timestamp) ?? ts;
    const effectiveContent = resolveContent(msg.content);

    if (role === "user") {
      const { text, images } = extractTextAndImages(effectiveContent);
      items.push({ id: entryId, kind: "user", timestamp: msgTs, rawText: text, parsedTurn: parseBearbotTurn(text), images });
      continue;
    }

    if (role === "assistant") {
      const steps: AssistantStep[] = [];
      if (Array.isArray(effectiveContent)) {
        for (const block of effectiveContent) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "thinking") {
            const thinkingText = str(b.thinking);
            const redacted = b.redacted === true;
            if (thinkingText.trim().length > 0 || redacted) steps.push({ kind: "thinking", text: thinkingText, redacted });
          } else if (b.type === "toolCall") {
            const toolCallId = str(b.id, `${entryId}-tool-${steps.length}`);
            const step: Extract<AssistantStep, { kind: "tool" }> = {
              kind: "tool",
              toolCallId,
              toolName: str(b.name, "tool"),
              args: b.arguments,
              argsError: optStr(b.argumentsError),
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
      const durationMs = finiteNonNeg(msg.durationMs);
      let ttftMs =
        typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
          ? timingsByTimestamp.get(msg.timestamp)?.shift()
          : undefined;
      if (ttftMs !== undefined && durationMs !== undefined) ttftMs = Math.min(ttftMs, durationMs);
      const stopReason = optStr(msg.stopReason);
      const errorMessage = optStr(msg.errorMessage);
      const provider = optStr(msg.provider);
      const model = optStr(msg.model);
      const callTiming = { outputTokens: usage?.output ?? 0, durationMs, ttftMs };

      const existing = lastAssistantItem();
      if (existing) {
        existing.steps.push(...steps);
        existing.usage = mergeUsage(existing.usage, usage);
        if (durationMs !== undefined) existing.durationMs = (existing.durationMs ?? 0) + durationMs;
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
          id: entryId, kind: "assistant", timestamp: msgTs, provider, model, steps, usage, durationMs, stopReason, errorMessage,
        };
        items.push(item);
        rawCallsByItem.set(item, [callTiming]);
      }
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = str(msg.toolCallId);
      const { text, images } = extractTextAndImages(effectiveContent);
      const resultFields = {
        resultText: text,
        resultImages: images.length > 0 ? images : undefined,
        isError: msg.isError === true,
        durationMs: num(msg.durationMs),
        nestedCalls:
          msg.nestedCalls && typeof msg.nestedCalls === "object" && Array.isArray((msg.nestedCalls as { calls?: unknown }).calls)
            ? (msg.nestedCalls as { calls: NestedToolCall[] }).calls
            : undefined,
        done: true,
      };
      const matched = toolCallId ? toolIndex.get(toolCallId) : undefined;
      if (matched) {
        Object.assign(matched, resultFields);
      } else {
        const orphanStep: Extract<AssistantStep, { kind: "tool" }> = {
          kind: "tool",
          toolCallId: toolCallId || entryId,
          toolName: str(msg.toolName, "tool"),
          ...resultFields,
        };
        const existing = lastAssistantItem();
        if (existing) existing.steps.push(orphanStep);
        else items.push({ id: entryId, kind: "assistant", timestamp: msgTs, steps: [orphanStep] });
      }
      continue;
    }

    if (role === "bashExecution") {
      items.push({
        id: entryId,
        kind: "bash",
        timestamp: msgTs,
        command: str(msg.command),
        output: str(msg.output),
        exitCode: num(msg.exitCode),
        cancelled: msg.cancelled === true,
        truncated: msg.truncated === true,
        excludeFromContext: msg.excludeFromContext === true,
      });
      continue;
    }
    if (role === "custom") {
      pushCustom(entryId, msgTs, msg, effectiveContent);
      continue;
    }
    if (role === "compactionSummary" || role === "branchSummary") {
      pushSummary(entryId, role === "compactionSummary" ? "compaction" : "branch", msgTs, msg);
      continue;
    }

    items.push({ id: entryId, kind: "internal", entryType: `${type} · ${role || "unknown"}`, timestamp: msgTs, preview: JSON.stringify(entry).slice(0, 300) });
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
      const clampedTtft = raw.ttftMs !== undefined && raw.durationMs !== undefined ? Math.min(raw.ttftMs, raw.durationMs) : raw.ttftMs;
      if (clampedTtft !== undefined) ttfts.push(clampedTtft);

      if (raw.outputTokens > 0 && raw.durationMs !== undefined && raw.durationMs > 0) {
        const dur = raw.durationMs;
        const overallTps = raw.outputTokens / (dur / 1000);
        timedCallCount += 1;
        timedOutputTokens += raw.outputTokens;
        timedDurationMs += dur;
        const decodeMs = clampedTtft !== undefined ? Math.max(0, dur - clampedTtft) : undefined;
        if (decodeMs !== undefined) timedDecodeMs += decodeMs;
        else allTimedHaveTtft = false;
        const isDecode = decodeMs !== undefined && raw.outputTokens > 1 && decodeMs > 0;
        calls.push({
          outputTokens: raw.outputTokens,
          durationMs: dur,
          ...(clampedTtft !== undefined ? { ttftMs: clampedTtft } : {}),
          ...(isDecode ? { decodeMs, tps: raw.outputTokens / (decodeMs / 1000), tpsKind: "decode" } : { tps: overallTps, tpsKind: "overall" }),
          overallTps,
        });
      } else if (clampedTtft !== undefined) {
        calls.push({ outputTokens: raw.outputTokens, durationMs: raw.durationMs, ttftMs: clampedTtft });
      }
    }

    const ttftMs = ttfts.length > 0 ? Math.round(ttfts.reduce((sum, v) => sum + v, 0) / ttfts.length) : undefined;
    const overallTps = timedCallCount > 0 && timedOutputTokens > 0 && timedDurationMs > 0 ? timedOutputTokens / (timedDurationMs / 1000) : undefined;
    const isDecode = overallTps !== undefined && allTimedHaveTtft && timedOutputTokens > 1 && timedDecodeMs > 0;
    const tps = isDecode ? timedOutputTokens / (timedDecodeMs / 1000) : overallTps;

    if (ttftMs !== undefined || tps !== undefined) {
      assistantItem.speed = {
        ttftMs,
        firstTtftMs: ttfts[0],
        tps,
        tpsKind: overallTps !== undefined ? (isDecode ? "decode" : "overall") : undefined,
        overallTps,
        outputTokens: timedOutputTokens,
        durationMs: timedDurationMs,
        decodeMs: isDecode ? timedDecodeMs : undefined,
        calls,
      };
    }
  }

  return { items, hasSessionHeader };
}
