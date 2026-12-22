import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Pause, Play, RefreshCw, Search } from "lucide-react";
import { apiRequest } from "../api/client";
import { useWSTopic, type WSEvent } from "../api/ws";

export const AuditLogsPage: React.FC = () => {
  const [target, setTarget] = useState("daemon");
  const [recoveryId, setRecoveryId] = useState("");
  const [lineLimit, setLineLimit] = useState(200);
  const [lines, setLines] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [paused, setPaused] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [logErr, setLogErr] = useState<string | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const logContentRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const lineLimitRef = useRef(lineLimit);
  lineLimitRef.current = lineLimit;

  const effectiveTarget = target === "recovery" ? (recoveryId.trim() ? `recovery:${recoveryId.trim()}` : "") : target;

  const loadLogTail = useCallback(async () => {
    if (!effectiveTarget) {
      setLines([]);
      return;
    }
    if (!pausedRef.current) {
      autoFollowRef.current = true;
      setAtBottom(true);
    }
    try {
      const res = await apiRequest<{ lines: string[] }>(`/logs?target=${encodeURIComponent(effectiveTarget)}&n=${lineLimit}`);
      setLines(res.lines ?? []);
      setLogErr(null);
    } catch (e) {
      setLogErr(e instanceof Error ? e.message : String(e));
      setLines([]);
    }
  }, [effectiveTarget, lineLimit]);

  useEffect(() => {
    void loadLogTail();
  }, [loadLogTail]);

  const onLogEvent = useCallback((ev: WSEvent) => {
    const payload = ev.data as { line?: string } | null;
    if (!payload?.line) return;
    setLines((prev) => {
      const next = [...prev, payload.line!];
      const limit = lineLimitRef.current;
      return next.length > Math.max(limit * 2, 1000) ? next.slice(-limit) : next;
    });
  }, []);

  useWSTopic(effectiveTarget ? `logs:${effectiveTarget}` : null, onLogEvent);

  const filteredLines = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter((l) => l.toLowerCase().includes(q));
  }, [lines, filter]);

  const scrollLogsToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = logBoxRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    setAtBottom(true);
    setPaused(false);
    if (behavior === "smooth") {
      el.scrollTo({ top: el.scrollHeight, behavior });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleLogScroll = useCallback(() => {
    const el = logBoxRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 48;
    autoFollowRef.current = nearBottom;
    setAtBottom(nearBottom);
  }, []);

  useLayoutEffect(() => {
    if (paused || !autoFollowRef.current) return;
    const el = logBoxRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
  }, [filteredLines, paused]);

  useEffect(() => {
    const content = logContentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pausedRef.current || !autoFollowRef.current) return;
      const el = logBoxRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
        <select
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium dark:border-slate-700 dark:bg-slate-950"
        >
          <option value="daemon">daemon</option>
          <option value="gateway">gateway</option>
          <option value="agent">agent</option>
          <option value="ui">ui</option>
          <option value="vault">vault</option>
          <option value="recovery">recovery:&lt;故障id&gt;</option>
        </select>
        {target === "recovery" && (
          <input
            type="text"
            value={recoveryId}
            onChange={(e) => setRecoveryId(e.target.value)}
            placeholder="inc-2026..."
            className="w-44 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
          />
        )}
        <select
          value={lineLimit}
          onChange={(e) => setLineLimit(Number(e.target.value))}
          className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950"
        >
          <option value={100}>100 行</option>
          <option value={200}>200 行</option>
          <option value={500}>500 行</option>
          <option value={1000}>1000 行</option>
        </select>
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="关键字过滤与高亮..."
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-950"
          />
        </div>
        <button
          type="button"
          onClick={() => {
            if (paused) {
              scrollLogsToBottom("auto");
            } else {
              setPaused(true);
            }
          }}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
        >
          {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          {paused ? "恢复滚动" : "暂停滚动"}
        </button>
        <button
          type="button"
          onClick={loadLogTail}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
        >
          <RefreshCw className="h-3.5 w-3.5" /> 刷新
        </button>
      </div>

      {logErr && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          {logErr}
        </div>
      )}

      <div className="relative">
        <div
          ref={logBoxRef}
          onScroll={handleLogScroll}
          className="h-[calc(100vh-11rem)] overflow-auto rounded-xl border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-5 text-slate-200 dark:border-slate-800"
        >
          <div ref={logContentRef}>
            {filteredLines.length === 0 ? (
              <div className="text-slate-500">暂无日志内容</div>
            ) : (
              filteredLines.map((line, i) => (
                <div key={i} className="whitespace-pre-wrap break-all py-0.5 hover:bg-slate-900">
                  {filter.trim() ? highlightMatch(line, filter.trim()) : line}
                </div>
              ))
            )}
          </div>
        </div>
        {!atBottom && filteredLines.length > 0 && (
          <button
            type="button"
            onClick={() => scrollLogsToBottom("smooth")}
            title="回到底部最新日志"
            className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-900/95 px-3 py-1.5 text-xs font-medium text-slate-200 shadow-md backdrop-blur-xs transition hover:bg-slate-800"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            <span>回到底部</span>
          </button>
        )}
      </div>
    </div>
  );
};

function highlightMatch(line: string, query: string): React.ReactNode {
  const idx = line.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return line;
  return (
    <>
      {line.slice(0, idx)}
      <mark className="rounded bg-amber-400/30 px-0.5 text-amber-200">{line.slice(idx, idx + query.length)}</mark>
      {line.slice(idx + query.length)}
    </>
  );
}
