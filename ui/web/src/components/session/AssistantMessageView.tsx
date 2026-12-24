import React, { useMemo } from "react";
import { AlertTriangle, Ban, Bot, Check, Clock, Coins, Copy, Timer, Zap } from "lucide-react";
import { formatMs, formatNumber, formatTime } from "../../api/client";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { useI18n, type MessageKey } from "../../i18n";
import { MarkdownContent } from "./MarkdownContent";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallCard } from "./ToolCallCard";
import type { AssistantSpeedSummary, ChatItem, SessionImage } from "./parseSession";

type AssistantItem = Extract<ChatItem, { kind: "assistant" }>;

function formatTps(tps: number): string {
  return tps >= 100 ? `${Math.round(tps)} tok/s` : `${tps.toFixed(1)} tok/s`;
}

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

function buildTtftTooltip(speed: AssistantSpeedSummary, t: TranslateFn): string {
  const callsWithTtft = speed.calls.filter((c) => c.ttftMs !== undefined);
  if (callsWithTtft.length <= 1) {
    return t("assistant.ttftSingle", { ms: formatMs(speed.ttftMs!) });
  }
  const lines = [
    t("assistant.ttftMulti", {
      count: callsWithTtft.length,
      avg: formatMs(speed.ttftMs!),
      first: formatMs(speed.firstTtftMs!),
    }),
  ];
  callsWithTtft.forEach((c, idx) => {
    lines.push(t("assistant.ttftLine", { n: idx + 1, ms: formatMs(c.ttftMs!) }));
  });
  return lines.join("\n");
}

function buildTpsTooltip(speed: AssistantSpeedSummary, t: TranslateFn): string {
  const timedCalls = speed.calls.filter((c) => c.tps !== undefined && c.durationMs !== undefined);
  const multi = timedCalls.length > 1;
  const prefix = multi ? t("assistant.tpsPrefixMulti", { count: timedCalls.length }) : "";
  const isDecode = speed.tpsKind === "decode" && speed.decodeMs !== undefined && speed.overallTps !== undefined;
  const head = isDecode
    ? t("assistant.tpsDecode", {
        prefix,
        avg: multi ? t("assistant.tpsAvg") : "",
        tps: formatTps(speed.tps!),
        tokens: formatNumber(speed.outputTokens),
        decodeMs: formatMs(speed.decodeMs!),
        overall: formatTps(speed.overallTps!),
        suffix: multi ? "" : t("assistant.tpsDecodeSuffix", { ttft: formatMs(speed.ttftMs!), total: formatMs(speed.durationMs) }),
      })
    : t("assistant.tpsOverall", {
        prefix,
        tps: formatTps(speed.tps!),
        tokens: formatNumber(speed.outputTokens),
        duration: formatMs(speed.durationMs),
      });
  if (!multi) return head;
  return [
    head,
    ...timedCalls.map((c, idx) => {
      const durText = c.tpsKind === "decode" && c.decodeMs !== undefined ? t("assistant.tpsDecodeDuration", { ms: formatMs(c.decodeMs) }) : formatMs(c.durationMs!);
      const ttftText = c.ttftMs !== undefined ? t("assistant.tpsTtftSuffix", { ms: formatMs(c.ttftMs) }) : "";
      return t("assistant.tpsLine", { n: idx + 1, tps: formatTps(c.tps!), tokens: formatNumber(c.outputTokens), dur: durText, ttft: ttftText });
    }),
  ].join("\n");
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
  const { copied, copy } = useCopyFeedback(1600);
  const { t } = useI18n();

  const plainResponseText = useMemo(
    () =>
      item.steps
        .filter((s): s is Extract<typeof s, { kind: "text" }> => s.kind === "text")
        .map((s) => s.text)
        .join("\n\n"),
    [item.steps],
  );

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
            <span className="text-xs">{streamingPhase === "compacting" ? t("assistant.waitingCompacting") : t("assistant.waitingThinking")}</span>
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
              {item.errorMessage || t("assistant.errorEnded")}
            </div>
          </div>
        )}

        {item.stopReason === "aborted" && (
          <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-md-warning-container px-3 py-1 text-xs font-medium text-md-on-warning-container">
            <Ban className="h-3.5 w-3.5" />
            <span>{t("assistant.aborted")}</span>
          </div>
        )}

        {/* Footer metadata + actions */}
        {!streaming && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[11px] text-md-on-surface-variant">
            {plainResponseText && (
              <button
                type="button"
                onClick={() => void copy(plainResponseText)}
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-md-on-surface-variant transition-colors hover:bg-md-surface-container-high hover:text-md-on-surface"
              >
                {copied ? <Check className="h-3 w-3 text-md-success" /> : <Copy className="h-3 w-3" />}
                <span>{copied ? t("common.copied") : t("common.copy")}</span>
              </button>
            )}
            {modelLabel && <span className="font-mono">{modelLabel}</span>}
            {item.durationMs !== undefined && item.durationMs > 0 && (
              <span className="inline-flex items-center gap-1 font-mono tabular-nums" title={t("assistant.durationTitle")}>
                <Clock className="h-3 w-3" />
                {formatMs(item.durationMs)}
              </span>
            )}
            {item.speed?.ttftMs !== undefined && (
              <span
                className="inline-flex items-center gap-1 font-mono tabular-nums"
                title={buildTtftTooltip(item.speed, t)}
              >
                <Timer className="h-3 w-3" />
                TTFT {formatMs(item.speed.ttftMs)}
              </span>
            )}
            {item.speed?.tps !== undefined && (
              <span
                className="inline-flex items-center gap-1 font-mono tabular-nums"
                title={buildTpsTooltip(item.speed, t)}
              >
                <Zap className="h-3 w-3" />
                {formatTps(item.speed.tps)}
              </span>
            )}
            {item.usage && (
              <span
                className="inline-flex items-center gap-1 font-mono tabular-nums"
                title={t("assistant.usageTitle", { input: formatNumber(item.usage.input), output: formatNumber(item.usage.output), cacheRead: formatNumber(item.usage.cacheRead), cacheWrite: formatNumber(item.usage.cacheWrite) })}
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
