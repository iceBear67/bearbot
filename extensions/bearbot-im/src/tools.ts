import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import type { CheckReport } from "./agent-client.ts";
import type { Bridge } from "./bridge.ts";
import type { PlatformCallResult, PlatformListResult, TargetsResult, WireAvatar, WireMessage, WireUserInfo } from "./gateway-client.ts";
import { escapeAttr, escapeText, imageContent, messageFromWire, renderMessage, type SenderIdDisplay } from "./render.ts";
import { emitBeforeApply } from "../../shared/apply-guard.ts";
import { textToolResult as text } from "../../shared/runtime-utils.ts";


const EMPTY_PARAMS = Type.Object({});
const REF_SCHEMA = Type.String({ minLength: 1, description: "消息引用，格式为 <会话串 id>|<消息 id>" });
const IDENTITY_PARAMS = Type.Object({ identity: Type.String({ description: "发送者身份，例如 telegram:123" }) });

const profileText = (u: WireUserInfo): string => [
  `<user identity="${escapeAttr(u.identity)}" user-id="${escapeAttr(u.userId)}">`,
  `名字：${escapeText(u.fullName)}`,
  `用户名：${escapeText(u.userName)}`,
  `机器人：${u.isBot ? "是" : "否"}`,
  ...(u.email !== undefined ? [`邮箱：${escapeText(u.email)}`] : []),
  ...(u.avatarUrl !== undefined ? [`头像地址：${escapeText(u.avatarUrl)}`] : []),
  "</user>",
].join("\n");

function formatCheckReport(report: CheckReport): string {
  const { location, typecheck, trial } = report;
  const lines = [
    `检查 ${report.id}：${report.passed ? "通过" : "不通过"}`,
    `位置检查：${location.passed ? "通过" : "不通过"}${location.message === "" ? "" : `。${location.message}`}`,
    ...location.violations.map((v) => `  ${v}`),
  ];
  if (!typecheck.ran) lines.push("类型检查：没有运行");
  else if (typecheck.passed) lines.push("类型检查：通过");
  else {
    lines.push(
      `类型检查：不通过（${typecheck.errors.length} 个错误）`,
      ...typecheck.errors.map((e) => `  ${e.file === null ? "" : `${e.file}(${e.line ?? "?"},${e.column ?? "?"}): `}${e.code} ${e.message}`),
      ...(typecheck.errors.length === 0 && typecheck.output !== "" ? [typecheck.output] : []),
    );
  }
  if (!trial.ran) lines.push("试运行：没有运行");
  else {
    const exit = `退出码 ${trial.exitCode ?? "无"}，信号 ${trial.signal ?? "无"}${trial.timedOut ? "，超时" : ""}`;
    lines.push(
      `试运行：${trial.passed ? "通过" : `不通过（${exit}）`}`,
      ...trial.extensionErrors.map((e) => `  extension_error ${e.extensionPath} ${e.event}：${e.error}`),
      ...trial.warnings.map((w) => `  警告：${w}`),
      ...(trial.stderr.trim() !== "" ? ["  stderr：", trial.stderr.trimEnd()] : []),
    );
  }
  return [...lines, `报告文件：${report.reportPath}`].join("\n");
}

const formatHistory = (target: string, messages: WireMessage[], senderIds: SenderIdDisplay): string =>
  messages.length === 0
    ? `${target} 没有聊天记录`
    : [
      `<history target="${escapeAttr(target)}">`,
      ...messages.map((w) => renderMessage(messageFromWire(w), {
        seq: w.seq.join(","), direction: w.direction ?? "in",
        ...(w.direction === "out" ? { ref: `${w.thread}|${w.id}` } : {}),
      }, senderIds)),
      "</history>",
    ].join("\n");

