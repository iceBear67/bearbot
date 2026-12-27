import {
  ApiError,
  createBearbotClient,
  createWSManager,
  isUnauthenticatedAuthPath,
  wsTopics,
  type AuthConfig,
  type AuthMe,
  type BearbotClient,
  type BearbotClientOptions,
  type OverviewResponse,
  type SubagentRun,
  type ThreadMessage,
  type ThreadSummary,
  type WSEvent,
  type WSManager,
  type WSManagerOptions,
  type WSStatus,
  type WSTopic,
  type WorkflowRun,
} from "@bearbot/ui-client";
import type { ApiErrorContext, RequestOptions } from "@bearbot/ui-client/http";
import type { TopicListener } from "@bearbot/ui-client/ws";
import type { IncidentDetailResponse, SessionResponse, VaultCredential } from "@bearbot/ui-client/types";

// @ts-expect-error internal dist files are not part of the public exports map
import type { BearbotClient as _BlockedInternalImport } from "@bearbot/ui-client/dist/http.js";

const clientOpts: BearbotClientOptions = {
  baseUrl: "http://127.0.0.1:18080",
  apiPrefix: "/ui/api/v1",
  formatError: (ctx: ApiErrorContext) => `${ctx.status}`,
};

const client: BearbotClient = createBearbotClient(clientOpts);
const reqOpts: RequestOptions = { method: "POST", body: { ok: true } };
const _customReq: Promise<{ ok: boolean }> = client.request<{ ok: boolean }>("/echo", reqOpts);
const _authCfg: Promise<AuthConfig> = client.getAuthConfig();
const _authMe: Promise<AuthMe> = client.getAuthMe();
const _overview: Promise<OverviewResponse> = client.getOverview({ start: "2026-12-01", end: "2026-12-07" });
const _threads: Promise<{ totalThreads?: number; threads: ThreadSummary[] }> = client.listThreads({ limit: 20 });
const _messages: Promise<{ messages: ThreadMessage[]; hasMore: boolean }> = client.getThreadMessages("t1");
const _session: Promise<SessionResponse> = client.getSession({ limit: 40, includeLive: false });
const _subagent: Promise<{ run: SubagentRun; reset?: boolean }> = client.getSubagent("sa-1", { afterSeq: 0 });
const _workflow: Promise<{ run: WorkflowRun; reset?: boolean }> = client.getWorkflow("wf-1");
const _incident: Promise<IncidentDetailResponse> = client.getIncident("inc-1");
const _vault: Promise<{ credentials: VaultCredential[] }> = client.listVaultCredentials();
const _isPublic: boolean = isUnauthenticatedAuthPath("/auth/me");
const _err: ApiError = new ApiError(401, "unauthorized", { code: "unauthorized" });

const wsOpts: WSManagerOptions = {
  baseUrl: "http://127.0.0.1:18080",
  wsPath: "/ui/api/v1/ws",
};
const ws: WSManager = createWSManager(wsOpts);
const _status: WSStatus = ws.getStatus();
const _topic: WSTopic = wsTopics.thread("t1");
const listener: TopicListener = (ev: WSEvent) => {
  void ev.topic;
  void ev.ts;
};
const _unsub: () => void = ws.subscribe(_topic, listener);

void [
  _customReq,
  _authCfg,
  _authMe,
  _overview,
  _threads,
  _messages,
  _session,
  _subagent,
  _workflow,
  _incident,
  _vault,
  _isPublic,
  _err,
  _status,
  _unsub,
];
