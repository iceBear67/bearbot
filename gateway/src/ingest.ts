import { randomBytes } from "node:crypto";
import { constants, realpathSync, writeFile, type Stats } from "node:fs";
import { lstat, mkdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { downloadAttachment, toBuffer, type PlatformName } from "@chat-adapter/shared";
import type { TelegramChat, TelegramMessage } from "@chat-adapter/telegram";
import type { QQRawMessage } from "@amatsuka/chat-adapter-qq";
import type { ActionEvent, Adapter, Attachment, Author, Message, ReactionEvent, SlashCommandEvent, Thread } from "chat";
import mime from "mime";
import type { AgentState } from "./agent-state.ts";
import type { Btw } from "./btw.ts";
import type { CommandContext, Commands } from "./commands.ts";
import type { GatewayConfig } from "./config.ts";
import { safeFileName, type ConsoleRaw } from "./console-adapter.ts";
import { errorText, type PinoLogger } from "./log.ts";
import type { MessageLog } from "./message-log.ts";
import type { Outbound } from "./outbound.ts";
import { GatewayQQAdapter, GatewaySlackAdapter } from "./platforms.ts";
import { expandQQInboundMentions, qqMentionLookup, rememberQQUsers } from "./qq-mentions.ts";
import { CONSOLE_CHANNEL_NAME, CONSOLE_OPERATOR, type Repo } from "./repo.ts";
import { withOpenedNoFollow } from "./safe-open.ts";
import { isoLocal, localDate, raceTimeout } from "./time.ts";
import { TOKEN_LIKE, type Tokens } from "./tokens.ts";
import type { InboundPayload, Role, WireActionEvent, WireAttachment, WireMessage } from "./types.ts";

export interface Delivery {
  pump(): void;
  adminsChanged(): void;
  action(event: WireActionEvent): void;
}

class DownloadTimeout extends Error {}
type Sender = { identity: string; name: string; isBot: boolean };
type SlackMessage = { text?: string };

const QQ_LEADING_MENTION = /^(?:<@!?[^>\s]+>\s*|<qqbot-at-user\s+id=(?:"[^"]+"|'[^']+')[^>]*\/>\s*|@\S+\s+)/u;
const SLACK_LEADING_MENTION = /^(?:<@[^>\s|]+(?:\|[^>]*)?>|<![^>\s]+>)\s*/u;
const PREFIX_CMD = /^(\/bb|!bb|!steer)(?:@(\S+))?(?:\s([\s\S]*))?$/i;
const STEER_RE = /^!steer(?:@(\S+))?(?:\s([\s\S]*))?$/i;
const STEER_USAGE = "用法：!steer <文本>，把这条消息插入自己正在进行的回合";
const writeFd = promisify(writeFile);

function identityOf(platform: string, author: Author): string {
  if (platform === "qq" && author.userId === "unknown") throw new Error("QQ 事件中没有发送者的 openid，不处理这个事件");
  return `${platform}:${author.userId}`;
}

const nameOf = (author: Author): string => author.fullName || author.userName || author.userId;
const chatSender = (chat: TelegramChat) => ({ identity: `telegram:chat:${chat.id}`, name: chat.title ?? chat.username ?? String(chat.id) });

function senderOf(platform: string, author: Author, raw: unknown): Sender {
  if (platform === "telegram") {
    const chat = (raw as TelegramMessage).sender_chat;
    if (chat) return { ...chatSender(chat), isBot: false };
  }
  return { identity: identityOf(platform, author), name: nameOf(author), isBot: author.isBot === true };
}

const isTopicRootReply = (raw: TelegramMessage): boolean =>
  raw.is_topic_message === true && raw.reply_to_message?.message_id === raw.message_thread_id;

function stripLeading(text: string, pattern: RegExp): string {
  let out = text.trimStart();
  for (let m: RegExpExecArray | null; (m = pattern.exec(out)); ) out = out.slice(m[0].length).trimStart();
  return out;
}

function stripLeadingSlackMentionsFromParsed(parsedText: string, rawSlackText: string): string {
  let count = 0;
  for (let rest = rawSlackText.trimStart(), m: RegExpExecArray | null; (m = SLACK_LEADING_MENTION.exec(rest)); rest = rest.slice(m[0].length)) {
    count += 1;
  }
  if (count === 0) return parsedText;
  let out = parsedText.trimStart();
  for (let i = 0; i < count; i += 1) {
    const m = /^@\S+\s*/u.exec(out);
    if (!m) break;
    out = out.slice(m[0].length);
  }
  if (/^!steer(?:@\S+)?(?:\s|$)/i.test(out)) return out;
  const trimmed = parsedText.trimStart();
  if (trimmed.startsWith("@")) {
    const match = /(?:^|\s)(!steer(?:@\S+)?(?:\s[\s\S]*)?$)/i.exec(trimmed);
    if (match) return match[1]!;
  }
  return parsedText;
}

function rawTextOf(platform: string, message: Message): string {
  if (platform === "telegram") return (message.raw as TelegramMessage).text ?? (message.raw as TelegramMessage).caption ?? "";
  if (platform === "qq") {
    const raw = message.raw as QQRawMessage;
    return raw._chat_is_mention === true ? stripLeading(raw.content ?? "", QQ_LEADING_MENTION) : (raw.content ?? "");
  }
  if (platform === "slack") return stripLeading((message.raw as SlackMessage).text ?? "", SLACK_LEADING_MENTION);
  return message.text;
}

function parsedTextOf(platform: string, message: Message): string {
  if (platform === "qq" && (message.raw as QQRawMessage)._chat_is_mention === true) return stripLeading(message.text, QQ_LEADING_MENTION);
  if (platform === "slack") return stripLeadingSlackMentionsFromParsed(message.text, (message.raw as SlackMessage).text ?? "");
  return message.text;
}

function channelNameOf(platform: string, raw: unknown): string | null {
  if (platform === "telegram") {
    const chat = (raw as TelegramMessage).chat;
    const personal = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
    return chat.title ?? (personal || (chat.username ?? null));
  }
  return platform === "console" ? CONSOLE_CHANNEL_NAME : null;
}

function qqSceneExt(raw: unknown, key: string): string | null {
  const prefix = `${key}=`;
  const item = (raw as QQRawMessage).message_scene?.ext?.find((e) => e.startsWith(prefix));
  return item !== undefined ? item.slice(prefix.length) : null;
}

function qqQuoteIdOf(platform: string, raw: unknown): string | null {
  return platform === "qq" ? qqSceneExt(raw, "msg_idx") : null;
}

function replyTargetOf(platform: string, threadId: string, raw: unknown, replyTo: Message | undefined, log: MessageLog): CommandContext["replyTarget"] {
  if (platform === "telegram") {
    const message = raw as TelegramMessage;
    if (isTopicRootReply(message)) return null;
    if (message.reply_to_message?.sender_chat) return chatSender(message.reply_to_message.sender_chat);
    const from = message.reply_to_message?.from;
    return from ? { identity: `telegram:${from.id}`, name: [from.first_name, from.last_name].filter(Boolean).join(" ") || null } : null;
  }
  if (platform === "qq") {
    const msgIdx = replyTo?.id || qqSceneExt(raw, "ref_msg_idx");
    if (!msgIdx) return null;
    const row = log.findByQuoteId(threadId, msgIdx);
    if (!row || row.direction !== "in") return null;
    const { sender } = row.payload as InboundPayload;
    return { identity: sender.id, name: sender.name };
  }
  return replyTo ? { identity: identityOf(platform, replyTo.author), name: nameOf(replyTo.author) } : null;
}

async function realDirectory(path: string): Promise<void> {
  let st: Stats;
  try {
    st = await lstat(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    try {
      await mkdir(path, { mode: 0o775 });
    } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code !== "EEXIST") throw e2;
    }
    st = await lstat(path);
  }
  if (!st.isDirectory()) throw new Error(`${path} 不是目录，附件没有保存`);
}

/** Saves an attachment as bearbot-gw into <workspace>/inbox/<date>/<fileName> without following symlinks. */
export async function saveInboxFile(workspaceDir: string, date: string, fileName: string, data: Buffer): Promise<void> {
  const inbox = join(realpathSync(workspaceDir), "inbox");
  const dir = join(inbox, date);
  await realDirectory(inbox);
  await realDirectory(dir);
  const tmp = join(dir, `.${fileName}.${randomBytes(8).toString("hex")}.tmp`);
  let created = false;
  try {
    await withOpenedNoFollow(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o664, async (opened) => {
      created = true;
      if (opened.path !== tmp || !opened.stats.isFile()) {
        throw new Error(`临时文件 ${tmp} 不在 inbox 目录中（实际为 ${opened.path}），附件没有保存`);
      }
      await writeFd(opened.fd, data);
    });
    await rename(tmp, join(dir, fileName));
  } catch (e) {
    if (created) await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Handlers only write message_log and return. */
export class Ingest {
  constructor(
    private readonly deps: {
      cfg: GatewayConfig;
      repo: Repo;
      log: MessageLog;
      tokens: Tokens;
      commands: Commands;
      btw: Btw;
      outbound: Outbound;
      agentState: AgentState;
      delivery: Delivery;
      logger: PinoLogger;
    },
  ) {}

  private wireSender(sender: Sender): WireMessage["sender"] {
    const role: Role = this.deps.repo.isAdmin(sender.identity) ? "admin" : "member";
    return { id: sender.identity, name: sender.name, role, isBot: sender.isBot };
  }

  private channelInfo(id: string, isDM: boolean, name: string | null): WireMessage["channel"] {
    return name !== null ? { id, name, isDM } : { id, isDM };
  }

  private rememberIfQQ(adapter: Adapter, raw: unknown, userId: string, name: string): void {
    if (adapter instanceof GatewayQQAdapter) rememberQQUsers(adapter, raw as QQRawMessage, userId, name, adapter.userName);
  }

  private channelNameFor(adapter: Adapter, threadId: string, raw: unknown): string | null {
    if (adapter instanceof GatewaySlackAdapter || adapter instanceof GatewayQQAdapter) {
      const name = adapter.cachedChannelName(threadId);
      if (name === null) {
        const channelId = adapter.channelIdFromThreadId(threadId);
        void adapter.refreshChannelName(threadId).then((resolved) => {
          if (resolved !== null) this.deps.repo.setBindingChannelNameIfNull(channelId, resolved);
        });
      }
      return name;
    }
    return channelNameOf(adapter.name, raw);
  }

  private expandQQ(adapter: Adapter, text: string, raw: unknown): string {
    return adapter instanceof GatewayQQAdapter
      ? expandQQInboundMentions(text, raw as QQRawMessage, adapter.userName, qqMentionLookup(adapter, this.deps.log))
      : text;
  }

  private replyTo(adapter: Adapter, threadId: string, message: Message): WireMessage["replyTo"] {
    if (adapter.name !== "qq") {
      if (adapter.name === "telegram" && isTopicRootReply(message.raw as TelegramMessage)) return undefined;
      const r = message.replyTo;
      if (!r) return undefined;
      const sender = senderOf(adapter.name, r.author, r.raw);
      return { id: r.id, sender: sender.identity, name: sender.name, text: r.text };
    }
    const msgIdx = message.replyTo?.id || qqSceneExt(message.raw, "ref_msg_idx");
    if (!msgIdx) return undefined;
    const text = this.expandQQ(adapter, message.replyTo?.text ?? "", message.raw);
    const row = this.deps.log.findByQuoteId(threadId, msgIdx);
    if (!row) return { id: "", sender: "", name: "", text };
    if (row.direction === "out") return { id: row.messageId, sender: "qq:bot", name: adapter.userName, text };
    const { sender } = row.payload as InboundPayload;
    return { id: row.messageId, sender: sender.id, name: sender.name, text };
  }

  private runBbCommand(
    adapter: Adapter,
    threadId: string,
    channelId: string,
    isDM: boolean,
    sender: Sender,
    args: string,
    raw: unknown,
    replyTo: Message | undefined,
  ): void {
    void this.deps.commands.run({
      adapter,
      platform: adapter.name,
      threadId,
      channelId,
      isDM,
      sender: { identity: sender.identity, name: sender.name },
      args,
      channelName: this.channelNameFor(adapter, threadId, raw),
      replyTarget: replyTargetOf(adapter.name, threadId, raw, replyTo, this.deps.log),
    });
  }

  async message(thread: Thread, message: Message): Promise<void> {
    const adapter = thread.adapter;
    const platform = adapter.name;
    const sender = senderOf(platform, message.author, message.raw);
    this.rememberIfQQ(adapter, message.raw, message.author.userId, sender.name);
    const rawText = rawTextOf(platform, message).trim();

    if (TOKEN_LIKE.test(rawText)) {
      this.claimToken(rawText, sender.identity, sender.name, thread.id);
      return;
    }

    let steerText: string | null = null;
    const cmdMatch = PREFIX_CMD.exec(rawText);
    if (cmdMatch) {
      if (cmdMatch[2] !== undefined && cmdMatch[2].toLowerCase() !== adapter.userName.toLowerCase()) return;
      const cmd = cmdMatch[1]!.toLowerCase();
      const args = (cmdMatch[3] ?? "").trim();
      if (cmd === "/bb") {
        this.runBbCommand(adapter, thread.id, thread.channelId, thread.isDM, sender, args, message.raw, message.replyTo);
        return;
      }
      if (cmd === "!bb") {
        void this.deps.btw.run({ threadId: thread.id, sender: { identity: sender.identity, name: sender.name }, question: args });
        return;
      }
      if (!this.deps.repo.isAdmin(sender.identity)) {
        this.deps.logger.info({ sender: sender.identity, thread: thread.id }, "!steer from a non-admin ignored");
        return;
      }
      const parsed = STEER_RE.exec(parsedTextOf(platform, message).trim());
      if (!parsed) {
        this.deps.outbound.postNotice(thread.id, "!steer 本身带有格式（例如加粗、代码或链接），无法取得后面的正文，请发送不带格式的 !steer");
        return;
      }
      steerText = (parsed[2] ?? "").trim();
      if (steerText === "" && message.attachments.length === 0) {
        this.deps.outbound.postNotice(thread.id, STEER_USAGE);
        return;
      }
    }

    const binding = this.deps.repo.binding(thread.channelId);
    if (!binding) {
      if (steerText !== null) this.deps.outbound.postNotice(thread.id, "当前频道没有绑定，无法插入当前回合");
      return;
    }

    const edited = message.metadata.edited;
    let text = steerText ?? message.text;
    let trigger = steerText !== null;
    if (!trigger) {
      if (binding.trigger === "mention") trigger = message.isMention === true || thread.isDM;
      else if (binding.trigger === "all") trigger = true;
      else {
        const body = text.trimStart();
        trigger = binding.prefix !== null && body.startsWith(binding.prefix);
        if (trigger) text = body.slice(binding.prefix!.length).trimStart();
      }
    }
    if (edited) trigger = false;

    const replyTo = this.replyTo(adapter, thread.id, message);
    this.record(
      {
        kind: "message",
        id: message.id,
        platform,
        channel: this.channelInfo(binding.channelId, thread.isDM, this.channelNameFor(adapter, thread.id, message.raw) ?? binding.channelName),
        thread: thread.id,
        sender: this.wireSender(sender),
        time: isoLocal(message.metadata.dateSent),
        text: this.expandQQ(adapter, text, message.raw),
        mentionsBot: message.isMention === true,
        edited,
        attachments: [],
        trigger,
        ...(replyTo ? { replyTo } : {}),
        ...(steerText !== null && !edited ? { steer: true as const } : {}),
      },
      binding.channelId,
      message.attachments,
      qqQuoteIdOf(platform, message.raw),
    );
  }

  async command(event: SlashCommandEvent): Promise<void> {
    const adapter = event.adapter;
    const platform = adapter.name;
    const threadId = event.channel.id;
    const channelId = adapter.channelIdFromThreadId(threadId);
    const isDM = adapter.isDM?.(threadId) ?? false;
    const sender = senderOf(platform, event.user, event.raw);
    this.rememberIfQQ(adapter, event.raw, event.user.userId, sender.name);
    const args = this.commandArgs(event);
    const parsed = event.raw != null ? adapter.parseMessage(platform === "console" ? (event.raw as ConsoleRaw) : event.raw) : null;

    if (event.command.toLowerCase() === "/bb") {
      this.runBbCommand(adapter, threadId, channelId, isDM, sender, args, event.raw, parsed?.replyTo);
      return;
    }

    const binding = this.deps.repo.binding(channelId);
    if (!binding) return;
    const commandArgs = this.expandQQ(adapter, args, event.raw);
    const replyTo = parsed ? this.replyTo(adapter, threadId, parsed) : undefined;
    this.record(
      {
        kind: "command",
        id: parsed?.id ?? event.triggerId ?? "",
        platform,
        channel: this.channelInfo(binding.channelId, isDM, this.channelNameFor(adapter, threadId, event.raw) ?? binding.channelName),
        thread: threadId,
        sender: this.wireSender(sender),
        time: isoLocal(parsed ? parsed.metadata.dateSent : new Date()),
        text: commandArgs === "" ? event.command : `${event.command} ${commandArgs}`,
        mentionsBot: true,
        edited: false,
        command: { name: event.command, args: commandArgs },
        attachments: [],
        trigger: true,
        ...(replyTo ? { replyTo } : {}),
      },
      channelId,
      parsed?.attachments ?? [],
      qqQuoteIdOf(platform, event.raw),
    );
  }

  /** Delivered directly to bearbot-im without entering message_log. */
  async action(event: ActionEvent): Promise<void> {
    if (!event.threadId) return;
    const adapter = event.adapter;
    const channelId = adapter.channelIdFromThreadId(event.threadId);
    const binding = this.deps.repo.binding(channelId);
    if (!binding && !this.deps.repo.notifyThreads().includes(event.threadId)) return;
    const tgMsg = adapter.name === "telegram" ? (event.raw as { message?: TelegramMessage } | undefined)?.message : undefined;
    const platformName =
      adapter.name === "telegram"
        ? tgMsg?.chat !== undefined ? channelNameOf("telegram", tgMsg) : null
        : this.channelNameFor(adapter, event.threadId, event.raw);
    this.deps.delivery.action({
      platform: adapter.name,
      channel: this.channelInfo(channelId, adapter.isDM?.(event.threadId) ?? false, platformName ?? binding?.channelName ?? null),
      thread: event.threadId,
      messageId: event.messageId,
      actionId: event.actionId,
      ...(event.value !== undefined ? { value: event.value } : {}),
      sender: this.wireSender({ identity: identityOf(adapter.name, event.user), name: nameOf(event.user), isBot: event.user.isBot === true }),
      time: isoLocal(new Date()),
    });
  }

  async reaction(event: ReactionEvent): Promise<void> {
    const adapter = event.adapter;
    const channelId = adapter.channelIdFromThreadId(event.threadId);
    const binding = this.deps.repo.binding(channelId);
    if (!binding) return;
    this.record(
      {
        kind: "reaction",
        id: event.messageId,
        platform: adapter.name,
        channel: this.channelInfo(binding.channelId, adapter.isDM?.(event.threadId) ?? false, binding.channelName),
        thread: event.threadId,
        sender: this.wireSender({ identity: identityOf(adapter.name, event.user), name: nameOf(event.user), isBot: event.user.isBot === true }),
        time: isoLocal(new Date()),
        text: "",
        mentionsBot: false,
        edited: false,
        reaction: { emoji: event.rawEmoji || event.emoji.name, added: event.added, messageId: event.messageId },
        attachments: [],
        trigger: false,
      },
      channelId,
      [],
      null,
    );
  }

  private commandArgs(event: SlashCommandEvent): string {
    if (event.adapter.name === "qq") {
      const raw = event.raw as QQRawMessage;
      const content = raw._chat_is_mention === true ? stripLeading(raw.content ?? "", QQ_LEADING_MENTION) : (raw.content ?? "").trimStart();
      return (/^\/\S+(?:\s([\s\S]*))?$/.exec(content.trim())?.[1] ?? "").trim();
    }
    return event.text.trim();
  }

  private claimToken(token: string, identity: string, displayName: string, threadId: string): void {
    const { repo, tokens, outbound, delivery, logger } = this.deps;
    if (identity === CONSOLE_OPERATOR) {
      outbound.postNotice(threadId, "控制台用户是内置管理员，不需要领取令牌");
      return;
    }
    if (tokens.claim(token, { identity, displayName, thread: threadId }) === "claimed") {
      logger.info({ identity, thread: threadId }, "admin token claimed");
      delivery.adminsChanged();
      outbound.postNotice(threadId, "已成为 bearbot 管理员");
    } else {
      logger.warn({ identity, thread: threadId, admin: repo.isAdmin(identity) }, "invalid admin token");
      outbound.postNotice(threadId, "令牌无效、已经使用或已经过期");
    }
  }

  private record(payload: InboundPayload, channelId: string, sources: Attachment[], quoteId: string | null): void {
    const { log, delivery, agentState, outbound, cfg } = this.deps;
    const names = new Set<string>();
    payload.attachments = sources.map((a, i): WireAttachment => {
      const ext = a.mimeType ? mime.getExtension(a.mimeType) : null;
      let name = a.name || `${a.type}-${i + 1}${ext ? `.${ext}` : ""}`;
      if (names.has(name)) name = `${i + 1}-${name}`;
      names.add(name);
      return {
        type: a.type,
        name,
        ...(a.size !== undefined ? { size: a.size } : {}),
        ...(a.mimeType !== undefined ? { mimeType: a.mimeType } : {}),
      };
    });
    if (sources.length > 0) payload.pending = true;
    const seq = log.insertInbound({
      kind: payload.kind,
      threadId: payload.thread,
      channelId,
      messageId: payload.id,
      payload,
      createdAt: Date.now(),
      quoteId,
    });
    if (sources.length > 0) void this.download(seq, payload, sources);
    else delivery.pump();
    if (payload.trigger && agentState.takeNotice(channelId)) outbound.postNotice(payload.thread, cfg.maintenanceNotice);
  }

  private async download(seq: number, payload: InboundPayload, sources: Attachment[]): Promise<void> {
    const { cfg, log, delivery } = this.deps;
    const date = localDate(new Date());
    const limit = cfg.attachmentTimeoutMs % 1000 === 0 ? `${cfg.attachmentTimeoutMs / 1000} 秒` : `${cfg.attachmentTimeoutMs} 毫秒`;
    for (const [i, source] of sources.entries()) {
      const att = payload.attachments[i]!;
      const fileName = `${safeFileName(payload.id)}-${safeFileName(att.name)}`;
      try {
        const data = await this.fetchWithTimeout(source, payload.platform);
        await saveInboxFile(cfg.workspaceDir, date, fileName, data);
        att.path = `inbox/${date}/${fileName}`;
        att.size = data.length;
        att.mimeType ??= mime.getType(att.name) ?? undefined;
        if (att.mimeType === undefined) delete att.mimeType;
      } catch (e) {
        att.error = e instanceof DownloadTimeout ? `下载超时（${limit}）` : errorText(e);
        this.deps.logger.warn({ seq, attachment: att.name, err: e }, "attachment download failed");
      }
    }
    delete payload.pending;
    log.updatePayload(seq, payload);
    delivery.pump();
  }

  private fetchWithTimeout(source: Attachment, platform: string): Promise<Buffer> {
    const timeoutMs = this.deps.cfg.attachmentTimeoutMs;
    const opts = { platform: platform as unknown as PlatformName };
    const fetching = (async () => {
      if (source.data !== undefined) return (await toBuffer(source.data, opts))!;
      if (source.fetchData) return (await toBuffer(await source.fetchData(), opts))!;
      if (source.url) return downloadAttachment(source.url, { adapter: platform, timeoutMs });
      throw new Error("平台没有提供附件内容");
    })();
    fetching.catch((e: unknown) => this.deps.logger.debug({ err: e }, "late attachment download result"));
    return raceTimeout(
      fetching,
      timeoutMs,
      () => {
        throw new DownloadTimeout();
      },
      false,
    );
  }
}
