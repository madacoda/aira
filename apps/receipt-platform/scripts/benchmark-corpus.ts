import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { preprocessReceiptBuffer } from "../src/lib/cv/preprocess";
import { LocalOcrVisionExtractor } from "../src/lib/cv/local-ocr";
import { RapidOcrVisionExtractor } from "../src/lib/cv/rapid-ocr";
import { reconcileReceipt } from "../src/lib/cv/reconcile";
import { computeReceiptInsight } from "../src/lib/insights/rules";
import type { VisionExtractorPort } from "../src/lib/ports";

const corpusDir = process.env.CORPUS_DIR ?? resolve(import.meta.dir, "../../../strategies/files/receipts");
const mode = process.argv.includes("--all") ? "all" : "stratified";

function mimeOf(file: string): string {
  const e = extname(file).toLowerCase();
  if (e === ".png") return "image/png";
  if (e === ".webp") return "image/webp";
  if (e === ".pdf") return "application/pdf";
  return "image/jpeg";
}

function classifyBucket(file: string): string {
  if (file.startsWith("id-digital-gofood-")) return "gofood";
  if (file.startsWith("id-digital-grabfood-")) return "grabfood";
  if (file.startsWith("id-digital-shopeefood-")) return "shopeefood";
  if (file.startsWith("id-digital-app-")) return "brand_app";
  if (file.startsWith("id-top-")) return "top_chain";
  if (file.startsWith("id-viral-")) return "viral_pos";
  if (file.startsWith("id-niche-") || file.startsWith("id-mall-")) return "niche_mall";
  if (file.startsWith("id-full-")) return "id_full_gt";
  if (file.startsWith("id-thermal2026-")) return "id_thermal_2026";
  if (file.startsWith("id-cord-gt-")) return "id_cord_gt";
  if (file.startsWith("en-srd-")) return "en_srd_gt";
  if (file.startsWith("sea-sroie-")) return "sea_sroie";
  if (file.startsWith("en-wild-")) return "en_wild";
  return "original_4";
}

const allFiles = readdirSync(corpusDir)
  .filter((f) => statSync(join(corpusDir, f)).isFile() && /\.(jpe?g|png|webp|pdf)$/i.test(f))
  .sort();

const ogFile = allFiles.find((f) => f.startsWith("ogI28"));
const STRATIFIED_SET = [
  "images (1).jpg",
  "images (2).jpg",
  ogFile,
  "s5vd1cuj4w081.jpg",
  "id-top-solaria-dual.jpg",
  "id-top-kfc-padang-scan.jpg",
  "id-top-jco-transmart-jakarta.jpg",
  "id-top-geprek-bensu-gofood-bandung.jpg",
  "id-top-starbucks-jakarta-1.jpg",
  "id-top-indomaret-merak.jpg",
  "id-top-mcd-taman-alfa-qr-bill.jpg",
  "id-viral-marugame-udon.jpg",
  "id-viral-shihlin-xxl-chicken.jpg",
  "id-viral-kfc-winger-hc.jpg",
  "id-viral-padang-ayam-pop-sambal.jpg",
  "id-viral-seafood-kepiting-12mp.jpg",
  "id-viral-warung-hagia-qris.jpg",
  "id-digital-gofood-belikopi-singosari.jpg",
  "id-digital-gofood-dominos-bandung-gopaylater.jpg",
  "id-digital-gofood-merchant-risol-38k.jpg",
  "id-digital-gofood-merchant-salad-buah-large.jpg",
  "id-digital-gofood-merchant-stik-keju-salad.jpg",
  "id-digital-grabfood-cfc-palu.jpg",
  "id-digital-grabfood-richeese-factory-palu.jpg",
  "id-digital-grabfood-point-coffee-bogor.jpg",
  "id-digital-grabfood-pisang-goreng-jurumudi.png",
  "id-digital-grabfood-mcd-sarinah-thamrin.jpg",
  "id-digital-shopeefood-bebek-surga-mks-order.jpg",
  "id-digital-shopeefood-bebek-surga-mks-checkout.jpg",
  "id-digital-shopeefood-rm-padang-lamak-paid.webp",
  "id-digital-shopeefood-nasgor-padang-bopet.jpg",
  "id-digital-shopeefood-slip-bopet-kebon-jeruk.jpg",
  "id-digital-shopeefood-familymart-bojongsari.jpeg",
  "id-digital-shopeefood-mcd-voucher-deals.jpg",
  "id-digital-app-kopi-kenangan-pickup.jpg",
  "id-digital-app-kopi-kenangan-seliter.jpeg",
  "id-digital-app-mcd-indonesia-gopay-49k.jpg",
  "id-digital-app-mcd-myorder-graha-family.jpg",
  "id-digital-app-mcd-email-cc-38k.jpeg",
  "id-digital-app-mie-gacoan-dramaga-esb.jpg",
  "id-digital-app-mie-gacoan-tebet-qris-277k.jpg",
  "id-digital-app-burger-king-order-89k.jpeg",
  "id-digital-app-burger-king-email-dark-89k.jpeg",
  "id-digital-app-hokben-metropolitan-qris.jpg",
  "id-digital-app-alfagift-mixed-grocery.jpg",
].filter((f): f is string => typeof f === "string" && allFiles.includes(f));

const targets = mode === "all" ? allFiles : STRATIFIED_SET;
const ocrServiceUrl = process.env.OCR_SERVICE_URL?.trim() || "";
const extractor: VisionExtractorPort = ocrServiceUrl
  ? new RapidOcrVisionExtractor(ocrServiceUrl)
  : new LocalOcrVisionExtractor();
const now = new Date();

interface BucketStats {
  total: number;
  verified: number;
  needs_review: number;
  rejected: number;
  crashed: number;
}

