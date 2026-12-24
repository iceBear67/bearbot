import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateTail,
  type AgentToolResult,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { useBearbot } from "../../sdk/index.ts";

const EXTENSION_NAME = "bearbot-task-monitor";
const MAX_CAPTURED_BYTES = 256 * 1024;
const MAX_FINISHED_TASKS = 50;
const KILL_GRACE_MS = 5000;
const WAKE_OUTPUT_MAX_BYTES = 4096;
const WAKE_OUTPUT_MAX_LINES = 80;

export type TaskStatus = "running" | "completed" | "failed" | "timed_out" | "killed";

type WakeRole = "admin" | "member";

interface StreamBuffer {
  chunks: Buffer[];
  bytes: number;
  totalBytes: number;
  truncated: boolean;
}

function createStreamBuffer(): StreamBuffer {
  return { chunks: [], bytes: 0, totalBytes: 0, truncated: false };
}

function appendStreamBuffer(buf: StreamBuffer, chunk: Buffer): void {
  buf.totalBytes += chunk.length;
  if (chunk.length === 0) return;
  if (chunk.length >= MAX_CAPTURED_BYTES) {
    buf.chunks = [chunk.subarray(chunk.length - MAX_CAPTURED_BYTES)];
    buf.bytes = MAX_CAPTURED_BYTES;
    buf.truncated = true;
    return;
  }
  buf.chunks.push(chunk);
  buf.bytes += chunk.length;
  while (buf.bytes > MAX_CAPTURED_BYTES && buf.chunks.length > 0) {
    const excess = buf.bytes - MAX_CAPTURED_BYTES;
    const head = buf.chunks[0];
    if (head.length <= excess) {
      buf.chunks.shift();
      buf.bytes -= head.length;
    } else {
      buf.chunks[0] = head.subarray(excess);
      buf.bytes -= excess;
    }
    buf.truncated = true;
  }
}

