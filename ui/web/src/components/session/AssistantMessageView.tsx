import React, { useMemo, useState } from "react";
import { AlertTriangle, Ban, Bot, Check, Clock, Coins, Copy } from "lucide-react";
import { formatMs, formatNumber, formatTime } from "../../api/client";
import { MarkdownContent } from "./MarkdownContent";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallCard } from "./ToolCallCard";
import type { ChatItem, SessionImage } from "./parseSession";

type AssistantItem = Extract<ChatItem, { kind: "assistant" }>;

interface AssistantMessageViewProps {
  item: AssistantItem;
  nowMs: number;
  streaming?: boolean;
  streamingPhase?: string;
  onPreviewImage?: (img: SessionImage) => void;
}

export const AssistantMessageView: React.FC<AssistantMessageViewProps> = ({
  item,
  nowMs,
  streaming = false,
  streamingPhase,
  onPreviewImage,
}) => {
  const [copied, setCopied] = useState(false);

  const plainResponseText = useMemo(
    () =>
      item.steps
        .filter((s): s is Extract<typeof s, { kind: "text" }> => s.kind === "text")
        .map((s) => s.text)
        .join("\n\n"),
    [item.steps],
  );

  const handleCopy = async () => {
    if (!plainResponseText) return;
    try {
      await navigator.clipboard.writeText(plainResponseText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };

  const modelLabel = item.provider && item.model ? `${item.provider}/${item.model}` : item.model || "";
  const isWaitingForFirstToken = streaming && item.steps.length === 0;

  return (
    <div className="group flex items-start gap-3.5">
      {/* Assistant Avatar */}
      <div
        className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border ${
          streaming
            ? "border-sky-300 bg-sky-50 text-sky-600 dark:border-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
            : "border-slate-200 bg-white text-slate-700 shadow-2xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        }`}
      >
        <Bot className={`h-4 w-4 ${streaming ? "animate-pulse" : ""}`} />
      </div>

      {/* Main wide content column */}
      <div className="min-w-0 flex-1 space-y-1.5">
        {isWaitingForFirstToken && (
          <div className="flex items-center gap-2 py-1.5 text-sm text-slate-500 dark:text-slate-400">
            <span className="inline-flex gap-1">
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400 [animation-delay:-0.3s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400 [animation-delay:-0.15s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400" />
            </span>
            <span className="text-xs">{streamingPhase === "compacting" ? "正在压缩上下文..." : "正在思考..."}</span>
          </div>
        )}

        {item.steps.map((step, idx) => {
          const isLastStep = idx === item.steps.length - 1;
          if (step.kind === "thinking") {
            return (
              <ThinkingBlock
                key={`think-${idx}`}
                text={step.text}
                redacted={step.redacted}
                streaming={streaming && streamingPhase === "thinking" && isLastStep}
              />
            );
          }
          if (step.kind === "tool") {
            return <ToolCallCard key={`tool-${step.toolCallId}-${idx}`} step={step} nowMs={nowMs} onPreviewImage={onPreviewImage} />;
          }
          return (
            <div key={`text-${idx}`} className="py-0.5">
              <MarkdownContent text={step.text} />
              {streaming && streamingPhase === "responding" && isLastStep && (
                <span className="mt-1 inline-block h-4 w-2 animate-pulse rounded-xs bg-sky-500 align-middle" />
              )}
            </div>
          );
        })}

        {item.stopReason === "error" && (
          <div className="mt-2 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 whitespace-pre-wrap break-words">
              {item.errorMessage || "模型响应异常结束"}
            </div>
          </div>
        )}

        {item.stopReason === "aborted" && (
          <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
            <Ban className="h-3.5 w-3.5" />
            <span>本轮响应已中止</span>
          </div>
        )}

        {/* Footer metadata + actions */}
        {!streaming && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[11px] text-slate-400 dark:text-slate-500">
            {plainResponseText && (
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
            )}
            {modelLabel && <span className="font-mono">{modelLabel}</span>}
            {item.durationMs !== undefined && item.durationMs > 0 && (
              <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                <Clock className="h-3 w-3" />
                {formatMs(item.durationMs)}
              </span>
            )}
            {item.usage && (
              <span
                className="inline-flex items-center gap-1 font-mono tabular-nums"
                title={`输入 ${formatNumber(item.usage.input)} / 输出 ${formatNumber(item.usage.output)} / 缓存读 ${formatNumber(item.usage.cacheRead)} / 缓存写 ${formatNumber(item.usage.cacheWrite)}`}
              >
                <Coins className="h-3 w-3" />
                {formatNumber(item.usage.totalTokens)} tok
                {item.usage.costUsd > 0 ? ` · $${item.usage.costUsd.toFixed(4)}` : ""}
              </span>
            )}
            {item.timestamp !== undefined && <span className="font-mono">{formatTime(item.timestamp)}</span>}
          </div>
        )}
      </div>
    </div>
  );
};
