import React, { useState } from "react";
import { ChevronDown, ChevronRight, GitBranch, Layers, Terminal } from "lucide-react";
import { Divider } from "material/react";
import { formatNumber, formatShortTime, formatTime } from "../../api/client";
import { ImageThumbnailList } from "../ImageThumbnailList";
import { MarkdownContent } from "./MarkdownContent";
import type { ChatItem, SessionImage } from "./parseSession";
import { useI18n } from "../../i18n";

type DividerItem = Extract<ChatItem, { kind: "divider" }>;
type SummaryItem = Extract<ChatItem, { kind: "summary" }>;
type BashItem = Extract<ChatItem, { kind: "bash" }>;
type CustomItem = Extract<ChatItem, { kind: "custom" }>;
type InternalItem = Extract<ChatItem, { kind: "internal" }>;

export const SessionDividerView: React.FC<{ item: DividerItem }> = ({ item }) => (
  <div className="my-3 flex items-center gap-3 text-[11px] text-md-on-surface-variant">
    <Divider className="flex-1" />
    <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-full bg-md-surface-container px-3 py-0.5 font-mono">
      <span>{item.title}</span>
      {item.detail && <span className="opacity-75">({item.detail})</span>}
      {item.timestamp !== undefined && <span className="opacity-70">· {formatShortTime(item.timestamp)}</span>}
    </div>
    <Divider className="flex-1" />
  </div>
);

export const SummaryCardView: React.FC<{ item: SummaryItem }> = ({ item }) => {
  const [open, setOpen] = useState(false);
  const { t } = useI18n();
  const isCompaction = item.summaryKind === "compaction";
  return (
    <div className="my-3 overflow-hidden rounded-2xl bg-md-tertiary-container/55">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-md-on-tertiary-container transition-colors hover:bg-md-tertiary-container/80"
      >
        <span className="flex items-center gap-1.5">
          {isCompaction ? <Layers className="h-3.5 w-3.5 shrink-0" /> : <GitBranch className="h-3.5 w-3.5 shrink-0" />}
          <span>
            {isCompaction ? t("summary.compaction") : t("summary.branch")}
            {item.tokensBefore !== undefined ? t("summary.tokensBefore", { tokens: formatNumber(item.tokensBefore) }) : ""}
          </span>
        </span>
        <span className="flex items-center gap-2">
          {item.timestamp !== undefined && <span className="font-mono text-[11px] opacity-75">{formatTime(item.timestamp)}</span>}
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {open && (
        <div className="bg-md-surface-container-lowest/85 px-4 py-3 dark:bg-md-surface-container-low">
          <MarkdownContent text={item.summary || t("summary.empty")} className="text-xs leading-6" />
        </div>
      )}
    </div>
  );
};

export const BashCardView: React.FC<{ item: BashItem }> = ({ item }) => {
  const { t } = useI18n();
  return (
  <div className="my-2 overflow-hidden rounded-2xl bg-md-terminal-bg text-md-terminal-fg">
    <div className="flex items-center justify-between bg-md-terminal-header px-3.5 py-1.5 font-mono text-[11px] text-md-terminal-fg/80">
      <span className="flex items-center gap-1.5 truncate">
        <Terminal className="h-3.5 w-3.5 shrink-0 text-[#6dd58c]" />
        <span className="truncate">$ {item.command}</span>
      </span>
      <span className="shrink-0 opacity-75">
        {item.cancelled ? t("bash.cancelled") : item.exitCode !== undefined ? `exit ${item.exitCode}` : ""}
        {item.excludeFromContext ? t("bash.excluded") : ""}
      </span>
    </div>
    {item.output && (
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-xs text-md-terminal-fg">
        {item.output}
      </pre>
    )}
    {item.truncated && (
      <div className="bg-md-terminal-header/70 px-3.5 py-1 text-[11px] text-[#ffb951]">{t("bash.truncated")}</div>
    )}
  </div>
  );
};

export const CustomMessageCard: React.FC<{ item: CustomItem; onPreviewImage?: (img: SessionImage) => void }> = ({
  item,
  onPreviewImage,
}) => {
  const { t } = useI18n();
  return (
  <div className="my-2 rounded-2xl bg-md-surface-container px-3.5 py-2.5 text-xs">
    <div className="mb-1 flex items-center justify-between text-[11px] text-md-on-surface-variant">
      <span className="font-mono font-semibold text-md-on-surface">
        {t("custom.message", { type: item.customType })}
        {!item.display ? t("custom.hidden") : ""}
      </span>
      {item.timestamp !== undefined && <span className="font-mono">{formatTime(item.timestamp)}</span>}
    </div>
    {item.text && <div className="whitespace-pre-wrap break-words text-md-on-surface-variant">{item.text}</div>}
    <ImageThumbnailList
      images={item.images}
      altPrefix={t("custom.imageAlt")}
      btnClassName="overflow-hidden rounded-xl"
      imgClassName="max-h-36 max-w-xs object-contain"
      onPreview={onPreviewImage}
    />
  </div>
  );
};

export const InternalEntryCard: React.FC<{ item: InternalItem }> = ({ item }) => (
  <div className="my-1 rounded-xl bg-md-surface-container-low px-3 py-2 font-mono text-[11px] text-md-on-surface-variant">
    <div className="flex items-center justify-between">
      <span className="font-semibold">{item.entryType}</span>
      {item.timestamp !== undefined && <span>{formatTime(item.timestamp)}</span>}
    </div>
    <div className="mt-1 truncate opacity-80">{item.preview}</div>
  </div>
);
