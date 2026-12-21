"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Plus, X } from "lucide-react";
import { notifyReceiptsChanged } from "@/components/layout/events";
import { KeyboardShortcutsDialog } from "@/components/receipts/KeyboardShortcutsDialog";
import { ReceiptLedgerTable, type LedgerSortKey } from "@/components/receipts/ReceiptLedgerTable";
import { ReceiptQuickSheet } from "@/components/receipts/ReceiptQuickSheet";
import { ReceiptTableToolbar } from "@/components/receipts/ReceiptTableToolbar";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { HitlDialog } from "@/components/upload/HitlDialog";
import { formatPlatformLabel } from "@/lib/platforms";
import type {
  ReceiptCurrencyTotal,
  ReceiptListResult,
  ReceiptRecord,
  ReceiptSortDirection,
  ReceiptSortField,
  ReceiptStatusCounts,
  ReceiptWithItems,
} from "@/lib/ports";
import { buildReceiptsPdf, triggerPdfDownload } from "@/lib/receipts/export-pdf";

const VALID_LIMITS = new Set([25, 50, 100]);
const VALID_SORT_KEYS = new Set<LedgerSortKey>([
  "created_at",
  "purchase_date",
  "merchant_name",
  "total_amount",
  "status",
]);
const SORT_LABELS: Record<LedgerSortKey, string> = {
  merchant_name: "Merchant",
  purchase_date: "Date",
  status: "Status",
  total_amount: "Total",
  created_at: "Uploaded",
};

function defaultDirectionFor(col: LedgerSortKey): ReceiptSortDirection {
  return col === "merchant_name" || col === "status" ? "asc" : "desc";
}

function normalizeSortFromUrl(raw: string | null): LedgerSortKey {
  if (raw === "total_desc" || raw === "total_asc") return "total_amount";
  if (raw && VALID_SORT_KEYS.has(raw as LedgerSortKey)) return raw as LedgerSortKey;
  return "created_at";
}

