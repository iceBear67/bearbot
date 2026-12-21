import { closeSync, constants, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { QQAdapter } from "@amatsuka/chat-adapter-qq";
import { SlackAdapter } from "@chat-adapter/slack";
import { TelegramAdapter, TelegramFormatConverter } from "@chat-adapter/telegram";
import type { Adapter, AdapterPostableMessage, CardElement, FileUpload, RawMessage } from "chat";
import mime from "mime";
import type { PinoLogger } from "./log.ts";
import type { MessageLog } from "./message-log.ts";
import { GatewayQQAdapter, type Platforms } from "./platforms.ts";
import { formatQQOutboundMentions, qqMentionLookup } from "./qq-mentions.ts";
import type { Repo } from "./repo.ts";
import { openNoFollow, type OpenedFile } from "./safe-open.ts";
import type { AttachmentType, OutboundPayload, WireAttachment } from "./types.ts";

export const TELEGRAM_TEXT_LIMIT = 4096;
export const TELEGRAM_CAPTION_LIMIT = 1024;
const TELEGRAM_MEDIA_GROUP_MAX = 10;
export const SLACK_MARKDOWN_LIMIT = 12_000;
export const SLACK_TEXT_LIMIT = 40_000;

export class OutboundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundError";
  }
}

export type LoadedFile = { data: Buffer; filename: string; mimeType?: string };
export type PostContent = { markdown?: string; text?: string; card?: CardElement; files?: LoadedFile[]; replyTo?: string };

type QQSendResponse = { ext_info?: { ref_idx?: string } };
type Part = { message: AdapterPostableMessage; text: string; files: LoadedFile[]; card?: CardElement };

const qqPlain = (adapter: Adapter): boolean => adapter instanceof GatewayQQAdapter && !adapter.markdown;
const toUpload = (f: LoadedFile): FileUpload =>
  f.mimeType ? { data: f.data, filename: f.filename, mimeType: f.mimeType } : { data: f.data, filename: f.filename };
const makePart = (text: string, files: LoadedFile[], plain: boolean): Part => ({
  message: plain ? { raw: text, files: files.map(toUpload) } : { markdown: text, files: files.map(toUpload) },
  text,
  files,
});

export function attachmentTypeOf(mimeType: string | undefined): AttachmentType {
  if (mimeType?.startsWith("image/")) return "image";
  if (mimeType?.startsWith("audio/")) return "audio";
  if (mimeType?.startsWith("video/")) return "video";
  return "file";
}

const fenceMarker = (line: string): string | null => /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? null;

function longestPrefix(text: string, fits: (s: string) => boolean): string {
  const cps = Array.from(text);
  if (!fits(cps[0]!)) throw new OutboundError("文本中的单个字符超过平台长度限制");
  let lo = 1;
  let hi = cps.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(cps.slice(0, mid).join(""))) lo = mid;
    else hi = mid - 1;
  }
  return cps.slice(0, lo).join("");
}

export function splitText(text: string, limit: number, measure: (s: string) => number, markdown: boolean): string[] {
  if (measure(text) <= limit) return [text];
  const parts: string[] = [];
  let cur: string[] = [];
  let startFence: string | null = null;
  let openFence: string | null = null;

  const render = (ls: string[], fenceAtEnd: string | null): string => {
    const body = (startFence !== null ? [startFence, ...ls] : ls).join("\n");
    return fenceAtEnd !== null ? `${body}\n${fenceMarker(fenceAtEnd)}` : body;
  };
  const fenceAfter = (fence: string | null, line: string): string | null => {
    if (!markdown) return null;
    const marker = fenceMarker(line);
    if (marker === null) return fence;
    if (fence === null) return line.trim();
    const open = fenceMarker(fence)!;
    return line.trim() === marker && marker[0] === open[0] && marker.length >= open.length ? null : fence;
  };
  const flush = (): void => {
    const part = render(cur, openFence).trimEnd();
    if (part.trim() !== "") parts.push(part);
    startFence = openFence;
    cur = [];
  };

  for (const line of text.split("\n")) {
    const nextFence = fenceAfter(openFence, line);
    if (measure(render([...cur, line], nextFence)) <= limit) {
      cur.push(line);
      openFence = nextFence;
      continue;
    }
    if (openFence !== null && nextFence === null) {
      if (cur.length > 0) flush();
      startFence = openFence = null;
      continue;
    }
    if (cur.length > 0) {
      flush();
      if (measure(render([line], nextFence)) <= limit) {
        cur.push(line);
        openFence = nextFence;
        continue;
      }
    }
    let rest = line;
    while (measure(render([rest], nextFence)) > limit) {
      const head = longestPrefix(rest, (p) => measure(render([p], openFence)) <= limit);
      cur.push(head);
      flush();
      rest = rest.slice(head.length);
    }
    cur.push(rest);
    openFence = nextFence;
  }
  if (cur.length > 0) flush();
  return parts;
}

