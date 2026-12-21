import { SlackAdapter, type SlackAdapterConfig } from "@chat-adapter/slack";
import { type TelegramChat, TelegramAdapter, type TelegramAdapterConfig } from "@chat-adapter/telegram";
import { QQAdapter, type QQRawMessage, type QQSocketModeAdapterConfig } from "@amatsuka/chat-adapter-qq";
import { AuthenticationError, NetworkError, ResourceNotFoundError, ValidationError } from "@chat-adapter/shared";
import { SocketModeClient } from "@slack/socket-mode";
import type { Adapter, ChatInstance, Logger as ChatLogger, Message, UserInfo } from "chat";
import type { GatewayConfig } from "./config.ts";
import { ConsoleAdapter } from "./console-adapter.ts";
import { observedLogger, type LogObserver, type PinoLogger } from "./log.ts";
import { StatusRecorder } from "./platform-status.ts";
import { platformOf } from "./repo.ts";
import type { PlatformStatus, ProfileInfo } from "./types.ts";

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;
/** Timeout of one Slack Web API request attempt (DESIGN 6.2.3). */
const SLACK_REQUEST_TIMEOUT_MS = 30_000;
/**
 * Retries of one Slack Web API call. The library default retries for about 30 minutes, which would hold every send
 * that waits for it (DESIGN 6.2.3); a rate-limited call already waits for the Retry-After header before it throws,
 * so two more attempts cover the usual case and a persistent failure turns into a visible error.
 */
const SLACK_RETRY_CONFIG = { retries: 2, minTimeout: 500, maxTimeout: 2000, randomize: true };

/**
 * Runs the first connection of a platform in the background so that `bot.initialize()` never rejects
 * (contracts 9.4): a failed attempt is recorded and retried with backoff 1 s to 60 s.
 */
export class ConnectLoop {
  private stopped = false;
  private task: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  constructor(
    private readonly status: StatusRecorder,
    private readonly logger: PinoLogger,
  ) {}

  start(attempt: () => Promise<void>): void {
    if (this.task) {
      throw new Error(`${this.status.name}: connection loop already started`);
    }
    this.task = this.run(attempt);
  }

