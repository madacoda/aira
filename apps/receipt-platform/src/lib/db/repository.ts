import type { Pool, PoolClient } from "pg";
import type {
  CreatePendingReceiptInput,
  CurrencySpendingSummary,
  FoodCategory,
  FoodPurchaseMatch,
  FoodGateDecision,
  FoodGateStatsRow,
  RejectionReviewLabel,
  RejectionSampleInput,
  RejectionSampleRecord,
  FoodSearchResult,
  JobQueuePort,
  MealPeriod,
  ReceiptInsightRecord,
  ReceiptItemRecord,
  ReceiptJobRecord,
  ReceiptListFilter,
  ReceiptListResult,
  ReceiptMutationPort,
  ReceiptPlatform,
  ReceiptQueryPort,
  ReceiptRecord,
  ReceiptStatus,
  ReceiptWithItems,
  SaveExtractionInput,
  SpendingBreakdownRow,
  SpendingInsightsResult,
  SpendingSummaryResult,
  UserVerificationPatch,
} from "../ports";
import { addDaysToIsoDate } from "../dates/resolve";
import { getMerchantSearchPatterns } from "../cv/id-receipt-bank";
import { buildItemSearchText, normalizeMerchantName } from "../cv/schema";
import { ReceiptQuotaExceededError } from "./hardening-repository";

function toNum(v: unknown): number {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function toIsoDate(v: unknown): string {
  if (typeof v === "string") return v.slice(0, 10);
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  return String(v ?? "").slice(0, 10);
}

function toIsoTs(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? "");
}

function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0")).join(",")}]`;
}

/** Share of a receipt that is food spend (1 unless the food gate excluded non-food lines). */
const FOOD_SHARE_SQL = "(CASE WHEN r.total_amount > 0 THEN (r.total_amount - r.non_food_amount) / r.total_amount ELSE 1 END)";

function foodGateParams(g: FoodGateDecision | undefined): unknown[] {
  return g ? [g.tier, g.doc_type, g.reasons, g.version, g.non_food_amount] : [null, null, null, null, null];
}

function mapReceiptRow(r: Record<string, unknown>): ReceiptRecord {
  return {
    id: String(r.id),
    user_id: String(r.user_id),
    merchant_name: String(r.merchant_name),
    merchant_normalized: String(r.merchant_normalized),
    platform: String(r.platform) as ReceiptPlatform,
    order_reference: r.order_reference ? String(r.order_reference) : null,
    purchase_local_date: toIsoDate(r.purchase_local_date),
    purchase_local_time: r.purchase_local_time ? String(r.purchase_local_time) : null,
    purchased_at: r.purchased_at ? toIsoTs(r.purchased_at) : null,
    receipt_timezone: String(r.receipt_timezone),
    currency: String(r.currency).trim(),
    subtotal: toNum(r.subtotal),
    discount_amount: toNum(r.discount_amount),
    delivery_fee: toNum(r.delivery_fee),
    service_fee: toNum(r.service_fee),
    tax_amount: toNum(r.tax_amount),
    tax_inclusive: Boolean(r.tax_inclusive),
    tip_amount: toNum(r.tip_amount),
    total_amount: toNum(r.total_amount),
    payment_method: r.payment_method ? String(r.payment_method) : null,
    file_object_key: String(r.file_object_key),
    thumbnail_key: r.thumbnail_key ? String(r.thumbnail_key) : null,
    file_mime_type: String(r.file_mime_type),
    file_size_bytes: toNum(r.file_size_bytes),
    file_sha256: String(r.file_sha256).trim(),
    cv_provider: r.cv_provider ? String(r.cv_provider) : null,
    cv_model: r.cv_model ? String(r.cv_model) : null,
    confidence_score: r.confidence_score === null || r.confidence_score === undefined ? null : toNum(r.confidence_score),
    arithmetic_verified: Boolean(r.arithmetic_verified),
    edited_by_user: Boolean(r.edited_by_user),
    verified_at: r.verified_at ? toIsoTs(r.verified_at) : null,
    status: String(r.status) as ReceiptStatus,
    failure_reason: r.failure_reason ? String(r.failure_reason) : null,
    raw_extraction_json: r.raw_extraction_json ?? null,
    extraction_notes: r.extraction_notes ? String(r.extraction_notes) : null,
    food_evidence: r.food_evidence ? (String(r.food_evidence) as ReceiptRecord["food_evidence"]) : null,
    doc_type: r.doc_type ? String(r.doc_type) : null,
    non_food_amount: toNum(r.non_food_amount ?? 0),
    created_at: toIsoTs(r.created_at),
    updated_at: toIsoTs(r.updated_at),
    ...(r.uploaded_by_user_id !== undefined
      ? { uploaded_by_user_id: r.uploaded_by_user_id ? String(r.uploaded_by_user_id) : null }
      : {}),
    ...(r.uploaded_by_name !== undefined
      ? { uploaded_by_name: r.uploaded_by_name ? String(r.uploaded_by_name) : null }
      : {}),
    ...(r.uploaded_by_email !== undefined
      ? { uploaded_by_email: r.uploaded_by_email ? String(r.uploaded_by_email) : null }
      : {}),
    ...(r.updated_by_user_id !== undefined
      ? { updated_by_user_id: r.updated_by_user_id ? String(r.updated_by_user_id) : null }
      : {}),
    ...(r.updated_by_name !== undefined
      ? { updated_by_name: r.updated_by_name ? String(r.updated_by_name) : null }
      : {}),
    ...(r.updated_by_email !== undefined
      ? { updated_by_email: r.updated_by_email ? String(r.updated_by_email) : null }
      : {}),
    ...(r.item_count !== undefined && r.item_count !== null ? { item_count: Number(r.item_count) } : {}),
  };
}

function mapItemRow(r: Record<string, unknown>): ReceiptItemRecord {
  return {
    id: String(r.id),
    receipt_id: String(r.receipt_id),
    user_id: String(r.user_id),
    purchase_local_date: toIsoDate(r.purchase_local_date),
    raw_name: String(r.raw_name),
    canonical_name: String(r.canonical_name),
    category: String(r.category) as FoodCategory,
    food_tags: Array.isArray(r.food_tags) ? r.food_tags.map(String) : [],
    quantity: toNum(r.quantity),
    unit_price: toNum(r.unit_price),
    line_total: toNum(r.line_total),
    modifiers: Array.isArray(r.modifiers) ? r.modifiers.map(String) : [],
    confidence: toNum(r.confidence),
    search_text: String(r.search_text),
    embedding_model: r.embedding_model ? String(r.embedding_model) : null,
    created_at: toIsoTs(r.created_at),
  };
}

function mapInsightRow(r: Record<string, unknown>): ReceiptInsightRecord {
  return {
    id: String(r.id),
    receipt_id: String(r.receipt_id),
    meal_period: (r.meal_period ? String(r.meal_period) : "unknown") as MealPeriod,
    fee_to_food_ratio: r.fee_to_food_ratio === null || r.fee_to_food_ratio === undefined ? null : toNum(r.fee_to_food_ratio),
    discount_savings_pct:
      r.discount_savings_pct === null || r.discount_savings_pct === undefined ? null : toNum(r.discount_savings_pct),
    category_breakdown: (r.category_breakdown ?? {}) as Record<string, number>,
    is_spend_anomaly: Boolean(r.is_spend_anomaly),
    anomaly_score: r.anomaly_score === null || r.anomaly_score === undefined ? null : toNum(r.anomaly_score),
    summary_text: String(r.summary_text),
    created_at: toIsoTs(r.created_at),
  };
}

function mapJobRow(r: Record<string, unknown>): ReceiptJobRecord {
  return {
    id: String(r.id),
    receipt_id: String(r.receipt_id),
    status: String(r.status) as ReceiptJobRecord["status"],
    attempts: toNum(r.attempts),
    max_attempts: toNum(r.max_attempts),
    next_run_at: toIsoTs(r.next_run_at),
    locked_at: r.locked_at ? toIsoTs(r.locked_at) : null,
    last_error: r.last_error ? String(r.last_error) : null,
    created_at: toIsoTs(r.created_at),
    updated_at: toIsoTs(r.updated_at),
  };
}

export class PgReceiptRepository implements ReceiptQueryPort, ReceiptMutationPort, JobQueuePort {
  constructor(private readonly pool: Pool) {}

