import type { AssistantMessage, Context, Model, Usage, Api } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  serializeConversation,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { isSubagentSessionId } from "../../shared/subagent-session.ts";

const RECENT_OUTCOMES_LIMIT = 5;

export const COMPACTION_SYSTEM_PROMPT = `你是一个上下文压缩助手。你要把一个多频道聊天机器人的对话历史压缩为一份简短的短期工作状态快照，供另一个模型继续处理后续消息。

这个机器人的每个任务通常较短且相互独立。过去的聊天细节在需要时可以通过历史搜索回查，长期规则、群友画像与权限策略保存在工作区文件（如 AGENTS.md、CLASSIFIER.md）中。这份摘要只需要反映当前正在发生的事情与刚刚变更的状态，不需要充当历史归档。

严格遵守以下要求：
- 只总结输入中明确出现的事实，不要推断、猜测或补全未出现的信息。
- 不要尝试调用任何工具，直接输出摘要正文。
- 仅对保留下来的条目保留精确的文件路径、快照编号、频道标识、用户标识与关键报错信息。`;

export const SUMMARY_PROMPT = `上面的对话是需要压缩的聊天机器人会话。请输出一份带淘汰机制的短期工作状态快照。

使用以下结构：

## 当前活跃事项
- 仅列出尚未结束且用户明确希望继续跟进的事项，注明发起人、频道与当前状态。
- 没有则写“（无）”。

## 当前环境与系统状态
- 仅记录当前易变状态（例如最新快照编号、当前已知的外部故障或熔断、正在等待确认的配置状态）。
- 没有则写“（无）”。

## 近期结果
- 最多保留 ${RECENT_OUTCOMES_LIMIT} 条短期内可能被追问的结论，每条不超过一句话。
- 没有则写“（无）”。

## 本会话临时约定
- 仅记录本会话新提出、尚未写入 AGENTS.md、CLASSIFIER.md 或 MEMORY.md 的临时要求。
- 持久化文件中已有的规则一律不要抄录。没有则写“（无）”。

丢弃规则：
- 丢弃已完成的一次性问答、资料查询、新闻或推文总结、卡片解析与群内玩梗。
- 丢弃已经解决的排查过程、冗长的工具输出与临时报错细节。
- 丢弃临时图片路径、缓存文件路径与已读取文件的清单。

篇幅要求：
- 整体控制在 1500 到 2500 个汉字以内，保持精简。`;

export const UPDATE_SUMMARY_PROMPT = `上面的对话是自上次压缩以来的新增消息。<previous-summary> 标签中是上一次压缩生成的旧摘要。

旧摘要只是待重新筛选和淘汰的候选内容，每次压缩都必须主动删除已经过时的条目，不要只增不减地向后追加。

更新规则：
- 在“当前活跃事项”中，删除已完成、已答复、已被取消或无人跟进的旧事项，只保留确实尚未结束的事项。
- 在“当前环境与系统状态”中，用新状态直接覆写旧状态，删除已经恢复的故障与过时的中间过程。
- 在“近期结果”中，合并新增结论后只保留最重要的最多 ${RECENT_OUTCOMES_LIMIT} 条，旧条目直接淘汰。
- 在“本会话临时约定”中，删除已经写入 AGENTS.md、CLASSIFIER.md 或 MEMORY.md 的规则，只保留尚未落盘的临时要求。
- 丢弃一次性问答、新闻或推文总结、玩梗、临时图片路径、缓存路径与冗长排查过程。

使用以下结构：

## 当前活跃事项
- （无，或列出未结束事项及发起人、频道、当前状态）

## 当前环境与系统状态
- （无，或列出覆写后的最新易变状态）

## 近期结果
- （无，或最多 ${RECENT_OUTCOMES_LIMIT} 条，每条不超过一句话）

## 本会话临时约定
- （无，或仅列出尚未写入持久化文件的临时要求）

篇幅要求：
- 整体控制在 1500 到 2500 个汉字以内，保持精简。`;

export const TURN_PREFIX_PROMPT = `上面的对话是当前尚未结束回合的前半部分。后半部分消息已单独保留，不需要复述。

请只保留继续当前回合所必需的最少信息：
- 用户的原始请求与发起上下文
- 已经查明的事实（仅限与当前请求直接相关的部分）
- 已经排除的路径或遇到的阻塞
- 接下来继续处理该回合所需的上下文

保持简短，丢弃无关背景。只总结明确出现的信息，不要推断后续内容。`;

export function buildSummaryPrompt(
  conversationText: string,
  previousSummary?: string,
  customInstructions?: string,
): string {
  let basePrompt = previousSummary ? UPDATE_SUMMARY_PROMPT : SUMMARY_PROMPT;
  if (customInstructions) {
    basePrompt = `${basePrompt}\n\n补充要求：${customInstructions}`;
  }
  let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary) {
    promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  }
  promptText += basePrompt;
  return promptText;
}