export default function ReceiptsExplorerPage() {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const hasLoadedOnceRef = useRef(false);

  const [items, setItems] = useState<ReceiptRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [statusCounts, setStatusCounts] = useState<ReceiptStatusCounts | null>(null);
  const [totalsByCurrency, setTotalsByCurrency] = useState<ReceiptCurrencyTotal[]>([]);

  const [status, setStatus] = useState("");
  const [currency, setCurrency] = useState("");
  const [platform, setPlatform] = useState("");
  const [merchantInput, setMerchantInput] = useState("");
  const [merchantQuery, setMerchantQuery] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [sort, setSort] = useState<ReceiptSortField>("created_at");
  const [sortDir, setSortDir] = useState<ReceiptSortDirection>("desc");
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState("");

  const [selectedIndex, setSelectedIndex] = useState<number>(-1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetRefreshToken, setSheetRefreshToken] = useState(0);
  const [editing, setEditing] = useState<ReceiptWithItems | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Hydrate URL params once on mount (avoids Next.js 16 useSearchParams prerender errors)
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);

    const urlSortRaw = sp.get("sort");
    const urlSort = normalizeSortFromUrl(urlSortRaw);
    const urlDirParam = sp.get("sort_dir");
    const urlDir: ReceiptSortDirection =
      urlSortRaw === "total_asc"
        ? "asc"
        : urlSortRaw === "total_desc"
          ? "desc"
          : urlDirParam === "asc" || urlDirParam === "desc"
            ? urlDirParam
            : defaultDirectionFor(urlSort);
    const urlPage = Math.max(1, Number(sp.get("page")) || 1);
    const rawLimit = Number(sp.get("limit")) || 25;
    const urlLimit = VALID_LIMITS.has(rawLimit) ? rawLimit : 25;
    const urlMerchant = sp.get("merchant") ?? "";

    queueMicrotask(() => {
      setStatus(sp.get("status") ?? "");
      setCurrency((sp.get("currency") ?? "").toUpperCase());
      setPlatform(sp.get("platform") ?? "");
      setMerchantInput(urlMerchant);
      setMerchantQuery(urlMerchant);
      setFrom(sp.get("from") ?? "");
      setTo(sp.get("to") ?? "");
      setSort(urlSort);
      setSortDir(urlDir);
      setPage(urlPage);
      setLimit(urlLimit);
      setHydrated(true);
    });
  }, []);

  // Debounce merchant search input into query
  useEffect(() => {
    if (!hydrated) return;
    if (merchantInput === merchantQuery) return;
    if (!merchantInput.trim()) {
      const t = setTimeout(() => {
        setMerchantQuery("");
        setPage(1);
        setSelectedIndex(-1);
      }, 0);
      return () => clearTimeout(t);
    }
    const timer = setTimeout(() => {
      setMerchantQuery(merchantInput.trim());
      setPage(1);
      setSelectedIndex(-1);
    }, 250);
    return () => clearTimeout(timer);
  }, [hydrated, merchantInput, merchantQuery]);

  // Keep URL query params synced with active ledger state
  useEffect(() => {
    if (!hydrated) return;
    const sp = new URLSearchParams();
    if (status) sp.set("status", status);
    if (currency) sp.set("currency", currency);
    if (platform) sp.set("platform", platform);
    if (merchantQuery) sp.set("merchant", merchantQuery);
    if (from) sp.set("from", from);
    if (to) sp.set("to", to);
    if (sort !== "created_at" || sortDir !== "desc") {
      sp.set("sort", sort);
      sp.set("sort_dir", sortDir);
    }
    if (page > 1) sp.set("page", String(page));
    if (limit !== 25) sp.set("limit", String(limit));
    const qs = sp.toString();
    const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    if (nextUrl !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [hydrated, status, currency, platform, merchantQuery, from, to, sort, sortDir, page, limit]);

  const buildApiParams = useCallback(
    (overrides?: { page?: number; limit?: number }) => {
      const sp = new URLSearchParams();
      sp.set("page", String(overrides?.page ?? page));
      sp.set("limit", String(overrides?.limit ?? limit));
      sp.set("sort", sort);
      sp.set("sort_dir", sortDir);
      if (status) sp.set("status", status);
      if (currency) sp.set("currency", currency);
      if (platform) sp.set("platform", platform);
      if (merchantQuery) sp.set("merchant", merchantQuery);
      if (from) sp.set("from", from);
      if (to) sp.set("to", to);
      return sp;
    },
    [page, limit, sort, sortDir, status, currency, platform, merchantQuery, from, to],
  );

  const fetchReceipts = useCallback(
    async (signal?: AbortSignal) => {
      if (hasLoadedOnceRef.current) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/receipts?${buildApiParams().toString()}`, {
          signal,
          cache: "no-store",
        });
        if (!res.ok) {
          const json = (await res.json().catch(() => null)) as { error?: string } | null;
          setError(json?.error ?? `Request failed (${res.status}).`);
          return;
        }
        const json = (await res.json()) as ReceiptListResult;
        const nextItems = json.items ?? [];
        const nextTotal = json.total ?? 0;
        hasLoadedOnceRef.current = true;
        setItems(nextItems);
        setTotal(nextTotal);
        if (json.status_counts) setStatusCounts(json.status_counts);
        setTotalsByCurrency(json.totals_by_currency ?? []);
        setSelectedIds((prev) => {
          if (prev.size === 0) return prev;
          const visible = new Set(nextItems.map((r) => r.id));
          const next = new Set([...prev].filter((id) => visible.has(id)));
          return next.size === prev.size ? prev : next;
        });
      } catch (err) {
        if ((err as { name?: string })?.name !== "AbortError") {
          setError(err instanceof Error ? err.message : "Network error while loading receipts.");
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [buildApiParams],
  );

  useEffect(() => {
    if (!hydrated) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchReceipts(controller.signal);
    }, 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [hydrated, fetchReceipts]);

  const openEditById = useCallback(async (id: string) => {
    setActionError(null);
    try {
      const res = await fetch(`/api/receipts/${id}`, { cache: "no-store" });
      if (!res.ok) {
        setActionError("Could not load receipt details for editing.");
        return;
      }
      const json = (await res.json()) as { receipt?: ReceiptWithItems };
      if (json.receipt) {
        setEditing(json.receipt);
        setDialogOpen(true);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to open editor.");
    }
  }, []);

  const retryReceiptById = useCallback(
    async (id: string) => {
      setRetryingId(id);
      setActionError(null);
      try {
        const res = await fetch(`/api/receipts/${id}/retry`, { method: "POST" });
        if (!res.ok) {
          const json = (await res.json().catch(() => null)) as { error?: string } | null;
          setActionError(json?.error ?? "Could not retry receipt processing.");
          return;
        }
        notifyReceiptsChanged();
        setLiveStatus("Queued receipt for retry.");
        await fetchReceipts();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to retry receipt.");
      } finally {
        setRetryingId(null);
      }
    },
    [fetchReceipts],
  );

  const disputeReceiptById = useCallback(async (id: string) => {
    setActionError(null);
    try {
      const res = await fetch(`/api/receipts/${id}/dispute`, { method: "POST" });
      const json = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
      if (!res.ok) {
        setActionError(json?.error ?? "Could not flag this receipt.");
        return;
      }
      setLiveStatus(json?.message ?? "Thanks, flagged for review.");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not flag this receipt.");
    }
  }, []);

  const deleteReceiptById = useCallback(
    async (id: string, label: string) => {
      if (!window.confirm(`Delete "${label}" permanently?`)) return;
      setDeletingId(id);
      setActionError(null);
      try {
        const res = await fetch(`/api/receipts/${id}`, { method: "DELETE" });
        if (!res.ok) {
          const json = (await res.json().catch(() => null)) as { error?: string } | null;
          setActionError(json?.error ?? "Failed to delete receipt.");
          return;
        }
        setSelectedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        notifyReceiptsChanged();
        setLiveStatus(`Deleted receipt ${label}.`);
        await fetchReceipts();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to delete receipt.");
      } finally {
        setDeletingId(null);
      }
    },
    [fetchReceipts],
  );

  const bulkDeleteSelected = useCallback(async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    if (!window.confirm(`Delete ${ids.length} selected receipt${ids.length === 1 ? "" : "s"} permanently?`)) {
      return;
    }
    setBulkDeleting(true);
    setActionError(null);
    try {
      const statuses = await Promise.all(
        ids.map((id) =>
          fetch(`/api/receipts/${id}`, { method: "DELETE" })
            .then((r) => r.status)
            .catch(() => 500),
        ),
      );
      const deletedCount = statuses.filter((s) => s >= 200 && s < 300).length;
      const forbiddenCount = statuses.filter((s) => s === 403).length;
      const otherFailed = statuses.length - deletedCount - forbiddenCount;
      setSelectedIds(new Set());
      setSelectedIndex(-1);
      notifyReceiptsChanged();
      if (forbiddenCount > 0 || otherFailed > 0) {
        const parts = [`Deleted ${deletedCount} receipt${deletedCount === 1 ? "" : "s"}`];
        if (forbiddenCount > 0) {
          parts.push(`${forbiddenCount} skipped (only uploader or admin can delete)`);
        }
        if (otherFailed > 0) {
          parts.push(`${otherFailed} failed`);
        }
        setActionError(`${parts.join("; ")}.`);
      } else {
        setLiveStatus(`Deleted ${ids.length} selected receipts.`);
      }
      await fetchReceipts();
    } finally {
      setBulkDeleting(false);
    }
  }, [fetchReceipts, selectedIds]);

  const handleExportPdf = useCallback(
    async (scope: "filtered" | "selected") => {
      setExporting(true);
      setActionError(null);
      try {
        let rows: ReceiptRecord[];
        let totalMatching = total;
        if (scope === "selected") {
          rows = items.filter((r) => selectedIds.has(r.id));
          totalMatching = rows.length;
        } else {
          const collected: ReceiptRecord[] = [];
          const maxPages = 5; // ceiling: 500 rows per client-generated PDF statement
          for (let p = 1; p <= maxPages; p++) {
            const res = await fetch(`/api/receipts?${buildApiParams({ page: p, limit: 100 }).toString()}`, {
              cache: "no-store",
            });
            if (!res.ok) {
              setActionError("Couldn't generate the PDF statement. Try again.");
              return;
            }
            const json = (await res.json()) as ReceiptListResult;
            const batch = json.items ?? [];
            totalMatching = json.total ?? totalMatching;
            collected.push(...batch);
            if (batch.length < 100 || collected.length >= totalMatching) break;
          }
          rows = collected;
        }
        if (rows.length === 0) return;

        const activeFilters: string[] = [];
        if (status) activeFilters.push(`Status: ${status.replace("_", " ")}`);
        if (currency) activeFilters.push(`Currency: ${currency}`);
        if (platform) activeFilters.push(`Platform: ${formatPlatformLabel(platform)}`);
        if (merchantQuery.trim()) activeFilters.push(`Search: ${merchantQuery.trim()}`);
        if (from) activeFilters.push(`From: ${from}`);
        if (to) activeFilters.push(`To: ${to}`);

        const now = new Date();
        const localIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
        const scopeLabel =
          scope === "selected"
            ? `${rows.length} selected ${rows.length === 1 ? "receipt" : "receipts"}`
            : activeFilters.length > 0
              ? "Filtered receipts"
              : "All receipts";

        const bytes = buildReceiptsPdf(rows, {
          scopeLabel,
          generatedDateIso: localIso,
          totalMatchingCount: totalMatching,
          activeFilters,
          exportCap: 500,
        });
        triggerPdfDownload(bytes, `aira-expense-statement-${localIso}.pdf`);
        setLiveStatus(`Exported PDF statement (${rows.length} ${rows.length === 1 ? "receipt" : "receipts"}).`);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Couldn't export the PDF statement. Try again.");
      } finally {
        setExporting(false);
      }
    },
    [buildApiParams, currency, from, items, merchantQuery, platform, selectedIds, status, to, total],
  );

  const handleSortChange = useCallback(
    (col: LedgerSortKey) => {
      const currentKey: LedgerSortKey =
        sort === "total_desc" || sort === "total_asc" ? "total_amount" : sort;
      const nextDir: ReceiptSortDirection =
        currentKey === col ? (sortDir === "asc" ? "desc" : "asc") : defaultDirectionFor(col);
      setSort(col);
      setSortDir(nextDir);
      setPage(1);
      setSelectedIndex(-1);
      setLiveStatus(
        `Sorted by ${SORT_LABELS[col]}, ${nextDir === "asc" ? "ascending" : "descending"}, ${total} receipts`,
      );
    },
    [sort, sortDir, total],
  );

  const toggleRowCheck = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleAllCheck = useCallback(() => {
    setSelectedIds((prev) => {
      const allSelected = items.length > 0 && items.every((r) => prev.has(r.id));
      if (allSelected) return new Set();
      return new Set(items.map((r) => r.id));
    });
  }, [items]);

  const resetFilters = useCallback(() => {
    setStatus("");
    setCurrency("");
    setPlatform("");
    setMerchantInput("");
    setMerchantQuery("");
    setFrom("");
    setTo("");
    setPage(1);
    setSelectedIndex(-1);
    setLiveStatus("Cleared all filters.");
  }, []);

  // Power-user keyboard triage: J/K/Arrow navigate, Enter preview, E edit, X select, / search, Esc clear selection
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (dialogOpen) return;
      const target = event.target as HTMLElement | null;
      const inControl =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable ||
        Boolean(target?.closest("dialog[open], [cmdk-root]"));
      if (inControl || event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen((prev) => !prev);
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === "Escape" && !sheetOpen && selectedIds.size > 0) {
        event.preventDefault();
        setSelectedIds(new Set());
        return;
      }
      if (items.length === 0) return;

      if (event.key === "j" || event.key === "J" || event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((prev) => Math.min(items.length - 1, prev + 1));
      } else if (event.key === "k" || event.key === "K" || event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((prev) => (prev <= 0 ? 0 : prev - 1));
      } else if (event.key === "Enter" && selectedIndex >= 0 && !sheetOpen) {
        event.preventDefault();
        setSheetOpen(true);
      } else if ((event.key === "e" || event.key === "E") && selectedIndex >= 0 && !sheetOpen) {
        const rec = items[selectedIndex];
        if (rec && !(rec.status === "failed" && rec.food_evidence === "not_food")) {
          event.preventDefault();
          void openEditById(rec.id);
        }
      } else if ((event.key === "x" || event.key === "X") && selectedIndex >= 0 && !sheetOpen) {
        const rec = items[selectedIndex];
        if (rec) {
          event.preventDefault();
          toggleRowCheck(rec.id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dialogOpen, items, openEditById, selectedIds.size, selectedIndex, sheetOpen, toggleRowCheck]);

  const hasFilters = Boolean(status || currency || platform || merchantQuery.trim() || from || to);

  const selectedTotalsByCurrency = useMemo<ReceiptCurrencyTotal[]>(() => {
    if (selectedIds.size === 0) return [];
    const map = new Map<string, ReceiptCurrencyTotal>();
    for (const r of items) {
      if (!selectedIds.has(r.id)) continue;
      const cur = r.currency.toUpperCase();
      const prev = map.get(cur) ?? { currency: cur, count: 0, total_amount: 0 };
      prev.count += 1;
      const foodSpend = Math.max(0, r.total_amount - (r.non_food_amount ?? 0));
      prev.total_amount = Math.round((prev.total_amount + foodSpend) * 100) / 100;
      map.set(cur, prev);
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency));
  }, [items, selectedIds]);

  const activeReceipt = selectedIndex >= 0 && selectedIndex < items.length ? items[selectedIndex]! : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Receipts</h1>
          <p className="text-sm text-muted-foreground tabular-nums">
            {total} receipt{total === 1 ? "" : "s"}
            {hasFilters ? " matching filters" : ""}
          </p>
        </div>

        <Link href="/upload" className={buttonVariants({ size: "default" })}>
          <Plus className="size-4" aria-hidden="true" /> Upload receipt
        </Link>
      </div>

      {actionError && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertDescription className="flex items-center justify-between gap-2 text-xs">
            <span>{actionError}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => setActionError(null)}
              className="rounded p-0.5 hover:bg-destructive/15"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </AlertDescription>
        </Alert>
      )}

      <ReceiptTableToolbar
        status={status}
        statusCounts={statusCounts}
        totalsByCurrency={totalsByCurrency}
        total={total}
        currency={currency}
        platform={platform}
        merchantInput={merchantInput}
        merchantQuery={merchantQuery}
        from={from}
        to={to}
        selectedCount={selectedIds.size}
        selectedTotalsByCurrency={selectedTotalsByCurrency}
        exporting={exporting}
        bulkDeleting={bulkDeleting}
        searchInputRef={searchInputRef}
        onStatusChange={(next) => {
          setStatus(next);
          setPage(1);
          setSelectedIndex(-1);
        }}
        onMerchantInputChange={setMerchantInput}
        onCurrencyChange={(next) => {
          setCurrency(next);
          setPage(1);
          setSelectedIndex(-1);
        }}
        onPlatformChange={(next) => {
          setPlatform(next);
          setPage(1);
          setSelectedIndex(-1);
        }}
        onFromChange={(next) => {
          setFrom(next);
          setPage(1);
          setSelectedIndex(-1);
        }}
        onToChange={(next) => {
          setTo(next);
          setPage(1);
          setSelectedIndex(-1);
        }}
        onResetFilters={resetFilters}
        onExportPdf={(scope) => void handleExportPdf(scope)}
        onBulkDelete={() => void bulkDeleteSelected()}
        onClearSelection={() => setSelectedIds(new Set())}
      />

      <ReceiptLedgerTable
        items={items}
        total={total}
        page={page}
        limit={limit}
        loading={loading}
        refreshing={refreshing}
        error={error}
        hasFilters={hasFilters}
        sort={sort}
        sortDir={sortDir}
        selectedIndex={selectedIndex}
        selectedIds={selectedIds}
        retryingId={retryingId}
        deletingId={deletingId}
        liveStatus={liveStatus}
        onSortChange={handleSortChange}
        onRowSelect={(idx) => {
          setSelectedIndex(idx);
          setSheetOpen(true);
        }}
        onToggleRowCheck={toggleRowCheck}
        onToggleAllCheck={toggleAllCheck}
        onEditRow={(id) => void openEditById(id)}
        onRetryRow={(id) => void retryReceiptById(id)}
        onDisputeRow={(id) => void disputeReceiptById(id)}
        onDeleteRow={(id, label) => void deleteReceiptById(id, label)}
        onPageChange={(nextPage) => {
          setPage(nextPage);
          setSelectedIndex(-1);
        }}
        onLimitChange={(nextLimit) => {
          setLimit(nextLimit);
          setPage(1);
          setSelectedIndex(-1);
        }}
        onResetFilters={resetFilters}
        onRetryFetch={() => void fetchReceipts()}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />

      <KeyboardShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <ReceiptQuickSheet
        receiptId={activeReceipt?.id ?? null}
        open={sheetOpen && Boolean(activeReceipt)}
        onOpenChange={setSheetOpen}
        refreshToken={sheetRefreshToken}
        hasPrev={selectedIndex > 0}
        hasNext={selectedIndex >= 0 && selectedIndex < items.length - 1}
        onPrev={() => setSelectedIndex((prev) => Math.max(0, prev - 1))}
        onNext={() => setSelectedIndex((prev) => Math.min(items.length - 1, prev + 1))}
        onEdit={(detail) => {
          setEditing(detail);
          setDialogOpen(true);
        }}
      />

      <HitlDialog
        receipt={editing}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onSaved={() => {
          setSheetRefreshToken((t) => t + 1);
          notifyReceiptsChanged();
          void fetchReceipts();
        }}
      />
    </div>
  );
}
