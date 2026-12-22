import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Pause, Play, RefreshCw } from "lucide-react";
import { Button, Search, Select, SelectOption, TextField } from "material/react";
import { apiRequest } from "../api/client";
import { useWSTopic, type WSEvent } from "../api/ws";
import { iconHtml } from "../components/iconHtml";
import { TonalCard } from "../components/TonalCard";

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
      const res = await apiRequest<{ lines: string[] }>(
        `/logs?target=${encodeURIComponent(effectiveTarget)}&n=${lineLimit}`,
      );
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
    <div className="flex h-full min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <TonalCard tone="low" padding="sm" className="w-full shrink-0 rounded-[24px]!">
        <div className="flex flex-wrap items-center gap-2.5">
          <Select
            variant="filled"
            density="compact"
            label="日志源"
            value={target}
            className="w-40"
            onChange={(e) => {
              if (e.detail.value) setTarget(e.detail.value);
            }}
          >
            <SelectOption value="daemon" label="daemon" />
            <SelectOption value="gateway" label="gateway" />
            <SelectOption value="agent" label="agent" />
            <SelectOption value="ui" label="ui" />
            <SelectOption value="vault" label="vault" />
            <SelectOption value="recovery" label="recovery:<故障id>" />
          </Select>

          {target === "recovery" && (
            <TextField
              variant="filled"
              density="compact"
              label="故障 ID"
              placeholder="inc-2026..."
              value={recoveryId}
              className="w-44"
              onInput={(e) => setRecoveryId(e.detail.value)}
            />
          )}

          <Select
            variant="filled"
            density="compact"
            label="行数"
            value={String(lineLimit)}
            className="w-36"
            onChange={(e) => {
              const n = Number(e.detail.value);
              if (Number.isFinite(n) && n > 0) setLineLimit(n);
            }}
          >
            <SelectOption value="100" label="100 行" />
            <SelectOption value="200" label="200 行" />
            <SelectOption value="500" label="500 行" />
            <SelectOption value="1000" label="1000 行" />
          </Select>

          <div className="min-w-[180px] flex-1 basis-full sm:basis-auto">
            <Search
              placeholder="关键字过滤与高亮..."
              value={filter}
              className="w-full"
              onInput={(e) => setFilter((e.detail as { value?: string })?.value ?? "")}
            />
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              variant={paused ? "filled" : "tonal"}
              size="s"
              icon={iconHtml(paused ? Play : Pause, 16)}
              onClick={() => {
                if (paused) {
                  scrollLogsToBottom("auto");
                } else {
                  setPaused(true);
                }
              }}
            >
              {paused ? "恢复滚动" : "暂停滚动"}
            </Button>
            <Button variant="tonal" size="s" icon={iconHtml(RefreshCw, 16)} onClick={() => void loadLogTail()}>
              刷新
            </Button>
          </div>
        </div>
      </TonalCard>

      {logErr && (
        <div className="shrink-0 rounded-2xl bg-md-error-container px-4 py-2.5 text-xs text-md-on-error-container">
          {logErr}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={logBoxRef}
          onScroll={handleLogScroll}
          className="min-h-0 flex-1 overflow-auto rounded-[24px] bg-md-terminal-bg p-3.5 font-mono text-xs leading-5 text-md-terminal-fg sm:p-4"
        >
          <div ref={logContentRef}>
            {filteredLines.length === 0 ? (
              <div className="text-md-terminal-fg/55">暂无日志内容</div>
            ) : (
              filteredLines.map((line, i) => (
                <div key={i} className="whitespace-pre-wrap break-all rounded px-1 py-0.5 hover:bg-white/5">
                  {filter.trim() ? highlightMatch(line, filter.trim()) : line}
                </div>
              ))
            )}
          </div>
        </div>
        {!atBottom && filteredLines.length > 0 && (
          <div className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2">
            <Button
              variant="elevated"
              size="xs"
              icon={iconHtml(ArrowDown, 15)}
              onClick={() => scrollLogsToBottom("smooth")}
            >
              回到底部
            </Button>
          </div>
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
      <mark className="rounded bg-[#ffb951]/30 px-0.5 text-[#ffdfb0]">{line.slice(idx, idx + query.length)}</mark>
      {line.slice(idx + query.length)}
    </>
  );
}
