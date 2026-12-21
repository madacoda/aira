import type { ReceiptExtraction, ReceiptItemExtraction, ReceiptWithItems } from "../ports";
import { isSupportedCurrency } from "../currencies";
import { enrichFoodItem } from "./food-taxonomy";
import {
  classifySummaryLabel,
  isFuzzyMetadataLabel,
  isNonFoodGeoOrBoilerplate,
  isSuspiciousMerchantName,
  matchKnownIndonesianMerchant,
  verifyExtractionPlausibility,
} from "./id-receipt-bank";
import { currencyTolerance, reconcileReceipt } from "./reconcile";
import { extractAmount } from "./schema";

export type ReviewStatus = "pass" | "warn" | "fail";
export type ReviewGrade = "A" | "B" | "C" | "D" | "F";
export type ReviewCheckKey = "merchant" | "date" | "currency" | "items" | "math" | "ocr_quality";
export type OrphanedLineRole = "item" | "service_fee" | "tax" | "delivery_fee" | "discount" | "tip" | "total";

export interface ReviewCheck {
  key: ReviewCheckKey;
  label: string;
  status: ReviewStatus;
  detail: string;
}

export interface OrphanedPricedLine {
  line_index: number;
  raw_line: string;
  label: string;
  amount: number;
  is_negative: boolean;
  suggested_role: OrphanedLineRole;
  matches_math_delta: boolean;
}

export type NumericReviewField =
  | "subtotal"
  | "discount_amount"
  | "delivery_fee"
  | "service_fee"
  | "tax_amount"
  | "tip_amount"
  | "total_amount";

export type ReviewSuggestionAction =
  | { kind: "add_item"; raw_name: string; amount: number; source_line: string }
  | { kind: "remove_item"; item_index: number; raw_name: string; amount: number }
  | { kind: "set_field"; field: NumericReviewField; value: number; source_line?: string }
  | { kind: "toggle_tax_inclusive"; value: boolean };

export type ItemReviewFlag =
  | "unit_math_mismatch"
  | "zero_price_item"
  | "corrupt_summary_label"
  | "metadata_or_boilerplate"
  | "noisy_ocr_name"
  | "overlong_merged_name"
  | "price_outlier"
  | "low_confidence"
  | "unverified_in_ocr"
  | "outlier_breaks_math";

export interface ItemReviewResult {
  index: number;
  raw_name: string;
  status: ReviewStatus;
  score: number;
  flags: ItemReviewFlag[];
  issues: string[];
  matched_in_ocr: boolean | null;
}

export interface ReviewSuggestion {
  id: string;
  label: string;
  reason: string;
  confidence: "high" | "medium";
  resolves_math: boolean;
  action: ReviewSuggestionAction;
}

export interface ReceiptReviewReport {
  grade: ReviewGrade;
  trust_score: number;
  needs_attention: boolean;
  human_verified: boolean;
  canceled_banner: string | null;
  unsupported_currency: string | null;
  summary: string;
  checks: ReviewCheck[];
  item_reviews: ItemReviewResult[];
  math_summary: {
    items_sum: number;
    computed_total: number;
    total_amount: number;
    subtotal_delta: number;
    total_delta: number;
    tolerance: number;
    tax_inclusive: boolean;
    balanced: boolean;
  };
  orphaned_priced_lines: OrphanedPricedLine[];
  suggestions: ReviewSuggestion[];
  root_cause_tags: string[];
}

export type ReviewableExtraction = Pick<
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
> & {
  extraction_notes?: string | null;
};

export interface ReviewReceiptOptions {
  rawOcrText?: string | null;
  meanOcrConfidence?: number;
  hasExplicitDate?: boolean;
  humanVerified?: boolean;
  cleansingMode?: string;
  now?: Date;
  timeZone?: string;
}

const ZERO_DECIMAL_CURRENCIES = new Set(["IDR", "JPY", "KRW", "VND"]);
const DECIMAL_CURRENCIES = new Set(["USD", "MYR", "SGD", "CAD", "EUR", "GBP", "CHF", "INR"]);

