import React from "react";

export const DiffViewer: React.FC<{ unified: string; stat?: string }> = ({ unified, stat }) => {
  const lines = unified ? unified.split("\n") : [];
  if (lines.length === 0 && !stat) {
    return <div className="rounded-lg border border-slate-200 p-4 text-sm text-slate-500 dark:border-slate-800">没有文件差异</div>;
  }
  return (
    <div className="space-y-3">
      {stat && (
        <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-300">
          {stat}
        </pre>
      )}
      {lines.length > 0 && (
        <div className="max-h-[480px] overflow-auto rounded-lg border border-slate-200 bg-slate-950 font-mono text-xs leading-5 dark:border-slate-800">
          {lines.map((line, i) => {
            let cls = "text-slate-300";
            if (line.startsWith("+++") || line.startsWith("---")) cls = "bg-slate-800/80 font-semibold text-slate-200";
            else if (line.startsWith("@@")) cls = "bg-sky-950/70 text-sky-300";
            else if (line.startsWith("+")) cls = "bg-emerald-950/60 text-emerald-300";
            else if (line.startsWith("-")) cls = "bg-rose-950/60 text-rose-300";
            else if (line.startsWith("diff --git")) cls = "bg-slate-900 font-semibold text-amber-300 pt-2";
            return (
              <div key={i} className={`whitespace-pre px-3 py-0.5 ${cls}`}>
                {line || " "}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
