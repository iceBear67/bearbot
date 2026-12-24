import React from "react";
import { TonalCard } from "./TonalCard";

export interface ResponsiveColumn<T> {
  header: string;
  thClassName?: string;
  tdClassName?: string;
  render: (row: T, index: number) => React.ReactNode;
}

interface ResponsiveTableProps<T> {
  rows: T[];
  rowKey: (row: T, index: number) => React.Key;
  columns: ResponsiveColumn<T>[];
  renderCard: (row: T, index: number) => React.ReactNode;
  emptyText?: string;
  layout?: "card" | "embedded" | "inset";
  mobileListClassName?: string;
  tableRowClassName?: string;
  tableBodyDivideClassName?: string;
}

export function ResponsiveTable<T>({
  rows,
  rowKey,
  columns,
  renderCard,
  emptyText,
  layout = "card",
  mobileListClassName,
  tableRowClassName = "transition-colors hover:bg-md-surface-container/70",
  tableBodyDivideClassName = "divide-y divide-md-outline-variant/30",
}: ResponsiveTableProps<T>) {
  const defaultThCls = layout === "inset" ? "py-2 font-medium" : "px-3 py-2.5 font-medium";
  const defaultTdCls = layout === "inset" ? "py-2.5" : "px-3 py-3";

  const table = (
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="text-md-on-surface-variant">
          {columns.map((col, i) => (
            <th key={i} className={col.thClassName ? `${defaultThCls} ${col.thClassName}` : defaultThCls}>
              {col.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className={tableBodyDivideClassName}>
        {rows.length === 0 && emptyText ? (
          <tr>
            <td colSpan={columns.length} className="px-3 py-8 text-center text-md-on-surface-variant">
              {emptyText}
            </td>
          </tr>
        ) : (
          rows.map((row, idx) => (
            <tr key={rowKey(row, idx)} className={tableRowClassName}>
              {columns.map((col, cIdx) => (
                <td key={cIdx} className={col.tdClassName ? `${defaultTdCls} ${col.tdClassName}` : defaultTdCls}>
                  {col.render(row, idx)}
                </td>
              ))}
            </tr>
          ))
        )}
      </tbody>
    </table>
  );

  const mobileContent =
    rows.length === 0 && emptyText ? (
      layout === "card" ? (
        <TonalCard tone="low" className="w-full">
          <div className="py-6 text-center text-xs text-md-on-surface-variant">{emptyText}</div>
        </TonalCard>
      ) : (
        <div className="py-8 text-center text-xs text-md-on-surface-variant">{emptyText}</div>
      )
    ) : (
      rows.map((row, idx) =>
        layout === "card" ? (
          <TonalCard key={rowKey(row, idx)} tone="low" className="w-full">
            {renderCard(row, idx)}
          </TonalCard>
        ) : (
          <React.Fragment key={rowKey(row, idx)}>{renderCard(row, idx)}</React.Fragment>
        ),
      )
    );

  const mobileCls =
    mobileListClassName ?? (layout === "inset" ? "mt-4 space-y-2 md:hidden" : "space-y-2.5 md:hidden");

  return (
    <>
      <div className={mobileCls}>{mobileContent}</div>
      {layout === "card" ? (
        <TonalCard tone="low" className="hidden w-full md:block">
          <div className="overflow-x-auto">{table}</div>
        </TonalCard>
      ) : layout === "inset" ? (
        <div className="mt-4 hidden overflow-x-auto rounded-2xl bg-md-surface-container px-4 py-2 md:block">{table}</div>
      ) : (
        <div className="hidden overflow-x-auto md:block">{table}</div>
      )}
    </>
  );
}
