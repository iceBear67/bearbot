'use client';

import type { ReactNode } from 'react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { withBasePath } from '@/lib/base-path';

export interface ScenarioStepMeta {
  tag: string;
  title: string;
  caption: string;
  durationMs: number;
}

export interface ScenarioDefinition {
  id: string;
  channelTitle: string;
  steps: ScenarioStepMeta[];
  renderMessages: (step: number, stepElapsedMs: number) => ReactNode;
}

export function TypingDots() {
  return (
    <span className="inline-flex items-center gap-0.5 pl-0.5" aria-hidden>
      {[0, 160, 320].map((delay) => (
        <span
          key={delay}
          className="animate-typing-dot size-1 rounded-full bg-current"
          style={delay ? { animationDelay: `${delay}ms` } : undefined}
        />
      ))}
    </span>
  );
}

export function TimeStamp({ text, animate = false }: { text: string; animate?: boolean }) {
  return (
    <div className={`${animate ? 'animate-chat-divider ' : ''}text-center text-[11px] text-fd-muted-foreground`}>
      {text}
    </div>
  );
}

export function BotCard({
  header,
  right,
  headerClass = 'text-[11px] text-fd-muted-foreground',
  children,
}: {
  header: ReactNode;
  right?: ReactNode;
  headerClass?: string;
  children: ReactNode;
}) {
  return (
    <div className="animate-chat-msg-delay w-full max-w-md rounded-2xl border border-fd-border bg-fd-card p-3.5 shadow-2xs">
      <div className={`flex items-center justify-between gap-2 ${headerClass}`}>
        {header}
        {right}
      </div>
      {children}
    </div>
  );
}

export function StatusPill({ children }: { children: ReactNode }) {
  return (
    <div className="animate-chat-msg-delay inline-flex flex-wrap items-center gap-2 rounded-xl border border-fd-border bg-fd-card px-3 py-1.5 text-[11px] text-fd-muted-foreground">
      {children}
    </div>
  );
}

export function CodeBlock({ children }: { children: ReactNode }) {
  return (
    <code className="mt-2 block overflow-x-auto rounded-lg bg-fd-muted px-2.5 py-1.5 font-mono text-xs text-fd-foreground">
      {children}
    </code>
  );
}

export function VaultTokenPill({ token }: { token: string }) {
  return (
    <span
      title="由 bearbot 凭据库签发的占位令牌，真实凭据从不进入模型上下文"
      className="inline-flex items-center gap-1 rounded-md border border-amber-400/70 bg-amber-400/20 px-1.5 py-0.5 font-mono text-xs font-semibold text-amber-200 dark:border-amber-600/60 dark:bg-amber-500/20 dark:text-amber-900"
    >
      <KeyRound className="size-3 shrink-0" />
      {token}
    </span>
  );
}

export function VaultTokenHint() {
  return (
    <span className="inline-flex items-center gap-1 pr-1 text-[11px] text-amber-600 dark:text-amber-400">
      <ShieldCheck className="size-3 shrink-0" />
      bbv1_ 为凭据库占位令牌，真实密钥仅由 bearbot-vault 在出站时替换
    </span>
  );
}

export function CheckBadge({ label = 'check 通过' }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
      <CheckCircle2 className="size-3" />
      {label}
    </span>
  );
}

export function UserBubble({
  sender,
  tone = 'primary',
  animate = true,
  hint,
  children,
}: {
  sender: string;
  tone?: 'primary' | 'secondary';
  animate?: boolean;
  hint?: ReactNode;
  children: ReactNode;
}) {
  const bubbleClass =
    tone === 'primary'
      ? 'bg-fd-primary text-fd-primary-foreground'
      : 'bg-slate-900 text-slate-50 dark:bg-slate-200 dark:text-slate-950';

  return (
    <div className={`${animate ? 'animate-chat-msg ' : ''}flex flex-col items-end gap-1`}>
      <span className="pr-1 text-[11px] text-fd-muted-foreground">{sender}</span>
      <div
        className={`max-w-[90%] rounded-2xl rounded-br-md px-4 py-2.5 text-sm leading-6 shadow-xs ${bubbleClass}`}
      >
        {children}
      </div>
      {hint}
    </div>
  );
}

