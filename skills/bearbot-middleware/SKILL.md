---
name: bearbot-middleware
description: 用 bearbot SDK 编写处理 IM 消息与交互按钮的扩展时使用：订阅者、按钮点击事件（onAction）与发送带按钮卡片、入站与出站中间件（防抖、合并、过滤、改写、补充上下文、不经过模型的命令）、回合事件、prompt() 定时任务、主动发送消息、扩展之间的约定。包括消息与按钮事件的类型定义、处理顺序与完整示例。
---

# bearbot 中间件与订阅者

扩展通过 bearbot SDK 取得 `bearbot-im` 的 API，在消息交给模型之前处理它们，或者在回复发出之前改写回复。扩展的写入位置、加载规则、检查与应用流程见技能 `bearbot-extension-dev`，本技能只讲消息处理。

## 1. 取得 API

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useBearbot } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "my-extension" });
  bearbot.onMessage((msg) => {
    console.log(`${msg.sender.name}: ${msg.text}`);
  });
}
```

`useBearbot(pi, {name})` 立即返回一个句柄。它在工厂函数中注册 `pi.on("session_start", …)`，在其中执行 `pi.events.emit("bearbot:connect", {apiVersion: 1, name, resolve})`，`bearbot-im` 的处理函数同步调用 `resolve(api)`。在此之前对句柄的注册调用（`use`、`onMessage` 等）先缓存，取得 API 后按顺序生效。`session_start` 中没有得到响应时抛出错误“bearbot-im 未加载”。`bearbot-im` 通过 `-e` 最先加载，它的处理函数总是先于其他扩展注册。

## 2. 消息的处理过程

```
gateway 通知 message
  │
  ├─ 1. 订阅者：依次调用 onMessage 监听函数（只读，等待全部完成）
  ├─ 2. 中间件：按 order 依次调用，每个中间件通过 next(msg) 交给下一个
  ├─ 3. 路由：drop → 确认；trigger = false → 放入该会话串的旁观缓冲区，确认；trigger = true → 放入派发队列
  └─ 4. 派发：agent 空闲时，从队列取出最早一条消息所在会话串中、同一个发送者（身份与角色都相同）的全部待派发消息，组成一轮
```

- **一个会话、一个派发队列**：所有绑定频道（多个群和私聊）的触发消息，以及扩展通过 `prompt()` 发起的请求，进入同一个派发队列，在同一个会话中一轮一轮依次处理，同一时间最多一轮。每一轮只包含来自同一个会话串、同一个发送者的消息，回复只发往这个会话串。同一会话串中其他人的待派发消息留在队列中，之后各自组成一轮；它们作为带“（排队中）”标记的旁观消息出现在本轮中，超过 `[bridge] queued_summary_after` 条时先由模型压缩为一段摘要。
- **确认**：每条消息在被路由处理（放入旁观缓冲区、派发、被丢弃）后才算完成，`bearbot-im` 向 gateway 确认已经连续完成的最大 `seq`，以及这个位置之后已经完成的 `seq`。被中间件扣留的消息没有完成，进程重启后 gateway 会补发它们；已经完成的消息不会再补发。
- **旁观缓冲区**：每个会话串保留最近 `observe_limit`（默认 30）条 `trigger = false` 的消息，派发时随同一会话串的消息一起交给模型（`<observed>`），然后清空。
- **本轮角色**：本轮发送者的角色；`prompt()` 发起的回合为请求中的角色。`member` 回合中的工具调用由 classifier 检查。
- **回合进行中到达的触发消息**：同时满足以下条件时插入当前回合：当前回合由聊天消息组成；消息所在的会话串就是本轮的 `origin`；发送者就是本轮的发送者，并且角色与本轮角色相同；该频道绑定的 `interrupt` 为 `steer`，或者消息带有 `steer: true`（管理员用 `!steer <文本>` 发送的消息）。其他情况（包括其他人的消息、`prompt()` 发起的回合）留在队列中排队。
- **回复**：绑定的 `reply_mode = final` 时，每条不是 `toolUse`、`error`、`aborted` 的助手消息在 `message_end` 时发送其文本，steer 插入的消息让同一轮产生多条最终回答时每条都发送；`each` 时每条包含文本的助手消息都发送；文本为空或等于 `NO_REPLY` 时不发送。发送前经过出站中间件。
- **交给模型的文本**：中间件写入 `msg.context` 的内容渲染为 `<context from="<from>">…</context>`，放在本轮的 `<bearbot-turn>` 中。`from` 原样取自中间件写入的条目，`bearbot-im` 不会填写或检查它，模型却把它当作中间件所属扩展的名称，所以中间件必须把 `from` 填成自己扩展的名称（传给 `useBearbot` 的 `name`）；`stale` 的消息只出现在 `<observed>` 中；命令消息带 `command`、`args` 属性。

## 3. 类型（`/opt/bearbot/sdk/index.ts`）

```ts
export type Role = "admin" | "member" | "system";

