import React, { useState } from "react";
import { ChevronDown, ChevronRight, Code2, Eye, Paperclip, Reply, Terminal, Zap } from "lucide-react";
import { formatTime } from "../../api/client";
import { PlatformBadge } from "../Badges";
import { ImageThumbnailList } from "../ImageThumbnailList";
import type { ChatItem, SessionImage } from "./parseSession";
import { useI18n, type MessageKey } from "../../i18n";

type UserItem = Extract<ChatItem, { kind: "user" }>;

interface UserMessageBubbleProps {
  item: UserItem;
  streaming?: boolean;
  onPreviewImage?: (img: SessionImage) => void;
}

const ROLE_BADGE: Record<string, { labelKey: MessageKey; cls: string }> = {
  admin: { labelKey: "user.role.admin", cls: "bg-md-primary-container text-md-on-primary-container" },
  member: { labelKey: "user.role.member", cls: "bg-md-surface-container-highest text-md-on-surface-variant" },
  system: { labelKey: "user.role.system", cls: "bg-md-tertiary-container text-md-on-tertiary-container" },
};

const KIND_LABELS: Record<string, MessageKey> = {
  steer: "user.kind.steer",
  prompt: "user.kind.prompt",
  applied: "user.kind.applied",
  incident: "user.kind.incident",
  rollback: "user.kind.rollback",
};

