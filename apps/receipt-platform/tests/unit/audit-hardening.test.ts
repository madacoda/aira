import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { POST as chatPost } from "../../src/app/api/chat/route";
import { POST as uploadPost } from "../../src/app/api/receipts/upload/route";
import { GET as parserGet, POST as parserPost } from "../../src/app/api/tools/parser-insight/route";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import { reviewStoredReceipt } from "../../src/lib/cv/reviewer";
import { buildItemSearchText, normalizeMerchantName } from "../../src/lib/cv/schema";
import { PayloadTooLargeError, readBoundedBody } from "../../src/lib/http/bounded-body";
import { runClaimedJob, type WorkerJobDeps } from "../../src/lib/jobs/worker";
import type {
  ClockPort,
  CreatePendingReceiptInput,
  JobQueuePort,
  ReceiptInsightRecord,
  ReceiptJobRecord,
  ReceiptMutationPort,
  ReceiptQueryPort,
  ReceiptWithItems,
  SaveExtractionInput,
  StoragePort,
  UserVerificationPatch,
  VisionExtractorPort,
} from "../../src/lib/ports";
import { ReceiptDomainService, shouldUseSidecarRawFastPath } from "../../src/lib/receipts/service";

function makeStreamInit(chunks: Uint8Array[], contentType: string): RequestInit {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
  return {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  };
}

function makeStreamRequest(url: string, chunks: Uint8Array[], contentType: string): Request {
  return new Request(url, makeStreamInit(chunks, contentType));
}

function makeStreamNextRequest(url: string, chunks: Uint8Array[], contentType: string): NextRequest {
  return new NextRequest(url, makeStreamInit(chunks, contentType) as ConstructorParameters<typeof NextRequest>[1]);
}

