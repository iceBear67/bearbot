import React, { useState } from "react";
import { ChevronDown, ChevronRight, Code2, Eye, Paperclip, Reply, Terminal, Zap } from "lucide-react";
import { formatTime } from "../../api/client";
import { PlatformBadge } from "../Badges";
import type { ChatItem, SessionImage } from "./parseSession";

type UserItem = Extract<ChatItem, { kind: "user" }>;

interface UserMessageBubbleProps {
  item: UserItem;
  streaming?: boolean;
  onPreviewImage?: (img: SessionImage) => void;
}

const ROLE_BADGE: Record<string, { label: string; cls: string }> = {
  admin: { label: "管理员", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  member: { label: "成员", cls: "bg-slate-500/15 text-slate-600 dark:text-slate-300" },
  system: { label: "系统", cls: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300" },
};

const KIND_LABELS: Record<string, string> = {
  steer: "插入指令",
  prompt: "扩展提示",
  applied: "应用通知",
  incident: "故障通知",
  rollback: "回滚通知",
};

export const UserMessageBubble: React.FC<UserMessageBubbleProps> = ({ item, streaming = false, onPreviewImage }) => {
  const [showRaw, setShowRaw] = useState(false);
  const [showContext, setShowContext] = useState(false);

  const turn = item.parsedTurn;
  const isSystemTurn = turn?.role === "system";
  const roleMeta = turn?.role ? ROLE_BADGE[turn.role] : undefined;
  const kindLabel = turn?.kind ? KIND_LABELS[turn.kind] ?? turn.kind : undefined;
  const extraContextCount = (turn?.observedLines.length ?? 0) + (turn?.contexts.length ?? 0);

  return (
    <div className="flex flex-col items-end">
      {/* Metadata row above bubble */}
      <div className="mb-1.5 flex max-w-[88%] flex-wrap items-center justify-end gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
        {turn?.channel?.platform && <PlatformBadge platform={turn.channel.platform} />}
        {turn?.channel?.name && (
          <span className="max-w-44 truncate font-medium text-slate-600 dark:text-slate-300">{turn.channel.name}</span>
        )}
        {roleMeta && (
          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${roleMeta.cls}`}>{roleMeta.label}</span>
        )}
        {kindLabel && (
          <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
            <Zap className="h-2.5 w-2.5" />
            {kindLabel}
            {turn?.extension ? ` · ${turn.extension}` : ""}
          </span>
        )}
        {item.timestamp !== undefined && (
          <span className="font-mono text-[10px] text-slate-400">{formatTime(item.timestamp)}</span>
        )}
        {streaming && (
          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
            进行中
          </span>
        )}
        {turn && (
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            title={showRaw ? "返回对话视图" : "查看原始信封"}
            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <Code2 className="h-3 w-3" />
            <span>{showRaw ? "解析" : "原始"}</span>
          </button>
        )}
      </div>

      {/* Main bubble */}
      <div
        className={`max-w-[85%] rounded-3xl px-4 py-3 text-[14.5px] leading-relaxed shadow-2xs ${
          isSystemTurn
            ? "border border-indigo-200 bg-indigo-50/70 text-slate-800 dark:border-indigo-900/60 dark:bg-indigo-950/35 dark:text-slate-100"
            : "bg-slate-200/75 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
        }`}
      >
        {showRaw || !turn ? (
          <div className="whitespace-pre-wrap break-words font-sans text-sm">{item.rawText || "（空消息）"}</div>
        ) : (
          <div className="space-y-2.5">
            {extraContextCount > 0 && (
              <div className="rounded-xl border border-slate-300/70 bg-white/60 text-xs dark:border-slate-700 dark:bg-slate-900/50">
                <button
                  type="button"
                  onClick={() => setShowContext((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  <span className="inline-flex items-center gap-1">
                    <Eye className="h-3 w-3 opacity-75" />
                    附带上下文（
                    {turn.observedLines.length > 0 ? `${turn.observedLines.length} 条旁观消息` : ""}
                    {turn.observedLines.length > 0 && turn.contexts.length > 0 ? "，" : ""}
                    {turn.contexts.length > 0 ? `${turn.contexts.length} 段注入上下文` : ""}
                    ）
                  </span>
                  {showContext ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                </button>
                {showContext && (
                  <div className="space-y-2 border-t border-slate-200/80 px-2.5 py-2 text-[11px] text-slate-600 dark:border-slate-700/80 dark:text-slate-300">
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
                      <div key={idx} className="rounded-lg bg-slate-100/80 p-2 dark:bg-slate-950/60">
                        {ctx.from && <div className="mb-1 font-mono text-[10px] font-semibold text-slate-500">{ctx.from}</div>}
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
                  <div key={m.id || idx} className={idx > 0 ? "border-t border-slate-300/60 pt-2 dark:border-slate-700/80" : ""}>
                    {(m.from || m.command) && (
                      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                        {m.from && <span className="font-semibold text-slate-800 dark:text-slate-200">{m.from}</span>}
                        {m.command && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300">
                            <Terminal className="h-2.5 w-2.5" />/{m.command} {m.args}
                          </span>
                        )}
                        {m.edited && <span className="text-[10px] opacity-75">已编辑</span>}
                      </div>
                    )}
                    {m.replyTo && (
                      <div className="mb-1.5 flex items-start gap-1.5 rounded-xl border-l-2 border-sky-500 bg-white/60 px-2.5 py-1.5 text-xs text-slate-600 dark:bg-slate-900/50 dark:text-slate-300">
                        <Reply className="mt-0.5 h-3 w-3 shrink-0 opacity-70" />
                        <div className="min-w-0">
                          {m.replyTo.from && <div className="font-medium text-slate-700 dark:text-slate-200">{m.replyTo.from}</div>}
                          <div className="line-clamp-3 whitespace-pre-wrap break-words">{m.replyTo.text}</div>
                        </div>
                      </div>
                    )}
                    {m.text && <div className="whitespace-pre-wrap break-words">{m.text}</div>}
                    {!m.text && m.kind === "reaction" && (
                      <div className="text-xs italic text-slate-600 dark:text-slate-300">表情反馈 {m.emoji}</div>
                    )}
                    {m.attachments.length > 0 && (
                      <div className="mt-1.5 space-y-1 text-xs text-slate-600 dark:text-slate-300">
                        {m.attachments.map((att, aIdx) => (
                          <div key={aIdx} className="inline-flex items-center gap-1.5 rounded-lg bg-white/60 px-2 py-1 dark:bg-slate-900/50">
                            <Paperclip className="h-3 w-3 shrink-0" />
                            <span className="truncate">
                              [{att.type}] {att.name || att.path || "附件"}
                              {att.error ? `（错误：${att.error}）` : ""}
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

        {item.images.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-2">
            {item.images.map((img, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => onPreviewImage?.(img)}
                className="overflow-hidden rounded-xl border border-slate-300/80 transition hover:opacity-90 dark:border-slate-700"
              >
                <img
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={`附件图片 ${idx + 1}`}
                  className="max-h-48 max-w-xs object-contain"
                />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
