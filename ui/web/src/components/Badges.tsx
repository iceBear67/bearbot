import React from "react";
import { useI18n } from "../i18n";
import type { MessageKey } from "../i18n";

const tone = (cls: string, keys: string[]): Record<string, string> =>
  Object.fromEntries(keys.map((k) => [k, cls]));

const STATE_STYLES: Record<string, string> = {
  ...tone("bg-md-success-container text-md-on-success-container", ["connected", "ready", "closed", "allow", "completed"]),
  ...tone("bg-md-surface-container-highest text-md-on-surface-variant", ["idle", "disabled"]),
  ...tone("bg-md-info-container text-md-on-info-container", ["running", "starting", "connecting", "responding", "resuming"]),
  ...tone("bg-md-tertiary-container text-md-on-tertiary-container", ["thinking", "compacting"]),
  ...tone("bg-md-warning-container text-md-on-warning-container", [
    "waiting", "tool_running", "draining", "restarting", "probation", "repairing", "rolling_back", "timed_out",
  ]),
  ...tone("bg-md-error-container text-md-on-error-container", [
    "maintenance", "incident", "error", "failed", "deny", "stopped", "cancelled", "disconnected",
  ]),
};

export const STATE_LABEL_KEYS: Record<string, MessageKey> = {
  running: "state.running",
  waiting: "state.waiting",
  starting: "state.starting",
  draining: "state.draining",
  restarting: "state.restarting",
  incident: "state.incident",
  repairing: "state.repairing",
  resuming: "state.resuming",
  maintenance: "state.maintenance",
  rolling_back: "state.rolling_back",
  stopped: "state.stopped",
  cancelled: "state.cancelled",
  connected: "state.connected",
  connecting: "state.connecting",
  disconnected: "state.disconnected",
  ready: "state.ready",
  disabled: "state.disabled",
  idle: "state.idle",
  thinking: "state.thinking",
  responding: "state.responding",
  tool_running: "state.tool_running",
  compacting: "state.compacting",
  probation: "state.probation",
  closed: "state.closed",
  allow: "state.allow",
  deny: "state.deny",
  failed: "state.failed",
  timed_out: "state.timed_out",
  completed: "state.completed",
  error: "state.error",
};

export const StatusBadge: React.FC<{ value: string; label?: string; className?: string }> = ({
  value,
  label,
  className = "",
}) => {
  const { t } = useI18n();
  const style = STATE_STYLES[value] ?? "bg-md-surface-container-highest text-md-on-surface-variant";
  const key = STATE_LABEL_KEYS[value];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ${style} ${className}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {label ?? (key ? t(key) : value)}
    </span>
  );
};

export const PlatformBadge: React.FC<{ platform: string }> = ({ platform }) => {
  const { t } = useI18n();
  const map: Record<string, { label: string; cls: string }> = {
    telegram: { label: "Telegram", cls: "bg-md-info-container text-md-on-info-container" },
    qq: { label: "QQ", cls: "bg-md-primary-container text-md-on-primary-container" },
    slack: { label: "Slack", cls: "bg-md-tertiary-container text-md-on-tertiary-container" },
    console: { label: t("platform.console"), cls: "bg-md-success-container text-md-on-success-container" },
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
