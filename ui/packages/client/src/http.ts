import type {
  ActionTextResponse,
  AdminsResponse,
  AdminTokenResponse,
  AuthConfig,
  AuthMe,
  ChallengeInfo,
  CheckReport,
  ClassifierDecisionsResponse,
  CreateVaultCredentialInput,
  DateRangeQuery,
  DiagnosticChecksResponse,
  IncidentDetailResponse,
  IncidentsResponse,
  JsonlPageQuery,
  ListThreadsQuery,
  LogoutResponse,
  LogsQuery,
  LogsResponse,
  OverviewResponse,
  PasskeyAuthResult,
  PasskeysResponse,
  RenameThreadResponse,
  RepairInput,
  RollbackInput,
  SessionActionInput,
  SessionResponse,
  SnapshotDiffQuery,
  SnapshotDiffResponse,
  SnapshotListing,
  SubagentDetailResponse,
  SubagentsResponse,
  SysmonSnapshot,
  TelemetrySummary,
  ThreadMessagesQuery,
  ThreadMessagesResponse,
  ThreadsResponse,
  VaultCredentialRuleInput,
  VaultCredentialsResponse,
  VaultHostsResponse,
  VaultRevealResponse,
  VaultStatusResponse,
  WorkflowDetailResponse,
  WorkflowsResponse,
} from "./types.js";

export interface ApiErrorDetails {
  code?: string;
  body?: unknown;
}

export class ApiError extends Error {
  public readonly code?: string;
  public readonly body?: unknown;

  constructor(
    public readonly status: number,
    message: string,
    details?: ApiErrorDetails,
  ) {
    super(message);
    this.name = "ApiError";
    this.code = details?.code;
    this.body = details?.body;
  }
}

export interface ApiErrorContext {
  status: number;
  code?: string;
  serverMessage?: string;
  body: unknown;
  path: string;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface BearbotClientOptions {
  /** Base origin (e.g. "http://127.0.0.1:18080"). Defaults to window.location.origin in browsers. */
  baseUrl?: string;
  /** API path prefix. Defaults to "/ui/api/v1". */
  apiPrefix?: string;
  /** Fetch credentials mode. Defaults to "same-origin". */
  credentials?: RequestCredentials;
  /** Default headers merged into every request. */
  headers?: Record<string, string>;
  /** Custom fetch implementation. Defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  /** Invoked when a protected route responds with HTTP 401. */
  onUnauthorized?: () => void;
  /** Optional hook to format HTTP error messages (e.g. for UI i18n). */
  formatError?: (ctx: ApiErrorContext) => string;
}

export interface BearbotClient {
  request<T>(path: string, options?: RequestOptions): Promise<T>;
  setUnauthorizedHandler(fn: (() => void) | null): void;

