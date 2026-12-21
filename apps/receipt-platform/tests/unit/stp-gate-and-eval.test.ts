import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import { pruneAccountingOutlierItems } from "../../src/lib/cv/accounting-solver";
import {
  aggregateEvalReport,
  assignCorpusSplits,
  evaluateSingleReceipt,
  identifyLegacyTunedFilenames,
  matchMerchantName,
  parseGtDateToIso,
  scoreLineItems,
  type CorpusSplit,
  type EvalRecord,
  type ManifestEvalEntry,
} from "../../src/lib/cv/eval-metrics";
import { parseReceiptOcrTextWithProvenance } from "../../src/lib/cv/local-ocr";
import { reconcileReceipt } from "../../src/lib/cv/reconcile";
import type { SpatialRow } from "../../src/lib/cv/spatial-layout";
import { evaluateAutoVerifyGate } from "../../src/lib/cv/stp-gate";
import type {
  ClockPort,
  CreatePendingReceiptInput,
  EmbeddingPort,
  ExtractionProvenance,
  JobQueuePort,
  ReceiptExtraction,
  ReceiptJobRecord,
  ReceiptMutationPort,
  ReceiptQueryPort,
  ReceiptRecord,
  ReceiptWithItems,
  SaveExtractionInput,
  StoragePort,
  UserVerificationPatch,
  VisionExtractorPort,
} from "../../src/lib/ports";
import { ReceiptDomainService } from "../../src/lib/receipts/service";

const NOW = new Date("2026-12-20T12:00:00+07:00");
const TODAY = "2026-12-20";

function makeSpatialRows(lines: string[], defaultScore = 0.94, overrides: Record<number, number> = {}): SpatialRow[] {
  return lines.map((text, idx) => ({
    text,
    xMin: 20,
    xMax: 300,
    yMin: idx * 30,
    yMax: idx * 30 + 20,
    yCenter: idx * 30 + 10,
    height: 20,
    boxCount: 2,
    leftX: 20,
    rightX: 300,
    hasRightColumnBox: true,
    leftText: text,
    rightText: null,
    yGapFromPrev: 10,
    heightRatio: 1,
    score: overrides[idx] ?? defaultScore,
  }));
}

function makeCleanExtraction(overrides: Partial<ReceiptExtraction> = {}): ReceiptExtraction {
  return {
    is_food_receipt: true,
    rejection_reason: null,
    merchant_name: "Kopi Kenangan",
    platform: "pos_thermal",
    order_reference: null,
    purchase_local_date: "2026-12-18",
    purchase_local_time: "10:15:00",
    currency: "IDR",
    subtotal: 25000,
    discount_amount: 0,
    delivery_fee: 0,
    service_fee: 0,
    tax_amount: 0,
    tax_inclusive: false,
    tip_amount: 0,
    total_amount: 25000,
    payment_method: "QRIS",
    items: [
      {
        raw_name: "Kopi Susu",
        canonical_name: "coffee",
        category: "beverage",
        food_tags: ["coffee"],
        quantity: 1,
        unit_price: 25000,
        line_total: 25000,
        modifiers: [],
        confidence: 0.92,
      },
    ],
    overall_confidence: 0.94,
    extraction_notes: "Extracted via RapidOCR PP-OCRv5 2D spatial + Indonesian domain bank v3.",
    ...overrides,
  };
}

function makeCleanProvenance(overrides: Partial<ExtractionProvenance> = {}): ExtractionProvenance {
  return {
    source_kind: "rapid_ocr",
    total_source: "unique_explicit",
    distinct_total_candidates: 1,
    subtotal_source: "explicit",
    date_source: "explicit_full",
    pruned_outliers_count: 0,
    pruned_outliers: [],
    tax_inclusive_explicit: false,
    is_summary_only: false,
    used_retry_merge: false,
    mean_ocr_confidence: 0.94,
    min_critical_box_confidence: 0.93,
    ...overrides,
  };
}

