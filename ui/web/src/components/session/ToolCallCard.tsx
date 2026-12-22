import React, { useMemo, useState } from "react";
import { AlertCircle, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, Loader2, Wrench } from "lucide-react";
import { formatMs } from "../../api/client";
import type { AssistantStep, SessionImage } from "./parseSession";

type ToolStep = Extract<AssistantStep, { kind: "tool" }>;

interface ToolCallCardProps {
  step: ToolStep;
  nowMs: number;
  onPreviewImage?: (img: SessionImage) => void;
}

function summarizeArgsPreview(args: unknown, argsSummary?: string): string {
  let obj: Record<string, unknown> | null = null;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    obj = args as Record<string, unknown>;
  } else if (argsSummary) {
    try {
      const parsed: unknown = JSON.parse(argsSummary);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      // 摘要可能已被截断为非完整 JSON，直接按原文展示。
    }
  }
  if (obj) {
    for (const key of ["command", "cmd", "path", "file_path", "filePath", "query", "url", "pattern", "target", "action"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim().length > 0) {
        const single = val.replace(/\s+/g, " ").trim();
        return single.length > 96 ? `${single.slice(0, 96)}…` : single;
      }
    }
    try {
      const s = JSON.stringify(obj);
      return s.length > 96 ? `${s.slice(0, 96)}…` : s;
    } catch {
      return "";
    }
  }
  if (argsSummary) {
    const single = argsSummary.replace(/\s+/g, " ").trim();
    return single.length > 96 ? `${single.slice(0, 96)}…` : single;
  }
  return "";
}

function formatArgsFull(args: unknown, argsSummary?: string): string {
  if (args !== undefined) {
    try {
      return typeof args === "string" ? args : JSON.stringify(args, null, 2);
    } catch {
      return String(args);
    }
  }
  if (argsSummary) {
    try {
      const parsed = JSON.parse(argsSummary);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return argsSummary;
    }
  }
  return "";
}

export const ToolCallCard: React.FC<ToolCallCardProps> = ({ step, nowMs, onPreviewImage }) => {
  const [open, setOpen] = useState(false);
  const [showFullResult, setShowFullResult] = useState(false);
  const [copied, setCopied] = useState(false);

  const running = !step.done;
  const elapsed = running && step.startedAt ? Math.max(0, nowMs - step.startedAt) : step.durationMs;

  const preview = useMemo(() => summarizeArgsPreview(step.args, step.argsSummary), [step.args, step.argsSummary]);
  const fullArgs = useMemo(() => (open ? formatArgsFull(step.args, step.argsSummary) : ""), [open, step.args, step.argsSummary]);

  const resultText = step.resultText ?? "";
  const isLongResult = resultText.length > 2400;
  const displayedResult = isLongResult && !showFullResult ? `${resultText.slice(0, 2400)}\n…（共 ${resultText.length} 字符）` : resultText;

  const handleCopyResult = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(resultText || fullArgs);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div
      className={`my-1.5 overflow-hidden rounded-2xl text-xs transition-colors ${
        running
          ? "bg-md-warning-container/45"
          : step.isError
            ? "bg-md-error-container/45"
            : "bg-md-surface-container"
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-md-on-surface/5"
      >
        {running ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-md-warning" />
        ) : step.isError ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-md-error" />
        ) : (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-md-success" />
        )}
        <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-md-surface-container-highest px-2 py-0.5 font-mono text-[11px] font-semibold text-md-on-surface">
          <Wrench className="h-3 w-3 opacity-70" />
          {step.toolName}
        </span>
        {preview && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-md-on-surface-variant">
            {preview}
          </span>
        )}
        {!preview && <span className="flex-1" />}
        {elapsed !== undefined && (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-md-on-surface-variant">
            {formatMs(elapsed)}
          </span>
        )}
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-md-on-surface-variant" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-md-on-surface-variant" />
        )}
      </button>

      {open && (
        <div className="space-y-2.5 bg-md-surface-container-lowest/90 px-3.5 py-3 dark:bg-md-surface-container-low">
          {step.argsError && (
            <div className="rounded-xl bg-md-error-container px-3 py-2 text-[11px] text-md-on-error-container">
              参数解析错误：{step.argsError}
            </div>
          )}

          {fullArgs && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-md-on-surface-variant">调用参数</div>
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-md-surface-container p-2.5 font-mono text-[11px] text-md-on-surface">
                {fullArgs}
              </pre>
            </div>
          )}

          {(resultText || (step.resultImages && step.resultImages.length > 0)) && (
            <div>
              <div className="mb-1 flex items-center justify-between">
                <span className={`text-[11px] font-medium ${step.isError ? "text-md-error" : "text-md-on-surface-variant"}`}>
                  {step.isError ? "执行错误" : "执行结果"}
                </span>
                {resultText && (
                  <button
                    type="button"
                    onClick={(e) => void handleCopyResult(e)}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-md-on-surface-variant transition-colors hover:bg-md-surface-container-high hover:text-md-on-surface"
                  >
                    {copied ? <Check className="h-3 w-3 text-md-success" /> : <Copy className="h-3 w-3" />}
                    <span>{copied ? "已复制" : "复制"}</span>
                  </button>
                )}
              </div>
              {resultText && (
                <>
                  <pre
                    className={`max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl p-2.5 font-mono text-[11px] ${
                      step.isError
                        ? "bg-md-error-container/60 text-md-on-error-container"
                        : "bg-md-surface-container text-md-on-surface"
                    }`}
                  >
                    {displayedResult}
                  </pre>
                  {isLongResult && (
                    <button
                      type="button"
                      onClick={() => setShowFullResult((v) => !v)}
                      className="mt-1.5 text-[11px] font-medium text-md-primary hover:underline"
                    >
                      {showFullResult ? "收起完整输出" : "展开完整输出"}
                    </button>
                  )}
                </>
              )}
              {step.resultImages && step.resultImages.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {step.resultImages.map((img, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => onPreviewImage?.(img)}
                      className="overflow-hidden rounded-xl transition hover:opacity-90"
                    >
                      <img
                        src={`data:${img.mimeType};base64,${img.data}`}
                        alt={`工具返回图片 ${idx + 1}`}
                        className="max-h-40 max-w-xs object-contain"
                      />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {step.nestedCalls && step.nestedCalls.length > 0 && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-md-on-surface-variant">
                嵌套工具调用（{step.nestedCalls.length}）
              </div>
              <div className="space-y-1">
                {step.nestedCalls.map((nc) => (
                  <div
                    key={nc.id}
                    className="flex items-center justify-between gap-2 rounded-xl bg-md-surface-container px-2.5 py-1.5 font-mono text-[11px]"
                  >
                    <span className="truncate text-md-on-surface">
                      {nc.name}
                      {nc.error ? ` · ${nc.error}` : ""}
                    </span>
                    <span className="shrink-0 text-md-on-surface-variant">
                      {nc.status}
                      {nc.durationMs !== undefined ? ` · ${formatMs(nc.durationMs)}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
