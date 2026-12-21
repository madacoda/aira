import { z } from "zod";
import { isSupportedCurrency, type SupportedCurrency } from "../currencies";
import { isValidCalendarDate } from "../dates/resolve";
import type { ReceiptItemExtraction } from "../ports";
export { enrichFoodItem } from "./food-taxonomy";

const MAX_MONEY_AMOUNT = 999_999_999_999; // Fits PostgreSQL NUMERIC(14,2)
const MAX_QUANTITY = 9_999_999; // Fits PostgreSQL NUMERIC(10,3)
const VALID_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

export const SafeDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number);
    return isValidCalendarDate(y!, m!, d!);
  }, "Invalid calendar date");

const SafeMoneySchema = z.number().finite().nonnegative().max(MAX_MONEY_AMOUNT);

export const FoodCategorySchema = z.enum([
  "entree",
  "side",
  "beverage",
  "dessert",
  "snack",
  "combo",
  "grocery",
  "condiment",
  "other",
  "non_food",
]);

export const SupportedCurrencySchema = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .refine((v): v is SupportedCurrency => isSupportedCurrency(v), "Only IDR and USD are supported right now.");

export const ReceiptPlatformSchema = z.enum([
  "grabfood",
  "gofood",
  "shopeefood",
  "ubereats",
  "doordash",
  "merchant_app",
  "ewallet",
  "pos_thermal",
  "email_pdf",
  "other",
]);

export const ReceiptItemExtractionSchema = z.object({
  raw_name: z.string().min(1).describe("Exact line item text printed on the receipt (do NOT translate)"),
  canonical_name: z.string().min(1).describe("Normalized generic food name, e.g., 'hamburger', 'duck', 'fried chicken'"),
  category: FoodCategorySchema,
  food_tags: z.array(z.string()).default([]).describe("Bilingual EN+ID synonyms & descriptors"),
  quantity: z.number().finite().positive().max(MAX_QUANTITY),
  unit_price: SafeMoneySchema,
  line_total: SafeMoneySchema,
  modifiers: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1),
  is_food: z.boolean().nullable().optional().describe("False when this specific line is clearly a non-food product (e.g. soap, toothpaste, phone credit)"),
});

export const ReceiptExtractionSchema = z.object({
  is_food_receipt: z.boolean().describe("False if non-food, unreadable, meme, or not a food receipt/invoice"),
  rejection_reason: z.string().nullable().describe("Required if is_food_receipt is false"),
  doc_type: z.string().nullable().optional().describe("Optional document type such as food_receipt, grocery_mixed, automotive, pharmacy, transport, fuel, retail_fashion, electronics, telco_credit, utility, household, stationery, hardware, healthcare, entertainment, logistics, personal_care, parking_toll, hotel, transfer_proof"),
  merchant_name: z.string(),
  platform: ReceiptPlatformSchema.default("other"),
  order_reference: z.string().nullable().default(null),
  purchase_local_date: SafeDateSchema,
  purchase_local_time: z.string().regex(VALID_TIME_RE, "Expected HH:MM or HH:MM:SS 24h time").nullable().default(null),
  currency: z.string().length(3).transform((v) => v.toUpperCase()),
  subtotal: SafeMoneySchema,
  discount_amount: SafeMoneySchema.default(0),
  delivery_fee: SafeMoneySchema.default(0),
  service_fee: SafeMoneySchema.default(0),
  tax_amount: SafeMoneySchema.default(0),
  tax_inclusive: z.boolean().default(false).describe("True when tax (PB1/PPN) is already included in subtotal/prices"),
  tip_amount: SafeMoneySchema.default(0),
  total_amount: SafeMoneySchema,
  payment_method: z.string().nullable().default(null),
  items: z.array(ReceiptItemExtractionSchema),
  overall_confidence: z.number().min(0).max(1),
  extraction_notes: z.string().nullable().default(null),
});

