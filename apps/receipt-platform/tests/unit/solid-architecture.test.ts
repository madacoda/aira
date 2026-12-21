import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runLocalToolOrchestrator } from "../../src/lib/ai/local-agent";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import { buildItemSearchText, normalizeMerchantName } from "../../src/lib/cv/schema";
import { addDaysToIsoDate, getLocalParts } from "../../src/lib/dates/resolve";
import { type InsightRule } from "../../src/lib/insights/rules";
import type {
  AuditLogPort,
  ClockPort,
  CreatePendingReceiptInput,
  FoodGateDecision,
  FoodSearchResult,
  JobQueuePort,
  ReceiptInsightRecord,
  ReceiptJobRecord,
  ReceiptListFilter,
  ReceiptMutationPort,
  ReceiptQueryPort,
  ReceiptRecord,
  ReceiptWithItems,
  RejectionSampleInput,
  SaveExtractionInput,
  SpendingInsightsResult,
  SpendingSummaryResult,
  StoragePort,
  UserVerificationPatch,
  VisionExtractorPort,
} from "../../src/lib/ports";
import { ReceiptDomainService } from "../../src/lib/receipts/service";
import sharp from "sharp";

function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

class FixedClock implements ClockPort {
  constructor(private readonly iso: string) {}
  now(): Date {
    return new Date(this.iso);
  }
}

