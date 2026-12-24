import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Role = "admin" | "member" | "system";

export interface Sender {
  id: string;
  name: string;
  role: "admin" | "member";
  isBot: boolean;
}

export interface UserProfile {
  id: string;
  userId: string;
  fullName: string;
  userName: string;
  isBot: boolean;
  avatarUrl?: string;
  email?: string;
}

export interface Avatar {
  path: string;
  mimeType: string;
  size: number;
}

export interface Attachment {
  type: "image" | "file" | "audio" | "video";
  name: string;
  path?: string;
  size?: number;
  mimeType?: string;
  error?: string;
}

export interface InboundMessage {
  seq: number[];
  kind: "message" | "command" | "reaction";
  id: string;
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  thread: string;
  sender: Sender;
  time: string;
  text: string;
  mentionsBot: boolean;
  edited: boolean;
  stale: boolean;
  replyTo?: { id: string; sender: string; name: string; text: string };
  command?: { name: string; args: string };
  reaction?: { emoji: string; added: boolean; messageId: string };
  attachments: Attachment[];
  trigger: boolean;
  steer?: true;
  context: { from: string; text: string }[];
  meta: Record<string, unknown>;
}

export interface ActionEvent {
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  thread: string;
  messageId: string;
  actionId: string;
  value?: string;
  sender: Sender;
  time: string;
}

export type Next = (msg: InboundMessage) => void;

export interface MiddlewareControl {
  drop(msg: InboundMessage, reason: string): void;
  merge(msgs: InboundMessage[]): InboundMessage;
  reply(msg: InboundMessage, text: string): Promise<void>;
}

export type InboundMiddleware =
  (msg: InboundMessage, next: Next, ctl: MiddlewareControl) => void | Promise<void>;

export interface OutboundReply {
  target: string;
  markdown: string;
  files: string[];
  replyTo?: string;
  turn: TurnInfo | null;
}

export type OutboundMiddleware =
  (reply: OutboundReply, next: (reply: OutboundReply) => void, ctl: { drop(reason: string): void }) => void | Promise<void>;

export interface TurnInfo {
  origin: string;
  role: Role;
  senders: Sender[];
  messages: InboundMessage[];
}

export interface PromptRequest {
  text: string;
  role: "admin" | "member";
  origin?: string;
  images?: { data: string; mimeType: string }[];
}

export interface Binding {
  channel: string;
  name?: string;
  platform: string;
  trigger: "mention" | "all" | "prefix";
  replyMode: "final" | "each";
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

  prompt(request: PromptRequest): Promise<void>;
  post(target: string, message: { markdown?: string; files?: string[]; card?: unknown; replyTo?: string }): Promise<{ ref: string; held: false } | { held: true; middleware: string; thread: string }>;
  edit(ref: string, message: { markdown?: string; card?: unknown }): Promise<void>;
  delete(ref: string): Promise<void>;
  react(ref: string, emoji: string, remove?: boolean): Promise<void>;
  history(target: string, options?: { limit?: number; before?: string }): Promise<InboundMessage[]>;
  user(identity: string): Promise<UserProfile | null>;
  avatar(identity: string): Promise<Avatar | null>;
  bindings(): Binding[];
  isAdmin(identity: string): boolean;
  diagnostic(entry: { level: "error" | "warning"; message: string; detail?: string }): void;
}

export interface BearbotConnectRequest {
  apiVersion: 1;
  name: string;
  resolve(api: BearbotApi): void;
}

export const BEARBOT_CONNECT_EVENT = "bearbot:connect";

export const BEARBOT_APPLY_BEFORE_EVENT = "bearbot:apply-before";

export interface ApplyBeforeRequest {
  summary: string;
  origin: string | null;
  requester: string | null;
  force: boolean;
}

export interface ApplyBlocker {
  source: string;
  message: string;
}

export interface ApplyBeforeEvent extends ApplyBeforeRequest {
  apiVersion: 1;
  block(source: string, message: string): void;
}

/** 在 bearbot_apply 提交 daemon 前同步广播；监听扩展可调用 block 登记阻止原因。 */
export function emitApplyBefore(pi: ExtensionAPI, request: ApplyBeforeRequest): ApplyBlocker[] {
  const blockers: ApplyBlocker[] = [];
  const event: ApplyBeforeEvent = {
    apiVersion: 1,
    summary: request.summary,
    origin: request.origin,
    requester: request.requester,
    force: request.force,
    block(source: string, message: string) {
      const cleanSource = typeof source === "string" ? source.trim() : "";
      const cleanMessage = typeof message === "string" ? message.trim() : "";
      if (cleanSource === "" || cleanMessage === "") return;
      blockers.push({ source: cleanSource, message: cleanMessage });
    },
  };
  pi.events.emit(BEARBOT_APPLY_BEFORE_EVENT, event);
  return blockers;
}

export const BEARBOT_APPLY_SCHEDULED_EVENT = "bearbot:apply-scheduled";

export interface ApplyScheduledEvent extends ApplyBeforeRequest {
  apiVersion: 1;
}

