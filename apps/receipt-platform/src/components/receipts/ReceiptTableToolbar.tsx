"use client";

import type { RefObject } from "react";
import {
  FileDown,
  Loader2,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CURRENCY_OPTIONS } from "@/lib/currencies";
import { formatShortDate, splitFormattedMoney } from "@/lib/format";
import { formatPlatformLabel, PLATFORM_GROUPS } from "@/lib/platforms";
import type { ReceiptCurrencyTotal, ReceiptStatusCounts } from "@/lib/ports";
import { cn } from "cn";

const STATUS_TABS: Array<{
  value: string;
  label: string;
  countKey: keyof ReceiptStatusCounts;
  badgeCls?: string;
}> = [
  { value: "", label: "All", countKey: "all" },
  {
    value: "needs_review",
    label: "Needs review",
    countKey: "needs_review",
    badgeCls:
      "border border-amber-300/80 bg-amber-50 text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300",
  },
  { value: "verified", label: "Verified", countKey: "verified" },
  {
    value: "failed",
    label: "Failed",
    countKey: "failed",
    badgeCls:
      "border border-red-300/80 bg-red-50 text-red-900 dark:border-red-500/40 dark:bg-red-950/60 dark:text-red-300",
  },
];

const SELECT_CLS =
  "h-8 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";

function FormattedTotal({ currency, amount, className }: { currency: string; amount: number; className?: string }) {
  const parts = splitFormattedMoney(currency, amount);
  return (
    <span className={cn("font-mono tabular-nums", className)}>
      <span className="mr-1 text-[0.82em] font-medium text-muted-foreground">{parts.code}</span>
      <span className="font-semibold text-foreground">{parts.whole}</span>
      {parts.fraction && <span className="text-muted-foreground/80">{parts.fraction}</span>}
    </span>
  );
}

interface ReceiptTableToolbarProps {
  status: string;
  statusCounts: ReceiptStatusCounts | null;
  totalsByCurrency: ReceiptCurrencyTotal[];
  total: number;
  currency: string;
  platform: string;
  merchantInput: string;
  merchantQuery: string;
  from: string;
  to: string;
  selectedCount: number;
  selectedTotalsByCurrency: ReceiptCurrencyTotal[];
  exporting: boolean;
  bulkDeleting: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onStatusChange: (status: string) => void;
  onMerchantInputChange: (val: string) => void;
  onCurrencyChange: (val: string) => void;
  onPlatformChange: (val: string) => void;
  onFromChange: (val: string) => void;
  onToChange: (val: string) => void;
  onResetFilters: () => void;
  onExportPdf: (scope: "filtered" | "selected") => void;
  onBulkDelete: () => void;
  onClearSelection: () => void;
}