describe("Pillar A: Financial STP Auto-Verify Gate & Provenance", () => {
  test("approves clean RapidOCR extraction with unique explicit total, explicit date, Grade A review, and high box scores", () => {
    const rawLines = [
      "Kopi Kenangan",
      "Tanggal 2026-12-18",
      "1x Kopi Susu Rp 25.000",
      "Subtotal Rp 25.000",
      "Total Rp 25.000",
    ];
    const parsed = parseReceiptOcrTextWithProvenance(rawLines.join("\n"), TODAY, {
      meanOcrConfidence: 0.94,
      spatialRows: makeSpatialRows(rawLines, 0.94),
    });

    expect(parsed.provenance.total_source).toBe("unique_explicit");
    expect(parsed.provenance.date_source).toBe("explicit_full");
    expect(parsed.provenance.min_critical_box_confidence).toBe(0.94);

    const gate = evaluateAutoVerifyGate(parsed.extraction, parsed.provenance, {
      rawOcrText: rawLines.join("\n"),
      now: NOW,
      timeZone: "Asia/Jakarta",
    });

    expect(gate.approved).toBe(true);
    expect(gate.status).toBe("verified");
    expect(gate.block_reasons).toEqual([]);
    expect(gate.structural_eligible).toBe(true);
  });

  test("blocks non_unique_total for conflicting totals, hero fallback, tender fallback, and garbled rescue", () => {
    const conflictingLines = [
      "Kopi Kenangan",
      "2026-12-18",
      "1x Kopi Susu Rp 45.000",
      "Subtotal Rp 45.000",
      "Total Rp 45.000",
      "Grand Total Rp 50.000",
    ];
    const conflicting = parseReceiptOcrTextWithProvenance(conflictingLines.join("\n"), TODAY, {
      meanOcrConfidence: 0.94,
      spatialRows: makeSpatialRows(conflictingLines, 0.94),
    });
    expect(conflicting.provenance.total_source).toBe("tie_broken_by_math");
    expect(conflicting.extraction.overall_confidence).toBeLessThanOrEqual(0.78);
    const conflictGate = evaluateAutoVerifyGate(conflicting.extraction, conflicting.provenance, { now: NOW });
    expect(conflictGate.status).toBe("needs_review");
    expect(conflictGate.block_reasons).toContain("non_unique_total");

    const heroLines = [
      "Kopi Kenangan",
      "2026-12-18",
      "1x Kopi Susu Rp 25.000",
      "Subtotal Rp 25.000",
    ];
    const heroOnly = parseReceiptOcrTextWithProvenance(heroLines.join("\n"), TODAY, {
      meanOcrConfidence: 0.93,
      heroAmounts: ["Rp 25.000"],
      spatialRows: makeSpatialRows(heroLines, 0.93),
    });
    expect(heroOnly.provenance.total_source).toBe("hero_fallback");
    expect(heroOnly.extraction.total_amount).toBe(25000);
    const heroGate = evaluateAutoVerifyGate(heroOnly.extraction, heroOnly.provenance, { now: NOW });
    expect(heroGate.status).toBe("needs_review");
    expect(heroGate.block_reasons).toContain("non_unique_total");

    const tenderLines = [
      "Kopi Kenangan",
      "2026-12-18",
      "1x Kopi Susu Rp 25.000",
      "Subtotal Rp 25.000",
      "QRIS Rp 25.000",
    ];
    const tenderOnly = parseReceiptOcrTextWithProvenance(tenderLines.join("\n"), TODAY, {
      meanOcrConfidence: 0.93,
      spatialRows: makeSpatialRows(tenderLines, 0.93),
    });
    expect(tenderOnly.provenance.total_source).toBe("tender_fallback");
    const tenderGate = evaluateAutoVerifyGate(tenderOnly.extraction, tenderOnly.provenance, { now: NOW });
    expect(tenderGate.status).toBe("needs_review");
    expect(tenderGate.block_reasons).toContain("non_unique_total");
  });

  test("never prunes real uncategorized dish in accounting-solver, while pruned metadata still blocks auto-verify", () => {
    const extWithRealOtherDish = makeCleanExtraction({
      subtotal: 25000,
      total_amount: 25000,
      items: [
        {
          raw_name: "Kopi Susu",
          canonical_name: "coffee",
          category: "beverage",
          food_tags: ["coffee"],
          quantity: 1,
          unit_price: 25000,
          line_total: 25000,
          modifiers: [],
          confidence: 0.9,
        },
        {
          raw_name: "Seblak Ceker Komplit",
          canonical_name: "seblak ceker komplit",
          category: "other",
          food_tags: [],
          quantity: 1,
          unit_price: 15000,
          line_total: 15000,
          modifiers: [],
          confidence: 0.88,
        },
      ],
    });
    const noPrune = pruneAccountingOutlierItems(
      extWithRealOtherDish,
      [
        { lineIndex: 2, leftX: 20, aboveItemAnchor: false, hasColonLabel: false },
        { lineIndex: 3, leftX: 20, aboveItemAnchor: false, hasColonLabel: false },
      ],
      NOW,
      "Asia/Jakarta",
    );
    expect(noPrune.pruned.length).toBe(0);
    expect(noPrune.items.length).toBe(2);

    const extWithMetaOutlier = makeCleanExtraction({
      items: [
        {
          raw_name: "Kastr: Aini",
          canonical_name: "kastr aini",
          category: "other",
          food_tags: [],
          quantity: 1,
          unit_price: 5000,
          line_total: 5000,
          modifiers: [],
          confidence: 0.8,
        },
        {
          raw_name: "Kopi Susu",
          canonical_name: "coffee",
          category: "beverage",
          food_tags: ["coffee"],
          quantity: 1,
          unit_price: 25000,
          line_total: 25000,
          modifiers: [],
          confidence: 0.9,
        },
      ],
    });
    const prunedMeta = pruneAccountingOutlierItems(
      extWithMetaOutlier,
      [
        { lineIndex: 1, leftX: 20, aboveItemAnchor: true, hasColonLabel: true },
        { lineIndex: 3, leftX: 20, aboveItemAnchor: false, hasColonLabel: false },
      ],
      NOW,
      "Asia/Jakarta",
    );
    expect(prunedMeta.pruned.length).toBe(1);
    expect(prunedMeta.items.length).toBe(1);

    const prunedGate = evaluateAutoVerifyGate(
      makeCleanExtraction(),
      makeCleanProvenance({ pruned_outliers_count: 1, pruned_outliers: prunedMeta.pruned }),
      { now: NOW },
    );
    expect(prunedGate.status).toBe("needs_review");
    expect(prunedGate.block_reasons).toContain("items_pruned_by_solver");
  });

  test("blocks subtotal_reclassified, date_not_explicit, summary_only_receipt, uncalibrated_ocr_engine, and low_field_box_confidence", () => {
    const subtotalReclass = evaluateAutoVerifyGate(
      makeCleanExtraction(),
      makeCleanProvenance({ subtotal_source: "reclassified_running_sum" }),
      { now: NOW },
    );
    expect(subtotalReclass.block_reasons).toContain("subtotal_reclassified");

    const inferredDate = evaluateAutoVerifyGate(
      makeCleanExtraction({ extraction_notes: "Year inferred from most recent past date." }),
      makeCleanProvenance({ date_source: "inferred_year" }),
      { now: NOW },
    );
    expect(inferredDate.block_reasons).toContain("date_not_explicit");

    const summaryOnly = evaluateAutoVerifyGate(
      makeCleanExtraction(),
      makeCleanProvenance({ is_summary_only: true }),
      { now: NOW },
    );
    expect(summaryOnly.block_reasons).toContain("summary_only_receipt");

    const tesseractRaw = [
      "Kopi Kenangan",
      "Tanggal 2026-12-18",
      "1x Kopi Susu Rp 25.000",
      "Subtotal Rp 25.000",
      "Total Rp 25.000",
    ].join("\n");
    const tessParsed = parseReceiptOcrTextWithProvenance(tesseractRaw, TODAY);
    expect(tessParsed.extraction.overall_confidence).toBeLessThanOrEqual(0.78);
    expect(tessParsed.provenance.source_kind).toBe("tesseract_ocr");
    const tessGate = evaluateAutoVerifyGate(tessParsed.extraction, tessParsed.provenance, { now: NOW });
    expect(tessGate.status).toBe("needs_review");
    expect(tessGate.block_reasons).toContain("uncalibrated_ocr_engine");

    const lowBoxLines = [
      "Kopi Kenangan",
      "2026-12-18",
      "1x Kopi Susu Rp 25.000",
      "Subtotal Rp 25.000",
      "Total Rp 25.000",
    ];
    const lowBoxParsed = parseReceiptOcrTextWithProvenance(lowBoxLines.join("\n"), TODAY, {
      meanOcrConfidence: 0.94,
      spatialRows: makeSpatialRows(lowBoxLines, 0.95, { 4: 0.72 }),
    });
    expect(lowBoxParsed.provenance.min_critical_box_confidence).toBe(0.72);
    const lowBoxGate = evaluateAutoVerifyGate(lowBoxParsed.extraction, lowBoxParsed.provenance, { now: NOW });
    expect(lowBoxGate.status).toBe("needs_review");
    expect(lowBoxGate.block_reasons).toContain("low_field_box_confidence");
    expect(lowBoxGate.structural_eligible).toBe(true);
  });

  test("blocks ambiguous_equation for inferred tax-inclusive Eq. 2/4 and fallback Eq. 5/6, and blocks reviewer_attention_required", () => {
    // Eq. 2 with tax_inclusive: false
    const eq2 = reconcileReceipt(
      makeCleanExtraction({ subtotal: 25000, tax_amount: 2500, tax_inclusive: false, total_amount: 25000 }),
      NOW,
    );
    expect(eq2.matched_equation).toBe(2);
    expect(eq2.inferred_tax_inclusive).toBe(true);
    expect(eq2.recommended_status).toBe("needs_review");

    const eq2Gate = evaluateAutoVerifyGate(
      makeCleanExtraction({ subtotal: 25000, tax_amount: 2500, tax_inclusive: false, total_amount: 25000 }),
      makeCleanProvenance({ tax_inclusive_explicit: false }),
      { now: NOW },
    );
    expect(eq2Gate.block_reasons).toContain("ambiguous_equation");

    // Eq. 5 zero-priced promo items
    const eq5Ext = makeCleanExtraction({
      subtotal: 25000,
      total_amount: 25000,
      items: [
        {
          raw_name: "McD Combo Burger",
          canonical_name: "hamburger",
          category: "combo",
          food_tags: ["combo"],
          quantity: 1,
          unit_price: 0,
          line_total: 0,
          modifiers: [],
          confidence: 0.9,
        },
      ],
    });
    const eq5Gate = evaluateAutoVerifyGate(eq5Ext, makeCleanProvenance(), { now: NOW });
    expect(eq5Gate.reconciliation.matched_equation).toBe(5);
    expect(eq5Gate.block_reasons).toContain("ambiguous_equation");

    // Eq. 6 double-subtotal convention
    const eq6Ext = makeCleanExtraction({
      currency: "USD",
      subtotal: 19,
      discount_amount: 2,
      tax_amount: 1,
      tip_amount: 3,
      total_amount: 22,
      items: [
        {
          raw_name: "Cheeseburger",
          canonical_name: "cheeseburger",
          category: "entree",
          food_tags: ["burger"],
          quantity: 1,
          unit_price: 20,
          line_total: 20,
          modifiers: [],
          confidence: 0.92,
        },
      ],
    });
    const eq6Gate = evaluateAutoVerifyGate(eq6Ext, makeCleanProvenance(), { now: NOW });
    expect(eq6Gate.reconciliation.matched_equation).toBe(6);
    expect(eq6Gate.block_reasons).toContain("ambiguous_equation");

    // Reviewer attention: orphaned priced line & canceled banner
    const orphanGate = evaluateAutoVerifyGate(makeCleanExtraction(), makeCleanProvenance(), {
      rawOcrText: "Kopi Kenangan\n2026-12-18\n1x Kopi Susu Rp 25.000\n1x Roti Bakar Rp 15.000\nTotal Rp 25.000",
      now: NOW,
    });
    expect(orphanGate.block_reasons).toContain("reviewer_attention_required");

    const canceledGate = evaluateAutoVerifyGate(makeCleanExtraction(), makeCleanProvenance(), {
      rawOcrText: "ORDER CANCELLED\nKopi Kenangan\n2026-12-18\n1x Kopi Susu Rp 25.000\nTotal Rp 25.000",
      now: NOW,
    });
    expect(canceledGate.block_reasons).toContain("reviewer_attention_required");
  });

  test("ReceiptDomainService marks retry_pass_merged when pass 2 wins and persists stp_gate in _audit", async () => {
    const files = new Map<string, Buffer>();
    const receipts = new Map<string, ReceiptRecord>();

    const repo: ReceiptQueryPort & ReceiptMutationPort & JobQueuePort = {
      async findBySha256() {
        return null;
      },
      async listReceipts() {
        return { items: [], total: 0, page: 1, limit: 20 };
      },
      async getReceiptDetail(_userId: string, receiptId: string) {
        const rec = receipts.get(receiptId);
        return rec ? { ...rec, items: [], insight: null, job: null } : null;
      },
      async getPurchasesByDateRange() {
        return { count: 0, pending_review_count: 0, receipts: [] };
      },
      async getSpendingSummary() {
        return { range: { start_date: TODAY, end_date: TODAY }, pending_review_count: 0, by_currency: [], breakdown: [] };
      },
      async searchFoodPurchases() {
        return { search_mode: "lexical_fallback", pending_review_count: 0, matches: [], unique_merchants: [] };
      },
      async getSpendingInsights() {
        return {
          range: { start_date: TODAY, end_date: TODAY },
          sample_size: 0,
          pending_review_count: 0,
          top_merchants: [],
          fee_leakage_by_currency: [],
          meal_period_split: [],
          daily_series: [],
          category_totals: [],
          anomalies: [],
        };
      },
      async findYearsWithMonthDay() {
        return [];
      },
      async countPendingReview() {
        return 0;
      },
      async getTrailingSpendBaseline() {
        return [];
      },
      async ping() {
        return true;
      },
      async createPendingReceiptWithJob(input: CreatePendingReceiptInput) {
        const id = "rcpt-retry-1";
        const rec: ReceiptRecord = {
          id,
          user_id: input.user_id,
          merchant_name: input.merchant_name,
          merchant_normalized: "",
          platform: "pos_thermal",
          order_reference: null,
          purchase_local_date: input.purchase_local_date,
          purchase_local_time: null,
          purchased_at: null,
          receipt_timezone: input.receipt_timezone,
          currency: input.currency,
          subtotal: 0,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 0,
          payment_method: null,
          file_object_key: input.file_object_key,
          thumbnail_key: null,
          file_mime_type: input.file_mime_type,
          file_size_bytes: input.file_size_bytes,
          file_sha256: input.file_sha256,
          cv_provider: null,
          cv_model: null,
          confidence_score: null,
          arithmetic_verified: false,
          edited_by_user: false,
          verified_at: null,
          status: "pending",
          failure_reason: null,
          raw_extraction_json: null,
          extraction_notes: null,
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        };
        receipts.set(id, rec);
        const job: ReceiptJobRecord = {
          id: "job-retry-1",
          receipt_id: id,
          status: "queued",
          attempts: 0,
          max_attempts: 3,
          next_run_at: NOW.toISOString(),
          locked_at: null,
          last_error: null,
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        };
        return { receipt: rec, job };
      },
      async markReceiptProcessing() {},
      async saveExtractionResult(input: SaveExtractionInput) {
        const base = receipts.get(input.receipt_id)!;
        const saved: ReceiptWithItems = {
          ...base,
          merchant_name: input.extraction.merchant_name,
          status: input.status,
          arithmetic_verified: input.arithmetic_verified,
          raw_extraction_json: input.raw_extraction_json,
          items: [],
          insight: null,
          job: null,
        };
        return saved;
      },
      async applyUserVerification(...args: [string, string, UserVerificationPatch]) {
        void args;
        return null;
      },
      async markReceiptFailed() {},
      async markReceiptRejected() {},
      async deleteReceipt() {
        return { deleted: true };
      },
      async updateItemEmbeddings() {},
      async listItemsNeedingEmbedding() {
        return [];
      },
      async claimNextJob() {
        return null;
      },
      async markJobSucceeded() {},
      async markJobRetryOrFailed() {
        return "queued";
      },
      async recoverStaleLocks() {
        return 0;
      },
      async retryReceipt() {
        return "not_found";
      },
    };

    const storage: StoragePort = {
      async put(key, data) {
        files.set(key, data);
      },
      async get(key) {
        return files.get(key)!;
      },
      async exists(key) {
        return files.has(key);
      },
      async delete(key) {
        files.delete(key);
      },
    };

    const embedder: EmbeddingPort = {
      modelName: "mock-embed",
      dimensions: 4,
      async embed(texts) {
        return texts.map(() => [1, 0, 0, 0]);
      },
    };

    const clock: ClockPort = { now: () => NOW };

    let callNum = 0;
    const twoPassExtractor: VisionExtractorPort = {
      name: "rapid_ocr",
      async extract() {
        callNum++;
        if (callNum === 1) {
          return {
            provider: "rapid_ocr",
            model: "pass1",
            extraction: makeCleanExtraction({ is_food_receipt: false, overall_confidence: 0.35 }),
            provenance: makeCleanProvenance({ total_source: "none" }),
            audit: { mean_ocr_confidence: 0.45 },
          };
        }
        return {
          provider: "rapid_ocr",
          model: "pass2",
          extraction: makeCleanExtraction({ overall_confidence: 0.94 }),
          provenance: makeCleanProvenance(),
          audit: { mean_ocr_confidence: 0.94 },
        };
      },
    };

    const svc = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor: twoPassExtractor,
      embedder,
      clock,
    });

    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const upload = await svc.intakeUpload("user-1", png, "Asia/Jakarta");
    expect(upload.status).toBe(202);
    const saved = await svc.processReceiptJob(upload.receipt!.id, "user-1");
    expect(callNum).toBe(2);
    expect(saved?.status).toBe("needs_review");

    const audit = (saved?.raw_extraction_json as { _audit?: Record<string, unknown> } | undefined)?._audit;
    const prov = audit?.provenance as ExtractionProvenance | undefined;
    const stpGateAudit = audit?.stp_gate as { approved: boolean; block_reasons: string[] } | undefined;
    expect(prov?.used_retry_merge).toBe(true);
    expect(stpGateAudit?.approved).toBe(false);
    expect(stpGateAudit?.block_reasons).toContain("retry_pass_merged");
  });
});

