import React from "react";
import { useI18n } from "../i18n";

export const DiffViewer: React.FC<{ unified: string; stat?: string }> = ({ unified, stat }) => {
  const { t } = useI18n();
  const lines = unified ? unified.split("\n") : [];
  if (lines.length === 0 && !stat) {
    return (
      <div className="rounded-2xl bg-md-surface-container-low p-5 text-center text-sm text-md-on-surface-variant">
        {t("diff.empty")}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {stat && (
        <pre className="overflow-x-auto rounded-2xl bg-md-surface-container p-3.5 font-mono text-xs text-md-on-surface">
          {stat}
        </pre>
      )}
      {lines.length > 0 && (
        <div className="max-h-[480px] overflow-auto rounded-2xl bg-md-terminal-bg font-mono text-xs leading-5 text-md-terminal-fg">
          {lines.map((line, i) => {
            let cls = "text-md-terminal-fg/90";
            if (line.startsWith("+++") || line.startsWith("---")) cls = "bg-white/10 font-semibold text-white";
            else if (line.startsWith("@@")) cls = "bg-[#004a76]/70 text-[#96ccff]";
            else if (line.startsWith("+")) cls = "bg-[#0f5223]/60 text-[#9df0b3]";
            else if (line.startsWith("-")) cls = "bg-[#8c1d18]/60 text-[#f9dedc]";
            else if (line.startsWith("diff --git")) cls = "bg-md-terminal-header pt-2 font-semibold text-[#ffb951]";
            return (
              <div key={i} className={`whitespace-pre px-3.5 py-0.5 ${cls}`}>
                {line || " "}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
