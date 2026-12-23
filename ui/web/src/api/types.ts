export interface AuthConfig {
  passkeyEnabled: boolean;
  hasPasskeys: boolean;
  passkeyCount: number;
  rpId: string;
  rpName: string;
  baseUrl: string;
  sessionTtlSec: number;
  loginTokenTtlSec: number;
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

export interface DateRange {
  start: string;
  end: string;
  days: number;
}

export interface TelemetrySummary {
  range?: DateRange;
  selected?: UsageTotals;
  today: UsageTotals;
  total: UsageTotals;
  daily: DailyUsage[];
  latencies: {
    sampleCount: number;
    phases: PhaseLatency[];
  };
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

export interface TurnTool {
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  startedAt: number;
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
  cpu: { usagePercent: number; load1: number; load5: number; load15: number; cores: number };
  uptimeSec: number;
  processes: Array<{
    name: string;
    status: string;
    pid: number | null;
    startedAt?: string;
    uptimeSec: number;
    rssBytes: number;
  }>;
}

export interface SysmonSnapshot {
  latest: SysmonSample | null;
  history: SysmonSample[];
}

export interface AgentStatus {
  state: string;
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
}

export interface PlatformStatus {
  name: string;
  state: string;
  since: string | null;
  lastDisconnectAt: string | null;
  lastReconnectAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface OverviewResponse {
  agent: AgentStatus;
  gateway: {
    PID: number | null;
    StartedAt: string | null;
    Connected: boolean;
    ConnectedAt: string | null;
    Starts: number;
    Crashes: number;
  };
  platforms: PlatformStatus[];
  threads: { totalThreads: number; totalInbound: number; totalOutbound: number } | null;
  vault: { runtime: VaultRuntimeInfo; status: VaultStatus | null } | null;
  ui: {
    enabled: boolean;
    running: boolean;
    pid?: number;
    listen: string;
    baseUrl: string;
    passkey: boolean;
  } | null;
  telemetry: TelemetrySummary | null;
  live: LiveSnapshot | null;
  sysmon: SysmonSnapshot | null;
}

export interface ThreadSummary {
  threadId: string;
  channelId: string;
  platform: string;
  channelName: string | null;
  isDM: boolean;
  bound: boolean;
  trigger: string | null;
  replyMode: string | null;
  interrupt: string | null;
  lastSeq: number;
  lastActiveAt: number;
  inboundCount: number;
  outboundCount: number;
  messageCount: number;
  lastDirection: "in" | "out" | null;
  lastSenderName: string;
  lastText: string;
}

export interface ThreadMessage {
  seq: number;
  direction: "in" | "out";
  kind: "message" | "command" | "reaction";
  threadId: string;
  channelId: string;
  messageId: string;
  createdAt: number;
  quoteId: string | null;
  platform: string;
  channel: { id: string; name?: string; isDM: boolean };
  sender: { id: string; name: string; role: string; isBot: boolean };
  time: string;
  text: string;
  edited: boolean;
  trigger: boolean;
  mentionsBot: boolean;
  replyTo: { id: string; sender: string; name: string; text: string } | null;
  command: { name: string; args: string } | null;
  reaction: { emoji: string; added: boolean; messageId: string } | null;
  attachments: Array<{ type: string; name: string; path?: string; size?: number; mimeType?: string; error?: string }>;
}

export interface TurnMetric {
  id: number;
  ts: number;
  threadId: string;
  channelId: string;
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
  id: number;
  ts: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  model: string;
}

export interface VaultRuntimeInfo {
  enabled: boolean;
  running: boolean;
  ready: boolean;
  connected: boolean;
  pid?: number;
  startedAt?: string;
  starts: number;
  restarts: number;
  lastExit?: string;
}

export interface VaultAuditStatus {
  Accepting: boolean;
  LastCleanupError: string;
  RetryScheduled: boolean;
}

export interface VaultStatus {
  version: number;
  vaultVersion: number;
  synced: boolean;
  lastSyncError?: string;
  audit: VaultAuditStatus;
}

export interface VaultCredential {
  name: string;
  dummy: string;
  hosts: string[];
  pathPrefixes: string[];
  placements: string[];
  applyToHttp: boolean;
  cleanResponse: boolean;
  createdAt: string;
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
  exit: { code?: number; signal?: string } | null;
  stderrTail: string[];
  rpcEvents: string[];
  lastApply: { snapshot: string; summary: string } | null;
  lastGood: string | null;
  diffStat: string;
  before: string;
  repairs: Array<{ startedAt: string; note: string; maintenanceReason?: string; result: string }>;
  attempts: Array<{
    n: number;
    snapshot: string;
    commit: string;
    reportedAt: string;
    report: { status: string; summary: string; changed_files: string[]; lesson: string };
    check: { id: string; passed: boolean; reportPath: string; problems: string } | null;
    start: { ok: boolean; error: string } | null;
  }>;
  status: string;
  maintenanceReason: string;
  resolution: { kind: string; attempt: number; detail: string } | null;
  closedAt: string | null;
}

export interface SnapshotEntry {
  Ref: string;
  Commit: string;
  Summary: string;
  Requester: string;
  Thread: string;
  Time: string;
}

export interface SnapshotListing {
  Entries: SnapshotEntry[];
  LastGood: string;
  LastGoodCommit: string;
  Running: string;
  RunningCommit: string;
  DefaultTarget: string;
}

export interface CheckReport {
  id: string;
  passed: boolean;
  location: { passed: boolean; violations: string[]; message: string };
  typecheck: { ran: boolean; passed: boolean; output: string; errors: Array<{ file?: string; line?: number; column?: number; code: string; message: string }> };
  trial: { ran: boolean; passed: boolean; timedOut: boolean; stderr: string; warnings: string[]; extensionErrors: Array<{ extensionPath: string; event: string; error: string }> };
  reportPath: string;
}

export interface AdminInfo {
  identity: string;
  displayName: string | null;
  notifyThread: string | null;
  addedBy: string | null;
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

export interface SubagentEvent {
  runId: string;
  ts: number;
  kind: "started" | "resumed" | "thinking" | "text" | "tool_start" | "tool_end" | "completed" | "failed" | "timed_out" | "stopped";
  agent?: string;
  task?: string;
  origin?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  argsSummary?: string;
  resultPreview?: string;
  durationMs?: number;
  isError?: boolean;
  turns?: number;
  toolCalls?: number;
  totalTokens?: number;
  summary?: string;
  error?: string;
  sessionFile?: string;
  artifactPath?: string;
  resumeCount?: number;
  resumable?: boolean;
  timeoutMs?: number;
  workflowId?: string;
  workflowPhase?: string;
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

export interface WorkflowSummary {
  id: string;
  name: string;
  origin: string;
  model?: string;
  status: "running" | "completed" | "failed" | "timed_out" | "cancelled";
  startedAt: number;
  endedAt?: number;
  lastEventAt: number;
  currentPhase?: string;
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

export interface WorkflowEvent {
  workflowId: string;
  ts: number;
  kind:
    | "started"
    | "resumed"
    | "phase_started"
    | "phase_completed"
    | "phase_failed"
    | "subagent_linked"
    | "log"
    | "completed"
    | "failed"
    | "timed_out"
    | "cancelled";
  name?: string;
  origin?: string;
  model?: string;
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
  artifactPath?: string;
  message?: string;
  level?: string;
  result?: string;
  error?: string;
  resumeCount?: number;
  resumable?: boolean;
  timeoutMs?: number;
  maxSubagents?: number;
  subagentCount?: number;
  turns?: number;
  toolCalls?: number;
  totalTokens?: number;
  seq?: number;
}

export interface WorkflowRun extends WorkflowSummary {
  script?: string;
  phases: WorkflowPhase[];
  events: WorkflowEvent[];
}