export function ReceiptTableToolbar({
  status,
  statusCounts,
  totalsByCurrency,
  total,
  currency,
  platform,
  merchantInput,
  merchantQuery,
  from,
  to,
  selectedCount,
  selectedTotalsByCurrency,
  exporting,
  bulkDeleting,
  searchInputRef,
  onStatusChange,
  onMerchantInputChange,
  onCurrencyChange,
  onPlatformChange,
  onFromChange,
  onToChange,
  onResetFilters,
  onExportPdf,
  onBulkDelete,
  onClearSelection,
}: ReceiptTableToolbarProps) {
  const pills: Array<{ key: string; label: string; value: string; onClear: () => void }> = [];
  if (status) {
    const tab = STATUS_TABS.find((t) => t.value === status);
    pills.push({
      key: "status",
      label: "Status",
      value: tab?.label ?? status,
      onClear: () => onStatusChange(""),
    });
  }
  if (merchantQuery.trim()) {
    pills.push({
      key: "merchant",
      label: "Search",
      value: merchantQuery.trim(),
      onClear: () => onMerchantInputChange(""),
    });
  }
  if (currency) {
    pills.push({
      key: "currency",
      label: "Currency",
      value: currency,
      onClear: () => onCurrencyChange(""),
    });
  }
  if (platform) {
    pills.push({
      key: "platform",
      label: "Platform",
      value: formatPlatformLabel(platform),
      onClear: () => onPlatformChange(""),
    });
  }
  if (from) {
    pills.push({
      key: "from",
      label: "From",
      value: formatShortDate(from),
      onClear: () => onFromChange(""),
    });
  }
  if (to) {
    pills.push({
      key: "to",
      label: "To",
      value: formatShortDate(to),
      onClear: () => onToChange(""),
    });
  }

  return (
    <div className="space-y-3">
      {/* Status facet tabs + PDF statement export */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={status} onValueChange={(v) => onStatusChange(String(v))}>
          <TabsList aria-label="Filter by status" className="h-9 flex-wrap sm:flex-nowrap">
            {STATUS_TABS.map((t) => {
              const count = statusCounts?.[t.countKey];
              const emphasize = Boolean(t.badgeCls && count && count > 0);
              return (
                <TabsTrigger key={t.value || "all"} value={t.value} className="gap-1.5 px-3 text-xs">
                  <span>{t.label}</span>
                  {typeof count === "number" && (
                    <span
                      className={cn(
                        "rounded-full px-1.5 py-0 font-mono text-[10px] leading-4 font-semibold tabular-nums",
                        emphasize ? t.badgeCls : "bg-background/80 text-muted-foreground",
                      )}
                    >
                      {count}
                    </span>
                  )}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={total === 0 || exporting}
          onClick={() => onExportPdf("filtered")}
        >
          {exporting ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <FileDown className="size-3.5" aria-hidden="true" />
          )}
          <span>{exporting ? "Exporting..." : "Export PDF"}</span>
        </Button>
      </div>

      {/* Multi-layered filter bar wrapped in semantic <search> */}
      <search aria-label="Filter receipts">
        <div className="grid grid-cols-1 gap-2 rounded-xl border border-border bg-card p-3 sm:grid-cols-2 lg:grid-cols-12">
          <div className="relative sm:col-span-2 lg:col-span-4">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              ref={searchInputRef}
              type="search"
              aria-label="Filter by merchant"
              placeholder="Search merchant (or 'unknown')..."
              value={merchantInput}
              onChange={(e) => onMerchantInputChange(e.target.value)}
              className="pr-10 pl-8"
            />
            {merchantInput ? (
              <button
                type="button"
                aria-label="Clear merchant search"
                onClick={() => onMerchantInputChange("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : (
              <kbd
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 rounded border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground sm:inline-block"
              >
                /
              </kbd>
            )}
          </div>

          <select
            aria-label="Filter by currency"
            value={currency}
            onChange={(e) => onCurrencyChange(e.target.value)}
            className={cn(SELECT_CLS, "lg:col-span-2")}
          >
            <option value="">All currencies</option>
            {CURRENCY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.value}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by platform"
            value={platform}
            onChange={(e) => onPlatformChange(e.target.value)}
            className={cn(SELECT_CLS, "lg:col-span-3")}
          >
            <option value="">All platforms</option>
            {PLATFORM_GROUPS.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.options.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>

          <div className="flex items-center gap-1.5 sm:col-span-2 lg:col-span-3">
            <Input
              type="date"
              aria-label="Filter from date"
              value={from}
              onChange={(e) => onFromChange(e.target.value)}
              className="px-2 text-xs tabular-nums"
            />
            <span aria-hidden="true" className="text-xs text-muted-foreground">–</span>
            <Input
              type="date"
              aria-label="Filter to date"
              value={to}
              onChange={(e) => onToChange(e.target.value)}
              className="px-2 text-xs tabular-nums"
            />
          </div>
        </div>
      </search>

      {/* Financial summary strip (isolated per currency) + active filter chips */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-0.5 text-xs">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {totalsByCurrency.length > 0 ? (
            <>
              <span className="font-medium text-muted-foreground">Filtered total</span>
              {totalsByCurrency.map((row) => (
                <span key={row.currency} className="inline-flex items-baseline gap-1.5">
                  <FormattedTotal currency={row.currency} amount={row.total_amount} className="text-xs" />
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    ({row.count})
                  </span>
                </span>
              ))}
            </>
          ) : (
            <span className="text-muted-foreground tabular-nums">
              {total} receipt{total === 1 ? "" : "s"}
            </span>
          )}
        </div>

        {pills.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Active filters">
            {pills.map((pill) => (
              <span
                key={pill.key}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-card py-0.5 pr-1 pl-2.5 text-[11px] text-foreground"
              >
                <span className="text-muted-foreground">{pill.label}:</span>
                <span className="max-w-36 truncate font-medium">{pill.value}</span>
                <button
                  type="button"
                  aria-label={`Remove ${pill.label} filter`}
                  onClick={pill.onClear}
                  className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            ))}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onResetFilters}
              className="h-6 text-[11px] text-muted-foreground hover:text-foreground"
            >
              Clear all
            </Button>
          </div>
        )}
      </div>

      {/* Contextual bulk action bar (matches cobalt-slate checked row system) */}
      {selectedCount > 0 && (
        <div
          role="region"
          aria-label="Selected receipts actions"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--selection-bar-border)] border-l-[3px] border-l-[var(--row-checked-rail)] bg-[var(--selection-bar-bg)] px-3.5 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-semibold text-foreground tabular-nums">
              {selectedCount} selected
            </span>
            {selectedTotalsByCurrency.length > 0 && (
              <span className="flex flex-wrap items-center gap-x-2.5 text-muted-foreground">
                {selectedTotalsByCurrency.map((row) => (
                  <FormattedTotal key={row.currency} currency={row.currency} amount={row.total_amount} />
                ))}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={exporting}
              onClick={() => onExportPdf("selected")}
              className="bg-background"
            >
              <FileDown className="size-3" aria-hidden="true" /> {exporting ? "Exporting..." : `Export PDF (${selectedCount})`}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={bulkDeleting}
              onClick={onBulkDelete}
              className="border-destructive/35 bg-background text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {bulkDeleting ? (
                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              ) : (
                <Trash2 className="size-3" aria-hidden="true" />
              )}
              Delete selected
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onClearSelection}
              className="text-muted-foreground"
            >
              Clear
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
