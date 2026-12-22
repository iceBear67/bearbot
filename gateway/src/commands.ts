import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Adapter } from "chat";
import { parseArgsStringToArgv } from "string-argv";
import yargsParser from "yargs-parser";
import type { AgentState } from "./agent-state.ts";
import type { GatewayConfig } from "./config.ts";
import { errorText, type PinoLogger } from "./log.ts";
import type { Outbound } from "./outbound.ts";
import { GatewayQQAdapter, GatewaySlackAdapter, type Platforms } from "./platforms.ts";
import { CONSOLE_CHANNEL, CONSOLE_OPERATOR, type BindingRow, type Repo } from "./repo.ts";
import { RpcError } from "./rpc.ts";
import { localDateTime } from "./time.ts";
import type { Interrupt, PlatformStatus, ReplyMode, StatusInfo, Trigger } from "./types.ts";

export interface DaemonClient {
  request(method: string, params: object): Promise<unknown>;
}

export interface ChangeNotifier {
  bindingsChanged(): void;
  adminsChanged(): void;
  classifierChanged(): void;
}

export type CommandContext = {
  adapter: Adapter;
  platform: string;
  threadId: string;
  channelId: string;
  isDM: boolean;
  sender: { identity: string; name: string };
  args: string;
  channelName: string | null;
  replyTarget: { identity: string; name: string | null } | null;
};

class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandError";
  }
}

const OPTION_KEYS = ["trigger", "prefix", "reply", "interrupt"] as const;
const OPTION_FLAGS = new Set(OPTION_KEYS.map((k) => `--${k}`));
const TRIGGERS: readonly Trigger[] = ["mention", "all", "prefix"];
const REPLY_MODES: readonly ReplyMode[] = ["final", "each"];
const INTERRUPTS: readonly Interrupt[] = ["queue", "steer"];
const IDENTITY = /^(telegram|qq|slack|wecom):\S+$/;
const MISSING_VALUE = /^Not enough arguments following: (\S+)$/;

const HELP_TEXT = [
  "bearbot 管理命令（只有管理员可以使用）：",
  "/bb help：命令列表",
  "/bb here：当前频道、会话串、绑定设置与 agent 状态",
  "/bb attach [--trigger mention|all|prefix] [--prefix <文本>] [--reply final|each] [--interrupt queue|steer]：绑定当前频道，私聊默认 all，群默认 mention；已绑定时按参数修改设置",
  "/bb detach [频道ID]：解除指定频道的绑定，省略时使用当前频道。频道 ID 可用 /bb status 查看",
  "/bb new：开启新会话，所有绑定的频道都改用新会话",
  "/bb stop：中止正在进行的回合，队列中的消息不受影响",
  "/bb compact [说明]：压缩当前会话",
  "/bb restart：重启 agent 进程（等待回合结束）",
  "/bb status：组件状态、平台连接状态、绑定的频道、当前故障、维护状态",
  "/bb repair [--force] [说明]：维护状态下带着说明重新修复；加 --force 时中止正在运行的 agent，建立故障并修复",
  "/bb resume：维护状态或修复中不做改动直接恢复运行（修复中将中断 recovery）",
  "/bb rollback [快照]：回滚到指定快照，默认为最近一次应用之前的状态",
  "/bb snapshot list：快照列表",
  "/bb snapshot diff <引用> [引用]：两个快照之间的差异，只给一个引用时与它的父提交比较",
  "/bb admin list：管理员列表",
  "/bb admin add <身份>：添加管理员；也可以回复某人的消息发送 /bb admin add",
  "/bb admin remove <身份>：移除管理员",
  "/bb classifier status：classifier 开关、规则与 CLASSIFIER.md 的状态",
  "/bb classifier on|off：打开或关闭 classifier",
  "/bb classifier allow|deny <工具模式…>：增加放行或拒绝规则",
  "/bb classifier clear <工具模式…>：删除规则",
  "!bb <问题>：在不打断 agent 的情况下询问它正在做什么，由一个单独的会话根据当前会话的内容回答",
  "!steer <文本>：把这条消息插入自己正在进行的回合，不受绑定的 interrupt 设置限制；不能插入时按普通消息排队",
].join("\n");

