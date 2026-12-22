import { request as httpRequest, type IncomingMessage } from "node:http";
import { createLineReader } from "./gateway-client.ts";


export type AgentWireState =
  | "stopped" | "starting" | "running" | "draining" | "restarting"
  | "incident" | "repairing" | "resuming" | "maintenance" | "rolling_back";

export type ApplyOrigin = { thread: string | null; requester: string | null };
export type IncidentNotice = { id: string; trigger: string; summary: string; changedFiles: string[]; lesson: string; origin: ApplyOrigin };
export type RollbackRecord = {
  id: number; target: string; saved: string; reverted: { ref: string; summary: string }[];
  requesters: string[] | null; thread: string | null; notified: boolean;
};
export type ToolChanges = { toolsAdded?: string[]; toolsRemoved?: string[]; commandsAdded?: string[]; commandsRemoved?: string[] };
export type ReadyResult = {
  lastExit?: { code: number | null; signal: string | null; stderrTail: string; at: string };
  applied?: { snapshot: string; summary: string; origin: ApplyOrigin };
  incident?: IncidentNotice;
  rollback?: RollbackRecord;
  classifierRestore?: { restored: boolean; detail: string };
  toolChanges?: ToolChanges;
};
export type BridgeEvent =
  | { type: "extension_error"; extensionPath: string; event: string; error: string }
  | { type: "state"; state: AgentWireState; reason: string | null }
  | { type: "incident"; incident: IncidentNotice };
export type ClassifierDecision = {
  time: string; turnId: string; tool: string; argsSummary: string; decision: "allow" | "deny";
  reason: string; basis: "admin-rule" | "builtin" | "model" | "cache" | "classifier-error" | "rules-file"; durationMs: number;
};
export type ClassifierTurnStart = { exists: boolean; regular: boolean; size: number; content?: string };
export type ClassifierTurnEnd = { restored: boolean; detail?: string };
export type CheckReport = {
  id: string;
  passed: boolean;
  location: { passed: boolean; violations: string[]; message: string };
  typecheck: {
    ran: boolean; passed: boolean;
    errors: { file: string | null; line: number | null; column: number | null; code: string; message: string }[];
    output: string;
  };
  trial: {
    ran: boolean; passed: boolean; exitCode: number | null; signal: string | null; timedOut: boolean;
    stderr: string; extensionErrors: { extensionPath: string; event: string; error: string }[]; warnings: string[];
  };
  reportPath: string;
};
export type ApplyResult = { accepted: true; snapshot: string } | { accepted: false; report: CheckReport };
export type StatusInfo = {
  state: AgentWireState; reason: string | null; pid: number | null; startedAt: string | null;
  restarts: number; crashesInWindow: number; probationUntil: string | null; sessionId: string | null;
  runningSnapshot: string | null; lastGood: string | null;
  pendingApply: { snapshot: string; summary: string } | null;
  incident: { id: string; trigger: string; attempts: number } | null;
  maintenance: { reason: string; incidentId: string | null; since: string } | null;
  rollback: { id: number; target: string; notified: boolean } | null;
  console: boolean;
};
export type SnapshotParams = { action: "list" | "diff" | "restore"; ref?: string; ref2?: string; paths?: string[] };
export type SnapshotResult = { text: string; restored?: string[] };

export class AgentApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const EVENTS_RETRY_MS = 1000;

async function readBody(res: IncomingMessage): Promise<string> {
  res.setEncoding("utf8");
  let text = "";
  for await (const chunk of res) text += chunk;
  return text;
}

export class AgentClient {
  constructor(private readonly socketPath: string) {}

  request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<T>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          method,
          path,
          headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        },
        (res) => {
          readBody(res).then((text) => {
            const status = res.statusCode ?? 0;
            let parsed: unknown;
            try {
              parsed = text === "" ? undefined : JSON.parse(text);
            } catch (error) {
              reject(status >= 400
                ? new AgentApiError(status, `daemon 拒绝了 ${method} ${path}：HTTP ${status}，响应不是合法 JSON：${text.slice(0, 200)}`)
                : new Error(`daemon 对 ${method} ${path} 的响应不是合法 JSON：${(error as Error).message}`));
              return;
            }
            if (status >= 400) {
              reject(new AgentApiError(status, `daemon 拒绝了 ${method} ${path}：${(parsed as { error?: string } | undefined)?.error ?? `HTTP ${status}`}`));
              return;
            }
            resolve(parsed as T);
          }, reject);
        },
      );
      req.on("error", (error) => reject(new Error(`无法访问 agent.sock（${method} ${path}）：${error.message}`)));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  ready = (tools: string[], commands: string[]): Promise<ReadyResult> => this.request("POST", "/v1/bridge/ready", { tools, commands });
  status = (): Promise<StatusInfo> => this.request("GET", "/v1/status");
  logs = async (kind: "stderr" | "rpc" | "exits", n: number): Promise<string[]> =>
    (await this.request<{ lines: string[] }>("GET", `/v1/logs?source=agent&kind=${kind}&n=${n}`)).lines;
  check = (): Promise<CheckReport> => this.request("POST", "/v1/check", {});
  apply = (summary: string, origin: ApplyOrigin): Promise<ApplyResult> => this.request("POST", "/v1/apply", { summary, origin });
  snapshot = (params: SnapshotParams): Promise<SnapshotResult> => this.request("POST", "/v1/snapshot", params);
  classifierTurnStart = (turnId: string, senders: string[]): Promise<ClassifierTurnStart> =>
    this.request("POST", "/v1/classifier/turn", { phase: "start", turnId, senders });
  classifierTurnEnd = (turnId: string): Promise<ClassifierTurnEnd> =>
    this.request("POST", "/v1/classifier/turn", { phase: "end", turnId });
  classifierDecision = async (decision: ClassifierDecision): Promise<void> => {
    await this.request<unknown>("POST", "/v1/classifier/decisions", decision);
  };
  rollbackAck = async (id: number): Promise<void> => {
    await this.request<unknown>("POST", "/v1/rollback/ack", { id });
  };

  openEvents(onEvent: (event: BridgeEvent) => void, onProblem: (detail: string) => void): Promise<void> {
    let firstOpen: (() => void) | null = null;
    const opened = new Promise<void>((resolve) => { firstOpen = resolve; });
    const open = () => {
      const req = httpRequest({ socketPath: this.socketPath, method: "GET", path: "/v1/bridge/events" }, (res) => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          readBody(res).then(
            (text) => onProblem(`GET /v1/bridge/events 返回 ${status}：${text}`),
            (error: Error) => onProblem(`GET /v1/bridge/events 返回 ${status}：${error.message}`),
          );
          return;
        }
        firstOpen?.();
        firstOpen = null;
        res.setEncoding("utf8");
        res.on("data", createLineReader((line) => onEvent(JSON.parse(line) as BridgeEvent)));
      });
      req.on("error", (error) => onProblem(`GET /v1/bridge/events 失败：${error.message}`));
      req.on("close", () => { setTimeout(open, EVENTS_RETRY_MS); });
      req.end();
    };
    open();
    return opened;
  }
}
