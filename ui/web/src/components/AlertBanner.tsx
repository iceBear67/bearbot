import React from "react";
import { X } from "lucide-react";
import { IconButton } from "material/react";
import { iconHtml } from "./iconHtml";

const TONE_CLS = {
  error: "bg-md-error-container text-md-on-error-container",
  success: "bg-md-success-container text-md-on-success-container",
  warning: "bg-md-warning-container text-md-on-warning-container",
  secondary: "bg-md-secondary-container text-md-on-secondary-container",
};

export const AlertBanner: React.FC<{
  tone?: keyof typeof TONE_CLS;
  onDismiss?: () => void;
  dismissLabel?: string;
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}> = ({ tone = "error", onDismiss, dismissLabel = "关闭", action, className = "", children }) => (
  <div
    className={`rounded-2xl px-4 py-2.5 text-xs ${TONE_CLS[tone]} ${onDismiss || action ? "flex items-center justify-between gap-2" : ""} ${className}`.trim()}
  >
    {onDismiss || action ? <div className="min-w-0 flex-1">{children}</div> : children}
    {action}
    {onDismiss && (
      <IconButton variant="standard" size="xs" icon={iconHtml(X, 14)} ariaLabel={dismissLabel} onClick={onDismiss} />
    )}
  </div>
);
