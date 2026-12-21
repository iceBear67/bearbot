import React, { useMemo, useState } from "react";
import { Terminal, X } from "lucide-react";
import { formatMs, formatTime } from "../../api/client";
import type { LiveEvent } from "../../api/types";

interface TelemetryDrawerProps {
  open: boolean;
  events: LiveEvent[];
  onClose: () => void;
}

const KIND_FILTERS = ["all", "state", "thinking", "text_delta", "tool_start", "tool_end", "message", "context"] as const;

export const TelemetryDrawer: React.FC<TelemetryDrawerProps> = ({ open, events, onClose }) => {
  const [filter, setFilter] = useState<string>("all");

  const filtered = useMemo(() => {
    const rev = [...events].reverse();
    return filter === "all" ? rev : rev.filter((e) => e.kind === filter);
  }, [events, filter]);

  if (!open) return null;

  return (
    <aside className="flex w-80 shrink-0 flex-col border-l border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 xl:w-96">
      <div className="flex items-center justify-between border-b border-slate-200 px-3.5 py-2.5 dark:border-slate-800">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
          <Terminal className="h-3.5 w-3.5 text-sky-500" />
          <span>实时遥测事件流（{filtered.length}）</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          title="关闭抽屉"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-slate-100 px-3 py-2 dark:border-slate-800/80">
        {KIND_FILTERS.map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setFilter(k)}
            className={`rounded-full px-2 py-0.5 font-mono text-[10px] transition ${
              filter === k
                ? "bg-sky-600 text-white"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700"
            }`}
          >
            {k === "all" ? "全部" : k}
          </button>
        ))}
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-3">
        {filtered.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">暂无匹配的实时事件</div>
        ) : (
          filtered.map((ev, i) => (
            <div
              key={ev.seq ?? i}
              className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/60"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono font-semibold text-sky-700 dark:text-sky-300">
                  {ev.kind}
                  {ev.role ? ` · ${ev.role}` : ""}
                  {ev.toolName ? ` · ${ev.toolName}` : ""}
                  {ev.phase ? ` (${ev.phase})` : ""}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-slate-400">
                  {ev.durationMs !== undefined ? `${formatMs(ev.durationMs)} · ` : ""}
                  {formatTime(ev.ts).slice(11)}
                </span>
              </div>
              {(ev.argsSummary || ev.resultPreview || ev.text) && (
                <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-all font-mono text-[11px] text-slate-600 dark:text-slate-400">
                  {ev.argsSummary || ev.resultPreview || ev.text}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </aside>
  );
};