describe("Pillar B: Held-Out Corpus Splits & Real Precision-Coverage Metrics", () => {
  test("assignCorpusSplits separates unlabeled smoke, pins legacy dev files, avoids merchant leakage, and is deterministic", () => {
    const entries: ManifestEvalEntry[] = [
      {
        filename: "id-full-kenangan-1.jpg",
        source: "mousserlane/id_receipt_dataset",
        ground_truth: { merchant: "Kopi Kenangan", date: "2026-01-01", items: [], raw_gt_parse: { total: 25000 } },
      },
      {
        filename: "nota-1.jpg",
        source: "github:Ibnu/Nota-Dataset",
        ground_truth: null,
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        filename: `srd-${idx}.jpg`,
        source: "docjay131/receipts-ocr-dataset",
        ground_truth: {
          merchantName: idx < 4 ? "Five Guys" : `Cafe Merchant ${idx}`,
          date: "03/15/2025",
          total: 25.5,
        },
      })),
    ];

    const legacy = identifyLegacyTunedFilenames(entries);
    expect(legacy.has("id-full-kenangan-1.jpg")).toBe(true);
    expect(legacy.has("nota-1.jpg")).toBe(true);

    const run1 = assignCorpusSplits(entries, legacy);
    const run2 = assignCorpusSplits(entries, legacy);
    expect(run1).toEqual(run2);
    expect(run1["nota-1.jpg"]).toBe("unlabeled_smoke");
    expect(run1["id-full-kenangan-1.jpg"]).toBe("dev");

    // All receipts from the same merchant must stay in the exact same split (zero merchant leakage)
    const fiveGuysSplits = new Set([run1["srd-0.jpg"], run1["srd-1.jpg"], run1["srd-2.jpg"], run1["srd-3.jpg"]]);
    expect(fiveGuysSplits.size).toBe(1);
  });

  test("parseGtDateToIso parses ISO, DMY, US MDY, Indonesian months, and rejects wrong day/month in same year", () => {
    expect(parseGtDateToIso("2025-11-18")).toBe("2025-11-18");
    expect(parseGtDateToIso("18/11/2025", "mousserlane/id_receipt_dataset")).toBe("2025-11-18");
    expect(parseGtDateToIso("11/05/2025", "docjay131/receipts-ocr-dataset")).toBe("2025-11-05");
    expect(parseGtDateToIso("12 Agu 2025")).toBe("2025-08-12");
    expect(parseGtDateToIso("18 Nov 2025")).toBe("2025-11-18");
    expect(parseGtDateToIso("99/99/2025")).toBeNull();

    const entry: ManifestEvalEntry = {
      filename: "date-check.jpg",
      source: "mousserlane/id_receipt_dataset",
      ground_truth: {
        merchant: "Fore Coffee",
        date: "2025-11-18",
        items: [{ name: "Classic Milo", price: 25000 }],
        raw_gt_parse: { total: 25000 },
      },
    };
    const ext = makeCleanExtraction({ merchant_name: "Fore Coffee", purchase_local_date: "2025-01-01" });
    const stp = evaluateAutoVerifyGate(ext, makeCleanProvenance(), { now: NOW });
    const rec = evaluateSingleReceipt(entry, "val", ext, makeCleanProvenance(), stp, TODAY);
    expect(rec.date_ok).toBe(false);
    expect(rec.false_verified_core).toBe(true);
  });

  test("matchMerchantName blocks false single-token overlap and matches legal entity alias", () => {
    expect(matchMerchantName("Indah Jaya", "Cafe Indah")).toBe(false);
    expect(matchMerchantName("PT Fore Kopi Indonesia", "Fore Coffee")).toBe(true);
    expect(matchMerchantName("PT Fore Kopi Indonesia", "Fore Kopi")).toBe(true);
    expect(matchMerchantName("Bakmi GM Kemang", "Bakmi GM")).toBe(true);
  });

  test("scoreLineItems computes greedy 1-to-1 precision, recall, and F1", () => {
    const expected = [
      { name: "Nasi Goreng", price: 25000, quantity: 1 },
      { name: "Es Teh Manis", price: 8000, quantity: 1 },
    ];

    const perfect = scoreLineItems(
      [
        { raw_name: "Nasi Goreng", line_total: 25000 },
        { raw_name: "Es Teh Manis", line_total: 8000 },
      ],
      expected,
      "IDR",
    );
    expect(perfect.item_count_exact).toBe(true);
    expect(perfect.f1).toBe(1);

    const partial = scoreLineItems(
      [
        { raw_name: "Nasi Goreng", line_total: 25000 },
        { raw_name: "Es Teh Manis", line_total: 12000 }, // wrong price
        { raw_name: "Hallucinated Footer", line_total: 1000 },
      ],
      expected,
      "IDR",
    );
    expect(partial.item_count_exact).toBe(false);
    expect(partial.tp).toBe(1);
    expect(partial.fp).toBe(2);
    expect(partial.fn).toBe(1);
    expect(partial.precision).toBeCloseTo(1 / 3, 3);
    expect(partial.recall).toBeCloseTo(0.5, 3);
    expect(partial.f1).toBeCloseTo(0.4, 3);
  });

  test("aggregateEvalReport excludes unlabeled_smoke from GT, computes FAVR/ECE/curve, and fails gate on any false verify", () => {
    const makeRecord = (partial: Partial<EvalRecord> & { filename: string; split: CorpusSplit }): EvalRecord => ({
      source: "mousserlane/id_receipt_dataset",
      has_gt: partial.split !== "unlabeled_smoke",
      error: null,
      auto_verified: false,
      arithmetic_verified: true,
      structural_stp_eligible: true,
      gate_confidence: 0.9,
      block_reasons: [],
      total_source: "unique_explicit",
      merchant_ok: true,
      total_ok: true,
      date_ok: true,
      currency_ok: true,
      item_score: {
        item_count_exact: true,
        item_count_abs_err: 0,
        tp: 1,
        fp: 0,
        fn: 0,
        precision: 1,
        recall: 1,
        f1: 1,
      },
      false_verified_total: false,
      false_verified_core: false,
      problems: [],
      ...partial,
    });

    const records: EvalRecord[] = [
      makeRecord({ filename: "val-1.jpg", split: "val", auto_verified: true, gate_confidence: 0.96, total_ok: true }),
      makeRecord({
        filename: "val-2.jpg",
        split: "val",
        auto_verified: true,
        gate_confidence: 0.9,
        total_ok: false,
        false_verified_total: true,
        false_verified_core: true,
      }),
      makeRecord({
        filename: "val-3.jpg",
        split: "val",
        auto_verified: false,
        gate_confidence: 0.8,
        total_ok: true,
      }),
      makeRecord({
        filename: "smoke-1.jpg",
        source: "github:Ibnu/Nota-Dataset",
        split: "unlabeled_smoke",
        has_gt: false,
        auto_verified: true,
        merchant_ok: null,
        total_ok: null,
        date_ok: null,
        currency_ok: null,
      }),
    ];

    const report = aggregateEvalReport(records);
    expect(report.overall.n).toBe(3); // unlabeled_smoke excluded from GT!
    expect(report.overall.auto_verified).toBe(2);
    expect(report.overall.false_verified_total).toBe(1);
    expect(report.overall.favr_total).toBe(0.5);
    expect(report.overall.safe_stp_coverage).toBeCloseTo(1 / 3, 3);
    expect(report.unlabeled_smoke.n).toBe(1);
    expect(report.ece).not.toBeNull();
    expect(report.gate_passed).toBe(false);

    // Monotonic precision curve check at 0.95 cutoff (val-2 at 0.90 is filtered out)
    const pt95 = report.precision_coverage_curve.find((p) => p.cutoff === 0.95);
    expect(pt95?.auto_verified).toBe(1);
    expect(pt95?.false_verified_total).toBe(0);
    expect(pt95?.precision).toBe(1);
  });
});