export const VerificationPatchSchema = z
  .object({
    merchant_name: z.string().trim().default(""),
    merchant_unknown: z.boolean().default(false),
    platform: ReceiptPlatformSchema.default("other"),
    purchase_local_date: SafeDateSchema,
    purchase_local_time: z.string().regex(VALID_TIME_RE, "Expected HH:MM or HH:MM:SS 24h time").nullable().default(null),
    currency: SupportedCurrencySchema,
    subtotal: SafeMoneySchema,
    discount_amount: SafeMoneySchema.default(0),
    delivery_fee: SafeMoneySchema.default(0),
    service_fee: SafeMoneySchema.default(0),
    tax_amount: SafeMoneySchema.default(0),
    tax_inclusive: z.boolean().optional(),
    tip_amount: SafeMoneySchema.default(0),
    total_amount: SafeMoneySchema,
    payment_method: z.string().nullable().default(null),
    items: z.array(ReceiptItemExtractionSchema).min(1),
    approve: z.boolean().default(true),
    strict_math: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (!data.merchant_unknown && data.merchant_name.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["merchant_name"],
        message: "Merchant name is required unless marked unknown.",
      });
    }
  })
  .transform((data) => ({
    ...data,
    merchant_name: data.merchant_unknown ? "" : data.merchant_name,
  }));