const ORPHAN_DATE_RE = /\b(?:\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|20\d{2}-\d{2}-\d{2})\b/;
const ORPHAN_TIME_RE = /\b\d{1,2}:\d{2}(?:[ap]m?)?/i;
const ORPHAN_LONG_NUM_RE = /\d{7,}/;
const ORPHAN_HEADER_RE =
  /\b(?:order\s*(?:#|id|no\.?)|check\s*(?:#|no\.?)|table\s*(?:#|no\.?|:)?|guest\s*(?:#|count)?|queue\s*(?:#|no\.?)|ticket\s*#|trans\s*#|ref\s*\.?\s*#|receipt\s*(?:#|no\.?)|inv\s*(?:#|no\.?)|item\s*count|total\s*items?|total\s*qty|qty\b|telp?|phone|npwp|gst\s*(?:id|no|reg)|vat\s*(?:id|no|reg)|cashier|kasir|waiter|server|reg\s+\d|store\s*#|pos\s*#|no\.?\s*nota|no\.?\s*struk)\b/i;

const EXPLICIT_CANCELED_ORDER_LINE_RE =
  /^[^a-zA-Z0-9]{0,3}(?:order\s+(?:is\s+)?cancel(?:l?ed)?|cancel(?:l?ed)?\s+order|pesanan\s+(?:telah\s+)?dibatalkan|order\s+dibatalkan|transaksi\s+(?:telah\s+)?(?:dibatalkan|gagal)|transaction\s+(?:cancel(?:l?ed)?|void(?:ed)?|failed)|pembayaran\s+(?:gagal|dibatalkan)|payment\s+(?:failed|cancel(?:l?ed)?)|order\s+void(?:ed)?)(?:\s*[:.!])?$/i;

/** Detect unambiguous standalone whole-order cancellation/failure banners while ignoring partial refunds or item edits. */
export function detectCanceledOrderBanner(rawOcrText: string | null | undefined): string | null {
  if (!rawOcrText) return null;
  for (const rawLine of rawOcrText.split(/\r?\n/)) {
    const trimmed = rawLine.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;
    if (EXPLICIT_CANCELED_ORDER_LINE_RE.test(trimmed)) return trimmed;
  }
  return null;
}
const ORPHAN_PROMO_RE =
  /\b(?:grand\s*prize|emas\s+antam|iphone|xpander|hemat\s+s\.?d|diskon\s+s\.?d|cashback|points?\b|poin\b|member\s+id|kupon\s+anda|voucher\s+code|referral|download\s+app)\b/i;
const ORPHAN_INFO_RE =
  /\b(?:dpp|taxable|net\s+sales|suggested\s+tips?|total\s+includes|before\s+rounding|rounding|pembulatan|selisih|anda\s+hemat|you\s+save[d]?|price\s+inclusive\s+of\s+tax|entspricht\s+in\s+euro|sub\s*total\s+before\s+disc|total\s+sales\b)\b|total\s*includes?\s*\d*%?\s*(?:gst|tax|vat|sst)|(?:incl\.?|included)\s*(?:\d+(?:\.\d+)?%\s*)?(?:gst|tax|vat|mwst|tva)|(?:gst|tax|vat|mwst|tva)\s*(?:@\s*\d+(?:\.\d+)?%|a\s+\d|incl\.?|included)|\bgratuity\s+\d{1,2}%?(?:\s|$)|%\s*=|^\s*\d{1,2}(?:\.\d+)?\s*%/i;
const ORPHAN_TENDER_RE =
  /\b(?:cash|tunai|kembal[il1]an?|change|qris|gopay|gopaylater|shopeepay|ovo|dana|bca|bri|bni|mandiri|visa|mastercard|master|amex|discover|debit|credit|bayar|paid|payment|tender(?:ed)?|card|auth|approval|all\s*[oq]r|gobiz|linkaja|ewallet|e-wallet|balance\s+after|saldo|rendu|other)\b/i;
const ORPHAN_HERO_LABEL_RE =
  /^(?:idr|rp\.?|rb\.?|usd|myr|rm\.?|sgd|cad|eur|gbp|chf|inr|total|grand\s*total|subtotal|sub[\s-]*total|net\s*total|amount|bayar|\$|\€|\£|\s)+$/i;
const ADDRESS_NUM_RE =
  /\b(?:jl\.?|jalan|no\.?\s*\d|blok\s+[a-z0-9]+|rt\s*\d|rw\s*\d|lt\.?\s*\d|suite|ste\.?|apt\.?|ave\.?|avenue|st\.?|street|blvd\.?|rd\.?|road|hwy\.?)\b/i;

const ROLE_TO_FIELD: Record<Exclude<OrphanedLineRole, "item" | "total">, NumericReviewField> = {
  service_fee: "service_fee",
  tax: "tax_amount",
  delivery_fee: "delivery_fee",
  discount: "discount_amount",
  tip: "tip_amount",
};

const FIELD_LABELS: Record<NumericReviewField, string> = {
  subtotal: "subtotal",
  discount_amount: "discount",
  delivery_fee: "delivery fee",
  service_fee: "service fee",
  tax_amount: "tax",
  tip_amount: "tip",
  total_amount: "total",
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function formatCompactMoney(currency: string, amount: number): string {
  const cur = currency.toUpperCase();
  const isZeroDec = ZERO_DECIMAL_CURRENCIES.has(cur);
  const formatted = amount.toLocaleString("en-US", {
    minimumFractionDigits: isZeroDec ? 0 : 2,
    maximumFractionDigits: isZeroDec ? 0 : 2,
  });
  return `${cur} ${formatted}`;
}

function tokenizeAlpha(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t.length >= 2);
}

function namesMatch(linePrefix: string, itemName: string): boolean {
  const a = linePrefix.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const b = itemName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!a || !b) return false;
  if (b.length >= 4 && a.includes(b)) return true;
  if (a.length >= 4 && b.includes(a)) return true;
  const tokA = new Set(tokenizeAlpha(a));
  const tokB = tokenizeAlpha(b);
  if (tokB.length === 0) return false;
  let overlap = 0;
  for (const t of tokB) {
    if (tokA.has(t)) overlap++;
  }
  return overlap / tokB.length >= 0.5;
}

function isValidMoneyFormat(amount: number, rawToken: string, currency: string): boolean {
  const cur = currency.toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(cur)) {
    if (amount < 500 || amount > 5_000_000) return false;
    return /[.,]\d{3}\b/.test(rawToken) || /(?:Rp|IDR|Rb)/i.test(rawToken) || (amount >= 1_000 && amount % 100 === 0);
  }
  if (amount <= 0 || amount > 5_000) return false;
  return /[.,]\d{2}\b/.test(rawToken) || /(?:\$|RM|€|£|USD|MYR|SGD|CAD|EUR|GBP|CHF|INR)/i.test(rawToken);
}

