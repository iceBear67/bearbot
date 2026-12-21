import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { InboundMessage, Role } from "../../../sdk/index.ts";
import type { WireAttachment, WireMessage } from "./gateway-client.ts";

// Text given to the model (DESIGN 7.3). Every user-controlled string is escaped, so chat text cannot forge tags or
// attributes; role attributes are written only here.

export function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, "&quot;");
}

/** Folds CR/LF line breaks into literal `\\n` for single-line observed/summary fields. */
export function foldLineBreaks(text: string): string {
  return text.replace(/\r\n|\r|\n/g, "\\n");
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** ISO 8601 in local time with the numeric offset, for example 2026-10-26T14:02:11+08:00. */
export function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const ISO_PREFIX = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/;

function splitTime(time: string): { date: string; clock: string } {
  const match = ISO_PREFIX.exec(time);
  if (!match) throw new Error(`消息时间不是 ISO 8601 格式：${time}`);
  return { date: match[1], clock: match[2] };
}

/** `HH:MM` when the message is from `refDate` (YYYY-MM-DD), otherwise `YYYY-MM-DD HH:MM`. */
export function timeLabel(time: string, refDate: string): string {
  const { date, clock } = splitTime(time);
  return date === refDate ? clock : `${date} ${clock}`;
}

export function messageFromWire(wire: WireMessage): InboundMessage {
  const message: InboundMessage = {
    seq: [...wire.seq],
    kind: wire.kind,
    id: wire.id,
    platform: wire.platform,
    channel: { ...wire.channel },
    thread: wire.thread,
    sender: { ...wire.sender },
    time: wire.time,
    text: wire.text,
    mentionsBot: wire.mentionsBot,
    edited: wire.edited,
    stale: wire.stale,
    attachments: wire.attachments.map((attachment) => ({ ...attachment })),
    trigger: wire.trigger,
    context: [],
    meta: {},
  };
  if (wire.replyTo) message.replyTo = { ...wire.replyTo };
  if (wire.command) message.command = { ...wire.command };
  if (wire.reaction) message.reaction = { ...wire.reaction };
  if (wire.steer) message.steer = true;
  return message;
}

function cloneMetaValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(cloneMetaValue(item, seen));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [k, v] of Object.entries(value)) out[k] = cloneMetaValue(v, seen);
    return out;
  }
  return value;
}

export function cloneMessage(message: InboundMessage): InboundMessage {
  const copy: InboundMessage = {
    ...message,
    seq: [...message.seq],
    channel: { ...message.channel },
    sender: { ...message.sender },
    attachments: message.attachments.map((attachment) => ({ ...attachment })),
    context: message.context.map((entry) => ({ ...entry })),
    meta: cloneMetaValue(message.meta) as Record<string, unknown>,
  };
  if (message.replyTo) copy.replyTo = { ...message.replyTo };
  if (message.command) copy.command = { ...message.command };
  if (message.reaction) copy.reaction = { ...message.reaction };
  return copy;
}

function attr(name: string, value: string | number | boolean): string {
  return ` ${name}="${escapeAttr(String(value))}"`;
}

const QQ_PREFIX = "qq:";
const QQ_SHORT_CHARS = 3;

function qqShortenable(id: string): boolean {
  if (!id.startsWith(QQ_PREFIX)) return false;
  const body = id.slice(QQ_PREFIX.length);
  return body.length > QQ_SHORT_CHARS * 2 + 2 && !body.includes("/");
}

function qqShorthand(id: string): string {
  const body = id.slice(QQ_PREFIX.length);
  return `${QQ_PREFIX}${body.slice(0, QQ_SHORT_CHARS)}..${body.slice(-QQ_SHORT_CHARS)}`;
}

/**
 * Writes sender identities into text given to the model. A QQ identity is written in full the first time this
 * display sees it and as `qq:<first 3>..<last 3>` afterwards; other platforms always keep the full identity.
 */
export class SenderIdDisplay {
  private readonly seen = new Set<string>();

  reset(): void {
    this.seen.clear();
  }

  format(name: string, id: string): string {
    if (!qqShortenable(id)) return `${name} (${id})`;
    if (this.seen.has(id)) return `${name} (${qqShorthand(id)})`;
    this.seen.add(id);
    return `${name} (${id})`;
  }
}

function who(name: string, id: string, ids: SenderIdDisplay): string {
  return ids.format(name, id);
}

export function renderChannel(message: Pick<InboundMessage, "channel" | "platform">): string {
  let out = `<channel${attr("id", message.channel.id)}${attr("platform", message.platform)}`;
  if (message.channel.name !== undefined && message.channel.name !== "") out += attr("name", message.channel.name);
  out += `${attr("type", message.channel.isDM ? "dm" : "group")}/>`;
  return out;
}

