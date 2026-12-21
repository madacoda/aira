import { readdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";
const RECEIPTS_DIR = resolve(import.meta.dir, "../../../strategies/files/receipts");

interface ReceiptItemDto {
  raw_name: string;
  canonical_name: string;
  category: string;
  food_tags?: string[];
  quantity: number;
  unit_price?: number;
  line_total: number;
  modifiers?: string[];
  confidence?: number;
}

interface ReceiptDetailDto {
  id: string;
  status: string;
  merchant_name: string;
  platform: string;
  purchase_local_date: string;
  purchase_local_time: string | null;
  currency: string;
  subtotal: number;
  discount_amount: number;
  delivery_fee?: number;
  service_fee?: number;
  tax_amount: number;
  tip_amount?: number;
  total_amount: number;
  payment_method: string | null;
  arithmetic_verified: boolean;
  confidence_score: number | null;
  cv_provider: string | null;
  cv_model: string | null;
  failure_reason: string | null;
  raw_extraction_json?: { tax_inclusive?: boolean; _audit?: { raw_ocr_text?: string | null; ocr_languages?: string } } | null;
  items: ReceiptItemDto[];
  insight?: { summary_text?: string } | null;
}

interface Expectation {
  match: string;
  label: string;
  expectedCurrency: string;
  expectedMerchant: RegExp;
  expectedDate?: string;
  expectedTotal: number;
  expectedPlatform?: string;
  expectedItemCount?: number;
  expectedSubtotal?: number;
}

const EXPECTATIONS: Expectation[] = [
  {
    match: "images (1)",
    label: "Kopi Kenangan (tilted + red pen circle)",
    expectedCurrency: "IDR",
    expectedMerchant: /kenangan/i,
    expectedDate: "2026-01-06",
    expectedTotal: 29000,
  },
  {
    match: "images (2)",
    label: "FORE COFFEE (tilted + TikTok overlay)",
    expectedCurrency: "IDR",
    expectedMerchant: /fore/i,
    expectedDate: "2025-11-18",
    expectedTotal: 18000,
  },
  {
    match: "ogI28LWYLJA4GFGSQeu0",
    label: "Kenangan Signature SMB (overhead)",
    expectedCurrency: "IDR",
    expectedMerchant: /kenangan/i,
    expectedDate: "2024-01-20",
    expectedTotal: 42000,
    expectedItemCount: 1,
    expectedSubtotal: 42000,
  },
  {
    match: "en-srd-055-grand-lux-cafe.jpg",
    label: "Grand Lux Cafe (US dine-in receipt)",
    expectedCurrency: "USD",
    expectedMerchant: /grand\s*lux/i,
    expectedDate: "2015-04-25",
    expectedTotal: 69.25,
  },
  {
    match: "en-srd-072-crisfield-seafood-restaurant.jpg",
    label: "Crisfield Seafood Restaurant (US takeout receipt)",
    expectedCurrency: "USD",
    expectedMerchant: /./,
    expectedDate: "2017-12-29",
    expectedTotal: 42.74,
  },
  {
    match: "id-digital-gofood-belikopi-singosari.jpg",
    label: "GoFood Customer — Belikopi Singosari",
    expectedPlatform: "gofood",
    expectedCurrency: "IDR",
    expectedMerchant: /belikopi/i,
    expectedTotal: 67800,
  },
  {
    match: "id-digital-grabfood-cfc-palu.jpg",
    label: "GrabFood — CFC RSUD Undata Palu",
    expectedPlatform: "grabfood",
    expectedCurrency: "IDR",
    expectedMerchant: /cfc/i,
    expectedDate: "2025-02-08",
    expectedTotal: 78799,
  },
  {
    match: "id-digital-grabfood-richeese-factory-palu.jpg",
    label: "GrabFood — Richeese Factory Palu",
    expectedPlatform: "grabfood",
    expectedCurrency: "IDR",
    expectedMerchant: /richeese/i,
    expectedDate: "2025-02-08",
    expectedTotal: 106000,
  },
  {
    match: "id-digital-shopeefood-nasgor-padang-bopet.jpg",
    label: "ShopeeFood — Nasgor Padang Bopet",
    expectedPlatform: "shopeefood",
    expectedCurrency: "IDR",
    expectedMerchant: /./,
    expectedTotal: 58100,
  },
  {
    match: "id-digital-shopeefood-bebek-surga-mks-order.jpg",
    label: "ShopeeFood — Bebek Surga Mks Tanjung",
    expectedPlatform: "shopeefood",
    expectedCurrency: "IDR",
    expectedMerchant: /bebek/i,
    expectedTotal: 42500,
  },
  {
    match: "id-digital-app-burger-king-email-dark-89k.jpeg",
    label: "Burger King Dark-Mode Email E-Receipt",
    expectedCurrency: "IDR",
    expectedMerchant: /burger\s*king/i,
    expectedDate: "2020-05-24",
    expectedTotal: 89500,
  },
  {
    match: "id-digital-app-kopi-kenangan-pickup.jpg",
    label: "Kopi Kenangan App Pickup",
    expectedCurrency: "IDR",
    expectedMerchant: /kenangan/i,
    expectedTotal: 20546,
  },
];

function mimeFromExt(name: string): string {
  const ext = extname(name).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".pdf") return "application/pdf";
  return "image/jpeg";
}

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`REAL RECEIPT ASSERTION FAILED: ${msg}`);
}

