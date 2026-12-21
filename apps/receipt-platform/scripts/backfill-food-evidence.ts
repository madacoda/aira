/**
 * Re-grade stored receipts with the food gate (todo-ai-optimization.md P0.1).
 *
 *   bun run scripts/backfill-food-evidence.ts            # dry run: prints what would change, writes nothing
 *   bun run scripts/backfill-food-evidence.ts --apply    # writes
 *
 * Only rows with no decision yet, or an older classifier_version, are touched. Re-running is a no-op.
 * Existing data is never deleted: a verified receipt that grades not_food or needs review moves to
 * needs_review (out of totals, back with one click), and its image is kept.
 */
import type { Pool } from "pg";
import { classifyReceipt, FOOD_CLASSIFIER_VERSION } from "../src/lib/cv/food-evidence";
import { closePool, getPool } from "../src/lib/db";

export interface BackfillChange {
  id: string;
  merchant_name: string;
  tier: string;
  doc_type: string;
  non_food_amount: number;
  status_from: string;
  status_to: string;
}

export async function backfillFoodEvidence(pool: Pool, opts: { apply: boolean }): Promise<BackfillChange[]> {
  const { rows } = await pool.query<{
    id: string;
    merchant_name: string;
    platform: string;
    status: string;
    total_amount: string;
    raw_ocr_text: string | null;
    items: Array<{ id: string; raw_name: string; category: string; line_total: string }> | null;
  }>(
    `SELECT r.id, r.merchant_name, r.platform, r.status, r.total_amount,
            r.raw_extraction_json->'_audit'->>'raw_ocr_text' AS raw_ocr_text,
            json_agg(json_build_object('id', i.id, 'raw_name', i.raw_name, 'category', i.category, 'line_total', i.line_total)
                     ORDER BY i.id) FILTER (WHERE i.id IS NOT NULL) AS items
     FROM receipts r
     LEFT JOIN receipt_items i ON i.receipt_id = r.id
     WHERE r.status IN ('verified', 'needs_review')
       AND (r.classifier_version IS NULL OR r.classifier_version < $1)
     GROUP BY r.id`,
    [FOOD_CLASSIFIER_VERSION],
  );

  const changes: BackfillChange[] = [];
  for (const r of rows) {
    const items = (r.items ?? []).map((i) => ({ ...i, line_total: Number(i.line_total) }));
    const cls = classifyReceipt({
      merchant_name: r.merchant_name,
      platform: r.platform,
      total_amount: Number(r.total_amount),
      items,
      rawText: r.raw_ocr_text,
    });
    const demote = r.status === "verified" && (cls.tier === "not_food" || cls.needsReview);
    const change: BackfillChange = {
      id: r.id,
      merchant_name: r.merchant_name,
      tier: cls.tier,
      doc_type: cls.docType,
      non_food_amount: cls.nonFoodAmount,
      status_from: r.status,
      status_to: demote ? "needs_review" : r.status,
    };
    changes.push(change);
    if (!opts.apply) continue;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE receipts SET food_evidence = $2, doc_type = $3, food_evidence_reasons = $4::text[], classifier_version = $5,
           non_food_amount = $6, status = $7, verified_at = CASE WHEN $7 = 'verified' THEN verified_at ELSE NULL END,
           updated_at = now()
         WHERE id = $1`,
        [r.id, cls.tier, cls.docType, cls.reasons, cls.version, cls.nonFoodAmount, change.status_to],
      );
      const nonFoodIds = items.filter((_, idx) => cls.itemIsFood[idx] === false).map((i) => i.id);
      if (nonFoodIds.length > 0) {
        await client.query("UPDATE receipt_items SET category = 'non_food' WHERE id = ANY($1::uuid[])", [nonFoodIds]);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
  return changes;
}

if (import.meta.main) {
  const apply = process.argv.includes("--apply");
  try {
    const changes = await backfillFoodEvidence(getPool(), { apply });
    const demoted = changes.filter((c) => c.status_from !== c.status_to);
    for (const c of demoted) {
      console.log(JSON.stringify({ msg: apply ? "moved to review" : "would move to review", ...c }));
    }
    const byTier = changes.reduce<Record<string, number>>((acc, c) => ({ ...acc, [c.tier]: (acc[c.tier] ?? 0) + 1 }), {});
    console.log(JSON.stringify({ msg: apply ? "backfill applied" : "dry run (add --apply to write)", graded: changes.length, by_tier: byTier, moved_to_review: demoted.length }));
  } finally {
    await closePool();
  }
}