export const UserMessageBubble: React.FC<UserMessageBubbleProps> = ({ item, streaming = false, onPreviewImage }) => {
  const [showRaw, setShowRaw] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const { t } = useI18n();

  const turn = item.parsedTurn;
  const isSystemTurn = turn?.role === "system";
  const roleMeta = turn?.role ? ROLE_BADGE[turn.role] : undefined;
  const kindLabel = turn?.kind ? (KIND_LABELS[turn.kind] ? t(KIND_LABELS[turn.kind]) : turn.kind) : undefined;
  const extraContextCount = (turn?.observedLines.length ?? 0) + (turn?.contexts.length ?? 0);

  return (
    <div className="flex flex-col items-end">
      {/* Metadata row above bubble */}
      <div className="mb-1.5 flex max-w-[94%] flex-wrap items-center justify-end gap-1.5 text-[11px] text-md-on-surface-variant sm:max-w-[88%]">
        {turn?.channel?.platform && <PlatformBadge platform={turn.channel.platform} />}
        {turn?.channel?.name && (
          <span className="max-w-44 truncate font-medium text-md-on-surface">{turn.channel.name}</span>
        )}
        {roleMeta && (
          <span className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${roleMeta.cls}`}>{t(roleMeta.labelKey)}</span>
        )}
        {kindLabel && (
          <span className="inline-flex items-center gap-0.5 rounded-md bg-md-warning-container px-1.5 py-0.5 text-[10px] font-medium text-md-on-warning-container">
            <Zap className="h-2.5 w-2.5" />
            {kindLabel}
            {turn?.extension ? ` · ${turn.extension}` : ""}
          </span>
        )}
        {item.timestamp !== undefined && (
          <span className="font-mono text-[10px] text-md-on-surface-variant/80">{formatTime(item.timestamp)}</span>
        )}
        {streaming && (
          <span className="rounded-full bg-md-primary-container px-2 py-0.5 text-[10px] font-medium text-md-on-primary-container">
            {t("user.streaming")}
          </span>
        )}
        {turn && (
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            title={showRaw ? t("user.rawHide") : t("user.rawShow")}
            className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] text-md-on-surface-variant transition-colors hover:bg-md-surface-container-high hover:text-md-on-surface"
          >
            <Code2 className="h-3 w-3" />
            <span>{showRaw ? t("user.parsed") : t("user.raw")}</span>
          </button>
        )}
      </div>

      {/* Main bubble */}
      <div
        className={`max-w-[92%] rounded-[24px] rounded-tr-md px-4 py-3 text-[14.5px] leading-relaxed sm:max-w-[85%] ${
          isSystemTurn
            ? "bg-md-tertiary-container/60 text-md-on-tertiary-container"
            : "bg-md-secondary-container text-md-on-secondary-container"
        }`}
      >
        {showRaw || !turn ? (
          <div className="whitespace-pre-wrap break-words font-sans text-sm">{item.rawText || t("user.empty")}</div>
        ) : (
          <div className="space-y-2.5">
            {extraContextCount > 0 && (
              <div className="rounded-2xl bg-md-surface-container-lowest/75 text-xs dark:bg-md-surface-container-low/75">
                <button
                  type="button"
                  onClick={() => setShowContext((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[11px] font-medium text-md-on-surface-variant hover:text-md-on-surface"
                >
                  <span className="inline-flex items-center gap-1">
                    <Eye className="h-3 w-3 opacity-75" />
                    {t("user.contextTitle", {
                      summary: [
                        turn.observedLines.length > 0 ? t("user.observed", { count: turn.observedLines.length }) : "",
                        turn.contexts.length > 0 ? t("user.contexts", { count: turn.contexts.length }) : "",
                      ]
                        .filter(Boolean)
                        .join(t("user.contextSeparator")),
                    })}
                  </span>
                  {showContext ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                </button>
                {showContext && (
                  <div className="space-y-2 px-3 py-2 text-[11px] text-md-on-surface-variant">
                    {turn.observedLines.length > 0 && (
                      <div className="max-h-48 space-y-1 overflow-y-auto font-mono">
                        {turn.observedLines.map((line, idx) => (
                          <div key={idx} className="whitespace-pre-wrap break-words">
                            {line}
                          </div>
                        ))}
                      </div>
                    )}
                    {turn.contexts.map((ctx, idx) => (
                      <div key={idx} className="rounded-xl bg-md-surface-container p-2">
                        {ctx.from && <div className="mb-1 font-mono text-[10px] font-semibold opacity-80">{ctx.from}</div>}
                        <div className="whitespace-pre-wrap break-words">{ctx.text}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {turn.messages.length > 0 && (
              <div className="space-y-2.5">
                {turn.messages.map((m, idx) => (
                  <div key={m.id || idx} className={idx > 0 ? "border-t border-current/15 pt-2" : ""}>
                    {(m.from || m.command) && (
                      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] opacity-85">
                        {m.from && <span className="font-semibold">{m.from}</span>}
                        {m.command && (
                          <span className="inline-flex items-center gap-0.5 rounded-md bg-md-warning-container px-1.5 py-0.5 font-mono text-[10px] text-md-on-warning-container">
                            <Terminal className="h-2.5 w-2.5" />/{m.command} {m.args}
                          </span>
                        )}
                        {m.edited && <span className="text-[10px] opacity-75">{t("user.edited")}</span>}
                      </div>
                    )}
                    {m.replyTo && (
                      <div className="mb-1.5 flex items-start gap-1.5 rounded-xl border-l-3 border-md-primary bg-md-surface-container-lowest/65 px-2.5 py-1.5 text-xs text-md-on-surface-variant dark:bg-md-surface-container-low/65">
                        <Reply className="mt-0.5 h-3 w-3 shrink-0 opacity-70" />
                        <div className="min-w-0">
                          {m.replyTo.from && <div className="font-medium text-md-on-surface">{m.replyTo.from}</div>}
                          <div className="line-clamp-3 whitespace-pre-wrap break-words">{m.replyTo.text}</div>
                        </div>
                      </div>
                    )}
                    {m.text && <div className="whitespace-pre-wrap break-words">{m.text}</div>}
                    {!m.text && m.kind === "reaction" && (
                      <div className="text-xs italic opacity-80">{t("user.reaction", { emoji: m.emoji ?? "" })}</div>
                    )}
                    {m.attachments.length > 0 && (
                      <div className="mt-1.5 space-y-1 text-xs">
                        {m.attachments.map((att, aIdx) => (
                          <div key={aIdx} className="inline-flex max-w-full items-center gap-1.5 rounded-xl bg-md-surface-container-lowest/65 px-2.5 py-1 dark:bg-md-surface-container-low/65">
                            <Paperclip className="h-3 w-3 shrink-0" />
                            <span className="truncate">
                              [{att.type}] {att.name || att.path || t("user.attachment")}
                              {att.error ? t("user.attachmentError", { err: att.error ?? "" }) : ""}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {turn.promptText !== undefined && (
              <div className="whitespace-pre-wrap break-words">{turn.promptText}</div>
            )}

            {turn.systemBody !== undefined && (
              <div className="whitespace-pre-wrap break-words text-sm">{turn.systemBody}</div>
            )}
          </div>
        )}

        <ImageThumbnailList
          images={item.images}
          altPrefix={t("user.imageAlt")}
          className="mt-2.5"
          btnClassName="overflow-hidden rounded-2xl transition hover:opacity-90"
          imgClassName="max-h-48 max-w-xs object-contain"
          onPreview={onPreviewImage}
        />
      </div>
    </div>
  );
};