export interface Sender {
  id: string;                 // 身份，例如 "telegram:123"
  name: string;
  role: "admin" | "member";
  isBot: boolean;
}

export interface UserProfile {
  id: string;                 // 身份，与 Sender.id 相同
  userId: string;
  fullName: string;
  userName: string;
  isBot: boolean;
  avatarUrl?: string;         // 只有 Slack 给出
  email?: string;             // 只有 Slack 给出
}

export interface Avatar {
  path: string;               // 相对工作区目录，图片由 gateway 保存在 inbox/ 中
  mimeType: string;
  size: number;
}

export interface Attachment {
  type: "image" | "file" | "audio" | "video";
  name: string;
  path?: string;              // 相对工作区目录，例如 "inbox/2026-10-26/x.pdf"
  size?: number;
  mimeType?: string;
  error?: string;             // 下载失败的原因
}

export interface InboundMessage {
  seq: number[];              // 合并后包含多条原始消息的 seq
  kind: "message" | "command" | "reaction";
  id: string;
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  thread: string;             // 会话串 id，回复目标
  sender: Sender;
  time: string;               // ISO 8601
  text: string;
  mentionsBot: boolean;
  edited: boolean;
  stale: boolean;
  replyTo?: { id: string; sender: string; name: string; text: string };
  command?: { name: string; args: string };
  reaction?: { emoji: string; added: boolean; messageId: string };
  attachments: Attachment[];
  trigger: boolean;           // 是否触发 agent；gateway 给出初始值，中间件可以修改
  steer?: true;               // 管理员的 `!steer`：不论绑定的 interrupt，插入这个发送者自己的回合
  context: { from: string; text: string }[];   // 追加给模型的内容
  meta: Record<string, unknown>;               // 中间件之间传递数据
}

export interface ActionEvent {
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  thread: string;             // 会话串 id；`${thread}|${messageId}` 即按钮所在消息的 ref
  messageId: string;          // 带有按钮的那条消息在平台上的 id
  actionId: string;           // 按钮的 id
  value?: string;             // 按钮携带的值
  sender: Sender;
  time: string;               // ISO 8601
}

export type Next = (msg: InboundMessage) => void;

export interface MiddlewareControl {
  drop(msg: InboundMessage, reason: string): void;      // 丢弃，不再交给后续中间件
  merge(msgs: InboundMessage[]): InboundMessage;         // 合并同一个发送者、同一角色的消息为一条：seq 合并，文本按时间顺序拼接，附件合并
  reply(msg: InboundMessage, text: string): Promise<void>; // 直接回复，不经过模型（在 Telegram 上引用 msg.id，其他平台直接发往 msg.thread）
}

export type InboundMiddleware =
  (msg: InboundMessage, next: Next, ctl: MiddlewareControl) => void | Promise<void>;

export interface OutboundReply {
  target: string;
  markdown: string;
  files: string[];
  replyTo?: string;           // 要引用回复的消息 id（Telegram、QQ），由 im_send 或 post() 给出
  turn: TurnInfo | null;      // im_send 与 post() 发起的发送为 null
}

export type OutboundMiddleware =
  (reply: OutboundReply, next: (reply: OutboundReply) => void, ctl: { drop(reason: string): void }) => void | Promise<void>;

export interface TurnInfo {
  origin: string;
  role: Role;
  senders: Sender[];          // 聊天消息的回合恰好一个，prompt() 与系统回合为空
  messages: InboundMessage[];
}

export interface PromptRequest {
  text: string;
  role: "admin" | "member";
  origin?: string;            // 回复目标；不填时最终回复不发送
  images?: { data: string; mimeType: string }[];
}

