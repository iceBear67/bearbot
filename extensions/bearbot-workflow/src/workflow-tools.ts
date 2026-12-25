import { Type } from "typebox";
import type { SubagentInjectedTool } from "../../shared/subagent-bridge.ts";
import { errorMessage } from "../../shared/runtime-utils.ts";
import type { WorkflowMemoryStore } from "./memory.ts";

export const WORKFLOW_ABORT_TOOL = "workflow_abort";
export const WORKFLOW_MEMORY_READ_TOOL = "workflow_memory_read";
export const WORKFLOW_MEMORY_WRITE_TOOL = "workflow_memory_write";

const MAX_ABORT_REASON_CHARS = 2000;
const MAX_ABORT_DETAILS_CHARS = 16_000;

export interface WorkflowAbortRequest {
  runId: string;
  agent: string;
  phase: string;
  reason: string;
  details?: string;
}

const truncate = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;

const okText = (text: string) => ({ content: [{ type: "text" as const, text }] });
const errText = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

export function createWorkflowSubagentTools(options: {
  phase: string;
  memoryStore: WorkflowMemoryStore;
  onAbort: (request: WorkflowAbortRequest) => { alreadyStopping: boolean };
}): SubagentInjectedTool[] {
  const { phase, memoryStore, onAbort } = options;

  const abortTool: SubagentInjectedTool = {
    name: WORKFLOW_ABORT_TOOL,
    label: "中止当前工作流",
    description: "当遇到无法自行解决的阻塞性异常、前提矛盾、严重错误或需要主管介入决策时，立即中止整个当前工作流并停止同工作流的其他子代理，同时将异常原因与详情反馈给主管。仅在确实需要中断整个工作流时调用；一般可局部处理的错误请直接返回结果。",
    promptSnippet: "遇到无法恢复的阻塞性异常时中止整个当前工作流并向主管反馈（workflow_abort）",
    parameters: Type.Object({
      reason: Type.String({ minLength: 1, description: "中止当前工作流的简明原因" }),
      details: Type.Optional(Type.String({ description: "可选：详细诊断、已尝试步骤或建议主管采取的下一步操作" })),
    }),
    async execute(args, _signal, meta) {
      const rawReason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (rawReason === "") return errText("workflow_abort 需要非空 reason");
      const rawDetails = typeof args.details === "string" ? args.details.trim() : "";
      const outcome = onAbort({
        runId: meta.runId,
        agent: meta.agent,
        phase: meta.phase || phase,
        reason: truncate(rawReason, MAX_ABORT_REASON_CHARS),
        ...(rawDetails === "" ? {} : { details: truncate(rawDetails, MAX_ABORT_DETAILS_CHARS) }),
      });
      return okText(
        outcome.alreadyStopping
          ? "当前工作流已处于中止流程中。"
          : "已中止当前工作流并将异常情况反馈给主管。",
      );
    },
  };

  const memoryReadTool: SubagentInjectedTool = {
    name: WORKFLOW_MEMORY_READ_TOOL,
    label: "读取工作流共享记忆",
    description: `读取当前工作流绑定给本子代理的共享记忆存储（${memoryStore.name}）中的全部文本内容，了解其他子代理已做过的决策、发现与失败尝试。`,
    promptSnippet: `读取工作流共享记忆存储「${memoryStore.name}」（workflow_memory_read）`,
    parameters: Type.Object({}),
    async execute() {
      const content = memoryStore.read();
      if (content === "") {
        return okText(`共享记忆存储（${memoryStore.name}）当前为空。`);
      }
      return okText(`# 共享记忆（${memoryStore.name}）\n\n${content}`);
    },
  };

  const memoryWriteTool: SubagentInjectedTool = {
    name: WORKFLOW_MEMORY_WRITE_TOOL,
    label: "写入工作流共享记忆",
    description: `向当前工作流绑定给本子代理的共享记忆存储（${memoryStore.name}）追加或替换文本。默认采用 append 模式自动附带时间与代理标识，避免覆盖其他子代理记录；mode 设为 replace 时整篇替换（传空字符串可清空）。`,
    promptSnippet: `写入或追加工作流共享记忆存储「${memoryStore.name}」（workflow_memory_write）`,
    parameters: Type.Object({
      content: Type.String({ description: "要写入共享记忆的文本内容（mode 为 replace 且为空字符串时清空）" }),
      mode: Type.Optional(Type.Union([Type.Literal("append"), Type.Literal("replace")], {
        description: "写入模式：append（默认，追加记录）或 replace（整篇替换）",
      })),
    }),
    async execute(args, _signal, meta) {
      if (typeof args.content !== "string") return errText("workflow_memory_write 需要字符串 content");
      const mode = args.mode === undefined ? "append" : args.mode;
      if (mode !== "append" && mode !== "replace") return errText("mode 必须是 append 或 replace");
      try {
        const updated = mode === "append"
          ? memoryStore.append(args.content, { runId: meta.runId, agent: meta.agent, phase: meta.phase || phase })
          : memoryStore.write(args.content);
        const bytes = Buffer.byteLength(updated, "utf8");
        return okText(`已按 ${mode} 模式更新共享记忆存储（${memoryStore.name}），当前大小 ${bytes} 字节。`);
      } catch (error) {
        return errText(`写入共享记忆失败：${errorMessage(error)}`);
      }
    },
  };

  return [abortTool, memoryReadTool, memoryWriteTool];
}

export function buildWorkflowContextAppendix(options: {
  workflowId: string;
  phase: string;
  memoryStore: WorkflowMemoryStore;
}): string {
  const { workflowId, phase, memoryStore } = options;
  const bytes = Buffer.byteLength(memoryStore.read(), "utf8");
  const statusHint = bytes > 0 ? `已有 ${bytes} 字节记录` : "当前为空";
  return [
    `<workflow-context workflow-id="${workflowId}" phase="${phase}" memory-store="${memoryStore.name}" memory-bytes="${bytes}">`,
    `你正在多阶段工作流中执行子任务，当前绑定的共享记忆存储为「${memoryStore.name}」（${statusHint}）：`,
    "- 开始重要修改或排查前，请先调用 workflow_memory_read 查看其他子代理已经做过的决定、结论与失败尝试，避免重复无效方案或陷入循环。",
    "- 得出关键决策、定位结论或发现走不通的方向时，请调用 workflow_memory_write（默认 append 模式）记录到共享记忆供同存储下的其他子代理参考。",
    "- 若遇到无法自行解决的阻塞性异常、前提矛盾或必须由主管介入的严重错误，请调用 workflow_abort（提供 reason 与可选 details）立即中止整个工作流并向主管反馈。",
    "</workflow-context>",
  ].join("\n");
}