export function parseRef(ref: string): { threadId: string; messageId: string } {
  const i = ref.indexOf("|");
  if (i <= 0 || i === ref.length - 1) throw new OutboundError(`消息引用格式不正确：${ref}`);
  return { threadId: ref.slice(0, i), messageId: ref.slice(i + 1) };
}

export class Outbound {
  private inflight = 0;
  private idleWaiters: (() => void)[] = [];
  private readonly telegramConverter = new TelegramFormatConverter();

  constructor(
    private readonly platforms: Platforms,
    private readonly log: MessageLog,
    private readonly repo: Repo,
    private readonly logger: PinoLogger,
    private readonly workspaceDir: string,
  ) {}

  whenIdle(): Promise<void> {
    return this.inflight === 0 ? Promise.resolve() : new Promise((r) => this.idleWaiters.push(r));
  }

  private async track<T>(fn: () => Promise<T>): Promise<T> {
    this.inflight += 1;
    try {
      return await fn();
    } finally {
      if (--this.inflight === 0) for (const w of this.idleWaiters.splice(0)) w();
    }
  }

  private withRef(ref: string, fn: (adapter: Adapter, threadId: string, messageId: string) => Promise<void>): Promise<void> {
    return this.track(async () => {
      const { threadId, messageId } = parseRef(ref);
      await fn(this.adapterOf(threadId), threadId, messageId);
    });
  }

  adapterOf(id: string): Adapter {
    const adapter = this.platforms.adapterFor(id);
    if (!adapter) throw new OutboundError(`平台没有启用：${id}`);
    return adapter;
  }

  /** The real path must be inside the workspace directory. */
  loadWorkspaceFile(path: string, name?: string): LoadedFile {
    const workspace = realpathSync(this.workspaceDir);
    const absolute = isAbsolute(path) ? path : resolve(workspace, path);
    const inWorkspace = (p: string): boolean => p === workspace || p.startsWith(workspace + sep);
    let real: string;
    try {
      real = realpathSync(absolute);
    } catch (e) {
      throw new OutboundError(`无法读取文件 ${path}：${(e as Error).message}`);
    }
    if (!inWorkspace(real)) throw new OutboundError(`文件不在工作区目录内：${path}`);
    let opened: OpenedFile;
    try {
      opened = openNoFollow(real, constants.O_RDONLY);
    } catch (e) {
      throw new OutboundError(`无法读取文件 ${path}：${(e as Error).message}`);
    }
    try {
      if (!inWorkspace(opened.path)) throw new OutboundError(`文件不在工作区目录内：${path}`);
      if (!opened.stats.isFile()) throw new OutboundError(`不是普通文件：${path}`);
      const filename = name || basename(absolute);
      return { data: readFileSync(opened.fd), filename, mimeType: mime.getType(filename) ?? undefined };
    } finally {
      closeSync(opened.fd);
    }
  }

  private parts(adapter: Adapter, content: PostContent): Part[] {
    const plain = content.markdown === undefined;
    const text = content.markdown ?? content.text ?? "";
    const files = content.files ?? [];
    const parts: Part[] = [];
    if (adapter.name === "telegram") {
      const measure = plain ? (s: string) => s.length : (s: string) => this.telegramConverter.fromMarkdown(s).length;
      const batches: LoadedFile[][] = [];
      for (let i = 0; i < files.length; i += TELEGRAM_MEDIA_GROUP_MAX) batches.push(files.slice(i, i + TELEGRAM_MEDIA_GROUP_MAX));
      if (batches.length > 0 && (text === "" || measure(text) <= TELEGRAM_CAPTION_LIMIT)) {
        batches.forEach((b, i) => parts.push(makePart(i === 0 ? text : "", b, plain)));
      } else {
        if (text !== "") for (const t of splitText(text, TELEGRAM_TEXT_LIMIT, measure, !plain)) parts.push(makePart(t, [], plain));
        for (const b of batches) parts.push(makePart("", b, plain));
      }
    } else if (adapter.name === "slack") {
      const segments = splitText(text, plain ? SLACK_TEXT_LIMIT : SLACK_MARKDOWN_LIMIT, (s) => s.length, !plain);
      if (segments.length === 0) {
        if (files.length > 0) parts.push(makePart("", files, plain));
      } else {
        segments.forEach((t, i) => parts.push(makePart(t, i === 0 ? files : [], plain)));
      }
    } else if (adapter.name === "qq") {
      const p = plain || qqPlain(adapter);
      if (text !== "") parts.push(makePart(text, [], p));
      for (const file of files) parts.push(makePart("", [file], p));
    } else if (text !== "" || files.length > 0) {
      parts.push(makePart(text, files, plain || qqPlain(adapter)));
    }
    if (content.card) parts.push({ message: { card: content.card }, text: "", files: [], card: content.card });
    return parts;
  }

