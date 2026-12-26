
export {
  AGENT_WIRE_STATES,
  MAINTENANCE_STATES,
  type AgentWireState,
  type AttachmentType,
  type ClassifierInfo,
  type ClassifierRule as ClassifierRuleInfo,
  type Interrupt,
  type MessageKind,
  type PlatformCallParams,
  type PlatformCallResult,
  type PlatformListParams,
  type PlatformListResult,
  type ProfileInfo,
  type ReplyMode,
  type SenderRole as Role,
  type StatusInfo,
  type Trigger,
  type TurnInfo,
  type WireActionEvent,
  type WireAttachment,
  type WireBinding,
  type WireAvatar,
  type WireMessage,
  type WirePlatformExtension,
  type WireUserInfo,
} from "../../packages/protocol/index.mjs";
import type { WireAttachment, WireMessage } from "../../packages/protocol/index.mjs";

export type PlatformState = "connecting" | "connected" | "disconnected" | "error" | "interactive" | "line" | "input-ended";

export type PlatformStatus = {
  name: string;
  state: PlatformState;
  since: string | null;
  lastDisconnectAt: string | null;
  lastReconnectAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
};

export type AdminInfo = {
  identity: string;
  displayName: string | null;
  notifyThread: string | null;
  addedBy: string | null;
  addedAt: string | null;
  builtin: boolean;
};

export type InboundPayload = Omit<WireMessage, "seq" | "stale" | "direction"> & { pending?: boolean };

export type OutboundPayload = {
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  text: string;
  attachments: WireAttachment[];
  card?: unknown;
};
