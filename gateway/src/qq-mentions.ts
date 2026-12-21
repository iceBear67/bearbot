import type { QQMessageMention, QQRawMessage } from "@amatsuka/chat-adapter-qq";
import type { MessageLog } from "./message-log.ts";
import type { GatewayQQAdapter } from "./platforms.ts";

/** Standard QQ openid: 32 hexadecimal characters. */
const QQ_HEX_OPENID = /^[0-9A-Fa-f]{32}$/;

/** Inbound QQ mention tags in message content (`<@openid>`, `<@!openid>`, `<@all>`, `<qqbot-at-user .../>`, `<qqbot-at-everyone />`). */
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
  /** Known display name for a QQ openid (excluding the raw id itself), or null. */
  nameOf(openId: string): string | null;
  /** Whether this openid has been seen as a QQ user. */
  has(openId: string): boolean;
}

/** Builds a lookup backed by GatewayQQAdapter's in-memory cache and SQLite message_log. */
export function qqMentionLookup(adapter: GatewayQQAdapter, log: MessageLog): QQMentionLookup {
  return {
    nameOf(openId: string): string | null {
      const cached = adapter.cachedUserName(openId);
      if (cached !== null) {
        return cached;
      }
      const sender = log.lastSender(`qq:${openId}`);
      return sender && sender.name !== "" && sender.name !== openId ? sender.name : null;
    },
    has(openId: string): boolean {
      return adapter.hasUser(openId) || log.lastSender(`qq:${openId}`) !== undefined;
    },
  };
}

function cleanDisplayName(value: string | undefined, openId: string): string | null {
  const trimmed = value?.replace(/[\r\n<>]+/g, " ").trim();
  if (!trimmed || trimmed === openId) {
    return null;
  }
  return trimmed;
}

function mentionDisplayName(mention: QQMessageMention, openId: string, botUserName: string): string | null {
  const name =
    cleanDisplayName(mention.member_nickname, openId) ??
    cleanDisplayName(mention.username, openId) ??
    cleanDisplayName(mention.nickname, openId) ??
    cleanDisplayName(mention.nick, openId);
  if (name !== null) {
    return name;
  }
  return mention.is_you === true ? cleanDisplayName(botUserName, openId) : null;
}

function mentionIds(mention: QQMessageMention): string[] {
  const ids: string[] = [];
  for (const candidate of [mention.member_openid, mention.id, mention.user_openid]) {
    const trimmed = candidate?.trim();
    if (trimmed && !ids.includes(trimmed)) {
      ids.push(trimmed);
    }
  }
  return ids;
}

/** Records the sender and any mentioned users from a QQ event into the adapter's name cache. */
export function rememberQQUsers(
  adapter: GatewayQQAdapter,
  raw: QQRawMessage,
  authorId: string,
  authorName: string,
  botUserName: string,
): void {
  if (authorId !== "" && authorId !== "unknown") {
    adapter.rememberUser(authorId, cleanDisplayName(authorName, authorId));
  }
  for (const mention of raw.mentions ?? []) {
    for (const id of mentionIds(mention)) {
      adapter.rememberUser(id, mentionDisplayName(mention, id, botUserName));
    }
  }
}

/**
 * Expands QQ inbound mention markup (`<@openid>`, `<qqbot-at-user id="..." />`, `<@all>`) into `@用户名<openid>`
 * (or `@<openid>` when no name is known, and `@全体成员` for everyone).
 */
export function expandQQInboundMentions(
  text: string,
  raw: QQRawMessage,
  botUserName: string,
  lookup: QQMentionLookup,
): string {
  if (!text.includes("<")) {
    return text;
  }
  const fromEvent = new Map<string, string>();
  for (const mention of raw.mentions ?? []) {
    for (const id of mentionIds(mention)) {
      const name = mentionDisplayName(mention, id, botUserName);
      if (name !== null) {
        fromEvent.set(id, name);
      }
    }
  }
  return text.replace(INBOUND_MENTION, (full, tagDouble?: string, tagSingle?: string, angleId?: string) => {
    const id = (tagDouble ?? tagSingle ?? angleId)?.trim();
    if (id === undefined) {
      return "@全体成员";
    }
    if (id === "") {
      return full;
    }
    const name = fromEvent.get(id) ?? lookup.nameOf(id);
    return name !== null ? `@${name}<${id}>` : `@<${id}>`;
  });
}

function stripQQPrefix(rawId: string): string {
  return rawId.startsWith("qq:") ? rawId.slice("qq:".length) : rawId;
}

function isQQMemberId(id: string, lookup: QQMentionLookup): boolean {
  return QQ_HEX_OPENID.test(id) || lookup.has(id);
}

function formatMention(id: string, displayName: string | null, mode: "markdown" | "plain", lookup: QQMentionLookup): string {
  if (mode === "markdown") {
    return `<qqbot-at-user id="${id}" />`;
  }
  const name = lookup.nameOf(id) ?? displayName ?? id;
  return `@${name}`;
}

