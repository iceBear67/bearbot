import { randomBytes } from "node:crypto";
import { closeSync, constants, realpathSync, writeFile, type Stats } from "node:fs";
import { lstat, mkdir, rename } from "node:fs/promises";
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
import { GatewayQQAdapter, type GatewaySlackAdapter } from "./platforms.ts";
import { expandQQInboundMentions, qqMentionLookup, rememberQQUsers } from "./qq-mentions.ts";
import { CONSOLE_CHANNEL_NAME, CONSOLE_OPERATOR, type BindingRow, type Repo } from "./repo.ts";
import { openNoFollow } from "./safe-open.ts";
import { isoLocal, localDate } from "./time.ts";
import { TOKEN_LIKE, type Tokens } from "./tokens.ts";
import type { InboundPayload, MessageKind, Role, WireActionEvent, WireAttachment, WireMessage } from "./types.ts";

/** Sends finished message_log rows and standalone events to bearbot-im (implemented by the bridge server). */
export interface Delivery {
  pump(): void;
  adminsChanged(): void;
  action(event: WireActionEvent): void;
}

class DownloadTimeout extends Error {}

/**
 * The QQ adapter gives the user id "unknown" when an event carries no openid. Every such sender would share the
 * identity `qq:unknown`, so the event is rejected; chat-sdk logs the error and the event is not processed (DESIGN 6.5).
 */
function identityOf(platform: string, author: Author): string {
  if (platform === "qq" && author.userId === "unknown") {
    throw new Error("QQ 事件中没有发送者的 openid，不处理这个事件");
  }
  return `${platform}:${author.userId}`;
}

function nameOf(author: Author): string {
  return author.fullName || author.userName || author.userId;
}

type Sender = { identity: string; name: string; isBot: boolean };

/** Identity and name of a Telegram chat that sent a message on its own behalf. */
function chatSender(chat: TelegramChat): { identity: string; name: string } {
  return { identity: `telegram:chat:${chat.id}`, name: chat.title ?? chat.username ?? String(chat.id) };
}

/**
 * Sender of a message or command. A Telegram message sent on behalf of a chat (anonymous group admin, post as a
 * channel, automatic forward from a linked channel) carries a fake `from` user that is the same for every chat,
 * so the chat in `sender_chat` is the sender: `telegram:chat:<id>` (DESIGN 1, 15).
 */
function senderOf(platform: string, author: Author, raw: unknown): Sender {
  if (platform === "telegram") {
    const chat = (raw as TelegramMessage).sender_chat;
    if (chat) {
      return { ...chatSender(chat), isBot: false };
    }
  }
  return { identity: identityOf(platform, author), name: nameOf(author), isBot: author.isBot === true };
}

/** In forum topics Telegram sets reply_to_message to the topic root for messages that are not explicit replies. */
function isTopicRootReply(raw: TelegramMessage): boolean {
  return raw.is_topic_message === true && raw.reply_to_message?.message_id === raw.message_thread_id;
}

