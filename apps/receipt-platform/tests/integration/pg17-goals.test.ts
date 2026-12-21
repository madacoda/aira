import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { runMigrations } from "../../scripts/migrate";
import { POST as chatPost } from "../../src/app/api/chat/route";
import { runLocalToolOrchestrator } from "../../src/lib/ai/local-agent";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import { PgReceiptRepository, toIsoDate } from "../../src/lib/db/repository";
import { closePool } from "../../src/lib/db";
import { seedDemoData } from "../../src/lib/db/seed";
import { computeReceiptInsight, DEFAULT_INSIGHT_RULES } from "../../src/lib/insights/rules";
import { startReceiptWorker } from "../../src/lib/jobs/worker";
import type { ClockPort, EmbeddingPort } from "../../src/lib/ports";
import { ReceiptDomainService } from "../../src/lib/receipts/service";
import { LocalStorageAdapter } from "../../src/lib/storage/local";

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
const runDbTests = Boolean(TEST_DB_URL);

describe.skipIf(!runDbTests)("PostgreSQL 17 + pgvector 0.8 Integration (Goals 5c & 5d)", () => {
  let pool: Pool;
  let repo: PgReceiptRepository;
  let tmpUploads: string;
  const fixedNow = new Date("2026-12-19T12:00:00+07:00");
  const clock: ClockPort = { now: () => fixedNow };
  const embedder = new LocalSemanticEmbedder();
  const userId = `it-user-${Date.now()}`;

  beforeAll(async () => {
    tmpUploads = await mkdtemp(join(tmpdir(), "aira-it-uploads-"));
    const firstRun = await runMigrations(TEST_DB_URL);
    expect(firstRun.applied.length + firstRun.skipped.length).toBeGreaterThanOrEqual(1);
    // Idempotency check
    const secondRun = await runMigrations(TEST_DB_URL);
    expect(secondRun.applied.length).toBe(0);

    pool = new Pool({ connectionString: TEST_DB_URL });
    repo = new PgReceiptRepository(pool);
    const seeded = await seedDemoData({
      databaseUrl: TEST_DB_URL,
      uploadDir: tmpUploads,
      userId,
      now: fixedNow,
      timeZone: "Asia/Jakarta",
    });
    expect(seeded.seeded).toBe(7);
  });

  afterAll(async () => {
    await pool.query("DELETE FROM receipts WHERE user_id = $1", [userId]);
    await pool.end();
    await rm(tmpUploads, { recursive: true, force: true });
  });

  test("migration checksum drift throws explicit error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aira-mig-"));
    try {
      await writeFile(join(dir, "0001_init.sql"), "-- mutated sql\n");
      await expect(runMigrations(TEST_DB_URL, dir)).rejects.toThrow(/checksum drift/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Goal 5d #1: 'What food did i buy yesterday' returns complete list (incl. midnight UTC+7 & timeless receipt)", async () => {
    const res = await runLocalToolOrchestrator("What food did i buy yesterday", {
      queries: repo,
      embedder,
      clock,
      userId,
      defaultTimezone: "Asia/Jakarta",
    });
    expect(res.text).toContain("McDonald's Sudirman");
    expect(res.text).toContain("Big Mac");
    expect(res.text).toContain("French Fries Medium");
    expect(res.text).toContain("Kopi Kenangan");
    expect(res.text).toContain("Iced Latte");
  });

  test("Goal 5d #2: 'Give me total expenses for food on 20 June' computes exact SQL sums per currency & discloses prior year", async () => {
    const res = await runLocalToolOrchestrator("Give me total expenses for food on 20 June", {
      queries: repo,
      embedder,
      clock,
      userId,
      defaultTimezone: "Asia/Jakarta",
    });
    expect(res.text).toContain("IDR 62,000");
    expect(res.text).toContain("USD 28.00");
    expect(res.text).toContain("2025-06-20"); // prior year disclosure!
  });

  test("Goal 5d #3: 'Where did i buy hamburger from last 7 day' matches Big Mac + Whopper Jr., excludes 9d-old burger & coffee", async () => {
    const res = await runLocalToolOrchestrator("Where did i buy hamburger from last 7 day", {
      queries: repo,
      embedder,
      clock,
      userId,
      defaultTimezone: "Asia/Jakarta",
      maxCosineDistance: 0.48,
    });
    expect(res.text).toContain("McDonald's Sudirman");
    expect(res.text).toContain("Burger King Senayan");
    expect(res.text).not.toContain("Old Smash Joint"); // 9 days ago!
    expect(res.text).not.toContain("Kopi Kenangan"); // coffee must NOT leak in
    expect(res.text).not.toContain("Tokyo Ramen House");
  });

  test("0-burger false-positive cutoff blocks unrelated dishes in burger-free date range", async () => {
    const hits = await repo.searchFoodPurchases(userId, {
      query: "hamburger",
      start_date: "2026-06-20",
      end_date: "2026-06-20", // only Nasi Rendang + Chicken Ramen exist on 20 June 2026
      queryEmbedding: (await embedder.embed(["hamburger"]))[0],
      embeddingModel: embedder.modelName,
      maxCosineDistance: 0.48,
    });
    expect(hits.matches.length).toBe(0);
  });

  test("lexical_fallback activates cleanly when embedding provider throws", async () => {
    const failingEmbedder: EmbeddingPort = {
      modelName: "broken",
      dimensions: 768,
      embed: async () => {
        throw new Error("Simulated 429 embedding outage");
      },
    };
    const res = await runLocalToolOrchestrator("Where did i buy burger from last 7 day", {
      queries: repo,
      embedder: failingEmbedder,
      clock,
      userId,
      defaultTimezone: "Asia/Jakarta",
    });
    expect(res.text).toContain("lexical_fallback");
    expect(res.text).toContain("McDonald's Sudirman");
  });

  test("SHA-256 uniqueness rejects duplicate receipt & SKIP LOCKED + stale-lock recovery work", async () => {
    const dupSha = createHash("sha256").update("seed-yesterday-mcd").digest("hex");
    expect(await repo.findBySha256(userId, dupSha)).not.toBeNull();

    const uniqueSha = createHash("sha256").update(`job-test-${Date.now()}`).digest("hex");
    const { receipt, job } = await repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "Queue Test",
      purchase_local_date: "2026-12-19",
      receipt_timezone: "Asia/Jakarta",
      currency: "USD",
      file_object_key: "receipts/test.png",
      file_mime_type: "image/png",
      file_size_bytes: 100,
      file_sha256: uniqueSha,
    });
    const claimed = await repo.claimNextJob();
    expect(claimed?.id).toBe(job.id);
    // Simulate stale lock 10 minutes old
    await pool.query("UPDATE receipt_jobs SET locked_at = now() - interval '10 minutes' WHERE id = $1", [job.id]);
    const recovered = await repo.recoverStaleLocks(5);
    expect(recovered).toBeGreaterThanOrEqual(1);
    await repo.deleteReceipt(userId, receipt.id);
  });

  /** Points the app's cached pool and container at the test database. */
  const useTestDbInApp = async () => {
    const savedUrl = process.env.DATABASE_URL;
    const reset = async () => {
      await closePool();
      delete (globalThis as { __airaContainer?: unknown }).__airaContainer;
    };
    await reset();
    process.env.DATABASE_URL = TEST_DB_URL;
    return async () => {
      await reset();
      if (savedUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = savedUrl;
    };
  };

  const queueReceipt = (label: string) =>
    repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "Queue Test",
      purchase_local_date: "2026-12-19",
      receipt_timezone: "Asia/Jakarta",
      currency: "USD",
      file_object_key: `receipts/${label}.png`,
      file_mime_type: "image/png",
      file_size_bytes: 100,
      file_sha256: createHash("sha256").update(`${label}-${Date.now()}`).digest("hex"),
    });

  test("a job that dies on its last attempt fails the receipt so it can be retried", async () => {
    const { receipt, job } = await queueReceipt("last-attempt");
    await repo.markReceiptProcessing(receipt.id);
    await pool.query(
      "UPDATE receipt_jobs SET status = 'running', attempts = max_attempts, locked_at = now() - interval '10 minutes' WHERE id = $1",
      [job.id],
    );
    await repo.recoverStaleLocks(5);
    expect((await repo.getReceiptDetail(userId, receipt.id))?.status).toBe("failed");
    expect(typeof (await repo.retryReceipt(userId, receipt.id))).toBe("object");
    await repo.deleteReceipt(userId, receipt.id);
  });

  test("a running worker recovers a job whose lock goes stale after startup", async () => {
    const { receipt, job } = await queueReceipt("stale-later");
    await pool.query("UPDATE receipt_jobs SET status = 'running', attempts = max_attempts, locked_at = now() WHERE id = $1", [job.id]);
    await repo.markReceiptProcessing(receipt.id);

    const restoreAppDb = await useTestDbInApp();
    const worker = startReceiptWorker({ maxConcurrency: 1, idlePollMs: 20, staleLockMinutes: 5 });
    try {
      await Bun.sleep(100);
      expect((await repo.getReceiptDetail(userId, receipt.id))?.status).toBe("processing");
      await pool.query("UPDATE receipt_jobs SET locked_at = now() - interval '10 minutes' WHERE id = $1", [job.id]);
      let status: string | undefined;
      for (let i = 0; i < 100 && status !== "failed"; i++) {
        await Bun.sleep(20);
        status = (await repo.getReceiptDetail(userId, receipt.id))?.status;
      }
      expect(status).toBe("failed");
    } finally {
      process.emit("SIGTERM");
      await worker;
      await restoreAppDb();
      await repo.deleteReceipt(userId, receipt.id);
    }
  });

  test("a late scan never overwrites a receipt the user already verified", async () => {
    const { receipt } = await queueReceipt("verified-first");
    await pool.query("UPDATE receipts SET status = 'verified', merchant_name = 'Fixed By Me', total_amount = 42 WHERE id = $1", [receipt.id]);

    await repo.markReceiptProcessing(receipt.id);
    await repo.markReceiptFailed(receipt.id, "late failure");
    const saved = await repo.saveExtractionResult({
      receipt_id: receipt.id,
      user_id: userId,
      extraction: {
        is_food_receipt: true, rejection_reason: null, merchant_name: "OCR Guess", platform: "other", order_reference: null,
        purchase_local_date: "2026-12-19", purchase_local_time: null, currency: "USD", subtotal: 1, discount_amount: 0,
        delivery_fee: 0, service_fee: 0, tax_amount: 0, tax_inclusive: false, tip_amount: 0, total_amount: 1,
        payment_method: null, items: [], overall_confidence: 0.9, extraction_notes: null,
      },
      receipt_timezone: "Asia/Jakarta", purchased_at: null, thumbnail_key: null, cv_provider: "stub", cv_model: "stub",
      arithmetic_verified: true, status: "needs_review", raw_extraction_json: {}, insight: computeReceiptInsight({
        receipt: { merchant_name: "OCR Guess", purchase_local_time: null, currency: "USD", subtotal: 1, discount_amount: 0, delivery_fee: 0, service_fee: 0, tax_amount: 0, tip_amount: 0, total_amount: 1, items: [] } as never,
        trailing30dTotals: [],
      }, DEFAULT_INSIGHT_RULES), embeddings: [],
    });
    expect(saved).toMatchObject({ status: "verified", merchant_name: "Fixed By Me", total_amount: 42 });
    await repo.deleteReceipt(userId, receipt.id);
  });

  test("a long assistant reply in the history does not block the next question", async () => {
    const restoreAppDb = await useTestDbInApp();
    try {
      const res = await chatPost(
        new NextRequest("http://localhost:3000/api/chat", {
          method: "POST",
          body: JSON.stringify({
            messages: [
              { role: "user", content: "What did I buy in the last 90 days?" },
              { role: "assistant", content: "x".repeat(9000) },
              { role: "user", content: "Thanks" },
            ],
          }),
        }),
      );
      const body = (await res.json()) as { session_id: string };
      expect(res.status).toBe(200);
      await pool.query("DELETE FROM chat_sessions WHERE id = $1", [body.session_id]);
    } finally {
      await restoreAppDb();
    }
  });

  test("HITL PATCH updates receipt atomically, preserves raw_extraction_json, sets edited_by_user=true, and re-indexes", async () => {
    const list = await repo.listReceipts(userId, { merchant: "Kopi Kenangan" });
    const target = list.items[0]!;
    const originalRaw = target.raw_extraction_json;
    const service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage: new LocalStorageAdapter(tmpUploads),
      extractor: { name: "unused", extract: async () => { throw new Error("unused"); } },
      embedder,
      clock,
    });

    const edited = await service.verifyAndEditReceipt(userId, target.id, {
      merchant_name: "Kopi Kenangan HITL",
      platform: "gofood",
      purchase_local_date: "2026-12-18",
      purchase_local_time: "09:15:00",
      currency: "IDR",
      subtotal: 24000,
      discount_amount: 0,
      delivery_fee: 5000,
      service_fee: 2000,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 31000,
      payment_method: "OVO",
      approve: true,
      items: [
        {
          raw_name: "Iced Matcha Latte",
          canonical_name: "tea",
          category: "beverage",
          food_tags: ["tea", "matcha"],
          quantity: 1,
          unit_price: 24000,
          line_total: 24000,
          modifiers: [],
          confidence: 1,
        },
      ],
    });
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.data.edited_by_user).toBe(true);
      expect(edited.data.raw_extraction_json).toEqual(originalRaw);
      expect(edited.data.insight?.meal_period).toBe("breakfast");
      expect(edited.data.items[0]?.search_text).toContain("Matcha");
    }
  });

  test("listReceipts sorts newly uploaded older receipts first when sort=created_at", async () => {
    const repo = new PgReceiptRepository(pool);
    const { receipt: oldReceipt } = await repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "Backdated 2020 Receipt",
      purchase_local_date: "2020-01-01",
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      file_object_key: "test/backdated-2020.png",
      file_mime_type: "image/png",
      file_size_bytes: 123,
      file_sha256: createHash("sha256").update(`backdated-2020-${Date.now()}`).digest("hex"),
    });

    const byCreated = await repo.listReceipts(userId, { sort: "created_at", limit: 5 });
    expect(byCreated.items[0]?.id).toBe(oldReceipt.id);

    const byPurchase = await repo.listReceipts(userId, { sort: "purchase_date", limit: 5 });
    expect(byPurchase.items[0]?.id).not.toBe(oldReceipt.id);
    expect(byPurchase.items[0]!.purchase_local_date >= "2026-12-01").toBe(true);

    // Ensure PostgreSQL DATE values never shift -1 day on non-UTC hosts (e.g. Windows Asia/Jakarta UTC+7)
    expect(toIsoDate(new Date(2026, 9, 8))).toBe("2026-10-08");
    expect(toIsoDate("2026-10-08")).toBe("2026-10-08");
    const detail = await repo.getReceiptDetail(userId, oldReceipt.id);
    expect(detail?.purchase_local_date).toBe("2020-01-01");
  });

  test("0002_expand_platforms accepts blank merchant, merchant_app, ewallet, and blocks auto-verified on Order Canceled", async () => {
    const storage = new LocalStorageAdapter(tmpUploads);
    const pngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const keyBlank = `test/${userId}/blank-merchant.png`;
    await storage.put(keyBlank, pngBuf);
    const { receipt: blankRec } = await repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "",
      purchase_local_date: "2026-12-19",
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      file_object_key: keyBlank,
      file_mime_type: "image/png",
      file_size_bytes: pngBuf.byteLength,
      file_sha256: createHash("sha256").update(`blank-${userId}`).digest("hex"),
    });

    const canceledService = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor: {
        name: "rapid_ocr",
        extract: async () => ({
          provider: "rapid_ocr",
          model: "stub-v1",
          rawOcrText: "Burger King\nOrder Canceled\n1 Chicken Burger 10000\nSubtotal 10000\nTotal 10000",
          extraction: {
            is_food_receipt: true,
            rejection_reason: null,
            merchant_name: "Burger King",
            platform: "merchant_app",
            order_reference: "GW3ELWZ9",
            purchase_local_date: "2026-12-19",
            purchase_local_time: "12:00:00",
            currency: "IDR",
            subtotal: 10000,
            discount_amount: 0,
            delivery_fee: 0,
            service_fee: 0,
            tax_amount: 0,
            tax_inclusive: false,
            tip_amount: 0,
            total_amount: 10000,
            payment_method: null,
            items: [
              {
                raw_name: "Chicken Burger",
                canonical_name: "hamburger",
                category: "entree",
                food_tags: ["burger"],
                quantity: 1,
                unit_price: 10000,
                line_total: 10000,
                modifiers: [],
                confidence: 0.99,
              },
            ],
            overall_confidence: 0.99,
            extraction_notes: "RapidOCR",
          },
          audit: { mean_ocr_confidence: 0.99 },
        }),
      },
      embedder,
      clock,
    });

    const processedCanceled = await canceledService.processReceiptJob(blankRec.id, userId);
    expect(processedCanceled?.platform).toBe("merchant_app");
    expect(processedCanceled?.arithmetic_verified).toBe(true);
    expect(processedCanceled?.status).toBe("needs_review");

    const keyWallet = `test/${userId}/ewallet.png`;
    await storage.put(keyWallet, pngBuf);
    const { receipt: walletRec } = await repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "",
      purchase_local_date: "2026-12-19",
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      file_object_key: keyWallet,
      file_mime_type: "image/png",
      file_size_bytes: pngBuf.byteLength,
      file_sha256: createHash("sha256").update(`ewallet-${userId}`).digest("hex"),
    });
    const walletService = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor: {
        name: "rapid_ocr",
        extract: async () => ({
          provider: "rapid_ocr",
          model: "stub-v1",
          rawOcrText: "ShopeePay\nTotal Pembayaran Rp85.000",
          extraction: {
            is_food_receipt: true,
            rejection_reason: null,
            merchant_name: "",
            platform: "ewallet",
            order_reference: null,
            purchase_local_date: "2026-12-19",
            purchase_local_time: null,
            currency: "IDR",
            subtotal: 85000,
            discount_amount: 0,
            delivery_fee: 0,
            service_fee: 0,
            tax_amount: 0,
            tax_inclusive: false,
            tip_amount: 0,
            total_amount: 85000,
            payment_method: "ShopeePay",
            items: [
              {
                raw_name: "Voucher Deals",
                canonical_name: "food order",
                category: "other",
                food_tags: ["voucher"],
                quantity: 1,
                unit_price: 85000,
                line_total: 85000,
                modifiers: [],
                confidence: 0.9,
              },
            ],
            overall_confidence: 0.9,
            extraction_notes: "RapidOCR",
          },
          audit: { mean_ocr_confidence: 0.9 },
        }),
      },
      embedder,
      clock,
    });
    const processedWallet = await walletService.processReceiptJob(walletRec.id, userId);
    expect(processedWallet?.merchant_name).toBe("");
    expect(processedWallet?.platform).toBe("ewallet");
    expect(processedWallet?.status).toBe("needs_review");
  });

  test("cleaned chat starter prompts route accurately through local tool orchestrator", async () => {
    const yest = await runLocalToolOrchestrator("What food did I buy yesterday?", {
      queries: repo,
      embedder,
      clock,
      userId,
      defaultTimezone: "Asia/Jakarta",
    });
    expect(yest.text).toContain("McDonald's Sudirman");

    const jun20 = await runLocalToolOrchestrator("Total food spending on 20 June", {
      queries: repo,
      embedder,
      clock,
      userId,
      defaultTimezone: "Asia/Jakarta",
    });
    expect(jun20.text).toContain("IDR 62,000");

    const burger = await runLocalToolOrchestrator("Where did I buy a burger in the last 7 days?", {
      queries: repo,
      embedder,
      clock,
      userId,
      defaultTimezone: "Asia/Jakarta",
      maxCosineDistance: 0.48,
    });
    expect(burger.text).toContain("McDonald's Sudirman");
    expect(burger.text).toContain("Burger King Senayan");
  });

  test("chat query filters (merchant, platform, group_by=platform, total_desc) and session history persistence work on PG17", async () => {
    const byPlatform = await repo.getSpendingSummary(userId, {
      start_date: "2020-01-01",
      end_date: "2026-12-31",
      group_by: "platform",
    });
    expect(byPlatform.breakdown.some((b) => b.group_key === "grabfood")).toBe(true);
    expect(byPlatform.breakdown.some((b) => b.group_key === "gofood")).toBe(true);

    const byMerchant = await repo.getSpendingSummary(userId, {
      start_date: "2020-01-01",
      end_date: "2026-12-31",
      merchant: "Kopi Kenangan",
      group_by: "merchant",
    });
    expect(byMerchant.by_currency.length).toBeGreaterThanOrEqual(1);
    expect(byMerchant.breakdown.every((b) => b.group_key.toLowerCase().includes("kopi kenangan"))).toBe(true);

    const byGrab = await repo.getSpendingSummary(userId, {
      start_date: "2020-01-01",
      end_date: "2026-12-31",
      platform: "grabfood",
    });
    expect(byGrab.by_currency.length).toBeGreaterThanOrEqual(1);

    const highestIdr = await repo.listReceipts(userId, {
      status: "verified",
      currency: "IDR",
      sort: "total_desc",
      limit: 2,
    });
    expect(highestIdr.items.length).toBe(2);
    expect(highestIdr.items[0]!.total_amount).toBeGreaterThanOrEqual(highestIdr.items[1]!.total_amount);

    // Merchant alias expansion: "Fore Coffee" must match both "Fore Coffee" and "PT FORE KOPI INDONESIA"
    const { receipt: foreAliasRec } = await repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "PT FORE KOPI INDONESIA",
      purchase_local_date: "2026-12-10",
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      file_object_key: `test/fore-alias-${Date.now()}.jpg`,
      file_mime_type: "image/jpeg",
      file_size_bytes: 120,
      file_sha256: crypto.randomUUID().replaceAll("-", "").padEnd(64, "a"),
    });
    await repo.saveExtractionResult({
      receipt_id: foreAliasRec.id,
      user_id: userId,
      receipt_timezone: "Asia/Jakarta",
      purchased_at: null,
      thumbnail_key: null,
      status: "verified",
      arithmetic_verified: true,
      cv_provider: "local_ocr",
      cv_model: "rapid_ocr",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "PT FORE KOPI INDONESIA",
        platform: "merchant_app",
        order_reference: null,
        purchase_local_date: "2026-12-10",
        purchase_local_time: "09:15:00",
        currency: "IDR",
        subtotal: 29000,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tax_inclusive: false,
        tip_amount: 0,
        total_amount: 29000,
        payment_method: "QRIS",
        items: [
          {
            raw_name: "Aren Latte",
            canonical_name: "coffee",
            category: "beverage",
            food_tags: ["coffee", "kopi", "latte"],
            quantity: 1,
            unit_price: 29000,
            line_total: 29000,
            modifiers: [],
            confidence: 0.96,
          },
        ],
        overall_confidence: 0.96,
        extraction_notes: "alias test",
      },
      embeddings: [{ model: embedder.modelName, vector: (await embedder.embed(["Aren Latte coffee kopi latte"]))[0]! }],
      insight: {
        meal_period: "breakfast",
        fee_to_food_ratio: 0,
        discount_savings_pct: 0,
        category_breakdown: { beverage: 29000 },
        is_spend_anomaly: false,
        anomaly_score: 0,
        summary_text: "PT FORE KOPI INDONESIA IDR 29000",
      },
      raw_extraction_json: {},
    });

    const { receipt: foreCanonRec } = await repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "Fore Coffee",
      purchase_local_date: "2026-12-11",
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      file_object_key: `test/fore-canon-${Date.now()}.jpg`,
      file_mime_type: "image/jpeg",
      file_size_bytes: 120,
      file_sha256: crypto.randomUUID().replaceAll("-", "").padEnd(64, "b"),
    });
    await repo.saveExtractionResult({
      receipt_id: foreCanonRec.id,
      user_id: userId,
      receipt_timezone: "Asia/Jakarta",
      purchased_at: null,
      thumbnail_key: null,
      status: "verified",
      arithmetic_verified: true,
      cv_provider: "local_ocr",
      cv_model: "rapid_ocr",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Fore Coffee",
        platform: "merchant_app",
        order_reference: null,
        purchase_local_date: "2026-12-11",
        purchase_local_time: "10:15:00",
        currency: "IDR",
        subtotal: 31000,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tax_inclusive: false,
        tip_amount: 0,
        total_amount: 31000,
        payment_method: "QRIS",
        items: [
          {
            raw_name: "Butterscotch Latte",
            canonical_name: "coffee",
            category: "beverage",
            food_tags: ["coffee", "kopi", "latte"],
            quantity: 1,
            unit_price: 31000,
            line_total: 31000,
            modifiers: [],
            confidence: 0.96,
          },
        ],
        overall_confidence: 0.96,
        extraction_notes: "canonical test",
      },
      embeddings: [{ model: embedder.modelName, vector: (await embedder.embed(["Butterscotch Latte coffee kopi latte"]))[0]! }],
      insight: {
        meal_period: "breakfast",
        fee_to_food_ratio: 0,
        discount_savings_pct: 0,
        category_breakdown: { beverage: 31000 },
        is_spend_anomaly: false,
        anomaly_score: 0,
        summary_text: "Fore Coffee IDR 31000",
      },
      raw_extraction_json: {},
    });

    const foreList = await repo.listReceipts(userId, { status: "verified", merchant: "Fore Coffee" });
    expect(foreList.total).toBe(2);
    expect(foreList.items.map((r) => r.merchant_name).sort()).toEqual(["Fore Coffee", "PT FORE KOPI INDONESIA"]);

    const foreSummary = await repo.getSpendingSummary(userId, {
      start_date: "2020-01-01",
      end_date: "2026-12-31",
      merchant: "Fore Coffee",
      group_by: "merchant",
    });
    expect(foreSummary.by_currency[0]?.receipt_count).toBe(2);
    expect(foreSummary.by_currency[0]?.grand_total).toBe(60000);

    const sid = await repo.ensureChatSession(userId, undefined, "PG17 persistence test");
    await repo.saveChatMessage(sid, "user", "Total bulan ini berapa?");
    await repo.saveChatMessage(sid, "assistant", "Total: IDR 100,000", [{ toolName: "get_spending_summary" }]);
    const restored = await repo.getChatSessionMessages(userId, sid);
    expect(restored).toHaveLength(2);
    expect(restored?.[0]?.content).toBe("Total bulan ini berapa?");
    expect(restored?.[1]?.tool_calls).toEqual([{ toolName: "get_spending_summary" }]);
    expect(await repo.getChatSessionMessages("other-user", sid)).toBeNull();
    const recent = await repo.listRecentChatSessions(userId, 5);
    expect(recent.some((s) => s.id === sid)).toBe(true);
    await pool.query("DELETE FROM chat_sessions WHERE id = $1", [sid]);
  });

  test("0003_receipt_tax_inclusive.sql persists tax_inclusive and adjusts fee leakage SQL", async () => {
    const { receipt: rec } = await repo.createPendingReceiptWithJob({
      user_id: userId,
      merchant_name: "Hawker Test",
      purchase_local_date: "2024-03-15",
      receipt_timezone: "Asia/Jakarta",
      currency: "SGD",
      file_object_key: `test/tax-inc-${Date.now()}.png`,
      file_mime_type: "image/png",
      file_size_bytes: 120,
      file_sha256: createHash("sha256").update(`tax-inc-${Date.now()}`).digest("hex"),
    });
    try {
      const vec = (await embedder.embed(["Laksa main noodles"]))[0]!;
      const item = {
        raw_name: "Laksa",
        canonical_name: "noodles",
        category: "entree" as const,
        food_tags: ["noodles"],
        quantity: 1,
        unit_price: 100,
        line_total: 100,
        modifiers: [],
        confidence: 0.99,
      };
      await repo.saveExtractionResult({
        receipt_id: rec.id,
        user_id: userId,
        receipt_timezone: "Asia/Jakarta",
        purchased_at: null,
        thumbnail_key: null,
        status: "verified",
        arithmetic_verified: true,
        cv_provider: "local_ocr",
        cv_model: "rapid_ocr",
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: "Hawker Test",
          platform: "other",
          order_reference: null,
          purchase_local_date: "2024-03-15",
          purchase_local_time: "12:30:00",
          currency: "SGD",
          subtotal: 100,
          discount_amount: 0,
          delivery_fee: 5,
          service_fee: 2,
          tax_amount: 10,
          tax_inclusive: true,
          tip_amount: 0,
          total_amount: 107,
          payment_method: "QRIS",
          items: [item],
          overall_confidence: 0.99,
          extraction_notes: "tax_inclusive pg17 test",
        },
        embeddings: [{ model: embedder.modelName, vector: vec }],
        insight: {
          meal_period: "lunch",
          fee_to_food_ratio: 0.07,
          discount_savings_pct: 0,
          category_breakdown: { entree: 100 },
          is_spend_anomaly: false,
          anomaly_score: 0,
          summary_text: "Hawker Test SGD 107",
        },
        raw_extraction_json: { tax_inclusive: true },
      });

      expect((await repo.getReceiptDetail(userId, rec.id))?.tax_inclusive).toBe(true);
      const incInsights = await repo.getSpendingInsights(userId, {
        start_date: "2024-03-15",
        end_date: "2024-03-15",
        currency: "SGD",
      });
      expect(incInsights.fee_leakage_by_currency[0]?.total_fees).toBe(7);

      await repo.applyUserVerification(userId, rec.id, {
        merchant_name: "Hawker Test",
        platform: "other",
        purchase_local_date: "2024-03-15",
        purchase_local_time: "12:30:00",
        purchased_at: null,
        currency: "SGD",
        subtotal: 100,
        discount_amount: 0,
        delivery_fee: 5,
        service_fee: 2,
        tax_amount: 10,
        tax_inclusive: false,
        tip_amount: 0,
        total_amount: 117,
        payment_method: "QRIS",
        arithmetic_verified: true,
        approve: true,
        items: [item],
        embeddings: [{ model: embedder.modelName, vector: vec }],
        insight: {
          meal_period: "lunch",
          fee_to_food_ratio: 0.17,
          discount_savings_pct: 0,
          category_breakdown: { entree: 100 },
          is_spend_anomaly: false,
          anomaly_score: 0,
          summary_text: "Hawker Test SGD 117",
        },
      });

      expect((await repo.getReceiptDetail(userId, rec.id))?.tax_inclusive).toBe(false);
      const excInsights = await repo.getSpendingInsights(userId, {
        start_date: "2024-03-15",
        end_date: "2024-03-15",
        currency: "SGD",
      });
      expect(excInsights.fee_leakage_by_currency[0]?.total_fees).toBe(17);
    } finally {
      await repo.deleteReceipt(userId, rec.id);
    }
  });

  test("retryReceipt enforces active-job and non-retryable-status concurrency guard", async () => {
    const { receipt, job } = await queueReceipt("retry-race-guard");
    try {
      expect(await repo.retryReceipt(userId, receipt.id)).toBe("conflict");

      await pool.query("UPDATE receipts SET status = 'processing' WHERE id = $1", [receipt.id]);
      expect(await repo.retryReceipt(userId, receipt.id)).toBe("conflict");

      await pool.query("UPDATE receipts SET status = 'verified' WHERE id = $1", [receipt.id]);
      expect(await repo.retryReceipt(userId, receipt.id)).toBe("conflict");

      await pool.query("UPDATE receipts SET status = 'failed' WHERE id = $1", [receipt.id]);
      expect(await repo.retryReceipt(userId, receipt.id)).toBe("conflict");

      await pool.query("UPDATE receipt_jobs SET status = 'running' WHERE id = $1", [job.id]);
      expect(await repo.retryReceipt(userId, receipt.id)).toBe("conflict");

      await pool.query("UPDATE receipt_jobs SET status = 'failed' WHERE id = $1", [job.id]);
      const retried = await repo.retryReceipt(userId, receipt.id);
      expect(typeof retried).toBe("object");
      if (typeof retried === "object") {
        expect(retried.job.status).toBe("queued");
      }
      expect((await repo.getReceiptDetail(userId, receipt.id))?.status).toBe("pending");
      const cntRes = await pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM receipt_jobs WHERE receipt_id = $1 AND status = 'queued'",
        [receipt.id],
      );
      expect(cntRes.rows[0]?.cnt).toBe(1);
    } finally {
      await repo.deleteReceipt(userId, receipt.id);
    }
  });
});
