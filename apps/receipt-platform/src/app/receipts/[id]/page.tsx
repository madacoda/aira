"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, Flag, Pencil, Trash2, Wrench } from "lucide-react";
import { notifyReceiptsChanged } from "@/components/layout/events";
import { ReceiptFilePreview } from "@/components/ReceiptFilePreview";
import { ReceiptHistoryAccordion } from "@/components/receipts/ReceiptHistoryAccordion";
import { ReceiptReviewPanel } from "@/components/review/ReceiptReviewPanel";
import { StatusBadge } from "@/components/StatusBadge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { HitlDialog } from "@/components/upload/HitlDialog";
import { extractStoredAuditMetadata, reviewStoredReceipt, type ReceiptReviewReport } from "@/lib/cv/reviewer";
import { formatMoney, formatReceiptMerchant } from "@/lib/format";
import { formatPlatformLabel } from "@/lib/platforms";
import type { ReceiptWithItems } from "@/lib/ports";
import { cn } from "cn";

export default function ReceiptDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const [receipt, setReceipt] = useState<ReceiptWithItems | null>(null);
  const [review, setReview] = useState<ReceiptReviewReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [disputing, setDisputing] = useState(false);
  const [disputeMsg, setDisputeMsg] = useState<string | null>(null);
  const [disputeErr, setDisputeErr] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [historyRefresh, setHistoryRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/receipts/${id}`, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) {
          setError("Receipt not found.");
          return;
        }
        const json = await res.json();
        const detail = json.receipt as ReceiptWithItems;
        setReceipt(detail);
        setReview((json.review as ReceiptReviewReport | undefined) ?? reviewStoredReceipt(detail));
      })
      .catch((err) => {
        if (err.name !== "AbortError") setError("Failed to load receipt.");
      });
    return () => controller.abort();
  }, [id]);

  async function handleDelete() {
    if (!window.confirm("Delete this receipt permanently?")) return;
    setDeleteError(null);
    const res = await fetch(`/api/receipts/${id}`, { method: "DELETE" });
    if (res.ok) {
      notifyReceiptsChanged();
      router.push("/receipts");
    } else {
      const json = (await res.json().catch(() => null)) as { error?: string } | null;
      setDeleteError(json?.error ?? "Failed to delete receipt.");
    }
  }

  async function handleDispute() {
    setDisputing(true);
    setDisputeErr(null);
    setDisputeMsg(null);
    try {
      const res = await fetch(`/api/receipts/${id}/dispute`, { method: "POST" });
      const json = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
      if (res.ok) setDisputeMsg(json?.message ?? "Thanks, flagged for review.");
      else setDisputeErr(json?.error ?? "Could not flag this receipt.");
    } catch (err) {
      setDisputeErr(err instanceof Error ? err.message : "Could not flag this receipt.");
    } finally {
      setDisputing(false);
    }
  }

  if (error) {
    return (
      <div className="space-y-4">
        <Link href="/receipts" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
          <ArrowLeft className="size-4" aria-hidden="true" /> Back to receipts
        </Link>
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle>Couldn&apos;t load receipt</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      </div>
    );
  }

  if (!receipt) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-12 w-72" />
        <Skeleton className="h-16 w-full rounded-xl" />
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Skeleton className="h-96 rounded-xl" />
          <Skeleton className="h-96 rounded-xl" />
        </div>
        <Skeleton className="h-12 w-full rounded-xl" />
      </div>
    );
  }

  const activeReview = review ?? reviewStoredReceipt(receipt);
  const merchantDisplay = formatReceiptMerchant(receipt);
  const canDelete = receipt.can_delete !== false;
  const uploaderLabel = receipt.uploaded_by_name || receipt.uploaded_by_email || null;
  const updaterLabel = receipt.updated_by_name || receipt.updated_by_email;
  const isRejectedNonFood = receipt.status === "failed" && receipt.food_evidence === "not_food";
  const nonFoodAmount = receipt.non_food_amount ?? 0;
  const foodSpend = Math.max(0, Math.round((receipt.total_amount - nonFoodAmount) * 100) / 100);
  const showFoodHoldBanner =
    receipt.status === "needs_review" &&
    (receipt.doc_type === "hotel" || receipt.doc_type === "transfer_proof" || receipt.food_evidence === "not_food");
  const showNeedsReviewBanner =
    !isRejectedNonFood &&
    !activeReview.human_verified &&
    activeReview.needs_attention &&
    !activeReview.unsupported_currency &&
    !activeReview.canceled_banner;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <Link href="/receipts" className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
            <ArrowLeft className="size-3.5" aria-hidden="true" /> Receipts
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {merchantDisplay.isMissing ? (
                <span
                  className={cn(
                    "italic",
                    merchantDisplay.isConfirmedUnknown
                      ? "text-muted-foreground"
                      : "text-amber-800 dark:text-amber-300",
                  )}
                >
                  {merchantDisplay.label}
                </span>
              ) : (
                merchantDisplay.label
              )}
            </h1>
            <StatusBadge status={receipt.status} />
            {receipt.food_evidence === "unsure" && receipt.status === "verified" && (
              <Badge
                variant="outline"
                className="border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300"
              >
                Food unconfirmed
              </Badge>
            )}
            {receipt.edited_by_user && (
              <Badge
                variant="outline"
                className="border-indigo-200 bg-indigo-50 text-indigo-800 dark:border-indigo-500/40 dark:bg-indigo-950/60 dark:text-indigo-300"
              >
                Edited
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground tabular-nums">
            {receipt.purchase_local_date}
            {receipt.purchase_local_time ? ` at ${receipt.purchase_local_time.slice(0, 5)}` : ""}
            {" · "}
            {formatPlatformLabel(receipt.platform)}
          </p>
          {(uploaderLabel || updaterLabel) && (
            <p className="text-[11px] text-muted-foreground">
              {uploaderLabel ? `Uploaded by ${uploaderLabel}` : ""}
              {uploaderLabel && updaterLabel ? " · " : ""}
              {updaterLabel ? `Last updated by ${updaterLabel}` : ""}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2">
          {!isRejectedNonFood && (
            <Button onClick={() => setDialogOpen(true)}>
              <Pencil className="size-4" aria-hidden="true" /> Review &amp; edit
            </Button>
          )}
          <Button
            variant="destructive"
            disabled={!canDelete}
            title={canDelete ? "Delete receipt" : "Only the uploader or an admin can delete this receipt"}
            onClick={() => void handleDelete()}
          >
            <Trash2 className="size-4" aria-hidden="true" /> Delete
          </Button>
        </div>
      </div>

      {deleteError && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertDescription className="text-xs">{deleteError}</AlertDescription>
        </Alert>
      )}

      {receipt.insight && (
        <div className="rounded-xl border border-primary/25 bg-accent/60 px-4 py-3 text-sm text-foreground">
          <div className="text-xs font-semibold uppercase tracking-wide text-primary">Summary</div>
          <p className="mt-1">{receipt.insight.summary_text}</p>
        </div>
      )}

      {activeReview.unsupported_currency && (
        <Alert className="border-amber-300 bg-amber-50/70 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/35 dark:text-amber-100">
          <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
          <AlertTitle className="text-xs font-semibold">
            Currency not supported ({activeReview.unsupported_currency})
          </AlertTitle>
          <AlertDescription className="text-xs text-amber-900 dark:text-amber-200">
            Only IDR and USD receipts are supported right now. Delete this receipt, or switch to IDR or USD if the currency was misread.
          </AlertDescription>
        </Alert>
      )}

      {activeReview.canceled_banner && (
        <Alert variant="destructive" className="border-red-300 bg-red-50/70 dark:border-red-500/40 dark:bg-red-950/35">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle className="text-xs font-semibold">
            Order looks canceled (&ldquo;{activeReview.canceled_banner}&rdquo;)
          </AlertTitle>
          <AlertDescription className="text-xs">
            This receipt shows a cancellation notice. If you weren&apos;t charged, delete it so it doesn&apos;t count toward spending.
          </AlertDescription>
        </Alert>
      )}

      {isRejectedNonFood && (
        <Alert variant="destructive" className="border-red-300 bg-red-50/70 dark:border-red-500/40 dark:bg-red-950/35">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle className="text-xs font-semibold">Rejected as non-food</AlertTitle>
          <AlertDescription className="space-y-2 text-xs">
            <p>{receipt.failure_reason ?? "Only food receipts are supported."} The original image was deleted immediately by the food gate.</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="xs" disabled={disputing} onClick={() => void handleDispute()}>
                <Flag className="size-3" aria-hidden="true" /> This is actually food
              </Button>
              {disputeMsg && <span className="font-medium text-emerald-800 dark:text-emerald-300">{disputeMsg}</span>}
              {disputeErr && <span className="font-medium text-destructive">{disputeErr}</span>}
            </div>
          </AlertDescription>
        </Alert>
      )}

      {showFoodHoldBanner && (
        <Alert className="border-amber-300 bg-amber-50/70 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/35 dark:text-amber-100">
          <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
          <AlertTitle className="text-xs font-semibold">Held by food gate for confirmation</AlertTitle>
          <AlertDescription className="text-xs text-amber-900 dark:text-amber-200">
            This receipt ({receipt.doc_type ? receipt.doc_type.replaceAll("_", " ") : "unconfirmed document"}) is excluded from food totals until you confirm it is food.
          </AlertDescription>
        </Alert>
      )}

      {showNeedsReviewBanner && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200/90 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-950 dark:border-amber-500/35 dark:bg-amber-950/35 dark:text-amber-100">
          <span className="flex items-center gap-2 font-medium">
            <AlertTriangle className="size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
            <span>{activeReview.summary}</span>
          </span>
          <Button size="xs" onClick={() => setDialogOpen(true)}>
            <Wrench className="size-3" aria-hidden="true" /> Review &amp; fix
          </Button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card className="ring-border/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">
              {receipt.file_mime_type === "application/pdf" ? "PDF" : "Image"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {isRejectedNonFood ? (
              <div className="flex min-h-48 items-center justify-center rounded-lg border border-dashed border-border bg-muted/40 px-4 text-center text-xs text-muted-foreground">
                Original image deleted by the food gate.
              </div>
            ) : (
              <ReceiptFilePreview
                receiptId={receipt.id}
                mimeType={receipt.file_mime_type}
                alt={receipt.merchant_name.trim() ? `Receipt for ${receipt.merchant_name}` : "Uploaded receipt image"}
                priority="high"
              />
            )}
          </CardContent>
        </Card>

        <Card className="ring-border/90">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-semibold">Items</CardTitle>
            <Badge variant="secondary" className="h-5 font-mono text-[11px] tabular-nums">
              {receipt.items.length}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-4">
            <ul className="divide-y divide-border/70 text-sm">
              {receipt.items.map((item, idx) => {
                const itemReview = activeReview.item_reviews?.[idx];
                const needsItemFlag = itemReview && itemReview.status !== "pass";
                const isNonFoodItem = item.category === "non_food";
                return (
                  <li key={item.id} className={cn("flex items-start justify-between gap-3 py-2.5", isNonFoodItem && "opacity-70")}>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                        <span>
                          <span className="mr-1 font-mono text-xs text-muted-foreground tabular-nums">
                            {item.quantity}x
                          </span>
                          {item.raw_name}
                        </span>
                        {isNonFoodItem && (
                          <Badge
                            variant="outline"
                            className="h-4 border-border bg-muted px-1.5 text-[10px] font-medium text-muted-foreground"
                          >
                            Non-food · excluded
                          </Badge>
                        )}
                        {needsItemFlag && (
                          <Badge
                            variant="outline"
                            className={cn(
                              "h-4 px-1.5 text-[10px] font-semibold",
                              itemReview.status === "warn"
                                ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/35 dark:bg-amber-950/60 dark:text-amber-300"
                                : "border-red-200 bg-red-50 text-red-800 dark:border-red-500/35 dark:bg-red-950/60 dark:text-red-300",
                            )}
                          >
                            {itemReview.status === "warn" ? "Review" : "Issue"}
                          </Badge>
                        )}
                      </div>
                      {item.modifiers.length > 0 && (
                        <ul className="mt-0.5 space-y-0.5 pl-3 text-xs text-muted-foreground">
                          {item.modifiers.map((mod, mIdx) => (
                            <li key={mIdx}>{mod}</li>
                          ))}
                        </ul>
                      )}
                      {itemReview && itemReview.issues.length > 0 && (
                        <ul
                          className={cn(
                            "mt-0.5 space-y-0.5 text-xs",
                            itemReview.status === "fail"
                              ? "text-red-700 dark:text-red-400"
                              : "text-amber-700 dark:text-amber-400",
                          )}
                        >
                          {itemReview.issues.map((issue, iIdx) => (
                            <li key={iIdx}>{issue}</li>
                          ))}
                        </ul>
                      )}
                      <div className="text-xs text-muted-foreground">
                        <span className="capitalize">{item.category}</span>
                        {item.canonical_name.toLowerCase() !== item.raw_name.toLowerCase()
                          ? ` · ${item.canonical_name}`
                          : ""}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-sm font-semibold text-foreground tabular-nums">
                      {formatMoney(receipt.currency, item.line_total)}
                    </span>
                  </li>
                );
              })}
            </ul>

            <Separator />

            <dl className="space-y-1.5 text-xs">
              <div className="flex justify-between text-muted-foreground">
                <dt>Subtotal</dt>
                <dd className="font-mono tabular-nums">{formatMoney(receipt.currency, receipt.subtotal)}</dd>
              </div>
              {receipt.discount_amount > 0 && (
                <div className="flex justify-between text-emerald-700 dark:text-emerald-400">
                  <dt>Discount</dt>
                  <dd className="font-mono tabular-nums">-{formatMoney(receipt.currency, receipt.discount_amount)}</dd>
                </div>
              )}
              {receipt.delivery_fee > 0 && (
                <div className="flex justify-between text-muted-foreground">
                  <dt>Delivery fee</dt>
                  <dd className="font-mono tabular-nums">{formatMoney(receipt.currency, receipt.delivery_fee)}</dd>
                </div>
              )}
              {receipt.service_fee > 0 && (
                <div className="flex justify-between text-muted-foreground">
                  <dt>Service fee</dt>
                  <dd className="font-mono tabular-nums">{formatMoney(receipt.currency, receipt.service_fee)}</dd>
                </div>
              )}
              {receipt.tax_amount > 0 && (
                <div className="flex justify-between text-muted-foreground">
                  <dt>Tax</dt>
                  <dd className="font-mono tabular-nums">{formatMoney(receipt.currency, receipt.tax_amount)}</dd>
                </div>
              )}
              {receipt.tip_amount > 0 && (
                <div className="flex justify-between text-muted-foreground">
                  <dt>Tip</dt>
                  <dd className="font-mono tabular-nums">{formatMoney(receipt.currency, receipt.tip_amount)}</dd>
                </div>
              )}
              <div className="flex justify-between border-t border-border pt-2 text-sm font-semibold text-foreground">
                <dt>Total paid</dt>
                <dd className="font-mono tabular-nums">{formatMoney(receipt.currency, receipt.total_amount)}</dd>
              </div>
              {nonFoodAmount > 0 && (
                <>
                  <div className="flex justify-between text-muted-foreground">
                    <dt>Non-food excluded</dt>
                    <dd className="font-mono tabular-nums">-{formatMoney(receipt.currency, nonFoodAmount)}</dd>
                  </div>
                  <div className="flex justify-between text-sm font-semibold text-emerald-700 dark:text-emerald-400">
                    <dt>Food spend (counted)</dt>
                    <dd className="font-mono tabular-nums">{formatMoney(receipt.currency, foodSpend)}</dd>
                  </div>
                </>
              )}
              {receipt.payment_method?.trim() && (
                <div className="flex justify-between pt-0.5 text-[11px] text-muted-foreground">
                  <dt>Paid via</dt>
                  <dd>{receipt.payment_method}</dd>
                </div>
              )}
            </dl>
          </CardContent>
        </Card>
      </div>

      <ReceiptReviewPanel
        review={activeReview}
        currency={receipt.currency}
        rawOcrText={extractStoredAuditMetadata(receipt.raw_extraction_json).rawOcrText}
        rawExtractionJson={receipt.raw_extraction_json}
        onOpenFix={() => setDialogOpen(true)}
      />

      <ReceiptHistoryAccordion receiptId={receipt.id} refreshToken={historyRefresh} />

      <HitlDialog
        receipt={receipt}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onSaved={(updated, updatedReview) => {
          setReceipt(updated);
          setReview(updatedReview ?? reviewStoredReceipt(updated));
          setHistoryRefresh((n) => n + 1);
        }}
      />
    </div>
  );
}
