"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Sparkles, X } from "lucide-react";
import { notifyReceiptsChanged } from "@/components/layout/events";
import { ReceiptFilePreview } from "@/components/ReceiptFilePreview";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { enrichFoodItem } from "@/lib/cv/food-taxonomy";
import { reconcileReceipt } from "@/lib/cv/reconcile";
import {
  extractStoredAuditMetadata,
  reviewReceiptExtraction,
  type ReceiptReviewReport,
  type ReviewSuggestion,
} from "@/lib/cv/reviewer";
import { CURRENCY_OPTIONS, isSupportedCurrency } from "@/lib/currencies";
import { formatMoney, isMissingMerchant } from "@/lib/format";
import { PLATFORM_GROUPS } from "@/lib/platforms";
import type { ReceiptItemExtraction, ReceiptPlatform, ReceiptWithItems } from "@/lib/ports";
import { cn } from "cn";
import { HitlLineItemsEditor } from "./HitlLineItemsEditor";

interface HitlDialogProps {
  receipt: ReceiptWithItems | null;
  open: boolean;
  onClose: () => void;
  onSaved: (updated: ReceiptWithItems, review?: ReceiptReviewReport) => void;
}

function spokenText(node: Node): string {
  const copy = node.cloneNode(true) as HTMLElement;
  copy.querySelectorAll?.('[aria-hidden="true"]').forEach((n) => n.remove());
  copy.querySelectorAll?.('[role="img"][aria-label]').forEach((n) => {
    n.replaceWith(`${n.getAttribute("aria-label")}: `);
  });
  return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
}

const SELECT_CLS =
  "validated-input h-8 w-full rounded-lg border border-input bg-background px-2.5 py-1 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";