function readStreamBuffer(buf: StreamBuffer): string {
  if (buf.chunks.length === 0) return "";
  return Buffer.concat(buf.chunks).toString("utf8");
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${minutes}m${rem}s`;
}

function textResult(text: string, details: unknown = undefined): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

interface TaskRecord {
  id: string;
  label: string;
  command: string;
  cwd: string;
  origin?: string;
  role: WakeRole;
  pid?: number;
  status: TaskStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  errorMessage?: string;
  startedAt: number;
  finishedAt?: number;
  stdout: StreamBuffer;
  stderr: StreamBuffer;
  child?: ChildProcess;
  timeoutTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  killRequested: boolean;
  timedOut: boolean;
  settled: boolean;
}

function formatOutputSnippet(text: string, maxBytes: number, maxLines: number): string {
  if (!text) return "";
  const result = truncateTail(text, { maxBytes, maxLines });
  if (!result.truncated) return result.content;
  return `…（已省略前部内容，仅显示末尾）\n${result.content}`;
}

export function formatWakeMessage(task: TaskRecord): string {
  const durationMs = (task.finishedAt ?? Date.now()) - task.startedAt;
  const lines: string[] = [
    `后台任务已结束：${task.id}${task.label ? `（${task.label}）` : ""}`,
    `状态：${task.status}`,
    `命令：${task.command}`,
    `工作目录：${task.cwd}`,
    `耗时：${formatDuration(durationMs)}`,
  ];
  if (task.exitCode !== null) lines.push(`退出码：${task.exitCode}`);
  if (task.signal !== null) lines.push(`终止信号：${task.signal}`);
  if (task.errorMessage) lines.push(`错误：${task.errorMessage}`);

  const stdoutText = readStreamBuffer(task.stdout);
  const stderrText = readStreamBuffer(task.stderr);
  if (stdoutText) {
    lines.push("stdout（末尾）：");
    lines.push(formatOutputSnippet(stdoutText, WAKE_OUTPUT_MAX_BYTES, WAKE_OUTPUT_MAX_LINES));
  }
  if (stderrText) {
    lines.push("stderr（末尾）：");
    lines.push(formatOutputSnippet(stderrText, WAKE_OUTPUT_MAX_BYTES, WAKE_OUTPUT_MAX_LINES));
  }
  if (task.stdout.truncated || task.stderr.truncated) {
    lines.push("部分输出已超过缓冲区上限被丢弃，如需查看当前保留的内容可调用 task_output。");
  }
  return lines.join("\n");
}

function formatTaskSummary(task: TaskRecord): string {
  const durationMs = (task.finishedAt ?? Date.now()) - task.startedAt;
  const parts = [
    `${task.id} [${task.status}]`,
    task.label ? `label=${task.label}` : "",
    task.pid !== undefined ? `pid=${task.pid}` : "",
    task.exitCode !== null ? `exit=${task.exitCode}` : "",
    task.signal !== null ? `signal=${task.signal}` : "",
    `duration=${formatDuration(durationMs)}`,
    `cwd=${task.cwd}`,
    `cmd=${JSON.stringify(task.command)}`,
  ].filter(Boolean);
  return parts.join(" ");
}

export default function bearbotTaskMonitor(pi: ExtensionAPI): void {
  const bearbot = useBearbot(pi, { name: EXTENSION_NAME });
  const tasks = new Map<string, TaskRecord>();
  const finishedOrder: string[] = [];
  let nextSeq = 1;
  let currentOrigin: string | undefined;
  let currentWakeRole: WakeRole = "member";
  let shuttingDown = false;

  bearbot.onTurnStart((turn) => {
    currentOrigin = turn.origin !== "" ? turn.origin : undefined;
    currentWakeRole = turn.role === "admin" ? "admin" : "member";
  });

  bearbot.onTurnEnd(() => {
    currentOrigin = undefined;
    currentWakeRole = "member";
  });

  function clearTaskTimers(task: TaskRecord): void {
    if (task.timeoutTimer) {
      clearTimeout(task.timeoutTimer);
      task.timeoutTimer = undefined;
    }
    if (task.killTimer) {
      clearTimeout(task.killTimer);
      task.killTimer = undefined;
    }
  }

  function evictFinished(): void {
    while (finishedOrder.length > MAX_FINISHED_TASKS) {
      const oldest = finishedOrder.shift();
      if (oldest !== undefined) tasks.delete(oldest);
    }
  }

  function requestTerminate(task: TaskRecord): void {
    signalProcessGroup(task.pid, "SIGTERM");
    if (task.killTimer) return;
    task.killTimer = setTimeout(() => {
      task.killTimer = undefined;
      if (!task.settled) {
        signalProcessGroup(task.pid, "SIGKILL");
      }
    }, KILL_GRACE_MS);
    task.killTimer.unref();
  }

  function settleTask(
    task: TaskRecord,
    outcome: { exitCode: number | null; signal: NodeJS.Signals | null; errorMessage?: string },
  ): void {
    if (task.settled) return;
    task.settled = true;
    clearTaskTimers(task);
    task.child = undefined;
    task.exitCode = outcome.exitCode;
    task.signal = outcome.signal;
    task.errorMessage = outcome.errorMessage;
    task.finishedAt = Date.now();

    if (task.timedOut) {
      task.status = "timed_out";
    } else if (task.killRequested) {
      task.status = "killed";
    } else if (outcome.errorMessage || outcome.exitCode !== 0) {
      task.status = "failed";
    } else {
      task.status = "completed";
    }

    finishedOrder.push(task.id);
    evictFinished();

    if (shuttingDown || task.killRequested || bearbot.trial) return;

    const message = formatWakeMessage(task);
    bearbot
      .prompt({
        text: message,
        role: task.role,
        ...(task.origin !== undefined ? { origin: task.origin } : {}),
      })
      .catch((error: unknown) => {
        bearbot.diagnostic({
          level: "error",
          message: `后台任务 ${task.id} 结束后唤醒 agent 失败`,
          detail: error instanceof Error ? error.stack ?? error.message : String(error),
        });
      });
  }

  pi.on("session_start", () => {
    shuttingDown = false;
  });

  pi.on("session_shutdown", () => {
    shuttingDown = true;
    for (const task of tasks.values()) {
      clearTaskTimers(task);
      if (!task.settled) {
        signalProcessGroup(task.pid, "SIGTERM");
      }
    }
  });

  pi.registerTool({
    name: "task_run",
    label: "后台任务启动",
    description:
      "在后台启动一个 shell 命令（通过 bash -c 执行）并立即返回任务 ID。命令结束或超时后，会以发起任务时的回合角色发消息唤醒 agent（admin 回合发起的以 admin 继续，其他或无活动回合回落到 member）并附带状态与末尾输出。任务记录保存在 agent 进程内存中；调用 bearbot_apply 或任何导致 agent 进程重启（session_shutdown）的操作都会向全部运行中的 task_run 任务进程组发送 SIGTERM、丢弃任务记录并取消唤醒通知。可通过 task_list、task_output、task_kill 查看或终止任务。",
    promptSnippet: "在后台运行 shell 命令并在结束时唤醒 agent",
    promptGuidelines: [
      "构建、测试、下载或耗时脚本等最终会退出的耗时命令优先使用 task_run 放到后台运行，避免在 bash 中长时间阻塞当前回合。",
      "task_run 会立即返回任务 ID，命令结束或超时后会自动唤醒 agent 并附带状态与末尾输出；唤醒回合继承发起任务时的角色（admin 回合发起的以 admin 继续，其余回落到 member）；不要用 bash sleep、task_list、task_output 或 tmux 循环轮询等待结果。",
      "task_run 依赖当前 agent 进程存活：调用 bearbot_apply 或重启 agent 进程（session_shutdown）会向所有未结束的 task_run 任务进程组发送 SIGTERM、丢弃内存中的任务记录且不再发送唤醒通知。预计需要跨越重启继续运行的命令请使用 tmux。",
      "只在需要中途查看输出、检查状态或手动取消时调用 task_output、task_list 或 task_kill；常驻服务进程或交互式终端任务再使用 tmux。",
    ],
    parameters: Type.Object({
      command: Type.String({ minLength: 1, description: "要在后台运行的 shell 命令（通过 bash -c 执行）" }),
      cwd: Type.Optional(Type.String({ description: "工作目录，默认为工作区目录；相对路径按工作区目录解析" })),
      timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, description: "超时时间（秒）；超时后终止该任务进程组并唤醒 agent" })),
      label: Type.Optional(Type.String({ description: "任务标签或简短说明" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_toolCallId, params) {
      if (bearbot.trial) {
        throw new Error("试运行中不能启动后台任务");
      }
      const workspaceDir = bearbot.workspace.dir;
      const cwd =
        params.cwd === undefined || params.cwd === ""
          ? workspaceDir
          : isAbsolute(params.cwd)
            ? params.cwd
            : resolve(workspaceDir, params.cwd);

      const id = `task-${nextSeq++}`;
      const task: TaskRecord = {
        id,
        label: params.label?.trim() ?? "",
        command: params.command,
        cwd,
        origin: currentOrigin,
        role: currentWakeRole,
        status: "running",
        exitCode: null,
        signal: null,
        startedAt: Date.now(),
        stdout: createStreamBuffer(),
        stderr: createStreamBuffer(),
        killRequested: false,
        timedOut: false,
        settled: false,
      };
      tasks.set(id, task);

      let child: ChildProcess;
      try {
        child = spawn("bash", ["-c", params.command], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        settleTask(task, { exitCode: null, signal: null, errorMessage: message });
        throw new Error(`启动后台任务失败：${message}`);
      }

      task.child = child;
      task.pid = child.pid;

      child.stdout?.on("data", (chunk: Buffer) => {
        appendStreamBuffer(task.stdout, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        appendStreamBuffer(task.stderr, chunk);
      });

      child.on("error", (error: Error) => {
        settleTask(task, { exitCode: null, signal: null, errorMessage: error.message });
      });

      child.on("close", (code, signal) => {
        settleTask(task, { exitCode: code, signal });
      });

      if (params.timeout_seconds !== undefined) {
        task.timeoutTimer = setTimeout(() => {
          task.timeoutTimer = undefined;
          if (task.settled) return;
          task.timedOut = true;
          requestTerminate(task);
        }, params.timeout_seconds * 1000);
        task.timeoutTimer.unref();
      }

      const lines = [
        `已启动后台任务：${task.id}`,
        ...(task.label ? [`标签：${task.label}`] : []),
        ...(task.pid !== undefined ? [`PID：${task.pid}`] : []),
        `工作目录：${task.cwd}`,
        `命令：${task.command}`,
        ...(params.timeout_seconds !== undefined ? [`超时：${params.timeout_seconds}s`] : []),
        "任务正在后台运行，结束或超时后会自动唤醒通知；当前回合不需要轮询等待。",
      ];
      return textResult(lines.join("\n"), {
        id: task.id,
        pid: task.pid,
        cwd: task.cwd,
        status: task.status,
      });
    },
  });

  pi.registerTool({
    name: "task_list",
    label: "后台任务列表",
    description: "列出当前运行中及近期已结束的后台任务（最多保留 50 个已结束任务）。",
    promptSnippet: "查看后台任务列表与状态",
    parameters: Type.Object({
      status: Type.Optional(
        StringEnum(["all", "running", "completed", "failed", "timed_out", "killed"] as const, {
          description: "按状态筛选，默认为 all",
        }),
      ),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params) {
      const filter = params.status ?? "all";
      const list = [...tasks.values()].filter((t) => filter === "all" || t.status === filter);
      if (list.length === 0) {
        return textResult(filter === "all" ? "当前没有后台任务。" : `当前没有状态为 ${filter} 的后台任务。`, { tasks: [] });
      }
      return textResult(
        list.map(formatTaskSummary).join("\n"),
        {
          tasks: list.map((t) => ({
            id: t.id,
            label: t.label,
            status: t.status,
            pid: t.pid,
            exitCode: t.exitCode,
            signal: t.signal,
            cwd: t.cwd,
            startedAt: t.startedAt,
            finishedAt: t.finishedAt,
          })),
        },
      );
    },
  });

  pi.registerTool({
    name: "task_output",
    label: "后台任务输出",
    description: "查看指定后台任务的当前状态以及缓存的 stdout/stderr 末尾输出。每个输出流最多保留最近 256KB。",
    promptSnippet: "查看后台任务的输出内容",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "任务 ID" }),
      stream: Type.Optional(
        StringEnum(["both", "stdout", "stderr"] as const, {
          description: "要查看的输出流，默认为 both",
        }),
      ),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params) {
      const task = tasks.get(params.id);
      if (!task) {
        throw new Error(`找不到后台任务：${params.id}`);
      }
      const stream = params.stream ?? "both";
      const sections: string[] = [formatTaskSummary(task)];

      if (stream === "both" || stream === "stdout") {
        const out = readStreamBuffer(task.stdout);
        sections.push(
          `--- stdout${task.stdout.truncated ? `（已截断，总计 ${task.stdout.totalBytes} 字节）` : ""} ---`,
          out ? formatOutputSnippet(out, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES) : "（空）",
        );
      }
      if (stream === "both" || stream === "stderr") {
        const err = readStreamBuffer(task.stderr);
        sections.push(
          `--- stderr${task.stderr.truncated ? `（已截断，总计 ${task.stderr.totalBytes} 字节）` : ""} ---`,
          err ? formatOutputSnippet(err, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES) : "（空）",
        );
      }
      return textResult(sections.join("\n"), {
        id: task.id,
        status: task.status,
        exitCode: task.exitCode,
        signal: task.signal,
      });
    },
  });

  pi.registerTool({
    name: "task_kill",
    label: "终止后台任务",
    description: "向正在运行的后台任务进程组发送 SIGTERM；若 5 秒后仍未退出则发送 SIGKILL。通过此工具终止的任务不会再发消息唤醒 agent。",
    promptSnippet: "终止正在运行的后台任务",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "要终止的任务 ID" }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async execute(_toolCallId, params) {
      const task = tasks.get(params.id);
      if (!task) {
        throw new Error(`找不到后台任务：${params.id}`);
      }
      if (task.settled) {
        return textResult(`任务 ${task.id} 已经结束（状态：${task.status}）。`, {
          id: task.id,
          status: task.status,
        });
      }
      task.killRequested = true;
      requestTerminate(task);
      return textResult(`已向任务 ${task.id}（PID ${task.pid ?? "未知"}）发送终止信号。`, {
        id: task.id,
        pid: task.pid,
        status: task.status,
      });
    },
  });
}