  private async run(attempt: () => Promise<void>): Promise<void> {
    let delay = FIRST_RETRY_MS;
    while (!this.stopped) {
      this.status.connecting();
      try {
        await attempt();
        this.status.connected();
        this.logger.info({ platform: this.status.name }, "platform connected");
        return;
      } catch (e) {
        this.status.failed(e);
        this.logger.warn({ platform: this.status.name, err: e, retryInMs: delay }, "platform connection failed");
      }
      if (this.stopped) {
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }

  /** Ends the loop; when the connection was made, `stopReceiving` closes it. */
  async stop(stopReceiving: () => Promise<void>): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.task;
    await stopReceiving();
  }
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

/** ChatFullInfo of the Bot API 7.3 split: `Chat` plus the fields getChat returns (photo, bio, ...). */
type TelegramChatFullInfo = TelegramChat & {
  photo?: { small_file_id: string; big_file_id: string };
  is_bot?: boolean;
};

/** `${apiBaseUrl}/file/bot<token>/<file_path>` (Bot API, getFile); the token must not leave the gateway. */
async function fetchTelegramFile(apiBaseUrl: string, token: string, filePath: string, timeoutMs: number): Promise<Buffer> {
  const fileUrl = `${apiBaseUrl}/file/bot${token}/${filePath}`;
  const response = await fetch(fileUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new NetworkError("telegram", `Failed to download Telegram file: ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

export class GatewayTelegramAdapter extends TelegramAdapter {
  readonly status: StatusRecorder;
  private readonly loop: ConnectLoop;
  /** Upper bound of one avatar download; the gateway config sets the same value for attachments. */
  private readonly downloadTimeoutMs: number;

  constructor(config: TelegramAdapterConfig, status: StatusRecorder, logger: PinoLogger, downloadTimeoutMs: number) {
    super(config);
    this.status = status;
    this.loop = new ConnectLoop(status, logger);
    this.downloadTimeoutMs = downloadTimeoutMs;
  }

  override async initialize(chat: ChatInstance): Promise<void> {
    this.loop.start(() => super.initialize(chat));
  }

  protected override async telegramFetch<TResult>(
    method: string,
    payload?: Record<string, unknown> | FormData,
    request?: { signal?: AbortSignal },
  ): Promise<TResult> {
    if (method !== "getUpdates") {
      return super.telegramFetch<TResult>(method, payload, request);
    }
    let result: TResult;
    try {
      result = await super.telegramFetch<TResult>(method, payload, request);
    } catch (e) {
      if (!isAbort(e)) {
        if (e instanceof AuthenticationError) {
          this.status.failed(e);
        } else {
          this.status.disconnected(e);
        }
      }
      throw e;
    }
    this.status.connected();
    return result;
  }

  /** drain: stop polling (contracts 4.1). */
  async stopReceiving(): Promise<void> {
    await this.loop.stop(() => this.stopPolling());
  }

  /** getChat of DESIGN 6.2.1: `photo` is in ChatFullInfo and only for a chat the bot knows. */
  private async fullChat(chatId: string): Promise<TelegramChatFullInfo> {
    return this.telegramFetch<TelegramChatFullInfo>("getChat", { chat_id: chatId });
  }

  /**
   * Profile of a user or of a group posting as a chat (DESIGN 6.2.1). `getChat` gives no `is_bot`, so `false` means
   * "the platform did not say"; querying works only for chats the bot has seen. The avatar is left out: the file
   * URL carries the bot token, so `avatar()` downloads the image instead.
   */
  async profileInfo(chatId: string): Promise<ProfileInfo> {
    const chat = await this.fullChat(chatId);
    const personal = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
    return {
      userId: String(chat.id),
      fullName: chat.title ?? (personal !== "" ? personal : String(chat.id)),
      userName: chat.username ?? (personal !== "" ? personal : String(chat.id)),
      isBot: (chat as { is_bot?: boolean }).is_bot === true,
    };
  }

  /** The largest profile photo of the user, or null when getUserProfilePhotos returns none or is refused. */
  async profilePhoto(userId: string): Promise<Buffer | null> {
    if (!/^\d+$/.test(userId)) {
      return null;
    }
    let result: { photos?: { file_id: string }[][] };
    try {
      result = await this.telegramFetch<{ photos?: { file_id: string }[][] }>("getUserProfilePhotos", {
        user_id: userId,
        limit: 1,
      });
    } catch (e) {
      // A user who never talked to the bot and shares no group: "Bad Request: user not found".
      if (e instanceof ValidationError) {
        return null;
      }
      throw e;
    }
    const photo = result.photos?.[0]?.at(-1);
    return photo === undefined ? null : this.downloadFileBytes(photo.file_id);
  }

  /**
   * The big profile photo of a chat. For a private chat this is the same user as the chat; for telegram:chat:<id>
   * it is the group or channel photo.
   */
  async chatPhoto(chatId: string): Promise<Buffer | null> {
    const chat = await this.fullChat(chatId);
    return chat.photo === undefined ? null : this.downloadFileBytes(chat.photo.big_file_id);
  }

  /**
   * Bytes of a Telegram file, by the same two steps as the library's own `downloadFile`: getFile, then
   * `https://api.telegram.org/file/bot<token>/<file_path>` (Bot API).
   */
  async downloadFileBytes(fileId: string): Promise<Buffer> {
    const file = await this.telegramFetch<{ file_path?: string }>("getFile", { file_id: fileId });
    if (file.file_path === undefined) {
      throw new ResourceNotFoundError("telegram", "file");
    }
    const token = this.staticBotToken ?? (await this.resolveBotToken());
    return fetchTelegramFile(this.apiBaseUrl, token, file.file_path, this.downloadTimeoutMs);
  }
}

const QQ_USER_CACHE_MAX = 10_000;

export class GatewayQQAdapter extends QQAdapter {
  readonly status: StatusRecorder;
  /** `[platforms.qq] markdown`: text goes out as native markdown messages, which need a platform permission. */
  readonly markdown: boolean;
  private readonly loop: ConnectLoop;
  /** Seen QQ openids mapped to their latest known display name (null when seen without a distinct nickname). */
  private readonly userNames = new Map<string, string | null>();

  constructor(config: QQSocketModeAdapterConfig, markdown: boolean, status: StatusRecorder, logger: PinoLogger) {
    super(config);
    this.markdown = markdown;
    this.status = status;
    this.loop = new ConnectLoop(status, logger);
  }

  override async initialize(chat: ChatInstance): Promise<void> {
    this.loop.start(() => super.initialize(chat));
  }

  /** drain: stop socket mode (contracts 4.1). */
  async stopReceiving(): Promise<void> {
    await this.loop.stop(() => this.stopSocketMode());
  }

  /**
   * The QQ adapter appends the text of every `msg_elements` entry to `message.text`, including the quoted message
   * that gateway exposes as `replyTo`, which would show the quote twice. Parse the text without the element that
   * `ref_msg_idx` points to, keeping the attachments and raw payload of the full message (DESIGN 6.2.2).
   */
  override parseMessage(raw: QQRawMessage): Message<QQRawMessage> {
    const message = super.parseMessage(raw);
    const quoted = raw._chat_quoted_message;
    if (quoted === undefined || raw.msg_elements === undefined) {
      return message;
    }
    const elements = raw.msg_elements.filter((element) => element.msg_idx !== quoted.msgIdx);
    if (elements.length === raw.msg_elements.length) {
      return message;
    }
    const outer = super.parseMessage({ ...raw, msg_elements: elements });
    message.text = outer.text;
    message.formatted = outer.formatted;
    return message;
  }

  rememberUser(openId: string, name: string | null): void {
    const existing = this.userNames.get(openId) ?? null;
    const next = name !== null && name !== "" && name !== openId ? name : existing;
    if (this.userNames.has(openId)) {
      this.userNames.delete(openId);
    } else if (this.userNames.size >= QQ_USER_CACHE_MAX) {
      const oldest = this.userNames.keys().next().value;
      if (oldest !== undefined) {
        this.userNames.delete(oldest);
      }
    }
    this.userNames.set(openId, next);
  }

  cachedUserName(openId: string): string | null {
    return this.userNames.get(openId) ?? null;
  }

  hasUser(openId: string): boolean {
    return this.userNames.has(openId);
  }
}

/**
 * The official Slack adapter in socket mode (DESIGN 6.2.3). `initialize()` resolves only after Slack sent the
 * `hello` frame over the socket and rejects when the first connection cannot be made, so the first connection goes
 * into the same retry loop as Telegram and QQ. After that `@slack/socket-mode` reconnects by itself.
 */
export class GatewaySlackAdapter extends SlackAdapter {
  readonly status: StatusRecorder;
  private readonly loop: ConnectLoop;
  private readonly channelNames = new Map<string, string>();
  private readonly channelNameLoads = new Map<string, Promise<void>>();
  /** The client this subclass built in `startSocketMode`; the library keeps its own in a private field. */
  private socketClientForStop: SocketModeClient | null = null;
  private lastSlashSec = 0;
  private slashMicro = 0;

  constructor(config: SlackAdapterConfig, status: StatusRecorder, logger: PinoLogger) {
    super(config);
    this.status = status;
    this.loop = new ConnectLoop(status, logger);
  }

  protected override handleSlackError(error: unknown): never {
    this.status.recordError(error);
    return super.handleSlackError(error);
  }

  override async initialize(chat: ChatInstance): Promise<void> {
    this.loop.start(async () => {
      // The adapter's own bot user id lookup logs a failure and connects anyway, and without the id it cannot tell
      // the bot's own messages apart: they would be recorded and, in a channel whose trigger is `all`, start a
      // reply loop. The lookup therefore happens here, where a failure is a failed connection and is retried.
      if (!this.botUserId) {
        const auth = await this.webClient.auth.test({});
        if (typeof auth.user_id !== "string") {
          throw new Error(`Slack auth.test 没有返回 user_id：${JSON.stringify(auth)}`);
        }
        this._botUserId = auth.user_id;
        this._botId = typeof auth.bot_id === "string" ? auth.bot_id : null;
        if (typeof auth.user === "string" && auth.user.trim() !== "") {
          (this as unknown as { userName: string }).userName = auth.user;
        }
      }
      await super.initialize(chat);
    });
  }

  private nextSlackTs(): string {
    const nowMs = Date.now();
    const sec = Math.floor(nowMs / 1000);
    let micro = (nowMs % 1000) * 1000;
    if (sec < this.lastSlashSec) {
      this.slashMicro += 1;
      return `${this.lastSlashSec}.${String(this.slashMicro).padStart(6, "0")}`;
    }
    if (sec === this.lastSlashSec && micro <= this.slashMicro) {
      micro = this.slashMicro + 1;
      if (micro >= 1_000_000) {
        this.lastSlashSec += 1;
        this.slashMicro = 0;
        return `${this.lastSlashSec}.000000`;
      }
    } else {
      this.lastSlashSec = sec;
    }
    this.slashMicro = micro;
    return `${this.lastSlashSec}.${String(this.slashMicro).padStart(6, "0")}`;
  }

  override parseMessage(raw: Parameters<SlackAdapter["parseMessage"]>[0]): Message<unknown> {
    if (raw && typeof raw === "object") {
      const r = raw as unknown as Record<string, unknown>;
      if (typeof r.command === "string" && r.ts === undefined && r.channel === undefined) {
        const cmd = r.command.startsWith("/") ? r.command : `/${r.command}`;
        const textArg = typeof r.text === "string" ? r.text : "";
        const text = textArg !== "" ? `${cmd} ${textArg}` : cmd;
        return super.parseMessage({
          type: "message",
          channel: typeof r.channel_id === "string" ? r.channel_id : "",
          user: typeof r.user_id === "string" ? r.user_id : "",
          text,
          ts: this.nextSlackTs(),
        });
      }
    }
    return super.parseMessage(raw);
  }

  private channelKey(id: string): string {
    return `slack:${this.decodeThreadId(id).channel}`;
  }

  /**
   * Looks up a Slack user via `users.info` with caching, returning `null` only when Slack confirms `user_not_found`.
   * Platform/network/rate-limit errors are recorded on `status` and rethrown so callers can distinguish missing users
   * from platform failures (DESIGN 6.8).
   */
  async getUserStrict(userId: string): Promise<UserInfo | null> {
    type CachedSlackUser = {
      avatarUrl?: string;
      displayName: string;
      email?: string;
      isBot?: boolean;
      realName: string;
    };
    const cacheKey = `slack:user:${this.installationCacheScope()}${userId}`;
    if (this.chat) {
      const cached = await this.chat.getState().get<CachedSlackUser>(cacheKey);
      if (cached) {
        return {
          avatarUrl: cached.avatarUrl,
          email: cached.email,
          fullName: cached.realName,
          isBot: cached.isBot ?? false,
          userId,
          userName: cached.displayName,
        };
      }
    }
    let result: Awaited<ReturnType<typeof this.webClient.users.info>>;
    try {
      result = await this.webClient.users.info({ user: userId });
    } catch (e) {
      if (isSlackUserNotFound(e)) {
        return null;
      }
      this.status.recordError(e);
      throw e;
    }
    const user = result.user;
    if (!user) {
      return null;
    }
    const displayName = user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || userId;
    const realName = user.real_name || user.profile?.real_name || displayName;
    const cached: CachedSlackUser = {
      avatarUrl: user.profile?.image_192,
      displayName,
      email: user.profile?.email,
      isBot: user.is_bot,
      realName,
    };
    if (this.chat) {
      await this.chat.getState().set(cacheKey, cached, GatewaySlackAdapter.USER_CACHE_TTL_MS);
    }
    return {
      avatarUrl: cached.avatarUrl,
      email: cached.email,
      fullName: cached.realName,
      isBot: cached.isBot ?? false,
      userId,
      userName: cached.displayName,
    };
  }

  /** The channel name already looked up, without a Web API call (DESIGN 6.2.3). */
  cachedChannelName(channelId: string): string | null {
    return this.channelNames.get(this.channelKey(channelId)) ?? null;
  }

  /**
   * Looks up the name of a channel ("#general", the other user's name in a DM) with `conversations.info` and caches
   * it by channel key; Slack message events carry no name (DESIGN 6.2.3). Ingestion never waits for this: the call is
   * started in the background and the name is used from the next message on. A failure is only recorded in the
   * platform status.
   */
  async refreshChannelName(channelId: string): Promise<void> {
    const key = this.channelKey(channelId);
    if (this.channelNames.has(key)) {
      return;
    }
    const existing = this.channelNameLoads.get(key);
    if (existing) {
      return existing;
    }
    const { channel } = this.decodeThreadId(channelId);
    const load = (async () => {
      try {
        const result = await this.webClient.conversations.info({ channel });
        const info = result.channel as { name?: string; is_im?: boolean; user?: string } | undefined;
        let name: string | null = null;
        if (info?.is_im === true && info.user !== undefined) {
          const user = await this.getUserStrict(info.user);
          name = user ? user.fullName : null;
        } else if (info?.name !== undefined) {
          name = `#${info.name}`;
        }
        if (name !== null) {
          this.channelNames.set(key, name);
        }
      } catch (e) {
        this.status.recordError(e);
      } finally {
        this.channelNameLoads.delete(key);
      }
    })();
    this.channelNameLoads.set(key, load);
    return load;
  }

  /**
   * `startSocketMode()` of the library builds its own `SocketModeClient`, whose Web API client retries
   * `apps.connections.open` up to 100 times with growing delays; a wrong app token would keep `start()` running for
   * hours and `disconnect()` never stops it. The client is built here with the same settings and a retry count the
   * ConnectLoop bounds, and connected the same way the library does.
   */
  protected override async startSocketMode(): Promise<void> {
    if (!this.appToken) {
      throw new ValidationError("slack", "appToken is required for socket mode");
    }
    const client = new SocketModeClient({
      appToken: this.appToken,
      autoReconnectEnabled: false,
      clientOptions: {
        retryConfig: SLACK_RETRY_CONFIG,
        timeout: SLACK_REQUEST_TIMEOUT_MS,
        ...(this.slackApiUrl !== undefined ? { slackApiUrl: this.slackApiUrl } : {}),
      },
    });
    client.on("slack_event", ({ ack, body, type, retry_num, retry_reason }) => {
      void this.routeSocketEvent(body, type, ack, undefined, retry_num).catch((error: unknown) => {
        this.logger.error("Error processing socket mode event", { type, retry_num, retry_reason, error });
      });
    });
    this.socketClientForStop = client;
    await client.start();
    // Pinned to @slack/socket-mode 2.0.7: autoReconnectEnabled stays false during the
    // initial apps.connections.open/handshake so ConnectLoop owns bounded retries, and is
    // enabled after hello so subsequent disconnects use the library's reconnection.
    (client as unknown as { autoReconnectEnabled: boolean }).autoReconnectEnabled = true;
    this.logger.info("Slack socket mode connected");
  }

  /** drain: stop socket mode (contracts 4.1). */
  async stopReceiving(): Promise<void> {
    await this.loop.stop(async () => {
      await this.socketClientForStop?.disconnect();
      this.socketClientForStop = null;
      await this.disconnect();
    });
  }
}

/** Connection status of the QQ adapter from its log lines (the adapter has no status API). */
function qqStatusObserver(status: StatusRecorder, stopping: () => boolean): LogObserver {
  const detail = (args: unknown[]): string => {
    const [first] = args;
    if (first instanceof Error) return first.message;
    if (first && typeof first === "object") return JSON.stringify(first);
    return first === undefined ? "" : String(first);
  };
  return (_level, message, args) => {
    if (stopping()) {
      return;
    }
    switch (message) {
      case "QQ gateway connected":
        status.connected();
        break;
      case "QQ gateway closed":
        status.disconnected();
        break;
      case "QQ gateway socket error":
      case "QQ gateway reconnect failed":
      case "QQ gateway message handling failed":
      case "QQ gateway heartbeat ACK timed out; reconnecting":
      case "QQ gateway session invalidated":
        status.recordError(`${message} ${detail(args)}`.trim());
        break;
      case "QQ gateway closed with a terminal configuration/authentication code":
        status.failed(`${message} ${detail(args)}`.trim());
        break;
    }
  };
}

/** The adapters registered in the Chat object: only enabled platforms (DESIGN 6.1). */
export class Platforms {
  readonly adapters: Record<string, Adapter> = {};
  readonly telegram: GatewayTelegramAdapter | null = null;
  readonly qq: GatewayQQAdapter | null = null;
  readonly slack: GatewaySlackAdapter | null = null;
  readonly console: ConsoleAdapter | null = null;
  private stopping = false;
  private stopTask: Promise<void> | null = null;

  constructor(cfg: GatewayConfig, logger: PinoLogger, chatLogger: ChatLogger) {
    if (cfg.platforms.telegram) {
      const status = new StatusRecorder("telegram", "connecting");
      // Created without userName so that getMe sets the real bot name (contracts 9.4).
      this.telegram = new GatewayTelegramAdapter(
        {
          botToken: cfg.platforms.telegram.botToken,
          mode: "polling",
          mentionOnReply: true,
          logger: chatLogger.child("telegram"),
          longPolling: { allowedUpdates: ["message", "edited_message", "callback_query", "message_reaction"] },
        },
        status,
        logger,
        cfg.attachmentTimeoutMs,
      );
      this.adapters.telegram = this.telegram;
    }
    if (cfg.platforms.qq) {
      const status = new StatusRecorder("qq", "connecting");
      this.qq = new GatewayQQAdapter(
        {
          appId: cfg.platforms.qq.appId,
          clientSecret: cfg.platforms.qq.clientSecret,
          mode: "socket",
          sandbox: cfg.platforms.qq.sandbox,
          userName: cfg.userName,
          logger: observedLogger(chatLogger.child("qq"), qqStatusObserver(status, () => this.stopping)),
        },
        cfg.platforms.qq.markdown,
        status,
        logger,
      );
      this.adapters.qq = this.qq;
    }
    if (cfg.platforms.slack) {
      const status = new StatusRecorder("slack", "connecting");
      this.slack = new GatewaySlackAdapter(
        {
          botToken: cfg.platforms.slack.botToken,
          appToken: cfg.platforms.slack.appToken,
          mode: "socket",
          userName: cfg.userName,
          logger: chatLogger.child("slack"),
          webClientOptions: { retryConfig: SLACK_RETRY_CONFIG, timeout: SLACK_REQUEST_TIMEOUT_MS },
        },
        status,
        logger,
      );
      this.adapters.slack = this.slack;
    }
    if (cfg.console) {
      this.console = new ConsoleAdapter({
        inputFd: cfg.console.inputFd,
        outputFd: cfg.console.outputFd,
        filesDir: cfg.consoleFilesDir,
        workspaceDir: cfg.workspaceDir,
        userName: cfg.userName,
        logger: logger.child({ scope: "console" }),
      });
      this.adapters.console = this.console;
    }
  }

  names(): Set<string> {
    return new Set(Object.keys(this.adapters));
  }

  /** The adapter of a thread id, channel id or message ref; undefined for platforms that are not enabled. */
  adapterFor(id: string): Adapter | undefined {
    return this.adapters[platformOf(id)];
  }

  statuses(): PlatformStatus[] {
    const list: PlatformStatus[] = [];
    if (this.telegram) list.push(this.telegram.status.snapshot());
    if (this.qq) list.push(this.qq.status.snapshot());
    if (this.slack) list.push(this.slack.status.snapshot());
    if (this.console) list.push(this.console.status.snapshot());
    return list;
  }

  /** Bot user name per platform for `hello.self`. */
  selfNames(): Record<string, string> {
    const self: Record<string, string> = {};
    for (const [name, adapter] of Object.entries(this.adapters)) {
      self[name] = adapter.userName;
    }
    return self;
  }

  /** Stops receiving from every platform; outbound sending keeps working. */
  stopReceiving(): Promise<void> {
    this.stopTask ??= (async () => {
      this.stopping = true;
      this.console?.stopInput();
      const results = await Promise.allSettled([
        this.telegram?.stopReceiving(),
        this.qq?.stopReceiving(),
        this.slack?.stopReceiving(),
      ]);
      const errors = results
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => r.reason);
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "停止平台接收失败");
      }
    })();
    return this.stopTask;
  }
}

function isSlackUserNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const e = error as { code?: unknown; data?: { error?: unknown } };
  return e.code === "slack_webapi_platform_error" && e.data?.error === "user_not_found";
}