export interface Binding {
  channel: string;
  name?: string;
  platform: string;
  trigger: "mention" | "all" | "prefix";
  replyMode: "final" | "each";
}

export interface PlatformExtension {
  platform: string;
  action: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

export type Unsubscribe = () => void;

export interface BearbotApi {
  readonly apiVersion: 1;
  readonly workspace: { dir: string };
  readonly trial: boolean;

  onMessage(listener: (msg: Readonly<InboundMessage>) => void | Promise<void>): Unsubscribe;
  onAction(listener: (event: Readonly<ActionEvent>) => void | Promise<void>): Unsubscribe;
  onTurnStart(listener: (turn: TurnInfo) => void): Unsubscribe;
  onTurnEnd(listener: (turn: TurnInfo, result: { text: string; aborted: boolean; error?: string }) => void): Unsubscribe;
  onBindingsChange(listener: (bindings: Binding[]) => void): Unsubscribe;

  use(middleware: InboundMiddleware, options: { order: number }): Unsubscribe;
  useOutbound(middleware: OutboundMiddleware, options: { order: number }): Unsubscribe;

  prompt(request: PromptRequest): Promise<void>;          // 进入派发队列，与聊天消息同样排队
  post(target: string, message: { markdown?: string; files?: string[]; card?: unknown; replyTo?: string }): Promise<{ ref: string; held: false } | { held: true; middleware: string; thread: string }>;
  edit(ref: string, message: { markdown?: string; card?: unknown }): Promise<void>;
  delete(ref: string): Promise<void>;
  react(ref: string, emoji: string, remove?: boolean): Promise<void>;
  history(target: string, options?: { limit?: number; before?: string }): Promise<InboundMessage[]>;
  user(identity: string): Promise<UserProfile | null>;
  avatar(identity: string): Promise<Avatar | null>;
  bindings(): Binding[];
  isAdmin(identity: string): boolean;
  platformExtensions(platform?: string): PlatformExtension[];
  platformCall<T = unknown>(platform: string, action: string, params?: Record<string, unknown>): Promise<T>;
  diagnostic(entry: { level: "error" | "warning"; message: string; detail?: string }): void;
}

export function useBearbot(pi: ExtensionAPI, options: { name: string }): BearbotApi;
```

字段说明：

- `user()`、`avatar()`：一个发送者的平台资料与头像，`identity` 与 `Sender.id` 相同；没有资料或没有头像时为 `null`。`avatar()` 的图片由 gateway 下载并保存在工作区 `inbox/` 中，`path` 相对工作区目录。
- `kind`：`message` 普通消息；`command` 以 `/` 开头的命令（`/bb` 除外，它由 gateway 处理），`command = {name, args}`，例如 `{name: "/weather", args: "上海"}`，初始 `trigger` 为 `true`；`reaction` 表情，初始 `trigger` 为 `false`。按钮点击事件独立通过 `onAction` 投递，不进入 `InboundMessage`。
- `trigger` 的初始值由绑定的触发方式决定：`mention` 时为“提及了 bot 或者是私聊”，`all` 时为 `true`，`prefix` 时为文本是否以前缀开头（前缀已去掉）。管理员的 `!steer <文本>` 不看触发方式，为 `true`，正文为 `!steer` 之后的文本。被编辑的消息为 `false`。
- `steer`：只出现在管理员用 `!steer` 发送、没有被编辑的消息上，表示这条消息可以插入这个管理员自己正在进行的回合，不受绑定的 `interrupt` 限制。`ctl.merge` 合并的消息中任一条带有它时，合并结果也带有它。
- `stale`：bot 长时间不可用后补发的过期消息，`trigger` 已改为 `false`，只作为旁观上下文。
- `attachments[].path` 相对工作区目录；下载失败时只有 `error`。
- `channel.id`、`thread`：例如 Telegram 群 `telegram:-100123`，论坛话题 `telegram:-100123:7`，QQ 群 `qq:group/<id>`，Slack 频道中的消息 `slack:<channel id>:<thread ts>`（同一线程中的回复共用一个会话串），Slack 私聊 `slack:<channel id>:`，控制台 `console:main`。

## 4. 入站中间件的语义

- 按 `order` 从小到大调用，`order` 相同时按注册顺序。`bearbot-im` 的路由排在最后。
- 中间件调用 `next(msg)` 把消息交给下一个中间件，可以在任何时候调用（例如定时器到期时），也可以把修改后或合并后的消息交给 `next`。
- 中间件既没有调用 `next` 也没有调用 `ctl.drop` 时，消息处于“扣留”状态。被扣留的消息没有完成确认，进程重启后会被补发；扣留超过 `hold_warn_after`（默认 10 分钟）时产生诊断。
- 合并：`ctl.merge(msgs)` 产生的消息带有所有原始消息的 `seq`。合并后的消息到达路由时，这些 `seq` 一起完成。被合并的消息各自的 `next` 不需要再调用。只能合并同一个发送者、同一角色（`sender.id` 与 `sender.role` 都相同）的消息，否则抛出异常：每一轮只代表一个发送者，合并后的文字不能记在没有写它的人名下，也不能得到写它时没有的角色。同一个人在两条消息之间可能被添加或移除管理员，所以按发送者分组时要同时按角色分组。
- 中间件抛出异常（同步，或者返回的 Promise 被拒绝）时，`bearbot-im` 记录诊断，并以进入该中间件之前的消息调用下一个中间件，一个扩展的错误不会让 bot 不再响应。
- 中间件可以修改 `msg.text`、`msg.trigger`，向 `msg.context` 追加内容，在 `msg.meta` 中给后面的中间件留下数据。追加到 `msg.context` 的条目中，`from` 必须是扩展自己的名称（传给 `useBearbot` 的 `name`）：模型把 `from` 当作中间件所属扩展的名称，`bearbot-im` 不会填写或检查这个字段。
- `ctl.reply(msg, text)` 直接回复到 `msg.thread`，不经过模型（只在 Telegram 上把 `msg.id` 作为引用回复，其他平台发送普通消息）；回复之后通常再调用 `ctl.drop`，或者把消息交给 `next` 让模型继续处理。
- 返回 `Unsubscribe` 函数，调用后移除这个中间件。

## 5. 出站中间件

`useOutbound(middleware, {order})` 按同样的规则执行，作用于 agent 的最终回复、`im_send` 和 `post()`。`reply.turn` 是产生这条回复的回合，`im_send` 与 `post()` 发起的发送为 `null`。中间件可以修改 `reply.markdown`、`reply.files`、`reply.target` 后调用 `next(reply)`，或者调用 `ctl.drop(reason)` 不发送。同步或异步中间件调用返回后既未调用 `next` 也未调用 `ctl.drop` 时即进入扣留，调用方停止等待（`im_send` 与 `post()` 不再等待最终发送），超过 `hold_warn_after` 产生诊断。

## 6. 订阅者、按钮事件与回合事件

- `onMessage(listener)`：在中间件之前调用，收到的是只读的原始消息，用于记录、统计、触发外部动作。全部订阅者完成后消息才进入中间件，所以监听函数中不要做耗时的工作。
- `onAction(listener)`：独立订阅交互卡片或内联键盘的按钮点击事件，收到只读的 `ActionEvent`（包含 `platform`、`channel`、`thread`、`messageId`、`actionId`、`value?`、`sender`、`time`）。
  - 按钮事件独立于消息流：不写入 `message_log`，不会出现在 `history()`、`<observed>` 中，也不会进入 `onMessage` 订阅者与 `use` 入站中间件，不会阻塞普通消息处理。
  - 已绑定频道与管理员的通知会话串（`notify_thread`）上的按钮点击都会投递；只在 agent 运行并连接 gateway 时实时推送，断线或重启期间发生的点击不会重放。
  - 监听函数可以是同步或异步函数，抛出的异常与被拒绝的 Promise 都会被捕获并记为诊断，不会终止 agent 进程。
  - `${event.thread}|${event.messageId}` 即按钮所在消息的 `ref`，可直接传给 `bearbot.edit(ref, ...)` 或 `bearbot.delete(ref)`；如果需要让模型响应这次点击，在回调中调用 `bearbot.prompt({ text, role: event.sender.role, origin: event.thread })`。
- `onTurnStart(listener)`：一轮开始，`TurnInfo` 中有回复目标 `origin`、本轮角色、发送者与消息。
- `onTurnEnd(listener)`：一轮结束，`result` 中有最终文本、是否被中止、错误信息。
- `onBindingsChange(listener)`：管理员绑定或解除绑定频道之后调用。

## 7. 发起回合与主动发送

- `prompt({text, role, origin?, images?})`：进入派发队列，与聊天消息同样排队。`role` 决定本轮角色（`member` 回合的工具调用经过 classifier）；`origin` 是最终回复的目标，不填时最终回复不发送。
- `post(target, {markdown?, files?, card?, replyTo?})`：直接发送，不经过模型。`target` 必须是已绑定频道的会话串或频道 id，或者某个管理员的通知会话串；`files` 是工作区中的文件；发送完成返回 `{ ref, held: false }`（`ref` 用于 `edit`、`delete`、`react`），被出站中间件扣留时返回 `{ held: true, middleware, thread }`。
- **发送带按钮的卡片（`card`）**：`card` 是 chat-sdk 的 `CardElement` JSON（根对象必须带 `type: "card"` 与 `children` 数组）。同时传入 `markdown` 和 `card` 时，gateway 会先发文本再把 `card` 作为另一条消息发出；要把正文和按钮合并在一条消息中，把正文放进 `card.children`（例如 `{ type: "text", content: "..." }`）并只传 `{ card }`。
  - 按钮放在 `{ type: "actions", children: [...] }` 中，支持两种按钮：
    - 回调按钮：`{ type: "button", id: "<actionId>", label: "<显示文字>", value?: "<载荷>", style?: "primary" | "danger" }`，点击后通过 `onAction` 送回。
    - 链接按钮：`{ type: "link-button", label: "<显示文字>", url: "https://..." }`，点击直接打开链接。
  - 各平台差异：
    - **Telegram**：渲染为内联键盘（`inline_keyboard`），每行最多 8 个按钮（超出自动换行）；适配器将 `id` 与 `value` 编码进 `callback_data`，总长度上限 **64 字节（UTF-8）**，请保持简短；支持 `bearbot.edit(ref, { card })` 原地更新文案与按钮；点击后适配器自动调用 `answerCallbackQuery`。
    - **QQ**：以原生 Markdown（`msg_type: 2`）附带 `keyboard` 发送，需要机器人在 QQ 开放平台开通原生 Markdown 与自定义按钮权限；最多 25 个按钮、每 5 个自动换行；不支持 `edit()`；不能对卡片使用 `replyTo`；点击后适配器自动应答 `INTERACTION_CREATE`。
    - **Slack**：渲染为 Block Kit 卡片与按钮，支持 `bearbot.edit(ref, { card })`。
- `history(target, {limit?, before?})`：gateway 记录的聊天历史，包括 bot 自己发出的消息。
- 这些方法都返回 Promise。没有 `await` 的调用要加 `.catch(...)`，并用 `diagnostic()` 报告失败：未处理的 Promise 拒绝会终止 agent 进程。
- 试运行中 `post`、`edit`、`delete`、`react`、`history`、`user`、`avatar`、`prompt`、`platformCall` 返回被拒绝的 Promise，`bindings`、`isAdmin`、`platformExtensions` 直接抛出错误，错误文本为“试运行中不能调用（<方法名>）”；注册类方法（含 `onAction`）照常工作。启动阶段先检查 `bearbot.trial`，对返回 Promise 的方法使用 `await` 或 `.catch` 处理拒绝。

## 8. 示例

### 防抖：合并同一发送者 2 秒内的触发消息

`/bearbot/workspace/.pi/extensions/debounce.ts`：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useBearbot, type InboundMessage, type Next } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "debounce" });
  const pending = new Map<string, { items: { msg: InboundMessage; next: Next }[]; timer: NodeJS.Timeout }>();

  bearbot.use((msg, next, ctl) => {
    if (!msg.trigger) return next(msg);
    // merge() only accepts messages of one sender with one role.
    const key = `${msg.thread}|${msg.sender.id}|${msg.sender.role}`;
    const entry = pending.get(key) ?? { items: [], timer: undefined as unknown as NodeJS.Timeout };
    clearTimeout(entry.timer);
    entry.items.push({ msg, next });
    entry.timer = setTimeout(() => {
      pending.delete(key);
      try {
        entry.items[entry.items.length - 1].next(ctl.merge(entry.items.map((item) => item.msg)));
      } catch (error) {
        bearbot.diagnostic({
          level: "error",
          message: "debounce 合并消息失败，消息不合并，逐条交给下一个中间件",
          detail: error instanceof Error ? error.stack : String(error),
        });
        for (const item of entry.items) item.next(item.msg);
      }
    }, 2000);
    pending.set(key, entry);
  }, { order: 100 });
}
```

定时器回调中的代码不在 `bearbot-im` 的异常处理范围内，抛出的异常会终止 agent 进程，所以这里自己捕获。捕获之后要把每条消息用它自己的 `next` 交出去，否则这些消息一直被扣留，之后的消息也都无法确认。

### 不经过模型的命令

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useBearbot } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "ping" });

  bearbot.use(async (msg, next, ctl) => {
    if (msg.kind !== "command" || msg.command?.name !== "/ping") return next(msg);
    await ctl.reply(msg, "pong");
    ctl.drop(msg, "已由 ping 扩展处理");
  }, { order: 10 });
}
```

### 过滤与按内容决定是否回复

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useBearbot } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "group-filter" });

  bearbot.use((msg, next, ctl) => {
    if (msg.sender.isBot) return ctl.drop(msg, "忽略其他机器人的消息");
    if (!msg.channel.isDM && msg.trigger && msg.sender.role === "member" && !/[?？]\s*$/.test(msg.text)) {
      msg.trigger = false;
    }
    next(msg);
  }, { order: 20 });
}
```

