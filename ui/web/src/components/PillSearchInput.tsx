import React from "react";
import { Search, X } from "lucide-react";
import { useI18n } from "../i18n";

export const PillSearchInput: React.FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  clearLabel?: string;
}> = ({ value, onChange, placeholder, ariaLabel = placeholder, clearLabel }) => {
  const { t } = useI18n();
  return (
    <div className="flex h-10 w-full min-w-0 items-center gap-2 rounded-full bg-md-surface-container-high px-3.5 transition-colors focus-within:ring-2 focus-within:ring-md-primary/40">
      <Search className="h-4 w-4 shrink-0 text-md-on-surface-variant" />
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="min-w-0 flex-1 bg-transparent text-xs text-md-on-surface placeholder:text-md-on-surface-variant focus:outline-none"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label={clearLabel ?? t("search.clear")}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-md-on-surface-variant hover:bg-md-surface-container-highest hover:text-md-on-surface"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
};
