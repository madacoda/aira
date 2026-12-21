"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  RefreshCw,
  Trash2,
  UploadCloud,
  XCircle,
} from "lucide-react";
import { notifyReceiptsChanged } from "@/components/layout/events";
import { StatusBadge } from "@/components/StatusBadge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { HitlDialog } from "@/components/upload/HitlDialog";
import { isSupportedCurrency } from "@/lib/currencies";
import { formatMoney, formatReceiptMerchant, formatReceiptTotal, formatRelativeTime, formatTimestamp } from "@/lib/format";
import { formatPlatformLabel } from "@/lib/platforms";
import type { ReceiptRecord, ReceiptWithItems } from "@/lib/ports";
import { cn } from "cn";

const TERMINAL_STATUSES = new Set(["verified", "needs_review", "failed"]);

interface BannerState {
  kind: "ok" | "err" | "dup";
  text: string;
  existingId?: string;
}

function isInFlight(status: string | undefined): boolean {
  return status === "pending" || status === "processing";
}

export default function UploadPage() {
  const [recent, setRecent] = useState<ReceiptRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeDetail, setActiveDetail] = useState<ReceiptWithItems | null>(null);
  const [activeStartedAt, setActiveStartedAt] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<ReceiptWithItems | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const activeDoneRef = useRef<string | null>(null);

  const loadRecent = useCallback(async (signal?: AbortSignal) => {
    const res = await fetch("/api/receipts?limit=20&sort=created_at", { signal, cache: "no-store" });
    if (res.ok) {
      const json = await res.json();
      setRecent(json.items ?? []);
      setTotalCount(Number(json.total ?? (json.items?.length ?? 0)));
      setNowMs(Date.now());
    }
  }, []);

  const hasPendingInRecent = useMemo(
    () => recent.some((r) => isInFlight(r.status)),
    [recent],
  );

  // Adaptive queue polling: 1.5s while active & visible; stops cleanly when idle or hidden
  useEffect(() => {
    const controller = new AbortController();
    const isActive = hasPendingInRecent || isInFlight(activeDetail?.status);
    const poll = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void loadRecent(controller.signal).catch(() => undefined);
    };
    const kickoff = setTimeout(poll, 0);
    const timer = isActive ? setInterval(poll, 1_500) : null;
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        void loadRecent(controller.signal).catch(() => undefined);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      clearTimeout(kickoff);
      if (timer) clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      controller.abort();
    };
  }, [loadRecent, hasPendingInRecent, activeDetail?.status]);

  // Dedicated 1s tracker for the active receipt (independent of list sort/pagination/date)
  useEffect(() => {
    if (!activeId) return;
    const controller = new AbortController();
    let stopped = false;

    const tickDetail = async () => {
      try {
        const res = await fetch(`/api/receipts/${activeId}`, { signal: controller.signal, cache: "no-store" });
        if (!res.ok) return;
        const json = await res.json();
        const detail = json.receipt as ReceiptWithItems;
        if (stopped) return;
        setActiveDetail(detail);
        if (TERMINAL_STATUSES.has(detail.status)) {
          stopped = true;
          clearInterval(pollTimer);
          if (activeDoneRef.current !== detail.id) {
            activeDoneRef.current = detail.id;
            if (activeStartedAt) setElapsedMs(Math.max(0, Date.now() - activeStartedAt));
            notifyReceiptsChanged();
            void loadRecent().catch(() => undefined);
          }
        }
      } catch {
        // Ignore abort / transient poll failures
      }
    };

    const pollTimer = setInterval(() => {
      if (!stopped) void tickDetail();
    }, 1_000);
    const kickoff = setTimeout(() => {
      if (!stopped) void tickDetail();
    }, 0);

    return () => {
      stopped = true;
      clearTimeout(kickoff);
      clearInterval(pollTimer);
      controller.abort();
    };
  }, [activeId, activeStartedAt, loadRecent]);

  // Live elapsed timer while active receipt is queued or processing
  useEffect(() => {
    if (!activeId || !activeStartedAt || (activeDetail && TERMINAL_STATUSES.has(activeDetail.status))) {
      return;
    }
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - activeStartedAt));
    }, 250);
    return () => clearInterval(timer);
  }, [activeId, activeStartedAt, activeDetail]);

  const queueCounts = useMemo(() => {
    const counts = { processing: 0, needs_review: 0, verified: 0, failed: 0 };
    for (const r of recent) {
      if (r.status === "pending" || r.status === "processing") counts.processing++;
      else if (r.status === "needs_review") counts.needs_review++;
      else if (r.status === "verified") counts.verified++;
      else if (r.status === "failed") counts.failed++;
    }
    return counts;
  }, [recent]);

  function startTracking(receiptId: string) {
    activeDoneRef.current = null;
    setActiveId(receiptId);
    setActiveDetail(null);
    setActiveStartedAt(Date.now());
    setElapsedMs(0);
  }

  // The image is already deleted, so this can't restore the receipt; it puts it first in the weekly rules review.
  async function disputeRejection(receiptId: string) {
    try {
      const res = await fetch(`/api/receipts/${receiptId}/dispute`, { method: "POST" });
      const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      setBanner(res.ok ? { kind: "ok", text: json.message ?? "Thanks, flagged for review." } : { kind: "err", text: json.error ?? "Could not flag this receipt." });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Could not flag this receipt." });
    }
  }

  async function handleFile(file: File) {
    setUploading(true);
    setBanner(null);
    try {
      const fd = new FormData();
      fd.set("file", file);
      fd.set("timezone", Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Jakarta");
      const res = await fetch("/api/receipts/upload", { method: "POST", body: fd });
      const json = await res.json();
      if (res.status === 409) {
        const existingId = json.existing_receipt_id ? String(json.existing_receipt_id) : undefined;
        setBanner({
          kind: "dup",
          text: `This receipt was already uploaded${existingId ? ` (${existingId.slice(0, 8)})` : ""}.`,
          existingId,
        });
      } else if (!res.ok) {
        setBanner({ kind: "err", text: json.error ?? `Upload failed (HTTP ${res.status}).` });
      } else {
        const receiptId = String(json.receipt_id);
        startTracking(receiptId);
        notifyReceiptsChanged();
        await loadRecent();
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Upload error." });
    } finally {
      setUploading(false);
    }
  }

  async function openReview(id: string) {
    const res = await fetch(`/api/receipts/${id}`, { cache: "no-store" });
    if (res.ok) {
      const json = await res.json();
      setEditing(json.receipt as ReceiptWithItems);
      setDialogOpen(true);
    }
  }

  async function retryJob(id: string) {
    const res = await fetch(`/api/receipts/${id}/retry`, { method: "POST" });
    if (res.ok) {
      setBanner(null);
      startTracking(id);
      notifyReceiptsChanged();
      await loadRecent();
    } else {
      const json = await res.json().catch(() => ({}));
      setBanner({ kind: "err", text: json.error ?? `Retry failed (HTTP ${res.status}).` });
    }
  }

  async function deleteReceipt(id: string, merchantName: string) {
    if (!window.confirm(`Delete "${merchantName}" (${id.slice(0, 8)})?`)) return;
    setDeletingId(id);
    try {
      const res = await fetch(`/api/receipts/${id}`, { method: "DELETE" });
      if (res.ok) {
        if (activeId === id) {
          setActiveId(null);
          setActiveDetail(null);
        }
        setBanner({ kind: "ok", text: `Deleted receipt ${id.slice(0, 8)}.` });
        notifyReceiptsChanged();
        await loadRecent();
      } else {
        const json = await res.json().catch(() => ({}));
        setBanner({ kind: "err", text: json.error ?? `Delete failed (HTTP ${res.status}).` });
      }
    } finally {
      setDeletingId(null);
    }
  }

  const activeStatus = activeDetail?.status ?? "pending";
  const activeIsRunning = Boolean(activeId) && !TERMINAL_STATUSES.has(activeStatus);
  const activeJob = activeDetail?.job ?? null;
  const isRetryBackoff = activeIsRunning && activeJob?.status === "queued" && activeJob.attempts > 0;
  const currentNowMs = activeStartedAt ? activeStartedAt + elapsedMs : nowMs;
  const retryInSec =
    isRetryBackoff && activeJob?.next_run_at
      ? Math.max(0, Math.ceil((Date.parse(activeJob.next_run_at) - currentNowMs) / 1000))
      : 0;
  const stageIndex = activeStatus === "pending" ? 0 : activeStatus === "processing" ? 1 : 2;
  const elapsedLabel = `${(elapsedMs / 1000).toFixed(1)}s`;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Upload receipt</h1>
        <p className="text-sm text-muted-foreground">
          Supports IDR and USD receipts from delivery apps, merchant apps, e-wallets, emails, and paper receipts.
        </p>
      </div>

      <label
        htmlFor="receipt-file-input"
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          const f = e.dataTransfer.files?.[0];
          if (f) void handleFile(f);
        }}
        className={cn(
          "flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed bg-card p-10 text-center transition-colors",
          isDragging
            ? "border-primary bg-accent/60"
            : "border-border hover:border-primary/60 hover:bg-muted/35",
        )}
      >
        <div className="mb-3 flex size-11 items-center justify-center rounded-lg border border-border bg-muted/50">
          <UploadCloud className={cn("size-5", isDragging ? "text-primary" : "text-muted-foreground")} aria-hidden="true" />
        </div>
        <span className="text-sm font-semibold text-foreground">
          {uploading ? "Uploading..." : "Drop a receipt here or click to browse"}
        </span>
        <span className="mt-1 text-xs text-muted-foreground">
          JPEG, PNG, WebP, HEIC, or PDF up to 10 MB, duplicate check and local OCR
        </span>
        <input
          id="receipt-file-input"
          type="file"
          accept="image/*,application/pdf"
          className="sr-only"
          disabled={uploading}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            e.target.value = "";
          }}
        />
      </label>

      {banner && (
        <Alert
          variant={banner.kind === "err" ? "destructive" : "default"}
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 py-3",
            banner.kind === "dup" &&
              "border-amber-300 bg-amber-50/70 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/35 dark:text-amber-100",
            banner.kind === "ok" &&
              "border-emerald-200 bg-emerald-50/70 text-emerald-950 dark:border-emerald-500/40 dark:bg-emerald-950/35 dark:text-emerald-100",
          )}
        >
          <AlertDescription className="text-sm font-medium text-current">{banner.text}</AlertDescription>
          {banner.existingId && (
            <div className="flex items-center gap-2">
              <Button variant="outline" size="xs" onClick={() => void openReview(banner.existingId!)}>
                Review existing
              </Button>
              <Link href={`/receipts/${banner.existingId}`} className={buttonVariants({ size: "xs" })}>
                Inspect <ExternalLink className="size-3" aria-hidden="true" />
              </Link>
            </div>
          )}
        </Alert>
      )}

      {/* Live Active Extraction Card */}
      {activeId && (
        <Card
          aria-live="polite"
          className={cn(
            "ring-1",
            activeStatus === "verified"
              ? "border-emerald-200 bg-emerald-50/45 ring-emerald-200/80 dark:border-emerald-500/35 dark:bg-emerald-950/25 dark:ring-emerald-500/30"
              : activeStatus === "needs_review"
                ? "border-amber-200 bg-amber-50/45 ring-amber-200/80 dark:border-amber-500/35 dark:bg-amber-950/25 dark:ring-amber-500/30"
                : activeStatus === "failed"
                  ? "border-red-200 bg-red-50/45 ring-red-200/80 dark:border-red-500/35 dark:bg-red-950/25 dark:ring-red-500/30"
                  : "border-sky-200 bg-sky-50/45 ring-sky-200/80 dark:border-sky-500/35 dark:bg-sky-950/25 dark:ring-sky-500/30",
          )}
        >
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  {activeIsRunning ? (
                    <Loader2 className="size-4 animate-spin text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  ) : activeStatus === "verified" ? (
                    <CheckCircle2 className="size-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                  ) : activeStatus === "needs_review" ? (
                    <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                  ) : (
                    <XCircle className="size-4 text-red-700 dark:text-red-400" aria-hidden="true" />
                  )}
                  <h2 className="text-sm font-semibold text-foreground">
                    {isRetryBackoff
                      ? retryInSec > 0
                        ? `Retrying in ${retryInSec}s...`
                        : "Queued for retry..."
                      : activeStatus === "pending"
                        ? "Queued"
                        : activeStatus === "processing"
                          ? "Reading receipt..."
                          : activeStatus === "verified"
                            ? "Verified"
                            : activeStatus === "needs_review"
                              ? "Ready to review"
                              : activeDetail?.food_evidence === "not_food"
                                ? "Rejected (not food)"
                                : "Couldn't read receipt"}
                  </h2>
                  <StatusBadge status={activeStatus} />
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                  <span className="inline-flex items-center gap-1 font-mono font-medium">
                    <Clock className="size-3.5" aria-hidden="true" /> {elapsedLabel}
                  </span>
                  {activeDetail?.job && activeIsRunning && (
                    <span>
                      Attempt {Math.max(1, activeDetail.job.attempts)} / {activeDetail.job.max_attempts}
                      {isRetryBackoff && retryInSec > 0 ? ` (retrying in ${retryInSec}s)` : ""}
                    </span>
                  )}
                  {activeDetail?.confidence_score !== null && activeDetail?.confidence_score !== undefined && (
                    <span>{Math.round(activeDetail.confidence_score * 100)}% confidence</span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!activeIsRunning && (activeStatus === "needs_review" || activeStatus === "verified") && (
                  <Button size="sm" onClick={() => void openReview(activeId)}>
                    {activeStatus === "needs_review" ? "Review & verify" : "Edit"}
                  </Button>
                )}
                {activeStatus === "failed" && activeDetail?.food_evidence !== "not_food" && (
                  <Button variant="outline" size="sm" onClick={() => void retryJob(activeId)}>
                    Retry
                  </Button>
                )}
                <Link href={`/receipts/${activeId}`} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  View details <ExternalLink className="size-3" aria-hidden="true" />
                </Link>
                {!activeIsRunning && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setActiveId(null);
                      setActiveDetail(null);
                    }}
                  >
                    Dismiss
                  </Button>
                )}
              </div>
            </div>

            <ol className="grid grid-cols-3 gap-2 text-xs">
              {[
                { label: "1. Queued", active: stageIndex >= 0 },
                { label: "2. Reading receipt", active: stageIndex >= 1 },
                {
                  label:
                    activeStatus === "failed"
                      ? "3. Failed"
                      : activeStatus === "needs_review"
                        ? "3. Needs review"
                        : "3. Done",
                  active: stageIndex >= 2,
                },
              ].map((step, i) => (
                <li
                  key={step.label}
                  className={cn(
                    "rounded-md border px-3 py-1.5 font-medium",
                    step.active
                      ? i === 2 && activeStatus === "failed"
                        ? "border-red-300 bg-red-100/80 text-red-900 dark:border-red-500/40 dark:bg-red-950/60 dark:text-red-200"
                        : i === 2 && activeStatus === "needs_review"
                          ? "border-amber-300 bg-amber-100/80 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-200"
                          : i === 2 && activeStatus === "verified"
                            ? "border-emerald-300 bg-emerald-100/80 text-emerald-950 dark:border-emerald-500/40 dark:bg-emerald-950/60 dark:text-emerald-200"
                            : "border-sky-300 bg-sky-100/80 text-sky-950 dark:border-sky-500/40 dark:bg-sky-950/60 dark:text-sky-200"
                      : "border-border bg-card/60 text-muted-foreground",
                  )}
                >
                  {step.label}
                </li>
              ))}
            </ol>

            {activeIsRunning && activeJob?.last_error && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-200">
                <span className="font-semibold">
                  Attempt {activeJob.attempts} failed
                  {isRetryBackoff && retryInSec > 0 ? `, retrying in ${retryInSec}s` : ", retrying"}:
                </span>{" "}
                <span className="break-words font-mono text-[11px]">{activeJob.last_error}</span>
              </div>
            )}

            {activeDetail && !activeIsRunning && (
              <div className="rounded-lg border border-border bg-card/90 px-3 py-2.5 text-xs text-foreground">
                {activeStatus === "failed" ? (
                  <div className="space-y-2">
                    <p className="font-medium text-destructive">
                      {activeDetail.failure_reason ?? "Unable to extract readable food items."}
                    </p>
                    {activeDetail.food_evidence === "not_food" && (
                      <Button type="button" variant="outline" size="xs" onClick={() => void disputeRejection(activeDetail.id)}>
                        This is actually food
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                      <span className="font-semibold">
                        {(() => {
                          const m = formatReceiptMerchant(activeDetail);
                          return m.isMissing ? (
                            <span
                              className={cn(
                                "italic",
                                m.isConfirmedUnknown ? "text-muted-foreground" : "text-amber-800 dark:text-amber-300",
                              )}
                            >
                              {m.label}
                            </span>
                          ) : (
                            m.label
                          );
                        })()}
                      </span>
                      <span className="font-mono text-muted-foreground">{activeDetail.purchase_local_date}</span>
                      <span className="font-mono font-semibold">{formatMoney(activeDetail.currency, activeDetail.total_amount)}</span>
                      <span className="text-muted-foreground">
                        {activeDetail.items.length} item{activeDetail.items.length === 1 ? "" : "s"}
                      </span>
                      <span className="text-muted-foreground">{formatPlatformLabel(activeDetail.platform)}</span>
                    </div>
                    {activeDetail.insight?.summary_text && (
                      <p className="text-muted-foreground">{activeDetail.insight.summary_text}</p>
                    )}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Recent Uploads */}
      <Card className="ring-border/90">
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-3">
          <div>
            <CardTitle className="text-sm font-semibold">Recent uploads</CardTitle>
            <CardDescription className="text-xs tabular-nums">
              {recent.length} of {totalCount} receipt{totalCount === 1 ? "" : "s"}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {queueCounts.processing > 0 && (
              <Badge
                variant="outline"
                className="border-sky-200 bg-sky-50 text-sky-800 tabular-nums dark:border-sky-500/35 dark:bg-sky-950/60 dark:text-sky-300"
              >
                {queueCounts.processing} processing
              </Badge>
            )}
            <Badge
              variant="outline"
              className="border-amber-200 bg-amber-50 text-amber-900 tabular-nums dark:border-amber-500/35 dark:bg-amber-950/60 dark:text-amber-300"
            >
              {queueCounts.needs_review} needs review
            </Badge>
            <Badge
              variant="outline"
              className="border-emerald-200 bg-emerald-50 text-emerald-900 tabular-nums dark:border-emerald-500/35 dark:bg-emerald-950/60 dark:text-emerald-300"
            >
              {queueCounts.verified} verified
            </Badge>
            {queueCounts.failed > 0 && (
              <Badge
                variant="outline"
                className="border-red-200 bg-red-50 text-red-900 tabular-nums dark:border-red-500/35 dark:bg-red-950/60 dark:text-red-300"
              >
                {queueCounts.failed} failed
              </Badge>
            )}
            <Button variant="outline" size="xs" onClick={() => void loadRecent()} className="ml-1">
              <RefreshCw className="size-3" aria-hidden="true" /> Refresh
            </Button>
          </div>
        </CardHeader>

        <CardContent>
          {recent.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">No receipts uploaded yet.</p>
          ) : (
            <ul className="divide-y divide-border/70">
              {recent.map((r) => {
                const totalInfo = formatReceiptTotal(r);
                return (
                <li
                  key={r.id}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-3 py-3",
                    r.id === activeId && "-mx-2 rounded-lg bg-accent/55 px-2",
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/receipts/${r.id}`}
                        className="truncate text-sm font-semibold text-foreground hover:text-primary hover:underline"
                      >
                        {(() => {
                          const m = formatReceiptMerchant(r);
                          return m.isMissing ? (
                            <span
                              className={cn(
                                "italic",
                                m.isConfirmedUnknown ? "text-muted-foreground" : "text-amber-800 dark:text-amber-300",
                              )}
                            >
                              {m.label}
                            </span>
                          ) : (
                            m.label
                          );
                        })()}
                      </Link>
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {r.id.slice(0, 8)}
                      </span>
                      <StatusBadge status={r.status} />
                      {!isInFlight(r.status) && !(r.status === "failed" && r.total_amount === 0) && !isSupportedCurrency(r.currency) && (
                        <Badge
                          variant="outline"
                          className="h-5 border-amber-300 bg-amber-50 text-[11px] text-amber-900 dark:border-amber-500/40 dark:bg-amber-950 dark:text-amber-300"
                        >
                          Unsupported: {r.currency}
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                      <span className="font-medium text-foreground/80" title={r.created_at}>
                        Uploaded {formatRelativeTime(r.created_at, nowMs)} ({formatTimestamp(r.created_at)})
                      </span>
                      <span>·</span>
                      <span className="font-mono">{r.purchase_local_date}</span>
                      <span>·</span>
                      <span>{formatPlatformLabel(r.platform)}</span>
                      <span>·</span>
                      {totalInfo.isPending || totalInfo.isUnavailable ? (
                        <span className="italic text-muted-foreground">{totalInfo.label}</span>
                      ) : (
                        <span className="font-mono font-medium text-foreground">{totalInfo.label}</span>
                      )}
                    </div>
                    {r.failure_reason && <p className="text-xs font-medium text-destructive">{r.failure_reason}</p>}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Link href={`/receipts/${r.id}`} className={buttonVariants({ variant: "outline", size: "xs" })}>
                      View
                    </Link>
                    {(r.status === "needs_review" || r.status === "verified") && (
                      <Button variant="outline" size="xs" onClick={() => void openReview(r.id)}>
                        {r.status === "needs_review" ? "Review & verify" : "Edit"}
                      </Button>
                    )}
                    {r.status === "failed" && r.food_evidence === "not_food" && (
                      <Button variant="outline" size="xs" onClick={() => void disputeRejection(r.id)}>
                        This is food
                      </Button>
                    )}
                    {r.status === "failed" && r.food_evidence !== "not_food" && (
                      <Button variant="outline" size="xs" onClick={() => void retryJob(r.id)}>
                        Retry
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Delete receipt ${r.id.slice(0, 8)}`}
                      title={
                        r.can_delete !== false
                          ? "Delete receipt"
                          : "Only the uploader or an admin can delete this receipt"
                      }
                      disabled={deletingId === r.id || r.can_delete === false}
                      onClick={() => void deleteReceipt(r.id, formatReceiptMerchant(r).label)}
                      className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <HitlDialog
        receipt={editing}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onSaved={() => {
          setBanner({ kind: "ok", text: "Receipt saved and verified." });
          if (editing && editing.id === activeId) {
            void fetch(`/api/receipts/${editing.id}`, { cache: "no-store" })
              .then((r) => (r.ok ? r.json() : null))
              .then((j) => {
                if (j?.receipt) setActiveDetail(j.receipt as ReceiptWithItems);
              })
              .catch(() => undefined);
          }
          notifyReceiptsChanged();
          void loadRecent();
        }}
      />
    </div>
  );
}