async function uploadFresh(fileName: string, buf: Buffer): Promise<string> {
  const buildForm = () => {
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array(buf)], fileName, { type: mimeFromExt(fileName) }));
    fd.append("timezone", "Asia/Jakarta");
    return fd;
  };

  let res = await fetch(`${BASE}/api/receipts/upload`, { method: "POST", body: buildForm() });
  if (res.status === 409) {
    const body = (await res.json()) as { existing_receipt_id?: string };
    if (body.existing_receipt_id) {
      const del = await fetch(`${BASE}/api/receipts/${body.existing_receipt_id}`, { method: "DELETE" });
      assert(del.ok, `DELETE duplicate ${body.existing_receipt_id} failed (${del.status})`);
      res = await fetch(`${BASE}/api/receipts/upload`, { method: "POST", body: buildForm() });
    }
  }
  assert(res.status === 202, `Expected 202 on upload of ${fileName}, got ${res.status}`);
  const data = (await res.json()) as { receipt_id?: string };
  assert(data.receipt_id, `Missing receipt_id for ${fileName}`);
  return data.receipt_id!;
}

async function pollReceipt(id: string, timeoutMs = 60_000): Promise<ReceiptDetailDto> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${BASE}/api/receipts/${id}`);
    assert(res.ok, `GET /api/receipts/${id} returned ${res.status}`);
    const body = (await res.json()) as { receipt: ReceiptDetailDto };
    if (["verified", "needs_review", "failed"].includes(body.receipt.status)) {
      return body.receipt;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for receipt ${id} to finish processing.`);
}

async function askChat(q: string): Promise<string> {
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: q }],
      timezone: "Asia/Jakarta",
    }),
  });
  if (!res.ok) {
    throw new Error(`REAL RECEIPT ASSERTION FAILED: /api/chat failed for "${q}": HTTP ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as { text?: string };
  return body.text ?? "";
}

async function hitlApprove(r: ReceiptDetailDto, overrides: Partial<ReceiptDetailDto> = {}): Promise<ReceiptDetailDto> {
  const patchRes = await fetch(`${BASE}/api/receipts/${r.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      merchant_name: overrides.merchant_name ?? r.merchant_name,
      platform: overrides.platform ?? r.platform,
      purchase_local_date: overrides.purchase_local_date ?? r.purchase_local_date,
      purchase_local_time: overrides.purchase_local_time ?? r.purchase_local_time,
      currency: overrides.currency ?? r.currency,
      subtotal: overrides.subtotal ?? r.subtotal,
      discount_amount: overrides.discount_amount ?? r.discount_amount,
      delivery_fee: overrides.delivery_fee ?? r.delivery_fee ?? 0,
      service_fee: overrides.service_fee ?? r.service_fee ?? 0,
      tax_amount: overrides.tax_amount ?? r.tax_amount,
      tip_amount: overrides.tip_amount ?? r.tip_amount ?? 0,
      total_amount: overrides.total_amount ?? r.total_amount,
      payment_method: overrides.payment_method ?? r.payment_method,
      items: r.items.map((i) => ({
        raw_name: i.raw_name,
        canonical_name: i.canonical_name,
        category: i.category,
        food_tags: i.food_tags ?? [],
        quantity: i.quantity,
        unit_price: i.unit_price ?? i.line_total / i.quantity,
        line_total: i.line_total,
        modifiers: i.modifiers ?? [],
        confidence: i.confidence ?? 0.9,
      })),
      approve: true,
      strict_math: false,
    }),
  });
  if (!patchRes.ok) {
    throw new Error(`REAL RECEIPT ASSERTION FAILED: HITL PATCH failed (${patchRes.status}): ${await patchRes.text()}`);
  }
  const patched = (await patchRes.json()) as { status: string; receipt: ReceiptDetailDto };
  assert(patched.status === "verified", `Expected verified after HITL PATCH, got ${patched.status}`);
  return patched.receipt;
}

