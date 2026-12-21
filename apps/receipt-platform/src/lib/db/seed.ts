import { createHash } from "node:crypto";
import sharp from "sharp";
import { createEmbedder } from "../cv/embeddings";
import { buildItemSearchText } from "../cv/schema";
import { addDaysToIsoDate, getLocalParts, localDateTimeToUtcIso } from "../dates/resolve";
import { computeReceiptInsight } from "../insights/rules";
import type { ReceiptExtraction } from "../ports";
import { LocalStorageAdapter } from "../storage/local";
import { closePool, getPool } from "./index";
import { PgReceiptRepository } from "./repository";
import { getEnv } from "../env";

function makeSvgReceipt(merchant: string, date: string, currency: string, items: string[], total: number): Buffer {
  const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const lines = items.map(
    (line, idx) => `<text x="24" y="${120 + idx * 28}" font-family="monospace" font-size="16" fill="#0f172a">${esc(line)}</text>`,
  );
  const h = 190 + items.length * 28;
  const svg = `<svg width="460" height="${h}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="24" y="42" font-family="sans-serif" font-size="22" font-weight="bold" fill="#0f766e">${esc(merchant)}</text>
    <text x="24" y="70" font-family="monospace" font-size="14" fill="#475569">Date: ${esc(date)}</text>
    <line x1="20" y1="88" x2="440" y2="88" stroke="#cbd5e1" stroke-width="1"/>
    ${lines.join("")}
    <line x1="20" y1="${h - 56}" x2="440" y2="${h - 56}" stroke="#0f172a" stroke-width="1.5"/>
    <text x="24" y="${h - 26}" font-family="monospace" font-size="18" font-weight="bold" fill="#0f172a">TOTAL: ${esc(currency)} ${total}</text>
  </svg>`;
  return Buffer.from(svg);
}