改为 `trigger = false` 的消息进入旁观缓冲区，下一轮作为上下文交给模型。

### 为模型补充信息

```ts
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useBearbot } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "glossary" });

  bearbot.use(async (msg, next) => {
    if (msg.trigger && msg.text.includes("术语")) {
      const glossary = await readFile(join(bearbot.workspace.dir, "docs", "glossary.md"), "utf8");
      msg.context.push({ from: "glossary", text: glossary });
    }
    next(msg);
  }, { order: 50 });
}
```

中间件抛出异常（例如文件不存在）时，`bearbot-im` 记录诊断，并把进入这个中间件之前的消息交给下一个中间件。

### 改写回复

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useBearbot } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "signature" });

  bearbot.useOutbound((reply, next) => {
    if (reply.turn !== null && reply.target.startsWith("qq:")) {
      reply.markdown = `${reply.markdown}\n\n（由 bearbot 自动回复）`;
    }
    next(reply);
  }, { order: 100 });
}
```

### 交互卡片与按钮（`post` + `onAction`）

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useBearbot } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "confirm-card" });

  bearbot.use(async (msg, next, ctl) => {
    if (msg.kind !== "command" || msg.command?.name !== "/confirm") return next(msg);
    await bearbot.post(msg.thread, {
      card: {
        type: "card",
        title: "确认操作",
        children: [
          { type: "text", content: "是否执行本次任务？" },
          {
            type: "actions",
            children: [
              { type: "button", id: "task_ok", label: "同意", value: "42", style: "primary" },
              { type: "button", id: "task_no", label: "取消", value: "42", style: "danger" },
            ],
          },
        ],
      },
    });
    ctl.drop(msg, "已发送确认卡片");
  }, { order: 10 });

  bearbot.onAction(async (event) => {
    if (event.actionId !== "task_ok" && event.actionId !== "task_no") return;
    const summary = event.actionId === "task_ok"
      ? `${event.sender.name} 同意了任务 ${event.value ?? ""}`
      : `${event.sender.name} 取消了任务 ${event.value ?? ""}`;
    if (event.platform === "qq") {
      await bearbot.post(event.thread, { markdown: summary });
    } else {
      await bearbot.edit(`${event.thread}|${event.messageId}`, { markdown: summary });
    }
    if (event.actionId === "task_ok") {
      await bearbot.prompt({ text: `用户通过按钮确认执行任务 ${event.value ?? ""}`, role: event.sender.role, origin: event.thread });
    }
  });
}
```

