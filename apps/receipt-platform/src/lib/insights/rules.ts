import { isMissingMerchant } from "../format";
import { formatPlatformLabel } from "../platforms";
import type { MealPeriod, ReceiptExtraction, ReceiptInsightRecord } from "../ports";

export interface InsightContext {
  receipt: Pick<
    ReceiptExtraction,
    | "merchant_name"
    | "purchase_local_date"
    | "purchase_local_time"
    | "currency"
    | "subtotal"
    | "discount_amount"
    | "delivery_fee"
    | "service_fee"
    | "tax_amount"
    | "tip_amount"
    | "total_amount"
    | "items"
  > & {
    platform?: ReceiptExtraction["platform"];
    tax_inclusive?: boolean;
  };
  trailing30dTotals: number[];
}

export interface InsightDraft {
  meal_period: MealPeriod;
  fee_to_food_ratio: number | null;
  discount_savings_pct: number | null;
  category_breakdown: Record<string, number>;
  is_spend_anomaly: boolean;
  anomaly_score: number | null;
  notes: string[];
}

/**
 * OCP InsightRule interface: add new insight rules to DEFAULT_INSIGHT_RULES without modifying computeReceiptInsight().
 */
export interface InsightRule {
  readonly id: string;
  apply(ctx: InsightContext, draft: InsightDraft): void;
}

export class MealPeriodRule implements InsightRule {
  readonly id = "meal_period";

  apply(ctx: InsightContext, draft: InsightDraft): void {
    const t = ctx.receipt.purchase_local_time;
    if (!t) {
      draft.meal_period = "unknown";
      return;
    }
    const hour = Number(t.split(":")[0]);
    if (Number.isNaN(hour)) {
      draft.meal_period = "unknown";
    } else if (hour >= 5 && hour < 11) {
      draft.meal_period = "breakfast";
    } else if (hour >= 11 && hour < 16) {
      draft.meal_period = "lunch";
    } else if (hour >= 16 && hour < 22) {
      draft.meal_period = "dinner";
    } else {
      draft.meal_period = "late_night_snack";
    }
  }
}

export class CategoryBreakdownRule implements InsightRule {
  readonly id = "category_breakdown";

  apply(ctx: InsightContext, draft: InsightDraft): void {
    const map: Record<string, number> = {};
    const items = ctx.receipt.items;
    const sumLines = items.reduce((acc, item) => acc + item.line_total, 0);

    if (items.length > 0 && sumLines === 0 && ctx.receipt.subtotal > 0) {
      // Zero-priced promo bundles (e.g. GrabFood McD bundle): distribute subtotal evenly across item categories
      const share = Math.round((ctx.receipt.subtotal / items.length) * 100) / 100;
      for (const item of items) {
        map[item.category] = Math.round(((map[item.category] ?? 0) + share) * 100) / 100;
      }
      draft.category_breakdown = map;
      return;
    }

    for (const item of items) {
      map[item.category] = Math.round(((map[item.category] ?? 0) + item.line_total) * 100) / 100;
    }
    draft.category_breakdown = map;
  }
}

export class FeeLeakageRule implements InsightRule {
  readonly id = "fee_leakage";

  apply(ctx: InsightContext, draft: InsightDraft): void {
    const addedTax = ctx.receipt.tax_inclusive ? 0 : ctx.receipt.tax_amount;
    const deliveryAndService = ctx.receipt.delivery_fee + ctx.receipt.service_fee + ctx.receipt.tip_amount;
    const overhead = deliveryAndService + addedTax;

    if (ctx.receipt.subtotal <= 0) {
      draft.fee_to_food_ratio = null;
      return;
    }
    const ratio = Math.min(99.9999, Math.max(0, Math.round((overhead / ctx.receipt.subtotal) * 10000) / 10000));
    draft.fee_to_food_ratio = ratio;

    if (ratio >= 0.15) {
      const label = addedTax > 0 ? "Fees and tax" : "Delivery and service fees";
      draft.notes.push(`${label} added ${(ratio * 100).toFixed(1)}% on top of food subtotal.`);
    } else if (ctx.receipt.tax_inclusive && ctx.receipt.tax_amount > 0) {
      draft.notes.push("Prices include tax.");
    }
  }
}

export class DiscountEfficiencyRule implements InsightRule {
  readonly id = "discount_efficiency";

