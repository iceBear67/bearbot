import React, { useMemo, useState } from "react";
import { AlertTriangle, Ban, Bot, Check, Clock, Coins, Copy, Timer, Zap } from "lucide-react";
import { formatMs, formatNumber, formatTime } from "../../api/client";
import { MarkdownContent } from "./MarkdownContent";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallCard } from "./ToolCallCard";
import type { AssistantSpeedSummary, ChatItem, SessionImage } from "./parseSession";

type AssistantItem = Extract<ChatItem, { kind: "assistant" }>;

function formatTps(tps: number): string {
  return tps >= 100 ? `${Math.round(tps)} tok/s` : `${tps.toFixed(1)} tok/s`;
}

function buildTtftTooltip(speed: AssistantSpeedSummary): string {
  const callsWithTtft = speed.calls.filter((c) => c.ttftMs !== undefined);
  if (callsWithTtft.length <= 1) {
    return `首字延迟 ${formatMs(speed.ttftMs!)}`;
  }
  const lines = [
    `${callsWithTtft.length} 次请求平均首字延迟 ${formatMs(speed.ttftMs!)}（首次 ${formatMs(speed.firstTtftMs!)}）`,
  ];
  callsWithTtft.forEach((c, idx) => {
    lines.push(`#${idx + 1}：${formatMs(c.ttftMs!)}`);
  });
  return lines.join("\n");
}

function buildTpsTooltip(speed: AssistantSpeedSummary): string {
  const timedCalls = speed.calls.filter((c) => c.tps !== undefined && c.durationMs !== undefined);
  const lines: string[] = [];
  if (speed.tpsKind === "decode" && speed.decodeMs !== undefined && speed.overallTps !== undefined) {
    if (timedCalls.length > 1) {
      lines.push(
        `${timedCalls.length} 次请求平均解码速度 ${formatTps(speed.tps!)}（${formatNumber(speed.outputTokens)} 输出令牌 / ${formatMs(speed.decodeMs)} 解码）· 整体 ${formatTps(speed.overallTps)}`,
      );
    } else {
      lines.push(
        `解码速度 ${formatTps(speed.tps!)}（${formatNumber(speed.outputTokens)} 输出令牌 / ${formatMs(speed.decodeMs)} 解码）· 整体 ${formatTps(speed.overallTps)}（含首字延迟 ${formatMs(speed.ttftMs!)}，总耗时 ${formatMs(speed.durationMs)}）`,
      );
    }
  } else if (timedCalls.length > 1) {
    lines.push(
      `${timedCalls.length} 次请求整体输出速度 ${formatTps(speed.tps!)}（${formatNumber(speed.outputTokens)} 输出令牌 / ${formatMs(speed.durationMs)} 模型耗时，含首字等待）`,
    );
  } else {
    lines.push(
      `整体输出速度 ${formatTps(speed.tps!)}（${formatNumber(speed.outputTokens)} 输出令牌 / ${formatMs(speed.durationMs)} 模型耗时，含首字等待）`,
    );
  }
  if (timedCalls.length > 1) {
    timedCalls.forEach((c, idx) => {
      const durText =
        c.tpsKind === "decode" && c.decodeMs !== undefined ? `${formatMs(c.decodeMs)} 解码` : formatMs(c.durationMs!);
      const ttftText = c.ttftMs !== undefined ? `，TTFT ${formatMs(c.ttftMs)}` : "";
      lines.push(`#${idx + 1}：${formatTps(c.tps!)}（${formatNumber(c.outputTokens)} tok / ${durText}${ttftText}）`);
    });
  }
  return lines.join("\n");
}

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
    <div className="group flex items-start gap-2.5 sm:gap-3.5">
      {/* Assistant Avatar */}
      <div
        className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
          streaming
            ? "bg-md-primary-container text-md-on-primary-container"
            : "bg-md-surface-container-high text-md-on-surface-variant"
        }`}
      >
        <Bot className={`h-4 w-4 ${streaming ? "animate-pulse" : ""}`} />
      </div>

      {/* Main content column */}
      <div className="min-w-0 flex-1 space-y-1.5">
        {isWaitingForFirstToken && (
          <div className="flex items-center gap-2 py-1.5 text-sm text-md-on-surface-variant">
            <span className="inline-flex gap-1">
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-md-primary [animation-delay:-0.3s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-md-primary [animation-delay:-0.15s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-md-primary" />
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
                <span className="mt-1 inline-block h-4 w-2 animate-pulse rounded-xs bg-md-primary align-middle" />
              )}
            </div>
          );
        })}

        {item.stopReason === "error" && (
          <div className="mt-2 flex items-start gap-2 rounded-2xl bg-md-error-container px-3.5 py-2.5 text-xs text-md-on-error-container">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 whitespace-pre-wrap break-words">
              {item.errorMessage || "模型响应异常结束"}
            </div>
          </div>
        )}

        {item.stopReason === "aborted" && (
          <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-md-warning-container px-3 py-1 text-xs font-medium text-md-on-warning-container">
            <Ban className="h-3.5 w-3.5" />
            <span>本轮响应已中止</span>
          </div>
        )}

        {/* Footer metadata + actions */}
        {!streaming && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[11px] text-md-on-surface-variant">
            {plainResponseText && (
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-md-on-surface-variant transition-colors hover:bg-md-surface-container-high hover:text-md-on-surface"
              >
                {copied ? <Check className="h-3 w-3 text-md-success" /> : <Copy className="h-3 w-3" />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
            )}
            {modelLabel && <span className="font-mono">{modelLabel}</span>}
            {item.durationMs !== undefined && item.durationMs > 0 && (
              <span className="inline-flex items-center gap-1 font-mono tabular-nums" title="模型累计耗时">
                <Clock className="h-3 w-3" />
                {formatMs(item.durationMs)}
              </span>
            )}
            {item.speed?.ttftMs !== undefined && (
              <span
                className="inline-flex items-center gap-1 font-mono tabular-nums"
                title={buildTtftTooltip(item.speed)}
              >
                <Timer className="h-3 w-3" />
                TTFT {formatMs(item.speed.ttftMs)}
              </span>
            )}
            {item.speed?.tps !== undefined && (
              <span
                className="inline-flex items-center gap-1 font-mono tabular-nums"
                title={buildTpsTooltip(item.speed)}
              >
                <Zap className="h-3 w-3" />
                {formatTps(item.speed.tps)}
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
