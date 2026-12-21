import React, { useState } from "react";
import { ChevronDown, ChevronRight, GitBranch, Layers, Terminal } from "lucide-react";
import { formatNumber, formatTime } from "../../api/client";
import { MarkdownContent } from "./MarkdownContent";
import type { ChatItem, SessionImage } from "./parseSession";

type DividerItem = Extract<ChatItem, { kind: "divider" }>;
type SummaryItem = Extract<ChatItem, { kind: "summary" }>;
type BashItem = Extract<ChatItem, { kind: "bash" }>;
type CustomItem = Extract<ChatItem, { kind: "custom" }>;
type InternalItem = Extract<ChatItem, { kind: "internal" }>;

export const SessionDividerView: React.FC<{ item: DividerItem }> = ({ item }) => (
  <div className="my-3 flex items-center gap-3 text-[11px] text-slate-400 dark:text-slate-500">
    <div className="h-px flex-1 bg-slate-200/80 dark:bg-slate-800" />
    <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-full border border-slate-200/80 bg-white/80 px-3 py-0.5 font-mono dark:border-slate-800 dark:bg-slate-900/80">
      <span>{item.title}</span>
      {item.detail && <span className="text-slate-400">({item.detail})</span>}
      {item.timestamp !== undefined && <span className="opacity-75">· {formatTime(item.timestamp).slice(5, 16)}</span>}
    </div>
    <div className="h-px flex-1 bg-slate-200/80 dark:bg-slate-800" />
  </div>
);

export const SummaryCardView: React.FC<{ item: SummaryItem }> = ({ item }) => {
  const [open, setOpen] = useState(false);
  const isCompaction = item.summaryKind === "compaction";
  return (
    <div className="my-3 overflow-hidden rounded-xl border border-indigo-200/80 bg-indigo-50/40 dark:border-indigo-900/60 dark:bg-indigo-950/20">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs font-medium text-indigo-800 hover:bg-indigo-100/50 dark:text-indigo-300 dark:hover:bg-indigo-950/40"
      >
        <span className="flex items-center gap-1.5">
          {isCompaction ? <Layers className="h-3.5 w-3.5 shrink-0" /> : <GitBranch className="h-3.5 w-3.5 shrink-0" />}
          <span>
            {isCompaction ? "已压缩历史上下文" : "分支摘要"}
            {item.tokensBefore !== undefined ? `（压缩前约 ${formatNumber(item.tokensBefore)} tokens）` : ""}
          </span>
        </span>
        <span className="flex items-center gap-2">
          {item.timestamp !== undefined && <span className="font-mono text-[11px] opacity-70">{formatTime(item.timestamp)}</span>}
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {open && (
        <div className="border-t border-indigo-200/60 bg-white/70 px-4 py-3 dark:border-indigo-900/50 dark:bg-slate-950/50">
          <MarkdownContent text={item.summary || "（无摘要内容）"} className="text-xs leading-6" />
        </div>
      )}
    </div>
  );
};

export const BashCardView: React.FC<{ item: BashItem }> = ({ item }) => (
  <div className="my-2 overflow-hidden rounded-xl border border-slate-200 bg-slate-900 text-slate-100 dark:border-slate-700 dark:bg-slate-950">
    <div className="flex items-center justify-between border-b border-slate-800 bg-slate-800/80 px-3.5 py-1.5 font-mono text-[11px] text-slate-300">
      <span className="flex items-center gap-1.5 truncate">
        <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
        <span className="truncate">$ {item.command}</span>
      </span>
      <span className="shrink-0 text-slate-400">
        {item.cancelled ? "已取消" : item.exitCode !== undefined ? `exit ${item.exitCode}` : ""}
        {item.excludeFromContext ? " · 未入上下文" : ""}
      </span>
    </div>
    {item.output && (
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-xs text-slate-200">
        {item.output}
      </pre>
    )}
    {item.truncated && (
      <div className="border-t border-slate-800 px-3.5 py-1 text-[11px] text-amber-300">输出已截断</div>
    )}
  </div>
);

export const CustomMessageCard: React.FC<{ item: CustomItem; onPreviewImage?: (img: SessionImage) => void }> = ({
  item,
  onPreviewImage,
}) => (
  <div className="my-2 rounded-xl border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-900/60">
    <div className="mb-1 flex items-center justify-between text-[11px] text-slate-500">
      <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
        扩展消息 · {item.customType}
        {!item.display ? "（隐藏）" : ""}
      </span>
      {item.timestamp !== undefined && <span className="font-mono">{formatTime(item.timestamp)}</span>}
    </div>
    {item.text && <div className="whitespace-pre-wrap break-words text-slate-700 dark:text-slate-300">{item.text}</div>}
    {item.images.length > 0 && (
      <div className="mt-2 flex flex-wrap gap-2">
        {item.images.map((img, idx) => (
          <button
            key={idx}
            type="button"
            onClick={() => onPreviewImage?.(img)}
            className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700"
          >
            <img src={`data:${img.mimeType};base64,${img.data}`} alt="扩展图片" className="max-h-36 max-w-xs object-contain" />
          </button>
        ))}
      </div>
    )}
  </div>
);

export const InternalEntryCard: React.FC<{ item: InternalItem }> = ({ item }) => (
  <div className="my-1 rounded-lg border border-dashed border-slate-200 bg-slate-50/50 px-3 py-2 font-mono text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-400">
    <div className="flex items-center justify-between">
      <span className="font-semibold">{item.entryType}</span>
      {item.timestamp !== undefined && <span>{formatTime(item.timestamp)}</span>}
    </div>
    <div className="mt-1 truncate opacity-80">{item.preview}</div>
  </div>
);
