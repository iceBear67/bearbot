import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, RefreshCw } from "lucide-react";
import { Button, Search, Select, SelectOption, TextField } from "material/react";
import { apiRequest } from "../api/client";
import { useWSTopic, type WSEvent } from "../api/ws";
import { AlertBanner } from "../components/AlertBanner";
import { iconHtml } from "../components/iconHtml";
import { ScrollToBottomButton } from "../components/ScrollToBottomButton";
import { useAutoFollowScroll } from "../components/session/useAutoFollowScroll";
import { TonalCard } from "../components/TonalCard";
import { errMsg } from "../hooks/errMsg";
import { useI18n } from "../i18n";

export const AuditLogsPage: React.FC = () => {
  const { t } = useI18n();
  const [target, setTarget] = useState("daemon");
  const [recoveryId, setRecoveryId] = useState("");
  const [lineLimit, setLineLimit] = useState(200);
  const [lines, setLines] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [paused, setPaused] = useState(false);
  const [logErr, setLogErr] = useState<string | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const lineLimitRef = useRef(lineLimit);
  lineLimitRef.current = lineLimit;

  const effectiveTarget = target === "recovery" ? (recoveryId.trim() ? `recovery:${recoveryId.trim()}` : "") : target;

  const filteredLines = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? lines.filter((l) => l.toLowerCase().includes(q)) : lines;
  }, [lines, filter]);

  const scroll = useAutoFollowScroll<HTMLDivElement>({
    threshold: 48,
    paused,
    deps: [filteredLines],
  });
  const { enableAutoFollow, scrollToBottom } = scroll;

  const loadLogTail = useCallback(async () => {
    if (!effectiveTarget) {
      setLines([]);
      return;
    }
    if (!pausedRef.current) enableAutoFollow();
    try {
      const res = await apiRequest<{ lines: string[] }>(
        `/logs?target=${encodeURIComponent(effectiveTarget)}&n=${lineLimit}`,
      );
      setLines(res.lines ?? []);
      setLogErr(null);
    } catch (e) {
      setLogErr(errMsg(e));
      setLines([]);
    }
  }, [effectiveTarget, lineLimit, enableAutoFollow]);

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

  const resumeAndScroll = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      setPaused(false);
      scrollToBottom(behavior);
    },
    [scrollToBottom],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <TonalCard tone="low" padding="sm" className="w-full shrink-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <Select
            variant="filled"
            density="compact"
            label={t("logs.source")}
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
            <SelectOption value="recovery" label={t("logs.sourceRecovery")} />
          </Select>

          {target === "recovery" && (
            <TextField
              variant="filled"
              density="compact"
              label={t("logs.incidentId")}
              placeholder="inc-2026..."
              value={recoveryId}
              className="w-44"
              onInput={(e) => setRecoveryId(e.detail.value)}
            />
          )}

          <Select
            variant="filled"
            density="compact"
            label={t("logs.lines")}
            value={String(lineLimit)}
            className="w-36"
            onChange={(e) => {
              const n = Number(e.detail.value);
              if (Number.isFinite(n) && n > 0) setLineLimit(n);
            }}
          >
            <SelectOption value="100" label={t("logs.linesOption", { count: 100 })} />
            <SelectOption value="200" label={t("logs.linesOption", { count: 200 })} />
            <SelectOption value="500" label={t("logs.linesOption", { count: 500 })} />
            <SelectOption value="1000" label={t("logs.linesOption", { count: 1000 })} />
          </Select>

          <div className="min-w-[180px] flex-1 basis-full sm:basis-auto">
            <Search
              placeholder={t("logs.filterPlaceholder")}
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
                if (paused) resumeAndScroll("auto");
                else setPaused(true);
              }}
            >
              {paused ? t("logs.resume") : t("logs.pause")}
            </Button>
            <Button variant="tonal" size="s" icon={iconHtml(RefreshCw, 16)} onClick={() => void loadLogTail()}>
              {t("common.refresh")}
            </Button>
          </div>
        </div>
      </TonalCard>

      {logErr && <AlertBanner className="shrink-0">{logErr}</AlertBanner>}

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scroll.scrollRef}
          onScroll={scroll.onScroll}
          className="min-h-0 flex-1 overflow-auto rounded-[24px] bg-md-terminal-bg p-3.5 font-mono text-xs leading-5 text-md-terminal-fg sm:p-4"
        >
          <div ref={scroll.contentRef}>
            {filteredLines.length === 0 ? (
              <div className="text-md-terminal-fg/55">{t("logs.empty")}</div>
            ) : (
              filteredLines.map((line, i) => (
                <div key={i} className="whitespace-pre-wrap break-all rounded px-1 py-0.5 hover:bg-white/5">
                  {filter.trim() ? highlightMatch(line, filter.trim()) : line}
                </div>
              ))
            )}
          </div>
        </div>
        <ScrollToBottomButton
          visible={!scroll.atBottom && filteredLines.length > 0}
          onClick={() => resumeAndScroll("smooth")}
        />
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