describe("Audit Hardening: Data Integrity, OOM Guards, Worker Resilience & Architecture", () => {
  test("readBoundedBody accepts small streams and aborts chunked streams exceeding maxBytes", async () => {
    const okReq = makeStreamRequest("http://localhost/test", [new Uint8Array(64), new Uint8Array(64)], "application/octet-stream");
    const okBuf = await readBoundedBody(okReq, 256);
    expect(okBuf.byteLength).toBe(128);

    const bigReq = makeStreamRequest(
      "http://localhost/test",
      [new Uint8Array(200), new Uint8Array(200), new Uint8Array(200)],
      "application/octet-stream",
    );
    await expect(readBoundedBody(bigReq, 300)).rejects.toBeInstanceOf(PayloadTooLargeError);

    const badHeaderReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "content-length": "999999999" },
      body: new Uint8Array(4),
    });
    await expect(readBoundedBody(badHeaderReq, 1024)).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  test("runClaimedJob records retry/terminal failures safely and never rejects if DB error logging fails", async () => {
    const job: ReceiptJobRecord = {
      id: "job-1",
      receipt_id: "rcpt-1",
      status: "running",
      attempts: 3,
      max_attempts: 3,
      next_run_at: new Date().toISOString(),
      locked_at: new Date().toISOString(),
      last_error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    let markedFailed = false;
    const terminalDeps: WorkerJobDeps = {
      userId: "user-1",
      service: {
        async processReceiptJob() {
          throw new Error("OCR sidecar timeout");
        },
      },
      jobs: {
        async markJobSucceeded() {},
        async markJobRetryOrFailed() {
          return "failed";
        },
      },
      mutations: {
        async markReceiptFailed() {
          markedFailed = true;
        },
      },
    };
    await expect(runClaimedJob(job, terminalDeps)).resolves.toBeUndefined();
    expect(markedFailed).toBe(true);

    // Even when DB failure persistence itself rejects, runClaimedJob swallows & logs instead of crashing the runtime
    const dbDownDeps: WorkerJobDeps = {
      userId: "user-1",
      service: {
        async processReceiptJob() {
          throw new Error("OCR failed");
        },
      },
      jobs: {
        async markJobSucceeded() {
          throw new Error("Connection terminated unexpectedly");
        },
        async markJobRetryOrFailed() {
          throw new Error("Postgres connection lost");
        },
      },
      mutations: {
        async markReceiptFailed() {
          throw new Error("Postgres connection lost");
        },
      },
    };
    await expect(runClaimedJob(job, dbDownDeps)).resolves.toBeUndefined();
  });

  test("verifyAndEditReceipt persists tax_inclusive=true end-to-end without reverting on reload", async () => {
    const receipts = new Map<string, ReceiptWithItems>();
    const files = new Map<string, Buffer>();
    const nowIso = "2026-12-20T12:00:00+07:00";

    const repo: ReceiptQueryPort & ReceiptMutationPort & JobQueuePort = {
      async findBySha256(userId, sha) {
        for (const r of receipts.values()) {
          if (r.user_id === userId && r.file_sha256 === sha) return r;
        }
        return null;
      },
      async listReceipts() {
        return { items: [], total: 0, page: 1, limit: 20 };
      },
      async getReceiptDetail(userId, id) {
        const r = receipts.get(id);
        return r && r.user_id === userId ? r : null;
      },
      async getPurchasesByDateRange() {
        return { count: 0, pending_review_count: 0, receipts: [] };
      },
      async getSpendingSummary() {
        return { range: { start_date: "2026-12-01", end_date: "2026-12-31" }, pending_review_count: 0, by_currency: [], breakdown: [] };
      },
      async searchFoodPurchases() {
        return { search_mode: "lexical_fallback", pending_review_count: 0, matches: [], unique_merchants: [] };
      },
      async getSpendingInsights() {
        return {
          range: { start_date: "2026-12-01", end_date: "2026-12-31" },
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
        const id = "rcpt-tax-1";
        const rec: ReceiptWithItems = {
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
          tax_inclusive: false,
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
        };
        receipts.set(id, rec);
        const job: ReceiptJobRecord = {
          id: "job-tax-1",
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
        return { receipt: rec, job };
      },
      async markReceiptProcessing() {},
      async saveExtractionResult(input: SaveExtractionInput) {
        const r = receipts.get(input.receipt_id)!;
        const e = input.extraction;
        Object.assign(r, {
          merchant_name: e.merchant_name,
          merchant_normalized: normalizeMerchantName(e.merchant_name),
          platform: e.platform,
          purchase_local_date: e.purchase_local_date,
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
          items: e.items.map((item, idx) => ({
            ...item,
            id: `item-${idx}`,
            receipt_id: r.id,
            user_id: input.user_id,
            purchase_local_date: e.purchase_local_date,
            search_text: buildItemSearchText(e.merchant_name, item),
            embedding_model: null,
            created_at: nowIso,
          })),
          insight: { ...input.insight, id: "ins-1", receipt_id: r.id, created_at: nowIso } as ReceiptInsightRecord,
        });
        return r;
      },
      async applyUserVerification(userId: string, receiptId: string, patch: UserVerificationPatch) {
        const r = receipts.get(receiptId);
        if (!r || r.user_id !== userId) return null;
        r.merchant_name = patch.merchant_name;
        r.subtotal = patch.subtotal;
        r.tax_amount = patch.tax_amount;
        if (patch.tax_inclusive !== undefined) r.tax_inclusive = patch.tax_inclusive;
        r.total_amount = patch.total_amount;
        r.edited_by_user = true;
        r.status = patch.approve ? "verified" : "needs_review";
        return r;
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
        return "failed";
      },
      async recoverStaleLocks() {
        return 0;
      },
      async retryReceipt() {
        return "not_found";
      },
    };

    const storage: StoragePort = {
      async put(k, d) {
        files.set(k, d);
      },
      async get(k) {
        return files.get(k)!;
      },
      async exists(k) {
        return files.has(k);
      },
      async delete(k) {
        files.delete(k);
      },
    };

    const extractor: VisionExtractorPort = {
      name: "fake-vlm",
      async extract() {
        return {
          provider: "fake-vlm",
          model: "stub-1",
          extraction: {
            is_food_receipt: true,
            rejection_reason: null,
            merchant_name: "Fore Coffee",
            platform: "pos_thermal",
            order_reference: null,
            purchase_local_date: "2026-12-19",
            purchase_local_time: "10:00:00",
            currency: "IDR",
            subtotal: 25000,
            discount_amount: 0,
            delivery_fee: 0,
            service_fee: 0,
            tax_amount: 2273,
            tax_inclusive: false, // OCR missed tax-inclusive flag
            tip_amount: 0,
            total_amount: 25000,
            payment_method: "QRIS",
            items: [
              {
                raw_name: "Iced Latte",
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
            overall_confidence: 0.92,
            extraction_notes: null,
          },
        };
      },
    };

    const clock: ClockPort = { now: () => new Date(nowIso) };
    const svc = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor,
      embedder: new LocalSemanticEmbedder(),
      clock,
    });

    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const up = await svc.intakeUpload("user-1", png, "Asia/Jakarta");
    expect(up.status).toBe(202);
    const id = up.receipt!.id;
    await svc.processReceiptJob(id, "user-1");

    const verified = await svc.verifyAndEditReceipt("user-1", id, {
      merchant_name: "Fore Coffee",
      platform: "pos_thermal",
      purchase_local_date: "2026-12-19",
      purchase_local_time: "10:00:00",
      currency: "IDR",
      subtotal: 25000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 2273,
      tax_inclusive: true,
      tip_amount: 0,
      total_amount: 25000,
      payment_method: "QRIS",
      items: [
        {
          raw_name: "Iced Latte",
          canonical_name: "coffee",
          category: "beverage",
          food_tags: ["coffee"],
          quantity: 1,
          unit_price: 25000,
          line_total: 25000,
          modifiers: [],
          confidence: 1,
        },
      ],
      approve: true,
    });

    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.data.tax_inclusive).toBe(true);
    expect(verified.data.status).toBe("verified");
    const reviewAfterReload = reviewStoredReceipt(verified.data, clock.now());
    expect(reviewAfterReload.math_summary.tax_inclusive).toBe(true);
    expect(reviewAfterReload.math_summary.balanced).toBe(true);
  });

  test("HEIC receipts bypass RapidOCR raw fast-path so OpenCV never receives raw HEIC bytes", async () => {
    expect(shouldUseSidecarRawFastPath("rapid_ocr", "image/jpeg")).toBe(true);
    expect(shouldUseSidecarRawFastPath("rapid_ocr", "image/png")).toBe(true);
    expect(shouldUseSidecarRawFastPath("rapid_ocr", "application/pdf")).toBe(false);
    expect(shouldUseSidecarRawFastPath("rapid_ocr", "image/heic")).toBe(false);
    expect(shouldUseSidecarRawFastPath("rapid_ocr->local_ocr", "image/heic")).toBe(false);

    const heicBytes = Buffer.from("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mockheicpayload");
    const heicId = "rcpt-heic-1";
    const storageMap = new Map<string, Buffer>([["receipts/user-1/test.heic", heicBytes]]);
    let extractorCalledWithRawHeic = false;

    const repo: ReceiptQueryPort & ReceiptMutationPort & JobQueuePort = {
      async findBySha256() {
        return null;
      },
      async listReceipts() {
        return { items: [], total: 0, page: 1, limit: 20 };
      },
      async getReceiptDetail(_userId, id) {
        if (id !== heicId) return null;
        return {
          id: heicId,
          user_id: "user-1",
          merchant_name: "Processing...",
          merchant_normalized: "processing",
          platform: "other",
          order_reference: null,
          purchase_local_date: "2026-12-20",
          purchase_local_time: null,
          purchased_at: null,
          receipt_timezone: "Asia/Jakarta",
          currency: "IDR",
          subtotal: 0,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 0,
          payment_method: null,
          file_object_key: "receipts/user-1/test.heic",
          thumbnail_key: null,
          file_mime_type: "image/heic",
          file_size_bytes: heicBytes.byteLength,
          file_sha256: createHash("sha256").update(heicBytes).digest("hex"),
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
          created_at: "2026-12-20T05:00:00Z",
          updated_at: "2026-12-20T05:00:00Z",
          items: [],
          insight: null,
          job: null,
        };
      },
      async getPurchasesByDateRange() {
        return { count: 0, pending_review_count: 0, receipts: [] };
      },
      async getSpendingSummary() {
        return { range: { start_date: "2026-12-01", end_date: "2026-12-31" }, pending_review_count: 0, by_currency: [], breakdown: [] };
      },
      async searchFoodPurchases() {
        return { search_mode: "lexical_fallback", pending_review_count: 0, matches: [], unique_merchants: [] };
      },
      async getSpendingInsights() {
        return {
          range: { start_date: "2026-12-01", end_date: "2026-12-31" },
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
      async createPendingReceiptWithJob() {
        throw new Error("unused");
      },
      async markReceiptProcessing() {},
      async saveExtractionResult() {
        throw new Error("unused");
      },
      async applyUserVerification() {
        return null;
      },
      async markReceiptFailed() {},
      async markReceiptRejected() {},
      async deleteReceipt() {
        return { deleted: false };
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
        return "failed";
      },
      async recoverStaleLocks() {
        return 0;
      },
      async retryReceipt() {
        return "not_found";
      },
    };

    const svc = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage: {
        async put(k, d) {
          storageMap.set(k, d);
        },
        async get(k) {
          return storageMap.get(k)!;
        },
        async exists(k) {
          return storageMap.has(k);
        },
        async delete(k) {
          storageMap.delete(k);
        },
      },
      extractor: {
        name: "rapid_ocr",
        async extract(input) {
          if (input.originalImageBuffer) extractorCalledWithRawHeic = true;
          throw new Error("stub stop");
        },
      },
      embedder: new LocalSemanticEmbedder(),
      clock: { now: () => new Date("2026-12-20T12:00:00+07:00") },
    });

    await svc.processReceiptJob(heicId, "user-1").catch(() => undefined);
    expect(extractorCalledWithRawHeic).toBe(false);
  });

  test("API routes enforce strict payload bounds and honest ZIP capability reporting", async () => {
    const oversizedChatReq = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: Array.from({ length: 41 }, (_, idx) => ({
          role: idx % 2 === 0 ? "user" : "assistant",
          content: "hello",
        })),
      }),
    });
    const chatRes1 = await chatPost(oversizedChatReq);
    expect(chatRes1.status).toBe(400);

    const oversizedAssistantReq = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "assistant", content: "a".repeat(16_001) }],
      }),
    });
    const chatRes2 = await chatPost(oversizedAssistantReq);
    expect(chatRes2.status).toBe(400);

    const chunkedBigUpload = makeStreamNextRequest(
      "http://localhost/api/receipts/upload",
      [new Uint8Array(6 * 1024 * 1024), new Uint8Array(6 * 1024 * 1024)],
      "multipart/form-data; boundary=testboundary",
    );
    const upRes = await uploadPost(chunkedBigUpload);
    expect(upRes.status).toBe(413);

    const chunkedBigCsvMultipart = makeStreamNextRequest(
      "http://localhost/api/tools/parser-insight",
      [new Uint8Array(15 * 1024 * 1024), new Uint8Array(14 * 1024 * 1024)],
      "multipart/form-data; boundary=testboundary",
    );
    const csvRes = await parserPost(chunkedBigCsvMultipart);
    expect(csvRes.status).toBe(413);

    const capRes = await parserGet();
    expect(capRes.status).toBe(200);
    const capJson = (await capRes.json()) as {
      nativeEngineAvailable: boolean;
      supportedExtensions: string[];
      samples: Array<{ id: string; available: boolean }>;
    };
    expect(capJson.supportedExtensions.includes(".zip")).toBe(capJson.nativeEngineAvailable);
  });

  test("Pure OCR parser boundary, dead file removal, and additive migrations stay clean", () => {
    const pureParser = readFileSync(resolve(process.cwd(), "src/lib/cv/ocr-text-parser.ts"), "utf8");
    expect(pureParser).not.toMatch(/from\s+["']node:/);
    expect(pureParser).not.toMatch(/from\s+["']sharp["']/);

    expect(existsSync(resolve(process.cwd(), "src/lib/db/schema.ts"))).toBe(false);
    expect(existsSync(resolve(process.cwd(), "src/components/ui/table.tsx"))).toBe(false);
    expect(existsSync(resolve(process.cwd(), "src/lib/db/migrations/0003_receipt_tax_inclusive.sql"))).toBe(true);
  });
});
