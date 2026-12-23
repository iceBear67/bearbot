import React from "react";

const STATE_STYLES: Record<string, string> = {
  running: "bg-md-success-container text-md-on-success-container",
  connected: "bg-md-success-container text-md-on-success-container",
  ready: "bg-md-success-container text-md-on-success-container",
  closed: "bg-md-success-container text-md-on-success-container",
  allow: "bg-md-success-container text-md-on-success-container",
  completed: "bg-md-success-container text-md-on-success-container",

  idle: "bg-md-surface-container-highest text-md-on-surface-variant",
  disabled: "bg-md-surface-container-highest text-md-on-surface-variant",

  starting: "bg-md-info-container text-md-on-info-container",
  connecting: "bg-md-info-container text-md-on-info-container",
  responding: "bg-md-info-container text-md-on-info-container",
  resuming: "bg-md-info-container text-md-on-info-container",

  thinking: "bg-md-tertiary-container text-md-on-tertiary-container",
  compacting: "bg-md-tertiary-container text-md-on-tertiary-container",

  tool_running: "bg-md-warning-container text-md-on-warning-container",
  draining: "bg-md-warning-container text-md-on-warning-container",
  restarting: "bg-md-warning-container text-md-on-warning-container",
  probation: "bg-md-warning-container text-md-on-warning-container",
  repairing: "bg-md-warning-container text-md-on-warning-container",
  rolling_back: "bg-md-warning-container text-md-on-warning-container",
  timed_out: "bg-md-warning-container text-md-on-warning-container",

  maintenance: "bg-md-error-container text-md-on-error-container",
  incident: "bg-md-error-container text-md-on-error-container",
  error: "bg-md-error-container text-md-on-error-container",
  failed: "bg-md-error-container text-md-on-error-container",
  deny: "bg-md-error-container text-md-on-error-container",
  stopped: "bg-md-error-container text-md-on-error-container",
  cancelled: "bg-md-error-container text-md-on-error-container",
  disconnected: "bg-md-error-container text-md-on-error-container",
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
  cancelled: "已取消",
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

export const StatusBadge: React.FC<{ value: string; label?: string; className?: string }> = ({
  value,
  label,
  className = "",
}) => {
  const style = STATE_STYLES[value] ?? "bg-md-surface-container-highest text-md-on-surface-variant";
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ${style} ${className}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {label ?? STATE_LABELS[value] ?? value}
    </span>
  );
};

export const PlatformBadge: React.FC<{ platform: string }> = ({ platform }) => {
  const map: Record<string, { label: string; cls: string }> = {
    telegram: { label: "Telegram", cls: "bg-md-info-container text-md-on-info-container" },
    qq: { label: "QQ", cls: "bg-md-primary-container text-md-on-primary-container" },
    slack: { label: "Slack", cls: "bg-md-tertiary-container text-md-on-tertiary-container" },
    console: { label: "控制台", cls: "bg-md-success-container text-md-on-success-container" },
  };
  const item = map[platform] ?? {
    label: platform,
    cls: "bg-md-surface-container-highest text-md-on-surface-variant",
  };
  return (
    <span className={`inline-flex shrink-0 items-center rounded-lg px-2 py-0.5 text-[11px] font-medium ${item.cls}`}>
      {item.label}
    </span>
  );
};
