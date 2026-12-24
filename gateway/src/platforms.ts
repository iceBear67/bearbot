import { SlackAdapter, type SlackAdapterConfig } from "@chat-adapter/slack";
import { type TelegramChat, TelegramAdapter, type TelegramAdapterConfig } from "@chat-adapter/telegram";
import { QQAdapter, type QQRawMessage, type QQSocketModeAdapterConfig } from "@amatsuka/chat-adapter-qq";
import { AuthenticationError, NetworkError, PermissionError, ResourceNotFoundError, ValidationError } from "@chat-adapter/shared";
import { SocketModeClient } from "@slack/socket-mode";
import type { Adapter, ChatInstance, Logger as ChatLogger, Message, UserInfo } from "chat";
import type { GatewayConfig } from "./config.ts";
import { ConsoleAdapter } from "./console-adapter.ts";
import { errorText, observedLogger, type LogObserver, type PinoLogger } from "./log.ts";
import { StatusRecorder } from "./platform-status.ts";
import { platformOf } from "./repo.ts";
import type { PlatformStatus, ProfileInfo } from "./types.ts";

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;
const SLACK_REQUEST_TIMEOUT_MS = 30_000;
const SLACK_RETRY_CONFIG = { retries: 2, minTimeout: 500, maxTimeout: 2000, randomize: true };
const QQ_USER_CACHE_MAX = 10_000;
const QQ_CHANNEL_NAME_RETRY_MS = 60_000;
const QQ_CHANNEL_NAME_DENIED_RETRY_MS = 5 * 60_000;
const QQ_ERROR_LOGS = new Set([
  "QQ gateway socket error",
  "QQ gateway reconnect failed",
  "QQ gateway message handling failed",
  "QQ gateway heartbeat ACK timed out; reconnecting",
  "QQ gateway session invalidated",
]);

export class ConnectLoop {
  private stopped = false;
  private task: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  constructor(
    private readonly status: StatusRecorder,
    private readonly logger: PinoLogger,
  ) {}

  start(attempt: () => Promise<void>): void {
    if (this.task) throw new Error(`${this.status.name}: connection loop already started`);
    this.task = this.run(attempt);
  }

  private async run(attempt: () => Promise<void>): Promise<void> {
    for (let delay = FIRST_RETRY_MS; !this.stopped; delay = Math.min(delay * 2, MAX_RETRY_MS)) {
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
      if (this.stopped) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  async stop(stopReceiving: () => Promise<void>): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.task;
    await stopReceiving();
  }
}

export class ChannelNameCache {
  readonly names = new Map<string, string>();
  readonly loads = new Map<string, Promise<string | null>>();
  private readonly retryAfter = new Map<string, number>();

  get(key: string): string | null {
    return this.names.get(key) ?? null;
  }

  clearFailure(key: string): void {
    this.retryAfter.delete(key);
  }

  refresh(
    key: string,
    load: () => Promise<string | null>,
    options?: { onMissCooldownMs?: number; onError?: (error: unknown) => number | void },
  ): Promise<string | null> {
    const cached = this.names.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    const retryAt = this.retryAfter.get(key);
    if (retryAt !== undefined && Date.now() < retryAt) return Promise.resolve(null);
    const existing = this.loads.get(key);
    if (existing) return existing;
    const task = (async (): Promise<string | null> => {
      try {
        const name = await load();
        if (name !== null) {
          this.names.set(key, name);
          this.retryAfter.delete(key);
          return name;
        }
        if (options?.onMissCooldownMs) this.retryAfter.set(key, Date.now() + options.onMissCooldownMs);
        return null;
      } catch (e) {
        const cooldown = options?.onError?.(e);
        if (cooldown) this.retryAfter.set(key, Date.now() + cooldown);
        return null;
      } finally {
        this.loads.delete(key);
      }
    })();
    this.loads.set(key, task);
    return task;
  }
}

type TelegramChatFullInfo = TelegramChat & { photo?: { small_file_id: string; big_file_id: string }; is_bot?: boolean };

export class GatewayTelegramAdapter extends TelegramAdapter {
  readonly status: StatusRecorder;
  private readonly loop: ConnectLoop;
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
    if (method !== "getUpdates") return super.telegramFetch<TResult>(method, payload, request);
    try {
      const result = await super.telegramFetch<TResult>(method, payload, request);
      this.status.connected();
      return result;
    } catch (e) {
      if (!(e instanceof Error && e.name === "AbortError")) {
        if (e instanceof AuthenticationError) this.status.failed(e);
        else this.status.disconnected(e);
      }
      throw e;
    }
  }

