import React from "react";

const STATE_STYLES: Record<string, string> = {
  running: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  connected: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  ready: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  closed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  allow: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  idle: "bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30",
  disabled: "bg-slate-500/15 text-slate-600 dark:text-slate-400 border-slate-500/30",
  starting: "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30",
  connecting: "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30",
  thinking: "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30",
  responding: "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30",
  tool_running: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
  compacting: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30",
  draining: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
  restarting: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
  probation: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
  repairing: "bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30",
  resuming: "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30",
  rolling_back: "bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30",
  maintenance: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
  incident: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
  error: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
  failed: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
  timed_out: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
  deny: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
  stopped: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
  disconnected: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
};

const STATE_LABELS: Record<string, string> = {
  running: "运行中",
  starting: "启动中",
  draining: "排空中",
  restarting: "重启中",
  incident: "故障中",
  repairing: "修复中",
  resuming: "恢复中",
  maintenance: "维护中",
  rolling_back: "回滚中",
  stopped: "已停止",
  connected: "已连接",
  connecting: "连接中",
  disconnected: "已断开",
  ready: "就绪",
  disabled: "未启用",
  idle: "空闲",
  thinking: "思考中",
  responding: "生成回复",
  tool_running: "执行工具",
  compacting: "压缩会话",
  probation: "观察期",
  closed: "已关闭",
  allow: "放行",
  deny: "拒绝",
  failed: "失败",
  timed_out: "超时",
  completed: "已完成",
};

export const StatusBadge: React.FC<{ value: string; label?: string; className?: string }> = ({ value, label, className = "" }) => {
  const style = STATE_STYLES[value] ?? "bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium ${style} ${className}`}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {label ?? STATE_LABELS[value] ?? value}
    </span>
  );
};

export const PlatformBadge: React.FC<{ platform: string }> = ({ platform }) => {
  const map: Record<string, { label: string; cls: string }> = {
    telegram: { label: "Telegram", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
    qq: { label: "QQ", cls: "bg-blue-500/15 text-blue-700 dark:text-blue-300" },
    slack: { label: "Slack", cls: "bg-purple-500/15 text-purple-700 dark:text-purple-300" },
    console: { label: "控制台", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  };
  const item = map[platform] ?? { label: platform, cls: "bg-slate-500/15 text-slate-700 dark:text-slate-300" };
  return <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium ${item.cls}`}>{item.label}</span>;
};
