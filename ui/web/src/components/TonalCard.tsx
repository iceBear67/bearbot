import React from "react";

export type TonalSurface = "low" | "container" | "high" | "primary" | "secondary" | "tertiary";

const SURFACE_CLASSES: Record<TonalSurface, string> = {
  low: "bg-md-surface-container-low text-md-on-surface",
  container: "bg-md-surface-container text-md-on-surface",
  high: "bg-md-surface-container-high text-md-on-surface",
  primary: "bg-md-primary-container text-md-on-primary-container",
  secondary: "bg-md-secondary-container text-md-on-secondary-container",
  tertiary: "bg-md-tertiary-container text-md-on-tertiary-container",
};

interface TonalCardProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: TonalSurface;
  interactive?: boolean;
  padding?: "none" | "sm" | "md" | "lg";
}

const PADDING_CLASSES = {
  none: "",
  sm: "p-3.5 sm:p-4",
  md: "p-4 sm:p-5",
  lg: "p-5 sm:p-6",
};

export const TonalCard: React.FC<TonalCardProps> = ({
  tone = "low",
  interactive = false,
  padding = "md",
  className = "",
  children,
  ...rest
}) => {
  const interactiveCls = interactive
    ? "cursor-pointer transition-colors hover:bg-md-surface-container-high focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-md-primary"
    : "";
  return (
    <div
      className={`rounded-[24px] ${SURFACE_CLASSES[tone]} ${PADDING_CLASSES[padding]} ${interactiveCls} ${className}`.trim()}
      {...rest}
    >
      {children}
    </div>
  );
};