export function UserTypingSkeleton({
  sender,
  lines = 2,
}: {
  sender: string;
  lines?: 1 | 2;
}) {
  return (
    <div
      className="animate-chat-msg flex flex-col items-end gap-1"
      aria-label={`${sender} 正在输入`}
    >
      <span className="inline-flex items-center gap-1 pr-1 text-[11px] text-fd-muted-foreground">
        <span>{sender}</span>
        <span>·</span>
        <span>正在输入</span>
        <TypingDots />
      </span>
      <div className="flex max-w-[90%] flex-col gap-2 rounded-2xl rounded-br-md border border-dashed border-fd-border/90 bg-fd-muted/65 px-4 py-3 shadow-2xs">
        <span className="h-2.5 w-48 animate-pulse rounded-full bg-fd-foreground/15 sm:w-56" />
        {lines === 2 && (
          <span
            className="h-2.5 w-32 animate-pulse rounded-full bg-fd-foreground/15 sm:w-40"
            style={{ animationDelay: '180ms' }}
          />
        )}
      </div>
    </div>
  );
}

export function BotBubble({
  sender = 'bearbot',
  delayed = false,
  extra,
  children,
}: {
  sender?: string;
  delayed?: boolean;
  extra?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={`${delayed ? 'animate-chat-msg-delay' : 'animate-chat-msg'} flex flex-col items-start gap-2`}
    >
      <span className="pl-1 text-[11px] text-fd-muted-foreground">{sender}</span>
      <div className="max-w-[90%] rounded-2xl rounded-bl-md border border-fd-border/70 bg-fd-muted/65 px-4 py-2.5 text-sm leading-6">
        {children}
      </div>
      {extra}
    </div>
  );
}

export function ThinkingIndicator({ text, delayed = false }: { text: string; delayed?: boolean }) {
  return (
    <div
      className={`${delayed ? 'animate-chat-msg-delay' : 'animate-chat-msg'} flex items-center gap-2.5 pl-1 text-xs text-fd-muted-foreground`}
    >
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400">
        <Sparkles className="size-3.5 animate-pulse" />
      </span>
      <span className="inline-flex items-center gap-1">
        {text}
        <TypingDots />
      </span>
    </div>
  );
}

export function SystemDivider({ text }: { text: string }) {
  return (
    <div className="animate-chat-divider flex items-center gap-3 py-1">
      <span className="h-px flex-1 bg-fd-border/70" />
      <span className="inline-flex items-center gap-1.5 rounded-full border border-fd-border/80 bg-fd-card px-2.5 py-0.5 text-[11px] text-fd-muted-foreground">
        <RefreshCw className="size-3 text-emerald-500" />
        {text}
      </span>
      <span className="h-px flex-1 bg-fd-border/70" />
    </div>
  );
}

export function computeStepTimings(steps: ScenarioStepMeta[]) {
  const starts: number[] = [];
  let total = 0;
  for (const item of steps) {
    starts.push(total);
    total += item.durationMs;
  }
  return { starts, total };
}

export function getStepAtElapsed(starts: number[], elapsedMs: number): number {
  for (let i = starts.length - 1; i >= 0; i--) {
    if (elapsedMs >= starts[i]) return i;
  }
  return 0;
}

interface ScenarioWindowProps {
  scenario: ScenarioDefinition;
  elapsedMs: number;
  runId: number;
  onPrevScenario?: () => void;
  onNextScenario?: () => void;
  onReplay?: () => void;
  interactive?: boolean;
  standby?: boolean;
  staticView?: boolean;
}

