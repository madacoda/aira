import { tool } from "ai";
import { z } from "zod";
import { classifyFoodEvidence } from "../cv/food-evidence";
import { ReceiptPlatformSchema } from "../cv/schema";
import { resolveDateExpression } from "../dates/resolve";
import { logger } from "../logger";
import type { ClockPort, EmbeddingPort, FoodSearchResult, ReceiptQueryPort } from "../ports";

export interface ReceiptToolDeps {
  /** Compile-time READ-ONLY port: AI tools cannot mutate or delete receipts. */
  queries: ReceiptQueryPort;
  embedder: EmbeddingPort;
  clock: ClockPort;
  userId: string;
  defaultTimezone: string;
  maxCosineDistance?: number;
}

export function buildReceiptTools(deps: ReceiptToolDeps) {
  const maxCosDist = deps.maxCosineDistance ?? 0.48;

  const resolve_date_range = tool({
    description:
      'Deterministically resolve relative or partial date expressions (e.g., "yesterday", "today", "last 7 days", "20 June", "last month", or YYYY-MM-DD) in the user timezone.',
    inputSchema: z.object({
      expression: z.string().min(1),
      timezone: z.string().optional(),
    }),
    execute: async ({ expression, timezone }) => {
      const resolved = resolveDateExpression(expression, deps.clock.now(), timezone ?? deps.defaultTimezone);
      if (resolved.month && resolved.day) {
        const allDates = await deps.queries.findYearsWithMonthDay(deps.userId, resolved.month, resolved.day);
        resolved.other_years_with_data = allDates.filter((d) => d !== resolved.start_date);
      }
      return resolved;
    },
  });

  const get_food_purchases_by_date_range = tool({
    description:
      "Retrieve 100% of food receipts and line items purchased within an inclusive local calendar date range (max 90 days).",
    inputSchema: z.object({
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      include_unverified: z.boolean().default(false),
    }),
    execute: async ({ start_date, end_date, include_unverified }) => {
      const startMs = Date.parse(`${start_date}T00:00:00Z`);
      const endMs = Date.parse(`${end_date}T00:00:00Z`);
      if (endMs < startMs) {
        return { error: "end_date must be on or after start_date." };
      }
      if ((endMs - startMs) / 86_400_000 > 90) {
        return { error: "Date range exceeds maximum 90-day span." };
      }
      const res = await deps.queries.getPurchasesByDateRange(deps.userId, {
        start_date,
        end_date,
        include_unverified,
      });
      return {
        range: { start_date, end_date },
        count: res.count,
        pending_review_count: res.pending_review_count,
        receipts: res.receipts.map((r) => ({
          receipt_id: r.id,
          merchant_name: r.merchant_name,
          platform: r.platform,
          purchase_local_date: r.purchase_local_date,
          purchase_local_time: r.purchase_local_time,
          status: r.status,
          currency: r.currency,
          subtotal: r.subtotal,
          total_amount: r.total_amount,
          non_food_amount: r.non_food_amount ?? 0,
          doc_type: r.doc_type ?? null,
          // "food" | "unsure" | "not_food": say so instead of calling unsure/not-food lines a meal.
          // Stored at upload; rows saved before migration 0005 are graded on read until the backfill runs.
          food_evidence: r.food_evidence ?? classifyFoodEvidence(r.merchant_name, r.items),
          // Exclude known non-food lines (soap, toothpaste) from meal lists so chat never calls them food.
          items: r.items
            .filter((i) => i.category !== "non_food")
            .map((i) => ({
              raw_name: i.raw_name,
              canonical_name: i.canonical_name,
              quantity: i.quantity,
              line_total: i.line_total,
              category: i.category,
            })),
        })),
      };
    },
  });

  const get_spending_summary = tool({
    description:
      "Compute exact PostgreSQL SUM/COUNT food expenses grouped ALWAYS by currency (never mixes currencies). Supports optional merchant, platform, and currency filters.",
    inputSchema: z.object({
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      group_by: z.enum(["none", "day", "merchant", "category", "platform"]).default("none"),
      merchant: z.string().optional(),
      platform: ReceiptPlatformSchema.optional(),
      currency: z.string().length(3).optional(),
    }),
    execute: async ({ start_date, end_date, group_by, merchant, platform, currency }) => {
      return deps.queries.getSpendingSummary(deps.userId, {
        start_date,
        end_date,
        group_by,
        merchant,
        platform,
        currency,
      });
    },
  });

  const list_receipts = tool({
    description:
      "List receipts filtered by status, merchant, platform, currency, or date range. Sort by newest receipt date, upload time, highest total, or lowest total.",
    inputSchema: z.object({
      status: z.enum(["pending", "processing", "needs_review", "verified", "failed"]).optional(),
      merchant: z.string().optional(),
      platform: ReceiptPlatformSchema.optional(),
      currency: z.string().length(3).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      sort: z.enum(["created_at", "purchase_date", "total_desc", "total_asc"]).default("purchase_date"),
      limit: z.number().int().min(1).max(50).default(15),
    }),
    execute: async ({ status, merchant, platform, currency, from, to, sort, limit }) => {
      const res = await deps.queries.listReceipts(deps.userId, {
        status,
        merchant,
        platform,
        currency,
        from,
        to,
        sort,
        limit,
      });
      return {
        total: res.total,
        items: res.items.map((r) => ({
          receipt_id: r.id,
          merchant_name: r.merchant_name,
          platform: r.platform,
          purchase_local_date: r.purchase_local_date,
          purchase_local_time: r.purchase_local_time,
          status: r.status,
          currency: r.currency,
          total_amount: r.total_amount,
          non_food_amount: r.non_food_amount ?? 0,
          arithmetic_verified: r.arithmetic_verified,
          extraction_notes: r.extraction_notes,
          food_evidence: r.food_evidence ?? null,
        })),
      };
    },
  });

  const search_food_purchases = tool({
    description:
      'Hybrid semantic + lexical + fuzzy search for food items across merchants (e.g., "hamburger" finds "Big Mac", "Double Cheeseburger", "Whopper Jr."). Respects inclusive date filters and blocks irrelevant false positives.',
    inputSchema: z.object({
      query: z.string().min(1),
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      limit: z.number().int().min(1).max(25).default(15),
    }),
    execute: async ({ query, start_date, end_date, limit }): Promise<FoodSearchResult> => {
      let queryEmbedding: number[] | null = null;
      let embeddingModel: string | null = null;
      try {
        const [vec] = await deps.embedder.embed([query]);
        if (vec && vec.length === 768) {
          queryEmbedding = vec;
          embeddingModel = deps.embedder.modelName;
        }
      } catch (err) {
        logger.warn("Query embedding failed; degrading to lexical_fallback", {
          query,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return deps.queries.searchFoodPurchases(deps.userId, {
        query,
        start_date,
        end_date,
        limit,
        queryEmbedding,
        embeddingModel,
        maxCosineDistance: maxCosDist,
      });
    },
  });

  const get_receipt_detail = tool({
    description: "Fetch full details, line items, and insight summary for a specific receipt UUID.",
    inputSchema: z.object({
      receipt_id: z.string().uuid(),
    }),
    execute: async ({ receipt_id }) => {
      const rec = await deps.queries.getReceiptDetail(deps.userId, receipt_id);
      if (!rec) return { error: "Receipt not found." };
      return {
        receipt_id: rec.id,
        merchant_name: rec.merchant_name,
        platform: rec.platform,
        purchase_local_date: rec.purchase_local_date,
        purchase_local_time: rec.purchase_local_time,
        currency: rec.currency,
        subtotal: rec.subtotal,
        discount_amount: rec.discount_amount,
        delivery_fee: rec.delivery_fee,
        service_fee: rec.service_fee,
        tax_amount: rec.tax_amount,
        tip_amount: rec.tip_amount,
        total_amount: rec.total_amount,
        non_food_amount: rec.non_food_amount ?? 0,
        food_evidence: rec.food_evidence ?? null,
        doc_type: rec.doc_type ?? null,
        status: rec.status,
        edited_by_user: rec.edited_by_user,
        items: rec.items.map((i) => ({
          raw_name: i.raw_name,
          canonical_name: i.canonical_name,
          quantity: i.quantity,
          unit_price: i.unit_price,
          line_total: i.line_total,
          category: i.category,
        })),
        insight: rec.insight,
        file_url: `/api/receipts/${rec.id}/file`,
      };
    },
  });

  const get_spending_insights = tool({
    description:
      "Retrieve aggregated spending insights including top merchants, fee-to-food leakage %, meal-period split, and spend anomalies.",
    inputSchema: z.object({
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      currency: z.string().length(3).optional(),
    }),
    execute: async ({ start_date, end_date, currency }) => {
      return deps.queries.getSpendingInsights(deps.userId, { start_date, end_date, currency });
    },
  });

  return {
    resolve_date_range,
    get_food_purchases_by_date_range,
    get_spending_summary,
    list_receipts,
    search_food_purchases,
    get_receipt_detail,
    get_spending_insights,
  };
}
