import type { ClassifierVerdict } from "../../shared/classifier-bridge.ts";
import {
  AcpClient,
  acpStopReasonError,
  redactSecrets,
  resolveAcpSessionCwd,
  type AcpMcpServerDeclaration,
} from "./acp.ts";
import { ATTACHED_FILES_ENV } from "./attached-files.ts";
import { AcpHostToolset, createAcpHostTools } from "./acp-tools.ts";
import {
  RESULT_MAX_CHARS,
  summarizeArgs,
  ThrottledStreamEmitter,
  truncateText,
  type SubagentBackend,
  type SubagentBackendContext,
  type SubagentBackendHandle,
} from "./backend.ts";
import { buildAcpFreshResumePrompt } from "./resume.ts";

function acpContentText(content: unknown): string {
  if (typeof content === "object" && content !== null) {
    const block = content as { type?: unknown; text?: unknown };
    if (block.type === "text" && typeof block.text === "string") return block.text;
    if (block.type === "resource_link" && typeof (content as { uri?: unknown }).uri === "string") {
      return `[resource] ${(content as { uri: string }).uri}`;
    }
  }
  if (Array.isArray(content)) {
    return content.map((item) => acpContentText(item)).join("");
  }
  return "";
}

function summarizeAcpToolUpdate(update: Record<string, unknown>): string {
  const rawOutput = update.rawOutput;
  if (rawOutput !== undefined && rawOutput !== null) {
    try { return truncateText(typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput), RESULT_MAX_CHARS); } catch { /* ignore */ }
  }
  const content = update.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      if (record.type === "content" && record.content !== undefined) {
        const text = acpContentText(record.content);
        if (text !== "") parts.push(text);
      } else if (record.type === "diff" && typeof record.path === "string") {
        parts.push(`diff: ${record.path}`);
      } else if (record.type === "terminal" && typeof record.terminalId === "string") {
        parts.push(`terminal: ${record.terminalId}`);
      } else {
        const text = acpContentText(item);
        if (text !== "") parts.push(text);
      }
    }
    if (parts.length > 0) return truncateText(parts.join("\n"), RESULT_MAX_CHARS);
  }
  return "";
}

function buildSteerPrompt(runId: string, agent: string, messages: string[]): string {
  return [
    `<subagent-steer run-id="${runId}" agent="${agent}">`,
    messages.join("\n\n"),
    "</subagent-steer>",
    "",
    "这是主会话在任务执行过程中发来的实时指示。请基于已有工作与上下文按此调整并继续完成任务。",
  ].join("\n");
}

