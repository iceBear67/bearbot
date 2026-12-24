import React, { useState } from "react";
import { ChevronDown, ChevronRight, Sparkles } from "lucide-react";
import { useI18n } from "../../i18n";

interface ThinkingBlockProps {
  text: string;
  redacted?: boolean;
  streaming?: boolean;
}

export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({ text, redacted = false, streaming = false }) => {
  const [open, setOpen] = useState(streaming);
  const { t } = useI18n();
  const charCount = text.trim().length;

  if (redacted && charCount === 0) {
    return (
      <div className="my-1.5 inline-flex items-center gap-1.5 rounded-full bg-md-surface-container px-3 py-1 text-xs text-md-on-surface-variant">
        <Sparkles className="h-3.5 w-3.5 text-md-tertiary" />
        <span>{t("thinking.redacted")}</span>
      </div>
    );
  }

  const expanded = streaming ? true : open;

  return (
    <div className="my-2 overflow-hidden rounded-2xl bg-md-tertiary-container/45">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs font-medium text-md-on-tertiary-container transition-colors hover:bg-md-tertiary-container/70"
      >
        <span className="flex items-center gap-1.5">
          <Sparkles className={`h-3.5 w-3.5 shrink-0 text-md-tertiary ${streaming ? "animate-pulse" : ""}`} />
          <span>{streaming ? t("thinking.streaming") : t("thinking.done", { count: charCount })}</span>
        </span>
        {expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-75" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-75" />}
      </button>
      {expanded && (
        <div className="bg-md-surface-container-low/80 px-3.5 py-2.5">
          <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-md-on-surface-variant">
            {text}
            {streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-md-tertiary align-middle" />}
          </pre>
        </div>
      )}
    </div>
  );
};
