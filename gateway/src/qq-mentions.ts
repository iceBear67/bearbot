import type { QQMessageMention, QQRawMessage } from "@amatsuka/chat-adapter-qq";
import type { MessageLog } from "./message-log.ts";
import type { GatewayQQAdapter } from "./platforms.ts";

const QQ_HEX_OPENID = /^[0-9A-Fa-f]{32}$/;
const INBOUND_MENTION =
  /<qqbot-at-everyone\s*\/>|<@!?(?:all|everyone)>|<qqbot-at-user\s+id=(?:"([^"]+)"|'([^']+)')[^>]*\/>|<@!?([^>\s]+)>/gi;
const OUTBOUND_AT_USER_TAG = /^<qqbot-at-user\s+id=(?:"([^"]+)"|'([^']+)')[^>]*\/>/i;
const OUTBOUND_ANGLE_MENTION = /^<@!?([^>\s]+)>/;
const OUTBOUND_AT_ANGLE = /^@<([^>\s]+)>/;
const OUTBOUND_AT_KNOWN_NAMED = /^@([^\r\n<>]+?)<([^>\s]+)>/;
const OUTBOUND_AT_NAMED_ANGLE = /^@([^@\r\n<>]+)<([^>\s]+)>/;
const OUTBOUND_AT_NOSPACE_NAMED = /^@([^\s\r\n<>]*[^\s\r\n<>@])<([^>\s]+)>/;
const OUTBOUND_AT_BARE = /^@(?:qq:)?([A-Za-z0-9_-]+)(?![A-Za-z0-9._:/<-])/;
const EMAIL_PREFIX_CHAR = /[A-Za-z0-9._+-]/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

export interface QQMentionLookup {
  nameOf(openId: string): string | null;
  has(openId: string): boolean;
}

export function qqDisplayNameFromLog(openId: string, log: MessageLog): string | null {
  const sender = log.lastSender(`qq:${openId}`);
  return sender && sender.name !== "" && sender.name !== openId ? sender.name : null;
}

export function qqMentionLookup(adapter: GatewayQQAdapter, log: MessageLog): QQMentionLookup {
  return {
    nameOf: (openId) => adapter.cachedUserName(openId) ?? qqDisplayNameFromLog(openId, log),
    has: (openId) => adapter.hasUser(openId) || log.lastSender(`qq:${openId}`) !== undefined,
  };
}

function cleanDisplayName(value: string | undefined, openId: string): string | null {
  const trimmed = value?.replace(/[\r\n<>]+/g, " ").trim();
  return !trimmed || trimmed === openId ? null : trimmed;
}

function mentionDisplayName(mention: QQMessageMention, openId: string, botUserName: string): string | null {
  return (
    cleanDisplayName(mention.member_nickname, openId) ??
    cleanDisplayName(mention.username, openId) ??
    cleanDisplayName(mention.nickname, openId) ??
    cleanDisplayName(mention.nick, openId) ??
    (mention.is_you === true ? cleanDisplayName(botUserName, openId) : null)
  );
}

function mentionIds(mention: QQMessageMention): string[] {
  return [...new Set([mention.member_openid, mention.id, mention.user_openid].map((s) => s?.trim()).filter((s): s is string => !!s))];
}

export function rememberQQUsers(
  adapter: GatewayQQAdapter,
  raw: QQRawMessage,
  authorId: string,
  authorName: string,
  botUserName: string,
): void {
  if (authorId !== "" && authorId !== "unknown") adapter.rememberUser(authorId, cleanDisplayName(authorName, authorId));
  for (const mention of raw.mentions ?? []) {
    for (const id of mentionIds(mention)) adapter.rememberUser(id, mentionDisplayName(mention, id, botUserName));
  }
}

export function expandQQInboundMentions(text: string, raw: QQRawMessage, botUserName: string, lookup: QQMentionLookup): string {
  if (!text.includes("<")) return text;
  const fromEvent = new Map<string, string>();
  for (const mention of raw.mentions ?? []) {
    for (const id of mentionIds(mention)) {
      const name = mentionDisplayName(mention, id, botUserName);
      if (name !== null) fromEvent.set(id, name);
    }
  }
  return text.replace(INBOUND_MENTION, (full, tagDouble?: string, tagSingle?: string, angleId?: string) => {
    const id = (tagDouble ?? tagSingle ?? angleId)?.trim();
    if (id === undefined) return "@全体成员";
    if (id === "") return full;
    const name = fromEvent.get(id) ?? lookup.nameOf(id);
    return name !== null ? `@${name}<${id}>` : `@<${id}>`;
  });
}

const stripQQPrefix = (rawId: string): string => (rawId.startsWith("qq:") ? rawId.slice(3) : rawId);
const isQQMemberId = (id: string, lookup: QQMentionLookup): boolean => QQ_HEX_OPENID.test(id) || lookup.has(id);
const formatMention = (id: string, displayName: string | null, mode: "markdown" | "plain", lookup: QQMentionLookup): string =>
  mode === "markdown" ? `<qqbot-at-user id="${id}" />` : `@${lookup.nameOf(id) ?? displayName ?? id}`;

