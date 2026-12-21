import {
  NetworkError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
  downloadAttachment,
} from "@chat-adapter/shared";
import type { UserInfo } from "chat";
import type { GatewayConfig } from "./config.ts";
import { safeFileName } from "./console-adapter.ts";
import { saveInboxFile } from "./ingest.ts";
import { errorText, type PinoLogger } from "./log.ts";
import type { MessageLog } from "./message-log.ts";
import type { GatewayTelegramAdapter, Platforms } from "./platforms.ts";
import { CONSOLE_OPERATOR } from "./repo.ts";
import { APP_ERROR, INVALID_PARAMS, RpcError } from "./rpc.ts";
import { localDate } from "./time.ts";
import type { ProfileInfo, WireAvatar, WireUserInfo } from "./types.ts";

export function qqAvatarUrl(appId: string, openid: string): string {
  return `https://q.qlogo.cn/qqapp/${encodeURIComponent(appId)}/${encodeURIComponent(openid)}/640`;
}

/** qlogo answers a missing avatar with HTTP 200 and `X-Info: notexist*`; thrown from `onResponse` to skip reading body. */
class QqNoAvatar extends Error {}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function imageType(data: Buffer): { ext: string; mimeType: string } | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) return { ext: "png", mimeType: "image/png" };
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { ext: "jpg", mimeType: "image/jpeg" };
  if (data.length >= 6 && data.subarray(0, 4).toString("latin1") === "GIF8") return { ext: "gif", mimeType: "image/gif" };
  if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") {
    return { ext: "webp", mimeType: "image/webp" };
  }
  return null;
}

async function ignoreTelegramNotFound<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ValidationError || e instanceof ResourceNotFoundError || e instanceof PermissionError) return null;
    throw e;
  }
}

const stripChatPrefix = (userId: string): string => (userId.startsWith("chat:") ? userId.slice(5) : userId);

function toProfileInfo(user: UserInfo | null): ProfileInfo | null {
  if (user === null) return null;
  return {
    userId: user.userId,
    fullName: user.fullName,
    userName: user.userName,
    isBot: user.isBot,
    ...(user.avatarUrl !== undefined ? { avatarUrl: user.avatarUrl } : {}),
    ...(user.email !== undefined ? { email: user.email } : {}),
  };
}

export class UserProfiles {
  constructor(
    private readonly deps: {
      cfg: GatewayConfig;
      platforms: Platforms;
      log: MessageLog;
      logger: PinoLogger;
    },
  ) {}

  private resolve(identity: string): { platform: string; userId: string } {
    const i = identity.indexOf(":");
    if (i <= 0 || i === identity.length - 1) {
      throw new RpcError(INVALID_PARAMS, `identity 应当写成 <平台>:<用户 id>，收到 ${JSON.stringify(identity)}`);
    }
    const platform = identity.slice(0, i);
    if (!this.deps.platforms.adapterFor(identity)) {
      throw new RpcError(APP_ERROR, `平台 ${platform} 没有启用，无法查询 ${identity}`);
    }
    return { platform, userId: identity.slice(i + 1) };
  }

  async info(identity: string): Promise<WireUserInfo | null> {
    const { platform, userId } = this.resolve(identity);
    if (identity === CONSOLE_OPERATOR) {
      return { identity, userId: "operator", fullName: "控制台", userName: "operator", isBot: false };
    }
    let info: ProfileInfo | null = null;
    if (platform === "slack") {
      info = toProfileInfo(await this.deps.platforms.slack!.getUserStrict(userId));
    } else if (platform === "telegram") {
      info = await ignoreTelegramNotFound(() => this.deps.platforms.telegram!.profileInfo(stripChatPrefix(userId)));
    }
    if (info === null) {
      const sender = this.deps.log.lastSender(identity);
      if (sender !== undefined) {
        info = { userId: stripChatPrefix(userId), fullName: sender.name, userName: sender.name, isBot: sender.isBot };
      }
    }
    return info === null ? null : { identity, ...info };
  }

  async avatar(identity: string): Promise<WireAvatar | null> {
    const { platform, userId } = this.resolve(identity);
    let data: Buffer | null = null;
    if (platform === "slack") {
      const user = await this.deps.platforms.slack!.getUserStrict(userId);
      if (user?.avatarUrl !== undefined) {
        data = await downloadAttachment(user.avatarUrl, {
          adapter: "slack",
          limit: this.deps.cfg.imageMaxBytes,
          timeoutMs: this.deps.cfg.attachmentTimeoutMs,
        });
      }
    } else if (platform === "telegram") {
      const tg: GatewayTelegramAdapter = this.deps.platforms.telegram!;
      data = await ignoreTelegramNotFound(() =>
        userId.startsWith("chat:") ? tg.chatPhoto(userId.slice(5)) : tg.profilePhoto(userId),
      );
    } else if (platform === "qq") {
      data = await this.qqAvatar(this.deps.cfg.platforms.qq!.appId, userId);
    }
    if (data === null) return null;
    const type = imageType(data);
    if (type === null) {
      throw new Error(`${identity} 的头像不是可识别的图片（${data.length} 字节）`);
    }
    const date = localDate(new Date());
    const fileName = `${safeFileName(identity)}-avatar.${type.ext}`;
    await saveInboxFile(this.deps.cfg.workspaceDir, date, fileName, data);
    return { identity, path: `inbox/${date}/${fileName}`, mimeType: type.mimeType, size: data.length };
  }

  private async qqAvatar(appId: string, openid: string): Promise<Buffer | null> {
    try {
      return await downloadAttachment(qqAvatarUrl(appId, openid), {
        adapter: "qq",
        hosts: ["qlogo.cn"],
        limit: this.deps.cfg.imageMaxBytes,
        timeoutMs: this.deps.cfg.attachmentTimeoutMs,
        onResponse: (response) => {
          const info = response.headers["x-info"];
          if (typeof info === "string" && info.startsWith("notexist")) throw new QqNoAvatar();
        },
      });
    } catch (e) {
      if (e instanceof QqNoAvatar) return null;
      if (e instanceof NetworkError) {
        this.deps.logger.warn({ identity: openid, err: errorText(e) }, "qq avatar download failed");
      }
      throw e;
    }
  }
}