  async ping(): Promise<boolean> {
    const res = await this.pool.query("SELECT 1 AS ok");
    return res.rowCount === 1;
  }

  async findBySha256(userId: string, sha256: string): Promise<ReceiptRecord | null> {
    const res = await this.pool.query(
      `SELECT r.*,
              u_up.name AS uploaded_by_name, u_up.email AS uploaded_by_email,
              u_ed.name AS updated_by_name, u_ed.email AS updated_by_email
       FROM receipts r
       LEFT JOIN users u_up ON u_up.id = r.uploaded_by_user_id
       LEFT JOIN users u_ed ON u_ed.id = r.updated_by_user_id
       WHERE r.user_id = $1 AND r.file_sha256 = $2 AND r.status <> 'failed' LIMIT 1`,
      [userId, sha256],
    );
    return res.rows[0] ? mapReceiptRow(res.rows[0]) : null;
  }

  async countAllReceipts(): Promise<number> {
    const res = await this.pool.query<{ cnt: number }>("SELECT COUNT(*)::int AS cnt FROM receipts");
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async listReceipts(
    userId: string,
    filter: ReceiptListFilter,
  ): Promise<ReceiptListResult> {
    const page = Math.max(1, filter.page ?? 1);
    const limit = Math.max(1, Math.min(100, filter.limit ?? 25));
    const offset = (page - 1) * limit;

    const baseClauses: string[] = ["r.user_id = $1"];
    const baseParams: unknown[] = [userId];

    if (filter.from) {
      baseParams.push(filter.from);
      baseClauses.push(`r.purchase_local_date >= $${baseParams.length}::date`);
    }
    if (filter.to) {
      baseParams.push(filter.to);
      baseClauses.push(`r.purchase_local_date <= $${baseParams.length}::date`);
    }
    if (filter.merchant) {
      const patterns = getMerchantSearchPatterns(filter.merchant);
      const wantsUnknown = /^(?:unknown(?:\s+merchant)?|missing(?:\s+merchant)?)$/i.test(filter.merchant.trim());
      if (patterns.length > 0) {
        baseParams.push(patterns);
        baseClauses.push(
          wantsUnknown
            ? `(r.merchant_normalized LIKE ANY($${baseParams.length}::text[]) OR r.merchant_normalized = '')`
            : `r.merchant_normalized LIKE ANY($${baseParams.length}::text[])`,
        );
      }
    }
    if (filter.platform) {
      baseParams.push(filter.platform);
      baseClauses.push(`r.platform = $${baseParams.length}`);
    }
    if (filter.currency) {
      baseParams.push(filter.currency.toUpperCase());
      baseClauses.push(`r.currency = $${baseParams.length}`);
      baseClauses.push(`r.status NOT IN ('pending', 'processing')`);
    }

    const clauses = [...baseClauses];
    const params = [...baseParams];
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`r.status = $${params.length}`);
    }

    const baseWhereSql = baseClauses.join(" AND ");
    const whereSql = clauses.join(" AND ");

    const dir =
      filter.sort === "total_asc" || (filter.sort !== "total_desc" && filter.sort_dir === "asc")
        ? "ASC"
        : "DESC";

    let orderBySql: string;
    switch (filter.sort) {
      case "created_at":
        orderBySql = `ORDER BY r.created_at ${dir}, r.id ${dir}`;
        break;
      case "merchant_name":
        orderBySql = `ORDER BY CASE WHEN r.merchant_normalized = '' THEN 1 ELSE 0 END ASC, r.merchant_normalized ${dir}, r.purchase_local_date DESC, r.id DESC`;
        break;
      case "total_amount":
      case "total_desc":
      case "total_asc":
        // Sort by food spend so excluded non-food lines on a mixed basket never distort meal rankings.
        orderBySql = `ORDER BY GREATEST(0, r.total_amount - r.non_food_amount) ${dir}, r.purchase_local_date DESC, r.id DESC`;
        break;
      case "status":
        orderBySql = `ORDER BY CASE r.status WHEN 'needs_review' THEN 1 WHEN 'failed' THEN 2 WHEN 'processing' THEN 3 WHEN 'pending' THEN 4 WHEN 'verified' THEN 5 ELSE 6 END ${dir}, r.created_at DESC, r.id DESC`;
        break;
      default:
        orderBySql = `ORDER BY r.purchase_local_date ${dir}, r.purchase_local_time ${dir} NULLS LAST, r.created_at ${dir}, r.id ${dir}`;
        break;
    }

