export interface AuthConfig {
  passkeyEnabled: boolean;
  hasPasskeys: boolean;
  passkeyCount: number;
  rpName: string;
}

export interface AuthMe {
  authenticated: boolean;
  keyId?: string;
  deviceName?: string;
  expiresAt?: number;
}

export interface ChallengeInfo {
  id: string;
  token?: string;
  purpose: string;
  deviceName?: string;
  status: "pending" | "approved" | "expired" | "consumed";
  authenticated?: boolean;
  expiresAt: number;
}

export interface PasskeyRecord {
  keyId: string;
  name: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  messages: number;
}

export interface DailyUsage extends UsageTotals {
  date: string;
}

export interface PhaseLatency {
  phase: string;
  label: string;
  p50Ms: number;
  p90Ms: number;
}

export interface TelemetrySummary {
  selected?: UsageTotals;
  today: UsageTotals;
  total: UsageTotals;
  daily: DailyUsage[];
  latencies: { sampleCount: number; phases: PhaseLatency[] };
  recentTurns?: TurnMetric[];
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface ActiveTool {
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  startedAt: number;
}

export interface TurnTool extends ActiveTool {
  durationMs?: number;
  isError?: boolean;
  resultPreview?: string;
  done: boolean;
}

export interface LiveEvent {
  seq?: number;
  ts: number;
  kind: string;
  phase?: string;
  threadId?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  toolCallId?: string;
  toolName?: string;
  argsSummary?: string;
  resultPreview?: string;
  durationMs?: number;
  isError?: boolean;
  text?: string;
  role?: string;
  agentState?: string;
  context?: ContextUsage;
}

export interface LiveSnapshot {
  phase: string;
  provider: string;
  modelId: string;
  thinkingLevel: string;
  context?: ContextUsage;
  activeTool?: ActiveTool;
  turnTools?: TurnTool[];
  thinkingPreview: string;
  responsePreview?: string;
  activeUserText?: string;
  activeThreadId: string;
  updatedAt: number;
  events: LiveEvent[];
}

export interface SysmonSample {
  ts: number;
  memory: { usedBytes: number; totalBytes: number; percent: number; source: string };
  disk: { usedBytes: number; totalBytes: number; percent: number };
  cpu: { usagePercent: number; load1: number; load5: number; cores: number };
  uptimeSec: number;
  processes: Array<{ name: string; status: string; pid: number | null; uptimeSec: number; rssBytes: number }>;
}

export interface SysmonSnapshot {
  latest: SysmonSample | null;
  history: SysmonSample[];
}

export interface AgentStatus {
  state: string;
  sessionId: string | null;
}

export interface PlatformStatus {
  name: string;
  state: string;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface OverviewResponse {
  agent: AgentStatus;
  platforms: PlatformStatus[];
  threads: { totalThreads: number; totalInbound: number; totalOutbound: number } | null;
  telemetry: TelemetrySummary | null;
  live: LiveSnapshot | null;
  sysmon: SysmonSnapshot | null;
}

export interface ThreadSummary {
  threadId: string;
  channelId: string;
  platform: string;
  channelName: string | null;
  bound: boolean;
  trigger: string | null;
  lastSeq: number;
  lastActiveAt: number;
  inboundCount: number;
  outboundCount: number;
  lastSenderName: string;
  lastText: string;
}

export interface ThreadMessage {
  seq: number;
  direction: "in" | "out";
  kind: "message" | "command" | "reaction";
  createdAt: number;
  sender: { name: string };
  text: string;
  command: { name: string; args: string } | null;
  attachments: Array<{ type: string; name: string; error?: string }>;
}

export interface TurnMetric {
  id: number;
  ts: number;
  totalMs: number;
  modelMs: number;
  toolMs: number;
  queueWaitMs: number;
  classifierMs: number;
  settleMs: number;
  sendMs: number;
  toolCalls: number;
  status: string;
}

export interface UsageEvent {
  ts: number;
  totalTokens: number;
}

export interface VaultRuntimeInfo {
  running: boolean;
  ready: boolean;
}

export interface VaultAuditStatus {
  Accepting: boolean;
  LastCleanupError: string;
}

export interface VaultStatus {
  version: number;
  vaultVersion: number;
  synced: boolean;
  lastSyncError?: string;
}

export interface VaultCredential {
  name: string;
  dummy: string;
  hosts: string[];
  pathPrefixes: string[];
  placements: string[];
  applyToHttp: boolean;
  cleanResponse: boolean;
  updatedAt: string;
}

export interface VaultHostEntry {
  credential: string;
  host: string;
  lastSeenAt: number;
}

export interface IncidentRecord {
  id: string;
  createdAt: string;
  trigger: string;
  detail: string;
  before: string;
  attempts: Array<{
    n: number;
    snapshot: string;
    reportedAt: string;
    report: { summary: string; changed_files: string[] };
    check: { passed: boolean } | null;
  }>;
  status: string;
  resolution: { kind: string; detail: string } | null;
}

export interface SnapshotEntry {
  Ref: string;
  Summary: string;
  Requester: string;
  Time: string;
}

export interface SnapshotListing {
  Entries: SnapshotEntry[];
  LastGood: string;
  Running: string;
  DefaultTarget: string;
}

export interface CheckReport {
  id: string;
  passed: boolean;
  location: { passed: boolean; violations: string[]; message: string };
  typecheck: {
    ran: boolean;
    passed: boolean;
    output: string;
    errors: Array<{ file?: string; line?: number; column?: number; code: string; message: string }>;
  };
  trial: {
    ran: boolean;
    passed: boolean;
    timedOut: boolean;
    stderr: string;
    warnings: string[];
    extensionErrors: Array<{ extensionPath: string; event: string; error: string }>;
  };
  reportPath: string;
}

export interface AdminInfo {
  identity: string;
  displayName: string | null;
  notifyThread: string | null;
  addedAt: string | null;
  builtin: boolean;
}

export interface SubagentSummary {
  id: string;
  agent: string;
  task: string;
  origin: string;
  status: "running" | "completed" | "failed" | "timed_out" | "stopped";
  provider: string;
  model: string;
  thinkingLevel: string;
  startedAt: number;
  endedAt?: number;
  lastEventAt: number;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  currentTool?: string;
  summary?: string;
  error?: string;
  sessionFile?: string;
  artifactPath?: string;
  resumeCount?: number;
  resumable?: boolean;
  timeoutMs?: number;
  workflowId?: string;
  workflowPhase?: string;
  eventCount: number;
}

export interface SubagentEvent
  extends Partial<
    Omit<SubagentSummary, "id" | "status" | "startedAt" | "endedAt" | "lastEventAt" | "currentTool" | "eventCount">
  > {
  runId: string;
  ts: number;
  kind:
    | "started"
    | "resumed"
    | "thinking"
    | "text"
    | "tool_start"
    | "tool_end"
    | "completed"
    | "failed"
    | "timed_out"
    | "stopped";
  text?: string;
  toolCallId?: string;
  toolName?: string;
  argsSummary?: string;
  resultPreview?: string;
  durationMs?: number;
  isError?: boolean;
  seq?: number;
}

export interface SubagentRun extends SubagentSummary {
  events: SubagentEvent[];
}

export interface WorkflowSubagentRef {
  runId: string;
  agent: string;
  label?: string;
  status: string;
  artifactPath?: string;
  error?: string;
  updatedAt: number;
}

export interface WorkflowPhase {
  key: string;
  name: string;
  index: number;
  status: string;
  startedAt: number;
  endedAt?: number;
  output?: string;
  error?: string;
  subagents: WorkflowSubagentRef[];
}

export interface WorkflowAskOption {
  id: string;
  label: string;
  description?: string;
  style?: "primary" | "danger";
}

export interface WorkflowAskSelectedOption {
  id: string;
  label: string;
  description?: string;
}

export interface WorkflowPendingAsk {
  askId: string;
  askKey?: string;
  phase?: string;
  phaseKey?: string;
  question: string;
  options: WorkflowAskOption[];
  context?: string;
  allowFreeText: boolean;
  askedAt: number;
  expiresAt?: number;
}

export interface WorkflowAskRecord {
  askId: string;
  askKey?: string;
  phase?: string;
  phaseKey?: string;
  question: string;
  status: "answered" | "timed_out" | "cancelled";
  askedAt?: number;
  answeredAt: number;
  answer?: string;
  selectedOption?: WorkflowAskSelectedOption;
  note?: string;
  answeredBy?: string;
  source?: string;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  origin: string;
  model?: string;
  status: "running" | "waiting" | "completed" | "failed" | "timed_out" | "cancelled";
  startedAt: number;
  endedAt?: number;
  lastEventAt: number;
  currentPhase?: string;
  pendingAsk?: WorkflowPendingAsk;
  phaseCount: number;
  completedPhases: number;
  subagentCount: number;
  maxSubagents?: number;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  result?: string;
  error?: string;
  artifactPath?: string;
  resumeCount?: number;
  resumable?: boolean;
  timeoutMs?: number;
  eventCount: number;
}

export interface WorkflowEvent
  extends Partial<
    Pick<
      WorkflowSummary,
      | "name"
      | "origin"
      | "model"
      | "artifactPath"
      | "result"
      | "error"
      | "resumeCount"
      | "resumable"
      | "timeoutMs"
      | "maxSubagents"
      | "subagentCount"
      | "turns"
      | "toolCalls"
      | "totalTokens"
    >
  > {
  workflowId: string;
  ts: number;
  kind:
    | "started"
    | "resumed"
    | "phase_started"
    | "phase_completed"
    | "phase_failed"
    | "subagent_linked"
    | "ask_created"
    | "ask_resolved"
    | "log"
    | "completed"
    | "failed"
    | "timed_out"
    | "cancelled";
  script?: string;
  phase?: string;
  phaseKey?: string;
  phaseIndex?: number;
  phaseStatus?: string;
  phaseOutput?: string;
  runId?: string;
  agent?: string;
  label?: string;
  subagentStatus?: string;
  askId?: string;
  askKey?: string;
  question?: string;
  options?: WorkflowAskOption[];
  context?: string;
  allowFreeText?: boolean;
  askedAt?: number;
  expiresAt?: number;
  askStatus?: "answered" | "timed_out" | "cancelled";
  answer?: string;
  selectedOption?: WorkflowAskSelectedOption;
  note?: string;
  answeredBy?: string;
  answerSource?: string;
  message?: string;
  seq?: number;
}

export interface WorkflowRun extends WorkflowSummary {
  script?: string;
  phases: WorkflowPhase[];
  asks?: WorkflowAskRecord[];
  events: WorkflowEvent[];
}
