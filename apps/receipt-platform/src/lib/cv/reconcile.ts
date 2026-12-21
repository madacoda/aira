import type { ReceiptExtraction } from "../ports";
import { isSupportedCurrency } from "../currencies";
import { addDaysToIsoDate, getLocalParts } from "../dates/resolve";
import { verifyExtractionPlausibility, type PlausibilityOptions } from "./id-receipt-bank";

const ZERO_DECIMAL_CURRENCIES = new Set(["IDR", "JPY", "KRW", "VND"]);

const CORRUPTED_SUMMARY_ITEM_RE =
  /\b(?:sub\s*-?\s*tota\s*[l1\]|)](?=$|[\s:.,;])|sudtotal\b|tota\s*[l1\]|)]\s*(?:petbayar|pembayaran|harga|tagihan)|piscoun|discoun|diskon\b|kembal[il1]\b|tunai\b)/i;

export function currencyTolerance(currency: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? 100 : 0.02;
}

export interface ReconciliationResult {
  items_sum: number;
  computed_total: number;
  total_delta: number;
  subtotal_delta: number;
  tolerance: number;
  arithmetic_verified: boolean;
  matched_equation: 1 | 2 | 3 | 4 | 5 | 6 | null;
  inferred_tax_inclusive: boolean;
  issues: string[];
  recommended_status: "verified" | "needs_review";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function reconcileReceipt(
  extraction: Pick<
    ReceiptExtraction,
    | "merchant_name"
    | "purchase_local_date"
    | "currency"
    | "subtotal"
    | "discount_amount"
    | "delivery_fee"
    | "service_fee"
    | "tax_amount"
    | "tax_inclusive"
    | "tip_amount"
    | "total_amount"
    | "items"
    | "overall_confidence"
  >,
  now: Date = new Date(),
  timeZone = "Asia/Jakarta",
  plausibilityOpts?: PlausibilityOptions,
): ReconciliationResult {
  const issues: string[] = [];
  const tol = currencyTolerance(extraction.currency);
  const isZeroDec = ZERO_DECIMAL_CURRENCIES.has(extraction.currency.toUpperCase());

  const itemsSum = round2(extraction.items.reduce((acc, item) => acc + item.line_total, 0));
  const fees = round2(extraction.delivery_fee + extraction.service_fee + extraction.tip_amount);
  const discount = extraction.discount_amount;
  const tax = extraction.tax_amount;
  const subtotal = extraction.subtotal;
  const total = extraction.total_amount;
  const taxInclFlag = Boolean(extraction.tax_inclusive);
  const taxPlausible =
    tax === 0 || (tax < total && (subtotal <= 0 || tax <= subtotal * 0.35 + tol));

  const stdSubtotalDelta = round2(Math.abs(itemsSum - subtotal));
  const stdComputedTotal = round2(subtotal - discount + fees + (taxInclFlag ? 0 : tax));
  const stdTotalDelta = round2(Math.abs(stdComputedTotal - total));

  // Evaluate 6 valid receipt accounting conventions
  const candidates: Array<{
    equation: 1 | 2 | 3 | 4 | 5 | 6;
    valid: boolean;
    subtotalDelta: number;
    totalDelta: number;
    computedTotal: number;
  }> = [
    {
      equation: 1,
      // 1. Standard exclusive tax, pre-discount subtotal
      valid:
        total > 0 &&
        taxPlausible &&
        stdSubtotalDelta <= tol &&
        round2(Math.abs(round2(subtotal - discount + fees + tax) - total)) <= tol,
      subtotalDelta: stdSubtotalDelta,
      totalDelta: round2(Math.abs(round2(subtotal - discount + fees + tax) - total)),
      computedTotal: round2(subtotal - discount + fees + tax),
    },
    {
      equation: 2,
      // 2. Tax-inclusive subtotal & total, pre-discount subtotal
      valid:
        total > 0 &&
        taxPlausible &&
        (tax > 0 || taxInclFlag) &&
        stdSubtotalDelta <= tol &&
        round2(Math.abs(round2(subtotal - discount + fees) - total)) <= tol,
      subtotalDelta: stdSubtotalDelta,
      totalDelta: round2(Math.abs(round2(subtotal - discount + fees) - total)),
      computedTotal: round2(subtotal - discount + fees),
    },
    {
      equation: 3,
      // 3. Post-discount subtotal, exclusive tax
      valid:
        total > 0 &&
        taxPlausible &&
        discount > 0 &&
        round2(Math.abs(round2(itemsSum - discount) - subtotal)) <= tol &&
        round2(Math.abs(round2(subtotal + fees + tax) - total)) <= tol,
      subtotalDelta: round2(Math.abs(round2(itemsSum - discount) - subtotal)),
      totalDelta: round2(Math.abs(round2(subtotal + fees + tax) - total)),
      computedTotal: round2(subtotal + fees + tax),
    },
    {
      equation: 4,
      // 4. Post-discount subtotal, inclusive tax (e.g., Indonesian PB1 10% included in subtotal & total)
      valid:
        total > 0 &&
        taxPlausible &&
        discount > 0 &&
        (tax > 0 || taxInclFlag) &&
        round2(Math.abs(round2(itemsSum - discount) - subtotal)) <= tol &&
        round2(Math.abs(round2(subtotal + fees) - total)) <= tol,
      subtotalDelta: round2(Math.abs(round2(itemsSum - discount) - subtotal)),
      totalDelta: round2(Math.abs(round2(subtotal + fees) - total)),
      computedTotal: round2(subtotal + fees),
    },
    {
      equation: 5,
      // 5. Zero-priced itemized promo bundle (e.g., GrabFood McDonald's combo items showing 0 each with valid subtotal)
      valid:
        total > 0 &&
        taxPlausible &&
        extraction.items.length > 0 &&
        itemsSum === 0 &&
        subtotal > 0 &&
        (round2(Math.abs(round2(subtotal - discount + fees + tax) - total)) <= tol ||
          ((tax > 0 || taxInclFlag) && round2(Math.abs(round2(subtotal - discount + fees) - total)) <= tol)),
      subtotalDelta: 0,
      totalDelta: Math.min(
        round2(Math.abs(round2(subtotal - discount + fees + tax) - total)),
        round2(Math.abs(round2(subtotal - discount + fees) - total)),
      ),
      computedTotal:
        (tax > 0 || taxInclFlag) && round2(Math.abs(round2(subtotal - discount + fees) - total)) <= tol
          ? round2(subtotal - discount + fees)
          : round2(subtotal - discount + fees + tax),
    },
    {
      equation: 6,
      // 6. Post-discount subtotal that already includes tax before gratuity/tip (e.g., US cafe double-subtotal)
      valid:
        total > 0 &&
        taxPlausible &&
        discount > 0 &&
        tax > 0 &&
        round2(Math.abs(round2(itemsSum - discount + tax) - subtotal)) <= tol &&
        round2(Math.abs(round2(subtotal + fees) - total)) <= tol,
      subtotalDelta: round2(Math.abs(round2(itemsSum - discount + tax) - subtotal)),
      totalDelta: round2(Math.abs(round2(subtotal + fees) - total)),
      computedTotal: round2(subtotal + fees),
    },
  ];

  const matched = candidates.find((c) => c.valid);
  const matchedEquation = matched ? matched.equation : null;
  const inferredTaxInclusive = (matchedEquation === 2 || matchedEquation === 4) && tax > 0 && !taxInclFlag;
  const isFallbackEquation = matchedEquation === 5 || matchedEquation === 6;
  const subtotalDelta = matched ? matched.subtotalDelta : stdSubtotalDelta;
  const totalDelta = matched ? matched.totalDelta : stdTotalDelta;
  const computedTotal = matched ? matched.computedTotal : stdComputedTotal;

  // Anti-false-positive gates
  const hasCorruptSummaryItems =
    extraction.items.length > 0 &&
    extraction.items.every((item) => CORRUPTED_SUMMARY_ITEM_RE.test(item.raw_name));

  if (!extraction.merchant_name.trim()) {
    issues.push("Merchant name is missing.");
  }
  if (!/^[A-Z]{3}$/.test(extraction.currency.toUpperCase())) {
    issues.push(`Invalid ISO-4217 currency code: ${extraction.currency}`);
  } else if (!isSupportedCurrency(extraction.currency)) {
    issues.push(
      `Unsupported currency (${extraction.currency.toUpperCase()}). Only IDR and USD are supported right now.`,
    );
  }
  if (total <= 0) {
    issues.push("Receipt total must be greater than zero.");
  }
  if (extraction.items.length === 0) {
    issues.push("No food line items extracted.");
  } else if (hasCorruptSummaryItems) {
    issues.push("Extracted line items look like corrupted summary labels.");
  }
  if (!matched) {
    if (stdSubtotalDelta > tol) {
      issues.push(`Line items sum (${itemsSum}) differs from subtotal (${subtotal}) by ${stdSubtotalDelta}.`);
    }
    if (stdTotalDelta > tol) {
      issues.push(`Computed total (${stdComputedTotal}) differs from receipt total (${total}) by ${stdTotalDelta}.`);
    }
  } else if (isZeroDec && totalDelta > 0) {
    issues.push(`Minor IDR rounding variance (${totalDelta}) within tolerance.`);
  }

  const today = getLocalParts(now, timeZone).date;
  const tomorrow = addDaysToIsoDate(today, 1);
  if (extraction.purchase_local_date < "2005-01-01" || extraction.purchase_local_date > tomorrow) {
    issues.push(`Suspicious receipt date: ${extraction.purchase_local_date}`);
  }

  const plausibility = verifyExtractionPlausibility(extraction, plausibilityOpts);
  for (const msg of plausibility.issues) {
    if (!issues.includes(msg)) issues.push(msg);
  }

  if (!taxPlausible) {
    issues.push("Tax amount looks implausible (matches total or exceeds 35% of subtotal).");
  }
  if (inferredTaxInclusive) {
    issues.push("Tax-inclusive accounting inferred without an explicit tax-inclusive label on the receipt.");
  }
  if (matchedEquation === 5) {
    issues.push("Zero-priced itemized bundle matched via subtotal fallback; manual verification required.");
  } else if (matchedEquation === 6) {
    issues.push("Double-subtotal tax convention matched via fallback; manual verification required.");
  }

  const arithmeticVerified = Boolean(matched) && taxPlausible && total > 0 && extraction.items.length > 0 && !hasCorruptSummaryItems;
  const hasBlockingIssue = issues.some((msg) => !msg.startsWith("Minor IDR rounding variance"));
  const highConfidence = extraction.overall_confidence >= 0.85;
  const recommendedStatus =
    arithmeticVerified &&
    highConfidence &&
    !hasBlockingIssue &&
    plausibility.plausible &&
    !inferredTaxInclusive &&
    !isFallbackEquation
      ? "verified"
      : "needs_review";

  return {
    items_sum: itemsSum,
    computed_total: computedTotal,
    total_delta: totalDelta,
    subtotal_delta: subtotalDelta,
    tolerance: tol,
    arithmetic_verified: arithmeticVerified,
    matched_equation: matchedEquation,
    inferred_tax_inclusive: inferredTaxInclusive,
    issues,
    recommended_status: recommendedStatus,
  };
}
