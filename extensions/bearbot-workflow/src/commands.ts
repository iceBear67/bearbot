import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { createLineReader } from "../../../packages/protocol/index.mjs";
import { readResponseBody, unixHttpRequest } from "../../shared/daemon-socket.ts";
import { errorMessage } from "../../shared/runtime-utils.ts";

export interface WorkflowDaemonCommand {
  commandId: string;
  action: "reply" | "cancel";
  workflowId: string;
  askId?: string;
  option?: string;
  answer?: string;
  note?: string;
  reason?: string;
  answeredBy?: string;
}

export interface WorkflowDaemonCommandResult {
  ok: boolean;
  status?: number;
  error?: string;
  data?: unknown;
}

const RECONNECT_DELAY_MS = 1000;
const WARN_THROTTLE_MS = 60_000;

/**
 * 订阅 daemon agent.sock 的 GET /v1/workflows/commands，并在处理后回调 POST /v1/workflows/commands/{id}/result。
 */
export class WorkflowCommandClient {
  private closed = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private activeReq: ClientRequest | null = null;
  private activeRes: IncomingMessage | null = null;
  private lastWarnAt = 0;

  constructor(
    private readonly socketPath: string,
    private readonly disabled: boolean,
    private readonly handler: (cmd: WorkflowDaemonCommand) => Promise<WorkflowDaemonCommandResult> | WorkflowDaemonCommandResult,
  ) {}

  start(): void {
    if (this.disabled || this.socketPath === "") return;
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.activeReq?.destroy();
    this.activeRes?.destroy();
    this.activeReq = null;
    this.activeRes = null;
  }

  private warn(detail: string): void {
    const now = Date.now();
    if (now - this.lastWarnAt < WARN_THROTTLE_MS) return;
    this.lastWarnAt = now;
    process.stderr.write(`bearbot-workflow：${detail}\n`);
  }

  private connect(): void {
    if (this.closed) return;
    let reconnecting = false;
    const scheduleReconnect = (): void => {
      if (this.closed || reconnecting) return;
      reconnecting = true;
      if (this.activeReq === req) this.activeReq = null;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, RECONNECT_DELAY_MS);
      this.retryTimer.unref?.();
    };

    const req = httpRequest({ socketPath: this.socketPath, method: "GET", path: "/v1/workflows/commands" }, (res) => {
      if (this.closed) {
        res.destroy();
        return;
      }
      this.activeRes = res;
      res.on("close", () => {
        if (this.activeRes === res) this.activeRes = null;
        scheduleReconnect();
      });
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        readResponseBody(res).then(
          (text) => { if (!this.closed) this.warn(`GET /v1/workflows/commands 返回 ${status}：${text.slice(0, 200)}`); },
          (err: Error) => { if (!this.closed) this.warn(`GET /v1/workflows/commands 返回 ${status}：${err.message}`); },
        );
        return;
      }
      res.setEncoding("utf8");
      res.on("data", createLineReader((line) => {
        if (this.closed) return;
        let cmd: WorkflowDaemonCommand;
        try {
          cmd = JSON.parse(line) as WorkflowDaemonCommand;
        } catch (err) {
          this.warn(`解析工作流控制命令失败：${errorMessage(err)}`);
          return;
        }
        if (!cmd || typeof cmd.commandId !== "string" || cmd.commandId === "") return;
        void this.dispatch(cmd);
      }));
    });
    this.activeReq = req;
    req.on("error", (err) => {
      if (!this.closed) this.warn(`GET /v1/workflows/commands 失败：${err.message}`);
      scheduleReconnect();
    });
    req.end();
  }

  private async dispatch(cmd: WorkflowDaemonCommand): Promise<void> {
    let result: WorkflowDaemonCommandResult;
    try {
      result = await this.handler(cmd);
    } catch (err) {
      result = { ok: false, status: 400, error: errorMessage(err) };
    }
    try {
      await unixHttpRequest({
        socketPath: this.socketPath,
        method: "POST",
        path: `/v1/workflows/commands/${encodeURIComponent(cmd.commandId)}/result`,
        body: result,
        timeoutMs: 5000,
      });
    } catch (err) {
      this.warn(`回传工作流控制命令结果失败（${cmd.commandId}）：${errorMessage(err)}`);
    }
  }
}