function rewriteSegment(segment: string, mode: "markdown" | "plain", lookup: QQMentionLookup): string {
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === "<") {
      const rest = segment.slice(i);
      const tag = OUTBOUND_AT_USER_TAG.exec(rest);
      if (tag) {
        const id = (tag[1] ?? tag[2] ?? "").trim();
        out += id !== "" ? formatMention(id, null, mode, lookup) : tag[0];
        i += tag[0].length;
        continue;
      }
      const angle = OUTBOUND_ANGLE_MENTION.exec(rest);
      if (angle) {
        const id = stripQQPrefix(angle[1]!);
        if (isQQMemberId(id, lookup)) {
          out += formatMention(id, null, mode, lookup);
          i += angle[0].length;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "@") {
      if (i > 0 && EMAIL_PREFIX_CHAR.test(segment[i - 1]!)) {
        out += ch;
        i += 1;
        continue;
      }
      const rest = segment.slice(i);
      const atAngle = OUTBOUND_AT_ANGLE.exec(rest);
      if (atAngle) {
        const id = stripQQPrefix(atAngle[1]!);
        if (isQQMemberId(id, lookup)) {
          out += formatMention(id, null, mode, lookup);
          i += atAngle[0].length;
          continue;
        }
      }
      const knownNamed = OUTBOUND_AT_KNOWN_NAMED.exec(rest);
      if (knownNamed) {
        const namePart = knownNamed[1]!;
        const id = stripQQPrefix(knownNamed[2]!);
        if (isQQMemberId(id, lookup) && namePart === lookup.nameOf(id)) {
          out += formatMention(id, namePart, mode, lookup);
          i += knownNamed[0].length;
          continue;
        }
      }
      const bare = OUTBOUND_AT_BARE.exec(rest);
      if (bare) {
        const id = bare[1]!;
        if (isQQMemberId(id, lookup)) {
          out += formatMention(id, null, mode, lookup);
          i += bare[0].length;
          continue;
        }
      }
      const named = OUTBOUND_AT_NAMED_ANGLE.exec(rest) ?? OUTBOUND_AT_NOSPACE_NAMED.exec(rest);
      if (named) {
        const namePart = named[1]!;
        const id = stripQQPrefix(named[2]!);
        if (isQQMemberId(id, lookup)) {
          out += formatMention(id, namePart, mode, lookup);
          i += named[0].length;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }
    const nextAt = segment.indexOf("@", i);
    const nextLt = segment.indexOf("<", i);
    const next =
      nextAt === -1 ? nextLt : nextLt === -1 ? nextAt : Math.min(nextAt, nextLt);
    if (next === -1) {
      out += segment.slice(i);
      break;
    }
    out += segment.slice(i, next);
    i = next;
  }
  return out;
}

function fenceMarker(line: string): string | null {
  const m = FENCE_OPEN.exec(line);
  return m ? m[1]! : null;
}

function closesFence(openFence: string, line: string): boolean {
  const trimmed = line.trim();
  const ch = openFence[0]!;
  if (trimmed.length < openFence.length) {
    return false;
  }
  for (const c of trimmed) {
    if (c !== ch) {
      return false;
    }
  }
  return true;
}

/** Transforms segments outside fenced code blocks and inline code spans. */
function transformOutsideCode(text: string, transform: (segment: string) => string): string {
  let out = "";
  let openFence: string | null = null;
  let plainStart = 0;
  let i = 0;

  const flushPlain = (end: number): void => {
    if (end > plainStart) {
      out += transform(text.slice(plainStart, end));
    }
  };

  while (i < text.length) {
    if (i === 0 || text[i - 1] === "\n") {
      const nl = text.indexOf("\n", i);
      const lineEnd = nl === -1 ? text.length : nl + 1;
      const line = text.slice(i, nl === -1 ? text.length : nl);
      if (openFence !== null) {
        out += text.slice(i, lineEnd);
        if (closesFence(openFence, line)) {
          openFence = null;
        }
        i = lineEnd;
        plainStart = i;
        continue;
      }
      const marker = fenceMarker(line);
      if (marker !== null) {
        flushPlain(i);
        openFence = marker;
        out += text.slice(i, lineEnd);
        i = lineEnd;
        plainStart = i;
        continue;
      }
    }
    if (text[i] === "`") {
      let tickEnd = i + 1;
      while (tickEnd < text.length && text[tickEnd] === "`") {
        tickEnd += 1;
      }
      const tickCount = tickEnd - i;
      let close = tickEnd;
      let foundClose = -1;
      while (close < text.length) {
        const nextTick = text.indexOf("`", close);
        if (nextTick === -1) {
          break;
        }
        let end = nextTick + 1;
        while (end < text.length && text[end] === "`") {
          end += 1;
        }
        if (end - nextTick === tickCount) {
          foundClose = end;
          break;
        }
        close = end;
      }
      flushPlain(i);
      if (foundClose !== -1) {
        out += text.slice(i, foundClose);
        i = foundClose;
      } else {
        out += text.slice(i, tickEnd);
        i = tickEnd;
      }
      plainStart = i;
      continue;
    }
    i += 1;
  }
  flushPlain(text.length);
  return out;
}

/**
 * Rewrites QQ outbound mentions outside code blocks and inline code:
 * - `markdown` mode (QQ group msg_type=2): converts `@用户名<id>`, `@<id>`, `@id`, `<@id>` into `<qqbot-at-user id="..." />`.
 * - `plain` mode (QQ msg_type=0 or DM): strips raw `<id>` and `<qqbot-at-user .../>` into readable `@用户名` so raw tags never leak.
 */
export function formatQQOutboundMentions(text: string, mode: "markdown" | "plain", lookup: QQMentionLookup): string {
  if (!text.includes("@") && !text.includes("<")) {
    return text;
  }
  return transformOutsideCode(text, (segment) => rewriteSegment(segment, mode, lookup));
}