/** Leading mention markup of QQ group messages, removed the same way the adapter does for commands. */
function stripQQMentions(text: string): string {
  let out = text.trimStart();
  let previous: string;
  do {
    previous = out;
    out = out
      .replace(/^<@!?[^>\s]+>\s*/u, "")
      .replace(/^<qqbot-at-user\s+id=(?:"[^"]+"|'[^']+')[^>]*\/>\s*/u, "")
      .replace(/^@\S+\s+/u, "")
      .trimStart();
  } while (out !== previous);
  return out;
}

/**
 * Leading mentions of a Slack message, removed before token and /bb detection the way Slack marks them:
 * `<@U123>` (optionally `<@U123|name>`) and `<!channel>`-style special mentions (DESIGN 6.2.3).
 */
function stripSlackMentions(text: string): string {
  let out = text.trimStart();
  let previous: string;
  do {
    previous = out;
    out = out.replace(/^<@[^>\s|]+(?:\|[^>]*)?>\s*/u, "").replace(/^<![^>\s]+>\s*/u, "").trimStart();
  } while (out !== previous);
  return out;
}

function countLeadingSlackMentions(rawText: string): number {
  let count = 0;
  let rest = rawText.trimStart();
  while (true) {
    const m = /^(?:<@[^>\s|]+(?:\|[^>]*)?>|<![^>\s]+>)\s*/u.exec(rest);
    if (!m) {
      break;
    }
    count += 1;
    rest = rest.slice(m[0].length);
  }
  return count;
}

function stripLeadingSlackMentionsFromParsed(parsedText: string, rawSlackText: string): string {
  const count = countLeadingSlackMentions(rawSlackText);
  if (count === 0) {
    return parsedText;
  }
  let out = parsedText.trimStart();
  for (let i = 0; i < count; i += 1) {
    const m = /^@\S+\s*/u.exec(out);
    if (!m) {
      break;
    }
    out = out.slice(m[0].length);
  }
  if (/^!steer(?:@\S+)?(?:\s|$)/i.test(out)) {
    return out;
  }
  // Display names may contain spaces (e.g. "@My Bot !steer text"): locate the first unformatted !steer token.
  const trimmed = parsedText.trimStart();
  if (trimmed.startsWith("@")) {
    const match = /(?:^|\s)(!steer(?:@\S+)?(?:\s[\s\S]*)?$)/i.exec(trimmed);
    if (match) {
      return match[1]!;
    }
  }
  return parsedText;
}

/** The text part of a Slack message event; `app_mention` and `message` events both carry `text`. */
type SlackMessage = { text?: string };

/** Untouched message text for token and /bb detection (chat-platforms.md 5.1). */
function rawTextOf(platform: string, message: Message): string {
  if (platform === "telegram") {
    const raw = message.raw as TelegramMessage;
    return raw.text ?? raw.caption ?? "";
  }
  if (platform === "qq") {
    const raw = message.raw as QQRawMessage;
    const content = raw.content ?? "";
    return raw._chat_is_mention === true ? stripQQMentions(content) : content;
  }
  if (platform === "slack") {
    // A leading @bot before "/bb" or a token is not part of the command.
    return stripSlackMentions((message.raw as SlackMessage).text ?? "");
  }
  return message.text;
}

export function channelNameOf(platform: string, raw: unknown): string | null {
  if (platform === "telegram") {
    const chat = (raw as TelegramMessage).chat;
    const personal = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
    return chat.title ?? (personal !== "" ? personal : (chat.username ?? null));
  }
  if (platform === "console") {
    return CONSOLE_CHANNEL_NAME;
  }
  return null;
}

/** QQ quote index of the message itself: the `msg_idx=` item of `message_scene.ext` (DESIGN 6.2.2). */
function qqQuoteIdOf(raw: unknown): string | null {
  const item = (raw as QQRawMessage).message_scene?.ext?.find((e) => e.startsWith("msg_idx="));
  return item !== undefined ? item.slice("msg_idx=".length) : null;
}

/** replyTo of a Telegram or console message; QQ quotes are resolved by `Ingest.replyTo`. */
function replyToOf(platform: string, message: Message): WireMessage["replyTo"] {
  if (platform === "telegram" && isTopicRootReply(message.raw as TelegramMessage)) {
    return undefined;
  }
  const r = message.replyTo;
  if (!r) {
    return undefined;
  }
  const sender = senderOf(platform, r.author, r.raw);
  return { id: r.id, sender: sender.identity, name: sender.name, text: r.text };
}

/** Author of the replied-to message, for reply-based `/bb admin add`. */
function replyTargetOf(platform: string, raw: unknown, replyTo: Message | undefined): CommandContext["replyTarget"] {
  if (platform === "telegram") {
    const message = raw as TelegramMessage;
    if (isTopicRootReply(message)) {
      return null;
    }
    const chat = message.reply_to_message?.sender_chat;
    if (chat) {
      return chatSender(chat);
    }
    const from = message.reply_to_message?.from;
    return from ? { identity: `telegram:${from.id}`, name: [from.first_name, from.last_name].filter(Boolean).join(" ") || null } : null;
  }
  if (replyTo) {
    return { identity: identityOf(platform, replyTo.author), name: nameOf(replyTo.author) };
  }
  return null;
}

/** "/bb", "/bb@name" followed by arguments. */
const BB = /^\/bb(?:@(\S+))?(?:\s([\s\S]*))?$/i;

/** "!bb", "!bb@name" followed by a question. */
const BTW = /^!bb(?:@(\S+))?(?:\s([\s\S]*))?$/i;

/** "!steer", "!steer@name" followed by the text to insert into the sender's own turn. */
const STEER = /^!steer(?:@(\S+))?(?:\s([\s\S]*))?$/i;

export const STEER_USAGE = "用法：!steer <文本>，把这条消息插入自己正在进行的回合";

/**
 * The text the adapter parsed (Telegram entities written as markdown, QQ plain text), with the leading mention
 * markup of QQ removed the way the QQ adapter does for slash commands. The body of "!steer" comes from it, so it has
 * the format of the text of other messages.
 */
function parsedTextOf(platform: string, message: Message): string {
  if (platform === "qq" && (message.raw as QQRawMessage)._chat_is_mention === true) {
    return stripQQMentions(message.text);
  }
  if (platform === "slack") {
    return stripLeadingSlackMentionsFromParsed(message.text, (message.raw as SlackMessage).text ?? "");
  }
  return message.text;
}

function defaultAttachmentName(a: Attachment, index: number): string {
  const ext = a.mimeType ? mime.getExtension(a.mimeType) : null;
  return `${a.type}-${index + 1}${ext ? `.${ext}` : ""}`;
}

const writeFd = promisify(writeFile);

/** Creates `path` when it is missing; it must be a real directory, a symlink is refused. */
async function realDirectory(path: string): Promise<void> {
  let st: Stats;
  try {
    st = await lstat(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw e;
    }
    try {
      await mkdir(path, { mode: 0o775 });
    } catch (e2) {
      // Created in the meantime by another download or by the agent; checked below like an existing entry.
      if ((e2 as NodeJS.ErrnoException).code !== "EEXIST") {
        throw e2;
      }
    }
    st = await lstat(path);
  }
  if (!st.isDirectory()) {
    throw new Error(`${path} 不是目录，附件没有保存`);
  }
}

/**
 * Saves an attachment as bearbot-gw into the inbox, which the agent can write (DESIGN 15). The inbox directories
 * must be real directories, the data goes into a new temporary file checked after opening, and rename(2) puts it
 * at the final name: an earlier file or a symlink there is replaced without being followed, so an edited message
 * still replaces its earlier file.
 */
export async function saveInboxFile(workspaceDir: string, date: string, fileName: string, data: Buffer): Promise<void> {
  const inbox = join(realpathSync(workspaceDir), "inbox");
  const dir = join(inbox, date);
  await realDirectory(inbox);
  await realDirectory(dir);
  const tmp = join(dir, `.${fileName}.${randomBytes(8).toString("hex")}.tmp`);
  const opened = openNoFollow(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o664);
  try {
    if (opened.path !== tmp || !opened.stats.isFile()) {
      throw new Error(`临时文件 ${tmp} 不在 inbox 目录中（实际为 ${opened.path}），附件没有保存`);
    }
    await writeFd(opened.fd, data);
  } finally {
    closeSync(opened.fd);
  }
  await rename(tmp, join(dir, fileName));
}

/** Inbound processing (DESIGN 6.5). Handlers only write message_log and return. */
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

  private roleOf(identity: string): Role {
    return this.deps.repo.isAdmin(identity) ? "admin" : "member";
  }

  /**
   * Channel name for the message record and the binding (DESIGN 6.2.3). Slack message events carry no name; the
   * name of a channel seen for the first time is looked up in the background and used from the next message on,
   * so ingestion never waits for the Web API.
   */
  private channelNameFor(adapter: Adapter, threadId: string, raw: unknown): string | null {
    if (adapter.name === "slack") {
      const slack = adapter as GatewaySlackAdapter;
      const name = slack.cachedChannelName(threadId);
      if (name === null) {
        void slack.refreshChannelName(threadId);
      }
      return name;
    }
    return channelNameOf(adapter.name, raw);
  }

  /**
   * replyTo of an inbound message. A QQ quote gives only the quote index and text of the quoted message, so the
   * message id and sender come from the message_log row with that index; without such a row they are empty (DESIGN 6.2.2).
   */
  private replyTo(adapter: Adapter, threadId: string, message: Message): WireMessage["replyTo"] {
    if (adapter.name !== "qq") {
      return replyToOf(adapter.name, message);
    }
    const quoted = (message.raw as QQRawMessage)._chat_quoted_message;
    if (!quoted) {
      return undefined;
    }
    const rawQuoted = quoted.content ?? "";
    const text =
      adapter instanceof GatewayQQAdapter
        ? expandQQInboundMentions(rawQuoted, message.raw as QQRawMessage, adapter.userName, qqMentionLookup(adapter, this.deps.log))
        : rawQuoted;
    const row = this.deps.log.findByQuoteId(threadId, quoted.msgIdx);
    if (!row) {
      return { id: "", sender: "", name: "", text };
    }
    if (row.direction === "out") {
      return { id: row.messageId, sender: "qq:bot", name: adapter.userName, text };
    }
    const { sender } = row.payload as InboundPayload;
    return { id: row.messageId, sender: sender.id, name: sender.name, text };
  }

  /** onDirectMessage / onNewMention / onNewMessage. */
  async message(thread: Thread, message: Message): Promise<void> {
    const adapter = thread.adapter;
    const platform = adapter.name;
    const sender = senderOf(platform, message.author, message.raw);
    if (adapter instanceof GatewayQQAdapter) {
      rememberQQUsers(adapter, message.raw as QQRawMessage, message.author.userId, sender.name, adapter.userName);
    }
    const identity = sender.identity;
    const rawText = rawTextOf(platform, message).trim();

    // 1. admin token
    if (TOKEN_LIKE.test(rawText)) {
      this.claimToken(rawText, identity, sender.name, thread.id);
      return;
    }

    // 2. /bb in plain text (for example "/bb@other_bot", or an edited command)
    const bb = BB.exec(rawText);
    if (bb) {
      if (bb[1] !== undefined && bb[1].toLowerCase() !== adapter.userName.toLowerCase()) {
        return; // addressed to another bot
      }
      this.runCommand({
        adapter,
        platform,
        threadId: thread.id,
        channelId: thread.channelId,
        isDM: thread.isDM,
        sender: { identity, name: sender.name },
        args: (bb[2] ?? "").trim(),
        channelName: this.channelNameFor(adapter, thread.id, message.raw),
        replyTarget: replyTargetOf(platform, message.raw, message.replyTo),
      });
      return;
    }

    // 2. !bb: a question about the agent's work that does not interrupt it
    const btw = BTW.exec(rawText);
    if (btw) {
      if (btw[1] !== undefined && btw[1].toLowerCase() !== adapter.userName.toLowerCase()) {
        return; // addressed to another bot
      }
      // Not awaited: bearbot-im answers with a model call, polling must go on.
      void this.deps.btw.run({ threadId: thread.id, sender: { identity, name: sender.name }, question: (btw[2] ?? "").trim() });
      return;
    }

    // 2. !steer: an admin message that goes on as a trigger message marked to be inserted into the sender's own
    // turn (DESIGN 6.10)
    let steerText: string | null = null;
    const steer = STEER.exec(rawText);
    if (steer) {
      if (steer[1] !== undefined && steer[1].toLowerCase() !== adapter.userName.toLowerCase()) {
        return; // addressed to another bot
      }
      if (!this.deps.repo.isAdmin(identity)) {
        this.deps.logger.info({ sender: identity, thread: thread.id }, "!steer from a non-admin ignored");
        return;
      }
      const parsed = STEER.exec(parsedTextOf(platform, message).trim());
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

    // 3. binding
    const binding = this.deps.repo.binding(thread.channelId);
    if (!binding) {
      if (steerText !== null) {
        this.deps.outbound.postNotice(thread.id, "当前频道没有绑定，无法插入当前回合");
      }
      return;
    }

    // 4. role, 5. trigger
    const role = this.roleOf(identity);
    const edited = message.metadata.edited;
    let text = steerText ?? message.text;
    let trigger: boolean;
    if (steerText !== null) {
      trigger = true;
    } else {
      switch (binding.trigger) {
        case "mention":
          trigger = message.isMention === true || thread.isDM;
          break;
        case "all":
          trigger = true;
          break;
        case "prefix": {
          const body = text.trimStart();
          trigger = binding.prefix !== null && body.startsWith(binding.prefix);
          if (trigger) {
            text = body.slice(binding.prefix!.length).trimStart();
          }
          break;
        }
      }
    }
    if (edited) {
      trigger = false;
    }
    if (adapter instanceof GatewayQQAdapter) {
      text = expandQQInboundMentions(text, message.raw as QQRawMessage, adapter.userName, qqMentionLookup(adapter, this.deps.log));
    }

    const payload: InboundPayload = {
      kind: "message",
      id: message.id,
      platform,
      channel: this.channelInfo(binding, thread.isDM, this.channelNameFor(adapter, thread.id, message.raw)),
      thread: thread.id,
      sender: { id: identity, name: sender.name, role, isBot: sender.isBot },
      time: isoLocal(message.metadata.dateSent),
      text,
      mentionsBot: message.isMention === true,
      edited,
      attachments: [],
      trigger,
    };
    const replyTo = this.replyTo(adapter, thread.id, message);
    if (replyTo) {
      payload.replyTo = replyTo;
    }
    if (steerText !== null && !edited) {
      payload.steer = true;
    }
    this.record("message", payload, binding.channelId, message.attachments, platform === "qq" ? qqQuoteIdOf(message.raw) : null);
  }

  /** onSlashCommand: thread = event.channel.id (contracts 9.4). */
  async command(event: SlashCommandEvent): Promise<void> {
    const adapter = event.adapter;
    const platform = adapter.name;
    const threadId = event.channel.id;
    const channelId = adapter.channelIdFromThreadId(threadId);
    const isDM = adapter.isDM?.(threadId) ?? false;
    const sender = senderOf(platform, event.user, event.raw);
    if (adapter instanceof GatewayQQAdapter) {
      rememberQQUsers(adapter, event.raw as QQRawMessage, event.user.userId, sender.name, adapter.userName);
    }
    const identity = sender.identity;
    const args = this.commandArgs(event);

    if (event.command.toLowerCase() === "/bb") {
      const parsed = this.parseRaw(adapter, event.raw);
      this.runCommand({
        adapter,
        platform,
        threadId,
        channelId,
        isDM,
        sender: { identity, name: sender.name },
        args,
        channelName: this.channelNameFor(adapter, threadId, event.raw),
        replyTarget: replyTargetOf(platform, event.raw, parsed?.replyTo),
      });
      return;
    }

    const binding = this.deps.repo.binding(channelId);
    if (!binding) {
      return;
    }
    const parsed = this.parseRaw(adapter, event.raw);
    const commandArgs =
      adapter instanceof GatewayQQAdapter
        ? expandQQInboundMentions(args, event.raw as QQRawMessage, adapter.userName, qqMentionLookup(adapter, this.deps.log))
        : args;
    const payload: InboundPayload = {
      kind: "command",
      id: parsed?.id ?? event.triggerId ?? "",
      platform,
      channel: this.channelInfo(binding, isDM, this.channelNameFor(adapter, threadId, event.raw)),
      thread: threadId,
      sender: { id: identity, name: sender.name, role: this.roleOf(identity), isBot: sender.isBot },
      time: isoLocal(parsed ? parsed.metadata.dateSent : new Date()),
      text: commandArgs === "" ? event.command : `${event.command} ${commandArgs}`,
      mentionsBot: true,
      edited: false,
      command: { name: event.command, args: commandArgs },
      attachments: [],
      trigger: true,
    };
    const replyTo = parsed ? this.replyTo(adapter, threadId, parsed) : undefined;
    if (replyTo) {
      payload.replyTo = replyTo;
    }
    this.record("command", payload, channelId, parsed?.attachments ?? [], platform === "qq" ? qqQuoteIdOf(event.raw) : null);
  }

  /** onAction: standalone button-click event delivered directly to bearbot-im without entering message_log (DESIGN 6.5). */
  async action(event: ActionEvent): Promise<void> {
    if (!event.threadId) {
      return;
    }
    const adapter = event.adapter;
    const channelId = adapter.channelIdFromThreadId(event.threadId);
    const binding = this.deps.repo.binding(channelId);
    if (!binding && !this.deps.repo.notifyThreads().includes(event.threadId)) {
      return;
    }
    const identity = identityOf(adapter.name, event.user);
    const isDM = adapter.isDM?.(event.threadId) ?? false;
    const telegramMessage = adapter.name === "telegram" ? (event.raw as { message?: TelegramMessage } | undefined)?.message : undefined;
    const platformName =
      adapter.name === "telegram"
        ? telegramMessage?.chat !== undefined
          ? channelNameOf("telegram", telegramMessage)
          : null
        : this.channelNameFor(adapter, event.threadId, event.raw);
    const channelName = platformName ?? binding?.channelName ?? null;
    const channel: WireActionEvent["channel"] = channelName !== null ? { id: channelId, name: channelName, isDM } : { id: channelId, isDM };
    const payload: WireActionEvent = {
      platform: adapter.name,
      channel,
      thread: event.threadId,
      messageId: event.messageId,
      actionId: event.actionId,
      ...(event.value !== undefined ? { value: event.value } : {}),
      sender: { id: identity, name: nameOf(event.user), role: this.roleOf(identity), isBot: event.user.isBot === true },
      time: isoLocal(new Date()),
    };
    this.deps.delivery.action(payload);
  }

  /** onReaction: kind "reaction", trigger false. */
  async reaction(event: ReactionEvent): Promise<void> {
    const adapter = event.adapter;
    const channelId = adapter.channelIdFromThreadId(event.threadId);
    const binding = this.deps.repo.binding(channelId);
    if (!binding) {
      return;
    }
    const identity = identityOf(adapter.name, event.user);
    const emoji = event.rawEmoji !== "" ? event.rawEmoji : event.emoji.name;
    this.record(
      "reaction",
      {
        kind: "reaction",
        id: event.messageId,
        platform: adapter.name,
        channel: this.channelInfo(binding, adapter.isDM?.(event.threadId) ?? false, null),
        thread: event.threadId,
        sender: { id: identity, name: nameOf(event.user), role: this.roleOf(identity), isBot: event.user.isBot === true },
        time: isoLocal(new Date()),
        text: "",
        mentionsBot: false,
        edited: false,
        reaction: { emoji, added: event.added, messageId: event.messageId },
        attachments: [],
        trigger: false,
      },
      channelId,
      [],
      null,
    );
  }

  /** Command arguments with original spacing: QQ strips markdown from event.text, so its raw content is used. */
  private commandArgs(event: SlashCommandEvent): string {
    if (event.adapter.name === "qq") {
      const raw = event.raw as QQRawMessage;
      const content = raw._chat_is_mention === true ? stripQQMentions(raw.content ?? "") : (raw.content ?? "").trimStart();
      const m = /^\/\S+(?:\s([\s\S]*))?$/.exec(content.trim());
      return (m?.[1] ?? "").trim();
    }
    return event.text.trim();
  }

  private parseRaw(adapter: Adapter, raw: unknown): Message | null {
    if (raw === undefined || raw === null) {
      return null;
    }
    if (adapter.name === "console") {
      return adapter.parseMessage(raw as ConsoleRaw);
    }
    return adapter.parseMessage(raw);
  }

  private channelInfo(binding: BindingRow, isDM: boolean, platformName: string | null): WireMessage["channel"] {
    const name = platformName ?? binding.channelName;
    return name !== null ? { id: binding.channelId, name, isDM } : { id: binding.channelId, isDM };
  }

  private runCommand(ctx: CommandContext): void {
    // Not awaited: commands may wait for the daemon (restart, repair), polling must go on.
    void this.deps.commands.run(ctx);
  }

  private claimToken(token: string, identity: string, displayName: string, threadId: string): void {
    const { repo, tokens, outbound, delivery } = this.deps;
    if (identity === CONSOLE_OPERATOR) {
      outbound.postNotice(threadId, "控制台用户是内置管理员，不需要领取令牌");
      return;
    }
    const result = tokens.claim(token, { identity, displayName, thread: threadId });
    if (result === "claimed") {
      this.deps.logger.info({ identity, thread: threadId }, "admin token claimed");
      delivery.adminsChanged();
      outbound.postNotice(threadId, "已成为 bearbot 管理员");
    } else {
      this.deps.logger.warn({ identity, thread: threadId, admin: repo.isAdmin(identity) }, "invalid admin token");
      outbound.postNotice(threadId, "令牌无效、已经使用或已经过期");
    }
  }

  /** Steps 6-8: insert in a transaction, download attachments in the background, deliver, maintenance notice. */
  private record(kind: MessageKind, payload: InboundPayload, channelId: string, sources: Attachment[], quoteId: string | null): void {
    const { log, delivery, agentState, outbound, cfg } = this.deps;
    const names = new Set<string>();
    payload.attachments = sources.map((a, i): WireAttachment => {
      let name = a.name && a.name !== "" ? a.name : defaultAttachmentName(a, i);
      if (names.has(name)) {
        name = `${i + 1}-${name}`;
      }
      names.add(name);
      const att: WireAttachment = { type: a.type, name };
      if (a.size !== undefined) att.size = a.size;
      if (a.mimeType !== undefined) att.mimeType = a.mimeType;
      return att;
    });
    if (sources.length > 0) {
      payload.pending = true;
    }
    const seq = log.insertInbound({
      kind,
      threadId: payload.thread,
      channelId,
      messageId: payload.id,
      payload,
      createdAt: Date.now(),
      quoteId,
    });
    if (sources.length > 0) {
      void this.download(seq, payload, sources);
    } else {
      delivery.pump();
    }
    if (payload.trigger && agentState.takeNotice(channelId)) {
      outbound.postNotice(payload.thread, cfg.maintenanceNotice);
    }
  }

  /** Step 7: attachments one by one into <workspace>/inbox/<date>/<msgid>-<name>. */
  private async download(seq: number, payload: InboundPayload, sources: Attachment[]): Promise<void> {
    const { cfg, log, delivery } = this.deps;
    const date = localDate(new Date());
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
        // DESIGN 6.5 step 7: a failed download is recorded as {error}; the message is still sent.
        const limit =
          cfg.attachmentTimeoutMs % 1000 === 0 ? `${cfg.attachmentTimeoutMs / 1000} 秒` : `${cfg.attachmentTimeoutMs} 毫秒`;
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
    const fetching = this.fetchBytes(source, platform, timeoutMs);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DownloadTimeout()), timeoutMs);
    });
    // A download that lost the race keeps running; its late result is dropped here.
    fetching.catch((e: unknown) => this.deps.logger.debug({ err: e }, "late attachment download result"));
    return Promise.race([fetching, timeout]).finally(() => clearTimeout(timer));
  }

  private async fetchBytes(source: Attachment, platform: string, timeoutMs: number): Promise<Buffer> {
    const opts = { platform: platform as unknown as PlatformName };
    if (source.data !== undefined) {
      return (await toBuffer(source.data, opts))!;
    }
    if (source.fetchData) {
      return (await toBuffer(await source.fetchData(), opts))!;
    }
    if (source.url) {
      // QQ attachments carry only a URL (contracts 9.4).
      return downloadAttachment(source.url, { adapter: platform, timeoutMs });
    }
    throw new Error("平台没有提供附件内容");
  }
}