type OptionKey = (typeof OPTION_KEYS)[number];
type Parsed = { positional: string[]; options: Partial<Record<OptionKey, string>>; repeated: OptionKey | null; missing: OptionKey | null };

function parse(args: string): Parsed {
  const rawTokens = parseArgsStringToArgv(args);
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    tokens.push(OPTION_FLAGS.has(tok) && i + 1 < rawTokens.length ? `${tok}=${rawTokens[++i]!}` : tok);
  }
  const detailed = yargsParser.detailed(tokens, {
    string: [...OPTION_KEYS],
    narg: { trigger: 1, prefix: 1, reply: 1, interrupt: 1 },
    configuration: {
      "camel-case-expansion": false,
      "dot-notation": false,
      "parse-numbers": false,
      "parse-positional-numbers": false,
      "short-option-groups": false,
      "unknown-options-as-args": true,
    },
  });
  let missing: OptionKey | null = null;
  if (detailed.error) {
    const m = MISSING_VALUE.exec(detailed.error.message);
    if (!m || !(OPTION_KEYS as readonly string[]).includes(m[1]!)) throw detailed.error;
    missing = m[1] as OptionKey;
  }
  const options: Parsed["options"] = {};
  let repeated: OptionKey | null = null;
  for (const key of OPTION_KEYS) {
    const v: unknown = detailed.argv[key];
    if (v !== undefined) {
      if (Array.isArray(v)) repeated ??= key;
      else options[key] = String(v);
    }
  }
  return { positional: detailed.argv._.map(String), options, repeated, missing };
}

function restAfter(args: string, count: number): string {
  let rest = args.trimStart();
  for (let i = 0; i < count; i++) rest = rest.replace(/^\S+\s*/, "");
  return rest.trim();
}

function oneOf<T extends string>(key: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) throw new CommandError(`--${key} 的取值只能是 ${allowed.join("、")}`);
  return value as T;
}

const describeBinding = (b: BindingRow): string =>
  `trigger=${b.trigger}${b.trigger === "prefix" ? `，prefix=${b.prefix}` : ""}，reply=${b.replyMode}，interrupt=${b.interrupt}`;

const time = (iso: string | null): string => (iso === null ? "无" : localDateTime(new Date(iso)));

function formatPlatform(p: PlatformStatus): string {
  return [
    `  ${p.name}：${p.state}`,
    ...(p.since ? [`自 ${time(p.since)}`] : []),
    ...(p.lastDisconnectAt ? [`最近断开 ${time(p.lastDisconnectAt)}`] : []),
    ...(p.lastReconnectAt ? [`最近重连 ${time(p.lastReconnectAt)}`] : []),
    ...(p.lastError ? [`最近错误（${time(p.lastErrorAt)}）：${p.lastError}`] : []),
  ].join("，");
}

const SIMPLE_DAEMON_CMDS = new Map<string, [string, object]>([
  ["new", ["session", { action: "new" }]],
  ["restart", ["restart", {}]],
  ["resume", ["resume", {}]],
]);

export class Commands {
  constructor(
    private readonly deps: {
      cfg: GatewayConfig;
      repo: Repo;
      outbound: Outbound;
      platforms: Platforms;
      agentState: AgentState;
      daemon: DaemonClient;
      notifier: ChangeNotifier;
      logger: PinoLogger;
    },
  ) {}

