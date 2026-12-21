import { readdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const BASE = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const CORPUS_DIR = process.env.CORPUS_DIR ?? resolve(import.meta.dir, "../../../strategies/files/receipts");
const CLEAN_FAILED = process.argv.includes("--clean-failed");
const SYNC_ALL = process.argv.includes("--all");
const INCLUDE_INTL = process.argv.includes("--include-intl");

const FOCUS_CURRENCIES = new Set(["IDR", "USD"]);
const FOCUS_SOURCES = new Set([
  "mousserlane/id_receipt_dataset",
  "github:Ibnu/Nota-Dataset",
  "mychen76/receipt_cord_ocr_v2",
  "docjay131/receipts-ocr-dataset",
]);

const PROVEN_REAL_MATCHES = [
  "images (1)",
  "images (2)",
  "ogI28LWYLJA4GFGSQeu0",
  "id-digital-gofood-belikopi-singosari.jpg",
  "id-digital-grabfood-cfc-palu.jpg",
  "id-digital-grabfood-richeese-factory-palu.jpg",
  "id-digital-shopeefood-nasgor-padang-bopet.jpg",
  "id-digital-shopeefood-bebek-surga-mks-order.jpg",
  "id-digital-app-burger-king-email-dark-89k.jpeg",
  "id-digital-app-kopi-kenangan-pickup.jpg",
];

const CURATED_EXTRA_FILES = [
  // 5 distinct 2026 Indonesian thermal receipts (Nota-Dataset; f128-58 duplicate omitted)
  "id-thermal2026-cv-baraiat-tiga-23.jpg",
  "id-thermal2026-chicken-planet-52.jpg",
  "id-thermal2026-chicken-planet-53.jpg",
  "id-thermal2026-f128-01.jpg",
  "id-thermal2026-sv-barakat-tiga-25.jpg",
  // 2 promoted Indonesian CORD receipts
  "id-cord-gt-25-yang-yum-gui.jpg",
  "id-cord-gt-49-nasi-putih.jpg",
  // 7 real US receipts (USD)
  "en-srd-016-brasas-restaurant.jpg",
  "en-srd-028-spiral-diner-bakery.jpg",
  "en-srd-044-trattoria-saporito.jpg",
  "en-srd-055-grand-lux-cafe.jpg",
  "en-srd-072-crisfield-seafood-restaurant.jpg",
  "en-srd-106-srd-106.jpg",
  "en-srd-172-srd-172.jpg",
];

interface ReceiptRow {
  id: string;
  merchant_name: string;
  purchase_local_date: string;
  cv_provider: string | null;
  status: string;
  currency: string;
  total_amount: number;
}

function mimeFromExt(name: string): string {
  const ext = extname(name).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".pdf") return "application/pdf";
  return "image/jpeg";
}

async function listAllReceipts(): Promise<ReceiptRow[]> {
  const rows: ReceiptRow[] = [];
  for (let page = 1; page <= 50; page++) {
    const res = await fetch(`${BASE}/api/receipts?limit=100&page=${page}&sort=created_at`, { cache: "no-store" });
    if (!res.ok) throw new Error(`GET /api/receipts failed: HTTP ${res.status}`);
    const json = (await res.json()) as { items?: ReceiptRow[]; total?: number };
    const batch = json.items ?? [];
    rows.push(...batch);
    if (rows.length >= (json.total ?? 0) || batch.length === 0) break;
  }
  return rows;
}