function matchMentionAt(segment: string, i: number, mode: "markdown" | "plain", lookup: QQMentionLookup): { len: number; text: string } | null {
  const ch = segment[i]!;
  const rest = segment.slice(i);
  if (ch === "<") {
    const tag = OUTBOUND_AT_USER_TAG.exec(rest);
    if (tag) {
      const id = (tag[1] ?? tag[2] ?? "").trim();
      return { len: tag[0].length, text: id !== "" ? formatMention(id, null, mode, lookup) : tag[0] };
    }
    const angle = OUTBOUND_ANGLE_MENTION.exec(rest);
    if (angle) {
      const id = stripQQPrefix(angle[1]!);
      if (isQQMemberId(id, lookup)) return { len: angle[0].length, text: formatMention(id, null, mode, lookup) };
    }
    return null;
  }
  if (i > 0 && EMAIL_PREFIX_CHAR.test(segment[i - 1]!)) return null;
  const angle = OUTBOUND_AT_ANGLE.exec(rest);
  if (angle) {
    const id = stripQQPrefix(angle[1]!);
    if (isQQMemberId(id, lookup)) return { len: angle[0].length, text: formatMention(id, null, mode, lookup) };
  }
  const known = OUTBOUND_AT_KNOWN_NAMED.exec(rest);
  if (known) {
    const id = stripQQPrefix(known[2]!);
    if (isQQMemberId(id, lookup) && known[1]! === lookup.nameOf(id)) {
      return { len: known[0].length, text: formatMention(id, known[1]!, mode, lookup) };
    }
  }
  const bare = OUTBOUND_AT_BARE.exec(rest);
  if (bare && isQQMemberId(bare[1]!, lookup)) {
    return { len: bare[0].length, text: formatMention(bare[1]!, null, mode, lookup) };
  }
  const named = OUTBOUND_AT_NAMED_ANGLE.exec(rest) ?? OUTBOUND_AT_NOSPACE_NAMED.exec(rest);
  if (named) {
    const id = stripQQPrefix(named[2]!);
    if (isQQMemberId(id, lookup)) return { len: named[0].length, text: formatMention(id, named[1]!, mode, lookup) };
  }
  return null;
}

function rewriteSegment(segment: string, mode: "markdown" | "plain", lookup: QQMentionLookup): string {
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === "<" || ch === "@") {
      const matched = matchMentionAt(segment, i, mode, lookup);
      if (matched) {
        out += matched.text;
        i += matched.len;
      } else {
        out += ch;
        i += 1;
      }
      continue;
    }
    const nextAt = segment.indexOf("@", i);
    const nextLt = segment.indexOf("<", i);
    const next = nextAt === -1 ? nextLt : nextLt === -1 ? nextAt : Math.min(nextAt, nextLt);
    if (next === -1) return out + segment.slice(i);
    out += segment.slice(i, next);
    i = next;
  }
  return out;
}

function findClosingTicks(text: string, start: number, count: number): number {
  for (let pos = start; pos < text.length; ) {
    const next = text.indexOf("`", pos);
    if (next === -1) return -1;
    let end = next + 1;
    while (end < text.length && text[end] === "`") end += 1;
    if (end - next === count) return end;
    pos = end;
  }
  return -1;
}

function transformOutsideCode(text: string, transform: (segment: string) => string): string {
  let out = "";
  let openFence: string | null = null;
  let plainStart = 0;
  const flushPlain = (end: number): void => {
    if (end > plainStart) out += transform(text.slice(plainStart, end));
  };

  for (let i = 0; i < text.length; ) {
    if (i === 0 || text[i - 1] === "\n") {
      const nl = text.indexOf("\n", i);
      const lineEnd = nl === -1 ? text.length : nl + 1;
      const line = text.slice(i, nl === -1 ? text.length : nl);
      if (openFence !== null) {
        out += text.slice(i, lineEnd);
        const trimmed = line.trim();
        if (trimmed.length >= openFence.length && trimmed === openFence[0]!.repeat(trimmed.length)) openFence = null;
        i = plainStart = lineEnd;
        continue;
      }
      const marker = FENCE_OPEN.exec(line)?.[1] ?? null;
      if (marker !== null) {
        flushPlain(i);
        openFence = marker;
        out += text.slice(i, lineEnd);
        i = plainStart = lineEnd;
        continue;
      }
    }
    if (text[i] === "`") {
      let tickEnd = i + 1;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd += 1;
      flushPlain(i);
      const close = findClosingTicks(text, tickEnd, tickEnd - i);
      const next = close !== -1 ? close : tickEnd;
      out += text.slice(i, next);
      i = plainStart = next;
      continue;
    }
    i += 1;
  }
  flushPlain(text.length);
  return out;
}

export function formatQQOutboundMentions(text: string, mode: "markdown" | "plain", lookup: QQMentionLookup): string {
  if (!text.includes("@") && !text.includes("<")) return text;
  return transformOutsideCode(text, (segment) => rewriteSegment(segment, mode, lookup));
}