function renderAttachment(attachment: WireAttachment | InboundMessage["attachments"][number], singleLine = false): string {
  const clean = (value: string): string => (singleLine ? foldLineBreaks(value) : value);
  let out = `<attachment${attr("type", attachment.type)}`;
  if (attachment.path !== undefined) out += attr("path", clean(attachment.path));
  out += attr("name", clean(attachment.name));
  if (attachment.size !== undefined) out += attr("size", attachment.size);
  if (attachment.mimeType !== undefined) out += attr("mime-type", clean(attachment.mimeType));
  if (attachment.error !== undefined) out += attr("error", clean(attachment.error));
  return `${out}/>`;
}

/** One `<message>` element. */
export function renderMessage(message: InboundMessage, extraAttrs: Record<string, string> = {}, ids: SenderIdDisplay = new SenderIdDisplay()): string {
  let open = `<message${attr("id", message.id)}${attr("from", who(message.sender.name, message.sender.id, ids))}`;
  open += `${attr("sender-role", message.sender.role)}${attr("time", message.time)}${attr("mention", message.mentionsBot)}`;
  if (message.sender.isBot) open += attr("bot", true);
  if (message.edited) open += attr("edited", true);
  if (message.kind === "command" && message.command) {
    open += `${attr("command", message.command.name)}${attr("args", message.command.args)}`;
  }
  if (message.kind === "reaction" && message.reaction) {
    open += `${attr("kind", "reaction")}${attr("emoji", message.reaction.emoji)}`;
    open += `${attr("added", message.reaction.added)}${attr("message-id", message.reaction.messageId)}`;
  }
  for (const [name, value] of Object.entries(extraAttrs)) open += attr(name, value);
  const lines = [`${open}>`];
  if (message.replyTo) {
    lines.push(`<reply-to${attr("from", who(message.replyTo.name, message.replyTo.sender, ids))}>${escapeText(message.replyTo.text)}</reply-to>`);
  }
  if (message.text !== "") lines.push(escapeText(message.text));
  for (const attachment of message.attachments) lines.push(renderAttachment(attachment));
  lines.push("</message>");
  return lines.join("\n");
}

function observedBody(message: InboundMessage): string {
  if (message.kind === "reaction" && message.reaction) {
    const verb = message.reaction.added ? "添加了表情" : "移除了表情";
    return `[${verb} ${message.reaction.emoji}，消息 ${message.reaction.messageId}]`;
  }
  return message.text;
}

/**
 * One line (plus attachment lines) inside `<observed>`. `queued` marks a trigger message of another sender that
 * waits in the dispatch queue for its own turn.
 */
export function renderObservedLine(message: InboundMessage, refDate: string, queued = false, ids: SenderIdDisplay = new SenderIdDisplay()): string {
  const marks: string[] = [];
  // The id lets the agent quote the message with im_send replyTo; reaction ids belong to other messages.
  if ((message.kind === "message" || message.kind === "command") && message.id !== "") marks.push(`（消息 ${message.id}）`);
  if (message.sender.isBot) marks.push("（机器人）");
  if (message.edited) marks.push("（已编辑）");
  if (message.stale) marks.push("（过期）");
  if (queued) marks.push("（排队中）");
  const head = foldLineBreaks(`[${timeLabel(message.time, refDate)}] ${escapeText(who(message.sender.name, message.sender.id, ids))}${marks.join("")}`);
  const lines = [`${head}: ${escapeText(foldLineBreaks(observedBody(message)))}`];
  for (const attachment of message.attachments) lines.push(renderAttachment(attachment, true));
  return lines.join("\n");
}

/** The line that replaces the queued messages when the model compressed them. */
export function renderQueuedSummary(queued: InboundMessage[], summary: string, ids: SenderIdDisplay = new SenderIdDisplay()): string {
  const senders: string[] = [];
  const seen = new Set<string>();
  for (const message of queued) {
    if (seen.has(message.sender.id)) continue;
    seen.add(message.sender.id);
    senders.push(who(message.sender.name, message.sender.id, ids));
  }
  return `[排队中的 ${queued.length} 条消息的摘要，来自 ${escapeText(foldLineBreaks(senders.join("、")))}]: ${escapeText(foldLineBreaks(summary))}`;
}

function renderObserved(observed: InboundMessage[], queued: InboundMessage[], queuedSummary: string | null, refDate: string, ids: SenderIdDisplay): string[] {
  if (observed.length === 0 && queued.length === 0) return [];
  return [
    "<observed>",
    ...observed.map((message) => renderObservedLine(message, refDate, false, ids)),
    ...(queuedSummary !== null && queued.length > 0
      ? [renderQueuedSummary(queued, queuedSummary, ids)]
      : queued.map((message) => renderObservedLine(message, refDate, true, ids))),
    "</observed>",
  ];
}