  async run(ctx: CommandContext): Promise<void> {
    const { repo, outbound, logger } = this.deps;
    if (!repo.isAdmin(ctx.sender.identity)) {
      logger.info({ sender: ctx.sender.identity, thread: ctx.threadId }, "/bb from a non-admin ignored");
      return;
    }
    let reply: string;
    try {
      reply = await this.execute(ctx);
    } catch (e) {
      if (e instanceof CommandError || e instanceof RpcError) {
        reply = e.message;
      } else {
        logger.error({ err: e, args: ctx.args, thread: ctx.threadId }, "/bb command failed");
        reply = `命令执行失败：${errorText(e)}`;
      }
    }
    try {
      await outbound.post(ctx.threadId, { text: reply });
    } catch (e) {
      logger.error({ err: e, thread: ctx.threadId }, "sending the /bb reply failed");
    }
  }

  private async daemonText(method: string, params: object): Promise<string> {
    const result = await this.deps.daemon.request(method, params);
    const text = (result as { text?: unknown } | null)?.text;
    if (typeof text !== "string") throw new Error(`bearbotd 的响应中没有 text：${JSON.stringify(result)}`);
    return text;
  }

  private async execute(ctx: CommandContext): Promise<string> {
    const p = parse(ctx.args);
    const [sub, ...rest] = p.positional;
    if (sub !== "compact" && sub !== "repair" && p.repeated !== null) {
      throw new CommandError(`参数 --${p.repeated} 只能给一次`);
    }
    const noExtra = (allowed: number): void => {
      if (rest.length > allowed) throw new CommandError(`多余的参数：${rest.slice(allowed).join(" ")}`);
    };
    const check = (allowed?: number): void => {
      const bad = Object.keys(p.options)[0] ?? p.missing;
      if (bad != null) throw new CommandError(`/bb ${sub} 不接受参数 --${bad}`);
      if (allowed !== undefined) noExtra(allowed);
    };

    if (sub === undefined || sub === "help") return HELP_TEXT;
    const simple = SIMPLE_DAEMON_CMDS.get(sub);
    if (simple) {
      check(0);
      return this.daemonText(simple[0], simple[1]);
    }
    switch (sub) {
      case "here":
        check(0);
        return this.here(ctx);
      case "attach":
        noExtra(0);
        return this.attach(ctx, p.options, p.missing);
      case "detach":
        check(1);
        return this.detach(ctx.channelId, rest[0]);
      case "stop":
        check(0);
        return this.stop();
      case "compact": {
        const instructions = restAfter(ctx.args, 1);
        return this.daemonText("session", instructions === "" ? { action: "compact" } : { action: "compact", instructions });
      }
      case "status":
        check(0);
        return this.status();
      case "repair": {
        const afterSub = restAfter(ctx.args, 1);
        const force = /^--force(\s|$)/.test(afterSub);
        const note = force ? restAfter(afterSub, 1) : afterSub;
        return this.daemonText("repair", { ...(note !== "" ? { note } : {}), ...(force ? { force: true as const } : {}) });
      }
      case "rollback":
        check(1);
        return this.daemonText("rollback", {
          requester: ctx.sender.identity,
          thread: ctx.threadId,
          ...(rest[0] !== undefined ? { snapshot: rest[0] } : {}),
        });
      case "snapshot":
        check();
        return this.snapshot(rest);
      case "admin":
        check();
        return this.admin(ctx, rest);
      case "classifier":
        check();
        return this.classifier(ctx, rest);
      default:
        throw new CommandError(`未知的命令：/bb ${sub}，发送 /bb help 查看命令列表`);
    }
  }

  private here(ctx: CommandContext): string {
    const b = this.deps.repo.binding(ctx.channelId);
    const name = ctx.channelName ?? b?.channelName ?? null;
    const state = this.deps.agentState;
    return [
      `频道：${ctx.channelId}${name ? `（${name}）` : ""}`,
      `会话串：${ctx.threadId}`,
      `私聊：${ctx.isDM ? "是" : "否"}`,
      `绑定：${b ? describeBinding(b) : "未绑定"}`,
      `agent 状态：${state.state ?? "未知"}${state.reason ? `（${state.reason}）` : ""}`,
    ].join("\n");
  }

