import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import sharp from "sharp";
import { backfillFoodEvidence } from "../../scripts/backfill-food-evidence";
import { runMigrations } from "../../scripts/migrate";
import { runLocalToolOrchestrator } from "../../src/lib/ai/local-agent";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import { FOOD_CLASSIFIER_VERSION } from "../../src/lib/cv/food-evidence";
import { PgReceiptRepository } from "../../src/lib/db/repository";
import type { ClockPort, ReceiptExtraction, VisionExtractorPort } from "../../src/lib/ports";
import { ReceiptDomainService } from "../../src/lib/receipts/service";
import { LocalStorageAdapter } from "../../src/lib/storage/local";

// End to end on real PostgreSQL: upload → food gate → SQL totals → chat answers (todo-ai-optimization.md §4, C01–C11).
const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "";

type Line = [name: string, total: number, category?: ReceiptExtraction["items"][number]["category"]];
const extraction = (merchant: string, date: string, lines: Line[]): ReceiptExtraction => {
  const total = lines.reduce((s, [, t]) => s + t, 0);
  return {
    is_food_receipt: true,
    rejection_reason: null,
    merchant_name: merchant,
    platform: "other",
    order_reference: null,
    purchase_local_date: date,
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
    items: lines.map(([raw_name, line_total, category]) => ({
      raw_name,
      canonical_name: raw_name.toLowerCase(),
      category: category ?? "other",
      food_tags: [],
      quantity: 1,
      unit_price: line_total,
      line_total,
      modifiers: [],
      confidence: 0.97,
    })),
    overall_confidence: 0.97,
    extraction_notes: null,
  };
};

const WORKSHOP_TEXT =
  "BENGKEL SUMBER LANCAR\nInvoice Bill to : Fulan Samaran\nHP. 081200000000\nNo. Rangka : MHKA0AA0AAA000000\nBumper Depan 850.000\nGrille Radiator 300.000\nJumlah Total 1.150.000";