export function ScenarioWindow({
  scenario,
  elapsedMs,
  runId,
  onPrevScenario,
  onNextScenario,
  onReplay,
  interactive = true,
  standby = false,
  staticView = false,
}: ScenarioWindowProps) {
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const { starts } = computeStepTimings(scenario.steps);
  const step = getStepAtElapsed(starts, elapsedMs);
  const stepElapsedMs = Math.max(0, elapsedMs - starts[step]);

  // 静态展示或退出快照在绘制前同步定位到底部，避免切换时产生滚动闪烁
  useLayoutEffect(() => {
    if (standby || !staticView) return;
    const el = chatScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [step, runId, scenario.id, standby, staticView]);

  useEffect(() => {
    if (standby || staticView) return;
    const el = chatScrollRef.current;
    if (!el) return;

    let frame = 0;
    const scrollToBottom = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        el.scrollTo({
          top: el.scrollHeight,
          behavior: 'smooth',
        });
      });
    };

    scrollToBottom();
    const observer = new MutationObserver(scrollToBottom);
    observer.observe(el, { childList: true });

    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, [runId, scenario.id, standby, staticView]);

  return (
    <div className="relative overflow-hidden rounded-3xl border border-fd-border bg-fd-card shadow-[0_24px_70px_-32px_rgba(15,23,42,0.22)] dark:shadow-[0_28px_80px_-28px_rgba(0,0,0,0.72)]">
      <div
        className={`flex h-[470px] flex-col bg-fd-background/50 sm:h-[500px] ${
          standby ? 'select-none blur-[6px] opacity-80' : ''
        }`}
      >
        {/* 对话顶栏：中间带左右切换场景箭头 */}
        <div className="flex items-center justify-between gap-2 border-b border-fd-border/60 px-4 py-3 sm:px-5">
          <div className="flex shrink-0 items-center gap-1.5">
            {['bg-[#ff5f57]', 'bg-[#febc2e]', 'bg-[#28c840]'].map((c) => (
              <span key={c} className={`size-2.5 rounded-full ${c}`} />
            ))}
          </div>

          <div className="flex min-w-0 items-center gap-1.5">
            {[
              { label: '上一个场景', onClick: onPrevScenario, Icon: ChevronLeft },
              null,
              { label: '下一个场景', onClick: onNextScenario, Icon: ChevronRight },
            ].map((btn) =>
              btn ? (
                <button
                  key={btn.label}
                  type="button"
                  onClick={btn.onClick}
                  disabled={!interactive}
                  aria-label={btn.label}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-fd-border/80 bg-fd-card text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-foreground disabled:pointer-events-none"
                >
                  <btn.Icon className="size-3.5" />
                </button>
              ) : (
                <div
                  key="title"
                  className="inline-flex min-w-0 items-center gap-2 rounded-full border border-fd-border bg-fd-card px-3.5 py-1 text-xs font-medium shadow-2xs"
                >
                  <img
                    src={withBasePath('/logo.png')}
                    alt=""
                    width={18}
                    height={18}
                    className="size-4.5 shrink-0 rounded-sm bg-white p-0.5"
                  />
                  <span className="truncate">{scenario.channelTitle}</span>
                </div>
              ),
            )}
          </div>

          <button
            type="button"
            onClick={onReplay}
            disabled={!interactive}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-fd-border bg-fd-card px-2.5 py-1 text-xs font-medium text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-foreground disabled:pointer-events-none"
          >
            <RotateCcw className="size-3.5" />
            <span className="hidden sm:inline">重播</span>
          </button>
        </div>

        {/* 消息流（隐藏原生滚动条） */}
        <div
          key={`${scenario.id}-${runId}`}
          ref={chatScrollRef}
          className={`no-scrollbar flex-1 space-y-4 overflow-y-auto px-4 py-5 text-left sm:px-5 ${
            staticView || standby ? 'scenario-static-messages' : ''
          }`}
        >
          {scenario.renderMessages(step, stepElapsedMs)}
        </div>
      </div>

      {/* 背后待命卡片的高斯模糊磨砂层，确保内部文字不可辨认 */}
      {standby && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-fd-card/55 backdrop-blur-md"
        />
      )}
    </div>
  );
}

interface ScenarioAnnotationProps {
  scenario: ScenarioDefinition;
  elapsedMs: number;
  onSeekRatio?: (ratio: number) => void;
}

export function ScenarioAnnotation({
  scenario,
  elapsedMs,
  onSeekRatio,
}: ScenarioAnnotationProps) {
  const { starts, total } = computeStepTimings(scenario.steps);
  const step = getStepAtElapsed(starts, elapsedMs);
  const current = scenario.steps[step];
  const progressPercent = Math.min(100, Math.max(0, (elapsedMs / total) * 100));

  function handleSeekClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!onSeekRatio) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    onSeekRatio(ratio);
  }

  return (
    <div className="mt-3.5 flex h-[132px] flex-col rounded-2xl border border-fd-border bg-fd-card/85 p-4 shadow-xs sm:h-[126px]">
      <div
        role="slider"
        aria-label="演示播放进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progressPercent)}
        tabIndex={0}
        onClick={handleSeekClick}
        className="relative shrink-0 cursor-pointer py-1.5"
      >
        <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-fd-border/80">
          <div
            className="h-full rounded-full bg-fd-primary"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
        {starts.slice(1).map((startMs, idx) => (
          <span
            key={scenario.steps[idx + 1].tag}
            aria-hidden
            style={{ left: `${(startMs / total) * 100}%` }}
            className="pointer-events-none absolute top-1/2 h-1.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fd-card/90"
          />
        ))}
      </div>

      <div
        key={`${scenario.id}-${step}`}
        className="animate-caption-in mt-1.5 min-h-0 flex-1 overflow-hidden text-left"
      >
        <div className="flex items-center gap-2">
          <span className="shrink-0 rounded-full bg-fd-primary/10 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-fd-primary">
            {current.tag}
          </span>
          <span className="truncate text-sm font-semibold text-fd-foreground">{current.title}</span>
        </div>
        <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-fd-muted-foreground sm:text-sm sm:leading-6">
          {current.caption}
        </p>
      </div>
    </div>
  );
}