  stopReceiving(): Promise<void> {
    return this.loop.stop(() => this.stopPolling());
  }

  private fullChat(chatId: string): Promise<TelegramChatFullInfo> {
    return this.telegramFetch<TelegramChatFullInfo>("getChat", { chat_id: chatId });
  }

  async profileInfo(chatId: string): Promise<ProfileInfo> {
    const chat = await this.fullChat(chatId);
    const fallback = [chat.first_name, chat.last_name].filter(Boolean).join(" ") || String(chat.id);
    return { userId: String(chat.id), fullName: chat.title ?? fallback, userName: chat.username ?? fallback, isBot: chat.is_bot === true };
  }

  async profilePhoto(userId: string): Promise<Buffer | null> {
    if (!/^\d+$/.test(userId)) return null;
    try {
      const res = await this.telegramFetch<{ photos?: { file_id: string }[][] }>("getUserProfilePhotos", { user_id: userId, limit: 1 });
      const photo = res.photos?.[0]?.at(-1);
      return photo === undefined ? null : this.downloadFileBytes(photo.file_id);
    } catch (e) {
      if (e instanceof ValidationError) return null;
      throw e;
    }
  }

  async chatPhoto(chatId: string): Promise<Buffer | null> {
    const chat = await this.fullChat(chatId);
    return chat.photo === undefined ? null : this.downloadFileBytes(chat.photo.big_file_id);
  }