    const [rowsRes, totalsRes, statusCountsRes] = await Promise.all([
      this.pool.query(
        `SELECT r.*,
                (SELECT COUNT(*)::int FROM receipt_items ri WHERE ri.receipt_id = r.id) AS item_count,
                u_up.name AS uploaded_by_name, u_up.email AS uploaded_by_email,
                u_ed.name AS updated_by_name, u_ed.email AS updated_by_email
         FROM receipts r
         LEFT JOIN users u_up ON u_up.id = r.uploaded_by_user_id
         LEFT JOIN users u_ed ON u_ed.id = r.updated_by_user_id
         WHERE ${whereSql} ${orderBySql}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      ),
      this.pool.query<{ currency: string; cnt: number; total_amount: string }>(
        `SELECT TRIM(r.currency) AS currency,
                COUNT(*)::int AS cnt,
                COALESCE(SUM(GREATEST(0, r.total_amount - r.non_food_amount)), 0)::numeric(14,2) AS total_amount
         FROM receipts r
         WHERE ${whereSql}
         GROUP BY TRIM(r.currency)
         ORDER BY cnt DESC, TRIM(r.currency) ASC`,
        params,
      ),
      this.pool.query<{ status: string; cnt: number }>(
        `SELECT r.status, COUNT(*)::int AS cnt
         FROM receipts r
         WHERE ${baseWhereSql}
         GROUP BY r.status`,
        baseParams,
      ),
    ]);

    const totals_by_currency = totalsRes.rows.map((row) => ({
      currency: String(row.currency).trim(),
      count: Number(row.cnt),
      total_amount: toNum(row.total_amount),
    }));
    const total = totals_by_currency.reduce((acc, row) => acc + row.count, 0);

    const status_counts = {
      all: 0,
      needs_review: 0,
      verified: 0,
      failed: 0,
      pending: 0,
      processing: 0,
    };
    for (const row of statusCountsRes.rows) {
      const cnt = Number(row.cnt);
      status_counts.all += cnt;
      if (row.status === "needs_review") status_counts.needs_review = cnt;
      else if (row.status === "verified") status_counts.verified = cnt;
      else if (row.status === "failed") status_counts.failed = cnt;
      else if (row.status === "pending") status_counts.pending = cnt;
      else if (row.status === "processing") status_counts.processing = cnt;
    }

    return {
      items: rowsRes.rows.map(mapReceiptRow),
      total,
      page,
      limit,
      status_counts,
      totals_by_currency,
    };
  }

  private async hydrateReceipts(userId: string, receiptRows: Record<string, unknown>[]): Promise<ReceiptWithItems[]> {
    if (receiptRows.length === 0) return [];
    const ids = receiptRows.map((r) => String(r.id));

    const [itemsRes, insightsRes, jobsRes] = await Promise.all([
      this.pool.query(
        `SELECT id, receipt_id, user_id, purchase_local_date, raw_name, canonical_name, category,
                food_tags, quantity, unit_price, line_total, modifiers, confidence, search_text,
                embedding_model, created_at
         FROM receipt_items WHERE user_id = $1 AND receipt_id = ANY($2::uuid[]) ORDER BY created_at ASC`,
        [userId, ids],
      ),
      this.pool.query("SELECT * FROM receipt_insights WHERE receipt_id = ANY($1::uuid[])", [ids]),
      this.pool.query(
        `SELECT DISTINCT ON (receipt_id) * FROM receipt_jobs
         WHERE receipt_id = ANY($1::uuid[]) ORDER BY receipt_id, created_at DESC`,
        [ids],
      ),
    ]);

    const itemsByReceipt = new Map<string, ReceiptItemRecord[]>();
    for (const row of itemsRes.rows) {
      const mapped = mapItemRow(row);
      const bucket = itemsByReceipt.get(mapped.receipt_id) ?? [];
      bucket.push(mapped);
      itemsByReceipt.set(mapped.receipt_id, bucket);
    }
    const insightsByReceipt = new Map<string, ReceiptInsightRecord>(
      insightsRes.rows.map((r) => {
        const mapped = mapInsightRow(r);
        return [mapped.receipt_id, mapped];
      }),
    );
    const jobsByReceipt = new Map<string, ReceiptJobRecord>(
      jobsRes.rows.map((r) => {
        const mapped = mapJobRow(r);
        return [mapped.receipt_id, mapped];
      }),
    );

    return receiptRows.map((row) => {
      const base = mapReceiptRow(row);
      return {
        ...base,
        items: itemsByReceipt.get(base.id) ?? [],
        insight: insightsByReceipt.get(base.id) ?? null,
        job: jobsByReceipt.get(base.id) ?? null,
      };
    });
  }

  async getReceiptDetail(userId: string, receiptId: string): Promise<ReceiptWithItems | null> {
    const res = await this.pool.query(
      `SELECT r.*,
              u_up.name AS uploaded_by_name, u_up.email AS uploaded_by_email,
              u_ed.name AS updated_by_name, u_ed.email AS updated_by_email
       FROM receipts r
       LEFT JOIN users u_up ON u_up.id = r.uploaded_by_user_id
       LEFT JOIN users u_ed ON u_ed.id = r.updated_by_user_id
       WHERE r.user_id = $1 AND r.id = $2 LIMIT 1`,
      [userId, receiptId],
    );
    if (!res.rows[0]) return null;
    const [hydrated] = await this.hydrateReceipts(userId, [res.rows[0]]);
    return hydrated ?? null;
  }

  async countPendingReview(userId: string, startDate?: string, endDate?: string): Promise<number> {
    const params: unknown[] = [userId];
    let sql = "SELECT COUNT(*)::int AS cnt FROM receipts WHERE user_id = $1 AND status IN ('pending','processing','needs_review')";
    if (startDate && endDate) {
      params.push(startDate, endDate);
      sql += " AND purchase_local_date BETWEEN $2::date AND $3::date";
    }
    const res = await this.pool.query<{ cnt: number }>(sql, params);
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async getPurchasesByDateRange(
    userId: string,
    input: { start_date: string; end_date: string; include_unverified?: boolean },
  ): Promise<{ count: number; pending_review_count: number; receipts: ReceiptWithItems[] }> {
    const statuses = input.include_unverified ? ["verified", "needs_review"] : ["verified"];
    const [rowsRes, pendingCount] = await Promise.all([
      this.pool.query(
        `SELECT * FROM receipts
         WHERE user_id = $1
           AND purchase_local_date BETWEEN $2::date AND $3::date
           AND status = ANY($4::text[])
         ORDER BY purchase_local_date ASC, purchase_local_time ASC NULLS LAST, created_at ASC`,
        [userId, input.start_date, input.end_date, statuses],
      ),
      this.countPendingReview(userId, input.start_date, input.end_date),
    ]);
    const hydrated = await this.hydrateReceipts(userId, rowsRes.rows);
    return {
      count: hydrated.length,
      pending_review_count: pendingCount,
      receipts: hydrated,
    };
  }

  async getSpendingSummary(
    userId: string,
    input: {
      start_date: string;
      end_date: string;
      group_by?: "none" | "day" | "merchant" | "category" | "platform";
      merchant?: string;
      platform?: ReceiptPlatform;
      currency?: string;
    },
  ): Promise<SpendingSummaryResult> {
    const groupBy = input.group_by ?? "none";
    const whereClauses: string[] = [
      "user_id = $1",
      "status = 'verified'",
      "purchase_local_date BETWEEN $2::date AND $3::date",
    ];
    const joinClauses: string[] = [
      "i.user_id = $1",
      "r.status = 'verified'",
      "i.purchase_local_date BETWEEN $2::date AND $3::date",
    ];
    const params: unknown[] = [userId, input.start_date, input.end_date];
    if (input.merchant) {
      const patterns = getMerchantSearchPatterns(input.merchant);
      if (patterns.length > 0) {
        params.push(patterns);
        whereClauses.push(`merchant_normalized LIKE ANY($${params.length}::text[])`);
        joinClauses.push(`r.merchant_normalized LIKE ANY($${params.length}::text[])`);
      }
    }
    if (input.platform) {
      params.push(input.platform);
      whereClauses.push(`platform = $${params.length}`);
      joinClauses.push(`r.platform = $${params.length}`);
    }
    if (input.currency) {
      params.push(input.currency.toUpperCase());
      whereClauses.push(`currency = $${params.length}`);
      joinClauses.push(`r.currency = $${params.length}`);
    }
    const whereSql = whereClauses.join(" AND ");
    const joinSql = joinClauses.join(" AND ");

    const [summaryRes, pendingCount] = await Promise.all([
      this.pool.query(
        `SELECT
           currency,
           COUNT(*)::int AS receipt_count,
           COALESCE(SUM(subtotal), 0)::numeric(14,2) AS food_subtotal,
           COALESCE(SUM(discount_amount), 0)::numeric(14,2) AS discounts,
           COALESCE(SUM(delivery_fee), 0)::numeric(14,2) AS delivery_fees,
           COALESCE(SUM(service_fee), 0)::numeric(14,2) AS service_fees,
           COALESCE(SUM(tax_amount), 0)::numeric(14,2) AS taxes,
           COALESCE(SUM(tip_amount), 0)::numeric(14,2) AS tips,
           COALESCE(SUM(total_amount - non_food_amount), 0)::numeric(14,2) AS grand_total,
           COALESCE(SUM(non_food_amount), 0)::numeric(14,2) AS non_food_excluded,
           COUNT(*) FILTER (WHERE food_evidence = 'unsure')::int AS unsure_count
         FROM receipts
         WHERE ${whereSql}
         GROUP BY currency
         ORDER BY currency ASC`,
        params,
      ),
      this.countPendingReview(userId, input.start_date, input.end_date),
    ]);

    const by_currency: CurrencySpendingSummary[] = summaryRes.rows.map((r) => ({
      currency: String(r.currency).trim(),
      receipt_count: toNum(r.receipt_count),
      food_subtotal: toNum(r.food_subtotal),
      discounts: toNum(r.discounts),
      delivery_fees: toNum(r.delivery_fees),
      service_fees: toNum(r.service_fees),
      taxes: toNum(r.taxes),
      tips: toNum(r.tips),
      grand_total: toNum(r.grand_total),
      non_food_excluded: toNum(r.non_food_excluded),
      unsure_count: toNum(r.unsure_count),
    }));

    let breakdown: SpendingBreakdownRow[] = [];
    if (groupBy === "day") {
      const bRes = await this.pool.query(
        `SELECT currency, purchase_local_date::text AS group_key, COUNT(*)::int AS receipt_count,
                COALESCE(SUM(subtotal), 0) AS food_subtotal, COALESCE(SUM(total_amount - non_food_amount), 0) AS grand_total
         FROM receipts
         WHERE ${whereSql}
         GROUP BY currency, purchase_local_date ORDER BY purchase_local_date ASC, currency ASC`,
        params,
      );
      breakdown = bRes.rows.map((r) => ({
        currency: String(r.currency).trim(),
        group_key: String(r.group_key),
        receipt_count: toNum(r.receipt_count),
        food_subtotal: toNum(r.food_subtotal),
        grand_total: toNum(r.grand_total),
      }));
    } else if (groupBy === "merchant") {
      const bRes = await this.pool.query(
        `SELECT currency, merchant_name AS group_key, COUNT(*)::int AS receipt_count,
                COALESCE(SUM(subtotal), 0) AS food_subtotal, COALESCE(SUM(total_amount - non_food_amount), 0) AS grand_total
         FROM receipts
         WHERE ${whereSql}
         GROUP BY currency, merchant_name ORDER BY grand_total DESC`,
        params,
      );
      breakdown = bRes.rows.map((r) => ({
        currency: String(r.currency).trim(),
        group_key: String(r.group_key),
        receipt_count: toNum(r.receipt_count),
        food_subtotal: toNum(r.food_subtotal),
        grand_total: toNum(r.grand_total),
      }));
    } else if (groupBy === "platform") {
      const bRes = await this.pool.query(
        `SELECT currency, platform AS group_key, COUNT(*)::int AS receipt_count,
                COALESCE(SUM(subtotal), 0) AS food_subtotal, COALESCE(SUM(total_amount - non_food_amount), 0) AS grand_total
         FROM receipts
         WHERE ${whereSql}
         GROUP BY currency, platform ORDER BY grand_total DESC`,
        params,
      );
      breakdown = bRes.rows.map((r) => ({
        currency: String(r.currency).trim(),
        group_key: String(r.group_key),
        receipt_count: toNum(r.receipt_count),
        food_subtotal: toNum(r.food_subtotal),
        grand_total: toNum(r.grand_total),
      }));
    } else if (groupBy === "category") {
      const bRes = await this.pool.query(
        `SELECT r.currency, i.category AS group_key, COUNT(DISTINCT r.id)::int AS receipt_count,
                COALESCE(SUM(i.line_total), 0) AS food_subtotal, COALESCE(SUM(i.line_total), 0) AS grand_total
         FROM receipt_items i
         JOIN receipts r ON r.id = i.receipt_id
         WHERE ${joinSql} AND i.category <> 'non_food'
         GROUP BY r.currency, i.category ORDER BY food_subtotal DESC`,
        params,
      );
      breakdown = bRes.rows.map((r) => ({
        currency: String(r.currency).trim(),
        group_key: String(r.group_key),
        receipt_count: toNum(r.receipt_count),
        food_subtotal: toNum(r.food_subtotal),
        grand_total: toNum(r.grand_total),
      }));
    }

    return {
      range: { start_date: input.start_date, end_date: input.end_date },
      pending_review_count: pendingCount,
      by_currency,
      breakdown,
    };
  }

  async searchFoodPurchases(
    userId: string,
    input: {
      query: string;
      start_date?: string;
      end_date?: string;
      limit?: number;
      queryEmbedding?: number[] | null;
      embeddingModel?: string | null;
      maxCosineDistance?: number;
    },
  ): Promise<FoodSearchResult> {
    const startDate = input.start_date ?? "2015-01-01";
    const endDate = input.end_date ?? "2099-12-31";
    const limit = Math.max(1, Math.min(25, input.limit ?? 15));
    const maxCosDist = input.maxCosineDistance ?? 0.48;
    const pendingCount = await this.countPendingReview(userId, startDate, endDate);

    const hasEmbedding = Boolean(input.queryEmbedding && input.queryEmbedding.length === 768 && input.embeddingModel);
    const client = await this.pool.connect();

    try {
      let rows: Record<string, unknown>[];
      if (hasEmbedding) {
        await client.query("BEGIN");
        await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");
        await client.query("SET LOCAL hnsw.ef_search = 100");
        const res = await client.query(
          `WITH params AS (
             SELECT
               $1::text AS uid,
               $2::date AS d_start,
               $3::date AS d_end,
               $4::text AS q_raw,
               (websearch_to_tsquery('simple', $4::text) || websearch_to_tsquery('english', $4::text)) AS q_tsv,
               $5::vector AS q_emb,
               $6::text AS emb_model,
               $7::float8 AS max_cos_dist
           ),
           vector_hits AS (
             SELECT i.id, (i.embedding <=> p.q_emb) AS cos_dist,
                    ROW_NUMBER() OVER (ORDER BY i.embedding <=> p.q_emb) AS rnk
             FROM receipt_items i
             JOIN receipts r ON r.id = i.receipt_id
             CROSS JOIN params p
             WHERE i.user_id = p.uid
               AND r.status = 'verified'
               AND i.category <> 'non_food'
               AND i.purchase_local_date BETWEEN p.d_start AND p.d_end
               AND i.embedding IS NOT NULL
               AND i.embedding_model = p.emb_model
               AND (i.embedding <=> p.q_emb) <= p.max_cos_dist
             ORDER BY i.embedding <=> p.q_emb
             LIMIT 25
           ),
           lexical_hits AS (
             SELECT i.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(i.search_tsv, p.q_tsv) DESC) AS rnk
             FROM receipt_items i
             JOIN receipts r ON r.id = i.receipt_id
             CROSS JOIN params p
             WHERE i.user_id = p.uid
               AND r.status = 'verified'
               AND i.category <> 'non_food'
               AND i.purchase_local_date BETWEEN p.d_start AND p.d_end
               AND i.search_tsv @@ p.q_tsv
             ORDER BY ts_rank_cd(i.search_tsv, p.q_tsv) DESC
             LIMIT 25
           ),
           fuzzy_hits AS (
             SELECT i.id, ROW_NUMBER() OVER (ORDER BY similarity(i.search_text, p.q_raw) DESC) AS rnk
             FROM receipt_items i
             JOIN receipts r ON r.id = i.receipt_id
             CROSS JOIN params p
             WHERE i.user_id = p.uid
               AND r.status = 'verified'
               AND i.category <> 'non_food'
               AND i.purchase_local_date BETWEEN p.d_start AND p.d_end
               AND i.search_text % p.q_raw
             ORDER BY similarity(i.search_text, p.q_raw) DESC
             LIMIT 25
           ),
           fused AS (
             SELECT
               COALESCE(v.id, l.id, f.id) AS item_id,
               v.cos_dist,
               ARRAY_REMOVE(ARRAY[
                 CASE WHEN v.id IS NOT NULL THEN 'semantic' END,
                 CASE WHEN l.id IS NOT NULL THEN 'lexical'  END,
                 CASE WHEN f.id IS NOT NULL THEN 'fuzzy'    END
               ], NULL) AS match_source,
               COALESCE(1.0 / (60 + v.rnk), 0.0) * 1.2 +
               COALESCE(1.0 / (60 + l.rnk), 0.0) * 1.0 +
               COALESCE(1.0 / (60 + f.rnk), 0.0) * 0.8 AS rrf_score
             FROM vector_hits v
             FULL OUTER JOIN lexical_hits l ON v.id = l.id
             FULL OUTER JOIN fuzzy_hits f ON COALESCE(v.id, l.id) = f.id
           )
           SELECT
             r.id AS receipt_id, r.merchant_name, r.platform, r.purchase_local_date, r.currency,
             i.raw_name, i.canonical_name, i.quantity, i.line_total,
             f.match_source, ROUND(f.cos_dist::numeric, 4) AS cosine_distance,
             ROUND(f.rrf_score::numeric, 5) AS rrf_score
           FROM fused f
           JOIN receipt_items i ON i.id = f.item_id
           JOIN receipts r      ON r.id = i.receipt_id
           ORDER BY f.rrf_score DESC
           LIMIT $8`,
          [userId, startDate, endDate, input.query, toVectorLiteral(input.queryEmbedding!), input.embeddingModel, maxCosDist, limit],
        );
        await client.query("COMMIT");
        rows = res.rows;
      } else {
        const res = await client.query(
          `WITH params AS (
             SELECT
               $1::text AS uid,
               $2::date AS d_start,
               $3::date AS d_end,
               $4::text AS q_raw,
               (websearch_to_tsquery('simple', $4::text) || websearch_to_tsquery('english', $4::text)) AS q_tsv
           ),
           lexical_hits AS (
             SELECT i.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(i.search_tsv, p.q_tsv) DESC) AS rnk
             FROM receipt_items i
             JOIN receipts r ON r.id = i.receipt_id
             CROSS JOIN params p
             WHERE i.user_id = p.uid
               AND r.status = 'verified'
               AND i.category <> 'non_food'
               AND i.purchase_local_date BETWEEN p.d_start AND p.d_end
               AND i.search_tsv @@ p.q_tsv
             ORDER BY ts_rank_cd(i.search_tsv, p.q_tsv) DESC
             LIMIT 25
           ),
           fuzzy_hits AS (
             SELECT i.id, ROW_NUMBER() OVER (ORDER BY similarity(i.search_text, p.q_raw) DESC) AS rnk
             FROM receipt_items i
             JOIN receipts r ON r.id = i.receipt_id
             CROSS JOIN params p
             WHERE i.user_id = p.uid
               AND r.status = 'verified'
               AND i.category <> 'non_food'
               AND i.purchase_local_date BETWEEN p.d_start AND p.d_end
               AND i.search_text % p.q_raw
             ORDER BY similarity(i.search_text, p.q_raw) DESC
             LIMIT 25
           ),
           fused AS (
             SELECT
               COALESCE(l.id, f.id) AS item_id,
               ARRAY_REMOVE(ARRAY[
                 CASE WHEN l.id IS NOT NULL THEN 'lexical' END,
                 CASE WHEN f.id IS NOT NULL THEN 'fuzzy'   END
               ], NULL) AS match_source,
               COALESCE(1.0 / (60 + l.rnk), 0.0) * 1.0 +
               COALESCE(1.0 / (60 + f.rnk), 0.0) * 0.8 AS rrf_score
             FROM lexical_hits l
             FULL OUTER JOIN fuzzy_hits f ON l.id = f.id
           )
           SELECT
             r.id AS receipt_id, r.merchant_name, r.platform, r.purchase_local_date, r.currency,
             i.raw_name, i.canonical_name, i.quantity, i.line_total,
             f.match_source, NULL::numeric AS cosine_distance,
             ROUND(f.rrf_score::numeric, 5) AS rrf_score
           FROM fused f
           JOIN receipt_items i ON i.id = f.item_id
           JOIN receipts r      ON r.id = i.receipt_id
           ORDER BY f.rrf_score DESC
           LIMIT $5`,
          [userId, startDate, endDate, input.query, limit],
        );
        rows = res.rows;
      }

      const matches: FoodPurchaseMatch[] = rows.map((r) => ({
        receipt_id: String(r.receipt_id),
        merchant_name: String(r.merchant_name),
        platform: String(r.platform) as ReceiptPlatform,
        purchase_local_date: toIsoDate(r.purchase_local_date),
        currency: String(r.currency).trim(),
        raw_name: String(r.raw_name),
        canonical_name: String(r.canonical_name),
        quantity: toNum(r.quantity),
        line_total: toNum(r.line_total),
        match_source: Array.isArray(r.match_source) ? r.match_source.map(String) : [],
        cosine_distance: r.cosine_distance === null || r.cosine_distance === undefined ? null : toNum(r.cosine_distance),
        rrf_score: toNum(r.rrf_score),
      }));

      return {
        search_mode: hasEmbedding ? "hybrid_rrf" : "lexical_fallback",
        pending_review_count: pendingCount,
        matches,
        unique_merchants: [...new Set(matches.map((m) => m.merchant_name))],
      };
    } catch (err) {
      if (hasEmbedding) await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async getSpendingInsights(
    userId: string,
    input: { start_date: string; end_date: string; currency?: string },
  ): Promise<SpendingInsightsResult> {
    const params: unknown[] = [userId, input.start_date, input.end_date];
    let currClause = "";
    if (input.currency) {
      params.push(input.currency.toUpperCase());
      currClause = ` AND r.currency = $${params.length}`;
    }

    const [merchantsRes, topItemsRes, feeRes, mealRes, dailyRes, catRes, anomRes, countRes, pendingCount] = await Promise.all([
      this.pool.query(
        `SELECT r.merchant_name, r.currency, COUNT(*)::int AS visits, SUM(r.total_amount - r.non_food_amount)::numeric(14,2) AS total_spent
         FROM receipts r
         WHERE r.user_id = $1 AND r.status = 'verified' AND r.merchant_normalized <> '' AND r.merchant_normalized <> 'unknown merchant' AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}
         GROUP BY r.merchant_name, r.currency ORDER BY total_spent DESC LIMIT 10`,
        params,
      ),
      this.pool.query(
        `SELECT
           LOWER(COALESCE(NULLIF(TRIM(i.canonical_name), ''), TRIM(i.raw_name))) AS dish_name,
           i.category,
           r.currency,
           COUNT(DISTINCT i.receipt_id)::int AS order_count,
           COALESCE(SUM(i.quantity), 0)::numeric(14,2) AS total_quantity,
           COALESCE(SUM(i.line_total), 0)::numeric(14,2) AS total_spent,
           (ARRAY_AGG(DISTINCT i.raw_name ORDER BY i.raw_name))[1:3] AS sample_items
         FROM receipt_items i
         JOIN receipts r ON r.id = i.receipt_id
         WHERE r.user_id = $1 AND r.status = 'verified' AND i.category <> 'non_food' AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}
         GROUP BY 1, i.category, r.currency
         ORDER BY order_count DESC, total_quantity DESC, total_spent DESC
         LIMIT 25`,
        params,
      ),
      this.pool.query(
        // Mixed baskets: scale each receipt by its food share so soap doesn't inflate the fee-to-food ratio.
        `SELECT r.currency,
                COALESCE(SUM(r.subtotal * ${FOOD_SHARE_SQL}), 0)::numeric(14,2) AS food_subtotal,
                COALESCE(SUM((
                  r.delivery_fee + r.service_fee + r.tip_amount +
                  CASE WHEN r.tax_inclusive THEN 0 ELSE r.tax_amount END
                ) * ${FOOD_SHARE_SQL}), 0)::numeric(14,2) AS total_fees
         FROM receipts r
         WHERE r.user_id = $1 AND r.status = 'verified' AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}
         GROUP BY r.currency ORDER BY r.currency ASC`,
        params,
      ),
      this.pool.query(
        `SELECT COALESCE(ins.meal_period, 'unknown') AS meal_period, COUNT(*)::int AS cnt
         FROM receipts r
         LEFT JOIN receipt_insights ins ON ins.receipt_id = r.id
         WHERE r.user_id = $1 AND r.status = 'verified' AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}
         GROUP BY meal_period ORDER BY cnt DESC`,
        params,
      ),
      this.pool.query(
        `SELECT r.purchase_local_date::text AS date, r.currency, SUM(r.total_amount - r.non_food_amount)::numeric(14,2) AS grand_total, COUNT(*)::int AS receipt_count
         FROM receipts r
         WHERE r.user_id = $1 AND r.status = 'verified' AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}
         GROUP BY r.purchase_local_date, r.currency ORDER BY r.purchase_local_date ASC`,
        params,
      ),
      this.pool.query(
        `SELECT r.currency, i.category, SUM(i.line_total)::numeric(14,2) AS amount
         FROM receipt_items i
         JOIN receipts r ON r.id = i.receipt_id
         WHERE r.user_id = $1 AND r.status = 'verified' AND i.category <> 'non_food' AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}
         GROUP BY r.currency, i.category ORDER BY amount DESC`,
        params,
      ),
      this.pool.query(
        `SELECT r.id AS receipt_id, r.merchant_name, r.purchase_local_date, r.currency, GREATEST(0, r.total_amount - r.non_food_amount) AS total_amount, ins.summary_text
         FROM receipts r
         JOIN receipt_insights ins ON ins.receipt_id = r.id
         WHERE r.user_id = $1 AND r.status = 'verified' AND ins.is_spend_anomaly = true
           AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}
         ORDER BY r.purchase_local_date DESC LIMIT 10`,
        params,
      ),
      this.pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM receipts r
         WHERE r.user_id = $1 AND r.status = 'verified' AND r.purchase_local_date BETWEEN $2::date AND $3::date${currClause}`,
        params,
      ),
      this.countPendingReview(userId, input.start_date, input.end_date),
    ]);

    return {
      range: { start_date: input.start_date, end_date: input.end_date },
      sample_size: Number(countRes.rows[0]?.cnt ?? 0),
      pending_review_count: pendingCount,
      top_merchants: merchantsRes.rows.map((r) => ({
        merchant_name: String(r.merchant_name),
        currency: String(r.currency).trim(),
        visits: toNum(r.visits),
        total_spent: toNum(r.total_spent),
      })),
      top_items: topItemsRes.rows.map((r) => ({
        dish_name: String(r.dish_name),
        category: String(r.category),
        order_count: toNum(r.order_count),
        total_quantity: toNum(r.total_quantity),
        currency: String(r.currency).trim(),
        total_spent: toNum(r.total_spent),
        sample_items: Array.isArray(r.sample_items) ? r.sample_items.map(String) : [],
      })),
      fee_leakage_by_currency: feeRes.rows.map((r) => {
        const sub = toNum(r.food_subtotal);
        const fees = toNum(r.total_fees);
        return {
          currency: String(r.currency).trim(),
          food_subtotal: sub,
          total_fees: fees,
          fee_leakage_pct: sub > 0 ? Math.round((fees / sub) * 1000) / 10 : 0,
        };
      }),
      meal_period_split: mealRes.rows.map((r) => ({
        meal_period: String(r.meal_period) as MealPeriod,
        count: toNum(r.cnt),
      })),
      daily_series: dailyRes.rows.map((r) => ({
        date: String(r.date),
        currency: String(r.currency).trim(),
        grand_total: toNum(r.grand_total),
        receipt_count: toNum(r.receipt_count),
      })),
      category_totals: catRes.rows.map((r) => ({
        currency: String(r.currency).trim(),
        category: String(r.category),
        amount: toNum(r.amount),
      })),
      anomalies: anomRes.rows.map((r) => ({
        receipt_id: String(r.receipt_id),
        merchant_name: String(r.merchant_name),
        purchase_local_date: toIsoDate(r.purchase_local_date),
        currency: String(r.currency).trim(),
        total_amount: toNum(r.total_amount),
        summary_text: String(r.summary_text),
      })),
    };
  }

  async findYearsWithMonthDay(userId: string, month: number, day: number): Promise<string[]> {
    const res = await this.pool.query<{ dt: string }>(
      `SELECT DISTINCT purchase_local_date::text AS dt
       FROM receipts
       WHERE user_id = $1
         AND status = 'verified'
         AND EXTRACT(MONTH FROM purchase_local_date) = $2
         AND EXTRACT(DAY FROM purchase_local_date) = $3
       ORDER BY dt DESC`,
      [userId, month, day],
    );
    return res.rows.map((r) => r.dt);
  }

  async getTrailingSpendBaseline(userId: string, currency: string, beforeDate: string, days = 30): Promise<number[]> {
    const startDate = addDaysToIsoDate(beforeDate, -days);
    const res = await this.pool.query<{ total_amount: string }>(
      `SELECT (total_amount - non_food_amount)::text AS total_amount FROM receipts
       WHERE user_id = $1 AND status = 'verified' AND currency = $2
         AND purchase_local_date >= $3::date AND purchase_local_date < $4::date`,
      [userId, currency.toUpperCase(), startDate, beforeDate],
    );
    return res.rows.map((r) => Number(r.total_amount));
  }

  // ===== Mutations =====

  async createPendingReceiptWithJob(
    input: CreatePendingReceiptInput,
  ): Promise<{ receipt: ReceiptRecord; job: ReceiptJobRecord }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (input.max_receipts_total && input.max_receipts_total > 0) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('aira_receipts_quota'))");
        const countRes = await client.query<{ cnt: number }>("SELECT COUNT(*)::int AS cnt FROM receipts");
        const currentCount = Number(countRes.rows[0]?.cnt ?? 0);
        if (currentCount >= input.max_receipts_total) {
          await client.query("ROLLBACK");
          throw new ReceiptQuotaExceededError(currentCount, input.max_receipts_total);
        }
      }
      const recRes = await client.query(
        `INSERT INTO receipts (
           user_id, uploaded_by_user_id, merchant_name, merchant_normalized, platform, purchase_local_date,
           receipt_timezone, currency, subtotal, total_amount,
           file_object_key, file_mime_type, file_size_bytes, file_sha256, status
         ) VALUES ($1,$2::uuid,$3,$4,'other',$5::date,$6,$7,0,0,$8,$9,$10,$11,'pending')
         RETURNING *`,
        [
          input.user_id,
          input.uploaded_by_user_id ?? null,
          input.merchant_name,
          normalizeMerchantName(input.merchant_name),
          input.purchase_local_date,
          input.receipt_timezone,
          input.currency.toUpperCase(),
          input.file_object_key,
          input.file_mime_type,
          input.file_size_bytes,
          input.file_sha256,
        ],
      );
      const receipt = mapReceiptRow(recRes.rows[0]!);
      const jobRes = await client.query(
        `INSERT INTO receipt_jobs (receipt_id, status) VALUES ($1, 'queued') RETURNING *`,
        [receipt.id],
      );
      await client.query("COMMIT");
      return { receipt, job: mapJobRow(jobRes.rows[0]!) };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async markReceiptProcessing(receiptId: string): Promise<void> {
    await this.pool.query(
      "UPDATE receipts SET status = 'processing', failure_reason = NULL, updated_at = now() WHERE id = $1 AND status <> 'verified'",
      [receiptId],
    );
  }

  private async replaceItemsAndInsight(
    client: PoolClient,
    params: {
      receiptId: string;
      userId: string;
      merchantName: string;
      purchaseLocalDate: string;
      items: SaveExtractionInput["extraction"]["items"];
      embeddings: SaveExtractionInput["embeddings"];
      insight: SaveExtractionInput["insight"];
    },
  ): Promise<void> {
    await client.query("DELETE FROM receipt_items WHERE receipt_id = $1", [params.receiptId]);
    for (let i = 0; i < params.items.length; i++) {
      const item = params.items[i]!;
      const emb = params.embeddings[i] ?? null;
      const searchText = buildItemSearchText(params.merchantName, item);
      await client.query(
        `INSERT INTO receipt_items (
           receipt_id, user_id, purchase_local_date, raw_name, canonical_name, category,
           food_tags, quantity, unit_price, line_total, modifiers, confidence, search_text,
           embedding_model, embedding
         ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15::vector)`,
        [
          params.receiptId,
          params.userId,
          params.purchaseLocalDate,
          item.raw_name,
          item.canonical_name,
          item.category,
          item.food_tags,
          item.quantity,
          item.unit_price,
          item.line_total,
          JSON.stringify(item.modifiers),
          item.confidence,
          searchText,
          emb ? emb.model : null,
          emb ? toVectorLiteral(emb.vector) : null,
        ],
      );
    }

    await client.query(
      `INSERT INTO receipt_insights (
         receipt_id, meal_period, fee_to_food_ratio, discount_savings_pct,
         category_breakdown, is_spend_anomaly, anomaly_score, summary_text
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
       ON CONFLICT (receipt_id) DO UPDATE SET
         meal_period = EXCLUDED.meal_period,
         fee_to_food_ratio = EXCLUDED.fee_to_food_ratio,
         discount_savings_pct = EXCLUDED.discount_savings_pct,
         category_breakdown = EXCLUDED.category_breakdown,
         is_spend_anomaly = EXCLUDED.is_spend_anomaly,
         anomaly_score = EXCLUDED.anomaly_score,
         summary_text = EXCLUDED.summary_text,
         created_at = now()`,
      [
        params.receiptId,
        params.insight.meal_period,
        params.insight.fee_to_food_ratio,
        params.insight.discount_savings_pct,
        JSON.stringify(params.insight.category_breakdown),
        params.insight.is_spend_anomaly,
        params.insight.anomaly_score,
        params.insight.summary_text,
      ],
    );
  }

  async saveExtractionResult(input: SaveExtractionInput): Promise<ReceiptWithItems> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const e = input.extraction;
      // A user may verify while a scan is still running; their version wins.
      const updated = await client.query(
        `UPDATE receipts SET
           merchant_name = $2,
           merchant_normalized = $3,
           platform = $4,
           order_reference = $5,
           purchase_local_date = $6::date,
           purchase_local_time = $7::time,
           purchased_at = $8::timestamptz,
           receipt_timezone = $9,
           currency = $10,
           subtotal = $11,
           discount_amount = $12,
           delivery_fee = $13,
           service_fee = $14,
           tax_amount = $15,
           tip_amount = $16,
           total_amount = $17,
           payment_method = $18,
           thumbnail_key = COALESCE($19, thumbnail_key),
           cv_provider = $20,
           cv_model = $21,
           confidence_score = $22,
           arithmetic_verified = $23,
           status = $24,
           verified_at = CASE WHEN $24 = 'verified' THEN now() ELSE NULL END,
           failure_reason = NULL,
           raw_extraction_json = $25::jsonb,
           extraction_notes = $26,
           tax_inclusive = $27,
           food_evidence = $28,
           doc_type = $29,
           food_evidence_reasons = COALESCE($30::text[], '{}'),
           classifier_version = $31::int,
           non_food_amount = COALESCE($32::numeric, 0),
           updated_at = now()
         WHERE id = $1 AND status <> 'verified'`,
        [
          input.receipt_id,
          e.merchant_name,
          normalizeMerchantName(e.merchant_name),
          e.platform,
          e.order_reference,
          e.purchase_local_date,
          e.purchase_local_time,
          input.purchased_at,
          input.receipt_timezone,
          e.currency.toUpperCase(),
          e.subtotal,
          e.discount_amount,
          e.delivery_fee,
          e.service_fee,
          e.tax_amount,
          e.tip_amount,
          e.total_amount,
          e.payment_method,
          input.thumbnail_key,
          input.cv_provider,
          input.cv_model,
          e.overall_confidence,
          input.arithmetic_verified,
          input.status,
          JSON.stringify(input.raw_extraction_json),
          e.extraction_notes,
          Boolean(e.tax_inclusive),
          ...foodGateParams(input.food_gate),
        ],
      );

      if (updated.rowCount) {
        await this.replaceItemsAndInsight(client, {
          receiptId: input.receipt_id,
          userId: input.user_id,
          merchantName: e.merchant_name,
          purchaseLocalDate: e.purchase_local_date,
          items: e.items,
          embeddings: input.embeddings,
          insight: input.insight,
        });
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    const hydrated = await this.getReceiptDetail(input.user_id, input.receipt_id);
    if (!hydrated) throw new Error(`Receipt ${input.receipt_id} missing after save.`);
    return hydrated;
  }

  async applyUserVerification(
    userId: string,
    receiptId: string,
    patch: UserVerificationPatch,
  ): Promise<ReceiptWithItems | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const updateRes = await client.query(
        `UPDATE receipts SET
           merchant_name = $3,
           merchant_normalized = $4,
           platform = $5,
           purchase_local_date = $6::date,
           purchase_local_time = $7::time,
           purchased_at = $8::timestamptz,
           currency = $9,
           subtotal = $10,
           discount_amount = $11,
           delivery_fee = $12,
           service_fee = $13,
           tax_amount = $14,
           tip_amount = $15,
           total_amount = $16,
           payment_method = $17,
           arithmetic_verified = $18,
           edited_by_user = true,
           status = CASE WHEN $19 THEN 'verified' ELSE 'needs_review' END,
           verified_at = CASE WHEN $19 THEN now() ELSE verified_at END,
           tax_inclusive = COALESCE($20, tax_inclusive),
           updated_by_user_id = COALESCE($21::uuid, updated_by_user_id),
           food_evidence = COALESCE($22, food_evidence),
           doc_type = COALESCE($23, doc_type),
           food_evidence_reasons = COALESCE($24::text[], food_evidence_reasons),
           classifier_version = COALESCE($25::int, classifier_version),
           non_food_amount = COALESCE($26::numeric, non_food_amount),
           updated_at = now()
         WHERE user_id = $1 AND id = $2
         RETURNING id`,
        [
          userId,
          receiptId,
          patch.merchant_name,
          normalizeMerchantName(patch.merchant_name),
          patch.platform,
          patch.purchase_local_date,
          patch.purchase_local_time,
          patch.purchased_at,
          patch.currency.toUpperCase(),
          patch.subtotal,
          patch.discount_amount,
          patch.delivery_fee,
          patch.service_fee,
          patch.tax_amount,
          patch.tip_amount,
          patch.total_amount,
          patch.payment_method,
          patch.arithmetic_verified,
          patch.approve,
          patch.tax_inclusive ?? null,
          patch.updated_by_user_id ?? null,
          ...foodGateParams(patch.food_gate),
        ],
      );
      if (updateRes.rowCount === 0) {
        await client.query("ROLLBACK");
        return null;
      }

      // Note: raw_extraction_json is intentionally preserved immutably for audit & evals!
      await this.replaceItemsAndInsight(client, {
        receiptId,
        userId,
        merchantName: patch.merchant_name,
        purchaseLocalDate: patch.purchase_local_date,
        items: patch.items,
        embeddings: patch.embeddings,
        insight: patch.insight,
      });

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    return this.getReceiptDetail(userId, receiptId);
  }

  async markReceiptFailed(receiptId: string, reason: string): Promise<void> {
    await this.pool.query(
      "UPDATE receipts SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1 AND status <> 'verified'",
      [receiptId, reason.slice(0, 1000)],
    );
  }

  async markReceiptRejected(receiptId: string, reason: string, gate: FoodGateDecision): Promise<void> {
    await this.pool.query(
      `UPDATE receipts SET status = 'failed', failure_reason = $2, food_evidence = $3, doc_type = $4,
         food_evidence_reasons = $5::text[], classifier_version = $6, non_food_amount = 0, updated_at = now()
       WHERE id = $1 AND status <> 'verified'`,
      [receiptId, reason.slice(0, 1000), gate.tier, gate.doc_type, gate.reasons, gate.version],
    );
  }

  // ===== Rejection samples (P3.5 learning loop) =====

  async recordRejectionSample(input: RejectionSampleInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO rejection_samples (receipt_id, doc_type, reason_codes, classifier_version, masked_text)
       VALUES ($1, $2, $3::text[], $4, $5)
       ON CONFLICT (receipt_id) WHERE receipt_id IS NOT NULL DO NOTHING`,
      [input.receipt_id, input.doc_type, input.reason_codes, input.classifier_version, input.masked_text.slice(0, 2000)],
    );
  }

  async getFoodGateStats(days = 30): Promise<FoodGateStatsRow[]> {
    const res = await this.pool.query(
      `WITH r AS (
         SELECT classifier_version AS v,
                COUNT(*) FILTER (WHERE food_evidence IS NOT NULL)::int AS graded,
                COUNT(*) FILTER (WHERE food_evidence = 'food')::int AS food,
                COUNT(*) FILTER (WHERE food_evidence = 'unsure' AND status = 'verified')::int AS unsure_counted,
                COUNT(*) FILTER (WHERE food_evidence IN ('unsure', 'not_food') AND status = 'needs_review')::int AS held_for_review,
                COUNT(*) FILTER (WHERE food_evidence = 'not_food' AND status = 'failed')::int AS rejected
         FROM receipts WHERE created_at > now() - make_interval(days => $1) GROUP BY classifier_version
       ), s AS (
         SELECT classifier_version AS v,
                COUNT(*) FILTER (WHERE user_disputed)::int AS disputed,
                COUNT(*) FILTER (WHERE review_label LIKE 'wrong_reject%')::int AS reviewed_wrong_reject,
                COUNT(*) FILTER (WHERE review_label = 'correct_reject')::int AS reviewed_correct_reject
         FROM rejection_samples WHERE created_at > now() - make_interval(days => $1) GROUP BY classifier_version
       )
       SELECT COALESCE(r.v, s.v) AS classifier_version,
              COALESCE(r.graded, 0) AS graded, COALESCE(r.food, 0) AS food, COALESCE(r.unsure_counted, 0) AS unsure_counted,
              COALESCE(r.held_for_review, 0) AS held_for_review, COALESCE(r.rejected, 0) AS rejected,
              COALESCE(s.disputed, 0) AS disputed, COALESCE(s.reviewed_wrong_reject, 0) AS reviewed_wrong_reject,
              COALESCE(s.reviewed_correct_reject, 0) AS reviewed_correct_reject
       FROM r FULL OUTER JOIN s ON s.v = r.v
       ORDER BY COALESCE(r.v, s.v) DESC NULLS LAST`,
      [days],
    );
    return res.rows.map((row) => ({
      classifier_version: row.classifier_version === null ? null : Number(row.classifier_version),
      graded: Number(row.graded),
      food: Number(row.food),
      unsure_counted: Number(row.unsure_counted),
      held_for_review: Number(row.held_for_review),
      rejected: Number(row.rejected),
      disputed: Number(row.disputed),
      reviewed_wrong_reject: Number(row.reviewed_wrong_reject),
      reviewed_correct_reject: Number(row.reviewed_correct_reject),
    }));
  }

  async purgeExpiredRejectionSamples(): Promise<number> {
    const res = await this.pool.query("DELETE FROM rejection_samples WHERE expires_at < now()");
    return res.rowCount ?? 0;
  }

  async disputeRejection(userId: string, receiptId: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE rejection_samples s SET user_disputed = true
       FROM receipts r
       WHERE s.receipt_id = r.id AND r.id = $2 AND r.user_id = $1 AND r.food_evidence = 'not_food' AND s.expires_at > now()`,
      [userId, receiptId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listRejectionSamplesForReview(limit = 500): Promise<RejectionSampleRecord[]> {
    const res = await this.pool.query(
      `SELECT id, created_at, doc_type, reason_codes, classifier_version, masked_text, user_disputed
       FROM rejection_samples
       WHERE review_label IS NULL AND expires_at > now()
       ORDER BY user_disputed DESC, created_at ASC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      created_at: toIsoTs(r.created_at),
      doc_type: String(r.doc_type),
      reason_codes: (r.reason_codes as string[]) ?? [],
      classifier_version: Number(r.classifier_version),
      masked_text: String(r.masked_text),
      user_disputed: Boolean(r.user_disputed),
    }));
  }

  async labelRejectionSample(id: string, label: RejectionReviewLabel): Promise<boolean> {
    const res = await this.pool.query(
      "UPDATE rejection_samples SET review_label = $2, reviewed_at = now() WHERE id = $1",
      [id, label],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async deleteReceipt(
    userId: string,
    receiptId: string,
  ): Promise<{ deleted: boolean; file_object_key?: string; thumbnail_key?: string | null }> {
    const res = await this.pool.query<{ file_object_key: string; thumbnail_key: string | null }>(
      "DELETE FROM receipts WHERE user_id = $1 AND id = $2 RETURNING file_object_key, thumbnail_key",
      [userId, receiptId],
    );
    if (!res.rows[0]) return { deleted: false };
    return {
      deleted: true,
      file_object_key: res.rows[0].file_object_key,
      thumbnail_key: res.rows[0].thumbnail_key,
    };
  }

  async listItemsNeedingEmbedding(
    targetModel: string,
    limit = 64,
  ): Promise<Array<{ id: string; search_text: string }>> {
    const res = await this.pool.query<{ id: string; search_text: string }>(
      `SELECT id, search_text FROM receipt_items
       WHERE embedding IS NULL OR embedding_model IS DISTINCT FROM $1
       ORDER BY created_at ASC LIMIT $2`,
      [targetModel, limit],
    );
    return res.rows;
  }

  async updateItemEmbeddings(updates: Array<{ id: string; model: string; vector: number[] }>): Promise<void> {
    if (updates.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const u of updates) {
        await client.query(
          "UPDATE receipt_items SET embedding_model = $2, embedding = $3::vector WHERE id = $1",
          [u.id, u.model, toVectorLiteral(u.vector)],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ===== Durable SKIP LOCKED Job Queue =====

  async claimNextJob(): Promise<ReceiptJobRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const pickRes = await client.query(
        `SELECT * FROM receipt_jobs
         WHERE status = 'queued' AND next_run_at <= now()
         ORDER BY next_run_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
      );
      if (!pickRes.rows[0]) {
        await client.query("COMMIT");
        return null;
      }
      const updRes = await client.query(
        `UPDATE receipt_jobs SET
           status = 'running',
           attempts = attempts + 1,
           locked_at = now(),
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [pickRes.rows[0].id],
      );
      await client.query("COMMIT");
      return mapJobRow(updRes.rows[0]!);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async markJobSucceeded(jobId: string): Promise<void> {
    await this.pool.query(
      "UPDATE receipt_jobs SET status = 'succeeded', locked_at = NULL, last_error = NULL, updated_at = now() WHERE id = $1",
      [jobId],
    );
  }

  async markJobRetryOrFailed(
    jobId: string,
    errorMessage: string,
    backoffSeconds: number,
  ): Promise<"queued" | "failed"> {
    const res = await this.pool.query<{ status: "queued" | "failed" }>(
      `UPDATE receipt_jobs SET
         status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
         next_run_at = CASE WHEN attempts < max_attempts THEN now() + make_interval(secs => $3) ELSE next_run_at END,
         locked_at = NULL,
         last_error = $2,
         updated_at = now()
       WHERE id = $1
       RETURNING status`,
      [jobId, errorMessage.slice(0, 1000), backoffSeconds],
    );
    return res.rows[0]?.status ?? "failed";
  }

  async recoverStaleLocks(olderThanMinutes: number): Promise<number> {
    const res = await this.pool.query<{ recovered: number }>(
      `WITH recovered AS (
         UPDATE receipt_jobs SET
           status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
           locked_at = NULL,
           last_error = 'Recovered from stale lock after unexpected restart',
           updated_at = now()
         WHERE status = 'running' AND locked_at < now() - make_interval(mins => $1)
         RETURNING receipt_id, status
       ), failed AS (
         UPDATE receipts SET
           status = 'failed',
           failure_reason = 'Processing was interrupted too many times. Please retry.',
           updated_at = now()
         WHERE status = 'processing' AND id IN (SELECT receipt_id FROM recovered WHERE status = 'failed')
       )
       SELECT count(*)::int AS recovered FROM recovered`,
      [olderThanMinutes],
    );
    return res.rows[0]?.recovered ?? 0;
  }

  async retryReceipt(
    userId: string,
    receiptId: string,
  ): Promise<{ job: ReceiptJobRecord } | "not_found" | "conflict"> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const recRes = await client.query<{ status: ReceiptStatus; food_evidence: string | null }>(
        "SELECT status, food_evidence FROM receipts WHERE user_id = $1 AND id = $2 FOR UPDATE",
        [userId, receiptId],
      );
      if (!recRes.rows[0]) {
        await client.query("ROLLBACK");
        return "not_found";
      }
      if (
        recRes.rows[0].status === "pending" ||
        recRes.rows[0].status === "processing" ||
        recRes.rows[0].status === "verified" ||
        // Rejected as non-food: the image was deleted, so there is nothing to re-scan.
        recRes.rows[0].food_evidence === "not_food"
      ) {
        await client.query("ROLLBACK");
        return "conflict";
      }
      const activeJobRes = await client.query(
        "SELECT 1 FROM receipt_jobs WHERE receipt_id = $1 AND status IN ('queued', 'running') LIMIT 1",
        [receiptId],
      );
      if (activeJobRes.rowCount && activeJobRes.rowCount > 0) {
        await client.query("ROLLBACK");
        return "conflict";
      }
      await client.query(
        "UPDATE receipts SET status = 'pending', failure_reason = NULL, updated_at = now() WHERE id = $1",
        [receiptId],
      );
      const jobRes = await client.query(
        "INSERT INTO receipt_jobs (receipt_id, status) VALUES ($1, 'queued') RETURNING *",
        [receiptId],
      );
      await client.query("COMMIT");
      return { job: mapJobRow(jobRes.rows[0]!) };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ===== Chat Persistence =====

  async ensureChatSession(
    userId: string,
    sessionId?: string | null,
    title?: string,
    createdByUserId?: string | null,
  ): Promise<string> {
    if (sessionId) {
      const check = await this.pool.query(
        "SELECT id FROM chat_sessions WHERE id = $1 AND user_id = $2 LIMIT 1",
        [sessionId, userId],
      );
      if (check.rows[0]) return String(check.rows[0].id);
    }
    const ins = await this.pool.query<{ id: string }>(
      "INSERT INTO chat_sessions (user_id, title, created_by_user_id) VALUES ($1, $2, $3::uuid) RETURNING id",
      [userId, title?.slice(0, 80) ?? "Food Receipt Assistant", createdByUserId ?? null],
    );
    return ins.rows[0]!.id;
  }

  async saveChatMessage(
    sessionId: string,
    role: "user" | "assistant" | "system" | "tool",
    content: string,
    toolCalls?: unknown,
  ): Promise<void> {
    await this.pool.query(
      "INSERT INTO chat_messages (session_id, role, content, tool_calls) VALUES ($1, $2, $3, $4::jsonb)",
      [sessionId, role, content, toolCalls ? JSON.stringify(toolCalls) : null],
    );
    await this.pool.query("UPDATE chat_sessions SET updated_at = now() WHERE id = $1", [sessionId]);
  }

  async getChatSessionMessages(
    userId: string,
    sessionId: string,
  ): Promise<
    Array<{
      id: string;
      role: "user" | "assistant";
      content: string;
      tool_calls: unknown;
      created_at: string;
    }> | null
  > {
    const owner = await this.pool.query(
      "SELECT id FROM chat_sessions WHERE id = $1 AND user_id = $2 LIMIT 1",
      [sessionId, userId],
    );
    if (!owner.rows[0]) return null;
    const res = await this.pool.query(
      `SELECT id, role, content, tool_calls, created_at
       FROM chat_messages
       WHERE session_id = $1 AND role IN ('user', 'assistant')
       ORDER BY created_at ASC, id ASC`,
      [sessionId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      role: String(r.role) as "user" | "assistant",
      content: String(r.content),
      tool_calls: r.tool_calls ?? null,
      created_at: toIsoTs(r.created_at),
    }));
  }

  async listRecentChatSessions(
    userId: string,
    limit = 10,
  ): Promise<Array<{ id: string; title: string | null; updated_at: string }>> {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const res = await this.pool.query(
      `SELECT id, title, updated_at
       FROM chat_sessions
       WHERE user_id = $1
       ORDER BY updated_at DESC
       LIMIT $2`,
      [userId, safeLimit],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      title: r.title ? String(r.title) : null,
      updated_at: toIsoTs(r.updated_at),
    }));
  }
}