export function normalizeMerchantName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildItemSearchText(
  _merchantName: string,
  item: Pick<ReceiptItemExtraction, "raw_name" | "canonical_name" | "food_tags" | "modifiers">,
): string {
  // Item-only indexing prevents merchant names (e.g. "Fore Coffee", "Burger King") from polluting item semantics ("Milo" != coffee).
  return [item.raw_name, item.canonical_name, ...item.food_tags, ...item.modifiers]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Locale-aware money parser:
 * - "Rp 45.000" -> 45000 (IDR dot thousands)
 * - "49 .000" / "48, 000" -> 49000 / 48000 (OCR spaces around separators)
 * - "Rp42.500*" / "13,900-" -> 42500 / 13900 (modified-order asterisk & Indomaret trailing dash)
 * - "Rp 45.000,50" -> 45000.5
 * - "$12.50" -> 12.5
 * - "S$1,250.90" -> 1250.9
 * - "9360091800205114285" (QRIS PAN / barcode >=11 digits) -> NaN
 */
export function parseLocaleMoney(raw: string, currencyHint?: string): number {
  const normalized = raw
    .replace(/^[·•+]+\s*/, "")
    .replace(/\*+$/, "")
    .replace(/-+$/, "")
    .replace(/(\d)\s*([.,])\s+(\d{3})\b/g, "$1$2$3")
    .replace(/(\d)\s+([.,])\s*(\d{3})\b/g, "$1$2$3")
    .replace(/[’']/g, ",")
    .trim();

  const baseStripped = normalized.replace(/(?:IDR|USD|CAD|SGD|EUR|GBP|MYR|JPY|KRW|VND|CHF|INR|RM\.?|Rp\.?|Rb\.?|R[sp]\.?|S\$|C\$|\$|€|£)/gi, "");
  const isIdr = currencyHint?.toUpperCase() === "IDR";
  let cleaned = (isIdr ? baseStripped.replace(/\b(?:Ro|Re|Ao|Ap|8p|Bp)\.?(?=\s*[\d.,])/gi, "") : baseStripped)
    .replace(/[\s*]+/g, "")
    .trim();
  if (!cleaned) return Number.NaN;
  if (/^\.\d{1,2}$/.test(cleaned)) cleaned = `0${cleaned}`;

  // Reject barcodes, order IDs, phone numbers, and 19-digit QRIS PANs
  if (/^\d{11,}$/.test(cleaned)) return Number.NaN;

  const zeroDecimal = currencyHint ? ["IDR", "JPY", "KRW", "VND"].includes(currencyHint.toUpperCase()) : false;
  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");

  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(",");
    const lastDot = cleaned.lastIndexOf(".");
    if (lastComma > lastDot) {
      const n = Number(cleaned.replaceAll(".", "").replace(",", "."));
      return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
    }
    const n = Number(cleaned.replaceAll(",", ""));
    return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
  }

  if (hasDot && !hasComma) {
    const parts = cleaned.split(".");
    if (parts.length > 2) {
      const n = Number(parts.join(""));
      return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
    }
    if (parts[1]!.length === 3 && (zeroDecimal || /Rp|IDR/i.test(raw) || Number(parts[0]) >= 1)) {
      const n = Number(parts.join(""));
      return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
    }
    const n = Number(cleaned);
    return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
  }

  if (hasComma && !hasDot) {
    const parts = cleaned.split(",");
    if (parts.length > 2) {
      const n = Number(parts.join(""));
      return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
    }
    if (parts[1]!.length === 3) {
      const n = Number(parts.join(""));
      return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
    }
    const n = Number(cleaned.replace(",", "."));
    return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
  }

  const n = Number(cleaned);
  return n <= MAX_MONEY_AMOUNT ? n : Number.NaN;
}

export interface ExtractedAmount {
  amount: number;
  isNegative: boolean;
  prefixText: string;
  rawToken: string;
}

export function extractAmount(line: string, currency: string): ExtractedAmount | null {
  const isIdr = currency.toUpperCase() === "IDR";
  let norm = line
    .replace(/([A-Za-z0-9]{4,})([-−])\s+(Rp\.?|IDR|RM\.?|S\$|C\$|\$|€|£)\s*(?=\d)/gi, "$1 $2 $3 ")
    .replace(/(\d)\s*([.,])\s+(\d{3})\b/g, "$1$2$3")
    .replace(/(\d)\s+([.,])\s*(\d{3})\b/g, "$1$2$3")
    .replace(/(^|\s)\.(?=\d{1,3}[.,]\d{3}\b)/g, "$1")
    .replace(/[·•]\s*(?=(?:Rp\.?|RM\.?|\$)?\d)/g, " ")
    .replace(/[’']/g, ",")
    .trim();
  if (isIdr && !/:/.test(norm) && !/\d{1,2}\s+[a-z]+\s+\d{4}/i.test(norm)) {
    norm = norm.replace(/(^|\s)(\d{2,3})\s+(\d{3})$/, "$1$2$3");
  }
  const prefixPattern = isIdr
    ? `(?:IDR|USD|CAD|SGD|EUR|GBP|MYR|CHF|INR|RM\\.?|Rp\\.?|Rb\\.?|Ro\\.?|Re\\.?|Ao\\.?|Ap\\.?|8p\\.?|Bp\\.?|S\\$|C\\$|\\$|€|£)`
    : `(?:IDR|USD|CAD|SGD|EUR|GBP|MYR|CHF|INR|RM\\.?|Rp\\.?|S\\$|C\\$|\\$|€|£)`;

  // Require start/whitespace/open-paren/colon/equals boundary so "mira\18" and "519-886-7370" never match
  const re = new RegExp(
    `(?:^|[\\s(:=])(\\(?\\s*[+\\-−]?\\s*(?:${prefixPattern}\\s*)?(?:\\d[\\d.,]*|\\.\\d{2})\\*?[-]?\\s*\\)?)(?:\\s+[^0-9]{1,8})?$`,
    "i",
  );
  const m = re.exec(norm);
  if (!m) return null;

  const rawToken = m[1]!;
  const tokenStart = norm.indexOf(rawToken, m.index);
  const tokenEnd = tokenStart + rawToken.length;
  if (norm[tokenEnd] === "%") return null;
  if (/^\d/.test(rawToken) && tokenStart > 0 && norm[tokenStart - 1] === ":") return null;
  // Reject trailing hyphenated phone number tokens like "519-886-7370"
  if (tokenStart > 0 && norm[tokenStart - 1] === "-" && /\d-$/.test(norm.slice(0, tokenStart))) return null;

  const trimmedTok = rawToken.trim();
  const isNegative =
    /^[-−]/.test(trimmedTok) ||
    /^\(\s*[-−]/.test(trimmedTok) ||
    (trimmedTok.startsWith("(") && trimmedTok.endsWith(")")) ||
    /^[-−]\s*(?:IDR|Rp|Rb)/i.test(trimmedTok);
  const unsignedToken = trimmedTok
    .replace(/[()−*]/g, "")
    .replace(/^[+-]+/, "")
    .replace(/-+$/, "")
    .trim();
  const parsed = parseLocaleMoney(unsignedToken, currency);
  if (!Number.isFinite(parsed) || parsed < 0) return null;

  const prefixText = norm.slice(0, tokenStart).trim();
  return { amount: parsed, isNegative, prefixText, rawToken: trimmedTok };
}