const byBucket = new Map<string, BucketStats>();
let peakRssMb = 0;

function trackRss(): number {
  const mb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  if (mb > peakRssMb) peakRssMb = mb;
  return mb;
}

async function main(): Promise<void> {
  console.log(`Benchmarking ${targets.length} receipt(s) from ${corpusDir} (mode=${mode}, engine=${extractor.name}${ocrServiceUrl ? ` @ ${ocrServiceUrl}` : ""})`);
  for (const file of targets) {
    const bucket = classifyBucket(file);
    const stats = byBucket.get(bucket) ?? { total: 0, verified: 0, needs_review: 0, rejected: 0, crashed: 0 };
    stats.total++;
    byBucket.set(bucket, stats);

    try {
      const buf = readFileSync(join(corpusDir, file));
      const mime = mimeOf(file);
      const origBuf = mime === "application/pdf" ? undefined : buf;
      const p1 = ocrServiceUrl ? null : await preprocessReceiptBuffer(buf, mime, { contrastEnhance: false });
      let res = await extractor.extract({
        pages: p1 ? p1.pages : [{ buffer: buf, mimeType: mime }],
        originalImageBuffer: origBuf,
        defaultTimezone: "Asia/Jakarta",
        isDigitalScreenshot: p1?.isDigitalScreenshot,
        wasInverted: p1?.wasInverted,
      });
      const r1 = res.extraction.is_food_receipt
        ? reconcileReceipt(res.extraction, now, "Asia/Jakarta", {
            meanOcrConfidence: typeof res.audit?.mean_ocr_confidence === "number" ? res.audit.mean_ocr_confidence : undefined,
          })
        : null;
      if (!res.extraction.is_food_receipt || res.extraction.overall_confidence < 0.75 || !r1?.arithmetic_verified) {
        const p2 = ocrServiceUrl ? null : await preprocessReceiptBuffer(buf, mime, { contrastEnhance: true });
        const res2 = await extractor.extract({
          pages: p2 ? p2.pages : [{ buffer: buf, mimeType: mime }],
          originalImageBuffer: origBuf,
          defaultTimezone: "Asia/Jakarta",
          contrastRetry: true,
          isDigitalScreenshot: p2?.isDigitalScreenshot,
          wasInverted: p2?.wasInverted,
        });
        const r2 = res2.extraction.is_food_receipt
          ? reconcileReceipt(res2.extraction, now, "Asia/Jakarta", {
              meanOcrConfidence: typeof res2.audit?.mean_ocr_confidence === "number" ? res2.audit.mean_ocr_confidence : undefined,
            })
          : null;
        if (
          (!res.extraction.is_food_receipt && res2.extraction.is_food_receipt) ||
          (res.extraction.is_food_receipt &&
            res2.extraction.is_food_receipt &&
            !r1?.arithmetic_verified &&
            Boolean(r2?.arithmetic_verified))
        ) {
          res = res2;
        }
      }

      const rss = trackRss();
      const ext = res.extraction;
      if (!ext.is_food_receipt) {
        stats.rejected++;
        console.log(`REJECT       | rss=${rss}MB | ${file} | reason=${ext.rejection_reason}`);
        continue;
      }

      const todayIso = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
      const recon = reconcileReceipt(ext, now, "Asia/Jakarta", {
        hasExplicitDate: !/Year inferred/i.test(ext.extraction_notes ?? "") && ext.purchase_local_date !== todayIso,
        meanOcrConfidence: typeof res.audit?.mean_ocr_confidence === "number" ? res.audit.mean_ocr_confidence : undefined,
      });
      const insight = computeReceiptInsight({ receipt: ext, trailing30dTotals: [] });
      if (recon.recommended_status === "verified") stats.verified++;
      else stats.needs_review++;

      const itemsLabel = ext.items
        .slice(0, 4)
        .map((i) => `${i.quantity}x ${i.raw_name}[${i.canonical_name}](${i.line_total})`)
        .join("; ");
      console.log(
        `${recon.recommended_status.toUpperCase().padEnd(12)} | rss=${rss}MB | ${file} | plat=${ext.platform} | merch="${ext.merchant_name}" | dt=${ext.purchase_local_date} ${ext.purchase_local_time ?? "-"} | ${ext.currency} sub=${ext.subtotal} disc=${ext.discount_amount} del=${ext.delivery_fee} svc=${ext.service_fee} tax=${ext.tax_amount}${ext.tax_inclusive ? "(incl)" : ""} tot=${ext.total_amount} | items(${ext.items.length})=[${itemsLabel}] | math=${recon.arithmetic_verified} | insight="${insight.summary_text}"`,
      );
    } catch (err) {
      stats.crashed++;
      trackRss();
      console.log(`CRASH        | ${file} | ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let tv = 0, tr = 0, trej = 0, tcr = 0;
  console.log("\n=== PER-BUCKET SUMMARY ===");
  for (const [b, s] of [...byBucket.entries()].sort()) {
    tv += s.verified;
    tr += s.needs_review;
    trej += s.rejected;
    tcr += s.crashed;
    console.log(
      `${b.padEnd(12)} total=${String(s.total).padStart(2)} verified=${String(s.verified).padStart(2)} needs_review=${String(s.needs_review).padStart(2)} rejected=${String(s.rejected).padStart(2)} crashed=${s.crashed}`,
    );
  }
  console.log(
    `\n=== TOTAL (${targets.length}) === VERIFIED=${tv} NEEDS_REVIEW=${tr} EXTRACTED=${tv + tr} REJECTED=${trej} CRASHED=${tcr} PEAK_RSS=${peakRssMb}MB`,
  );
  if (tcr > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
