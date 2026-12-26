import type { Socket } from "node:net";

export declare const METHOD_NOT_FOUND = -32601;
export declare const INVALID_PARAMS = -32602;
export declare const APP_ERROR = -32000;
export declare const DEFAULT_MAX_LINE_BYTES: number;

export declare const AGENT_WIRE_STATES: readonly [
  "stopped",
  "starting",
  "running",
  "draining",
  "restarting",
  "incident",
  "repairing",
  "resuming",
  "maintenance",
  "rolling_back",
];

export type AgentWireState = (typeof AGENT_WIRE_STATES)[number];

export declare const MAINTENANCE_STATES: ReadonlySet<AgentWireState>;

export interface RpcLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface LineReaderOptions {
  maxBytes?: number;
  onOverflow?: (bytes: number, maxBytes: number) => void;
}

export declare function createLineReader(
  onLine: (line: string) => boolean | void,
  options?: LineReaderOptions,
): (chunk: string | Buffer) => void;

export declare class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string);
}

export type RequestHandler = (params: unknown, conn: JsonRpcConnection) => unknown;
export type NotificationHandler = (params: unknown, conn: JsonRpcConnection) => void | Promise<void>;

export interface JsonRpcConnectionOptions {
  name: string;
  logger: RpcLogger;
  idPrefix?: string;
  maxLineBytes?: number;
  requests: Record<string, RequestHandler>;
  notifications?: Record<string, NotificationHandler>;
}

export declare class JsonRpcConnection {
  constructor(socket: Socket, options: JsonRpcConnectionOptions);
  get closed(): boolean;
  onClosed(listener: () => void): void;
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): void;
  destroy(): void;
}

export type StatusInfo = {
  state: AgentWireState;
  reason: string | null;
  pid: number | null;
  startedAt: string | null;
  restarts: number;
  crashesInWindow: number;
  probationUntil: string | null;
  sessionId: string | null;
  runningSnapshot: string | null;
  lastGood: string | null;
  pendingApply: { snapshot: string; summary: string } | null;
  incident: { id: string; trigger: string; attempts: number } | null;
  maintenance: { reason: string; incidentId: string | null; since: string } | null;
  rollback: { id: number; target: string; notified: boolean } | null;
  console: boolean;
};

export type Trigger = "mention" | "all" | "prefix";
export type ReplyMode = "final" | "each";
export type Interrupt = "queue" | "steer";
export type MessageKind = "message" | "command" | "reaction";
export type AttachmentType = "image" | "file" | "audio" | "video";
export type SenderRole = "admin" | "member";

export type WireSender = { id: string; name: string; role: SenderRole; isBot: boolean };
export type WireChannel = { id: string; name?: string; isDM: boolean };
export type WireBinding = { channel: string; name: string | null; platform: string; trigger: Trigger; prefix: string | null; replyMode: ReplyMode; interrupt: Interrupt };
export type WireAttachment = { type: AttachmentType; name: string; path?: string; size?: number; mimeType?: string; error?: string; data?: string };
export type WireMessage = {
  seq: number[]; kind: MessageKind; id: string; platform: string; channel: WireChannel; thread: string;
  sender: WireSender; time: string; text: string; mentionsBot: boolean; edited: boolean; stale: boolean;
  replyTo?: { id: string; sender: string; name: string; text: string };
  command?: { name: string; args: string };
  reaction?: { emoji: string; added: boolean; messageId: string };
  attachments: WireAttachment[]; trigger: boolean; steer?: true; direction?: "in" | "out";
};
export type WireActionEvent = {
  platform: string; channel: WireChannel; thread: string; messageId: string;
  actionId: string; value?: string; sender: WireSender; time: string;
};
export type ProfileInfo = { userId: string; fullName: string; userName: string; isBot: boolean; avatarUrl?: string; email?: string };
export type WireUserInfo = ProfileInfo & { identity: string };
export type WireAvatar = { identity: string; path: string; mimeType: string; size: number };
export type ClassifierRule = { pattern: string; action: "allow" | "deny" };
export type ClassifierSettings = { enabled: boolean; rules: ClassifierRule[] };
export type ClassifierInfo = ClassifierSettings;
export type TurnNotification =
  | { active: true; origin: string | null; role: "admin" | "member" | "system"; startedAt: string }
  | { active: false };
export type TurnInfo = TurnNotification;

export type WirePlatformExtension = {
  platform: string;
  action: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
};

export type PlatformListParams = {
  platform?: string;
};

export type PlatformListResult = {
  extensions: WirePlatformExtension[];
};

export type PlatformCallParams = {
  platform: string;
  action: string;
  params?: Record<string, unknown>;
};

export type PlatformCallResult = {
  result: unknown;
};

export type HelloResult = {
  bindings: WireBinding[];
  admins: string[];
  classifier: ClassifierSettings;
  self: Record<string, string>;
  extensions: WirePlatformExtension[];
};

export type PostParams = {
  target: string;
  markdown?: string;
  files?: { path: string; name?: string }[];
  card?: unknown;
  replyTo?: string;
};

export type TargetsResult = {
  targets: {
    channel: string;
    name: string | null;
    platform: string;
    isDM: boolean;
    threads: { thread: string; lastActiveAt: string }[];
  }[];
};