  // Auth
  getAuthConfig(signal?: AbortSignal): Promise<AuthConfig>;
  getAuthMe(signal?: AbortSignal): Promise<AuthMe>;
  createTokenChallenge(deviceName?: string, signal?: AbortSignal): Promise<ChallengeInfo>;
  createPasskeyRegisterChallenge(deviceName?: string, signal?: AbortSignal): Promise<ChallengeInfo>;
  waitChallenge(id: string, signal?: AbortSignal): Promise<ChallengeInfo>;
  beginPasskeyRegister(challengeId: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  finishPasskeyRegister(attestation: unknown, signal?: AbortSignal): Promise<PasskeyAuthResult>;
  beginPasskeyLogin(signal?: AbortSignal): Promise<Record<string, unknown>>;
  finishPasskeyLogin(assertion: unknown, signal?: AbortSignal): Promise<PasskeyAuthResult>;
  logout(signal?: AbortSignal): Promise<LogoutResponse>;
  listPasskeys(signal?: AbortSignal): Promise<PasskeysResponse>;
  revokePasskey(keyId: string, signal?: AbortSignal): Promise<unknown>;

  // Overview, telemetry, sysmon
  getOverview(query?: DateRangeQuery, signal?: AbortSignal): Promise<OverviewResponse>;
  getTelemetrySummary(query?: DateRangeQuery, signal?: AbortSignal): Promise<TelemetrySummary>;
  getSysmon(signal?: AbortSignal): Promise<SysmonSnapshot>;

  // Threads
  listThreads(query?: ListThreadsQuery, signal?: AbortSignal): Promise<ThreadsResponse>;
  getThreadMessages(threadId: string, query?: ThreadMessagesQuery, signal?: AbortSignal): Promise<ThreadMessagesResponse>;
  renameThread(threadId: string, channelName: string | null, signal?: AbortSignal): Promise<RenameThreadResponse>;

  // Session & agent
  getSession(query?: JsonlPageQuery, signal?: AbortSignal): Promise<SessionResponse>;
  runSessionAction(input: SessionActionInput, signal?: AbortSignal): Promise<ActionTextResponse>;
  restartAgent(signal?: AbortSignal): Promise<ActionTextResponse>;

  // Subagents & workflows
  listSubagents(signal?: AbortSignal): Promise<SubagentsResponse>;
  getSubagent(id: string, options?: { afterSeq?: number; signal?: AbortSignal }): Promise<SubagentDetailResponse>;
  listWorkflows(signal?: AbortSignal): Promise<WorkflowsResponse>;
  getWorkflow(id: string, options?: { afterSeq?: number; signal?: AbortSignal }): Promise<WorkflowDetailResponse>;

  // Vault
  getVaultStatus(signal?: AbortSignal): Promise<VaultStatusResponse>;
  listVaultCredentials(signal?: AbortSignal): Promise<VaultCredentialsResponse>;
  createVaultCredential(input: CreateVaultCredentialInput, signal?: AbortSignal): Promise<unknown>;
  updateVaultCredential(name: string, rule: VaultCredentialRuleInput, signal?: AbortSignal): Promise<unknown>;
  rotateVaultCredential(name: string, secret: string, signal?: AbortSignal): Promise<unknown>;
  revealVaultCredential(name: string, signal?: AbortSignal): Promise<VaultRevealResponse>;
  deleteVaultCredential(name: string, signal?: AbortSignal): Promise<unknown>;
  getVaultHosts(signal?: AbortSignal): Promise<VaultHostsResponse>;
  clearVaultHosts(signal?: AbortSignal): Promise<unknown>;

  // Logs, incidents, snapshots, diagnostics, admins
  getLogs(query: LogsQuery, signal?: AbortSignal): Promise<LogsResponse>;
  listIncidents(signal?: AbortSignal): Promise<IncidentsResponse>;
  getIncident(id: string, query?: JsonlPageQuery, signal?: AbortSignal): Promise<IncidentDetailResponse>;
  triggerRepair(input?: RepairInput, signal?: AbortSignal): Promise<ActionTextResponse>;
  triggerResume(signal?: AbortSignal): Promise<ActionTextResponse>;
  triggerRollback(input: RollbackInput, signal?: AbortSignal): Promise<ActionTextResponse>;
  listSnapshots(signal?: AbortSignal): Promise<SnapshotListing>;
  getSnapshotDiff(query: SnapshotDiffQuery, signal?: AbortSignal): Promise<SnapshotDiffResponse>;
  getClassifierDecisions(n?: number, signal?: AbortSignal): Promise<ClassifierDecisionsResponse>;
  getDiagnosticExits(signal?: AbortSignal): Promise<Record<string, unknown>>;
  listDiagnosticChecks(signal?: AbortSignal): Promise<DiagnosticChecksResponse>;
  getDiagnosticCheck(id: string, signal?: AbortSignal): Promise<CheckReport>;
  runDiagnosticCheck(signal?: AbortSignal): Promise<CheckReport>;
  listAdmins(signal?: AbortSignal): Promise<AdminsResponse>;
  createAdminToken(body?: Record<string, unknown>, signal?: AbortSignal): Promise<AdminTokenResponse>;
  deleteAdmin(identity: string, signal?: AbortSignal): Promise<unknown>;
}

const DEFAULT_API_PREFIX = "/ui/api/v1";

export function isUnauthenticatedAuthPath(path: string): boolean {
  const pathname = path.split("?")[0];
  return (
    pathname === "/auth/config" ||
    pathname === "/auth/me" ||
    pathname === "/auth/logout" ||
    pathname.startsWith("/auth/token/") ||
    pathname.startsWith("/auth/challenges/") ||
    pathname.startsWith("/auth/passkey/")
  );
}

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function normalizeBaseUrl(baseUrl?: string): string | null {
  if (baseUrl !== undefined) {
    return baseUrl.trim().replace(/\/+$/, "");
  }
  if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
    return window.location.origin;
  }
  return null;
}

function defaultFormatError(ctx: ApiErrorContext): string {
  if (ctx.status === 502 && ctx.code === "daemon_response_too_large") {
    return "Daemon response too large";
  }
  if (ctx.serverMessage) {
    return ctx.serverMessage;
  }
  return `Request failed (HTTP ${ctx.status})`;
}

function withQuery(path: string, params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

function buildDateRangeParams(query?: DateRangeQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query?.start) params.set("start", query.start);
  if (query?.end) params.set("end", query.end);
  if (query?.date) params.set("date", query.date);
  return params;
}

function buildJsonlParams(query?: JsonlPageQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query?.limit !== undefined) params.set("limit", String(query.limit));
  if (query?.before !== undefined) params.set("before", String(query.before));
  if (query?.after !== undefined) params.set("after", String(query.after));
  if (query?.sessionId) params.set("sessionId", query.sessionId);
  if (query?.includeLive === false) params.set("includeLive", "0");
  return params;
}

