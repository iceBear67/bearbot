import React, { useEffect, useMemo, useState } from "react";
import { Terminal, X } from "lucide-react";
import { Chip, Chips, IconButton, SideSheet } from "material/react";
import { formatMs, formatTime } from "../../api/client";
import type { LiveEvent } from "../../api/types";
import { iconHtml } from "../iconHtml";

interface TelemetryDrawerProps {
  open: boolean;
  events: LiveEvent[];
  onClose: () => void;
}

const KIND_FILTERS = ["all", "state", "thinking", "text_delta", "tool_start", "tool_end", "message", "context"] as const;
const DESKTOP_MEDIA_QUERY = "(min-width: 64rem)";

export const TelemetryDrawer: React.FC<TelemetryDrawerProps> = ({ open, events, onClose }) => {
  const [filter, setFilter] = useState<string>("all");
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(DESKTOP_MEDIA_QUERY).matches
      : true,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const filtered = useMemo(() => {
    const rev = [...events].reverse();
    return filter === "all" ? rev : rev.filter((e) => e.kind === filter);
  }, [events, filter]);

  if (isDesktop && !open) return null;

  const filterChips = (
    <Chips
      selection="single"
      onChange={(e) => {
        const val = (e.detail as { value?: string | string[] | null })?.value;
        const picked = Array.isArray(val) ? val[0] : val;
        setFilter(picked || "all");
      }}
    >
      {KIND_FILTERS.map((k) => (
        <Chip key={k} value={k} variant="filter" label={k === "all" ? "全部" : k} selected={filter === k} />
      ))}
    </Chips>
  );

  const eventList = (
    <div className="space-y-2">
      {filtered.length === 0 ? (
        <div className="py-10 text-center text-xs text-md-on-surface-variant">暂无匹配的实时事件</div>
      ) : (
        filtered.map((ev, i) => (
          <div
            key={ev.seq ?? i}
            className="rounded-2xl bg-md-surface-container p-2.5 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono font-semibold text-md-primary">
                {ev.kind}
                {ev.role ? ` · ${ev.role}` : ""}
                {ev.toolName ? ` · ${ev.toolName}` : ""}
                {ev.phase ? ` (${ev.phase})` : ""}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-md-on-surface-variant">
                {ev.durationMs !== undefined ? `${formatMs(ev.durationMs)} · ` : ""}
                {formatTime(ev.ts).slice(11)}
              </span>
            </div>
            {(ev.argsSummary || ev.resultPreview || ev.text) && (
              <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-all font-mono text-[11px] text-md-on-surface-variant">
                {ev.argsSummary || ev.resultPreview || ev.text}
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );

  if (isDesktop) {
    return (
      <aside className="flex h-full w-80 shrink-0 flex-col rounded-2xl bg-md-surface-container-low xl:w-96">
        <div className="flex items-center justify-between px-4 pt-3 pb-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-md-on-surface">
            <Terminal className="h-4 w-4 text-md-primary" />
            <span>实时遥测事件流（{filtered.length}）</span>
          </div>
          <IconButton
            variant="standard"
            size="xs"
            icon={iconHtml(X, 16)}
            ariaLabel="关闭抽屉"
            title="关闭抽屉"
            onClick={onClose}
          />
        </div>
        <div className="px-3.5 pb-2.5">{filterChips}</div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 pb-3.5">{eventList}</div>
      </aside>
    );
  }

  return (
    <SideSheet
      modal
      open={open}
      headline={`实时遥测事件流（${filtered.length}）`}
      width={384}
      onClose={onClose}
    >
      <div className="space-y-3 p-1">
        <div>{filterChips}</div>
        {eventList}
      </div>
    </SideSheet>
  );
};
