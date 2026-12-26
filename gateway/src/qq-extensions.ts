import { QQ_GROUP_MUTE_MEMBER_BATCH_LIMIT, type QQGroupMuteMemberOp } from "@amatsuka/chat-adapter-qq";
import { z } from "zod";
import type { PlatformExtensions } from "./platform-extensions.ts";
import type { GatewayQQAdapter } from "./platforms.ts";
import { INVALID_PARAMS, RpcError, nonEmptyString } from "./rpc.ts";

const qqGroupTargetSchema = nonEmptyString.describe("QQ 群频道或会话串 ID，例如 qq:group/<group_openid>");
const qqMemberSchema = nonEmptyString.describe("QQ 群成员身份（qq:<member_openid>）或 member_openid");
const qqMuteExpireAtSchema = z.iso
  .datetime({ offset: true })
  .refine((v) => Date.parse(v) > Date.now(), "禁言到期时间必须晚于当前时间")
  .describe("禁言到期时间，RFC3339 格式（含时区偏移）且必须晚于当前时间，例如 2026-12-26T20:00:00+08:00");

const qqMuteMemberOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add"), member: qqMemberSchema, muteExpireAt: qqMuteExpireAtSchema }),
  z.strictObject({ op: z.literal("update"), member: qqMemberSchema, muteExpireAt: qqMuteExpireAtSchema }),
  z.strictObject({ op: z.literal("del"), member: qqMemberSchema }),
]);

const qqGroupMuteGetParams = z.strictObject({
  target: qqGroupTargetSchema,
});

const qqGroupMuteUpdateParams = z.strictObject({
  target: qqGroupTargetSchema,
  members: z
    .array(qqMuteMemberOpSchema)
    .min(1)
    .max(QQ_GROUP_MUTE_MEMBER_BATCH_LIMIT)
    .describe(`成员禁言操作列表，单次 1-${QQ_GROUP_MUTE_MEMBER_BATCH_LIMIT} 人（仅普通成员）`),
});

function qqGroupOpenId(qq: GatewayQQAdapter, channelId: string): string {
  const decoded = qq.decodeThreadId(channelId);
  if (decoded.type !== "group") {
    throw new RpcError(INVALID_PARAMS, `目标 ${channelId} 不是 QQ 群频道（需要 qq:group/<group_openid>）`);
  }
  return decoded.groupOpenId;
}

function normalizeQQMemberOpenId(member: string): string {
  const trimmed = member.trim();
  if (trimmed !== member || trimmed === "") {
    throw new RpcError(INVALID_PARAMS, `QQ 成员身份格式不正确：${JSON.stringify(member)}`);
  }
  let openId = trimmed;
  if (trimmed.includes(":")) {
    if (!trimmed.startsWith("qq:")) {
      throw new RpcError(INVALID_PARAMS, `QQ 成员身份必须属于 qq 平台：${member}`);
    }
    openId = trimmed.slice(3);
  }
  if (openId === "" || openId.includes(":") || openId.includes("/") || /\s/.test(openId)) {
    throw new RpcError(INVALID_PARAMS, `QQ 成员 openid 格式不正确：${member}`);
  }
  return openId;
}

export function registerQQExtensions(registry: PlatformExtensions, qq: GatewayQQAdapter): void {
  registry.register({
    platform: "qq",
    action: "group.mute.get",
    description: "查询 QQ 群的禁言状态与当前被禁言成员列表（需要机器人为群管理员）",
    readOnly: true,
    paramsSchema: qqGroupMuteGetParams,
    execute: ({ target }, ctx) => {
      const channelId = ctx.assertBoundChannel(target);
      return qq.getQQGroupMuteState(qqGroupOpenId(qq, channelId));
    },
  });

  registry.register({
    platform: "qq",
    action: "group.mute.update",
    description: `批量设置、修改或解除 QQ 群普通成员禁言（单次最多 ${QQ_GROUP_MUTE_MEMBER_BATCH_LIMIT} 人，不能操作群主/管理员/机器人，需要机器人为群管理员）`,
    readOnly: false,
    paramsSchema: qqGroupMuteUpdateParams,
    execute: ({ target, members }, ctx) => {
      const channelId = ctx.assertBoundChannel(target);
      const groupOpenId = qqGroupOpenId(qq, channelId);
      const ops: QQGroupMuteMemberOp[] = members.map((item) => {
        const memberOpenId = normalizeQQMemberOpenId(item.member);
        return item.op === "del"
          ? { op: "del", member_openid: memberOpenId }
          : { op: item.op, member_openid: memberOpenId, mute_expire_at: item.muteExpireAt };
      });
      return qq.updateQQGroupMemberMute(groupOpenId, { members: ops });
    },
  });
}
