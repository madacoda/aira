"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronLeft, ChevronRight, ExternalLink, Pencil } from "lucide-react";
import { ReceiptFilePreview } from "@/components/ReceiptFilePreview";
import { StatusBadge } from "@/components/StatusBadge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import type { ReceiptReviewReport } from "@/lib/cv/reviewer";
import { formatMoney, formatReceiptMerchant } from "@/lib/format";
import { formatPlatformLabel } from "@/lib/platforms";
import type { ReceiptWithItems } from "@/lib/ports";
import { cn } from "cn";

interface ReceiptQuickSheetProps {
  receiptId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEdit?: (receipt: ReceiptWithItems) => void;
  onPrev?: () => void;
  onNext?: () => void;
  hasPrev?: boolean;
  hasNext?: boolean;
  refreshToken?: number;
}

export function ReceiptQuickSheet({
  receiptId,
  open,
  onOpenChange,
  onEdit,
  onPrev,
  onNext,
  hasPrev = false,
  hasNext = false,
  refreshToken = 0,
}: ReceiptQuickSheetProps) {
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReceiptWithItems | null>(null);
  const [review, setReview] = useState<ReceiptReviewReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !receiptId) return;
    const controller = new AbortController();
    fetch(`/api/receipts/${receiptId}`, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) {
          setError("Could not load receipt details.");
          setLoadedId(receiptId);
          return;
        }
        const json = (await res.json()) as {
          receipt: ReceiptWithItems;
          review?: ReceiptReviewReport;
        };
        setDetail(json.receipt);
        setReview(json.review ?? null);
        setError(null);
        setLoadedId(receiptId);
      })
      .catch((err) => {
        if (err.name !== "AbortError") {
          setError("Failed to load receipt.");
          setLoadedId(receiptId);
        }
      });
    return () => controller.abort();
  }, [open, receiptId, refreshToken]);

  const loading = Boolean(open && receiptId && loadedId !== receiptId);
  const activeDetail = !loading && detail?.id === receiptId ? detail : null;
  const activeReview = !loading && detail?.id === receiptId ? review : null;
  const isRejectedNonFood = Boolean(activeDetail && activeDetail.status === "failed" && activeDetail.food_evidence === "not_food");
  const nonFoodAmount = activeDetail?.non_food_amount ?? 0;
  const foodSpend = activeDetail ? Math.max(0, Math.round((activeDetail.total_amount - nonFoodAmount) * 100) / 100) : 0;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="border-b border-border px-5 py-4 pr-12">
          {loading || !activeDetail ? (
            <div className="space-y-2">
              <Skeleton className="h-5 w-48" />
              <Skeleton className="h-3.5 w-36" />
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <SheetTitle className="truncate text-base font-semibold tracking-tight">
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
                </SheetTitle>
                <StatusBadge status={activeDetail.status} />
                {activeReview && (
                  <Badge variant="outline" className="h-5 font-mono text-[11px] font-semibold">
                    Grade {activeReview.grade}
                  </Badge>
                )}
              </div>
              <SheetDescription className="text-xs tabular-nums">
                {activeDetail.purchase_local_date}
                {activeDetail.purchase_local_time ? ` at ${activeDetail.purchase_local_time.slice(0, 5)}` : ""}
                {" · "}
                {formatPlatformLabel(activeDetail.platform)}
              </SheetDescription>
            </>
          )}
        </SheetHeader>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && !loading && (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" aria-hidden="true" />
              <AlertTitle>Unavailable</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {loading && (
            <div className="space-y-4">
              <Skeleton className="h-64 w-full rounded-lg" />
              <Skeleton className="h-24 w-full rounded-lg" />
            </div>
          )}

          {activeDetail && (
            <>
              {activeReview?.unsupported_currency && (
                <Alert className="border-amber-300 bg-amber-50/70 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/35 dark:text-amber-100">
                  <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                  <AlertTitle className="text-xs font-semibold">
                    Unsupported currency ({activeReview.unsupported_currency})
                  </AlertTitle>
                  <AlertDescription className="text-xs">
                    Only IDR and USD are supported right now.
                  </AlertDescription>
                </Alert>
              )}

              {activeReview?.canceled_banner && (
                <Alert variant="destructive" className="border-red-300 bg-red-50/70 dark:border-red-500/40 dark:bg-red-950/35">
                  <AlertTriangle className="size-4" aria-hidden="true" />
                  <AlertTitle className="text-xs font-semibold">
                    Order looks canceled ({activeReview.canceled_banner})
                  </AlertTitle>
                  <AlertDescription className="text-xs">
                    Check before counting this receipt toward spending.
                  </AlertDescription>
                </Alert>
              )}

              {isRejectedNonFood ? (
                <div className="flex min-h-40 items-center justify-center rounded-lg border border-dashed border-border bg-muted/40 px-4 text-center text-xs text-muted-foreground">
                  Original image deleted by the food gate.
                </div>
              ) : (
                <ReceiptFilePreview
                  receiptId={activeDetail.id}
                  mimeType={activeDetail.file_mime_type}
                  alt={activeDetail.merchant_name.trim() ? `Receipt for ${activeDetail.merchant_name}` : "Receipt image"}
                  maxHeightClass="max-h-[340px]"
                  pdfHeightClass="h-[320px]"
                />
              )}

              <div className="space-y-2 rounded-lg border border-border bg-card p-3.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold tracking-tight text-foreground">
                    Items ({activeDetail.items.length})
                  </h3>
                  <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                    {formatMoney(activeDetail.currency, activeDetail.total_amount)}
                  </span>
                </div>
                <Separator />
                {activeDetail.items.length === 0 ? (
                  <p className="py-2 text-xs text-muted-foreground">No line items extracted.</p>
                ) : (
                  <ul className="divide-y divide-border/70 text-xs">
                    {activeDetail.items.map((item) => {
                      const isNonFoodItem = item.category === "non_food";
                      return (
                        <li key={item.id} className={cn("flex items-start justify-between gap-3 py-2", isNonFoodItem && "opacity-70")}>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                              <span>
                                <span className="mr-1 font-mono text-muted-foreground tabular-nums">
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
                            </div>
                            <div className="text-[11px] capitalize text-muted-foreground">{item.category}</div>
                          </div>
                          <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
                            {formatMoney(activeDetail.currency, item.line_total)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <Separator />
                <dl className="space-y-1 text-xs">
                  <div className="flex justify-between text-muted-foreground">
                    <dt>Subtotal</dt>
                    <dd className="font-mono tabular-nums">{formatMoney(activeDetail.currency, activeDetail.subtotal)}</dd>
                  </div>
                  {activeDetail.discount_amount > 0 && (
                    <div className="flex justify-between text-emerald-700 dark:text-emerald-400">
                      <dt>Discount</dt>
                      <dd className="font-mono tabular-nums">
                        -{formatMoney(activeDetail.currency, activeDetail.discount_amount)}
                      </dd>
                    </div>
                  )}
                  {(activeDetail.delivery_fee > 0 || activeDetail.service_fee > 0) && (
                    <div className="flex justify-between text-muted-foreground">
                      <dt>Fees</dt>
                      <dd className="font-mono tabular-nums">
                        {formatMoney(activeDetail.currency, activeDetail.delivery_fee + activeDetail.service_fee)}
                      </dd>
                    </div>
                  )}
                  {activeDetail.tax_amount > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <dt>Tax</dt>
                      <dd className="font-mono tabular-nums">{formatMoney(activeDetail.currency, activeDetail.tax_amount)}</dd>
                    </div>
                  )}
                  {activeDetail.tip_amount > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <dt>Tip</dt>
                      <dd className="font-mono tabular-nums">{formatMoney(activeDetail.currency, activeDetail.tip_amount)}</dd>
                    </div>
                  )}
                  <div className="flex justify-between border-t border-border pt-1.5 text-sm font-semibold text-foreground">
                    <dt>Total paid</dt>
                    <dd className="font-mono tabular-nums">
                      {formatMoney(activeDetail.currency, activeDetail.total_amount)}
                    </dd>
                  </div>
                  {nonFoodAmount > 0 && (
                    <>
                      <div className="flex justify-between text-muted-foreground">
                        <dt>Non-food excluded</dt>
                        <dd className="font-mono tabular-nums">-{formatMoney(activeDetail.currency, nonFoodAmount)}</dd>
                      </div>
                      <div className="flex justify-between text-sm font-semibold text-emerald-700 dark:text-emerald-400">
                        <dt>Food spend (counted)</dt>
                        <dd className="font-mono tabular-nums">{formatMoney(activeDetail.currency, foodSpend)}</dd>
                      </div>
                    </>
                  )}
                </dl>
              </div>
            </>
          )}
        </div>

        <SheetFooter className="flex-row items-center justify-between gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <div className="flex items-center gap-1">
            {(onPrev || onNext) && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="Previous receipt"
                  disabled={!hasPrev}
                  onClick={onPrev}
                >
                  <ChevronLeft className="size-4" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="Next receipt"
                  disabled={!hasNext}
                  onClick={onNext}
                >
                  <ChevronRight className="size-4" aria-hidden="true" />
                </Button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            {receiptId && (
              <Link
                href={`/receipts/${receiptId}`}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                Full page <ExternalLink className="size-3.5" aria-hidden="true" />
              </Link>
            )}
            {onEdit && activeDetail && !isRejectedNonFood && (
              <Button size="sm" onClick={() => onEdit(activeDetail)}>
                <Pencil className="size-3.5" aria-hidden="true" /> Review &amp; edit
              </Button>
            )}
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