async function main(): Promise<void> {
  const health = await fetch(`${BASE}/api/health`);
  assert(health.ok, `App healthcheck failed (${health.status})`);

  const entries = (await readdir(RECEIPTS_DIR)).sort();
  const selected = EXPECTATIONS.map((exp) => {
    const fileName = entries.find((e) => e.includes(exp.match));
    assert(fileName, `Missing corpus file matching ${exp.match}`);
    return { exp, fileName: fileName! };
  });

  const results: Array<{ file: string; exp: Expectation; latencyMs: number; receipt: ReceiptDetailDto }> = [];
  for (const { exp, fileName } of selected) {
    const buf = await readFile(join(RECEIPTS_DIR, fileName));
    const t0 = Date.now();
    const id = await uploadFresh(fileName, buf);
    const receipt = await pollReceipt(id);
    const latencyMs = Date.now() - t0;

    const thumbRes = await fetch(`${BASE}/api/receipts/${id}/file?variant=thumb`);
    assert(thumbRes.status === 200, `Thumbnail GET failed for ${fileName}: HTTP ${thumbRes.status}`);

    console.log("==================================================");
    console.log(`FILE: ${fileName} | ${exp.label} | ${latencyMs}ms | status=${receipt.status}`);
    console.log(
      JSON.stringify(
        {
          id: receipt.id,
          merchant: receipt.merchant_name,
          platform: receipt.platform,
          date: receipt.purchase_local_date,
          time: receipt.purchase_local_time,
          currency: receipt.currency,
          subtotal: receipt.subtotal,
          discount: receipt.discount_amount,
          delivery: receipt.delivery_fee,
          service: receipt.service_fee,
          tax: receipt.tax_amount,
          tax_inclusive: receipt.raw_extraction_json?.tax_inclusive ?? false,
          total: receipt.total_amount,
          payment_method: receipt.payment_method,
          arithmetic_verified: receipt.arithmetic_verified,
          confidence: receipt.confidence_score,
          provider: `${receipt.cv_provider}/${receipt.cv_model}`,
          ocr_languages: receipt.raw_extraction_json?._audit?.ocr_languages ?? null,
          has_raw_ocr_audit: Boolean(receipt.raw_extraction_json?._audit?.raw_ocr_text),
          items: receipt.items.map((i) => ({
            raw: i.raw_name,
            canonical: i.canonical_name,
            cat: i.category,
            qty: i.quantity,
            total: i.line_total,
          })),
          insight: receipt.insight?.summary_text ?? null,
        },
        null,
        2,
      ),
    );
    results.push({ file: fileName, exp, latencyMs, receipt });
  }

  for (const r of results) {
    assert(r.receipt.status !== "failed", `${r.file} failed: ${r.receipt.failure_reason}`);
    assert(r.receipt.items.length >= 1, `${r.file} extracted 0 items`);
    assert(r.receipt.total_amount > 0, `${r.file} extracted total <= 0`);
    assert(r.receipt.raw_extraction_json?._audit?.raw_ocr_text, `${r.file} missing _audit.raw_ocr_text provenance`);
    assert(
      r.receipt.currency === r.exp.expectedCurrency,
      `${r.file} currency mismatch: got ${r.receipt.currency}, expected ${r.exp.expectedCurrency}`,
    );
    assert(
      r.exp.expectedMerchant.test(r.receipt.merchant_name),
      `${r.file} merchant mismatch: got "${r.receipt.merchant_name}", expected ${r.exp.expectedMerchant}`,
    );
    if (r.exp.expectedPlatform) {
      assert(
        r.receipt.platform === r.exp.expectedPlatform,
        `${r.file} platform mismatch: got "${r.receipt.platform}", expected "${r.exp.expectedPlatform}"`,
      );
    }
    if (r.exp.expectedDate) {
      assert(
        r.receipt.purchase_local_date === r.exp.expectedDate,
        `${r.file} date mismatch: got "${r.receipt.purchase_local_date}", expected "${r.exp.expectedDate}"`,
      );
    }
    assert(
      Math.abs(r.receipt.total_amount - r.exp.expectedTotal) <= 0.02,
      `${r.file} total mismatch: got ${r.receipt.total_amount}, expected ${r.exp.expectedTotal}`,
    );
    if (r.exp.expectedItemCount !== undefined) {
      assert(
        r.receipt.items.length === r.exp.expectedItemCount,
        `${r.file} item count mismatch: got ${r.receipt.items.length}, expected ${r.exp.expectedItemCount}`,
      );
    }
    if (r.exp.expectedSubtotal !== undefined) {
      assert(
        Math.abs(r.receipt.subtotal - r.exp.expectedSubtotal) <= 0.02,
        `${r.file} subtotal mismatch: got ${r.receipt.subtotal}, expected ${r.exp.expectedSubtotal}`,
      );
    }
  }

  // HITL approve degraded/needs_review receipts needed for downstream bilingual chat queries
  const kopiResult = results.find((r) => r.file.includes("images (1)"));
  if (kopiResult && kopiResult.receipt.status === "needs_review") {
    const pre = await askChat("Give me total expenses for food on 6 January 2026");
    assert(/pending review/i.test(pre), `Expected pending review disclosure before Kopi Kenangan HITL, got: ${pre}`);
    await hitlApprove(kopiResult.receipt, { discount_amount: 19000 });
  }
  const bebekResult = results.find((r) => r.file.includes("bebek-surga-mks-order"));
  if (bebekResult && bebekResult.receipt.status === "needs_review") {
    await hitlApprove(bebekResult.receipt);
  }
  const foreResult = results.find((r) => r.file.includes("images (2)"));
  if (foreResult && foreResult.receipt.status === "needs_review") {
    await hitlApprove(foreResult.receipt);
  }
  const nasgorResult = results.find((r) => r.file.includes("nasgor-padang-bopet"));
  if (nasgorResult && nasgorResult.receipt.status === "needs_review") {
    await hitlApprove(nasgorResult.receipt);
  }

  console.log("\n==================================================");
  console.log("LIVE BILINGUAL /api/chat QUERIES (IDR + USD)");
  console.log("==================================================");
  const queries = [
    { q: "Give me total expenses for food on 20 January 2024", expect: /42,000/ },
    { q: "Give me total expenses for food on 18 November 2025", expect: /18,000/ },
    { q: "Give me total expenses for food on 25 April 2015", expect: /69\.25/ },
    { q: "Where did I buy coffee?", expect: /kenangan/i },
    { q: "Where did I buy milo?", expect: /fore/i },
    { q: "Where did I buy chicken?", expect: /cfc|richeese|grand\s*lux|chicken/i },
    { q: "Where did I buy bebek?", expect: /bebek/i },
    { q: "Where did I buy duck?", expect: /bebek/i },
    { q: "Where did I buy burger?", expect: /burger\s*king|grand\s*lux/i },
    { q: "Where did I buy nasi goreng?", expect: /nasgor|bopet|padang|omelet|sederhana/i },
  ];
  for (const item of queries) {
    const answer = await askChat(item.q);
    console.log(`\nQ: ${item.q}\nA: ${answer}`);
    assert(item.expect.test(answer), `Chat query "${item.q}" missing ${item.expect} in: ${answer}`);
  }

  console.log(`\nALL ${results.length} REAL RECEIPTS (IDR + USD) + HITL + BILINGUAL CHAT QUERIES PASSED.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