class InMemoryStorage implements StoragePort {
  private readonly store = new Map<string, Buffer>();
  async put(key: string, data: Buffer): Promise<void> {
    this.store.set(key, data);
  }
  async get(key: string): Promise<Buffer> {
    const v = this.store.get(key);
    if (!v) throw new Error(`Missing key ${key}`);
    return v;
  }
  async exists(key: string): Promise<boolean> {
    return this.store.has(key);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

class InMemoryReceiptRepo implements ReceiptQueryPort, ReceiptMutationPort, JobQueuePort {
  receipts = new Map<string, ReceiptWithItems & { vectors: Array<{ model: string; vector: number[] } | null> }>();
  jobs = new Map<string, ReceiptJobRecord>();
  private seq = 1;

  async ping(): Promise<boolean> {
    return true;
  }
  async findBySha256(userId: string, sha256: string): Promise<ReceiptRecord | null> {
    for (const r of this.receipts.values()) {
      if (r.user_id === userId && r.file_sha256 === sha256 && r.status !== "failed") return r;
    }
    return null;
  }
  async listReceipts(userId: string, filter: ReceiptListFilter) {
    const items = [...this.receipts.values()].filter((r) => r.user_id === userId && (!filter.status || r.status === filter.status));
    return { items, total: items.length, page: 1, limit: 25 };
  }
  async getReceiptDetail(userId: string, receiptId: string): Promise<ReceiptWithItems | null> {
    const r = this.receipts.get(receiptId);
    return r && r.user_id === userId ? r : null;
  }
  async countPendingReview(userId: string, startDate?: string, endDate?: string): Promise<number> {
    return [...this.receipts.values()].filter(
      (r) =>
        r.user_id === userId &&
        ["pending", "processing", "needs_review"].includes(r.status) &&
        (!startDate || !endDate || (r.purchase_local_date >= startDate && r.purchase_local_date <= endDate)),
    ).length;
  }
  async getPurchasesByDateRange(
    userId: string,
    input: { start_date: string; end_date: string; include_unverified?: boolean },
  ) {
    const allowed = input.include_unverified ? ["verified", "needs_review"] : ["verified"];
    const receipts = [...this.receipts.values()].filter(
      (r) =>
        r.user_id === userId &&
        allowed.includes(r.status) &&
        r.purchase_local_date >= input.start_date &&
        r.purchase_local_date <= input.end_date,
    );
    return {
      count: receipts.length,
      pending_review_count: await this.countPendingReview(userId, input.start_date, input.end_date),
      receipts,
    };
  }
  async getSpendingSummary(
    userId: string,
    input: { start_date: string; end_date: string },
  ): Promise<SpendingSummaryResult> {
    const byCurr = new Map<string, SpendingSummaryResult["by_currency"][number]>();
    const breakdownMap = new Map<string, SpendingSummaryResult["breakdown"][number]>();
    for (const r of this.receipts.values()) {
      if (r.user_id !== userId || r.status !== "verified") continue;
      if (r.purchase_local_date < input.start_date || r.purchase_local_date > input.end_date) continue;
      const cur = byCurr.get(r.currency) ?? {
        currency: r.currency,
        receipt_count: 0,
        food_subtotal: 0,
        discounts: 0,
        delivery_fees: 0,
        service_fees: 0,
        taxes: 0,
        tips: 0,
        grand_total: 0,
      };
      cur.receipt_count += 1;
      cur.food_subtotal += r.subtotal;
      cur.discounts += r.discount_amount;
      cur.delivery_fees += r.delivery_fee;
      cur.service_fees += r.service_fee;
      cur.taxes += r.tax_amount;
      cur.tips += r.tip_amount;
      cur.grand_total += r.total_amount;
      byCurr.set(r.currency, cur);

      const bk = `${r.currency}:${r.merchant_name}`;
      const b = breakdownMap.get(bk) ?? {
        currency: r.currency,
        group_key: r.merchant_name,
        receipt_count: 0,
        food_subtotal: 0,
        grand_total: 0,
      };
      b.receipt_count += 1;
      b.food_subtotal += r.subtotal;
      b.grand_total += r.total_amount;
      breakdownMap.set(bk, b);
    }
    return {
      range: { start_date: input.start_date, end_date: input.end_date },
      pending_review_count: await this.countPendingReview(userId, input.start_date, input.end_date),
      by_currency: [...byCurr.values()],
      breakdown: [...breakdownMap.values()],
    };
  }
  async searchFoodPurchases(
    userId: string,
    input: { query: string; start_date?: string; end_date?: string; limit?: number; queryEmbedding?: number[] | null; maxCosineDistance?: number },
  ): Promise<FoodSearchResult> {
    const start = input.start_date ?? "2015-01-01";
    const end = input.end_date ?? "2099-12-31";
    const maxDist = input.maxCosineDistance ?? 0.48;
    const matches: FoodSearchResult["matches"] = [];
    for (const r of this.receipts.values()) {
      if (r.user_id !== userId || r.status !== "verified") continue;
      if (r.purchase_local_date < start || r.purchase_local_date > end) continue;
      r.items.forEach((item, idx) => {
        const v = r.vectors[idx]?.vector;
        const cosDist = input.queryEmbedding && v ? 1 - cosineSim(input.queryEmbedding, v) : 1;
        const lex = item.search_text.toLowerCase().includes(input.query.toLowerCase());
        if (lex || cosDist <= maxDist) {
          matches.push({
            receipt_id: r.id,
            merchant_name: r.merchant_name,
            platform: r.platform,
            purchase_local_date: r.purchase_local_date,
            currency: r.currency,
            raw_name: item.raw_name,
            canonical_name: item.canonical_name,
            quantity: item.quantity,
            line_total: item.line_total,
            match_source: [ ...(cosDist <= maxDist ? ["semantic"] : []), ...(lex ? ["lexical"] : []) ],
            cosine_distance: cosDist,
            rrf_score: 1 / (60 + matches.length + 1),
          });
        }
      });
    }
    return {
      search_mode: input.queryEmbedding ? "hybrid_rrf" : "lexical_fallback",
      pending_review_count: await this.countPendingReview(userId, start, end),
      matches: matches.slice(0, input.limit ?? 15),
      unique_merchants: [...new Set(matches.map((m) => m.merchant_name))],
    };
  }
  async getSpendingInsights(): Promise<SpendingInsightsResult> {
    return {
      range: { start_date: "2026-01-01", end_date: "2026-12-31" },
      sample_size: this.receipts.size,
      pending_review_count: 0,
      top_merchants: [],
      fee_leakage_by_currency: [],
      meal_period_split: [],
      daily_series: [],
      category_totals: [],
      anomalies: [],
    };
  }
  async findYearsWithMonthDay(userId: string, month: number, day: number): Promise<string[]> {
    const suffix = `-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return [...this.receipts.values()]
      .filter((r) => r.user_id === userId && r.status === "verified" && r.purchase_local_date.endsWith(suffix))
      .map((r) => r.purchase_local_date);
  }
  async getTrailingSpendBaseline(): Promise<number[]> {
    return [];
  }

  async createPendingReceiptWithJob(input: CreatePendingReceiptInput) {
    const id = `00000000-0000-4000-8000-${String(this.seq++).padStart(12, "0")}`;
    const nowIso = new Date().toISOString();
    const receipt: ReceiptWithItems & { vectors: Array<{ model: string; vector: number[] } | null> } = {
      id,
      user_id: input.user_id,
      merchant_name: input.merchant_name,
      merchant_normalized: normalizeMerchantName(input.merchant_name),
      platform: "other",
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
      created_at: nowIso,
      updated_at: nowIso,
      items: [],
      insight: null,
      job: null,
      vectors: [],
    };
    const job: ReceiptJobRecord = {
      id: `job-${id}`,
      receipt_id: id,
      status: "queued",
      attempts: 0,
      max_attempts: 3,
      next_run_at: nowIso,
      locked_at: null,
      last_error: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    this.receipts.set(id, receipt);
    this.jobs.set(job.id, job);
    return { receipt, job };
  }
  async markReceiptProcessing(receiptId: string): Promise<void> {
    const r = this.receipts.get(receiptId);
    if (r) r.status = "processing";
  }
  async saveExtractionResult(input: SaveExtractionInput): Promise<ReceiptWithItems> {
    const r = this.receipts.get(input.receipt_id)!;
    const e = input.extraction;
    Object.assign(r, {
      merchant_name: e.merchant_name,
      merchant_normalized: normalizeMerchantName(e.merchant_name),
      platform: e.platform,
      purchase_local_date: e.purchase_local_date,
      purchase_local_time: e.purchase_local_time,
      purchased_at: input.purchased_at,
      currency: e.currency,
      subtotal: e.subtotal,
      discount_amount: e.discount_amount,
      delivery_fee: e.delivery_fee,
      service_fee: e.service_fee,
      tax_amount: e.tax_amount,
      tax_inclusive: Boolean(e.tax_inclusive),
      tip_amount: e.tip_amount,
      total_amount: e.total_amount,
      arithmetic_verified: input.arithmetic_verified,
      status: input.status,
      raw_extraction_json: input.raw_extraction_json,
      food_evidence: input.food_gate?.tier ?? null,
      doc_type: input.food_gate?.doc_type ?? null,
      non_food_amount: input.food_gate?.non_food_amount ?? 0,
      items: e.items.map((item, idx) => ({
        ...item,
        id: `item-${r.id}-${idx}`,
        receipt_id: r.id,
        user_id: input.user_id,
        purchase_local_date: e.purchase_local_date,
        search_text: buildItemSearchText(e.merchant_name, item),
        embedding_model: input.embeddings[idx]?.model ?? null,
        created_at: r.created_at,
      })),
      insight: { ...input.insight, id: `ins-${r.id}`, receipt_id: r.id, created_at: r.created_at } as ReceiptInsightRecord,
      vectors: input.embeddings,
    });
    return r;
  }
  async applyUserVerification(userId: string, receiptId: string, patch: UserVerificationPatch) {
    const r = this.receipts.get(receiptId);
    if (!r || r.user_id !== userId) return null;
    r.merchant_name = patch.merchant_name;
    r.merchant_normalized = normalizeMerchantName(patch.merchant_name);
    r.platform = patch.platform;
    r.purchase_local_date = patch.purchase_local_date;
    r.purchase_local_time = patch.purchase_local_time;
    r.purchased_at = patch.purchased_at;
    r.currency = patch.currency;
    r.subtotal = patch.subtotal;
    r.discount_amount = patch.discount_amount;
    r.delivery_fee = patch.delivery_fee;
    r.service_fee = patch.service_fee;
    r.tax_amount = patch.tax_amount;
    if (patch.tax_inclusive !== undefined) r.tax_inclusive = patch.tax_inclusive;
    r.tip_amount = patch.tip_amount;
    r.total_amount = patch.total_amount;
    r.payment_method = patch.payment_method;
    r.arithmetic_verified = patch.arithmetic_verified;
    r.edited_by_user = true;
    r.status = patch.approve ? "verified" : "needs_review";
    r.insight = { ...patch.insight, id: `ins-${r.id}`, receipt_id: r.id, created_at: r.created_at } as ReceiptInsightRecord;
    return r;
  }
  async markReceiptFailed(receiptId: string, reason: string): Promise<void> {
    const r = this.receipts.get(receiptId);
    if (r) {
      r.status = "failed";
      r.failure_reason = reason;
    }
  }
  async markReceiptRejected(receiptId: string, reason: string, gate: FoodGateDecision): Promise<void> {
    const r = this.receipts.get(receiptId);
    if (r) {
      r.status = "failed";
      r.failure_reason = reason;
      r.food_evidence = gate.tier;
      r.doc_type = gate.doc_type;
    }
  }
  async deleteReceipt(userId: string, receiptId: string) {
    const r = this.receipts.get(receiptId);
    if (!r || r.user_id !== userId) return { deleted: false };
    this.receipts.delete(receiptId);
    return { deleted: true, file_object_key: r.file_object_key, thumbnail_key: r.thumbnail_key };
  }
  async updateItemEmbeddings(): Promise<void> {}
  async listItemsNeedingEmbedding() {
    return [];
  }
  async claimNextJob() {
    return null;
  }
  async markJobSucceeded() {}
  async markJobRetryOrFailed() {
    return "failed" as const;
  }
  async recoverStaleLocks() {
    return 0;
  }
  async retryReceipt() {
    return "not_found" as const;
  }
}

describe("SOLID Architecture & Ponytail Hygiene", () => {
  test("DIP offline E2E runs upload -> extract -> insights -> all 3 mandatory queries with zero network", async () => {
    const repo = new InMemoryReceiptRepo();
    const storage = new InMemoryStorage();
    const embedder = new LocalSemanticEmbedder();
    const clock = new FixedClock("2026-12-19T12:00:00+07:00");
    const today = getLocalParts(clock.now(), "Asia/Jakarta").date;
    const yesterday = addDaysToIsoDate(today, -1);

    let customRuleRan = false;
    const customRule: InsightRule = {
      id: "custom_test_rule",
      apply: (_ctx, draft) => {
        customRuleRan = true;
        draft.notes.push("OCP custom rule executed.");
      },
    };

    const fakeExtractor: VisionExtractorPort = {
      name: "fake-vlm",
      extract: async () => ({
        provider: "fake-vlm",
        model: "stub-1",
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: "Burger Shack",
          platform: "grabfood",
          order_reference: "ORD-1",
          purchase_local_date: yesterday,
          purchase_local_time: "12:15:00",
          currency: "IDR",
          subtotal: 50000,
          discount_amount: 0,
          delivery_fee: 10000,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 60000,
          payment_method: "GoPay",
          items: [
            {
              raw_name: "Big Mac",
              canonical_name: "hamburger",
              category: "entree",
              food_tags: ["hamburger", "burger"],
              quantity: 1,
              unit_price: 50000,
              line_total: 50000,
              modifiers: [],
              confidence: 0.96,
            },
          ],
          overall_confidence: 0.95,
          extraction_notes: null,
        },
      }),
    };

    const service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor: fakeExtractor,
      embedder,
      clock,
      insightRules: [customRule],
    });

    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const upload = await service.intakeUpload("user-1", png, "Asia/Jakarta");
    expect(upload.status).toBe(202);
    const saved = await service.processReceiptJob(upload.receipt!.id, "user-1");
    expect(saved?.status).toBe("verified");
    expect(customRuleRan).toBe(true);
    expect(saved?.insight?.summary_text).toContain("OCP custom rule executed.");

    // Duplicate upload rejected cleanly
    const dup = await service.intakeUpload("user-1", png, "Asia/Jakarta");
    expect(dup.status).toBe(409);

    const toolDeps = { queries: repo, embedder, clock, userId: "user-1", defaultTimezone: "Asia/Jakarta" };
    const r1 = await runLocalToolOrchestrator("What food did i buy yesterday", toolDeps);
    expect(r1.text).toContain("Big Mac");
    const r2 = await runLocalToolOrchestrator("Give me total expenses for food on 18 December", toolDeps);
    expect(r2.text).toContain("IDR 60,000");
    const r3 = await runLocalToolOrchestrator("Where did i buy hamburger from last 7 day", toolDeps);
    expect(r3.text).toContain("Burger Shack");
  });

  test("ReceiptDomainService uses raw fast path for rapid_ocr->local_ocr extractor", async () => {
    const repo = new InMemoryReceiptRepo();
    const storage = new InMemoryStorage();
    const embedder = new LocalSemanticEmbedder();
    const clock = new FixedClock("2026-12-19T12:00:00+07:00");
    const seenInputs: Array<{
      pageBuf: Buffer;
      origBuf?: Buffer;
      isDigital?: boolean;
    }> = [];

    const extractor: VisionExtractorPort = {
      name: "rapid_ocr->local_ocr",
      extract: async (input) => {
        seenInputs.push({
          pageBuf: input.pages[0]!.buffer,
          origBuf: input.originalImageBuffer,
          isDigital: input.isDigitalScreenshot,
        });
        return {
          provider: "rapid_ocr",
          model: "stub",
          extraction: {
            is_food_receipt: true,
            rejection_reason: null,
            merchant_name: "Fast Path Cafe",
            platform: "pos_thermal",
            order_reference: null,
            purchase_local_date: "2026-12-19",
            purchase_local_time: "12:00:00",
            currency: "IDR",
            subtotal: 20000,
            discount_amount: 0,
            delivery_fee: 0,
            service_fee: 0,
            tax_amount: 0,
            tip_amount: 0,
            total_amount: 20000,
            payment_method: "QRIS",
            items: [
              {
                raw_name: "Kopi",
                canonical_name: "coffee",
                category: "beverage",
                food_tags: ["coffee"],
                quantity: 1,
                unit_price: 20000,
                line_total: 20000,
                modifiers: [],
                confidence: 0.95,
              },
            ],
            overall_confidence: 0.95,
            extraction_notes: null,
          },
        };
      },
    };

    const service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor,
      embedder,
      clock,
    });

    const png = await sharp({
      create: { width: 120, height: 120, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const upload = await service.intakeUpload("user-1", png, "Asia/Jakarta");
    expect(upload.status).toBe(202);
    await service.processReceiptJob(upload.receipt!.id, "user-1");

    expect(seenInputs.length).toBe(1);
    expect(seenInputs[0]!.pageBuf.equals(png)).toBe(true);
    expect(seenInputs[0]!.origBuf?.equals(png)).toBe(true);
    expect(seenInputs[0]!.isDigital).toBeUndefined();
  });

  test("LSP embedder handles empty arrays and projects burger synonyms tightly while separating coffee", async () => {
    const emb = new LocalSemanticEmbedder();
    expect(await emb.embed([])).toEqual([]);
    const [hamburger, bigMac, whopper, icedLatte] = await emb.embed([
      "hamburger",
      "McDonald's Big Mac burger beef",
      "Burger King Whopper Jr.",
      "Kopi Kenangan Iced Latte coffee",
    ]);
    expect(hamburger!.length).toBe(768);
    expect(1 - cosineSim(hamburger!, bigMac!)).toBeLessThan(0.2);
    expect(1 - cosineSim(hamburger!, whopper!)).toBeLessThan(0.2);
    expect(1 - cosineSim(hamburger!, icedLatte!)).toBeGreaterThan(0.8);
  });

  test("Ponytail dependency hygiene: no pino, pdf-to-img, or file-type in package.json", () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const forbidden of ["pino", "pino-pretty", "thread-stream", "pdf-to-img", "pdfjs-dist", "@napi-rs/canvas", "file-type", "recharts", "@ai-sdk/google", "drizzle-orm", "@ai-sdk/react"]) {
      expect(all[forbidden]).toBeUndefined();
    }
  });

  test("verifyAndEditReceipt persists verified unknown merchant when merchant_unknown is true", async () => {
    const repo = new InMemoryReceiptRepo();
    const storage = new InMemoryStorage();
    const embedder = new LocalSemanticEmbedder();
    const clock = new FixedClock("2026-12-20T12:00:00+07:00");
    const extractor: VisionExtractorPort = {
      name: "fake-vlm",
      extract: async () => ({
        provider: "fake-vlm",
        model: "stub-1",
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: "",
          platform: "pos_thermal",
          order_reference: null,
          purchase_local_date: "2026-12-20",
          purchase_local_time: "12:00:00",
          currency: "IDR",
          subtotal: 30000,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 30000,
          payment_method: "QRIS",
          items: [
            {
              raw_name: "Nasi Uduk",
              canonical_name: "rice",
              category: "entree",
              food_tags: ["rice"],
              quantity: 1,
              unit_price: 30000,
              line_total: 30000,
              modifiers: [],
              confidence: 0.9,
            },
          ],
          overall_confidence: 0.9,
          extraction_notes: null,
        },
      }),
    };

    const service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor,
      embedder,
      clock,
    });

    const png = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const upload = await service.intakeUpload("user-1", png, "Asia/Jakarta");
    expect(upload.status).toBe(202);
    const id = upload.receipt!.id;
    await service.processReceiptJob(id, "user-1");

    const res = await service.verifyAndEditReceipt("user-1", id, {
      merchant_name: "",
      merchant_unknown: true,
      platform: "pos_thermal",
      purchase_local_date: "2026-12-20",
      purchase_local_time: "12:00:00",
      currency: "IDR",
      subtotal: 30000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 30000,
      payment_method: "QRIS",
      items: [
        {
          raw_name: "Nasi Uduk",
          canonical_name: "rice",
          category: "entree",
          food_tags: ["rice"],
          quantity: 1,
          unit_price: 30000,
          line_total: 30000,
          modifiers: [],
          confidence: 1,
        },
      ],
      approve: true,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.status).toBe("verified");
    expect(res.data.edited_by_user).toBe(true);
    expect(res.data.merchant_name).toBe("");
    expect(res.data.merchant_normalized).toBe("");
    expect(res.data.insight?.summary_text).toContain("Unknown merchant");
  });
});

describe("Food gate in the receipt service (P0.2, P3.5)", () => {
  const WORKSHOP_OCR = [
    "BENGKEL SUMBER LANCAR",
    "Jl. Raya Gunung Contoh No. 46 HP. 081200000000",
    "Invoice Bill to : Fulan Samaran",
    "No. Rangka : MHKA0AA0AAA000000",
    "Bumper Depan 1 Rp 850.000",
    "Grille Radiator 1 Rp 300.000",
    "Jumlah Total Rp 1.150.000",
  ].join("\n");

  const item = (raw_name: string, line_total: number, category: FoodCategoryName = "other") => ({
    raw_name,
    canonical_name: raw_name.toLowerCase(),
    category,
    food_tags: [],
    quantity: 1,
    unit_price: line_total,
    line_total,
    modifiers: [],
    confidence: 0.95,
  });
  type FoodCategoryName = SaveExtractionInput["extraction"]["items"][number]["category"];

  const extractorReturning = (
    merchant: string,
    items: ReturnType<typeof item>[],
    rawOcrText: string,
    over: Partial<SaveExtractionInput["extraction"]> = {},
  ): VisionExtractorPort => {
    const total = items.reduce((s, i) => s + i.line_total, 0);
    return {
      name: "fake-vlm",
      extract: async () => ({
        provider: "fake-vlm",
        model: "stub-1",
        rawOcrText,
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: merchant,
          platform: "other",
          order_reference: null,
          purchase_local_date: "2026-12-18",
          purchase_local_time: "12:00:00",
          currency: "IDR",
          subtotal: total,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: total,
          payment_method: null,
          items,
          overall_confidence: 0.97,
          extraction_notes: null,
          ...over,
        },
      }),
    };
  };

  async function run(extractor: VisionExtractorPort, opts: { mode?: "shadow" | "review" | "enforce"; failSample?: boolean } = {}) {
    const repo = new InMemoryReceiptRepo();
    const storage = new InMemoryStorage();
    const samples: RejectionSampleInput[] = [];
    const audits: unknown[] = [];
    const service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor,
      embedder: new LocalSemanticEmbedder(),
      clock: new FixedClock("2026-12-19T12:00:00+07:00"),
      foodGateMode: opts.mode,
      auditLogs: {
        record: async (entry: unknown) => {
          audits.push(entry);
        },
      } as unknown as AuditLogPort,
      rejectionSamples: {
        recordRejectionSample: async (input) => {
          if (opts.failSample) throw new Error("db down");
          samples.push(input);
        },
        purgeExpiredRejectionSamples: async () => 0,
        disputeRejection: async () => false,
        listRejectionSamplesForReview: async () => [],
        labelRejectionSample: async () => false,
      },
    });
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .png()
      .toBuffer();
    const upload = await service.intakeUpload("user-1", png, "Asia/Jakarta");
    const receiptId = upload.receipt!.id;
    const fileKey = upload.receipt!.file_object_key;
    const saved = await service.processReceiptJob(receiptId, "user-1");
    return { repo, storage, samples, audits, saved, receiptId, fileKey, service, png };
  }

  test("U01/U19 workshop invoice from a vision model is rejected, image deleted, masked sample kept, audit has no text", async () => {
    const r = await run(extractorReturning("BENGKEL SUMBER LANCAR", [item("Bumper Depan", 850000), item("Grille Radiator", 300000)], WORKSHOP_OCR));
    expect(r.saved).toBeNull();
    const row = r.repo.receipts.get(r.receiptId)!;
    expect(row.status).toBe("failed");
    expect(row.food_evidence).toBe("not_food");
    expect(row.failure_reason).toContain("Only food receipts are supported");
    expect(row.failure_reason).toContain("workshop");
    expect(await r.storage.exists(r.fileKey)).toBe(false);

    expect(r.samples).toHaveLength(1);
    expect(r.samples[0]!.masked_text).toContain("Bumper Depan");
    expect(r.samples[0]!.masked_text).not.toContain("Fulan");
    expect(r.samples[0]!.masked_text).not.toContain("081200000000");
    expect(r.samples[0]!.masked_text).not.toContain("MHKA0AA0");

    const auditText = JSON.stringify(r.audits);
    expect(auditText).toContain("doc:automotive");
    expect(auditText).not.toContain("Fulan");
    expect(auditText).not.toContain("Bumper");
  });

  test("L03 a failing sample store never blocks the reject", async () => {
    const r = await run(extractorReturning("BENGKEL SUMBER LANCAR", [item("Bumper Depan", 850000), item("Radiator", 300000)], WORKSHOP_OCR), { failSample: true });
    expect(r.repo.receipts.get(r.receiptId)!.status).toBe("failed");
    expect(await r.storage.exists(r.fileKey)).toBe(false);
  });

  test("a rejected upload can be uploaded again after a rule fix (no duplicate block)", async () => {
    const r = await run(extractorReturning("BENGKEL SUMBER LANCAR", [item("Bumper Depan", 850000), item("Radiator", 300000)], WORKSHOP_OCR));
    const again = await r.service.intakeUpload("user-1", r.png, "Asia/Jakarta");
    expect(again.status).toBe(202);
  });

  test("shadow mode logs only: the same workshop invoice is saved as before", async () => {
    const r = await run(extractorReturning("BENGKEL SUMBER LANCAR", [item("Bumper Depan", 850000), item("Radiator", 300000)], WORKSHOP_OCR), { mode: "shadow" });
    expect(r.saved).not.toBeNull();
    expect(r.saved!.food_evidence).toBe("not_food");
    expect(await r.storage.exists(r.fileKey)).toBe(true);
  });

  test("review mode sends non-food to review instead of rejecting", async () => {
    const r = await run(extractorReturning("BENGKEL SUMBER LANCAR", [item("Bumper Depan", 850000), item("Radiator", 300000)], WORKSHOP_OCR), { mode: "review" });
    expect(r.saved!.status).toBe("needs_review");
    expect(await r.storage.exists(r.fileKey)).toBe(true);
  });

  test("U09 hotel bill goes to review with food_not_confirmed, even with clean math", async () => {
    const r = await run(
      extractorReturning("HOTEL ARYADUTA", [item("Room Charge 1 night", 1200000), item("Breakfast Buffet", 150000)], "HOTEL ARYADUTA\nRoom Charge 1 night 1.200.000\nBreakfast Buffet 150.000\nTotal 1.350.000"),
    );
    expect(r.saved!.status).toBe("needs_review");
    expect(r.saved!.food_evidence).toBe("unsure");
    const audit = r.saved!.raw_extraction_json as { _audit: { stp_gate: { block_reasons: string[] } } };
    expect(audit._audit.stp_gate.block_reasons).toContain("food_not_confirmed");
  });

  test("U08 mixed basket is saved as food with non-food lines tagged and excluded from food spend", async () => {
    const r = await run(
      extractorReturning("Indomaret", [item("Indomie Goreng", 7000), item("Sabun Lifebuoy", 5500), item("Pasta Gigi Pepsodent", 12000, "entree")], "INDOMARET\nIndomie Goreng 7.000\nSabun Lifebuoy 5.500\nPasta Gigi Pepsodent 12.000\nTotal 24.500"),
    );
    expect(r.saved!.food_evidence).toBe("food");
    expect(r.saved!.non_food_amount).toBe(17500);
    expect(r.saved!.items.map((i) => i.category)).toEqual(["other", "non_food", "non_food"]);
  });

  test("unreadable upload keeps its image so the user can retry", async () => {
    const r = await run(extractorReturning("", [], "", { is_food_receipt: false, rejection_reason: "Image does not appear to contain a readable food receipt." }));
    const row = r.repo.receipts.get(r.receiptId)!;
    expect(row.status).toBe("failed");
    expect(row.food_evidence ?? null).toBeNull();
    expect(await r.storage.exists(r.fileKey)).toBe(true);
    expect(r.samples).toHaveLength(0);
  });
});