  private async attach(ctx: CommandContext, options: Parsed["options"], missing: OptionKey | null): Promise<string> {
    const { repo, notifier } = this.deps;
    if (missing !== null) throw new CommandError(`参数 --${missing} 需要一个值`);
    for (const [key, value] of Object.entries(options)) {
      if (value === "") throw new CommandError(`参数 --${key} 需要一个值`);
    }
    const existing = repo.binding(ctx.channelId);
    const trigger = options.trigger !== undefined ? oneOf("trigger", options.trigger, TRIGGERS) : (existing?.trigger ?? (ctx.isDM ? "all" : "mention"));
    const replyMode = options.reply !== undefined ? oneOf("reply", options.reply, REPLY_MODES) : (existing?.replyMode ?? "final");
    const interrupt = options.interrupt !== undefined ? oneOf("interrupt", options.interrupt, INTERRUPTS) : (existing?.interrupt ?? "queue");
    const prefix = options.prefix ?? existing?.prefix ?? null;
    if (trigger === "prefix" && !prefix) throw new CommandError("trigger 为 prefix 时需要用 --prefix 指定前缀");
    let channelName = ctx.channelName ?? existing?.channelName ?? null;
    if (channelName === null && (ctx.adapter instanceof GatewayQQAdapter || ctx.adapter instanceof GatewaySlackAdapter)) {
      let timer: NodeJS.Timeout | undefined;
      channelName = await Promise.race([
        ctx.adapter.refreshChannelName(ctx.threadId),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 3000);
          timer.unref();
        }),
      ]).finally(() => clearTimeout(timer));
    }
    repo.putBinding({
      channelId: ctx.channelId,
      platform: ctx.platform,
      channelName,
      trigger,
      prefix,
      replyMode,
      interrupt,
      createdBy: ctx.sender.identity,
    });
    notifier.bindingsChanged();
    const b = repo.binding(ctx.channelId)!;
    return `${existing ? "已更新绑定" : "已绑定"} ${b.channelId}${b.channelName ? `（${b.channelName}）` : ""}：${describeBinding(b)}`;
  }

  private detach(currentChannel: string, target?: string): string {
    const channelId = target ?? currentChannel;
    if (channelId === CONSOLE_CHANNEL) throw new CommandError("控制台频道始终绑定");
    if (!this.deps.repo.deleteBinding(channelId)) {
      throw new CommandError(target === undefined ? "当前频道没有绑定" : `频道 ${channelId} 没有绑定`);
    }
    this.deps.notifier.bindingsChanged();
    return `已解除绑定 ${channelId}`;
  }

  private async stop(): Promise<string> {
    const turn = this.deps.agentState.turn;
    const text = await this.daemonText("session", { action: "abort" });
    if (!turn.active) return text;
    if (turn.origin === null) {
      return `${text}\n该回合由扩展发起，没有回复目标（角色 ${turn.role}，开始于 ${time(turn.startedAt)}）`;
    }
    const channel = this.deps.platforms.adapterFor(turn.origin)?.channelIdFromThreadId(turn.origin) ?? turn.origin;
    const name = this.deps.repo.binding(channel)?.channelName;
    return `${text}\n该回合由 ${turn.origin}${name ? `（${name}）` : ""} 发起（角色 ${turn.role}，开始于 ${time(turn.startedAt)}）`;
  }

  private async status(): Promise<string> {
    const { repo, platforms, agentState, daemon } = this.deps;
    const lines: string[] = [];
    let info: StatusInfo | null = null;
    try {
      info = (await daemon.request("status", {})) as StatusInfo;
    } catch (e) {
      lines.push(`无法取得 bearbotd 的状态：${errorText(e)}`);
    }
    if (info) {
      lines.push(
        `agent：${info.state}${info.reason ? `（${info.reason}）` : ""}`,
        info.pid !== null
          ? `进程：pid ${info.pid}，启动于 ${time(info.startedAt)}，重启 ${info.restarts} 次，窗口内意外退出 ${info.crashesInWindow} 次`
          : `进程：没有运行，重启 ${info.restarts} 次，窗口内意外退出 ${info.crashesInWindow} 次`,
        ...(info.probationUntil ? [`观察期：至 ${time(info.probationUntil)}`] : []),
        `会话：${info.sessionId ?? "无"}`,
        `快照：当前 ${info.runningSnapshot ?? "无"}，last-good ${info.lastGood ?? "无"}`,
        ...(info.pendingApply ? [`待应用：${info.pendingApply.snapshot}：${info.pendingApply.summary}`] : []),
        info.incident
          ? `当前故障：${info.incident.id}，触发：${info.incident.trigger}，已尝试修复 ${info.incident.attempts} 次`
          : "当前故障：无",
        info.maintenance
          ? `维护状态：${info.maintenance.reason}${info.maintenance.incidentId ? `（故障 ${info.maintenance.incidentId}）` : ""}，开始于 ${time(info.maintenance.since)}`
          : "维护状态：否",
        ...(info.rollback
          ? [`回滚记录：#${info.rollback.id}，目标 ${info.rollback.target}，${info.rollback.notified ? "已通知 agent" : "尚未通知 agent"}`]
          : []),
        `控制台：${info.console ? "启用" : "没有启用"}`,
      );
    } else if (agentState.state !== null) {
      lines.push(`agent（gateway 最近收到的状态）：${agentState.state}${agentState.reason ? `（${agentState.reason}）` : ""}`);
    }
    const turn = agentState.turn;
    const bindings = repo.bindings();
    lines.push(
      turn.active ? `当前回合：${turn.origin ?? "扩展发起"}，角色 ${turn.role}，开始于 ${time(turn.startedAt)}` : "当前回合：无",
      "平台：",
      ...platforms.statuses().map(formatPlatform),
      `绑定的频道（${bindings.length}）：`,
      ...bindings.map((b) => `  ${b.channelId}${b.channelName ? `（${b.channelName}）` : ""}：${describeBinding(b)}`),
    );
    return lines.join("\n");
  }

  private async snapshot(rest: string[]): Promise<string> {
    const [action, ref, ref2, ...extra] = rest;
    if (action === "list") {
      if (rest.length > 1) throw new CommandError(`多余的参数：${rest.slice(1).join(" ")}`);
      return this.daemonText("snapshot.list", {});
    }
    if (action === "diff") {
      if (ref === undefined) throw new CommandError("用法：/bb snapshot diff <引用> [引用]");
      if (extra.length > 0) throw new CommandError(`多余的参数：${extra.join(" ")}`);
      return this.daemonText("snapshot.diff", ref2 === undefined ? { ref } : { ref, ref2 });
    }
    throw new CommandError("用法：/bb snapshot list 或 /bb snapshot diff <引用> [引用]");
  }

  private admin(ctx: CommandContext, rest: string[]): string {
    const { repo, notifier } = this.deps;
    const [action, target, ...extra] = rest;
    if (extra.length > 0) throw new CommandError(`多余的参数：${extra.join(" ")}`);
    switch (action) {
      case "list": {
        if (target !== undefined) throw new CommandError(`多余的参数：${target}`);
        const rows = repo.adminInfos().map((a) => {
          const name = a.displayName ? `（${a.displayName}）` : "";
          return a.builtin
            ? `  ${a.identity}${name}：内置，通知会话串 ${a.notifyThread}`
            : `  ${a.identity}${name}：通知会话串 ${a.notifyThread ?? "无"}，由 ${a.addedBy ?? "未知"} 添加于 ${time(a.addedAt)}`;
        });
        return ["管理员：", ...(rows.length > 0 ? rows : ["  （无）"])].join("\n");
      }
      case "add": {
        const identity = target ?? ctx.replyTarget?.identity;
        const name = target === undefined ? (ctx.replyTarget?.name ?? null) : null;
        if (identity === undefined) throw new CommandError("用法：/bb admin add <身份>，或回复某人的消息发送 /bb admin add");
        if (identity === CONSOLE_OPERATOR) throw new CommandError("console:operator 是内置管理员，不需要添加");
        if (!IDENTITY.test(identity)) {
          throw new CommandError(`身份格式不正确：${identity}，应为 <平台>:<用户 id>，例如 telegram:123456`);
        }
        if (!repo.addAdmin({ identity, displayName: name, addedBy: ctx.sender.identity })) return `${identity} 已经是管理员`;
        notifier.adminsChanged();
        return `已添加管理员 ${identity}${name ? `（${name}）` : ""}`;
      }
      case "remove": {
        if (target === undefined) throw new CommandError("用法：/bb admin remove <身份>");
        if (target === CONSOLE_OPERATOR) throw new CommandError("内置管理员 console:operator 不能移除");
        if (!repo.removeAdmin(target)) throw new CommandError(`${target} 不是管理员`);
        notifier.adminsChanged();
        return `已移除管理员 ${target}`;
      }
      default:
        throw new CommandError("用法：/bb admin list | add <身份> | remove <身份>");
    }
  }

  private classifier(ctx: CommandContext, rest: string[]): string {
    const { repo, notifier, cfg } = this.deps;
    const [action, ...patterns] = rest;
    switch (action) {
      case "status": {
        if (patterns.length > 0) throw new CommandError(`多余的参数：${patterns.join(" ")}`);
        const info = repo.classifier();
        const setting = repo.classifierSetting();
        const source = setting
          ? `数据库设置，${setting.updatedBy} 修改于 ${localDateTime(new Date(setting.updatedAt))}`
          : "配置文件默认值";
        return [
          `classifier：${info.enabled ? "开启" : "关闭"}（${source}）`,
          "规则：",
          ...(info.rules.length > 0 ? info.rules.map((r) => `  ${r.action} ${r.pattern}`) : ["  （无）"]),
          `CLASSIFIER.md：${this.rulesFile(cfg.workspaceDir)}`,
        ].join("\n");
      }
      case "on":
      case "off":
        if (patterns.length > 0) throw new CommandError(`多余的参数：${patterns.join(" ")}`);
        repo.setClassifierEnabled(action === "on", ctx.sender.identity);
        notifier.classifierChanged();
        return action === "on" ? "classifier 已开启" : "classifier 已关闭";
      case "allow":
      case "deny":
        if (patterns.length === 0) throw new CommandError(`用法：/bb classifier ${action} <工具模式…>`);
        repo.putRules(patterns, action, ctx.sender.identity);
        notifier.classifierChanged();
        return `已添加${action === "allow" ? "放行" : "拒绝"}规则：${patterns.join("、")}`;
      case "clear": {
        if (patterns.length === 0) throw new CommandError("用法：/bb classifier clear <工具模式…>");
        const { removed, missing } = repo.clearRules(patterns);
        if (removed.length > 0) notifier.classifierChanged();
        return [
          ...(removed.length > 0 ? [`已删除规则：${removed.join("、")}`] : []),
          ...(missing.length > 0 ? [`没有这些规则：${missing.join("、")}`] : []),
        ].join("\n");
      }
      default:
        throw new CommandError("用法：/bb classifier status | on | off | allow <工具模式…> | deny <工具模式…> | clear <工具模式…>");
    }
  }

  private rulesFile(workspaceDir: string): string {
    let st;
    try {
      st = lstatSync(join(workspaceDir, "CLASSIFIER.md"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return "不存在";
      throw e;
    }
    const kind = st.isFile() ? "普通文件" : st.isSymbolicLink() ? "符号链接" : st.isDirectory() ? "目录" : "其他类型的文件";
    return `存在（${kind}），${st.size} 字节，修改时间 ${localDateTime(st.mtime)}`;
  }
}