### 定时任务

用 `croner` 安排定时任务，用 `prompt()` 发起回合。扩展放在子目录中，按技能 `bearbot-extension-dev` 第 5 节写 `package.json`，在该目录执行 `npm install croner`：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { useBearbot } from "/opt/bearbot/sdk/index.ts";

export default function (pi: ExtensionAPI) {
  const bearbot = useBearbot(pi, { name: "daily-digest" });
  let job: Cron | undefined;

  pi.on("session_start", () => {
    if (bearbot.trial || job) return;
    job = new Cron("0 9 * * 1-5", () => {
      bearbot
        .prompt({ text: "整理昨天群里的讨论要点并发到群里", role: "member", origin: "telegram:-100123" })
        .catch((error: unknown) => {
          bearbot.diagnostic({
            level: "error",
            message: "daily-digest 发起回合失败",
            detail: error instanceof Error ? error.stack : String(error),
          });
        });
    });
  });

  pi.on("session_shutdown", () => {
    job?.stop();
    job = undefined;
  });
}
```

试运行中不安排定时任务；`session_shutdown` 中停止它。

## 9. 扩展之间的约定

- `pi.events` 上以 `bearbot:` 开头的事件名保留给 `bearbot-im`。
- 扩展要向其他扩展提供接口时，使用 `<扩展名>:<事件>` 形式的事件名，请求与响应的方式与 `bearbot:connect` 相同：在载荷中放回调函数。
- 依赖其他扩展的扩展，在 `session_start` 中建立联系，这时所有扩展都已加载完毕。
- 后台子代理由预装的 `bearbot-subagent` 扩展负责：完成、失败或超时时它用 `bearbot.prompt({role: <该次运行的角色>, origin, text})` 通知主会话（`role` 继承派发或恢复时的回合角色，历史无 `role` 的记录按 `member`；`origin` 为派发时最近一次 `onTurnStart` 的来源，缺省回退管理员 TG 私聊；1.5s 内同来源且同角色的完成会合并，不同角色分开，按 `runId:resumeCount` 去重）；`bearbot.prompt` 发起的是普通 `kind="prompt"` 回合，会排在主会话队列中串行处理。不要用 `pi.sendMessage(..., {triggerTurn: true})` 或自定义消息触发回合，否则 `bearbot-im` 的 `claimRun` 会中止并记“中止了不是由 bearbot-im 发起的一轮（自定义消息 …）”诊断；需要唤醒父会话（包括以后需要 supervisor 决策的场景）一律走 `bearbot.prompt()`。子代理失败/超时/停止后可用 `subagent_resume` 继续。子代理定义支持旧 pi-subagents 的 `skills`、`thinking`、`systemPromptMode`、`inheritProjectContext`、`inheritSkills` 与 `mcp:` 工具别名，派发时可用 `extraTools` 按次追加工具（仍受 `denyTools` 与递归/编排禁用工具约束）。`transport: acp` 的本地外部 ACP 子代理通过 ACP 原生 `mcpServers`（本地回环 HTTP 或 stdio bridge）暴露定义 `tools` 声明的宿主侧工具、按次 `extraTools` 追加的宿主侧工具与 `contact_supervisor`（不暴露宿主内建工具，`inheritTools: true` 仍拒绝）；`contact_supervisor` 走同一 `bearbot.prompt()` 普通回合通知父会话（非阻塞，使用运行/父回合角色），ACP 运行同样把完成/失败/超时合并通知，停止/超时保留 `acpSessionId` 供 `subagent_resume` 继续（`session/resume`、`session/load` 或新建会话回退）。

## 10. 可以用中间件与订阅者实现的功能

| 功能 | 实现方式 |
|---|---|
| 消息防抖、合并 | 入站中间件（`ctl.merge`） |
| 过滤（屏蔽某些成员、关键词、机器人消息） | 入站中间件调用 `ctl.drop` |
| 按内容决定是否回复（例如群内只回答问题） | 入站中间件修改 `msg.trigger` |
| 为模型补充信息（查缓存、查数据库、附上相关文档） | 入站中间件写入 `msg.context` |
| 自定义斜杠命令 | 入站中间件处理 `kind = "command"` 的消息，直接回复，或改写后交给模型 |
| 回复改写（格式转换、敏感词处理、翻译） | 出站中间件 |
| 定时任务、周期报告 | 扩展内的定时器加 `prompt()` |
| 外部系统推送到群（接收 webhook、轮询外部 API） | 扩展内启动 HTTP 服务或定时请求，用 `post()` 发送；对外端口需要在 `docker run` 中映射；试运行中不启动 |
| 交互卡片与按钮 | `post()` 发送 `card`，`onAction()` 订阅按钮点击事件 |
| 统计与记录 | 订阅者（`onMessage`、`onTurnEnd`） |
