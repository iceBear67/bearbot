import { errorMessage } from "../../shared/runtime-utils.ts";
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
  createSubagentClassifierCheck,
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
  if (Array.isArray(content)) return content.map(acpContentText).join("");
  if (typeof content !== "object" || content === null) return "";
  const block = content as { type?: unknown; text?: unknown; uri?: unknown };
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (block.type === "resource_link" && typeof block.uri === "string") return `[resource] ${block.uri}`;
  return "";
}

function summarizeAcpToolUpdate(update: Record<string, unknown>): string {
  const rawOutput = update.rawOutput;
  if (rawOutput !== undefined && rawOutput !== null) {
    try { return truncateText(typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput), RESULT_MAX_CHARS); } catch { /* ignore */ }
  }
  if (!Array.isArray(update.content)) return "";
  const parts: string[] = [];
  for (const item of update.content) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const text = rec.type === "content" && rec.content !== undefined
      ? acpContentText(rec.content)
      : rec.type === "diff" && typeof rec.path === "string"
        ? `diff: ${rec.path}`
        : rec.type === "terminal" && typeof rec.terminalId === "string"
          ? `terminal: ${rec.terminalId}`
          : acpContentText(item);
    if (text !== "") parts.push(text);
  }
  return parts.length > 0 ? truncateText(parts.join("\n"), RESULT_MAX_CHARS) : "";
}

const buildSteerPrompt = (runId: string, agent: string, messages: string[]): string => [
  `<subagent-steer run-id="${runId}" agent="${agent}">`,
  messages.join("\n\n"),
  "</subagent-steer>",
  "",
  "这是主会话在任务执行过程中发来的实时指示。请基于已有工作与上下文按此调整并继续完成任务。",
].join("\n");

