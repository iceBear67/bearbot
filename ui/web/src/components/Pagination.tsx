import React from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { IconButton } from "material/react";
import { iconHtml } from "./iconHtml";
import { useI18n } from "../i18n";

interface PaginationProps {
  page: number;
  totalPages: number;
  total: number;
  onPageChange: (page: number) => void;
  className?: string;
}

export const Pagination: React.FC<PaginationProps> = ({ page, totalPages, total, onPageChange, className = "" }) => {
  const { t } = useI18n();
  if (total <= 0 || totalPages <= 1) return null;
  const current = Math.min(Math.max(1, page), totalPages);
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 text-[11px] text-md-on-surface-variant ${className}`.trim()}
    >
      <span className="font-mono tabular-nums">{t("pagination.total", { total })}</span>
      <div className="flex items-center gap-1 rounded-full bg-md-surface-container px-1.5 py-1">
        <IconButton
          variant="standard"
          size="xs"
          icon={iconHtml(ChevronLeft, 18)}
          ariaLabel={t("pagination.prev")}
          title={t("pagination.prev")}
          disabled={current <= 1}
          onClick={() => onPageChange(current - 1)}
        />
        <span className="px-1.5 font-mono text-xs font-medium tabular-nums text-md-on-surface">
          {current} / {totalPages}
        </span>
        <IconButton
          variant="standard"
          size="xs"
          icon={iconHtml(ChevronRight, 18)}
          ariaLabel={t("pagination.next")}
          title={t("pagination.next")}
          disabled={current >= totalPages}
          onClick={() => onPageChange(current + 1)}
        />
      </div>
    </div>
  );
};