describe.skipIf(!TEST_DB_URL)("Food gate on PostgreSQL (upload → SQL → chat)", () => {
  let pool: Pool;
  let repo: PgReceiptRepository;
  let service: ReceiptDomainService;
  let uploads: string;
  const userId = `fg-user-${Date.now()}`;
  const clock: ClockPort = { now: () => new Date("2026-12-19T12:00:00+07:00") };
  const embedder = new LocalSemanticEmbedder();
  const queue: Array<{ ext: ReceiptExtraction; raw: string }> = [];
  const extractor: VisionExtractorPort = {
    name: "fake-vlm",
    extract: async () => {
      const next = queue.shift()!;
      return { provider: "fake-vlm", model: "stub", extraction: next.ext, rawOcrText: next.raw };
    },
  };
  let colour = 0;
  const png = () =>
    sharp({ create: { width: 32, height: 32, channels: 3, background: { r: (colour += 7) % 255, g: 10, b: 20 } } })
      .png()
      .toBuffer();
  const ids: Record<string, string> = {};
  let workshopPng: Buffer;
  let workshopFile = "";

  async function ingest(key: string, ext: ReceiptExtraction, raw: string, image?: Buffer) {
    queue.push({ ext, raw });
    const upload = await service.intakeUpload(userId, image ?? (await png()), "Asia/Jakarta");
    expect(upload.status).toBe(202);
    ids[key] = upload.receipt!.id;
    const saved = await service.processReceiptJob(upload.receipt!.id, userId);
    // Clean fake extractions can still be held by the STP gate; a person approving them is the normal path.
    if (saved && saved.status === "needs_review" && key !== "hotel") {
      await repo.applyUserVerification(userId, saved.id, {
        merchant_name: saved.merchant_name,
        platform: saved.platform,
        purchase_local_date: saved.purchase_local_date,
        purchase_local_time: saved.purchase_local_time,
        purchased_at: saved.purchased_at,
        currency: saved.currency,
        subtotal: saved.subtotal,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: saved.total_amount,
        payment_method: null,
        arithmetic_verified: true,
        approve: true,
        items: saved.items,
        insight: saved.insight!,
        embeddings: saved.items.map(() => null),
      });
    }
    return upload.receipt!;
  }

  const ask = (q: string) => runLocalToolOrchestrator(q, { queries: repo, embedder, clock, userId, defaultTimezone: "Asia/Jakarta" });

  beforeAll(async () => {
    await runMigrations(TEST_DB_URL);
    pool = new Pool({ connectionString: TEST_DB_URL });
    repo = new PgReceiptRepository(pool);
    uploads = await mkdtemp(join(tmpdir(), "aira-fg-"));
    service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage: new LocalStorageAdapter(uploads),
      extractor,
      embedder,
      clock,
      foodGateMode: "enforce",
      rejectionSamples: repo,
    });

    await ingest("bebek", extraction("Bebek Surga", "2026-12-15", [["Leher Bebek", 42500, "entree"]]), "Bebek Surga\nLeher Bebek 42.500");
    await ingest(
      "basket",
      extraction("Indomaret", "2026-12-16", [["Indomie Goreng", 7000], ["Sabun Lifebuoy", 5500], ["Pasta Gigi Pepsodent", 12000, "entree"]]),
      "INDOMARET\nIndomie Goreng 7.000\nSabun Lifebuoy 5.500\nPasta Gigi Pepsodent 12.000",
    );
    await ingest("gudeg", extraction("Bu Tini", "2026-12-17", [["Gudeg Komplit", 30000]]), "Bu Tini\nGudeg Komplit 30.000");
    await ingest("hotel", extraction("HOTEL ARYADUTA", "2026-12-17", [["Room Charge 1 night", 1200000], ["Breakfast Buffet", 150000]]), "HOTEL ARYADUTA\nRoom Charge\nBreakfast Buffet");
    workshopPng = await png();
    const w = await ingest("workshop", extraction("BENGKEL SUMBER LANCAR", "2026-12-18", [["Bumper Depan", 850000], ["Grille Radiator", 300000]]), WORKSHOP_TEXT, workshopPng);
    workshopFile = w.file_object_key;
  });

  afterAll(async () => {
    await pool.query("DELETE FROM receipts WHERE user_id = $1", [userId]);
    await pool.end();
    await rm(uploads, { recursive: true, force: true });
  });

  test("workshop upload is stored as a rejected row, its image is gone, and it cannot be retried", async () => {
    const row = await repo.getReceiptDetail(userId, ids.workshop!);
    expect(row!.status).toBe("failed");
    expect(row!.food_evidence).toBe("not_food");
    expect(row!.doc_type).toBe("automotive");
    expect(await new LocalStorageAdapter(uploads).exists(workshopFile)).toBe(false);
    expect(await repo.retryReceipt(userId, ids.workshop!)).toBe("conflict");
  });

  test("the same workshop file can be uploaded again (failed rows don't block re-upload)", async () => {
    expect(await repo.findBySha256(userId, (await repo.getReceiptDetail(userId, ids.workshop!))!.file_sha256)).toBeNull();
  });

  test("rejection sample is masked, disputable by its owner only, listed disputed-first, labelled and purged", async () => {
    const { rows } = await pool.query("SELECT masked_text, doc_type FROM rejection_samples WHERE receipt_id = $1", [ids.workshop]);
    expect(rows).toHaveLength(1);
    expect(rows[0].masked_text).toContain("Bumper Depan");
    expect(rows[0].masked_text).not.toContain("Fulan");
    expect(rows[0].masked_text).not.toContain("081200000000");

    expect(await repo.disputeRejection("someone-else", ids.workshop!)).toBe(false);
    expect(await repo.disputeRejection(userId, ids.workshop!)).toBe(true);
    const list = await repo.listRejectionSamplesForReview(500);
    const mine = list.find((s) => s.masked_text.includes("BENGKEL SUMBER LANCAR"))!;
    expect(mine.user_disputed).toBe(true);
    expect(list.indexOf(mine)).toBeLessThanOrEqual(list.filter((s) => s.user_disputed).length - 1);
    expect(await repo.labelRejectionSample(mine.id, "correct_reject")).toBe(true);

    await pool.query("UPDATE rejection_samples SET expires_at = now() - INTERVAL '1 minute' WHERE id = $1", [mine.id]);
    expect(await repo.purgeExpiredRejectionSamples()).toBeGreaterThanOrEqual(1);
    expect((await pool.query("SELECT 1 FROM rejection_samples WHERE id = $1", [mine.id])).rowCount).toBe(0);
  });

  test("hotel bill waits in review; mixed basket stores non-food lines and amount", async () => {
    const hotel = await repo.getReceiptDetail(userId, ids.hotel!);
    expect(hotel!.status).toBe("needs_review");
    expect(hotel!.food_evidence).toBe("unsure");
    const basket = await repo.getReceiptDetail(userId, ids.basket!);
    expect(basket!.non_food_amount).toBe(17500);
    expect(basket!.items.filter((i) => i.category === "non_food").map((i) => i.raw_name).sort()).toEqual(["Pasta Gigi Pepsodent", "Sabun Lifebuoy"]);
  });

  test("C05 total counts food only, shows the excluded non-food items and footnotes the unsure receipt", async () => {
    const res = await ask("berapa total pengeluaran makan bulan ini?");
    // 42,500 bebek + 7,000 indomie + 30,000 gudeg; soap, toothpaste, hotel and workshop are not food spend.
    expect(res.text).toContain("IDR 79,500");
    expect(res.text).toContain("Barang bukan makanan -IDR 17,500");
    expect(res.text).toContain("Termasuk 1 struk yang belum pasti makanan");
    expect(res.text).not.toContain("BENGKEL");

    const listed = await repo.listReceipts(userId, { status: "verified" });
    const idrTotal = listed.totals_by_currency?.find((c) => c.currency === "IDR");
    expect(idrTotal?.total_amount).toBe(79500);
  });

  test("C04 priciest meal is never the workshop or the hotel", async () => {
    const res = await ask("transaksi makan paling mahal?");
    expect(res.text).toContain("Bebek Surga");
    expect(res.text).not.toContain("BENGKEL");
    expect(res.text).not.toContain("HOTEL");
  });

  test("C06 overview has no workshop merchant and no non-food category", async () => {
    const res = await ask("uangku habis ke mana bulan ini?");
    expect(res.text).not.toContain("BENGKEL");
    expect(res.text).not.toContain("Bukan makanan");
    expect(res.text).toContain("Termasuk 1 struk yang belum pasti makanan");
  });

  test("P3.3 food gate stats count each outcome per classifier version", async () => {
    const rows = await repo.getFoodGateStats(30);
    const current = rows.find((r) => r.classifier_version === FOOD_CLASSIFIER_VERSION)!;
    // Other tests in this database may add rows; ours are at least these.
    expect(current.food).toBeGreaterThanOrEqual(2); // bebek, basket
    expect(current.unsure_counted).toBeGreaterThanOrEqual(1); // gudeg
    expect(current.held_for_review).toBeGreaterThanOrEqual(1); // hotel
    expect(current.rejected).toBeGreaterThanOrEqual(1); // workshop
  });

  test("overview fee share scales mixed baskets by their food part", async () => {
    await pool.query("UPDATE receipts SET tax_amount = 2450, total_amount = 26950, non_food_amount = 19250 WHERE id = $1", [ids.basket]);
    const insights = await repo.getSpendingInsights(userId, { start_date: "2026-12-16", end_date: "2026-12-16" });
    const idr = insights.fee_leakage_by_currency.find((c) => c.currency === "IDR")!;
    // food share = (26,950 - 19,250) / 26,950: subtotal 24,500 → 7,000 food, tax 2,450 → 700 food.
    expect(idr.food_subtotal).toBe(7000);
    expect(idr.total_fees).toBe(700);
    await pool.query("UPDATE receipts SET tax_amount = 0, total_amount = 24500, non_food_amount = 17500 WHERE id = $1", [ids.basket]);
  });

  test("C07 average per receipt uses food spend", async () => {
    const res = await ask("rata-rata sekali makan berapa bulan ini?");
    expect(res.text).toContain("IDR 26,500"); // 79,500 / 3
  });

  test("C01/C09 latest receipts list marks the unsure one; last meal is food", async () => {
    const recent = await ask("struk terbaru aku apa aja?");
    expect(recent.text).toContain("Bu Tini");
    expect(recent.text).toContain("belum pasti makanan");
    expect(recent.text).not.toContain("BENGKEL");
    const last = await ask("terakhir kali aku makan apa");
    expect(last.text).not.toContain("Bumper");
  });

  test("P0.1 backfill: dry run writes nothing, apply moves a legacy verified workshop row to review, re-run is a no-op", async () => {
    // A receipt saved before the gate existed: verified, no decision stored.
    const legacy = new ReceiptDomainService({
      queries: repo, mutations: repo, jobs: repo, storage: new LocalStorageAdapter(uploads), extractor, embedder, clock, foodGateMode: "shadow",
    });
    queue.push({ ext: extraction("BENGKEL LAMA", "2026-12-10", [["Bumper Belakang", 700000], ["Radiator", 900000]]), raw: "BENGKEL LAMA\nBumper Belakang\nRadiator" });
    const up = await legacy.intakeUpload(userId, await png(), "Asia/Jakarta");
    await legacy.processReceiptJob(up.receipt!.id, userId);
    await pool.query("UPDATE receipts SET status = 'verified', food_evidence = NULL, classifier_version = NULL WHERE id = $1", [up.receipt!.id]);

    const dry = await backfillFoodEvidence(pool, { apply: false });
    const planned = dry.find((c) => c.id === up.receipt!.id)!;
    expect(planned).toMatchObject({ tier: "not_food", status_from: "verified", status_to: "needs_review" });
    expect((await repo.getReceiptDetail(userId, up.receipt!.id))!.status).toBe("verified");
    expect(dry.some((c) => c.id === ids.bebek)).toBe(false); // already graded by the current version

    await backfillFoodEvidence(pool, { apply: true });
    const after = await repo.getReceiptDetail(userId, up.receipt!.id);
    expect(after!.status).toBe("needs_review");
    expect(after!.food_evidence).toBe("not_food");
    expect(await new LocalStorageAdapter(uploads).exists(after!.file_object_key)).toBe(true); // never deletes existing data

    expect((await backfillFoodEvidence(pool, { apply: false })).some((c) => c.id === up.receipt!.id)).toBe(false);
  });

  test("C10/C11 non-food questions get the food-only explanation", async () => {
    const item = await ask("kapan terakhir beli radiator?");
    expect(item.text).toContain("cuma mencatat pengeluaran makanan");
    const why = await ask("kenapa struk bengkel aku ditolak?");
    expect(why.text).toContain("pengeluaran makanan");
    expect(why.text).toContain("dihapus");
  });

  test("fractional non_food_amount persists cleanly via ::numeric cast (Alfamart regression)", async () => {
    const ext = extraction("Alfamart", "2026-09-18", [
      ["Aqua Air Mineral Botol 600 ml", 4000],
      ["Laurier Relax Night Pembalut", 20300],
      ["Roma Krim Crackers 107 g", 10200],
      ["Alfamart Eco Paper Bag", 2100],
    ]);
    ext.discount_amount = 3700;
    ext.subtotal = 36600;
    ext.total_amount = 32900;
    queue.push({ ext, raw: "Alfamart\nAqua Air Mineral 4,000\nLaurier Relax Night Pembalut 20,300\nRoma Krim Crackers 10,200\nAlfamart Eco Paper Bag 2,100\nTotal Diskon -3,700\nTotal 32,900" });
    const up = await service.intakeUpload(userId, await png(), "Asia/Jakarta");
    expect(up.status).toBe(202);
    const saved = await service.processReceiptJob(up.receipt!.id, userId);
    expect(saved).not.toBeNull();
    expect(saved!.non_food_amount).toBeGreaterThan(0);
    expect(Number.isInteger(saved!.non_food_amount)).toBe(false);
    expect(saved!.status).not.toBe("failed");
  });
});