const formatTargets = (result: TargetsResult): string =>
  result.targets.length === 0
    ? "没有已绑定的频道"
    : [
      "已绑定的频道：",
      ...result.targets.flatMap((t) => [
        `- ${t.channel}（${t.name === null ? "" : `${t.name}，`}${t.platform}，${t.isDM ? "私聊" : "群"}）`,
        ...t.threads.map((th) => `  会话串 ${th.thread}，最近活动 ${th.lastActiveAt}`),
      ]),
    ].join("\n");

const formatPlatformExtensions = (result: PlatformListResult): string =>
  result.extensions.length === 0
    ? "没有可用的平台扩展"
    : [
      "可用的平台扩展：",
      ...result.extensions.flatMap((ext) => [
        `- ${ext.platform}.${ext.action}（${ext.readOnly ? "只读" : "写操作"}）：${ext.description}`,
        `  参数 schema：${JSON.stringify(ext.inputSchema)}`,
      ]),
    ].join("\n");

export function registerTools(pi: ExtensionAPI, bridge: Bridge): void {
  const add = <T extends TSchema>(
    name: string, label: string, description: string, promptSnippet: string, parameters: T,
    execute: (params: Static<T>) => Promise<AgentToolResult<unknown>>,
  ) => pi.registerTool({ name, label, description, promptSnippet, parameters, execute: (_id, params) => execute(params) });

  add(
    "im_send", "IM 发送",
    "向聊天发送消息或文件。target 默认为本轮的回复目标（origin），也可以是其他已绑定的频道或会话串（用 im_targets 查看）。files 为工作区内的文件路径（相对工作区目录或绝对路径）。replyTo 为要引用回复的消息 id（<message> 的 id、旁观消息中“（消息 …）”里的 id 或 im_history 中的 id），这条消息必须在 target 中。只在需要发送文件、发送到其他频道、长任务中途汇报或引用回复某条消息时使用；本轮的最终回复会自动发回，不需要用它发送，用它发出了本轮的回答时最终文本写 NO_REPLY。",
    "向聊天发送消息或文件（文件、其他频道、中途汇报、引用回复）",
    Type.Object({
      text: Type.Optional(Type.String({ description: "markdown 文本" })),
      files: Type.Optional(Type.Array(Type.String(), { description: "要发送的文件路径" })),
      target: Type.Optional(Type.String({ description: "会话串 id 或频道 id，默认为本轮的 origin" })),
      replyTo: Type.Optional(Type.String({ description: "要引用回复的消息 id；不填时不引用" })),
    }),
    async (params) => {
      const target = params.target ?? bridge.dispatcher.turn?.origin ?? null;
      if (target === null) throw new Error("没有发送目标：本轮没有回复目标，请指定 target（可以用 im_targets 查看）");
      const files = params.files ?? [];
      if ((params.text ?? "").trim() === "" && files.length === 0) throw new Error("text 与 files 不能同时为空");
      if (params.replyTo === "") throw new Error("replyTo 不能为空字符串");
      const result = await bridge.sendOutbound({
        target, markdown: params.text ?? "", files,
        ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }), turn: null,
      });
      if (result.kind === "dropped") return text(`出站中间件 ${result.by} 丢弃了这条消息：${result.reason}`, result);
      if (result.kind === "held") return text(`消息被出站中间件 ${result.middleware} 扣留，目标 ${result.thread}`, result);
      return text(`已发送到 ${result.reply.target}（ref ${result.ref}）`, { ref: result.ref });
    },
  );

  add(
    "im_edit", "IM 编辑消息",
    "编辑机器人已发送的消息。ref 使用 im_send 返回的引用或 im_history 中出站消息的 ref。text 是替换后的完整 Markdown 正文。平台不支持编辑时返回错误。",
    "编辑机器人已发送的消息正文",
    Type.Object({ ref: REF_SCHEMA, text: Type.String({ minLength: 1, description: "替换后的完整 Markdown 正文" }) }),
    async ({ ref, text: markdown }) => {
      if (markdown.trim() === "") throw new Error("text 不能为空");
      await bridge.gateway.request("edit", { ref, markdown });
      return text(`已编辑消息 ${ref}`, { ref });
    },
  );

  add(
    "im_delete", "IM 删除消息",
    "删除指定的聊天消息。ref 使用 im_send 返回的引用或 im_history 中出站消息的 ref。平台不支持删除或机器人没有删除权限时返回错误。",
    "删除指定的聊天消息",
    Type.Object({ ref: REF_SCHEMA }),
    async ({ ref }) => { await bridge.gateway.request("delete", { ref }); return text(`已删除消息 ${ref}`, { ref }); },
  );

  add(
    "im_history", "IM 历史",
    "读取 gateway 记录的聊天历史（包括 bot 自己发出的消息，direction=\"out\"）。target 默认为本轮的 origin；before 是 seq，读取它之前的消息。",
    "读取聊天历史",
    Type.Object({
      target: Type.Optional(Type.String({ description: "会话串 id 或频道 id，默认为本轮的 origin" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "条数，默认 20" })),
      before: Type.Optional(Type.String({ description: "只读取这个 seq 之前的消息" })),
    }),
    async (params) => {
      const target = params.target ?? bridge.dispatcher.turn?.origin ?? null;
      if (target === null) throw new Error("没有目标：本轮没有回复目标，请指定 target");
      const { messages } = await bridge.gateway.request<{ messages: WireMessage[] }>("history", {
        target, limit: params.limit ?? 20, ...(params.before === undefined ? {} : { before: params.before }),
      });
      return text(formatHistory(target, messages, bridge.dispatcher.senderIds()), { count: messages.length });
    },
  );

  add(
    "im_user", "IM 用户资料",
    "查询一个发送者的平台资料：名字、用户名、是否机器人，Slack 上还有邮箱（应用有 users:read.email 时）与头像地址。identity 是完整身份（<message> 的 from 括号里、旁观消息、replyTo 的 sender，例如 telegram:123、telegram:chat:-100123、slack:U123、qq:group/<group openid>）；QQ 身份在提示中出现过一个完整身份后可能缩写成 qq:前三位..后三位，查询时仍写完整身份。QQ 没有用户资料接口，返回最近一次发言的名字；平台查不到时返回 null。头像的大小固定取 640 像素，用 im_avatar 取得图片。",
    "查询发送者的平台资料",
    IDENTITY_PARAMS,
    async ({ identity }) => {
      const { user } = await bridge.gateway.request<{ user: WireUserInfo | null }>("user", { identity });
      return user === null ? text(`查询不到 ${identity} 的资料`, { user: null }) : text(profileText(user), user);
    },
  );

  add(
    "im_avatar", "IM 头像",
    "取得一个发送者的头像，作为图片交给模型。identity 与 im_user 相同。Slack 用头像地址；Telegram 的用户取资料照片，用户没有与 bot 说过话、也不在共同的群里时查不到，telegram:chat:<chat id> 取的是群或频道的头像；QQ 用平台的头像地址。没有头像时返回 null，不拿占位图或别的图片代替。头像由 gateway 下载并保存在工作区 inbox 中。",
    "取得发送者的头像图片",
    IDENTITY_PARAMS,
    async ({ identity }) => {
      const { avatar } = await bridge.gateway.request<{ avatar: WireAvatar | null }>("avatar", { identity });
      if (avatar === null) return text(`${identity} 没有头像`, { avatar: null });
      return {
        content: [
          { type: "text", text: `${identity} 的头像：${avatar.path}（${avatar.mimeType}，${avatar.size} 字节）` },
          imageContent(readFileSync(resolve(bridge.config.workspaceReal, avatar.path)), avatar.mimeType),
        ],
        details: avatar,
      };
    },
  );

  add(
    "im_targets", "IM 目标",
    "列出已绑定的频道与它们最近活动的会话串。",
    "列出已绑定的频道",
    EMPTY_PARAMS,
    async () => { const r = await bridge.gateway.request<TargetsResult>("targets", {}); return text(formatTargets(r), r); },
  );

  add(
    "im_platform_extensions", "IM 平台扩展列表",
    "列出 gateway 当前已启用平台支持的扩展协议操作、读写属性、说明和参数 JSON Schema。调用 im_platform_call 前先用它确认操作名与参数格式。",
    "查看可用的平台扩展协议操作",
    Type.Object({
      platform: Type.Optional(Type.String({ minLength: 1, description: "只查看指定平台的扩展，例如 qq；不填时列出全部已启用平台的扩展" })),
    }),
    async ({ platform }) => {
      const r = await bridge.gateway.request<PlatformListResult>("platform.list", platform === undefined ? {} : { platform });
      return text(formatPlatformExtensions(r), r);
    },
  );

  add(
    "im_platform_call", "IM 平台扩展调用",
    "调用 gateway 提供的平台专有扩展协议操作（例如 QQ 群禁言查询与设置）。先用 im_platform_extensions 查看当前可用操作与参数 schema；涉及频道或群的操作只允许作用于已绑定的频道，QQ 成员身份须写完整身份或 member_openid。",
    "调用平台专有扩展协议操作",
    Type.Object({
      platform: Type.String({ minLength: 1, description: "平台名，例如 qq" }),
      action: Type.String({ minLength: 1, description: "扩展操作名，例如 group.mute.get、group.mute.update" }),
      params: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "操作参数对象，按 im_platform_extensions 返回的 inputSchema 填写" })),
    }),
    async ({ platform, action, params }) => {
      const { result } = await bridge.gateway.request<PlatformCallResult>("platform.call", {
        platform,
        action,
        ...(params === undefined ? {} : { params }),
      });
      const formatted = result === undefined ? "（无返回值）" : JSON.stringify(result, null, 2);
      return text(formatted, { platform, action, result: result ?? null });
    },
  );

  add(
    "bearbot_status", "bearbot 状态",
    "查看 bearbot 的状态：agent 状态、已加载的工具与命令、已注册的中间件与订阅者、待处理的诊断、最近的故障、尚未确认的回滚记录。",
    "查看 bearbot 状态",
    EMPTY_PARAMS,
    async () => text(await bridge.statusText()),
  );

  add(
    "bearbot_logs", "bearbot 日志",
    "读取日志：stderr（agent 进程的标准错误）、rpc（RPC 事件记录）、exits（进程退出记录）、diagnostics（诊断记录）。",
    "读取 agent 日志与诊断",
    Type.Object({
      source: StringEnum(["stderr", "rpc", "exits", "diagnostics"] as const, { description: "日志来源" }),
      n: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "最后多少行，默认 50" })),
    }),
    async ({ source, n = 50 }) => {
      if (source === "diagnostics") {
        const records = bridge.diagnostics.tail(n);
        return text(records.length === 0 ? "没有诊断记录" : records.map((r) => JSON.stringify(r)).join("\n"));
      }
      const lines = await bridge.agent.logs(source, n);
      return text(lines.length === 0 ? "（没有内容）" : lines.join("\n"));
    },
  );

  add(
    "bearbot_check", "bearbot 检查",
    "检查改动：位置检查、类型检查、试运行启动。修改扩展、技能、MCP 配置、设置之后先调用它，通过后再调用 bearbot_apply。",
    "检查改动（位置、类型、试运行）",
    EMPTY_PARAMS,
    async () => { const r = await bridge.agent.check(); return text(formatCheckReport(r), r); },
  );

  add(
    "bearbot_apply", "bearbot 应用",
    "应用改动：daemon 重新检查，保存快照，在本轮结束后重启 agent 进程使改动生效。重启会终止全部运行中的 task_run 后台任务（发送 SIGTERM、丢弃任务记录且不再唤醒通知），也会中止正在运行的后台子代理与工作流（保留会话与阶段检查点，不会自动恢复或发完成通知）。后台存在运行中的子代理或工作流且 force 为 false（默认）时拒绝执行，需等待运行结束或管理好重启后的恢复后再传 force: true。summary 写明改了什么、为什么改。",
    "应用通过检查的改动（本轮结束后重启）",
    Type.Object({
      summary: Type.String({ description: "改了什么、为什么改" }),
      force: Type.Optional(Type.Boolean({
        description: "后台存在运行中的子代理或工作流时是否强制应用并重启，默认为 false。设为 true 时重启会中止它们，重启后需自行使用 subagent_resume / workflow_resume 恢复",
      })),
    }),
    async ({ summary, force = false }) => {
      const turn = bridge.dispatcher.turn;
      if (!turn) throw new Error("没有进行中的回合");
      if (summary.trim() === "") throw new Error("summary 不能为空");
      const beforeApply = emitBeforeApply(pi, force);
      if (!force && beforeApply.rejections.length > 0) {
        throw new Error([
          "bearbot_apply 已被拒绝（force 为 false），未提交快照也未安排重启：",
          ...beforeApply.rejections,
          "请等待上述后台运行结束后再调用 bearbot_apply；如果确实需要立即重启，请先妥善管理重启后的恢复计划，再传入 force: true 调用 bearbot_apply。",
        ].join("\n\n"));
      }
      const requester = turn.kind === "message" ? (turn.messages.at(-1)?.sender.id ?? null) : null;
      const result = await bridge.agent.apply(summary, { thread: turn.origin, requester });
      if (!result.accepted) return text(`检查没有通过，改动没有应用。\n${formatCheckReport(result.report)}`, result);
      bridge.markRestartPending();
      const suffix = beforeApply.warnings.length > 0
        ? `\n${beforeApply.warnings.join("\n")}\n请在本轮的最终回复中告诉用户即将重启。`
        : "请在本轮的最终回复中告诉用户即将重启。";
      return text(`已安排，本轮结束后重启（快照 ${result.snapshot}）。重启会终止全部运行中的 task_run 后台任务并丢弃其记录，且不会再发送唤醒通知。${suffix}`, result);
    },
  );

  add(
    "bearbot_snapshot", "bearbot 快照",
    "快照操作：list 列出快照；diff 比较两个快照（只给 ref 时与它的父提交比较）；restore 把 paths 中的重启生效路径恢复到 ref，不填 paths 时恢复全部重启生效路径，传入空数组 paths: [] 时不执行恢复，恢复后需要再次检查与应用才会生效。",
    "查看、比较、恢复快照",
    Type.Object({
      action: StringEnum(["list", "diff", "restore"] as const, { description: "操作" }),
      ref: Type.Optional(Type.String({ description: "快照引用，例如 apply/3、last-good" })),
      ref2: Type.Optional(Type.String({ description: "diff 的第二个引用" })),
      paths: Type.Optional(Type.Array(Type.String(), {
        description:
          "restore 时只恢复这些路径。路径相对快照工作目录 /bearbot（工作区的上一级目录），例如 workspace/.pi/extensions/foo.ts，不接受绝对路径；只能是重启生效路径（workspace/.pi/ 下的路径、profile/agent/settings.json、profile/agent/models.json）。不填时恢复全部重启生效路径，传入空数组 [] 时不恢复任何路径",
      })),
    }),
    async (params) => {
      const result = await bridge.agent.snapshot({
        action: params.action,
        ...(params.ref === undefined ? {} : { ref: params.ref }),
        ...(params.ref2 === undefined ? {} : { ref2: params.ref2 }),
        ...(params.paths === undefined ? {} : { paths: params.paths }),
      });
      if (params.action === "restore") {
        const restored = result.restored ?? [];
        return text(`${result.text}\n恢复的文件：${restored.length === 0 ? "无" : restored.join("、")}\n恢复的改动需要再次调用 bearbot_check 与 bearbot_apply 才会生效。`, result);
      }
      return text(result.text, result);
    },
  );
}