async function waitForTerminal(id: string): Promise<ReceiptRow> {
  for (let i = 0; i < 45; i++) {
    const res = await fetch(`${BASE}/api/receipts/${id}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`GET /api/receipts/${id} failed: HTTP ${res.status}`);
    const json = (await res.json()) as { receipt: ReceiptRow };
    if (["verified", "needs_review", "failed"].includes(json.receipt.status)) {
      return json.receipt;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for receipt ${id}`);
}

async function main() {
  const modeLabel = `${SYNC_ALL ? "ALL manifest" : "curated 35"}, ${INCLUDE_INTL ? "ALL currencies" : "IDR + USD focus"}`;
  console.log(`Syncing live DB at ${BASE} from ${CORPUS_DIR} (${modeLabel})...`);

  // 1. Remove synthetic seed rows, non-focus currencies (unless --include-intl), duplicate Sabilal photo, and optionally stale failed rows
  const existing = await listAllReceipts();
  let deletedSeeds = 0;
  let deletedNonFocus = 0;
  let deletedDupPhotos = 0;
  let deletedFailed = 0;
  let seenSabilal249k = false;

  for (const row of existing) {
    const isSeed = row.cv_provider === "seed";
    const isNonFocus = !INCLUDE_INTL && !FOCUS_CURRENCIES.has(row.currency.toUpperCase());
    const isFailedClean = CLEAN_FAILED && row.status === "failed";
    const isSabilalDup =
      !INCLUDE_INTL &&
      /sabilal/i.test(row.merchant_name) &&
      row.purchase_local_date === "2026-01-21" &&
      Math.abs(row.total_amount - 249000) <= 1;

    if (isSabilalDup && !seenSabilal249k && !isSeed) {
      seenSabilal249k = true;
      continue;
    }

    if (isSeed || isNonFocus || isFailedClean || isSabilalDup) {
      const del = await fetch(`${BASE}/api/receipts/${row.id}`, { method: "DELETE" });
      if (!del.ok) throw new Error(`DELETE ${row.id} failed: HTTP ${del.status}`);
      if (isSeed) deletedSeeds++;
      else if (isNonFocus) deletedNonFocus++;
      else if (isSabilalDup) deletedDupPhotos++;
      else deletedFailed++;
    }
  }
  console.log(
    `Cleanup: deleted ${deletedSeeds} seed, ${deletedNonFocus} non-IDR/USD, ${deletedDupPhotos} dup photo(s), ${deletedFailed} failed row(s).`,
  );

  // 2. Select real receipt filenames
  let selectedFiles: string[];
  if (SYNC_ALL) {
    const manifest = JSON.parse(await readFile(join(CORPUS_DIR, "manifest.json"), "utf8")) as {
      files: Array<{ filename: string; source: string }>;
    };
    selectedFiles = manifest.files
      .filter((f) => {
        if (INCLUDE_INTL) return true;
        if (FOCUS_SOURCES.has(f.source)) return true;
        return f.source === "existing_corpus" && !f.filename.includes("s5vd1cuj4w081");
      })
      .map((f) => f.filename);
  } else {
    const dirFiles = await readdir(CORPUS_DIR);
    const chosen = new Set<string>();
    for (const pat of PROVEN_REAL_MATCHES) {
      const found = dirFiles.find((f) => f === pat || f.includes(pat));
      if (!found) throw new Error(`Missing proven real receipt matching "${pat}" in ${CORPUS_DIR}`);
      chosen.add(found);
    }
    for (const f of dirFiles.filter((name) => name.startsWith("id-full-") && /\.(?:jpe?g|png|webp)$/i.test(name)).sort()) {
      chosen.add(f);
    }
    for (const f of CURATED_EXTRA_FILES) {
      if (!dirFiles.includes(f)) throw new Error(`Missing curated real receipt "${f}" in ${CORPUS_DIR}`);
      chosen.add(f);
    }
    selectedFiles = [...chosen];
  }

  // 3. Upload & await processing (idempotent: skips HTTP 409 duplicates)
  let uploaded = 0;
  let skippedDup = 0;
  let verified = 0;
  let needsReview = 0;
  let failed = 0;

  for (const fileName of selectedFiles) {
    const buf = await readFile(join(CORPUS_DIR, fileName));
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array(buf)], fileName, { type: mimeFromExt(fileName) }));
    fd.append("timezone", "Asia/Jakarta");

    const res = await fetch(`${BASE}/api/receipts/upload`, { method: "POST", body: fd });
    if (res.status === 409) {
      skippedDup++;
      console.log(`[SKIP dup] ${fileName}`);
      continue;
    }
    if (res.status !== 202) {
      const txt = await res.text().catch(() => "");
      console.log(`[FAIL http ${res.status}] ${fileName}: ${txt}`);
      failed++;
      continue;
    }
    const { receipt_id } = (await res.json()) as { receipt_id: string };
    const final = await waitForTerminal(receipt_id);
    uploaded++;
    if (final.status === "verified") verified++;
    else if (final.status === "needs_review") needsReview++;
    else failed++;
    console.log(`[${final.status.toUpperCase()}] ${fileName} -> ${final.merchant_name} (${final.currency} ${final.total_amount})`);
  }

  console.log("\n=== SYNC SUMMARY ===");
  console.log(
    `Target: ${selectedFiles.length} | Deleted seeds: ${deletedSeeds} | Deleted non-focus: ${deletedNonFocus} | Deleted dup photos: ${deletedDupPhotos} | Uploaded: ${uploaded} | Skipped dup: ${skippedDup} | Verified: ${verified} | Needs review: ${needsReview} | Failed: ${failed}`,
  );

  // 4. Report live all-time insights KPIs
  const insRes = await fetch(`${BASE}/api/insights?from=2005-01-01`, { cache: "no-store" });
  if (insRes.ok) {
    const ins = (await insRes.json()) as {
      sample_size: number;
      pending_review_count: number;
      kpis: Array<{ currency: string; receipt_count: number; grand_total: number; food_subtotal: number; discounts: number }>;
    };
    console.log(`\nLive All-Time Dashboard (verified=${ins.sample_size}, pending_review=${ins.pending_review_count}):`);
    for (const k of ins.kpis) {
      console.log(`  ${k.currency}: ${k.receipt_count} receipt(s) | total=${k.grand_total} | subtotal=${k.food_subtotal} | discounts=${k.discounts}`);
    }
  }
}

main().catch((err) => {
  console.error("Real-receipt sync failed:", err);
  process.exit(1);
});