function normalizeSummaryProbe(prefix: string): ReturnType<typeof classifySummaryLabel> {
  const trimmed = prefix.trim();
  if (/^items?\s*[:#]?\s*\d+\s*$/i.test(trimmed)) return "subtotal";
  const cleaned = trimmed
    .replace(/^\d+\s+items?\s+/i, "")
    .replace(/\(?\s*@?\s*\d+(?:\.\d+)?\s*%\)?/g, " ")
    .replace(/\b(?:rp|idr|rm|myr|usd|sgd|cad|eur|gbp|chf|inr)\.?\b/gi, " ")
    .replace(/[:;=*$.,()[\]|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const direct = classifySummaryLabel(cleaned);
  if (direct) return direct;
  if (/^(?:food\s+)?sub[\s-]*total(?:\s+\d+\s+(?:items?|produk|menu))?$/i.test(cleaned)) return "subtotal";
  if (/^(?:carry[\s-]*out|take[\s-]*out|take[\s-]*away|to[\s-]*go)$/i.test(cleaned)) return "service_fee";
  if (/^[a-z0-9_-]{8,32}$/i.test(cleaned) && /(?:diskon|discount|promo|voucher|hemat|cashback)/i.test(cleaned)) return "discount";
  if (/\b(?:total\s*\(?\s*(?:incl?\.?|including|termasuk)\s*(?:tax|gst|vat|sst|pb[1il]|ppn|pajak)\s*\)?|total\s+sur\s+place|grand\s+total)\b/i.test(cleaned)) return "total";
  if (/\b(?:surcharge|svc\s*chg|\bsc\b)\b/i.test(cleaned)) return "service_fee";
  if (/\b(?:discount|diskon|coupon|voucher)\b/i.test(cleaned)) return "discount";
  if (/\b(?:pb[1il]|p\.?\s*rest|ppn|gst|vat|sst|hst|sales\s+tax|tax)\b/i.test(cleaned)) return "tax";
  return null;
}

function summaryFieldValue(
  kind: ReturnType<typeof classifySummaryLabel>,
  ext: ReviewableExtraction,
): number | null {
  switch (kind) {
    case "subtotal":
      return ext.subtotal;
    case "total":
      return ext.total_amount;
    case "discount":
      return ext.discount_amount;
    case "delivery_fee":
      return ext.delivery_fee;
    case "service_fee":
      return ext.service_fee;
    case "tax":
      return ext.tax_amount;
    case "tip":
      return ext.tip_amount;
    default:
      return null;
  }
}

export function detectOrphanedPricedLines(
  rawOcrText: string | null | undefined,
  ext: ReviewableExtraction,
  currency: string,
): OrphanedPricedLine[] {
  if (!rawOcrText?.trim()) return [];
  const tol = currencyTolerance(currency);
  const itemsSum = round2(ext.items.reduce((acc, i) => acc + i.line_total, 0));

  const itemSlots = ext.items.map((item) => ({
    raw_name: item.raw_name,
    line_total: item.line_total,
    unit_price: item.unit_price,
    quantity: item.quantity,
    consumed: false,
  }));

  const rawLines = rawOcrText.split(/\r?\n/);
  const candidates: Array<{
    line_index: number;
    raw_line: string;
    prefix: string;
    amount: number;
    is_negative: boolean;
    labelKind: ReturnType<typeof classifySummaryLabel>;
  }> = [];

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!.trim();
    if (!rawLine) continue;

    const extracted = extractAmount(rawLine, currency);
    if (!extracted || extracted.amount <= 0) continue;

    const { amount, isNegative, prefixText, rawToken } = extracted;
    if (!isValidMoneyFormat(amount, rawToken, currency)) continue;

    // Anti-false-positive filters
    if (
      ORPHAN_DATE_RE.test(rawLine) ||
      ORPHAN_TIME_RE.test(rawLine) ||
      ORPHAN_LONG_NUM_RE.test(rawLine) ||
      ORPHAN_HEADER_RE.test(prefixText) ||
      ORPHAN_PROMO_RE.test(rawLine) ||
      ORPHAN_INFO_RE.test(rawLine) ||
      ORPHAN_TENDER_RE.test(prefixText) ||
      ADDRESS_NUM_RE.test(prefixText) ||
      isNonFoodGeoOrBoilerplate(prefixText)
    ) {
      continue;
    }

    const labelKind = normalizeSummaryProbe(prefixText);
    if (labelKind === "tender" || labelKind === "info") continue;

    candidates.push({
      line_index: i,
      raw_line: rawLine,
      prefix: prefixText,
      amount,
      is_negative: isNegative,
      labelKind,
    });
  }

  const remainingAfterPassA: typeof candidates = [];

  // Pass A: Exact name + amount match consumes item slot
  for (const c of candidates) {
    const idx = itemSlots.findIndex(
      (slot) => !slot.consumed && namesMatch(c.prefix, slot.raw_name) && Math.abs(c.amount - slot.line_total) <= tol,
    );
    if (idx >= 0) {
      itemSlots[idx]!.consumed = true;
      continue;
    }
    remainingAfterPassA.push(c);
  }

  const remainingDiscountSum = round2(
    remainingAfterPassA
      .filter(
        (c) =>
          (c.is_negative || c.labelKind === "discount") &&
          !/\btotal\s+(?:diskon|discount)\b/i.test(c.prefix),
      )
      .reduce((acc, c) => acc + c.amount, 0),
  );
  const discountSumMatched =
    ext.discount_amount > 0 &&
    remainingDiscountSum > 0 &&
    Math.abs(remainingDiscountSum - ext.discount_amount) <= tol;

  // Match additive multi-line summary buckets (e.g. GrabFood order + parking + packaging = service_fee)
  const sumMatchedKinds = new Set<string>();
  for (const kind of ["service_fee", "delivery_fee", "tax", "tip"] as const) {
    const expectedVal = summaryFieldValue(kind, ext);
    if (expectedVal === null || expectedVal <= 0) continue;
    const kindLines = remainingAfterPassA.filter((c) => c.labelKind === kind);
    if (kindLines.length < 2) continue;
    const kindSum = round2(kindLines.reduce((acc, c) => acc + (c.is_negative ? -c.amount : c.amount), 0));
    if (Math.abs(kindSum - expectedVal) <= tol) {
      sumMatchedKinds.add(kind);
    }
  }

  const orphans: OrphanedPricedLine[] = [];
  const seenKeys = new Set<string>();

  for (const c of remainingAfterPassA) {
    // Pawoon POS prints parent item price echo "+ Harga (27.500)" beneath the already-extracted item line
    if (/^\+\s*harga\b/i.test(c.raw_line.trim()) && itemSlots.some((slot) => Math.abs(c.amount - slot.line_total) <= tol)) {
      continue;
    }
    if (discountSumMatched && (c.is_negative || c.labelKind === "discount")) {
      continue;
    }
    if (c.labelKind && sumMatchedKinds.has(c.labelKind)) {
      continue;
    }
    // Pass B: Summary label matches corresponding extraction total field (incl. Aloha post-tax / pre-discount Sub Total)
    if (c.labelKind === "subtotal") {
      if (
        Math.abs(c.amount - ext.subtotal) <= tol ||
        Math.abs(c.amount - ext.total_amount) <= tol ||
        Math.abs(c.amount - itemsSum) <= tol ||
        Math.abs(c.amount - round2(ext.subtotal + ext.discount_amount)) <= tol
      ) {
        continue;
      }
    } else if (c.labelKind === "total") {
      if (Math.abs(c.amount - ext.total_amount) <= tol) {
        continue;
      }
    } else if (c.labelKind) {
      const expectedVal = summaryFieldValue(c.labelKind, ext);
      if (expectedVal !== null && Math.abs(c.amount - expectedVal) <= tol) {
        continue;
      }
    }

    // Pass C: Standalone/unit-price/item-amount match consumes remaining unconsumed slot
    const isQtyOrAtLine = /^\d+\s*[xX×@]/.test(c.prefix) || /@\s*\d/.test(c.raw_line);
    const slotIdx = itemSlots.findIndex(
      (slot) =>
        !slot.consumed &&
        (Math.abs(c.amount - slot.line_total) <= tol ||
          ((slot.quantity > 1 || isQtyOrAtLine) && Math.abs(c.amount - slot.unit_price) <= tol)),
    );
    if (slotIdx >= 0) {
      itemSlots[slotIdx]!.consumed = true;
      continue;
    }

    // Pass D: Hero total/subtotal repeat (label has <3 letters or only currency/total words)
    const alphaCount = (c.prefix.match(/[a-zA-Z]/g) ?? []).length;
    if (alphaCount < 3 || ORPHAN_HERO_LABEL_RE.test(c.prefix.trim())) {
      if (
        Math.abs(c.amount - ext.total_amount) <= tol ||
        Math.abs(c.amount - ext.subtotal) <= tol ||
        Math.abs(c.amount - itemsSum) <= tol
      ) {
        continue;
      }
    }

    const label = c.prefix.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9)%]+$/g, "").trim() || c.raw_line;
    if (!/[a-zA-Z]{2,}/.test(label)) continue;
    // Skip pure duplicate match on an already-recorded grand total with no distinct label
    if (c.labelKind === "total" && Math.abs(c.amount - ext.total_amount) <= tol) continue;

    let suggestedRole: OrphanedLineRole = "item";
    if (
      c.labelKind === "service_fee" ||
      c.labelKind === "tax" ||
      c.labelKind === "delivery_fee" ||
      c.labelKind === "discount" ||
      c.labelKind === "tip" ||
      c.labelKind === "total"
    ) {
      suggestedRole = c.labelKind;
    } else if (c.is_negative && /\b(?:disc|diskon|promo|voucher|potongan|hemat|off|coupon)\b/i.test(label)) {
      suggestedRole = "discount";
    }

    const dedupeKey = `${label.toLowerCase()}|${c.amount}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    orphans.push({
      line_index: c.line_index,
      raw_line: c.raw_line,
      label,
      amount: c.amount,
      is_negative: c.is_negative,
      suggested_role: suggestedRole,
      matches_math_delta: false,
    });
  }

  return orphans;
}

const FAIL_ITEM_FLAGS = new Set<ItemReviewFlag>([
  "unit_math_mismatch",
  "corrupt_summary_label",
  "metadata_or_boilerplate",
  "price_outlier",
  "outlier_breaks_math",
]);

const CORRUPT_ITEM_LABEL_RE =
  /\b(?:sub\s*-?\s*tota\s*[l1\]|)]|sudtotal\b|tota\s*[l1\]|)]\s*(?:petbayar|pembayaran|harga|tagihan)|piscoun|discoun|diskon\b|kembal[il1]\b|tunai\b)/i;

const ITEM_METADATA_LEAK_RE =
  /\b(?:pesanan\s+dari|dikirim\s+ke|diterbitkan\s+(?:oleh|untuk)|lokasi\s+pengantaran|detail\s+(?:pesanan|tagihan|pembayaran)|jenis\s+kendaraan|pesanan\s+id|ordered\s+from|order\s+from|delivered\s+to|deliver\s+to|booking\s+id)\b|[a-zA-Z]:\s*\d+\s*[xX×]\s+[A-Za-z]/i;

export function reviewLineItems(
  ext: ReviewableExtraction,
  reconciliation: ReturnType<typeof reconcileReceipt>,
  rawOcrText: string | null | undefined,
  humanVerified: boolean,
  now: Date,
  timeZone: string,
  plausibilityOpts: { hasExplicitDate?: boolean; meanOcrConfidence?: number },
): ItemReviewResult[] {
  const cur = ext.currency.toUpperCase();
  const tol = reconciliation.tolerance;
  const ocrLines = rawOcrText?.trim()
    ? rawOcrText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => ({
          line,
          amount: extractAmount(line, ext.currency)?.amount ?? null,
        }))
    : [];

  return ext.items.map((item, index) => {
    const flags: ItemReviewFlag[] = [];
    const issues: string[] = [];
    const trimmed = item.raw_name.trim();

    // 1. Unit math check
    const unitTol = Math.max(tol, round2(item.quantity * 0.01));
    if (
      item.quantity > 0 &&
      item.unit_price > 0 &&
      Math.abs(round2(item.quantity * item.unit_price) - item.line_total) > unitTol
    ) {
      flags.push("unit_math_mismatch");
      issues.push(
        `${item.quantity} × ${formatCompactMoney(cur, item.unit_price)} = ${formatCompactMoney(cur, round2(item.quantity * item.unit_price))}, but line total is ${formatCompactMoney(cur, item.line_total)}.`,
      );
    }

    // 2. Corrupt summary label check
    if (CORRUPT_ITEM_LABEL_RE.test(item.raw_name) || (item.category === "other" && classifySummaryLabel(item.raw_name) !== null)) {
      flags.push("corrupt_summary_label");
      issues.push("Item name matches an accounting summary/tender label.");
    }

    // 3. Metadata / boilerplate / left-column leak check
    if (
      isFuzzyMetadataLabel(item.raw_name) ||
      ITEM_METADATA_LEAK_RE.test(item.raw_name) ||
      (item.category === "other" && isNonFoodGeoOrBoilerplate(item.raw_name))
    ) {
      flags.push("metadata_or_boilerplate");
      issues.push("Item name looks like receipt metadata, cashier, or address boilerplate.");
    }

    // 4. Price outlier check
    if (
      (ext.total_amount > 0 && item.line_total > ext.total_amount + ext.discount_amount + tol) ||
      (ZERO_DECIMAL_CURRENCIES.has(cur) && item.line_total > 5_000_000) ||
      (DECIMAL_CURRENCIES.has(cur) && item.line_total > 2_500)
    ) {
      flags.push("price_outlier");
      issues.push(`Line total ${formatCompactMoney(cur, item.line_total)} exceeds receipt or currency plausibility bounds.`);
    }

    // 5. Overlong merged name check
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (trimmed.length >= 65 || words.length >= 10) {
      flags.push("overlong_merged_name");
      issues.push("Unusually long item name. Check for merged lines or modifiers.");
    }

    // 6. Noisy OCR name check
    if (item.category === "other") {
      const alphaCount = (trimmed.match(/[a-zA-Z]/g) ?? []).length;
      const vowelCount = (trimmed.match(/[aeiouAEIOU]/g) ?? []).length;
      const alphaTokens = trimmed.split(/\s+/).filter((t) => /[a-zA-Z]/.test(t));
      const gibberishTokens = alphaTokens.filter((t) => {
        const letters = t.replace(/[^a-zA-Z]/g, "");
        return letters.length <= 2 || (letters.length >= 4 && !/[aeiouAEIOU]/.test(letters));
      }).length;
      const gibberishRatio = alphaTokens.length > 0 ? gibberishTokens / alphaTokens.length : 0;
      if (
        trimmed.length < 3 ||
        (alphaCount >= 4 && vowelCount === 0) ||
        (alphaTokens.length >= 3 && gibberishRatio >= 0.6)
      ) {
        flags.push("noisy_ocr_name");
        issues.push("Item text looks noisy. Check spelling against the photo.");
      }
    }

    // 7. Zero price check
    if (item.line_total === 0) {
      flags.push("zero_price_item");
      issues.push("Zero-priced item. Confirm if part of a combo or promo.");
    }

    // 8. Low confidence check
    if (!humanVerified && item.confidence < 0.72) {
      flags.push("low_confidence");
      issues.push(`Low scan confidence (${Math.round(item.confidence * 100)}%). Check against the photo.`);
    }

    // 9. OCR grounding check
    let matchedInOcr: boolean | null = null;
    if (ocrLines.length > 0 && !/\border$/i.test(trimmed)) {
      matchedInOcr = ocrLines.some(
        (ol) =>
          namesMatch(ol.line, trimmed) ||
          (ol.amount !== null &&
            (Math.abs(ol.amount - item.line_total) <= tol ||
              (item.unit_price > 0 && Math.abs(ol.amount - item.unit_price) <= tol))),
      );
      if (!matchedInOcr) {
        flags.push("unverified_in_ocr");
        issues.push("Item name and price weren't found in the raw scan. Check against the photo.");
      }
    }

    // 10. Math-breaking suspect outlier check
    if (!reconciliation.arithmetic_verified && ext.items.length >= 2) {
      const isSuspect =
        item.category === "other" ||
        flags.some((f) =>
          f === "corrupt_summary_label" ||
          f === "metadata_or_boilerplate" ||
          f === "noisy_ocr_name" ||
          f === "price_outlier",
        );
      if (isSuspect) {
        const withoutItem = ext.items.filter((_, i) => i !== index);
        if (reconcileReceipt({ ...ext, items: withoutItem }, now, timeZone, plausibilityOpts).arithmetic_verified) {
          flags.push("outlier_breaks_math");
          issues.push("Removing this suspect line item balances the receipt total exactly.");
        }
      }
    }

    const failFlags = flags.filter((f) => FAIL_ITEM_FLAGS.has(f)).length;
    const warnFlags = flags.length - failFlags;
    const status: ReviewStatus = failFlags > 0 ? "fail" : warnFlags > 0 ? "warn" : "pass";
    const baseConf = humanVerified ? 1 : clamp01(item.confidence);
    const score = round2(clamp01(baseConf - 0.35 * failFlags - 0.12 * warnFlags));

    return {
      index,
      raw_name: item.raw_name,
      status,
      score,
      flags,
      issues,
      matched_in_ocr: matchedInOcr,
    };
  });
}

function buildSuggestions(
  ext: ReviewableExtraction,
  reconciliation: ReturnType<typeof reconcileReceipt>,
  orphans: OrphanedPricedLine[],
  itemReviews: ItemReviewResult[],
  now: Date,
  timeZone: string,
  plausibilityOpts: { hasExplicitDate?: boolean; meanOcrConfidence?: number },
): ReviewSuggestion[] {
  if (reconciliation.arithmetic_verified) return [];
  const tol = reconciliation.tolerance;
  const itemsSum = reconciliation.items_sum;
  const suggestions: ReviewSuggestion[] = [];
  const seenIds = new Set<string>();

  const pushSuggestion = (s: ReviewSuggestion) => {
    if (seenIds.has(s.id)) return;
    seenIds.add(s.id);
    suggestions.push(s);
  };

  const simulate = (patch: Partial<ReviewableExtraction>) =>
    reconcileReceipt({ ...ext, ...patch }, now, timeZone, plausibilityOpts);

  // 0. Suspect line items whose removal balances the receipt total exactly
  for (const ir of itemReviews) {
    if (!ir.flags.includes("outlier_breaks_math")) continue;
    const item = ext.items[ir.index];
    if (!item) continue;
    pushSuggestion({
      id: `remove_item:${ir.index}:${item.raw_name.toLowerCase()}:${item.line_total}`,
      label: `Remove suspect item "${item.raw_name}" (${formatCompactMoney(ext.currency, item.line_total)})`,
      reason: "Removing this flagged line item balances the receipt total exactly.",
      confidence: "high",
      resolves_math: true,
      action: { kind: "remove_item", item_index: ir.index, raw_name: item.raw_name, amount: item.line_total },
    });
  }

  // 1. Orphaned priced lines tested against reconciliation equations
  for (const orphan of orphans) {
    if (orphan.suggested_role === "item") {
      const enriched = enrichFoodItem(orphan.label);
      const addedItem: ReceiptItemExtraction = {
        raw_name: orphan.label,
        canonical_name: enriched.canonical_name,
        category: enriched.category,
        food_tags: enriched.food_tags,
        quantity: 1,
        unit_price: orphan.amount,
        line_total: orphan.amount,
        modifiers: [],
        confidence: 0.9,
      };
      const nextItems = [...ext.items, addedItem];
      const simKeepSubtotal = simulate({ items: nextItems });
      const simBumpSubtotal =
        Math.abs(itemsSum - ext.subtotal) <= tol
          ? simulate({ items: nextItems, subtotal: round2(itemsSum + orphan.amount) })
          : simKeepSubtotal;

      const resolvesMath = simKeepSubtotal.arithmetic_verified || simBumpSubtotal.arithmetic_verified;
      const shrinksSubtotal =
        reconciliation.subtotal_delta > tol && simKeepSubtotal.subtotal_delta <= tol;

      if (resolvesMath || shrinksSubtotal) {
        orphan.matches_math_delta = true;
        pushSuggestion({
          id: `add_item:${orphan.label.toLowerCase()}:${orphan.amount}`,
          label: `Add item "${orphan.label}" (${formatCompactMoney(ext.currency, orphan.amount)})`,
          reason: resolvesMath
            ? "Unmatched OCR line resolves the receipt arithmetic exactly."
            : "Unmatched OCR line matches the missing subtotal amount.",
          confidence: "high",
          resolves_math: resolvesMath,
          action: { kind: "add_item", raw_name: orphan.label, amount: orphan.amount, source_line: orphan.raw_line },
        });
      }
      continue;
    }

    if (orphan.suggested_role === "total") {
      if (Math.abs(orphan.amount - ext.total_amount) > tol) {
        const sim = simulate({ total_amount: orphan.amount });
        if (sim.arithmetic_verified) {
          orphan.matches_math_delta = true;
          pushSuggestion({
            id: `set_field:total_amount:${orphan.amount}`,
            label: `Set total to ${formatCompactMoney(ext.currency, orphan.amount)}`,
            reason: `OCR line "${orphan.label}" reconciles cleanly with subtotal and fees.`,
            confidence: "high",
            resolves_math: true,
            action: { kind: "set_field", field: "total_amount", value: orphan.amount, source_line: orphan.raw_line },
          });
        }
      }
      continue;
    }

    const field = ROLE_TO_FIELD[orphan.suggested_role];
    const currentVal = ext[field];
    const candidateAdd = round2(currentVal + orphan.amount);
    const simAdd = simulate({ [field]: candidateAdd });
    const simReplace = currentVal > 0 ? simulate({ [field]: orphan.amount }) : null;

    if (simAdd.arithmetic_verified || simReplace?.arithmetic_verified) {
      const value = simAdd.arithmetic_verified ? candidateAdd : orphan.amount;
      orphan.matches_math_delta = true;
      pushSuggestion({
        id: `set_field:${field}:${value}`,
        label: `Set ${FIELD_LABELS[field]} to ${formatCompactMoney(ext.currency, value)}`,
        reason: `Unmatched OCR line "${orphan.label}" balances the receipt total.`,
        confidence: "high",
        resolves_math: true,
        action: { kind: "set_field", field, value, source_line: orphan.raw_line },
      });
    }
  }

  // 2. Subtotal sync when extracted items already balance the receipt total
  if (!reconciliation.arithmetic_verified && ext.items.length > 0 && itemsSum > 0 && Math.abs(itemsSum - ext.subtotal) > tol) {
    const sim = simulate({ subtotal: itemsSum });
    if (sim.arithmetic_verified) {
      pushSuggestion({
        id: `set_field:subtotal:${itemsSum}`,
        label: `Sync subtotal to items sum (${formatCompactMoney(ext.currency, itemsSum)})`,
        reason: "Line items sum matches the grand total after fees/tax.",
        confidence: "high",
        resolves_math: true,
        action: { kind: "set_field", field: "subtotal", value: itemsSum },
      });
    }
  }

  // 3. Tax-inclusive toggle when tax > 0 and flipping reduces delta
  if (ext.tax_amount > 0) {
    const nextFlag = !Boolean(ext.tax_inclusive);
    const sim = simulate({ tax_inclusive: nextFlag });
    if (
      (!reconciliation.arithmetic_verified && sim.arithmetic_verified) ||
      (!reconciliation.arithmetic_verified && sim.total_delta + tol < reconciliation.total_delta)
    ) {
      pushSuggestion({
        id: `toggle_tax_inclusive:${nextFlag}`,
        label: nextFlag ? "Mark tax as included in prices" : "Mark tax as added on top",
        reason: sim.arithmetic_verified
          ? "Balances the receipt total without changing extracted amounts."
          : `Reduces math delta from ${formatCompactMoney(ext.currency, reconciliation.total_delta)} to ${formatCompactMoney(ext.currency, sim.total_delta)}.`,
        confidence: sim.arithmetic_verified ? "high" : "medium",
        resolves_math: sim.arithmetic_verified,
        action: { kind: "toggle_tax_inclusive", value: nextFlag },
      });
    }
  }

  // 4. Fallback total recomputation when subtotal is clean and no high-confidence fix resolved math
  const hasHighResolvingFix = suggestions.some((s) => s.confidence === "high" && s.resolves_math);
  if (
    !reconciliation.arithmetic_verified &&
    !hasHighResolvingFix &&
    reconciliation.subtotal_delta <= tol &&
    reconciliation.total_delta > tol &&
    reconciliation.computed_total > 0
  ) {
    pushSuggestion({
      id: `set_field:total_amount:${reconciliation.computed_total}`,
      label: `Set total to computed ${formatCompactMoney(ext.currency, reconciliation.computed_total)}`,
      reason: "Subtotal matches line items, but printed total differs from subtotal, fees, and tax.",
      confidence: "medium",
      resolves_math: true,
      action: { kind: "set_field", field: "total_amount", value: reconciliation.computed_total },
    });
  }

  suggestions.sort((a, b) => {
    if (a.resolves_math !== b.resolves_math) return a.resolves_math ? -1 : 1;
    if (a.confidence !== b.confidence) return a.confidence === "high" ? -1 : 1;
    return 0;
  });

  return suggestions.slice(0, 4);
}

export function reviewReceiptExtraction(
  ext: ReviewableExtraction,
  opts: ReviewReceiptOptions = {},
): ReceiptReviewReport {
  const now = opts.now ?? new Date();
  const timeZone = opts.timeZone ?? "Asia/Jakarta";
  const humanVerified = Boolean(opts.humanVerified);
  const inferredHasExplicitDate =
    opts.hasExplicitDate ??
    (ext.extraction_notes ? !/Date missing|Year inferred/i.test(ext.extraction_notes) : undefined);
  const plausibilityOpts = {
    hasExplicitDate: inferredHasExplicitDate,
    meanOcrConfidence: opts.meanOcrConfidence,
  };

  const reconciliation = reconcileReceipt(ext, now, timeZone, plausibilityOpts);
  const plausibility = verifyExtractionPlausibility(ext, plausibilityOpts);
  const orphans = detectOrphanedPricedLines(opts.rawOcrText, ext, ext.currency);
  const itemReviews = reviewLineItems(ext, reconciliation, opts.rawOcrText, humanVerified, now, timeZone, plausibilityOpts);
  const suggestions = buildSuggestions(ext, reconciliation, orphans, itemReviews, now, timeZone, plausibilityOpts);

  orphans.sort((a, b) => {
    if (a.matches_math_delta !== b.matches_math_delta) return a.matches_math_delta ? -1 : 1;
    return a.line_index - b.line_index;
  });
  const cappedOrphans = orphans.slice(0, 8);

  const cur = ext.currency.toUpperCase();
  const knownMerchant = matchKnownIndonesianMerchant(ext.merchant_name);
  const canceledBanner = detectCanceledOrderBanner(opts.rawOcrText);
  const rootCauseTags: string[] = [];
  if (canceledBanner) rootCauseTags.push("canceled_order_banner");

  // 1. Merchant check
  const merchantNoise = plausibility.issues.find((msg) => msg.startsWith("Merchant name looks noisy"));
  const merchantMissing = !ext.merchant_name.trim() || ext.merchant_name.trim().toLowerCase() === "unknown merchant";
  const merchantCheck: ReviewCheck =
    merchantMissing && humanVerified
      ? {
          key: "merchant",
          label: "Merchant",
          status: "pass",
          detail: "Marked as unknown merchant. Edit anytime if you remember.",
        }
      : merchantMissing
        ? {
            key: "merchant",
            label: "Merchant",
            status: "fail",
            detail: "Merchant name is missing. Enter the name or mark it unknown.",
          }
        : isSuspiciousMerchantName(ext.merchant_name)
          ? {
              key: "merchant",
              label: "Merchant",
              status: "fail",
              detail: merchantNoise ?? `Merchant name looks invalid ("${ext.merchant_name}"). Enter the store name or mark it unknown.`,
            }
        : merchantNoise
          ? { key: "merchant", label: "Merchant", status: "warn", detail: merchantNoise }
          : {
              key: "merchant",
              label: "Merchant",
              status: "pass",
              detail: knownMerchant ? `Recognized merchant (${knownMerchant}).` : `Found "${ext.merchant_name}".`,
            };
  if (merchantCheck.status !== "pass") rootCauseTags.push("merchant_noise");

  // 2. Date check
  const suspiciousDate = reconciliation.issues.find((msg) => msg.startsWith("Suspicious receipt date"));
  const dateCheck: ReviewCheck = suspiciousDate
    ? { key: "date", label: "Date", status: "fail", detail: suspiciousDate }
    : inferredHasExplicitDate === false
      ? { key: "date", label: "Date", status: "warn", detail: `Date (${ext.purchase_local_date}) was inferred. Please confirm.` }
      : { key: "date", label: "Date", status: "pass", detail: `Date: ${ext.purchase_local_date}.` };
  if (dateCheck.status !== "pass") rootCauseTags.push("missing_or_inferred_date");

  // 3. Currency check
  const validIso = /^[A-Z]{3}$/.test(cur);
  const unsupportedCurrency = validIso && !isSupportedCurrency(cur) ? cur : null;
  const currencyImplausible = plausibility.issues.find((msg) => msg.startsWith("Implausibly") || msg.includes("plausibility ceiling"));
  const currencyCheck: ReviewCheck = !validIso
    ? { key: "currency", label: "Currency", status: "fail", detail: `Invalid currency code "${ext.currency}".` }
    : unsupportedCurrency
      ? { key: "currency", label: "Currency", status: "fail", detail: `Detected ${cur}. Only IDR and USD are supported right now.` }
      : currencyImplausible
        ? { key: "currency", label: "Currency", status: "warn", detail: currencyImplausible }
        : {
            key: "currency",
            label: "Currency",
            status: "pass",
            detail: `${cur} amounts look normal.`,
          };
  if (unsupportedCurrency) rootCauseTags.push("unsupported_currency");
  else if (!validIso || currencyImplausible) rootCauseTags.push("currency_implausible");

  // 4. Items check
  const corruptItems = reconciliation.issues.some((msg) => msg.includes("corrupted summary labels"));
  const implausibleItems = plausibility.issues.some((msg) => msg.includes("lexically plausible food item"));
  const failedItems = itemReviews.filter((ir) => ir.status === "fail");
  const warnedItems = itemReviews.filter((ir) => ir.status === "warn");
  const itemsCheck: ReviewCheck =
    ext.items.length === 0
      ? { key: "items", label: "Line items", status: "fail", detail: "No items found." }
      : corruptItems
        ? { key: "items", label: "Line items", status: "fail", detail: "Items look like summary labels." }
        : failedItems.length > 0
          ? {
              key: "items",
              label: "Line items",
              status: "fail",
              detail: `${failedItems.length} of ${ext.items.length} item${ext.items.length === 1 ? "" : "s"} flagged (${failedItems.slice(0, 2).map((f) => `"${f.raw_name}"`).join(", ")}).`,
            }
          : implausibleItems
            ? { key: "items", label: "Line items", status: "warn", detail: "Item names look unclear. Check against the photo." }
            : warnedItems.length > 0 && !humanVerified
              ? {
                  key: "items",
                  label: "Line items",
                  status: "warn",
                  detail: `${ext.items.length} found, ${warnedItems.length} to review (${warnedItems.slice(0, 2).map((w) => `"${w.raw_name}"`).join(", ")}).`,
                }
              : {
                  key: "items",
                  label: "Line items",
                  status: "pass",
                  detail: `${ext.items.length} item${ext.items.length === 1 ? "" : "s"} found${cappedOrphans.length > 0 ? ` (${cappedOrphans.length} unmatched line${cappedOrphans.length === 1 ? "" : "s"})` : ""}.`,
                };
  if (ext.items.length === 0) rootCauseTags.push("zero_items");
  else if (corruptItems) rootCauseTags.push("corrupt_items");
  else if (failedItems.length > 0) rootCauseTags.push("item_anomaly");
  else if (warnedItems.length > 0 && !humanVerified) rootCauseTags.push("item_review_warn");
  if (cappedOrphans.length > 0) rootCauseTags.push("orphaned_priced_line");
  if (cappedOrphans.some((o) => o.matches_math_delta)) rootCauseTags.push("orphaned_explains_delta");

  // 5. Math check
  const minorRounding = reconciliation.issues.some((msg) => msg.startsWith("Minor IDR rounding variance"));
  const mathCheck: ReviewCheck = reconciliation.arithmetic_verified
    ? minorRounding
      ? {
          key: "math",
          label: "Totals",
          status: "pass",
          detail: `Totals match within rounding (${formatCompactMoney(cur, reconciliation.total_delta)}).`,
        }
      : {
          key: "math",
          label: "Totals",
          status: "pass",
          detail: `Totals match (${formatCompactMoney(cur, ext.total_amount)})${ext.tax_inclusive ? " (tax included)" : ""}.`,
        }
    : {
        key: "math",
        label: "Totals",
        status: "fail",
        detail: `Off by ${formatCompactMoney(cur, reconciliation.total_delta)} (items ${formatCompactMoney(cur, reconciliation.items_sum)}, total ${formatCompactMoney(cur, ext.total_amount)}).`,
      };
  if (!reconciliation.arithmetic_verified) {
    rootCauseTags.push("math_delta");
    if (reconciliation.subtotal_delta > reconciliation.tolerance) {
      rootCauseTags.push("subtotal_mismatch");
    }
  }

  // 6. OCR quality check
  const meanConf = opts.meanOcrConfidence;
  const effectiveConf = clamp01(meanConf ?? ext.overall_confidence);
  const ocrPct = Math.round(effectiveConf * 100);
  const ocrCheck: ReviewCheck =
    meanConf !== undefined && meanConf < 0.72
      ? { key: "ocr_quality", label: "Read quality", status: "warn", detail: `Low scan confidence (${ocrPct}%). Double-check against the photo.` }
      : ext.overall_confidence < 0.72
        ? { key: "ocr_quality", label: "Read quality", status: "warn", detail: `Low scan confidence (${Math.round(ext.overall_confidence * 100)}%). Double-check against the photo.` }
        : {
            key: "ocr_quality",
            label: "Read quality",
            status: "pass",
            detail:
              meanConf !== undefined
                ? `${ocrPct}% scan confidence.`
                : `${Math.round(ext.overall_confidence * 100)}% scan confidence.`,
          };
  if (ocrCheck.status !== "pass") rootCauseTags.push("low_ocr_conf");

  const checks: ReviewCheck[] = [merchantCheck, dateCheck, currencyCheck, itemsCheck, mathCheck, ocrCheck];
  const failCount = checks.filter((c) => c.status === "fail").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;

  let trustScore: number;
  let grade: ReviewGrade;
  let needsAttention: boolean;

  if (humanVerified && mathCheck.status !== "fail" && itemsCheck.status !== "fail") {
    trustScore = 1;
    grade = "A";
    needsAttention = false;
  } else {
    trustScore = clamp01(effectiveConf - 0.24 * failCount - 0.1 * warnCount);
    if (mathCheck.status === "fail") trustScore = Math.min(trustScore, 0.64);
    if (itemsCheck.status === "fail") trustScore = Math.min(trustScore, 0.44);
    if (canceledBanner && !humanVerified) trustScore = Math.min(trustScore, 0.55);
    trustScore = round2(trustScore);

    if (trustScore >= 0.9 && failCount === 0 && warnCount === 0) grade = "A";
    else if (trustScore >= 0.8 && failCount === 0) grade = "B";
    else if (trustScore >= 0.65) grade = "C";
    else if (trustScore >= 0.45) grade = "D";
    else grade = "F";

    if (canceledBanner && !humanVerified && (grade === "A" || grade === "B" || grade === "C")) {
      grade = "D";
    }

    needsAttention =
      failCount > 0 ||
      Boolean(canceledBanner && !humanVerified) ||
      grade === "D" ||
      grade === "F" ||
      (!humanVerified && grade === "C");
  }

  let summary = humanVerified && !needsAttention
    ? "Verified and balanced."
    : failCount === 0 && warnCount === 0
      ? "All checks passed."
      : `${failCount} issue${failCount === 1 ? "" : "s"}, ${warnCount} warning${warnCount === 1 ? "" : "s"}${cappedOrphans.length > 0 ? `, ${cappedOrphans.length} unmatched line${cappedOrphans.length === 1 ? "" : "s"}` : ""}${suggestions.length > 0 ? ` (${suggestions.length} suggested fix${suggestions.length === 1 ? "" : "es"})` : ""}.`;
  if (unsupportedCurrency) {
    summary += " Only IDR and USD are supported right now.";
  }
  if (canceledBanner) {
    summary += ` Canceled order banner detected ("${canceledBanner}").`;
  }

  return {
    grade,
    trust_score: trustScore,
    needs_attention: needsAttention,
    human_verified: humanVerified,
    canceled_banner: canceledBanner,
    unsupported_currency: unsupportedCurrency,
    summary,
    checks,
    item_reviews: itemReviews,
    math_summary: {
      items_sum: reconciliation.items_sum,
      computed_total: reconciliation.computed_total,
      total_amount: ext.total_amount,
      subtotal_delta: reconciliation.subtotal_delta,
      total_delta: reconciliation.total_delta,
      tolerance: reconciliation.tolerance,
      tax_inclusive: Boolean(ext.tax_inclusive),
      balanced: reconciliation.arithmetic_verified,
    },
    orphaned_priced_lines: cappedOrphans,
    suggestions,
    root_cause_tags: [...new Set(rootCauseTags)],
  };
}

export interface StoredAuditMetadata {
  rawOcrText: string | null;
  meanOcrConfidence?: number;
  cleansingMode?: string;
  taxInclusive: boolean;
  extractionNotes: string | null;
}

export function extractStoredAuditMetadata(rawExtractionJson: unknown): StoredAuditMetadata {
  const raw =
    rawExtractionJson && typeof rawExtractionJson === "object"
      ? (rawExtractionJson as Record<string, unknown>)
      : null;
  const audit =
    raw && raw._audit && typeof raw._audit === "object"
      ? (raw._audit as Record<string, unknown>)
      : null;
  const cleansing =
    audit && audit.cleansing && typeof audit.cleansing === "object"
      ? (audit.cleansing as Record<string, unknown>)
      : null;

  return {
    rawOcrText: typeof audit?.raw_ocr_text === "string" ? audit.raw_ocr_text : null,
    meanOcrConfidence: typeof audit?.mean_ocr_confidence === "number" ? audit.mean_ocr_confidence : undefined,
    cleansingMode: typeof cleansing?.mode === "string" ? cleansing.mode : undefined,
    taxInclusive: Boolean(raw?.tax_inclusive),
    extractionNotes: typeof raw?.extraction_notes === "string" ? raw.extraction_notes : null,
  };
}

export function reviewStoredReceipt(detail: ReceiptWithItems, now: Date = new Date()): ReceiptReviewReport {
  const meta = extractStoredAuditMetadata(detail.raw_extraction_json);
  const ext: ReviewableExtraction = {
    merchant_name: detail.merchant_name,
    purchase_local_date: detail.purchase_local_date,
    currency: detail.currency,
    subtotal: detail.subtotal,
    discount_amount: detail.discount_amount,
    delivery_fee: detail.delivery_fee,
    service_fee: detail.service_fee,
    tax_amount: detail.tax_amount,
    tax_inclusive: detail.tax_inclusive ?? meta.taxInclusive,
    tip_amount: detail.tip_amount,
    total_amount: detail.total_amount,
    items: detail.items.map((item) => ({
      raw_name: item.raw_name,
      canonical_name: item.canonical_name,
      category: item.category,
      food_tags: item.food_tags,
      quantity: item.quantity,
      unit_price: item.unit_price,
      line_total: item.line_total,
      modifiers: item.modifiers,
      confidence: item.confidence,
    })),
    overall_confidence: detail.confidence_score ?? (detail.edited_by_user ? 1 : 0.7),
    extraction_notes: detail.extraction_notes ?? meta.extractionNotes,
  };

  return reviewReceiptExtraction(ext, {
    rawOcrText: meta.rawOcrText,
    meanOcrConfidence: meta.meanOcrConfidence,
    cleansingMode: meta.cleansingMode,
    humanVerified: detail.edited_by_user,
    now,
    timeZone: detail.receipt_timezone,
  });
}