export function createBearbotClient(options: BearbotClientOptions = {}): BearbotClient {
  const apiPrefix = normalizePrefix(options.apiPrefix ?? DEFAULT_API_PREFIX);
  const credentials = options.credentials ?? "same-origin";
  const defaultHeaders = options.headers ?? {};
  const formatError = options.formatError ?? defaultFormatError;
  let unauthorizedListener: (() => void) | null = options.onUnauthorized ?? null;

  async function request<T>(path: string, reqOptions: RequestOptions = {}): Promise<T> {
    const base = normalizeBaseUrl(options.baseUrl);
    if (base === null) {
      throw new Error("BearbotClient requires baseUrl when window.location.origin is unavailable");
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new Error("BearbotClient requires a fetch implementation");
    }

    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const method = (reqOptions.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = { ...defaultHeaders, ...reqOptions.headers };
    if (method !== "GET" && method !== "HEAD") {
      headers["X-Bearbot-UI"] = "1";
    }
    let body: string | undefined;
    if (reqOptions.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(reqOptions.body);
    }

    const resp = await fetchImpl(`${base}${apiPrefix}${normalizedPath}`, {
      method,
      headers,
      body,
      credentials,
      signal: reqOptions.signal,
    });
    const text = await resp.text();
    let parsed: unknown = null;
    if (text.trim() !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
      }
    }
    if (!resp.ok) {
      if (resp.status === 401 && !isUnauthenticatedAuthPath(normalizedPath)) {
        unauthorizedListener?.();
      }
      const record = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      const code = typeof record?.code === "string" ? record.code : undefined;
      const serverMessage = typeof record?.error === "string" ? record.error : undefined;
      const message = formatError({
        status: resp.status,
        code,
        serverMessage,
        body: parsed,
        path: normalizedPath,
      });
      throw new ApiError(resp.status, message, { code, body: parsed });
    }
    return parsed as T;
  }

  return {
    request,
    setUnauthorizedHandler(fn) {
      unauthorizedListener = fn;
    },

    // Auth
    getAuthConfig: (signal) => request<AuthConfig>("/auth/config", { signal }),
    getAuthMe: (signal) => request<AuthMe>("/auth/me", { signal }),
    createTokenChallenge: (deviceName, signal) =>
      request<ChallengeInfo>("/auth/token/challenge", { method: "POST", body: { deviceName: deviceName ?? "" }, signal }),
    createPasskeyRegisterChallenge: (deviceName, signal) =>
      request<ChallengeInfo>("/auth/passkey/register/challenge", {
        method: "POST",
        body: { deviceName: deviceName ?? "" },
        signal,
      }),
    waitChallenge: (id, signal) => request<ChallengeInfo>(`/auth/challenges/${encodeURIComponent(id)}/wait`, { signal }),
    beginPasskeyRegister: (challengeId, signal) =>
      request<Record<string, unknown>>("/auth/passkey/register/begin", {
        method: "POST",
        body: { challengeId },
        signal,
      }),
    finishPasskeyRegister: (attestation, signal) =>
      request<PasskeyAuthResult>("/auth/passkey/register/finish", { method: "POST", body: attestation, signal }),
    beginPasskeyLogin: (signal) =>
      request<Record<string, unknown>>("/auth/passkey/login/begin", { method: "POST", signal }),
    finishPasskeyLogin: (assertion, signal) =>
      request<PasskeyAuthResult>("/auth/passkey/login/finish", { method: "POST", body: assertion, signal }),
    logout: (signal) => request<LogoutResponse>("/auth/logout", { method: "POST", signal }),
    listPasskeys: (signal) => request<PasskeysResponse>("/auth/passkeys", { signal }),
    revokePasskey: (keyId, signal) =>
      request(`/auth/passkeys/${encodeURIComponent(keyId)}`, { method: "DELETE", signal }),

    // Overview, telemetry, sysmon
    getOverview: (query, signal) => request<OverviewResponse>(withQuery("/overview", buildDateRangeParams(query)), { signal }),
    getTelemetrySummary: (query, signal) =>
      request<TelemetrySummary>(withQuery("/telemetry/summary", buildDateRangeParams(query)), { signal }),
    getSysmon: (signal) => request<SysmonSnapshot>("/sysmon", { signal }),

    // Threads
    listThreads: (query, signal) => {
      const params = new URLSearchParams();
      if (query?.limit !== undefined) params.set("limit", String(query.limit));
      if (query?.search?.trim()) params.set("search", query.search.trim());
      return request<ThreadsResponse>(withQuery("/threads", params), { signal });
    },
    getThreadMessages: (threadId, query, signal) => {
      const params = new URLSearchParams();
      if (query?.limit !== undefined) params.set("limit", String(query.limit));
      if (query?.before !== undefined) params.set("before", String(query.before));
      if (query?.search?.trim()) params.set("search", query.search.trim());
      return request<ThreadMessagesResponse>(
        withQuery(`/threads/${encodeURIComponent(threadId)}/messages`, params),
        { signal },
      );
    },
    renameThread: (threadId, channelName, signal) =>
      request<RenameThreadResponse>(`/threads/${encodeURIComponent(threadId)}/name`, {
        method: "PUT",
        body: { channelName },
        signal,
      }),

    // Session & agent
    getSession: (query, signal) => request<SessionResponse>(withQuery("/session", buildJsonlParams(query)), { signal }),
    runSessionAction: (input, signal) =>
      request<ActionTextResponse>("/session/action", {
        method: "POST",
        body: { action: input.action, instructions: input.instructions ?? "" },
        signal,
      }),
    restartAgent: (signal) => request<ActionTextResponse>("/agent/restart", { method: "POST", signal }),

    // Subagents & workflows
    listSubagents: (signal) => request<SubagentsResponse>("/subagents", { signal }),
    getSubagent: (id, opts) => {
      const params = new URLSearchParams();
      if (opts?.afterSeq !== undefined) params.set("afterSeq", String(opts.afterSeq));
      return request<SubagentDetailResponse>(withQuery(`/subagents/${encodeURIComponent(id)}`, params), {
        signal: opts?.signal,
      });
    },
    listWorkflows: (signal) => request<WorkflowsResponse>("/workflows", { signal }),
    getWorkflow: (id, opts) => {
      const params = new URLSearchParams();
      if (opts?.afterSeq !== undefined) params.set("afterSeq", String(opts.afterSeq));
      return request<WorkflowDetailResponse>(withQuery(`/workflows/${encodeURIComponent(id)}`, params), {
        signal: opts?.signal,
      });
    },

    // Vault
    getVaultStatus: (signal) => request<VaultStatusResponse>("/vault/status", { signal }),
    listVaultCredentials: (signal) => request<VaultCredentialsResponse>("/vault/credentials", { signal }),
    createVaultCredential: (input, signal) =>
      request("/vault/credentials", { method: "POST", body: input, signal }),
    updateVaultCredential: (name, rule, signal) =>
      request(`/vault/credentials/${encodeURIComponent(name)}`, { method: "PUT", body: rule, signal }),
    rotateVaultCredential: (name, secret, signal) =>
      request(`/vault/credentials/${encodeURIComponent(name)}/rotate`, { method: "POST", body: { secret }, signal }),
    revealVaultCredential: (name, signal) =>
      request<VaultRevealResponse>(`/vault/credentials/${encodeURIComponent(name)}/reveal`, { method: "POST", signal }),
    deleteVaultCredential: (name, signal) =>
      request(`/vault/credentials/${encodeURIComponent(name)}`, { method: "DELETE", signal }),
    getVaultHosts: (signal) => request<VaultHostsResponse>("/vault/hosts", { signal }),
    clearVaultHosts: (signal) => request("/vault/hosts/clear", { method: "POST", signal }),

    // Logs, incidents, snapshots, diagnostics, admins
    getLogs: (query, signal) => {
      const params = new URLSearchParams({ target: query.target });
      if (query.n !== undefined) params.set("n", String(query.n));
      return request<LogsResponse>(withQuery("/logs", params), { signal });
    },
    listIncidents: (signal) => request<IncidentsResponse>("/incidents", { signal }),
    getIncident: (id, query, signal) =>
      request<IncidentDetailResponse>(
        withQuery(`/incidents/${encodeURIComponent(id)}`, buildJsonlParams(query)),
        { signal },
      ),
    triggerRepair: (input, signal) =>
      request<ActionTextResponse>("/repair", { method: "POST", body: input ?? {}, signal }),
    triggerResume: (signal) => request<ActionTextResponse>("/resume", { method: "POST", signal }),
    triggerRollback: (input, signal) =>
      request<ActionTextResponse>("/rollback", { method: "POST", body: input, signal }),
    listSnapshots: (signal) => request<SnapshotListing>("/snapshots", { signal }),
    getSnapshotDiff: (query, signal) => {
      const params = new URLSearchParams({ ref: query.ref });
      if (query.ref2) params.set("ref2", query.ref2);
      return request<SnapshotDiffResponse>(withQuery("/snapshots/diff", params), { signal });
    },
    getClassifierDecisions: (n, signal) => {
      const params = new URLSearchParams();
      if (n !== undefined) params.set("n", String(n));
      return request<ClassifierDecisionsResponse>(withQuery("/diagnostics/classifier", params), { signal });
    },
    getDiagnosticExits: (signal) => request<Record<string, unknown>>("/diagnostics/exits", { signal }),
    listDiagnosticChecks: (signal) => request<DiagnosticChecksResponse>("/diagnostics/checks", { signal }),
    getDiagnosticCheck: (id, signal) =>
      request<CheckReport>(`/diagnostics/checks/${encodeURIComponent(id)}`, { signal }),
    runDiagnosticCheck: (signal) => request<CheckReport>("/diagnostics/check", { method: "POST", signal }),
    listAdmins: (signal) => request<AdminsResponse>("/admins", { signal }),
    createAdminToken: (body, signal) =>
      request<AdminTokenResponse>("/admins/token", { method: "POST", body: body ?? {}, signal }),
    deleteAdmin: (identity, signal) =>
      request(`/admins/${encodeURIComponent(identity)}`, { method: "DELETE", signal }),
  };
}
