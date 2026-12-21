import React from "react";

interface GaugeProps {
  label: string;
  percent: number;
  detail: string;
  subDetail?: string;
}

export const Gauge: React.FC<GaugeProps> = ({ label, percent, detail, subDetail }) => {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const r = 38;
  const circ = 2 * Math.PI * r;
  const offset = circ - (clamped / 100) * circ;
  const color = clamped >= 85 ? "stroke-rose-500" : clamped >= 65 ? "stroke-amber-500" : "stroke-sky-500";
  return (
    <div className="flex flex-col items-center rounded-xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-900/50">
      <div className="relative flex h-24 w-24 items-center justify-center">
        <svg className="h-24 w-24 -rotate-90" viewBox="0 0 96 96">
          <circle cx="48" cy="48" r={r} fill="none" strokeWidth="8" className="stroke-slate-200 dark:stroke-slate-800" />
          <circle
            cx="48"
            cy="48"
            r={r}
            fill="none"
            strokeWidth="8"
            strokeLinecap="round"
            strokeDasharray={circ}
            strokeDashoffset={offset}
            className={`${color} transition-all duration-500`}
          />
        </svg>
        <span className="absolute font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100">
          {clamped.toFixed(0)}%
        </span>
      </div>
      <div className="mt-2 text-sm font-medium text-slate-900 dark:text-slate-100">{label}</div>
      <div className="mt-0.5 font-mono text-xs tabular-nums text-slate-600 dark:text-slate-400">{detail}</div>
      {subDetail && <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-500">{subDetail}</div>}
    </div>
  );
};