/** daemon 已接受 apply 并安排本轮结束后重启时同步广播，启动类扩展据此拒绝新任务。 */
export function emitApplyScheduled(pi: ExtensionAPI, request: ApplyBeforeRequest): void {
  const event: ApplyScheduledEvent = {
    apiVersion: 1,
    summary: request.summary,
    origin: request.origin,
    requester: request.requester,
    force: request.force,
  };
  pi.events.emit(BEARBOT_APPLY_SCHEDULED_EVENT, event);
}

export const BEARBOT_WORKFLOW_SUBMIT_EVENT = "bearbot-workflow:submit";

export interface WorkflowSubmitRequest {
  name: string;
  script: string;
  input?: unknown;
  model?: string;
  origin?: string;
  timeoutMs?: number;
  maxSubagents?: number;
  maxConcurrency?: number;
}

export interface WorkflowSubmitResult {
  workflowId: string;
  status: "completed" | "failed" | "timed_out" | "cancelled";
  result?: unknown;
  error?: string;
  artifactPath: string;
  resumable: boolean;
  subagentCount: number;
  turns: number;
  toolCalls: number;
  totalTokens: number;
}

export interface WorkflowSubmitHandle {
  readonly workflowId: string;
  readonly done: Promise<WorkflowSubmitResult>;
  cancel(reason?: string): void;
}

export interface WorkflowSubmitEvent extends WorkflowSubmitRequest {
  apiVersion: 1;
  accept(result: Promise<WorkflowSubmitHandle>): void;
}

export async function submitWorkflow(
  pi: ExtensionAPI,
  request: WorkflowSubmitRequest,
): Promise<WorkflowSubmitHandle> {
  let accepted: Promise<WorkflowSubmitHandle> | undefined;
  const event: WorkflowSubmitEvent = {
    apiVersion: 1,
    ...request,
    accept: (result: Promise<WorkflowSubmitHandle>) => {
      if (accepted === undefined) accepted = result;
    },
  };
  pi.events.emit(BEARBOT_WORKFLOW_SUBMIT_EVENT, event);
  if (accepted === undefined) {
    throw new Error("bearbot-workflow 未加载");
  }
  return await accepted;
}

const NOT_LOADED = "bearbot-im 未加载";
const NOT_CONNECTED = "bearbot-im 尚未连接：除注册类方法外，bearbot API 要在 session_start 之后使用";

export function useBearbot(pi: ExtensionAPI, options: { name: string }): BearbotApi {
  if (typeof options?.name !== "string" || options.name.trim() === "") {
    throw new Error("useBearbot 需要非空的 name");
  }
  const name = options.name;
  let api: BearbotApi | undefined;

  type Pending = { register: (target: BearbotApi) => Unsubscribe; unsubscribe: Unsubscribe | undefined; cancelled: boolean };
  const pending: Pending[] = [];

  const register = (registerOn: (target: BearbotApi) => Unsubscribe): Unsubscribe => {
    if (api) return registerOn(api);
    const entry: Pending = { register: registerOn, unsubscribe: undefined, cancelled: false };
    pending.push(entry);
    return () => {
      if (entry.unsubscribe) {
        entry.unsubscribe();
        return;
      }
      entry.cancelled = true;
      const index = pending.indexOf(entry);
      if (index >= 0) pending.splice(index, 1);
    };
  };

  const connected = (): BearbotApi => {
    if (!api) throw new Error(NOT_CONNECTED);
    return api;
  };

  pi.on("session_start", () => {
    // pi may emit session_start twice after a runtime replacement; the first answer stays in use.
    if (api) return;
    let answered: BearbotApi | undefined;
    const request: BearbotConnectRequest = {
      apiVersion: 1,
      name,
      resolve: (value: BearbotApi) => {
        if (answered === undefined) answered = value;
      },
    };
    pi.events.emit(BEARBOT_CONNECT_EVENT, request);
    if (!answered) throw new Error(NOT_LOADED);
    api = answered;
    for (const entry of pending.splice(0)) {
      if (!entry.cancelled) entry.unsubscribe = entry.register(answered);
    }
  });

  return {
    apiVersion: 1,
    get workspace() {
      return connected().workspace;
    },
    get trial() {
      return connected().trial;
    },
    onMessage: (listener) => register((target) => target.onMessage(listener)),
    onAction: (listener) => register((target) => target.onAction(listener)),
    onTurnStart: (listener) => register((target) => target.onTurnStart(listener)),
    onTurnEnd: (listener) => register((target) => target.onTurnEnd(listener)),
    onBindingsChange: (listener) => register((target) => target.onBindingsChange(listener)),
    use: (middleware, opts) => register((target) => target.use(middleware, opts)),
    useOutbound: (middleware, opts) => register((target) => target.useOutbound(middleware, opts)),
    prompt: async (request) => connected().prompt(request),
    post: async (target, message) => connected().post(target, message),
    edit: async (ref, message) => connected().edit(ref, message),
    delete: async (ref) => connected().delete(ref),
    react: async (ref, emoji, remove) => connected().react(ref, emoji, remove),
    history: async (target, opts) => connected().history(target, opts),
    user: async (identity) => connected().user(identity),
    avatar: async (identity) => connected().avatar(identity),
    bindings: () => connected().bindings(),
    isAdmin: (identity) => connected().isAdmin(identity),
    diagnostic: (entry) => connected().diagnostic(entry),
  };
}
