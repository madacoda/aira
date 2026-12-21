"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  createColumnHelper,
  tableFeatures,
  useTable,
  type ColumnDef,
} from "@tanstack/react-table";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ChevronUp,
  Eye,
  FileText,
  Keyboard,
  Loader2,
  Pencil,
  Plus,
  Receipt,
  RefreshCw,
  Flag,
  RotateCcw,
  Trash2,
  Wrench,
} from "lucide-react";
import { StatusBadge } from "@/components/StatusBadge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { isSupportedCurrency } from "@/lib/currencies";
import {
  formatMoney,
  formatReceiptMerchant,
  formatRelativeTime,
  formatShortDate,
  splitFormattedMoney,
} from "@/lib/format";
import { formatPlatformLabel } from "@/lib/platforms";
import type { ReceiptRecord, ReceiptSortDirection, ReceiptSortField } from "@/lib/ports";
import { cn } from "cn";

const features = tableFeatures({});
const colHelper = createColumnHelper<typeof features, ReceiptRecord>();

export type LedgerSortKey = "merchant_name" | "purchase_date" | "status" | "total_amount" | "created_at";

const SORTABLE_KEYS = new Set<LedgerSortKey>([
  "merchant_name",
  "purchase_date",
  "status",
  "total_amount",
  "created_at",
]);

function normalizeSortKey(sort: ReceiptSortField): LedgerSortKey {
  if (sort === "total_desc" || sort === "total_asc") return "total_amount";
  return sort;
}

function ReceiptRowThumb({ receipt }: { receipt: ReceiptRecord }) {
  const [failed, setFailed] = useState(false);
  const isPdf = receipt.file_mime_type === "application/pdf";
  const showImg = Boolean(receipt.thumbnail_key) && !failed;

  return (
    <span
      aria-hidden="true"
      className="flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border/80 bg-muted/45 text-muted-foreground"
    >
      {showImg ? (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img
          src={`/api/receipts/${receipt.id}/file?variant=thumb`}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className="size-full object-cover"
        />
      ) : isPdf ? (
        <FileText className="size-3.5" />
      ) : (
        <Receipt className="size-3.5" />
      )}
    </span>
  );
}

function SortArrows() {
  return (
    <span aria-hidden="true" className="sort-chevrons">
      <ChevronUp className="sort-icon-asc -mb-1 size-3" strokeWidth={2.25} />
      <ChevronDown className="sort-icon-desc -mt-1 size-3" strokeWidth={2.25} />
    </span>
  );
}

interface ReceiptLedgerTableProps {
  items: ReceiptRecord[];
  total: number;
  page: number;
  limit: number;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  hasFilters: boolean;
  sort: ReceiptSortField;
  sortDir: ReceiptSortDirection;
  selectedIndex: number;
  selectedIds: Set<string>;
  retryingId: string | null;
  deletingId: string | null;
  liveStatus: string;
  onSortChange: (col: LedgerSortKey) => void;
  onRowSelect: (idx: number) => void;
  onToggleRowCheck: (id: string) => void;
  onToggleAllCheck: () => void;
  onEditRow: (id: string) => void;
  onRetryRow: (id: string) => void;
  /** "This is actually food" on a receipt the food gate rejected (its image is gone, so no retry). */
  onDisputeRow: (id: string) => void;
  onDeleteRow: (id: string, label: string) => void;
  onPageChange: (page: number) => void;
  onLimitChange: (limit: number) => void;
  onResetFilters: () => void;
  onRetryFetch: () => void;
  onOpenShortcuts: () => void;
}

const COLUMN_META: Record<string, { sortKey?: LedgerSortKey; right?: boolean; dataCol?: string }> = {
  select: {},
  merchant_name: { sortKey: "merchant_name" },
  purchase_local_date: { sortKey: "purchase_date", dataCol: "date" },
  platform: { dataCol: "platform" },
  status: { sortKey: "status", dataCol: "status" },
  total_amount: { sortKey: "total_amount", right: true, dataCol: "total" },
  created_at: { sortKey: "created_at", dataCol: "uploaded" },
  actions: { right: true, dataCol: "actions" },
};

