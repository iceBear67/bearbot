import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { InboundMessage } from "../../../sdk/index.ts";
import { assistantText, renderObservedLine, SenderIdDisplay } from "./render.ts";


export const QUEUED_SUMMARY_TIMEOUT_MS = 60_000;

export type QueuedSummary = { kind: "summary"; text: string } | { kind: "failed"; error: string };

export function buildQueuedSummaryRequest(queued: InboundMessage[], refDate: string): string {
  const ids = new SenderIdDisplay();
  return ["<queued>", ...queued.map((m) => renderObservedLine(m, refDate, false, ids)), "</queued>", "请按说明写出摘要。"].join("\n");
}

export async function summarizeQueued(
  ctx: ExtensionContext,
  systemPrompt: string,
  queued: InboundMessage[],
  refDate: string,
  timeoutMs: number,
): Promise<QueuedSummary> {
  if (!ctx.model) return { kind: "failed", error: "agent 当前没有选择模型" };
  const timeout = AbortSignal.timeout(timeoutMs);
  const message = await ctx.modelRegistry.complete(
    ctx.model,
    { systemPrompt, messages: [{ role: "user", content: [{ type: "text", text: buildQueuedSummaryRequest(queued, refDate) }], timestamp: Date.now() }] },
    { signal: timeout, maxTokens: 2048 },
  );
  if (timeout.aborted) return { kind: "failed", error: `模型超过 ${timeoutMs} 毫秒没有给出摘要` };
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return { kind: "failed", error: message.errorMessage ?? `模型调用以 ${message.stopReason} 结束` };
  }
  const text = assistantText(message.content).trim();
  return text === "" ? { kind: "failed", error: "模型没有给出摘要文字" } : { kind: "summary", text };
}