export async function seedDemoData(opts: {
  databaseUrl?: string;
  uploadDir?: string;
  userId?: string;
  now?: Date;
  timeZone?: string;
} = {}): Promise<{ seeded: number; skipped: number }> {
  const env = getEnv();
  const tz = opts.timeZone ?? env.DEFAULT_TIMEZONE;
  const now = opts.now ?? new Date();
  const today = getLocalParts(now, tz).date;
  const yesterday = addDaysToIsoDate(today, -1);
  const threeDaysAgo = addDaysToIsoDate(today, -3);
  const nineDaysAgo = addDaysToIsoDate(today, -9);
  const june20ThisYear = `${today.slice(0, 4)}-06-20` <= today ? `${today.slice(0, 4)}-06-20` : `${Number(today.slice(0, 4)) - 1}-06-20`;
  const june20PrevYear = `${Number(june20ThisYear.slice(0, 4)) - 1}-06-20`;

  const userId = opts.userId ?? env.DEFAULT_USER_ID;
  const pool = getPool(opts.databaseUrl);
  const repo = new PgReceiptRepository(pool);
  const storage = new LocalStorageAdapter(opts.uploadDir ?? env.UPLOAD_DIR);
  const embedder = createEmbedder(env);

  const fixtures: Array<{ key: string; extraction: ReceiptExtraction; status: "verified" | "needs_review" }> = [
    {
      key: "seed-yesterday-mcd",
      status: "verified",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "McDonald's Sudirman",
        platform: "grabfood",
        order_reference: "GF-YEST-001",
        purchase_local_date: yesterday,
        purchase_local_time: "00:30:00", // Midnight Asia/Jakarta edge case!
        currency: "IDR",
        subtotal: 78000,
        discount_amount: 10000,
        delivery_fee: 12000,
        service_fee: 3000,
        tax_amount: 7800,
        tip_amount: 0,
        total_amount: 90800,
        payment_method: "GoPay",
        items: [
          {
            raw_name: "Big Mac",
            canonical_name: "hamburger",
            category: "entree",
            food_tags: ["hamburger", "burger", "beef", "fast food"],
            quantity: 1,
            unit_price: 52000,
            line_total: 52000,
            modifiers: ["Extra Pickles"],
            confidence: 0.96,
          },
          {
            raw_name: "French Fries Medium",
            canonical_name: "fries",
            category: "side",
            food_tags: ["fries", "potato", "side"],
            quantity: 1,
            unit_price: 26000,
            line_total: 26000,
            modifiers: [],
            confidence: 0.95,
          },
        ],
        overall_confidence: 0.95,
        extraction_notes: "Seeded midnight UTC+7 boundary receipt",
      },
    },
    {
      key: "seed-yesterday-kopi",
      status: "verified",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Kopi Kenangan",
        platform: "gofood",
        order_reference: "GO-YEST-002",
        purchase_local_date: yesterday,
        purchase_local_time: null, // Receipt without printed clock time!
        currency: "IDR",
        subtotal: 24000,
        discount_amount: 0,
        delivery_fee: 5000,
        service_fee: 2000,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 31000,
        payment_method: "OVO",
        items: [
          {
            raw_name: "Iced Latte",
            canonical_name: "coffee",
            category: "beverage",
            food_tags: ["coffee", "kopi", "latte", "drink"],
            quantity: 1,
            unit_price: 24000,
            line_total: 24000,
            modifiers: ["Less Sugar"],
            confidence: 0.93,
          },
        ],
        overall_confidence: 0.93,
        extraction_notes: "Seeded timeless receipt",
      },
    },
    {
      key: "seed-last7-bk",
      status: "verified",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Burger King Senayan",
        platform: "shopeefood",
        order_reference: "SF-BK-003",
        purchase_local_date: threeDaysAgo,
        purchase_local_time: "19:15:00",
        currency: "IDR",
        subtotal: 65000,
        discount_amount: 5000,
        delivery_fee: 10000,
        service_fee: 2000,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 72000,
        payment_method: "ShopeePay",
        items: [
          {
            raw_name: "Whopper Jr.",
            canonical_name: "hamburger",
            category: "entree",
            food_tags: ["hamburger", "burger", "beef", "roti burger"],
            quantity: 1,
            unit_price: 45000,
            line_total: 45000,
            modifiers: ["No Onion"],
            confidence: 0.97,
          },
          {
            raw_name: "Coca-Cola Regular",
            canonical_name: "soda",
            category: "beverage",
            food_tags: ["soda", "coke", "beverage"],
            quantity: 1,
            unit_price: 20000,
            line_total: 20000,
            modifiers: [],
            confidence: 0.94,
          },
        ],
        overall_confidence: 0.96,
        extraction_notes: "Seeded burger synonym inside last 7 days",
      },
    },
    {
      key: "seed-old-burger-9d",
      status: "verified",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Old Smash Joint",
        platform: "ubereats",
        order_reference: "UE-OLD-004",
        purchase_local_date: nineDaysAgo,
        purchase_local_time: "13:00:00",
        currency: "USD",
        subtotal: 14,
        discount_amount: 0,
        delivery_fee: 3,
        service_fee: 1,
        tax_amount: 1,
        tip_amount: 2,
        total_amount: 21,
        payment_method: "Visa",
        items: [
          {
            raw_name: "Double Cheeseburger",
            canonical_name: "hamburger",
            category: "entree",
            food_tags: ["hamburger", "burger", "cheeseburger", "beef"],
            quantity: 1,
            unit_price: 14,
            line_total: 14,
            modifiers: [],
            confidence: 0.98,
          },
        ],
        overall_confidence: 0.98,
        extraction_notes: "Must be excluded from last 7 days query",
      },
    },
    {
      key: "seed-june20-current-idr",
      status: "verified",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Warung Nasi Padang",
        platform: "gofood",
        order_reference: "GO-JUN20-005",
        purchase_local_date: june20ThisYear,
        purchase_local_time: "12:20:00",
        currency: "IDR",
        subtotal: 55000,
        discount_amount: 5000,
        delivery_fee: 10000,
        service_fee: 2000,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 62000,
        payment_method: "GoPay",
        items: [
          {
            raw_name: "Nasi Rendang",
            canonical_name: "rice meal",
            category: "entree",
            food_tags: ["rice", "nasi", "beef", "rendang"],
            quantity: 1,
            unit_price: 55000,
            line_total: 55000,
            modifiers: [],
            confidence: 0.95,
          },
        ],
        overall_confidence: 0.95,
        extraction_notes: "Seeded 20 June IDR receipt",
      },
    },
    {
      key: "seed-june20-current-usd",
      status: "verified",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Tokyo Ramen House",
        platform: "doordash",
        order_reference: "DD-JUN20-006",
        purchase_local_date: june20ThisYear,
        purchase_local_time: "19:45:00",
        currency: "USD",
        subtotal: 18,
        discount_amount: 0,
        delivery_fee: 4,
        service_fee: 1.5,
        tax_amount: 1.5,
        tip_amount: 3,
        total_amount: 28,
        payment_method: "Mastercard",
        items: [
          {
            raw_name: "Chicken Ramen",
            canonical_name: "ramen",
            category: "entree",
            food_tags: ["ramen", "noodles", "soup"],
            quantity: 1,
            unit_price: 18,
            line_total: 18,
            modifiers: ["Soft Egg"],
            confidence: 0.96,
          },
        ],
        overall_confidence: 0.96,
        extraction_notes: "Seeded 20 June USD receipt (multi-currency proof)",
      },
    },
    {
      key: "seed-june20-prev-year",
      status: "verified",
      extraction: {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Pizza Corner",
        platform: "grabfood",
        order_reference: "GF-JUN20-PREV",
        purchase_local_date: june20PrevYear,
        purchase_local_time: "18:30:00",
        currency: "IDR",
        subtotal: 95000,
        discount_amount: 0,
        delivery_fee: 12000,
        service_fee: 3000,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 110000,
        payment_method: "QRIS",
        items: [
          {
            raw_name: "Pepperoni Pizza",
            canonical_name: "pizza",
            category: "entree",
            food_tags: ["pizza", "pepperoni", "cheese"],
            quantity: 1,
            unit_price: 95000,
            line_total: 95000,
            modifiers: [],
            confidence: 0.94,
          },
        ],
        overall_confidence: 0.94,
        extraction_notes: "Prior-year 20 June receipt for ambiguity disclosure",
      },
    },
  ];

  let seeded = 0;
  let skipped = 0;
  try {
    for (const fx of fixtures) {
      const sha = createHash("sha256").update(fx.key).digest("hex");
      const exists = await repo.findBySha256(userId, sha);
      if (exists) {
        skipped++;
        continue;
      }

      const ext = fx.extraction;
      const svg = makeSvgReceipt(
        ext.merchant_name,
        ext.purchase_local_date,
        ext.currency,
        ext.items.map((i) => `${i.quantity}x ${i.raw_name}  ${i.line_total}`),
        ext.total_amount,
      );
      const pngBuf = await sharp(svg).png().toBuffer();
      const thumbBuf = await sharp(pngBuf).resize({ width: 400 }).webp({ quality: 78 }).toBuffer();

      const objectKey = `receipts/${userId}/${fx.key}.png`;
      const thumbKey = `thumbs/${userId}/${fx.key}.webp`;
      await storage.put(objectKey, pngBuf);
      await storage.put(thumbKey, thumbBuf);

      const { receipt, job } = await repo.createPendingReceiptWithJob({
        user_id: userId,
        merchant_name: ext.merchant_name,
        purchase_local_date: ext.purchase_local_date,
        receipt_timezone: tz,
        currency: ext.currency,
        file_object_key: objectKey,
        file_mime_type: "image/png",
        file_size_bytes: pngBuf.byteLength,
        file_sha256: sha,
      });

      const texts = ext.items.map((i) => buildItemSearchText(ext.merchant_name, i));
      const vectors = await embedder.embed(texts);
      const insight = computeReceiptInsight({ receipt: ext, trailing30dTotals: [] });
      await repo.saveExtractionResult({
        receipt_id: receipt.id,
        user_id: userId,
        extraction: ext,
        receipt_timezone: tz,
        purchased_at: localDateTimeToUtcIso(ext.purchase_local_date, ext.purchase_local_time, tz),
        thumbnail_key: thumbKey,
        cv_provider: "seed",
        cv_model: "fixture-v1",
        arithmetic_verified: true,
        status: fx.status,
        raw_extraction_json: ext,
        insight,
        embeddings: vectors.map((vector) => ({ model: embedder.modelName, vector })),
      });
      await repo.markJobSucceeded(job.id);
      seeded++;
    }
  } finally {
    if (!opts.databaseUrl) await closePool();
    else await pool.end();
  }

  return { seeded, skipped };
}

if (import.meta.main) {
  const res = await seedDemoData();
  console.log(JSON.stringify({ msg: "seed complete", ...res }));
}
