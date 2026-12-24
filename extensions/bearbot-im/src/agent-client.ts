import { type ClientRequest, type IncomingMessage, request as httpRequest } from "node:http";
import { type AgentWireState, createLineReader, type StatusInfo } from "../../../packages/protocol/index.mjs";
import { readResponseBody, unixHttpRequest } from "../../shared/daemon-socket.ts";
import { errorMessage } from "../../shared/runtime-utils.ts";

export type { AgentWireState, StatusInfo };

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
export type SnapshotParams = { action: "list" | "diff" | "restore"; ref?: string; ref2?: string; paths?: string[] };
export type SnapshotResult = { text: string; restored?: string[] };

export class AgentApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface EventsHandle {
  readonly opened: Promise<boolean>;
  stop(): void;
}

const EVENTS_RETRY_MS = 1000;

export class AgentClient {
  constructor(private readonly socketPath: string) {}

  async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let reply: { status: number | undefined; body: string };
    try {
      reply = await unixHttpRequest({ socketPath: this.socketPath, method, path, body });
    } catch (error) {
      throw new Error(`无法访问 agent.sock（${method} ${path}）：${errorMessage(error)}`);
    }
    const status = reply.status ?? 0;
    let parsed: unknown;
    try {
      parsed = reply.body === "" ? undefined : JSON.parse(reply.body);
    } catch (error) {
      if (status >= 400) {
        throw new AgentApiError(status, `daemon 拒绝了 ${method} ${path}：HTTP ${status}，响应不是合法 JSON：${reply.body.slice(0, 200)}`);
      }
      throw new Error(`daemon 对 ${method} ${path} 的响应不是合法 JSON：${errorMessage(error)}`);
    }
    if (status >= 400) {
      throw new AgentApiError(status, `daemon 拒绝了 ${method} ${path}：${(parsed as { error?: string } | undefined)?.error ?? `HTTP ${status}`}`);
    }
    return parsed as T;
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

  openEvents(onEvent: (event: BridgeEvent) => void, onProblem: (detail: string) => void): EventsHandle {
    let closed = false;
    let retryTimer: NodeJS.Timeout | null = null;
    let activeReq: ClientRequest | null = null;
    let activeRes: IncomingMessage | null = null;
    let firstOpen: ((opened: boolean) => void) | null = null;
    const opened = new Promise<boolean>((resolve) => { firstOpen = resolve; });
    const finishOpened = (value: boolean) => {
      firstOpen?.(value);
      firstOpen = null;
    };
    const open = () => {
      if (closed) return;
      let reconnecting = false;
      const req = httpRequest({ socketPath: this.socketPath, method: "GET", path: "/v1/bridge/events" }, (res) => {
        if (closed) {
          res.destroy();
          return;
        }
        activeRes = res;
        res.on("close", () => {
          if (activeRes === res) activeRes = null;
          scheduleReconnect();
        });
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          readResponseBody(res).then(
            (text) => { if (!closed) onProblem(`GET /v1/bridge/events 返回 ${status}：${text}`); },
            (error: Error) => { if (!closed) onProblem(`GET /v1/bridge/events 返回 ${status}：${error.message}`); },
          );
          return;
        }
        finishOpened(true);
        res.setEncoding("utf8");
        res.on("data", createLineReader((line) => { if (!closed) onEvent(JSON.parse(line) as BridgeEvent); }));
      });
      const scheduleReconnect = () => {
        if (closed || reconnecting) return;
        reconnecting = true;
        if (activeReq === req) activeReq = null;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          open();
        }, EVENTS_RETRY_MS);
      };
      activeReq = req;
      req.on("error", (error) => { if (!closed) onProblem(`GET /v1/bridge/events 失败：${error.message}`); });
      req.on("close", scheduleReconnect);
      req.end();
    };
    open();
    return {
      opened,
      stop: () => {
        if (closed) return;
        closed = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        activeRes?.destroy();
        activeRes = null;
        activeReq?.destroy();
        activeReq = null;
        finishOpened(false);
      },
    };
  }
}