  async downloadFileBytes(fileId: string): Promise<Buffer> {
    const file = await this.telegramFetch<{ file_path?: string }>("getFile", { file_id: fileId });
    if (file.file_path === undefined) throw new ResourceNotFoundError("telegram", "file");
    const token = this.staticBotToken ?? (await this.resolveBotToken());
    const response = await fetch(`${this.apiBaseUrl}/file/bot${token}/${file.file_path}`, {
      signal: AbortSignal.timeout(this.downloadTimeoutMs),
    });
    if (!response.ok) throw new NetworkError("telegram", `Failed to download Telegram file: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
}

export class GatewayQQAdapter extends QQAdapter {
  readonly status: StatusRecorder;
  readonly markdown: boolean;
  private readonly loop: ConnectLoop;
  private readonly gwLogger: PinoLogger;
  private readonly userNames = new Map<string, string | null>();
  private readonly channelNameCache = new ChannelNameCache();
  private stopping = false;

  constructor(config: QQSocketModeAdapterConfig, markdown: boolean, status: StatusRecorder, logger: PinoLogger) {
    const apiBaseUrl = config.apiBaseUrl ?? (process.env.QQ_API_BASE_URL || undefined);
    const tokenEndpoint = config.tokenEndpoint ?? (process.env.QQ_TOKEN_URL || undefined);
    super({
      ...config,
      ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
      ...(tokenEndpoint !== undefined ? { tokenEndpoint } : {}),
    });
    this.markdown = markdown;
    this.status = status;
    this.gwLogger = logger;
    this.loop = new ConnectLoop(status, logger);
  }

  override async initialize(chat: ChatInstance): Promise<void> {
    this.loop.start(() => super.initialize(chat));
  }

  stopReceiving(): Promise<void> {
    this.stopping = true;
    return this.loop.stop(() => this.stopSocketMode());
  }

  override parseMessage(raw: QQRawMessage): Message<QQRawMessage> {
    const message = super.parseMessage(raw);
    const quoted = raw._chat_quoted_message;
    if (quoted === undefined || raw.msg_elements === undefined) return message;
    const elements = raw.msg_elements.filter((element) => element.msg_idx !== quoted.msgIdx);
    if (elements.length === raw.msg_elements.length) return message;
    const outer = super.parseMessage({ ...raw, msg_elements: elements });
    message.text = outer.text;
    message.formatted = outer.formatted;
    return message;
  }

  rememberUser(openId: string, name: string | null): void {
    const next = name && name !== openId ? name : (this.userNames.get(openId) ?? null);
    if (this.userNames.has(openId)) this.userNames.delete(openId);
    else if (this.userNames.size >= QQ_USER_CACHE_MAX) {
      const oldest = this.userNames.keys().next().value;
      if (oldest !== undefined) this.userNames.delete(oldest);
    }
    this.userNames.set(openId, next);
  }

  cachedUserName(openId: string): string | null {
    return this.userNames.get(openId) ?? null;
  }
  hasUser(openId: string): boolean {
    return this.userNames.has(openId);
  }

  cachedChannelName(channelId: string): string | null {
    const key = this.channelIdFromThreadId(channelId);
    const cached = this.channelNameCache.get(key);
    if (cached !== null) return cached;
    try {
      const decoded = this.decodeThreadId(key);
      return decoded.type === "c2c" ? this.cachedUserName(decoded.userOpenId) : null;
    } catch {
      return null;
    }
  }

  clearChannelNameFailure(channelId: string): void {
    this.channelNameCache.clearFailure(this.channelIdFromThreadId(channelId));
  }

  async refreshChannelName(channelId: string): Promise<string | null> {
    const key = this.channelIdFromThreadId(channelId);
    const cached = this.cachedChannelName(key);
    if (cached !== null || this.stopping) return cached;
    let decoded: ReturnType<QQAdapter["decodeThreadId"]>;
    try {
      decoded = this.decodeThreadId(key);
    } catch {
      return null;
    }
    if (decoded.type !== "group" && decoded.type !== "c2c") return null;
    return this.channelNameCache.refresh(
      key,
      async () => {
        if (decoded.type === "group") return (await this.getQQGroupInfo(decoded.groupOpenId)).group_name?.trim() || null;
        const candidate = (await this.getQQUserInfo(decoded.userOpenId)).username?.trim() || null;
        if (candidate !== null && candidate !== decoded.userOpenId) {
          this.rememberUser(decoded.userOpenId, candidate);
          return candidate;
        }
        return null;
      },
      {
        onMissCooldownMs: QQ_CHANNEL_NAME_RETRY_MS,
        onError: (e) => {
          this.gwLogger.warn({ channelId: key, err: errorText(e) }, "qq channel name lookup failed");
          return e instanceof PermissionError || e instanceof ResourceNotFoundError ? QQ_CHANNEL_NAME_DENIED_RETRY_MS : QQ_CHANNEL_NAME_RETRY_MS;
        },
      },
    );
  }
}

type CachedSlackUser = { avatarUrl?: string; displayName: string; email?: string; isBot?: boolean; realName: string };

const toSlackUserInfo = (userId: string, c: CachedSlackUser): UserInfo => ({
  avatarUrl: c.avatarUrl,
  email: c.email,
  fullName: c.realName,
  isBot: c.isBot ?? false,
  userId,
  userName: c.displayName,
});

const isSlackUserNotFound = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "slack_webapi_platform_error" &&
  (error as { data?: { error?: unknown } }).data?.error === "user_not_found";

export class GatewaySlackAdapter extends SlackAdapter {
  readonly status: StatusRecorder;
  private readonly loop: ConnectLoop;
  private readonly channelNameCache = new ChannelNameCache();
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
      if (!this.botUserId) {
        const auth = await this.webClient.auth.test({});
        if (typeof auth.user_id !== "string") throw new Error(`Slack auth.test 没有返回 user_id：${JSON.stringify(auth)}`);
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
    const micro = (nowMs % 1000) * 1000;
    if (sec > this.lastSlashSec || (sec === this.lastSlashSec && micro > this.slashMicro)) {
      this.lastSlashSec = sec;
      this.slashMicro = micro;
    } else if (++this.slashMicro >= 1_000_000) {
      this.lastSlashSec += 1;
      this.slashMicro = 0;
    }
    return `${this.lastSlashSec}.${String(this.slashMicro).padStart(6, "0")}`;
  }

  override parseMessage(raw: Parameters<SlackAdapter["parseMessage"]>[0]): Message<unknown> {
    if (raw && typeof raw === "object") {
      const r = raw as unknown as Record<string, unknown>;
      if (typeof r.command === "string" && r.ts === undefined && r.channel === undefined) {
        const cmd = r.command.startsWith("/") ? r.command : `/${r.command}`;
        const textArg = typeof r.text === "string" ? r.text : "";
        return super.parseMessage({
          type: "message",
          channel: typeof r.channel_id === "string" ? r.channel_id : "",
          user: typeof r.user_id === "string" ? r.user_id : "",
          text: textArg ? `${cmd} ${textArg}` : cmd,
          ts: this.nextSlackTs(),
        });
      }
    }
    return super.parseMessage(raw);
  }

  private channelKey(id: string): string {
    return `slack:${this.decodeThreadId(id).channel}`;
  }

  async getUserStrict(userId: string): Promise<UserInfo | null> {
    const cacheKey = `slack:user:${this.installationCacheScope()}${userId}`;
    const fromCache = this.chat ? await this.chat.getState().get<CachedSlackUser>(cacheKey) : null;
    if (fromCache) return toSlackUserInfo(userId, fromCache);
    let result: Awaited<ReturnType<typeof this.webClient.users.info>>;
    try {
      result = await this.webClient.users.info({ user: userId });
    } catch (e) {
      if (isSlackUserNotFound(e)) return null;
      this.status.recordError(e);
      throw e;
    }
    const user = result.user;
    if (!user) return null;
    const displayName = user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || userId;
    const cached: CachedSlackUser = {
      avatarUrl: user.profile?.image_192,
      displayName,
      email: user.profile?.email,
      isBot: user.is_bot,
      realName: user.real_name || user.profile?.real_name || displayName,
    };
    if (this.chat) await this.chat.getState().set(cacheKey, cached, GatewaySlackAdapter.USER_CACHE_TTL_MS);
    return toSlackUserInfo(userId, cached);
  }

  cachedChannelName(channelId: string): string | null {
    return this.channelNameCache.get(this.channelKey(channelId));
  }

  refreshChannelName(channelId: string): Promise<string | null> {
    const key = this.channelKey(channelId);
    const { channel } = this.decodeThreadId(channelId);
    return this.channelNameCache.refresh(
      key,
      async () => {
        const info = (await this.webClient.conversations.info({ channel })).channel as { name?: string; is_im?: boolean; user?: string } | undefined;
        return info?.is_im === true && info.user !== undefined
          ? ((await this.getUserStrict(info.user))?.fullName ?? null)
          : info?.name !== undefined
            ? `#${info.name}`
            : null;
      },
      { onError: (e) => void this.status.recordError(e) },
    );
  }

  protected override async startSocketMode(): Promise<void> {
    if (!this.appToken) throw new ValidationError("slack", "appToken is required for socket mode");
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

  stopReceiving(): Promise<void> {
    return this.loop.stop(async () => {
      await this.socketClientForStop?.disconnect();
      this.socketClientForStop = null;
      await this.disconnect();
    });
  }
}