const nonEmptyStr = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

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
    const stream = new ThrottledStreamEmitter((kind, text) => ctx.emit(kind, { text }), redact);
    const abortReason = (): Error => new Error(ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "子代理已中止");

    const interruptForSteer = (): void => {
      if (promptActive && !steeringTurn && client && acpSessionId && !ctx.isStopping()) {
        steeringTurn = true;
        try { client.cancel(acpSessionId); } catch { /* ignore */ }
      }
    };

    const cleanupResources = (awaitStop: boolean): Promise<void> | void => {
      stream.clear();
      promptActive = false;
      const activeToolset = toolset;
      toolset = null;
      const activeClient = client;
      client = null;
      activeClient?.dispose();
      if (!activeToolset) return;
      return awaitStop ? activeToolset.stop().catch(() => {}) : void activeToolset.stop().catch(() => {});
    };

    const done = (async (): Promise<{ summary: string }> => {
      if (!acpConfig) throw new Error("ACP 定义缺少 command/args 等启动配置");
      let finalText = "";
      let messageText = "";
      let segmentText = "";
      let thinkingText = "";
      let currentMessageId: string | null = null;
      const toolNames = new Map<string, string>();
      const endedTools = new Set<string>();

      const endStreamSegment = (): void => { stream.flush(); segmentText = ""; thinkingText = ""; };
      const beginNewMessage = (): void => {
        stream.resetBuffers();
        if (messageText.trim() !== "") finalText = redact(messageText.trim());
        messageText = "";
        segmentText = "";
        thinkingText = "";
        ctx.addTurn();
      };
      const maybeRecordToolEnd = (toolCallId: string, update: Record<string, unknown>): void => {
        const status = typeof update.status === "string" ? update.status : "";
        if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
        if (toolCallId === "" || endedTools.has(toolCallId)) return;
        endedTools.add(toolCallId);
        const toolName = toolNames.get(toolCallId) ?? nonEmptyStr(update.name) ?? nonEmptyStr(update.title) ?? toolCallId;
        endStreamSegment();
        ctx.emit("tool_end", {
          toolCallId,
          toolName: redact(toolName),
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
        } else if (kind === "agent_message_chunk") {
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
        } else if (kind === "tool_call" || kind === "tool_call_update") {
          const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
          if (toolCallId === "") return;
          if (kind === "tool_call") {
            const toolName = nonEmptyStr(update.name) ?? nonEmptyStr(update.title) ?? nonEmptyStr(update.kind) ?? toolCallId;
            toolNames.set(toolCallId, toolName);
            ctx.addToolCall();
            endStreamSegment();
            ctx.emit("tool_start", { toolCallId, toolName: redact(toolName), argsSummary: redact(summarizeArgs(update.rawInput)) });
          } else if (nonEmptyStr(update.name) && !toolNames.has(toolCallId)) {
            toolNames.set(toolCallId, update.name as string);
          }
          maybeRecordToolEnd(toolCallId, update);
        }
      };

      try {
        const sessionCwd = resolveAcpSessionCwd(acpConfig.cwd, ctx.deps.cwd);
        const checkClassifier = createSubagentClassifierCheck(ctx);
        const hostTools = createAcpHostTools(def, ctx.deps.parentTools, hostToolNames, {
          contactSupervisor: ctx.deps.contactSupervisor
            ? (message) => ctx.deps.contactSupervisor!(redact(message), { runId: ctx.runId, agent: def.name, origin: ctx.origin })
            : undefined,
          ...(checkClassifier
            ? { beforeHostToolCall: (toolName, args, signal) => checkClassifier({ toolName, input: args, cwd: sessionCwd, nested: false, signal }) }
            : {}),
          ...(ctx.injectedTools && ctx.injectedTools.length > 0
            ? {
                injectedTools: ctx.injectedTools,
                injectedToolMeta: { runId: ctx.runId, agent: def.name, phase: ctx.workflowPhase ?? "" },
                redactText: redact,
              }
            : {}),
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
        if (ctx.signal.aborted) throw abortReason();

        const capabilities = await client.initialize(undefined, ctx.signal);
        const mcpServers: AcpMcpServerDeclaration[] = toolset.mcpServers({
          supportsHttp: capabilities.agentCapabilities?.mcpCapabilities?.http === true,
        });
        const systemPromptCap = capabilities.agentCapabilities?.sessionCapabilities?.systemPrompt;
        const systemPromptDecl = systemPromptCap && def.systemPrompt.trim() !== ""
          ? {
              mode: def.systemPromptMode === "replace" && systemPromptCap.mode?.override ? "override" : "append",
              content: [{ type: "text", text: def.systemPrompt }],
            }
          : undefined;
        const sessionParams = { cwd: sessionCwd, mcpServers, ...(systemPromptDecl ? { systemPrompt: systemPromptDecl } : {}) };

        let promptText = ctx.promptText;
        if (ctx.resumeRecord) {
          const record = ctx.resumeRecord;
          const errors: string[] = [];
          let resumed = false;
          if (record.acpSessionId) {
            const strategies: Array<[boolean, () => Promise<void>]> = [
              [Boolean(capabilities.agentCapabilities?.sessionCapabilities?.resume), () => client!.resumeSession({ sessionId: record.acpSessionId!, ...sessionParams }, undefined, ctx.signal)],
              [capabilities.agentCapabilities?.loadSession === true, () => client!.loadSession({ sessionId: record.acpSessionId!, ...sessionParams }, undefined, ctx.signal)],
            ];
            for (const [supported, attempt] of strategies) {
              if (!supported || resumed) continue;
              try {
                await attempt();
                acpSessionId = record.acpSessionId;
                resumed = true;
              } catch (error) {
                if (ctx.signal.aborted) throw error;
                errors.push(redact(errorMessage(error)));
              }
            }
          }
          if (!resumed) {
            acpSessionId = await client.newSession(sessionParams, undefined, ctx.signal);
            promptText = buildAcpFreshResumePrompt(
              record,
              ctx.resumeInstruction ?? undefined,
              errors.length > 0 ? errors.join("; ") : undefined,
              ctx.promptAppendix,
            );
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
        if (ctx.signal.aborted) throw abortReason();

        // 实时 steer：取消当前 prompt 轮次，在同一会话里带上 <subagent-steer> 发起下一轮 prompt。
        let nextPrompt = promptText;
        for (;;) {
          steeringTurn = false;
          promptActive = true;
          let result: { stopReason: string };
          try { result = await client.prompt(activeSessionId, nextPrompt, ctx.signal); }
          finally { promptActive = false; }
          if (ctx.isStopping()) throw abortReason();
          if ((steeringTurn || result.stopReason === "cancelled") && pendingSteers.length > 0) {
            nextPrompt = buildSteerPrompt(ctx.runId, def.name, pendingSteers.splice(0));
            continue;
          }
          if (result.stopReason === "cancelled") throw new Error("ACP 会话被取消");
          const stopError = acpStopReasonError(result.stopReason, redactionEnv);
          if (stopError) throw new Error(stopError);
          if (pendingSteers.length > 0) {
            nextPrompt = buildSteerPrompt(ctx.runId, def.name, pendingSteers.splice(0));
            continue;
          }
          break;
        }
        if (messageText.trim() !== "") finalText = redact(messageText.trim());
        if (finalText === "") throw new Error("ACP agent 结束时没有文字结果");
        stream.flush();
        return { summary: finalText };
      } catch (error) {
        throw new Error(redact(errorMessage(error)));
      } finally {
        await cleanupResources(true);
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
        if (client && acpSessionId) { try { client.cancel(acpSessionId); } catch { /* ignore */ } }
      },
      dispose(): void {
        cleanupResources(false);
      },
    };
  },
};
