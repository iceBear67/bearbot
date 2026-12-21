import React, { useState } from "react";
import { ChevronDown, ChevronRight, Sparkles } from "lucide-react";

interface ThinkingBlockProps {
  text: string;
  redacted?: boolean;
  streaming?: boolean;
}

export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({ text, redacted = false, streaming = false }) => {
  const [open, setOpen] = useState(streaming);
  const charCount = text.trim().length;

  if (redacted && charCount === 0) {
    return (
      <div className="my-1.5 inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
        <Sparkles className="h-3.5 w-3.5 text-violet-500" />
        <span>思考过程已由模型提供方隐藏</span>
      </div>
    );
  }

  const expanded = streaming ? true : open;

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-violet-200/70 bg-violet-50/40 dark:border-violet-900/50 dark:bg-violet-950/20">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-violet-800 transition hover:bg-violet-100/50 dark:text-violet-300 dark:hover:bg-violet-950/40"
      >
        <span className="flex items-center gap-1.5">
          <Sparkles className={`h-3.5 w-3.5 shrink-0 text-violet-500 ${streaming ? "animate-pulse" : ""}`} />
          <span>{streaming ? "正在思考..." : `思考过程（${charCount} 字）`}</span>
        </span>
        {expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" />}
      </button>
      {expanded && (
        <div className="border-t border-violet-200/60 px-3.5 py-2.5 dark:border-violet-900/40">
          <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-600 dark:text-slate-300">
            {text}
            {streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-violet-500 align-middle" />}
          </pre>
        </div>
      )}
    </div>
  );
};