function qqStatusObserver(status: StatusRecorder, stopping: () => boolean): LogObserver {
  const detail = ([first]: unknown[]): string =>
    first instanceof Error ? first.message : first && typeof first === "object" ? JSON.stringify(first) : first === undefined ? "" : String(first);
  return (_level, message, args) => {
    if (stopping()) return;
    if (message === "QQ gateway connected") status.connected();
    else if (message === "QQ gateway closed") status.disconnected();
    else if (message === "QQ gateway closed with a terminal configuration/authentication code") status.failed(`${message} ${detail(args)}`.trim());
    else if (QQ_ERROR_LOGS.has(message)) status.recordError(`${message} ${detail(args)}`.trim());
  };
}

export class Platforms {
  readonly adapters: Record<string, Adapter> = {};
  readonly telegram: GatewayTelegramAdapter | null = null;
  readonly qq: GatewayQQAdapter | null = null;
  readonly slack: GatewaySlackAdapter | null = null;
  readonly console: ConsoleAdapter | null = null;
  private readonly recorders: StatusRecorder[] = [];
  private stopping = false;
  private stopTask: Promise<void> | null = null;

  constructor(cfg: GatewayConfig, logger: PinoLogger, chatLogger: ChatLogger) {
    const register = <T extends Adapter & { status: StatusRecorder }>(name: string, adapter: T): T => {
      this.adapters[name] = adapter;
      this.recorders.push(adapter.status);
      return adapter;
    };
    if (cfg.platforms.telegram) {
      this.telegram = register(
        "telegram",
        new GatewayTelegramAdapter(
          {
            botToken: cfg.platforms.telegram.botToken,
            mode: "polling",
            mentionOnReply: true,
            logger: chatLogger.child("telegram"),
            longPolling: { allowedUpdates: ["message", "edited_message", "callback_query", "message_reaction"] },
          },
          new StatusRecorder("telegram", "connecting"),
          logger,
          cfg.attachmentTimeoutMs,
        ),
      );
    }
    if (cfg.platforms.qq) {
      const status = new StatusRecorder("qq", "connecting");
      this.qq = register(
        "qq",
        new GatewayQQAdapter(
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
        ),
      );
    }
    if (cfg.platforms.slack) {
      this.slack = register(
        "slack",
        new GatewaySlackAdapter(
          {
            botToken: cfg.platforms.slack.botToken,
            appToken: cfg.platforms.slack.appToken,
            mode: "socket",
            userName: cfg.userName,
            logger: chatLogger.child("slack"),
            webClientOptions: { retryConfig: SLACK_RETRY_CONFIG, timeout: SLACK_REQUEST_TIMEOUT_MS },
          },
          new StatusRecorder("slack", "connecting"),
          logger,
        ),
      );
    }
    if (cfg.console) {
      this.console = register(
        "console",
        new ConsoleAdapter({
          inputFd: cfg.console.inputFd,
          outputFd: cfg.console.outputFd,
          filesDir: cfg.consoleFilesDir,
          workspaceDir: cfg.workspaceDir,
          userName: cfg.userName,
          logger: logger.child({ scope: "console" }),
        }),
      );
    }
  }

  names(): Set<string> {
    return new Set(Object.keys(this.adapters));
  }
  adapterFor(id: string): Adapter | undefined {
    return this.adapters[platformOf(id)];
  }
  statuses(): PlatformStatus[] {
    return this.recorders.map((s) => s.snapshot());
  }
  selfNames(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.adapters).map(([name, adapter]) => [name, adapter.userName]));
  }

  stopReceiving(): Promise<void> {
    this.stopTask ??= (async () => {
      this.stopping = true;
      this.console?.stopInput();
      const results = await Promise.allSettled([this.telegram?.stopReceiving(), this.qq?.stopReceiving(), this.slack?.stopReceiving()]);
      const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "停止平台接收失败");
    })();
    return this.stopTask;
  }
}
