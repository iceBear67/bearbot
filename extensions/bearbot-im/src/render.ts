import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { InboundMessage, Role } from "../../../sdk/index.ts";
import type { WireAttachment, WireMessage } from "./gateway-client.ts";

// Every user-controlled string is escaped; role attributes are written only here.

export const escapeText = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const escapeAttr = (text: string): string => escapeText(text).replace(/"/g, "&quot;");
export const foldLineBreaks = (text: string): string => text.replace(/\r\n|\r|\n/g, "\\n");

const pad = (n: number): string => String(n).padStart(2, "0");

export function localIso(d: Date): string {
  const offset = -d.getTimezoneOffset();
  const abs = Math.abs(offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${offset >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const ISO_PREFIX = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/;

function splitTime(time: string): [date: string, clock: string] {
  const m = ISO_PREFIX.exec(time);
  if (!m) throw new Error(`消息时间不是 ISO 8601 格式：${time}`);
  return [m[1], m[2]];
}

export function timeLabel(time: string, refDate: string): string {
  const [date, clock] = splitTime(time);
  return date === refDate ? clock : `${date} ${clock}`;
}

function cloneMeta(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(cloneMeta(item, seen));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) out[k] = cloneMeta(v, seen);
  return out;
}

export function cloneMessage(m: InboundMessage): InboundMessage {
  return {
    ...m,
    seq: [...m.seq],
    channel: { ...m.channel },
    sender: { ...m.sender },
    attachments: m.attachments.map((a) => ({ ...a })),
    context: m.context.map((e) => ({ ...e })),
    meta: cloneMeta(m.meta) as Record<string, unknown>,
    ...(m.replyTo ? { replyTo: { ...m.replyTo } } : {}),
    ...(m.command ? { command: { ...m.command } } : {}),
    ...(m.reaction ? { reaction: { ...m.reaction } } : {}),
  };
}

export function messageFromWire(wire: WireMessage): InboundMessage {
  const { direction: _dir, steer, ...rest } = wire;
  return cloneMessage({ ...rest, ...(steer ? { steer: true as const } : {}), context: [], meta: {} });
}

type AttrPair = [string, string | number | boolean | null | undefined];

const formatAttrs = (pairs: readonly AttrPair[]): string =>
  pairs
    .filter((p): p is [string, string | number | boolean] => p[1] !== null && p[1] !== undefined)
    .map(([name, value]) => ` ${name}="${escapeAttr(String(value))}"`)
    .join("");

const QQ_PREFIX = "qq:";
const QQ_SHORT_CHARS = 3;

export class SenderIdDisplay {
  private readonly seen = new Set<string>();
  reset(): void { this.seen.clear(); }

  format(name: string, id: string): string {
    if (id.startsWith(QQ_PREFIX)) {
      const body = id.slice(QQ_PREFIX.length);
      if (body.length > QQ_SHORT_CHARS * 2 + 2 && !body.includes("/")) {
        if (this.seen.has(id)) return `${name} (${QQ_PREFIX}${body.slice(0, QQ_SHORT_CHARS)}..${body.slice(-QQ_SHORT_CHARS)})`;
        this.seen.add(id);
      }
    }
    return `${name} (${id})`;
  }
}

export const renderChannel = (m: Pick<InboundMessage, "channel" | "platform">): string =>
  `<channel${formatAttrs([["id", m.channel.id], ["platform", m.platform], ["name", m.channel.name || undefined], ["type", m.channel.isDM ? "dm" : "group"]])}/>`;

function renderAttachment(a: WireAttachment | InboundMessage["attachments"][number], singleLine = false): string {
  const clean = (v: string | undefined) => (v !== undefined && singleLine ? foldLineBreaks(v) : v);
  return `<attachment${formatAttrs([
    ["type", a.type], ["path", clean(a.path)], ["name", clean(a.name)],
    ["size", a.size], ["mime-type", clean(a.mimeType)], ["error", clean(a.error)],
  ])}/>`;
}

export function renderMessage(m: InboundMessage, extraAttrs: Record<string, string> = {}, ids = new SenderIdDisplay()): string {
  const attrs: AttrPair[] = [
    ["id", m.id], ["from", ids.format(m.sender.name, m.sender.id)], ["sender-role", m.sender.role],
    ["time", m.time], ["mention", m.mentionsBot], ["bot", m.sender.isBot || undefined], ["edited", m.edited || undefined],
  ];
  if (m.kind === "command" && m.command) attrs.push(["command", m.command.name], ["args", m.command.args]);
  if (m.kind === "reaction" && m.reaction) {
    attrs.push(["kind", "reaction"], ["emoji", m.reaction.emoji], ["added", m.reaction.added], ["message-id", m.reaction.messageId]);
  }
  attrs.push(...Object.entries(extraAttrs));
  return [
    `<message${formatAttrs(attrs)}>`,
    ...(m.replyTo ? [`<reply-to${formatAttrs([["from", ids.format(m.replyTo.name, m.replyTo.sender)]])}>${escapeText(m.replyTo.text)}</reply-to>`] : []),
    ...(m.text !== "" ? [escapeText(m.text)] : []),
    ...m.attachments.map((a) => renderAttachment(a)),
    "</message>",
  ].join("\n");
}

export function renderObservedLine(m: InboundMessage, refDate: string, queued = false, ids = new SenderIdDisplay()): string {
  const marks = [
    m.platform !== "qq" && (m.kind === "message" || m.kind === "command") && m.id !== "" ? `（消息 ${m.id}）` : "",
    m.sender.isBot ? "（机器人）" : "",
    m.edited ? "（已编辑）" : "",
    m.stale ? "（过期）" : "",
    queued ? "（排队中）" : "",
  ].join("");
  const body = m.kind === "reaction" && m.reaction
    ? `[${m.reaction.added ? "添加了表情" : "移除了表情"} ${m.reaction.emoji}，消息 ${m.reaction.messageId}]`
    : m.text;
  const head = foldLineBreaks(`[${timeLabel(m.time, refDate)}] ${escapeText(ids.format(m.sender.name, m.sender.id))}${marks}`);
  return [`${head}: ${escapeText(foldLineBreaks(body))}`, ...m.attachments.map((a) => renderAttachment(a, true))].join("\n");
}

export function renderQueuedSummary(queued: InboundMessage[], summary: string, ids = new SenderIdDisplay()): string {
  const seen = new Set<string>();
  const senders: string[] = [];
  for (const m of queued) {
    if (!seen.has(m.sender.id)) { seen.add(m.sender.id); senders.push(ids.format(m.sender.name, m.sender.id)); }
  }
  return `[排队中的 ${queued.length} 条消息的摘要，来自 ${escapeText(foldLineBreaks(senders.join("、")))}]: ${escapeText(foldLineBreaks(summary))}`;
}

export const refDateOf = (messages: InboundMessage[], now: Date): string =>
  splitTime(messages.at(-1)?.time ?? localIso(now))[0];

export interface MessageTurnInput {
  role: Role; origin: string; messages: InboundMessage[]; observed: InboundMessage[]; queued: InboundMessage[];
  queuedSummary?: string; kind?: "steer"; now?: Date; senderIds?: SenderIdDisplay;
}

export function renderMessageTurn(input: MessageTurnInput): string {
  const fresh = input.messages.filter((m) => !m.stale);
  const observed = [...input.observed, ...input.messages.filter((m) => m.stale)];
  const first = input.messages[0] ?? input.observed[0];
  if (!first) throw new Error("回合中没有任何消息");
  const refDate = refDateOf(fresh.length > 0 ? fresh : observed, input.now ?? new Date());
  const ids = input.senderIds ?? new SenderIdDisplay();
  const observedLines = observed.length === 0 && input.queued.length === 0 ? [] : [
    "<observed>",
    ...observed.map((m) => renderObservedLine(m, refDate, false, ids)),
    ...(input.queuedSummary !== undefined && input.queued.length > 0
      ? [renderQueuedSummary(input.queued, input.queuedSummary, ids)]
      : input.queued.map((m) => renderObservedLine(m, refDate, true, ids))),
    "</observed>",
  ];
  return [
    `<bearbot-turn${formatAttrs([["role", input.role], ["origin", input.origin], ["kind", input.kind]])}>`,
    renderChannel(first),
    ...observedLines,
    ...fresh.map((m) => renderMessage(m, {}, ids)),
    ...input.messages.flatMap((m) => m.context.map((e) => `<context${formatAttrs([["from", e.from]])}>${escapeText(e.text)}</context>`)),
    "</bearbot-turn>",
  ].join("\n");
}

export interface PromptTurnInput {
  role: "admin" | "member"; origin: string | null; extension: string; text: string;
  channel: Pick<InboundMessage, "channel" | "platform"> | null;
}

export const renderPromptTurn = (input: PromptTurnInput): string => [
  `<bearbot-turn${formatAttrs([["role", input.role], ["origin", input.origin], ["kind", "prompt"], ["extension", input.extension]])}>`,
  ...(input.channel ? [renderChannel(input.channel)] : []),
  "<prompt>",
  escapeText(input.text),
  "</prompt>",
  "</bearbot-turn>",
].join("\n");

export interface SystemTurnInput {
  kind: "applied" | "incident" | "rollback"; origin: string | null; attrs?: [string, string | null][]; body: string[];
}

export const renderSystemTurn = (input: SystemTurnInput): string => [
  `<bearbot-turn${formatAttrs([["kind", input.kind], ["role", "system"], ["origin", input.origin], ...(input.attrs ?? [])])}>`,
  ...input.body.map(escapeText),
  "</bearbot-turn>",
].join("\n");

export const collectImages = (messages: InboundMessage[]): ImageContent[] =>
  messages.flatMap((m) => (m.attachments as WireAttachment[])
    .filter((a): a is WireAttachment & { data: string; mimeType: string } => a.type === "image" && a.data !== undefined && a.mimeType !== undefined)
    .map((a) => ({ type: "image" as const, data: a.data, mimeType: a.mimeType })));

export const imageContent = (data: Buffer, mimeType: string): ImageContent =>
  ({ type: "image", data: data.toString("base64"), mimeType });

export const userContent = (text: string, images: ImageContent[]): (TextContent | ImageContent)[] =>
  [{ type: "text", text }, ...images];

export const assistantText = (content: readonly { type: string; text?: string }[]): string =>
  content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