function HitlForm({
  receipt,
  onCancel,
  onSaved,
}: {
  receipt: ReceiptWithItems;
  onCancel: () => void;
  onSaved: (updated: ReceiptWithItems, review?: ReceiptReviewReport) => void;
}) {
  const auditMeta = useMemo(
    () => extractStoredAuditMetadata(receipt.raw_extraction_json),
    [receipt.raw_extraction_json],
  );
  const [reviewNow] = useState(() => new Date());
  const initiallyMissingMerchant = isMissingMerchant(receipt.merchant_name);
  const [merchantName, setMerchantName] = useState(
    initiallyMissingMerchant ? "" : receipt.merchant_name,
  );
  const [merchantUnknown, setMerchantUnknown] = useState(
    initiallyMissingMerchant && Boolean(receipt.edited_by_user || receipt.status === "verified"),
  );
  const [platform, setPlatform] = useState<ReceiptPlatform>(receipt.platform);
  const [localDate, setLocalDate] = useState(receipt.purchase_local_date);
  const [localTime, setLocalTime] = useState(receipt.purchase_local_time ? receipt.purchase_local_time.slice(0, 5) : "");
  const [currency, setCurrency] = useState(() =>
    isSupportedCurrency(receipt.currency) ? receipt.currency.toUpperCase() : "",
  );
  const displayCurrency = (currency || receipt.currency).toUpperCase();
  const [subtotal, setSubtotal] = useState(receipt.subtotal);
  const [discount, setDiscount] = useState(receipt.discount_amount);
  const [deliveryFee, setDeliveryFee] = useState(receipt.delivery_fee);
  const [serviceFee, setServiceFee] = useState(receipt.service_fee);
  const [taxAmount, setTaxAmount] = useState(receipt.tax_amount);
  const [taxInclusive, setTaxInclusive] = useState(receipt.tax_inclusive ?? auditMeta.taxInclusive);
  const [tipAmount, setTipAmount] = useState(receipt.tip_amount);
  const [totalAmount, setTotalAmount] = useState(receipt.total_amount);
  const [items, setItems] = useState<ReceiptItemExtraction[]>(() =>
    receipt.items.map((i) => ({
      raw_name: i.raw_name,
      canonical_name: i.canonical_name,
      category: i.category,
      food_tags: i.food_tags,
      quantity: i.quantity,
      unit_price: i.unit_price,
      line_total: i.line_total,
      modifiers: i.modifiers,
      confidence: i.confidence,
    })),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  const merchantInputRef = useRef<HTMLInputElement>(null);
  const clearFieldErrorRef = useRef<((el: Element | null) => void) | null>(null);

  // Sync :user-invalid (with fallback) to aria-invalid & dynamic aria-describedby — modern-web-guidance: accessible-error-announcement
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;

    const supportsUserInvalid = typeof CSS !== "undefined" && CSS.supports("selector(:user-invalid)");
    const dirtyState = new WeakMap<Element, { hasInteracted: boolean; hasBlurred: boolean }>();
    const flagged = new WeakSet<Element>();
    const announced = new WeakSet<Element>();
    let announceTimer: ReturnType<typeof setTimeout> | undefined;
    let announcedField: Element | null = null;

    const linkError = (el: Element, shown: boolean) => {
      const errorId = el.getAttribute("data-error");
      if (!errorId) return;
      const ids = (el.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .filter((id) => id && id !== errorId);
      if (shown) ids.push(errorId);
      if (ids.length > 0) el.setAttribute("aria-describedby", ids.join(" "));
      else el.removeAttribute("aria-describedby");
    };

    const announceError = (el: HTMLInputElement | HTMLSelectElement) => {
      const errorId = el.getAttribute("data-error");
      const errorEl = errorId ? document.getElementById(errorId) : null;
      if (!errorEl) return;
      const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : "";
      if (announceTimer) clearTimeout(announceTimer);
      setAnnouncement("");
      announcedField = el;
      announceTimer = setTimeout(() => {
        setAnnouncement(label + spokenText(errorEl));
      }, 500);
    };

    const syncAria = (target: EventTarget | null, allowAnnounce = false) => {
      if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
      if (!target.classList.contains("validated-input")) return;

      let invalid = false;
      if (supportsUserInvalid) {
        invalid = target.matches(":user-invalid");
      } else {
        const st = dirtyState.get(target);
        if (!st?.hasInteracted || !st?.hasBlurred) return;
        invalid = !target.validity.valid;
        target.classList.toggle("user-invalid-fallback", invalid);
      }

      if (invalid) {
        if (allowAnnounce && !announced.has(target)) {
          announceError(target);
          announced.add(target);
        }
        target.setAttribute("aria-invalid", "true");
        linkError(target, true);
        flagged.add(target);
      } else if (flagged.has(target) || target.getAttribute("aria-invalid") !== "true") {
        target.setAttribute("aria-invalid", "false");
        linkError(target, false);
        flagged.delete(target);
        announced.delete(target);
        if (announcedField === target) {
          if (announceTimer) clearTimeout(announceTimer);
          setAnnouncement("");
        }
      }
    };

    const onBlur = (e: Event) => {
      const el = e.target;
      if (!supportsUserInvalid && (el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) {
        const st = dirtyState.get(el) ?? { hasInteracted: false, hasBlurred: false };
        st.hasBlurred = true;
        dirtyState.set(el, st);
      }
      syncAria(el, true);
    };
    const onInput = (e: Event) => {
      const el = e.target;
      if (!supportsUserInvalid && (el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) {
        const st = dirtyState.get(el) ?? { hasInteracted: false, hasBlurred: false };
        st.hasInteracted = true;
        dirtyState.set(el, st);
      }
      if (el instanceof Element && el.hasAttribute("aria-invalid")) {
        syncAria(el, false);
      }
    };
    const onChange = (e: Event) => {
      const el = e.target;
      if (!supportsUserInvalid && (el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) {
        const st = dirtyState.get(el) ?? { hasInteracted: false, hasBlurred: false };
        st.hasInteracted = true;
        dirtyState.set(el, st);
      }
      syncAria(el, true);
    };
    const onInvalid = (e: Event) => {
      const el = e.target;
      if (!supportsUserInvalid && (el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) {
        dirtyState.set(el, { hasInteracted: true, hasBlurred: true });
      }
      if (el instanceof Element) announced.add(el);
      syncAria(el, false);
    };

    clearFieldErrorRef.current = (el: Element | null) => {
      if (!el) return;
      el.setAttribute("aria-invalid", "false");
      linkError(el, false);
      el.classList.remove("user-invalid-fallback");
      flagged.delete(el);
      announced.delete(el);
      dirtyState.delete(el);
      if (announcedField === el) {
        if (announceTimer) clearTimeout(announceTimer);
        setAnnouncement("");
      }
    };

    form.querySelectorAll(".validated-input").forEach((el) => {
      if (!el.hasAttribute("aria-invalid")) el.setAttribute("aria-invalid", "false");
    });

    form.addEventListener("blur", onBlur, true);
    form.addEventListener("input", onInput, true);
    form.addEventListener("change", onChange, true);
    form.addEventListener("invalid", onInvalid, true);
    return () => {
      if (announceTimer) clearTimeout(announceTimer);
      clearFieldErrorRef.current = null;
      form.removeEventListener("blur", onBlur, true);
      form.removeEventListener("input", onInput, true);
      form.removeEventListener("change", onChange, true);
      form.removeEventListener("invalid", onInvalid, true);
    };
  }, []);

  useEffect(() => {
    if (merchantUnknown) {
      clearFieldErrorRef.current?.(merchantInputRef.current);
    }
  }, [merchantUnknown]);

  const liveReview = useMemo(
    () =>
      reviewReceiptExtraction(
        {
          merchant_name: merchantUnknown ? "" : merchantName,
          purchase_local_date: localDate,
          currency: displayCurrency,
          subtotal: Number(subtotal) || 0,
          discount_amount: Number(discount) || 0,
          delivery_fee: Number(deliveryFee) || 0,
          service_fee: Number(serviceFee) || 0,
          tax_amount: Number(taxAmount) || 0,
          tax_inclusive: taxInclusive,
          tip_amount: Number(tipAmount) || 0,
          total_amount: Number(totalAmount) || 0,
          items,
          overall_confidence: receipt.confidence_score ?? 0.9,
          extraction_notes: receipt.extraction_notes ?? auditMeta.extractionNotes,
        },
        {
          rawOcrText: auditMeta.rawOcrText,
          meanOcrConfidence: auditMeta.meanOcrConfidence,
          cleansingMode: auditMeta.cleansingMode,
          now: reviewNow,
          timeZone: receipt.receipt_timezone,
        },
      ),
    [
      merchantName,
      merchantUnknown,
      localDate,
      displayCurrency,
      subtotal,
      discount,
      deliveryFee,
      serviceFee,
      taxAmount,
      taxInclusive,
      tipAmount,
      totalAmount,
      items,
      receipt.confidence_score,
      receipt.extraction_notes,
      receipt.receipt_timezone,
      auditMeta,
      reviewNow,
    ],
  );

  function applySuggestion(suggestion: ReviewSuggestion) {
    const act = suggestion.action;
    if (act.kind === "add_item") {
      const enriched = enrichFoodItem(act.raw_name);
      const added: ReceiptItemExtraction = {
        raw_name: act.raw_name,
        canonical_name: enriched.canonical_name,
        category: enriched.category,
        food_tags: enriched.food_tags,
        quantity: 1,
        unit_price: act.amount,
        line_total: act.amount,
        modifiers: [],
        confidence: 0.95,
      };
      const nextItems = [...items, added];
      setItems(nextItems);
      const curState = {
        merchant_name: merchantName,
        purchase_local_date: localDate,
        currency: displayCurrency,
        subtotal: Number(subtotal) || 0,
        discount_amount: Number(discount) || 0,
        delivery_fee: Number(deliveryFee) || 0,
        service_fee: Number(serviceFee) || 0,
        tax_amount: Number(taxAmount) || 0,
        tax_inclusive: taxInclusive,
        tip_amount: Number(tipAmount) || 0,
        total_amount: Number(totalAmount) || 0,
        overall_confidence: 1,
      };
      const keepSub = reconcileReceipt({ ...curState, items: nextItems }, reviewNow, receipt.receipt_timezone);
      if (!keepSub.arithmetic_verified) {
        const bumpedSub = Math.round((liveReview.math_summary.items_sum + act.amount) * 100) / 100;
        const withBump = reconcileReceipt(
          { ...curState, items: nextItems, subtotal: bumpedSub },
          reviewNow,
          receipt.receipt_timezone,
        );
        if (withBump.arithmetic_verified) {
          setSubtotal(bumpedSub);
        }
      }
    } else if (act.kind === "remove_item") {
      setItems((prev) => prev.filter((_, i) => i !== act.item_index));
    } else if (act.kind === "set_field") {
      if (act.field === "subtotal") setSubtotal(act.value);
      else if (act.field === "discount_amount") setDiscount(act.value);
      else if (act.field === "delivery_fee") setDeliveryFee(act.value);
      else if (act.field === "service_fee") setServiceFee(act.value);
      else if (act.field === "tax_amount") setTaxAmount(act.value);
      else if (act.field === "tip_amount") setTipAmount(act.value);
      else if (act.field === "total_amount") setTotalAmount(act.value);
    } else if (act.kind === "toggle_tax_inclusive") {
      setTaxInclusive(act.value);
    }
    setAnnouncement(`Applied suggestion: ${suggestion.label}`);
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/receipts/${receipt.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          merchant_name: merchantUnknown ? "" : merchantName.trim(),
          merchant_unknown: merchantUnknown,
          platform,
          purchase_local_date: localDate,
          purchase_local_time: localTime ? `${localTime}:00` : null,
          currency: displayCurrency,
          subtotal: Number(subtotal),
          discount_amount: Number(discount),
          delivery_fee: Number(deliveryFee),
          service_fee: Number(serviceFee),
          tax_amount: Number(taxAmount),
          tax_inclusive: taxInclusive,
          tip_amount: Number(tipAmount),
          total_amount: Number(totalAmount),
          payment_method: receipt.payment_method,
          items,
          approve: true,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Failed to save verification.");
        return;
      }
      notifyReceiptsChanged();
      onSaved(json.receipt as ReceiptWithItems, json.review as ReceiptReviewReport | undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error while saving.");
    } finally {
      setSaving(false);
    }
  }

  const { items_sum: itemsSum, computed_total: computedTotal, total_delta: delta, balanced } = liveReview.math_summary;

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="grid flex-1 grid-cols-1 overflow-auto lg:grid-cols-2">
      <div className="flex flex-col gap-3 border-b border-border bg-muted/40 p-4 lg:border-r lg:border-b-0">
        <ReceiptFilePreview
          receiptId={receipt.id}
          mimeType={receipt.file_mime_type}
          alt={receipt.merchant_name.trim() ? `Receipt image for ${receipt.merchant_name}` : "Uploaded receipt image"}
          priority="low"
          maxHeightClass="max-h-[480px]"
          pdfHeightClass="h-[460px]"
        />

        {auditMeta.rawOcrText && (
          <details className="review-disclosure rounded-lg border border-border bg-card p-3">
            <summary className="text-xs font-semibold text-foreground">
              <span>Raw OCR text</span>
            </summary>
            <pre className="mt-2 max-h-44 overflow-auto rounded bg-zinc-950 p-2.5 font-mono text-[11px] leading-relaxed text-zinc-100 whitespace-pre-wrap">
              {auditMeta.rawOcrText}
            </pre>
          </details>
        )}
      </div>

      <div className="flex flex-col gap-4 p-5">
        <div aria-live="polite" className="visually-hidden">
          {announcement}
        </div>

        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs font-medium tabular-nums",
            balanced
              ? "border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-500/35 dark:bg-emerald-950/35 dark:text-emerald-200"
              : "border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/35 dark:text-amber-200",
          )}
        >
          <span>
            {balanced
              ? `Totals match${taxInclusive ? " (tax included)" : ""}: items ${formatMoney(displayCurrency, itemsSum)} | total ${formatMoney(displayCurrency, totalAmount)}`
              : `Off by ${formatMoney(displayCurrency, delta)} (items ${formatMoney(displayCurrency, itemsSum)}, expected ${formatMoney(displayCurrency, computedTotal)})`}
          </span>
        </div>

        {liveReview.suggestions.length > 0 && (
          <div className="space-y-1.5 rounded-lg border border-primary/25 bg-accent/55 p-2.5">
            <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-foreground">
              <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
              Suggested fixes
            </div>
            <div className="flex flex-wrap gap-1.5">
              {liveReview.suggestions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  title={s.reason}
                  onClick={() => applySuggestion(s)}
                  className="rounded-full border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" aria-hidden="true" />
            <AlertDescription className="text-xs">{error}</AlertDescription>
          </Alert>
        )}

        {liveReview.unsupported_currency && (
          <Alert className="border-amber-300 bg-amber-50/70 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/35 dark:text-amber-100">
            <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
            <AlertTitle className="text-xs font-semibold">
              Currency not supported ({liveReview.unsupported_currency})
            </AlertTitle>
            <AlertDescription className="text-xs text-amber-900 dark:text-amber-200">
              Only IDR and USD receipts are supported right now. Delete this receipt, or choose IDR or USD below if it was misread.
            </AlertDescription>
          </Alert>
        )}

        {liveReview.canceled_banner && (
          <Alert variant="destructive" className="border-red-300 bg-red-50/70 dark:border-red-500/40 dark:bg-red-950/35">
            <AlertTriangle className="size-4" aria-hidden="true" />
            <AlertTitle className="text-xs font-semibold">
              Order looks canceled ({liveReview.canceled_banner})
            </AlertTitle>
            <AlertDescription className="text-xs">
              If you weren&apos;t charged, delete this receipt instead of saving it.
            </AlertDescription>
          </Alert>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Label htmlFor="hitl-merchant" className="text-xs font-medium">
              Merchant
            </Label>
            <span id="hitl-merchant-hint" className="field-hint">
              {merchantUnknown
                ? "Will be saved as unknown merchant, you can edit it later"
                : merchantName.trim()
                  ? "Store or restaurant name"
                  : "Not found on receipt, enter a name or check unknown below"}
            </span>
            <Input
              ref={merchantInputRef}
              id="hitl-merchant"
              name="merchant_name"
              type="text"
              required={!merchantUnknown}
              disabled={merchantUnknown}
              autoFocus={!merchantUnknown}
              pattern={merchantUnknown ? undefined : ".*\\S.*"}
              aria-invalid="false"
              data-error="hitl-merchant-error"
              placeholder={merchantUnknown ? "Unknown merchant" : "Enter merchant name (e.g., Burger King, KFC)"}
              value={merchantUnknown ? "" : merchantName}
              onChange={(e) => setMerchantName(e.target.value)}
              aria-describedby="hitl-merchant-hint"
              className={cn(
                "validated-input",
                !merchantUnknown &&
                  !merchantName.trim() &&
                  "border-amber-400 bg-amber-50/40 dark:border-amber-500/50 dark:bg-amber-950/20",
              )}
            />
            <div id="hitl-merchant-error" className="field-error">
              <span role="img" aria-label="Error">!</span> Enter a merchant name or check &ldquo;Merchant unknown&rdquo;.
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <input
                id="hitl-merchant-unknown"
                name="merchant_unknown"
                type="checkbox"
                checked={merchantUnknown}
                onChange={(e) => {
                  const next = e.target.checked;
                  setMerchantUnknown(next);
                  if (!next) {
                    requestAnimationFrame(() => merchantInputRef.current?.focus());
                  }
                }}
                className="size-3.5 rounded border-input accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              />
              <label htmlFor="hitl-merchant-unknown" className="cursor-pointer select-none text-xs text-muted-foreground">
                Merchant unknown / can&apos;t identify
              </label>
            </div>
          </div>

          <div>
            <Label htmlFor="hitl-platform" className="text-xs font-medium">
              Platform
            </Label>
            <span className="field-hint">Where you ordered</span>
            <select
              id="hitl-platform"
              aria-invalid="false"
              value={platform}
              onChange={(e) => setPlatform(e.target.value as ReceiptPlatform)}
              className={SELECT_CLS}
            >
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
          </div>

          <div>
            <Label htmlFor="hitl-currency" className="text-xs font-medium">
              Currency
            </Label>
            <span id="hitl-currency-hint" className="field-hint">
              {isSupportedCurrency(currency) ? "IDR or USD" : "Only IDR and USD are supported right now"}
            </span>
            <select
              id="hitl-currency"
              required
              aria-invalid="false"
              data-error="hitl-currency-error"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              aria-describedby="hitl-currency-hint"
              className={cn(
                SELECT_CLS,
                !isSupportedCurrency(currency) &&
                  "border-amber-400 bg-amber-50/40 dark:border-amber-500/50 dark:bg-amber-950/20",
              )}
            >
              {!isSupportedCurrency(currency) && (
                <option value="" disabled>
                  {receipt.currency} (unsupported), choose IDR or USD
                </option>
              )}
              {CURRENCY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <div id="hitl-currency-error" className="field-error">
              <span role="img" aria-label="Error">!</span> Select IDR or USD.
            </div>
          </div>

          <div>
            <Label htmlFor="hitl-date" className="text-xs font-medium">
              Date
            </Label>
            <span id="hitl-date-hint" className="field-hint">Purchase date</span>
            <Input
              id="hitl-date"
              type="date"
              required
              aria-invalid="false"
              data-error="hitl-date-error"
              value={localDate}
              onChange={(e) => setLocalDate(e.target.value)}
              aria-describedby="hitl-date-hint"
              className="validated-input tabular-nums"
            />
            <div id="hitl-date-error" className="field-error">
              <span role="img" aria-label="Error">!</span> Enter a valid calendar date.
            </div>
          </div>

          <div>
            <Label htmlFor="hitl-time" className="text-xs font-medium">
              Time (optional)
            </Label>
            <span className="field-hint">24-hour time</span>
            <Input
              id="hitl-time"
              type="time"
              aria-invalid="false"
              value={localTime}
              onChange={(e) => setLocalTime(e.target.value)}
              className="validated-input tabular-nums"
            />
          </div>
        </div>

        <HitlLineItemsEditor
          items={items}
          itemReviews={liveReview.item_reviews}
          onChange={setItems}
        />

        <div className="space-y-2.5 rounded-lg border border-border bg-muted/40 p-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {[
              { id: "sub", label: "Subtotal", val: subtotal, set: setSubtotal },
              { id: "disc", label: "Discount", val: discount, set: setDiscount },
              { id: "del", label: "Delivery Fee", val: deliveryFee, set: setDeliveryFee },
              { id: "svc", label: "Service Fee", val: serviceFee, set: setServiceFee },
              { id: "tax", label: "Tax", val: taxAmount, set: setTaxAmount },
              { id: "tip", label: "Tip", val: tipAmount, set: setTipAmount },
            ].map((f) => (
              <div key={f.id} className="space-y-1">
                <Label htmlFor={`hitl-${f.id}`} className="text-[11px] font-medium text-muted-foreground">
                  {f.label}
                </Label>
                <Input
                  id={`hitl-${f.id}`}
                  type="number"
                  min={0}
                  step="any"
                  aria-invalid="false"
                  value={f.val}
                  onChange={(e) => f.set(Number(e.target.value))}
                  className="validated-input h-7 bg-card px-2 font-mono text-xs tabular-nums"
                />
              </div>
            ))}
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={taxInclusive}
              onChange={(e) => setTaxInclusive(e.target.checked)}
              className="rounded border-input"
            />
            Prices already include tax (PB1 / PPN)
          </label>
          <div className="border-t border-border pt-2.5">
            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
              <Label htmlFor="hitl-total" className="text-xs font-semibold">
                Total paid
              </Label>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                Items sum: {formatMoney(displayCurrency, itemsSum)}
              </span>
            </div>
            <span id="hitl-total-hint" className="field-hint">Final amount including fees and tax</span>
            <Input
              id="hitl-total"
              type="number"
              required
              min={0}
              step="any"
              aria-invalid="false"
              data-error="hitl-total-error"
              value={totalAmount}
              onChange={(e) => setTotalAmount(Number(e.target.value))}
              aria-describedby="hitl-total-hint"
              className="validated-input bg-card font-mono font-semibold tabular-nums"
            />
            <div id="hitl-total-error" className="field-error">
              <span role="img" aria-label="Error">!</span> Enter 0 or a positive amount.
            </div>
          </div>
        </div>

        <div className="mt-auto flex justify-end gap-2 border-t border-border pt-3">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving || items.length === 0}>
            {saving ? "Saving..." : "Save & verify"}
          </Button>
        </div>
      </div>
    </form>
  );
}

export function HitlDialog({ receipt, open, onClose, onSaved }: HitlDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => {
      dialog.returnValue = "";
      onClose();
    };
    dialog.addEventListener("close", handleClose);
    return () => dialog.removeEventListener("close", handleClose);
  }, [onClose]);

  return (
    <dialog ref={dialogRef} className="hitl-dialog" aria-labelledby="hitl-dialog-title">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <h1 id="hitl-dialog-title" className="text-base font-semibold tracking-tight text-foreground">
          Review receipt
        </h1>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => dialogRef.current?.close("cancel")}
          aria-label="Close verification dialog"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      {receipt && (
        <HitlForm
          key={`${receipt.id}-${receipt.updated_at}`}
          receipt={receipt}
          onCancel={() => dialogRef.current?.close("cancel")}
          onSaved={(updated, review) => {
            onSaved(updated, review);
            dialogRef.current?.close("saved");
          }}
        />
      )}
    </dialog>
  );
}
