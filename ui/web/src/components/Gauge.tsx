import React from "react";
import { Progress } from "material/react";

interface GaugeProps {
  label: string;
  percent: number;
  detail: string;
  subDetail?: string;
}

export const Gauge: React.FC<GaugeProps> = ({ label, percent, detail, subDetail }) => {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const toneStyle: React.CSSProperties | undefined =
    clamped >= 85
      ? ({ "--mtrl-sys-color-primary": "var(--mtrl-sys-color-error)" } as React.CSSProperties)
      : clamped >= 65
        ? ({ "--mtrl-sys-color-primary": "var(--mtrl-sys-color-warning)" } as React.CSSProperties)
        : undefined;

  return (
    <div className="flex flex-col items-center rounded-[22px] bg-md-surface-container px-3 py-4 text-center">
      <div className="relative flex h-24 w-24 items-center justify-center" style={toneStyle}>
        <Progress variant="circular" value={clamped} max={100} size={88} thickness="thick" />
        <span className="pointer-events-none absolute font-mono text-base font-semibold tabular-nums text-md-on-surface">
          {clamped.toFixed(0)}%
        </span>
      </div>
      <div className="mt-2.5 text-sm font-medium text-md-on-surface">{label}</div>
      <div className="mt-0.5 font-mono text-[11px] tabular-nums text-md-on-surface-variant">{detail}</div>
      {subDetail && <div className="mt-0.5 text-[11px] text-md-on-surface-variant/80">{subDetail}</div>}
    </div>
  );
};