/** 本地外部 ACP agent 执行后端。 */
export const acpSubagentBackend: SubagentBackend = {
  start(hostToolNames: string[], ctx: SubagentBackendContext): SubagentBackendHandle {
    const def = ctx.def;
    const acpConfig = def.acp;
    let client: AcpClient | null = null;
    let toolset: AcpHostToolset | null = null;
    let acpSessionId: string | null = ctx.resumeRecord?.acpSessionId ?? null;
    let redactionEnv: Record<string, string> = { ...(acpConfig?.env ?? {}) };
    const attachedEnv: Record<string, string> = ctx.attachedFiles.length > 0
      ? { [ATTACHED_FILES_ENV]: ctx.attachedFiles.join(",") }
      : {};
    let promptActive = false;
    let steeringTurn = false;
    const pendingSteers: string[] = [];

    const redact = (text: string): string => redactSecrets(text, redactionEnv);
    const stream = new ThrottledStreamEmitter(
      (kind, text) => ctx.emit(kind, { text }),
      redact,
    );

    const interruptForSteer = (): void => {
      if (promptActive && !steeringTurn && client && acpSessionId && !ctx.isStopping()) {
        steeringTurn = true;
        try { client.cancel(acpSessionId); } catch { /* ignore */ }
      }
    };

    const done = (async (): Promise<{ summary: string }> => {
      if (!acpConfig) {
        throw new Error("ACP 定义缺少 command/args 等启动配置");
      }
      let finalText = "";
      let messageText = "";
      let segmentText = "";
      let thinkingText = "";
      let currentMessageId: string | null = null;
      const toolNames = new Map<string, string>();
      const endedTools = new Set<string>();

      const endStreamSegment = (): void => {
        stream.flush();
        segmentText = "";
        thinkingText = "";
      };
      const beginNewMessage = (): void => {
        stream.resetBuffers();
        if (messageText.trim() !== "") finalText = redact(messageText.trim());
        messageText = "";
        segmentText = "";
        thinkingText = "";
        ctx.addTurn();
      };
      const recordToolEnd = (toolCallId: string, update: Record<string, unknown>): void => {
        if (toolCallId === "" || endedTools.has(toolCallId)) return;
        endedTools.add(toolCallId);
        const toolName = toolNames.get(toolCallId)
          ?? (typeof update.name === "string" && update.name !== "" ? update.name : null)
          ?? (typeof update.title === "string" && update.title !== "" ? update.title : null)
          ?? toolCallId;
        const status = typeof update.status === "string" ? update.status : "";
        endStreamSegment();
        ctx.emit("tool_end", {
          toolCallId,
          toolName: redact(toolName || toolCallId),
          resultPreview: redact(summarizeAcpToolUpdate(update)),
          isError: status === "failed" || status === "cancelled",
        });
      };

      const onUpdate = (update: Record<string, unknown>, replaying: boolean): void => {
        if (replaying) return;
        const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
        if (kind === "agent_thought_chunk") {
          const chunk = acpContentText(update.content);
          if (chunk !== "") {
            if (segmentText !== "") endStreamSegment();
            thinkingText += chunk;
            stream.thinking(thinkingText);
          }
          return;
        }
        if (kind === "agent_message_chunk") {
          const messageId = typeof update.messageId === "string" ? update.messageId : null;
          if (currentMessageId === null || (messageId !== null && messageId !== currentMessageId)) {
            beginNewMessage();
            currentMessageId = messageId ?? `message-${Math.random().toString(36).slice(2, 8)}`;
          } else if (thinkingText !== "") {
            endStreamSegment();
          }
          const chunk = acpContentText(update.content);
          if (chunk !== "") {
            messageText += chunk;
            segmentText += chunk;
            stream.text(segmentText);
          }
          return;
        }
        if (kind === "tool_call") {
          const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
          if (toolCallId === "") return;
          const toolName = typeof update.name === "string" && update.name !== ""
            ? update.name
            : typeof update.title === "string" && update.title !== ""
              ? update.title
              : typeof update.kind === "string" && update.kind !== "" ? update.kind : toolCallId;
          toolNames.set(toolCallId, toolName);
          ctx.addToolCall();
          endStreamSegment();
          ctx.emit("tool_start", {
            toolCallId,
            toolName: redact(toolName),
            argsSummary: redact(summarizeArgs(update.rawInput)),
          });
          const status = typeof update.status === "string" ? update.status : "";
          if (status === "completed" || status === "failed" || status === "cancelled") recordToolEnd(toolCallId, update);
          return;
        }
        if (kind === "tool_call_update") {
          const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
          if (toolCallId === "") return;
          if (typeof update.name === "string" && update.name !== "" && !toolNames.has(toolCallId)) toolNames.set(toolCallId, update.name);
          const status = typeof update.status === "string" ? update.status : "";
          if (status === "completed" || status === "failed" || status === "cancelled") recordToolEnd(toolCallId, update);
        }
      };

      try {
        const sessionCwd = resolveAcpSessionCwd(acpConfig.cwd, ctx.deps.cwd);
        let beforeHostToolCall:
          | ((toolName: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ block?: boolean; reason?: string } | undefined>)
          | undefined;
        if (ctx.role === "member" && ctx.deps.classifier) {
          const classifier = ctx.deps.classifier;
          const parentToolInfoByName = new Map((ctx.deps.parentToolInfos ?? []).map((t) => [t.name, t]));
          const cache = new Map<string, Promise<ClassifierVerdict>>();
          const rulesWarned = { value: false };
          beforeHostToolCall = (toolName, args, signal) =>
            classifier.api.checkSubagentToolCall({
              runId: ctx.runId,
              agent: def.name,
              task: ctx.task,
              context: classifier.context,
              toolName,
              input: args,
              cwd: sessionCwd,
              tool: parentToolInfoByName.get(toolName),
              nested: false,
              modelRegistry: ctx.deps.modelRegistry,
              signal: AbortSignal.any([signal, ctx.signal]),
              cache,
              rulesWarned,
            });
        }
        const hostTools = createAcpHostTools(def, ctx.deps.parentTools, hostToolNames, {
          contactSupervisor: ctx.deps.contactSupervisor
            ? (message) => ctx.deps.contactSupervisor!(redact(message), { runId: ctx.runId, agent: def.name, origin: ctx.origin })
            : undefined,
          ...(beforeHostToolCall ? { beforeHostToolCall } : {}),
        });
        toolset = new AcpHostToolset(hostTools, ctx.runId);
        await toolset.start();
        redactionEnv = { ...acpConfig.env, BEARBOT_ACP_MCP_TOKEN: toolset.authToken };
        client = await AcpClient.connect({
          command: acpConfig.command,
          args: acpConfig.args,
          cwd: sessionCwd,
          env: { ...acpConfig.env, ...attachedEnv },
          definitionEnv: redactionEnv,
          onUpdate,
        });
        if (ctx.signal.aborted) {
          throw new Error(ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "子代理已中止");
        }
        const capabilities = await client.initialize(undefined, ctx.signal);
        const supportsHttpMcp = capabilities.agentCapabilities?.mcpCapabilities?.http === true;
        const mcpServers: AcpMcpServerDeclaration[] = toolset.mcpServers({
          supportsHttp: supportsHttpMcp,
        });
        const systemPromptCap = capabilities.agentCapabilities?.sessionCapabilities?.systemPrompt;
        let systemPromptDecl: Record<string, unknown> | undefined;
        if (systemPromptCap && def.systemPrompt.trim() !== "") {
          const mode = def.systemPromptMode === "replace" && systemPromptCap.mode?.override ? "override" : "append";
          systemPromptDecl = { mode, content: [{ type: "text", text: def.systemPrompt }] };
        }
        const sessionParams = {
          cwd: sessionCwd,
          mcpServers,
          ...(systemPromptDecl ? { systemPrompt: systemPromptDecl } : {}),
        };
        let promptText = ctx.promptText;
        if (ctx.resumeRecord) {
          const record = ctx.resumeRecord;
          const canResume = Boolean(capabilities.agentCapabilities?.sessionCapabilities?.resume);
          const canLoad = capabilities.agentCapabilities?.loadSession === true;
          let resumeError: string | null = null;
          let resumed = false;
          if (record.acpSessionId && canResume) {
            try {
              await client.resumeSession({ sessionId: record.acpSessionId, ...sessionParams }, undefined, ctx.signal);
              acpSessionId = record.acpSessionId;
              resumed = true;
            } catch (error) {
              if (ctx.signal.aborted) throw error;
              resumeError = redact(error instanceof Error ? error.message : String(error));
            }
          }
          if (!resumed && record.acpSessionId && canLoad) {
            try {
              await client.loadSession({ sessionId: record.acpSessionId, ...sessionParams }, undefined, ctx.signal);
              acpSessionId = record.acpSessionId;
              resumed = true;
            } catch (error) {
              if (ctx.signal.aborted) throw error;
              const message = redact(error instanceof Error ? error.message : String(error));
              resumeError = resumeError === null ? message : `${resumeError}; ${message}`;
            }
          }
          if (!resumed) {
            acpSessionId = await client.newSession(sessionParams, undefined, ctx.signal);
            promptText = buildAcpFreshResumePrompt(record, ctx.resumeInstruction ?? undefined, resumeError ?? undefined);
          }
        } else {
          acpSessionId = await client.newSession(sessionParams, undefined, ctx.signal);
        }
        const activeSessionId = acpSessionId!;
        ctx.setAcpSessionId(activeSessionId);
        ctx.persistRunning();
        if (!systemPromptDecl && def.systemPrompt.trim() !== "") {
          promptText = `<subagent-system-prompt>\n${def.systemPrompt.trim()}\n</subagent-system-prompt>\n\n${promptText}`;
        }
        if (ctx.signal.aborted) {
          throw new Error(ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "子代理已中止");
        }

        // 支持宿主 → 远程 ACP agent 的实时 steer：当 steer 到达时取消当前 prompt 轮次，
        // 若不是用户停止/超时，则在同一会话里带上 <subagent-steer> 立即发起下一轮 prompt。
        let nextPrompt = promptText;
        for (;;) {
          steeringTurn = false;
          promptActive = true;
          let result: { stopReason: string };
          try {
            result = await client.prompt(activeSessionId, nextPrompt, ctx.signal);
          } finally {
            promptActive = false;
          }
          if (ctx.isStopping()) {
            throw new Error(ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "子代理已中止");
          }
          if ((steeringTurn || result.stopReason === "cancelled") && pendingSteers.length > 0) {
            const steers = pendingSteers.splice(0);
            nextPrompt = buildSteerPrompt(ctx.runId, def.name, steers);
            continue;
          }
          if (result.stopReason === "cancelled") throw new Error("ACP 会话被取消");
          const stopError = acpStopReasonError(result.stopReason, redactionEnv);
          if (stopError) throw new Error(stopError);
          if (pendingSteers.length > 0) {
            const steers = pendingSteers.splice(0);
            nextPrompt = buildSteerPrompt(ctx.runId, def.name, steers);
            continue;
          }
          break;
        }
        if (messageText.trim() !== "") finalText = redact(messageText.trim());
        if (finalText === "") throw new Error("ACP agent 结束时没有文字结果");
        stream.flush();
        return { summary: finalText };
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error));
        throw new Error(message);
      } finally {
        stream.clear();
        promptActive = false;
        if (toolset) {
          try { await toolset.stop(); } catch { /* ignore */ }
          toolset = null;
        }
        if (client) {
          client.dispose();
          client = null;
        }
      }
    })();

    return {
      done,
      async steer(message: string): Promise<void> {
        const text = message.trim();
        if (text === "") throw new Error("steer message 不能为空");
        pendingSteers.push(text);
        interruptForSteer();
      },
      cancel(): void {
        if (client && acpSessionId) {
          try { client.cancel(acpSessionId); } catch { /* ignore */ }
        }
      },
      dispose(): void {
        stream.clear();
        if (toolset) {
          void toolset.stop().catch(() => {});
          toolset = null;
        }
        if (client) {
          client.dispose();
          client = null;
        }
      },
    };
  },
};