function renderContexts(messages: InboundMessage[]): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    for (const entry of message.context) {
      lines.push(`<context${attr("from", entry.from)}>${escapeText(entry.text)}</context>`);
    }
  }
  return lines;
}

function turnOpen(attrs: [string, string | null][]): string {
  let out = "<bearbot-turn";
  for (const [name, value] of attrs) if (value !== null) out += attr(name, value);
  return `${out}>`;
}

/** Date (YYYY-MM-DD) of the newest message, against which observed times are written. */
export function refDateOf(messages: InboundMessage[], now: Date): string {
  const last = messages.at(-1);
  return last ? splitTime(last.time).date : splitTime(localIso(now)).date;
}

export interface MessageTurnInput {
  role: Role;
  origin: string;
  messages: InboundMessage[];     // trigger messages, in order
  observed: InboundMessage[];
  queued: InboundMessage[];       // queued trigger messages of other senders in the thread
  queuedSummary?: string;         // the model's summary of `queued`, rendered in place of them
  kind?: "steer";
  now?: Date;
  /** Session-wide QQ identity display; omitted by standalone calls that render one turn. */
  senderIds?: SenderIdDisplay;
}

/** `<bearbot-turn>` for chat messages; stale messages are always rendered as observed. */
export function renderMessageTurn(input: MessageTurnInput): string {
  const fresh = input.messages.filter((message) => !message.stale);
  const observed = [...input.observed, ...input.messages.filter((message) => message.stale)];
  const refDate = refDateOf(fresh.length > 0 ? fresh : observed, input.now ?? new Date());
  const first = input.messages[0] ?? input.observed[0];
  if (!first) throw new Error("回合中没有任何消息");
  const ids = input.senderIds ?? new SenderIdDisplay();
  const lines = [
    turnOpen([["role", input.role], ["origin", input.origin], ["kind", input.kind ?? null]]),
    renderChannel(first),
    ...renderObserved(observed, input.queued, input.queuedSummary ?? null, refDate, ids),
    ...fresh.map((message) => renderMessage(message, {}, ids)),
    ...renderContexts(input.messages),
    "</bearbot-turn>",
  ];
  return lines.join("\n");
}

export interface PromptTurnInput {
  role: "admin" | "member";
  origin: string | null;
  extension: string;
  text: string;
  channel: Pick<InboundMessage, "channel" | "platform"> | null;
}

/** `<bearbot-turn kind="prompt">` for a request made through the SDK's prompt(). */
export function renderPromptTurn(input: PromptTurnInput): string {
  const lines = [
    turnOpen([["role", input.role], ["origin", input.origin], ["kind", "prompt"], ["extension", input.extension]]),
  ];
  if (input.channel) lines.push(renderChannel(input.channel));
  lines.push("<prompt>", escapeText(input.text), "</prompt>", "</bearbot-turn>");
  return lines.join("\n");
}

export interface SystemTurnInput {
  kind: "applied" | "incident" | "rollback";
  origin: string | null;
  attrs?: [string, string | null][];
  body: string[];                 // lines; escaped here
}

/** `<bearbot-turn role="system">` started by bearbot-im itself (DESIGN 9.2, 9.4, 9.6). */
export function renderSystemTurn(input: SystemTurnInput): string {
  return [
    turnOpen([["kind", input.kind], ["role", "system"], ["origin", input.origin], ...(input.attrs ?? [])]),
    ...input.body.map((line) => escapeText(line)),
    "</bearbot-turn>",
  ].join("\n");
}

/** Images of the given messages as ImageContent, in message order. */
export function collectImages(messages: InboundMessage[]): ImageContent[] {
  const images: ImageContent[] = [];
  for (const message of messages) {
    for (const attachment of message.attachments as WireAttachment[]) {
      if (attachment.type !== "image" || attachment.data === undefined || attachment.mimeType === undefined) continue;
      images.push({ type: "image", data: attachment.data, mimeType: attachment.mimeType });
    }
  }
  return images;
}

/** One image from base64 data, for tool results (the avatar tool). */
export function imageContent(data: Buffer, mimeType: string): ImageContent {
  return { type: "image", data: data.toString("base64"), mimeType };
}

export function userContent(text: string, images: ImageContent[]): (TextContent | ImageContent)[] {
  return [{ type: "text", text }, ...images];
}

/** Text of an assistant message (text blocks joined). */
export function assistantText(content: readonly { type: string; text?: string }[]): string {
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}