  apply(ctx: InsightContext, draft: InsightDraft): void {
    if (ctx.receipt.subtotal <= 0 || ctx.receipt.discount_amount <= 0) {
      draft.discount_savings_pct = ctx.receipt.subtotal > 0 ? 0 : null;
      return;
    }
    const itemsSum = ctx.receipt.items.reduce((acc, i) => acc + i.line_total, 0);
    const base = Math.max(ctx.receipt.subtotal, itemsSum);
    const pct = Math.min(99.9999, Math.max(0, Math.round((ctx.receipt.discount_amount / base) * 10000) / 10000));
    draft.discount_savings_pct = pct;
    draft.notes.push(`Promos saved ${(pct * 100).toFixed(1)}% off subtotal.`);
  }
}

export class SpendAnomalyRule implements InsightRule {
  readonly id = "spend_anomaly";

  apply(ctx: InsightContext, draft: InsightDraft): void {
    const hist = ctx.trailing30dTotals;
    // Require at least 5 historical same-currency receipts to avoid noisy false alarms
    if (hist.length < 5) {
      draft.is_spend_anomaly = false;
      draft.anomaly_score = null;
      return;
    }
    const mean = hist.reduce((a, b) => a + b, 0) / hist.length;
    const variance = hist.reduce((acc, v) => acc + (v - mean) ** 2, 0) / hist.length;
    const std = Math.sqrt(variance);
    if (std === 0) {
      draft.is_spend_anomaly = ctx.receipt.total_amount > mean * 1.5;
      draft.anomaly_score = draft.is_spend_anomaly ? 3.0 : 0;
      return;
    }
    const z = (ctx.receipt.total_amount - mean) / std;
    draft.anomaly_score = Math.round(z * 100) / 100;
    draft.is_spend_anomaly = z >= 2.0;
    if (draft.is_spend_anomaly) {
      draft.notes.push(`Higher than usual for your 30-day ${ctx.receipt.currency} average.`);
    }
  }
}

export const DEFAULT_INSIGHT_RULES: readonly InsightRule[] = [
  new MealPeriodRule(),
  new CategoryBreakdownRule(),
  new FeeLeakageRule(),
  new DiscountEfficiencyRule(),
  new SpendAnomalyRule(),
];

export function computeReceiptInsight(
  ctx: InsightContext,
  rules: readonly InsightRule[] = DEFAULT_INSIGHT_RULES,
): Omit<ReceiptInsightRecord, "id" | "receipt_id" | "created_at"> {
  const draft: InsightDraft = {
    meal_period: "unknown",
    fee_to_food_ratio: null,
    discount_savings_pct: null,
    category_breakdown: {},
    is_spend_anomaly: false,
    anomaly_score: null,
    notes: [],
  };

  for (const rule of rules) {
    rule.apply(ctx, draft);
  }

  const periodLabel = draft.meal_period === "unknown" ? "food order" : draft.meal_period.replaceAll("_", " ");
  const plat = ctx.receipt.platform;
  const viaPart = plat && plat !== "pos_thermal" && plat !== "other" ? ` via ${formatPlatformLabel(plat)}` : "";
  const itemCount = ctx.receipt.items.length;
  const topCat = Object.entries(draft.category_breakdown).sort((a, b) => b[1] - a[1])[0]?.[0];
  const detailPart = itemCount > 0 ? `, ${itemCount} item${itemCount === 1 ? "" : "s"}${topCat ? ` (mostly ${topCat})` : ""}` : "";
  const displayMerchant = isMissingMerchant(ctx.receipt.merchant_name) ? "Unknown merchant" : ctx.receipt.merchant_name.trim();
  const headline = `${displayMerchant} ${periodLabel}${viaPart} (${ctx.receipt.currency} ${ctx.receipt.total_amount.toLocaleString("en-US")})${detailPart}.`;
  const summary_text = [headline, ...draft.notes].join(" ");

  return {
    meal_period: draft.meal_period,
    fee_to_food_ratio: draft.fee_to_food_ratio,
    discount_savings_pct: draft.discount_savings_pct,
    category_breakdown: draft.category_breakdown,
    is_spend_anomaly: draft.is_spend_anomaly,
    anomaly_score: draft.anomaly_score,
    summary_text,
  };
}