export function buildTurnPrefixPrompt(conversationText: string, customInstructions?: string): string {
  let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n${TURN_PREFIX_PROMPT}`;
  if (customInstructions) {
    promptText += `\n\n补充要求：${customInstructions}`;
  }
  return promptText;
}

export function extractModifiedFiles(fileOps: SessionBeforeCompactEvent["preparation"]["fileOps"]): string[] {
  const modified = new Set<string>([...fileOps.edited, ...fileOps.written]);
  return [...modified].sort();
}

export function combineUsage(a: Usage, b: Usage): Usage {
  const reasoning = a.reasoning !== undefined || b.reasoning !== undefined
    ? (a.reasoning ?? 0) + (b.reasoning ?? 0)
    : undefined;
  const cacheWrite1h = a.cacheWrite1h !== undefined || b.cacheWrite1h !== undefined
    ? (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0)
    : undefined;
  const imageOutput = a.imageOutput !== undefined || b.imageOutput !== undefined
    ? (a.imageOutput ?? 0) + (b.imageOutput ?? 0)
    : undefined;
  const totalFromProvider = a.cost.totalFromProvider && b.cost.totalFromProvider ? true : undefined;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(imageOutput !== undefined ? { imageOutput } : {}),
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
      ...(totalFromProvider !== undefined ? { totalFromProvider } : {}),
    },
  };
}

function extractSummaryText(response: AssistantMessage, label: string): string {
  if (response.stopReason === "error" || response.stopReason === "aborted") {
    throw new Error(`${label} failed: ${response.errorMessage ?? `stopReason=${response.stopReason}`}`);
  }
  if (response.stopReason === "length") {
    throw new Error(`${label} failed: generation hit the token cap and the summary is incomplete`);
  }
  if (response.content.some((block) => block.type === "toolCall")) {
    throw new Error(`${label} attempted to call a tool`);
  }
  return response.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

async function summarize(
  ctx: ExtensionContext,
  model: Model<Api>,
  promptText: string,
  signal: AbortSignal,
  label: string,
): Promise<{ text: string; usage: Usage }> {
  const context: Context = {
    systemPrompt: COMPACTION_SYSTEM_PROMPT,
    messages: [{ role: "user", content: [{ type: "text", text: promptText }], timestamp: Date.now() }],
  };
  const response = await ctx.modelRegistry.complete(model, context, { signal, cacheRetention: "none" });
  return { text: extractSummaryText(response, label), usage: response.usage };
}

/**
 * Custom compaction handler for bearbot's short-task multi-channel chat sessions.
 * Replaces pi's single-task coding checkpoint prompt via `session_before_compact`.
 */
/**
 * 只有主聊天会话使用 bearbot 的短期聊天状态快照。实际运行中子代理会话由 runner 用 `noExtensions: true` 创建资源加载器，
 * 不加载 bearbot-im、不会注册 `session_before_compact`，压缩直接走 pi 默认的单一任务提示；本判定只作为防御性兜底。
 */
export const shouldUseBearbotCompaction = (sessionId: string | null | undefined): boolean =>
  !isSubagentSessionId(sessionId);

export async function compactSession(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
): Promise<SessionBeforeCompactResult | undefined> {
  if (!shouldUseBearbotCompaction(ctx.sessionManager.getSessionId())) return undefined;
  const model = ctx.model;
  if (!model) {
    throw new Error("Compaction failed: no active model selected");
  }
  const {
    firstKeptEntryId,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn,
    tokensBefore,
    previousSummary,
    fileOps,
  } = event.preparation;
  if (!firstKeptEntryId) {
    throw new Error("Compaction failed: first kept entry has no UUID");
  }

  let summary: string;
  let usage: Usage | undefined;

  if (isSplitTurn && turnPrefixMessages.length > 0) {
    let historyText = previousSummary ?? "（无历史摘要）";
    let historyUsage: Usage | undefined;
    if (messagesToSummarize.length > 0) {
      const conversationText = serializeConversation(convertToLlm(messagesToSummarize));
      const promptText = buildSummaryPrompt(conversationText, previousSummary, event.customInstructions);
      const historyResult = await summarize(ctx, model, promptText, event.signal, "Summarization");
      historyText = historyResult.text;
      historyUsage = historyResult.usage;
    }
    const prefixText = serializeConversation(convertToLlm(turnPrefixMessages));
    const prefixPrompt = buildTurnPrefixPrompt(prefixText, event.customInstructions);
    const prefixResult = await summarize(ctx, model, prefixPrompt, event.signal, "Turn prefix summarization");
    summary = `${historyText}\n\n---\n\n**当前回合已执行部分（split turn）：**\n\n${prefixResult.text}`;
    usage = historyUsage ? combineUsage(historyUsage, prefixResult.usage) : prefixResult.usage;
  } else {
    const conversationText = serializeConversation(convertToLlm(messagesToSummarize));
    const promptText = buildSummaryPrompt(conversationText, previousSummary, event.customInstructions);
    const result = await summarize(ctx, model, promptText, event.signal, "Summarization");
    summary = result.text;
    usage = result.usage;
  }

  const modifiedFiles = extractModifiedFiles(fileOps);
  if (modifiedFiles.length > 0) {
    summary += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
  }

  return {
    compaction: {
      summary,
      firstKeptEntryId,
      tokensBefore,
      usage,
      details: { readFiles: [], modifiedFiles },
    },
  };
}