const HEADER_LABELS: Record<string, string> = {
  merchant_name: "Merchant",
  purchase_local_date: "Date",
  platform: "Platform",
  status: "Status",
  total_amount: "Total",
  created_at: "Uploaded",
};

export function ReceiptLedgerTable({
  items,
  total,
  page,
  limit,
  loading,
  refreshing,
  error,
  hasFilters,
  sort,
  sortDir,
  selectedIndex,
  selectedIds,
  retryingId,
  deletingId,
  liveStatus,
  onSortChange,
  onRowSelect,
  onToggleRowCheck,
  onToggleAllCheck,
  onEditRow,
  onRetryRow,
  onDisputeRow,
  onDeleteRow,
  onPageChange,
  onLimitChange,
  onResetFilters,
  onRetryFetch,
  onOpenShortcuts,
}: ReceiptLedgerTableProps) {
  const tableRef = useRef<HTMLTableElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());
  const activeSortKey = normalizeSortKey(sort);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const startRow = total === 0 ? 0 : (page - 1) * limit + 1;
  const endRow = Math.min(total, page * limit);

  const visibleSelectedCount = items.filter((r) => selectedIds.has(r.id)).length;
  const allVisibleSelected = items.length > 0 && visibleSelectedCount === items.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  // Invoker Commands (--sort) with feature-detected click fallback (modern-web-guidance: sortable-table)
  useEffect(() => {
    const tableEl = tableRef.current;
    if (!tableEl) return;

    const triggerSort = (source: Element | null) => {
      const col = source?.getAttribute("data-sort-col") as LedgerSortKey | null;
      if (col && SORTABLE_KEYS.has(col)) {
        onSortChange(col);
      }
    };

    const onCommand = (event: Event) => {
      const cmdEvent = event as Event & { command?: string; source?: Element | null };
      if (cmdEvent.command === "--sort") {
        triggerSort(cmdEvent.source ?? null);
      }
    };

    tableEl.addEventListener("command", onCommand);

    const supportsInvoker =
      typeof HTMLButtonElement !== "undefined" && "commandForElement" in HTMLButtonElement.prototype;
    const cleanups: Array<() => void> = [];
    if (!supportsInvoker) {
      tableEl.querySelectorAll('button[data-sort-col]').forEach((btn) => {
        const onClick = () => triggerSort(btn);
        btn.addEventListener("click", onClick);
        cleanups.push(() => btn.removeEventListener("click", onClick));
      });
    }

    return () => {
      tableEl.removeEventListener("command", onCommand);
      for (const fn of cleanups) fn();
    };
  }, [onSortChange]);

  // Keep keyboard-selected row visible inside scrollport
  useEffect(() => {
    if (selectedIndex < 0 || selectedIndex >= items.length) return;
    const rowId = items[selectedIndex]?.id;
    if (!rowId) return;
    rowRefs.current.get(rowId)?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, items]);

  const columns = useMemo(
    () =>
      [
      colHelper.display({
        id: "select",
        header: () => null,
        cell: (info) => {
          const r = info.row.original;
          const m = formatReceiptMerchant(r);
          return (
            <input
              type="checkbox"
              checked={selectedIds.has(r.id)}
              aria-label={`Select receipt ${m.label} ${r.purchase_local_date}`}
              onClick={(e) => e.stopPropagation()}
              onChange={() => onToggleRowCheck(r.id)}
              className="size-3.5 cursor-pointer rounded border-input accent-[var(--row-checked-rail)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            />
          );
        },
      }),
      colHelper.accessor("merchant_name", {
        header: "Merchant",
        cell: (info) => {
          const r = info.row.original;
          const m = formatReceiptMerchant(r);
          const metaParts: string[] = [];
          if (typeof r.item_count === "number" && r.item_count > 0) {
            metaParts.push(`${r.item_count} item${r.item_count === 1 ? "" : "s"}`);
          }
          if (r.payment_method?.trim()) {
            metaParts.push(r.payment_method.trim());
          }
          const isMathOff =
            r.status !== "pending" && r.status !== "processing" && r.status !== "failed" && !r.arithmetic_verified;
          return (
            <div className="flex min-w-[210px] max-w-[320px] items-center gap-2.5">
              <ReceiptRowThumb receipt={r} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className={cn(
                      "ledger-truncate text-[13px]",
                      m.isMissing
                        ? cn(
                            "font-normal italic",
                            m.isConfirmedUnknown ? "text-muted-foreground" : "text-amber-800 dark:text-amber-300",
                          )
                        : "font-medium text-foreground",
                    )}
                    title={m.label}
                  >
                    {m.label}
                  </span>
                  {r.edited_by_user && (
                    <Badge
                      variant="outline"
                      className="h-4 shrink-0 border-indigo-200 bg-indigo-50 px-1 text-[9px] font-semibold uppercase tracking-wide text-indigo-800 dark:border-indigo-500/40 dark:bg-indigo-950/60 dark:text-indigo-300"
                    >
                      Edited
                    </Badge>
                  )}
                  {r.food_evidence === "unsure" && r.status === "verified" && (
                    <Badge
                      variant="outline"
                      className="h-4 shrink-0 border-amber-200 bg-amber-50 px-1 text-[9px] font-semibold uppercase tracking-wide text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300"
                    >
                      Unsure
                    </Badge>
                  )}
                </div>
                {r.status === "failed" && r.failure_reason ? (
                  <p className="ledger-truncate text-[11px] font-medium text-destructive" title={r.failure_reason}>
                    {r.failure_reason}
                  </p>
                ) : (
                  (metaParts.length > 0 || r.canceled_banner || isMathOff) && (
                    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      {metaParts.length > 0 && (
                        <span className="ledger-truncate">{metaParts.join(" · ")}</span>
                      )}
                      {r.canceled_banner && (
                        <span className="inline-flex shrink-0 items-center rounded border border-red-300/80 bg-red-50 px-1 font-medium text-[10px] leading-3.5 text-red-800 dark:border-red-500/40 dark:bg-red-950/60 dark:text-red-300">
                          Canceled
                        </span>
                      )}
                      {isMathOff && (
                        <span className="inline-flex shrink-0 items-center rounded border border-amber-300/80 bg-amber-50 px-1 font-medium text-[10px] leading-3.5 text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300">
                          Math off
                        </span>
                      )}
                    </div>
                  )
                )}
              </div>
            </div>
          );
        },
      }),
      colHelper.accessor("purchase_local_date", {
        header: "Date",
        cell: (info) => {
          const r = info.row.original;
          return (
            <div className="flex flex-col leading-tight">
              <time
                dateTime={r.purchase_local_date}
                className="font-mono text-xs whitespace-nowrap text-foreground tabular-nums"
              >
                {formatShortDate(r.purchase_local_date)}
              </time>
              {r.purchase_local_time && (
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  {r.purchase_local_time.slice(0, 5)}
                </span>
              )}
            </div>
          );
        },
      }),
      colHelper.accessor("platform", {
        header: "Platform",
        cell: (info) => (
          <Badge variant="secondary" className="h-5 text-[11px] font-normal whitespace-nowrap">
            {formatPlatformLabel(info.getValue())}
          </Badge>
        ),
      }),
      colHelper.accessor("status", {
        header: "Status",
        cell: (info) => <StatusBadge status={info.getValue()} />,
      }),
      colHelper.accessor("total_amount", {
        header: "Total",
        cell: (info) => {
          const r = info.row.original;
          const parts = splitFormattedMoney(r.currency, r.total_amount);
          const supported = isSupportedCurrency(r.currency);
          const nonFoodAmount = r.non_food_amount ?? 0;
          const foodSpend = Math.max(0, Math.round((r.total_amount - nonFoodAmount) * 100) / 100);
          return (
            <div className="flex flex-col items-end">
              <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                {!supported && (
                  <Badge
                    variant="outline"
                    className="h-4 border-amber-300 bg-amber-50 px-1 text-[9px] font-semibold text-amber-900 dark:border-amber-500/40 dark:bg-amber-950 dark:text-amber-300"
                    title="Only IDR and USD are supported right now"
                  >
                    Unsupported
                  </Badge>
                )}
                <span className="font-mono text-xs tabular-nums">
                  <span className="mr-1 text-[10px] font-medium text-muted-foreground">{parts.code}</span>
                  <span className="font-semibold text-foreground">{parts.whole}</span>
                  {parts.fraction && <span className="text-muted-foreground/80">{parts.fraction}</span>}
                </span>
              </div>
              {nonFoodAmount > 0 && r.status !== "failed" && (
                <span className="font-mono text-[10px] text-emerald-700 tabular-nums dark:text-emerald-400">
                  Food: {formatMoney(r.currency, foodSpend)}
                </span>
              )}
            </div>
          );
        },
      }),
      colHelper.accessor("created_at", {
        header: "Uploaded",
        cell: (info) => (
          <time
            dateTime={info.getValue()}
            title={info.getValue()}
            className="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
          >
            {formatRelativeTime(info.getValue())}
          </time>
        ),
      }),
      colHelper.display({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        cell: (info) => {
          const r = info.row.original;
          const m = formatReceiptMerchant(r);
          const isRetrying = retryingId === r.id;
          const isDeleting = deletingId === r.id;
          const canDelete = r.can_delete !== false;
          return (
            <div
              className="ledger-row-actions flex items-center justify-end gap-1"
              onClick={(e) => e.stopPropagation()}
            >
              {r.status === "needs_review" && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onEditRow(r.id)}
                  className="border-amber-300/80 bg-amber-50/70 text-amber-900 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-amber-950/50 dark:text-amber-200 dark:hover:bg-amber-900/60"
                >
                  <Wrench className="size-3" aria-hidden="true" /> Review
                </Button>
              )}
              {r.status === "failed" && r.food_evidence === "not_food" && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  title="Tell us this was a food receipt so the rules get fixed. Upload it again after the next update."
                  onClick={() => onDisputeRow(r.id)}
                >
                  <Flag className="size-3" aria-hidden="true" /> This is food
                </Button>
              )}
              {r.status === "failed" && r.food_evidence !== "not_food" && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={isRetrying}
                  onClick={() => onRetryRow(r.id)}
                >
                  {isRetrying ? (
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="size-3" aria-hidden="true" />
                  )}
                  Retry
                </Button>
              )}
              {r.status === "verified" && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Edit receipt ${m.label}`}
                  title="Edit receipt"
                  onClick={() => onEditRow(r.id)}
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </Button>
              )}
              <Link
                href={`/receipts/${r.id}`}
                aria-label={`Open full page for ${m.label}`}
                title="Open full page"
                className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
              >
                <Eye className="size-3.5" aria-hidden="true" />
              </Link>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Delete receipt ${m.label}`}
                title={canDelete ? "Delete receipt" : "Only the uploader or an admin can delete this receipt"}
                disabled={isDeleting || !canDelete}
                onClick={() => onDeleteRow(r.id, m.label)}
                className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
              >
                {isDeleting ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="size-3.5" aria-hidden="true" />
                )}
              </Button>
            </div>
          );
        },
      }),
      ] as ColumnDef<typeof features, ReceiptRecord>[],
    [deletingId, onDeleteRow, onDisputeRow, onEditRow, onRetryRow, onToggleRowCheck, retryingId, selectedIds],
  );

  const table = useTable({
    features,
    data: items,
    columns,
  });

  const cellPadY = "py-1.5";

  return (
    <div className="receipts-table-card relative overflow-hidden rounded-xl border border-border bg-card">
      {/* Subtle indeterminate top bar during background refetches */}
      {refreshing && !loading && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 animate-pulse bg-primary/70"
        />
      )}

      {/* Single polite announcer for sort/page/filter status (modern-web-guidance: sortable-table) */}
      <p role="status" className="visually-hidden">
        {liveStatus}
      </p>

      {error && (
        <div className="border-b border-border p-4">
          <Alert variant="destructive">
            <AlertTriangle className="size-4" aria-hidden="true" />
            <AlertTitle className="text-xs font-semibold">Could not load receipts</AlertTitle>
            <AlertDescription className="mt-1 flex flex-wrap items-center gap-3 text-xs">
              <span>{error}</span>
              <Button type="button" variant="outline" size="xs" onClick={onRetryFetch}>
                <RefreshCw className="size-3" aria-hidden="true" /> Try again
              </Button>
            </AlertDescription>
          </Alert>
        </div>
      )}

      <div
        tabIndex={0}
        role="region"
        aria-labelledby="receipts-ledger-caption"
        className="receipts-table-scroller"
      >
        <table
          id="receipts-ledger-table"
          ref={tableRef}
          className={cn(
            "receipts-ledger-table text-sm",
            refreshing && !loading && "opacity-70 transition-opacity",
          )}
        >
          <caption id="receipts-ledger-caption" className="visually-hidden">
            Food receipts ledger
          </caption>
          <thead>
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map((header) => {
                  const meta = COLUMN_META[header.id] ?? {};
                  if (header.id === "select") {
                    return (
                      <th key={header.id} scope="col" className="ledger-sticky-check px-3 text-center">
                        <input
                          ref={selectAllRef}
                          type="checkbox"
                          checked={allVisibleSelected}
                          disabled={items.length === 0 || loading}
                          aria-label="Select all visible receipts"
                          onChange={onToggleAllCheck}
                          className="size-3.5 cursor-pointer rounded border-input accent-[var(--row-checked-rail)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        />
                      </th>
                    );
                  }

                  const isMerchant = header.id === "merchant_name";
                  const sortKey = meta.sortKey;
                  const isSorted = sortKey && activeSortKey === sortKey;
                  const ariaSort = isSorted ? (sortDir === "asc" ? "ascending" : "descending") : undefined;

                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={ariaSort}
                      className={cn(
                        isMerchant && "ledger-sticky-merchant",
                        !sortKey && "px-3",
                        meta.right ? "text-right" : "text-left",
                      )}
                    >
                      {sortKey ? (
                        /* eslint-disable-next-line jsx-a11y/role-supports-aria-props */
                        <button
                          type="button"
                          aria-description="Sortable"
                          data-sort-col={sortKey}
                          {...({
                            commandfor: "receipts-ledger-table",
                            command: "--sort",
                          } as Record<string, string>)}
                          className={cn("sort-header-btn", meta.right && "is-right")}
                        >
                          <span>{HEADER_LABELS[header.id] ?? header.id}</span>
                          <SortArrows />
                        </button>
                      ) : header.isPlaceholder ? null : (
                        <table.FlexRender header={header} />
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>

          <tbody>
            {loading &&
              Array.from({ length: 8 }).map((_, i) => (
                <tr key={`skeleton-${i}`}>
                  <td className={cn("ledger-check-cell px-3", cellPadY)}>
                    <Skeleton className="mx-auto size-3.5 rounded-sm" />
                  </td>
                  <th scope="row" className={cn("px-3", cellPadY)}>
                    <div className="flex items-center gap-2.5">
                      <Skeleton className="size-7 rounded-md" />
                      <div className="space-y-1.5">
                        <Skeleton className="h-3.5 w-36" />
                        <Skeleton className="h-2.5 w-20" />
                      </div>
                    </div>
                  </th>
                  <td className={cn("px-3", cellPadY)}>
                    <Skeleton className="h-3.5 w-20" />
                  </td>
                  <td className={cn("px-3", cellPadY)}>
                    <Skeleton className="h-5 w-20 rounded-full" />
                  </td>
                  <td className={cn("px-3", cellPadY)}>
                    <Skeleton className="h-5 w-22 rounded-full" />
                  </td>
                  <td className={cn("px-3", cellPadY)}>
                    <Skeleton className="ml-auto h-3.5 w-20" />
                  </td>
                  <td className={cn("px-3", cellPadY)}>
                    <Skeleton className="h-3.5 w-14" />
                  </td>
                  <td className={cn("px-3", cellPadY)}>
                    <Skeleton className="ml-auto h-6 w-16" />
                  </td>
                </tr>
              ))}

            {!loading && items.length === 0 && (
              <tr>
                <td colSpan={8} className="px-6 py-14 text-center">
                  <div className="mx-auto flex max-w-sm flex-col items-center gap-2.5">
                    <div className="flex size-10 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground">
                      <Receipt className="size-4" aria-hidden="true" />
                    </div>
                    <p className="text-sm font-medium text-foreground">
                      {hasFilters ? "No receipts match these filters" : "No receipts yet"}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {hasFilters
                        ? "Try widening the date range, switching currency, or clearing filters."
                        : "Upload your first food receipt image or PDF to start tracking spend."}
                    </p>
                    <div className="mt-1 flex items-center gap-2">
                      {hasFilters ? (
                        <Button type="button" variant="outline" size="sm" onClick={onResetFilters}>
                          <RotateCcw className="size-3.5" aria-hidden="true" /> Reset filters
                        </Button>
                      ) : (
                        <Link href="/upload" className={buttonVariants({ size: "sm" })}>
                          <Plus className="size-3.5" aria-hidden="true" /> Upload receipt
                        </Link>
                      )}
                    </div>
                  </div>
                </td>
              </tr>
            )}

            {!loading &&
              table.getRowModel().rows.map((row, idx) => {
                const r = row.original;
                const isSelected = idx === selectedIndex;
                const isChecked = selectedIds.has(r.id);
                return (
                  <tr
                    key={r.id}
                    ref={(el) => {
                      if (el) rowRefs.current.set(r.id, el);
                      else rowRefs.current.delete(r.id);
                    }}
                    data-state={isSelected ? "selected" : undefined}
                    data-checked={isChecked ? "true" : undefined}
                    onClick={() => onRowSelect(idx)}
                    className="cursor-pointer"
                  >
                    {row.getAllCells().map((cell) => {
                      const colId = cell.column.id;
                      const meta = COLUMN_META[colId] ?? {};
                      if (colId === "merchant_name") {
                        return (
                          <th
                            key={cell.id}
                            scope="row"
                            className={cn("ledger-sticky-merchant px-3 text-left font-normal", cellPadY)}
                          >
                            <table.FlexRender cell={cell} />
                          </th>
                        );
                      }
                      if (colId === "select") {
                        return (
                          <td
                            key={cell.id}
                            className={cn("ledger-sticky-check ledger-check-cell px-3 text-center", cellPadY)}
                          >
                            <table.FlexRender cell={cell} />
                          </td>
                        );
                      }
                      return (
                        <td
                          key={cell.id}
                          data-col={meta.dataCol}
                          className={cn("px-3 align-middle", cellPadY, meta.right && "text-right")}
                        >
                          <table.FlexRender cell={cell} />
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>

      {/* Pagination + rows-per-page + keyboard triage legend */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/25 px-3.5 py-2 text-[11px] text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <span className="tabular-nums">
            Showing <strong className="font-medium text-foreground">{startRow}–{endRow}</strong> of{" "}
            <strong className="font-medium text-foreground">{total}</strong>
          </span>

          <label className="inline-flex items-center gap-1.5">
            <span>Rows</span>
            <select
              aria-label="Rows per page"
              value={limit}
              onChange={(e) => onLimitChange(Number(e.target.value))}
              className="h-6 rounded border border-input bg-background px-1.5 font-mono text-[11px] text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </label>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onOpenShortcuts}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            className="text-muted-foreground hover:text-foreground"
          >
            <Keyboard className="size-3.5" aria-hidden="true" />
          </Button>
        </div>

        <div className="flex items-center gap-1">
          <span className="mr-1.5 tabular-nums">
            Page {page} of {totalPages}
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            aria-label="First page"
            disabled={page <= 1 || loading}
            onClick={() => onPageChange(1)}
          >
            <ChevronsLeft className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            aria-label="Previous page"
            disabled={page <= 1 || loading}
            onClick={() => onPageChange(Math.max(1, page - 1))}
          >
            <ChevronLeft className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            aria-label="Next page"
            disabled={page >= totalPages || loading}
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
          >
            <ChevronRight className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            aria-label="Last page"
            disabled={page >= totalPages || loading}
            onClick={() => onPageChange(totalPages)}
          >
            <ChevronsRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  );
}