  post(target: string, content: PostContent): Promise<string> {
    return this.track(async () => {
      const adapter = this.adapterOf(target);
      const parts = this.parts(adapter, content);
      if (parts.length === 0) throw new OutboundError("没有要发送的内容");
      const channelId = adapter.channelIdFromThreadId(target);
      const channel = { id: channelId, name: this.repo.binding(channelId)?.channelName ?? undefined, isDM: adapter.isDM?.(target) ?? false };

      let quote: string | null = null;
      if (content.replyTo && adapter instanceof QQAdapter) {
        const row = this.log.findMessage(target, content.replyTo);
        if (!row) throw new OutboundError(`找不到要回复的消息：${content.replyTo}`);
        quote = row.quoteId;
        if (quote === null) {
          this.logger.info({ target, replyTo: content.replyTo }, "QQ gave no quote index for the replied-to message, sent without a quote");
        } else if (parts[0]!.card) {
          throw new OutboundError("QQ 不能引用回复卡片消息");
        }
      }
      let slackTarget: string | null = null;
      if (content.replyTo && adapter instanceof SlackAdapter) {
        const row =
          channelId === target ? this.log.findMessageInChannel(target, content.replyTo) : this.log.findMessage(target, content.replyTo);
        if (!row) throw new OutboundError(`找不到要回复的消息：${content.replyTo}`);
        const decoded = adapter.decodeThreadId(row.threadId);
        slackTarget = adapter.encodeThreadId({ channel: decoded.channel, threadTs: decoded.threadTs || row.messageId });
      }
      const qqLookup = adapter instanceof GatewayQQAdapter ? qqMentionLookup(adapter, this.log) : null;
      let first: string | null = null;
      for (const [i, part] of parts.entries()) {
        let sent: RawMessage<unknown>;
        if (i === 0 && content.replyTo && adapter instanceof TelegramAdapter) {
          sent = await adapter.postMessage(target, part.message, content.replyTo);
        } else if (slackTarget !== null) {
          sent = await adapter.postMessage(slackTarget, part.message);
        } else if (i === 0 && quote !== null && adapter instanceof QQAdapter) {
          const rawText = qqLookup ? formatQQOutboundMentions(part.text, "plain", qqLookup) : part.text;
          sent = await adapter.postQQMessage(target, { raw: rawText, files: part.files.map(toUpload) }, {
            messageReference: { message_id: quote, ignore_get_message_error: true },
          });
        } else if (qqLookup && !part.card) {
          const isPlain = content.markdown === undefined || qqPlain(adapter);
          const formatted = formatQQOutboundMentions(part.text, !channel.isDM && !isPlain ? "markdown" : "plain", qqLookup);
          sent = await adapter.postMessage(target, makePart(formatted, part.files, isPlain).message);
        } else {
          sent = await adapter.postMessage(target, part.message);
        }
        const threadId = sent.threadId || target;
        const payload: OutboundPayload = {
          platform: adapter.name,
          channel,
          text: part.text,
          attachments: part.files.map(
            (f): WireAttachment => ({ type: attachmentTypeOf(f.mimeType), name: f.filename, size: f.data.length, mimeType: f.mimeType }),
          ),
          ...(part.card ? { card: part.card } : {}),
        };
        const quoteId = adapter instanceof QQAdapter ? ((sent.raw as QQSendResponse).ext_info?.ref_idx ?? null) : null;
        this.log.insertOutbound({ threadId, channelId, messageId: sent.id, payload, quoteId });
        first ??= `${threadId}|${sent.id}`;
      }
      return first!;
    });
  }

  postNotice(target: string, text: string): void {
    this.post(target, { text }).catch((e: unknown) => this.logger.error({ target, err: e }, "sending a notice failed"));
  }

  edit(ref: string, content: { markdown?: string; card?: CardElement }): Promise<void> {
    return this.withRef(ref, async (adapter, threadId, messageId) => {
      if (content.card) await adapter.editMessage(threadId, messageId, { card: content.card });
      else if (content.markdown !== undefined) {
        await adapter.editMessage(threadId, messageId, qqPlain(adapter) ? { raw: content.markdown } : { markdown: content.markdown });
      } else throw new OutboundError("edit 需要 markdown 或 card");
    });
  }

  delete(ref: string): Promise<void> {
    return this.withRef(ref, (adapter, threadId, messageId) => adapter.deleteMessage(threadId, messageId));
  }

  react(ref: string, emoji: string, remove: boolean): Promise<void> {
    return this.withRef(ref, (adapter, threadId, messageId) =>
      remove ? adapter.removeReaction(threadId, messageId, emoji) : adapter.addReaction(threadId, messageId, emoji),
    );
  }

  typing(target: string): Promise<void> {
    return this.track(() => this.adapterOf(target).startTyping(target));
  }
}
