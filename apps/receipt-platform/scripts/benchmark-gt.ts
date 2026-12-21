import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import {
  aggregateEvalReport,
  assignCorpusSplits,
  computeFoodGateMetrics,
  evaluateSingleReceipt,
  identifyLegacyTunedFilenames,
  type AggregateBucketMetrics,
  type CorpusSplit,
  type EvalRecord,
  type FoodGateCase,
  type ManifestEvalEntry,
} from "../src/lib/cv/eval-metrics";
import { classifyReceipt } from "../src/lib/cv/food-evidence";
import { RapidOcrVisionExtractor } from "../src/lib/cv/rapid-ocr";
import { evaluateAutoVerifyGate } from "../src/lib/cv/stp-gate";
import { getLocalParts } from "../src/lib/dates/resolve";

const CORPUS_DIR = process.env.CORPUS_DIR ?? resolve(import.meta.dir, "../../../strategies/files/receipts");
const OCR_SERVICE_URL = (process.env.OCR_SERVICE_URL ?? "http://127.0.0.1:8001").replace(/\/+$/, "");
const TODAY = getLocalParts(new Date(), "Asia/Jakarta").date;

const FOCUS_SOURCES = new Set([
  "mousserlane/id_receipt_dataset",
  "github:Ibnu/Nota-Dataset",
  "mychen76/receipt_cord_ocr_v2",
  "docjay131/receipts-ocr-dataset",
]);

const KNOWN_NON_FOOD_MANIFEST = new Set([
  "sea-sroie-37-western-eastern-stationery-sdn-bhd.jpg",
  "sea-sroie-38-western-eastern-st-tionery-sdn-bhd.jpg",
]);

function parseArgValue(prefix: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1) : null;
}

const SPLIT_ARG = parseArgValue("--split") ?? (process.argv.includes("--all") ? "all" : "val");
const INCLUDE_INTL = process.argv.includes("--include-intl");
const WRITE_SPLITS = process.argv.includes("--write-splits");
const ENFORCE_GATE = process.argv.includes("--gate");
const JSON_OUT_PATH = parseArgValue("--json");

function mimeOf(file: string): string {
  const e = extname(file).toLowerCase();
  if (e === ".png") return "image/png";
  if (e === ".webp") return "image/webp";
  return "image/jpeg";
}

function fmtPct(rate: number | null, num?: number, den?: number): string {
  if (rate === null) return "n/a";
  const pct = `${(rate * 100).toFixed(1)}%`;
  if (num !== undefined && den !== undefined) return `${num}/${den} (${pct})`;
  return pct;
}

function printBucketRow(label: string, b: AggregateBucketMetrics): void {
  console.log(
    label.padEnd(34),
    String(b.n).padStart(4),
    `${b.auto_verified}/${b.n}`.padStart(8),
    fmtPct(b.favr_total, b.false_verified_total, b.auto_verified).padStart(15),
    fmtPct(b.favr_core, b.false_verified_core, b.auto_verified).padStart(15),
    fmtPct(b.safe_stp_coverage, b.safe_verified_core, b.n).padStart(15),
    fmtPct(b.total_acc, b.total_ok, b.total_tot).padStart(15),
    fmtPct(b.date_acc, b.date_ok, b.date_tot).padStart(15),
    fmtPct(b.merchant_acc, b.merchant_ok, b.merchant_tot).padStart(15),
    fmtPct(b.item_f1).padStart(8),
    String(b.err).padStart(4),
  );
}

async function loadOrBuildSplits(entries: readonly ManifestEvalEntry[]): Promise<Record<string, CorpusSplit>> {
  const splitsPath = join(CORPUS_DIR, "splits.json");
  if (!WRITE_SPLITS) {
    try {
      const existing = JSON.parse(await readFile(splitsPath, "utf8")) as {
        splits?: Record<string, CorpusSplit>;
      };
      if (existing?.splits && typeof existing.splits === "object") {
        return existing.splits;
      }
    } catch {
      // Fall back to deterministic in-memory split computation when splits.json does not exist
    }
  }

  const legacyDev = identifyLegacyTunedFilenames(entries);
  const splits = assignCorpusSplits(entries, legacyDev);
  if (WRITE_SPLITS) {
    const counts = { dev: 0, val: 0, test_holdout: 0, unlabeled_smoke: 0 };
    for (const s of Object.values(splits)) counts[s]++;
    await writeFile(
      splitsPath,
      JSON.stringify(
        {
          generated_at: new Date().toISOString(),
          counts,
          splits,
        },
        null,
        2,
      ),
    );
    console.log(`Wrote frozen corpus splits to ${splitsPath}:`, counts);
  }
  return splits;
}

async function main() {
  const manifest = JSON.parse(await readFile(join(CORPUS_DIR, "manifest.json"), "utf8")) as {
    files: ManifestEvalEntry[];
  };
  const allEntries = manifest.files.filter((e) => e.source !== "existing_corpus");
  const splitMap = await loadOrBuildSplits(allEntries);

  const allowedSplits = new Set<CorpusSplit>(
    SPLIT_ARG === "all"
      ? ["dev", "val", "test_holdout", "unlabeled_smoke"]
      : SPLIT_ARG === "dev"
        ? ["dev"]
        : SPLIT_ARG === "test_holdout"
          ? ["test_holdout"]
          : ["val", "unlabeled_smoke"],
  );

  const sample = allEntries.filter((e) => {
    const sp = splitMap[e.filename] ?? (e.ground_truth === null ? "unlabeled_smoke" : "val");
    if (!allowedSplits.has(sp)) return false;
    return INCLUDE_INTL || FOCUS_SOURCES.has(e.source);
  });

  const extractor = new RapidOcrVisionExtractor(OCR_SERVICE_URL, 30_000);
  const records: EvalRecord[] = [];
  // Every corpus image is a food receipt, so this measures the costly error: real food turned away.
  const foodGateCases: FoodGateCase[] = [];
  const foodGateMisses: string[] = [];
  const unreadable: string[] = [];
  const allProblems: string[] = [];

  for (const e of sample) {
    const sp = splitMap[e.filename] ?? (e.ground_truth === null ? "unlabeled_smoke" : "val");
    try {
      const buf = await readFile(join(CORPUS_DIR, e.filename));
      const vis = await extractor.extract({
        originalImageBuffer: buf,
        pages: [{ buffer: buf, mimeType: mimeOf(e.filename) }],
        defaultTimezone: "Asia/Jakarta",
        isDigitalScreenshot: false,
        contrastRetry: false,
      });
      const meanOcrConfidence =
        typeof vis.audit?.mean_ocr_confidence === "number" ? vis.audit.mean_ocr_confidence : undefined;
      const cleansing =
        vis.audit?.cleansing && typeof vis.audit.cleansing === "object"
          ? (vis.audit.cleansing as Record<string, unknown>)
          : null;
      const cleansingMode = typeof cleansing?.mode === "string" ? cleansing.mode : undefined;

      const stp = evaluateAutoVerifyGate(vis.extraction, vis.provenance, {
        rawOcrText: vis.rawOcrText ?? null,
        meanOcrConfidence,
        cleansingMode,
        now: new Date(),
        timeZone: "Asia/Jakarta",
      });

      // Mirror receipts/service.ts: a parser "no receipt found" keeps its image (retryable) and is an extraction miss,
      // not a food-gate reject. Only a not_food decision deletes the image, so only that counts as a false reject.
      const gate = vis.extraction.is_food_receipt
        ? classifyReceipt({ ...vis.extraction, rawText: vis.rawOcrText ?? null })
        : classifyReceipt({ merchant_name: "", items: [], rawText: vis.rawOcrText ?? null });
      if (!vis.extraction.is_food_receipt && gate.tier !== "not_food") {
        unreadable.push(e.filename);
      } else {
        const label: FoodGateCase["label"] = KNOWN_NON_FOOD_MANIFEST.has(e.filename) ? "not_food" : "food";
        const outcome: FoodGateCase["outcome"] = gate.tier === "not_food" ? "rejected" : gate.needsReview ? "review" : "counted";
        foodGateCases.push({ label, outcome, tier: gate.tier, docType: gate.docType });
        if ((label === "food" && outcome !== "counted") || (label === "not_food" && outcome === "counted")) {
          foodGateMisses.push(`[${e.filename}] label=${label} outcome=${outcome} ${gate.reasons.join(" ")}`);
        }
      }

      const rec = evaluateSingleReceipt(e, sp, vis.extraction, vis.provenance, stp, TODAY);
      records.push(rec);
      if (rec.problems.length > 0) {
        allProblems.push(
          `[${rec.filename}] (${rec.split}) ${rec.problems.join(" ; ")} | auto=${rec.auto_verified} totalSrc=${rec.total_source ?? "n/a"}`,
        );
      }
    } catch (err) {
      records.push({
        filename: e.filename,
        source: e.source,
        split: sp,
        has_gt: e.ground_truth !== null,
        error: String(err),
        auto_verified: false,
        arithmetic_verified: false,
        structural_stp_eligible: false,
        gate_confidence: null,
        block_reasons: [],
        total_source: null,
        merchant_ok: null,
        total_ok: null,
        date_ok: null,
        currency_ok: null,
        item_score: {
          item_count_exact: null,
          item_count_abs_err: null,
          tp: 0,
          fp: 0,
          fn: 0,
          precision: null,
          recall: null,
          f1: null,
        },
        false_verified_total: false,
        false_verified_core: false,
        problems: [`CRASH: ${String(err)}`],
      });
      allProblems.push(`[${e.filename}] CRASH: ${String(err)}`);
    }
  }

  const report = aggregateEvalReport(records);
  const foodGate = computeFoodGateMetrics(foodGateCases);
  console.log("\n=== FOOD GATE ON REAL FOOD RECEIPTS (target: false reject ≤ 0.005, review ≤ 0.10) ===");
  console.log(JSON.stringify(foodGate));
  for (const miss of foodGateMisses) console.log("  " + miss);
  console.log(`Unreadable (parser found no receipt; image kept, user can retry): ${unreadable.length}/${sample.length}`);
  const scopeLabel = INCLUDE_INTL ? "ALL SOURCES" : "IDR + USD FOCUS";
  console.log(`\n=== GOLD BENCHMARK (${scopeLabel}, split=${SPLIT_ARG}, n=${sample.length}) ===`);
  console.log(
    "Source".padEnd(34),
    "n".padStart(4),
    "AutoVer".padStart(8),
    "FAVR_tot".padStart(15),
    "FAVR_core".padStart(15),
    "SafeSTP".padStart(15),
    "Total".padStart(15),
    "ExactDate".padStart(15),
    "Merchant".padStart(15),
    "ItemF1".padStart(8),
    "Err".padStart(4),
  );
  for (const [src, bucket] of Object.entries(report.by_source)) {
    printBucketRow(src, bucket);
  }
  console.log("-".repeat(154));
  printBucketRow("OVERALL GT", report.overall);

  if (report.unlabeled_smoke.n > 0) {
    console.log("\n=== UNLABELED SMOKE (EXCLUDED FROM GT DENOMINATORS) ===");
    printBucketRow("unlabeled_smoke", report.unlabeled_smoke);
  }

  console.log(`\n=== CONFIDENCE CALIBRATION (ECE=${report.ece ?? "n/a"}) ===`);
  for (const bin of report.calibration_bins) {
    console.log(
      bin.label.padEnd(10),
      `n=${String(bin.count).padStart(4)}`,
      `avg_conf=${bin.avg_confidence ?? "n/a"}`.padEnd(18),
      `emp_total_acc=${bin.empirical_total_accuracy ?? "n/a"}`,
    );
  }

  console.log("\n=== PRECISION-COVERAGE CURVE ===");
  for (const pt of report.precision_coverage_curve) {
    console.log(
      `cutoff>=${pt.cutoff.toFixed(2)}`,
      `auto=${pt.auto_verified}`.padEnd(10),
      `false_tot=${pt.false_verified_total}`.padEnd(13),
      `cov=${fmtPct(pt.coverage)}`.padEnd(12),
      `prec=${fmtPct(pt.precision)}`.padEnd(13),
      `favr=${fmtPct(pt.favr_total)}`,
    );
  }

  console.log(`\n=== FALSE AUTO-VERIFICATIONS (${report.false_auto_verifications.length}) ===`);
  for (const fav of report.false_auto_verifications) {
    console.log(
      `[${fav.filename}] (${fav.source}) totalSrc=${fav.total_source ?? "n/a"} conf=${fav.gate_confidence ?? "n/a"} | ${fav.problems.join(" ; ")}`,
    );
  }

  if (allProblems.length > 0) {
    console.log(`\n=== FIELD MISSES (${allProblems.length}/${sample.length}) ===`);
    for (const m of allProblems.slice(0, 40)) console.log(m);
    if (allProblems.length > 40) console.log(`... (${allProblems.length - 40} more)`);
  }

  if (JSON_OUT_PATH) {
    const absOut = resolve(JSON_OUT_PATH);
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, JSON.stringify({ split: SPLIT_ARG, scope: scopeLabel, report, records }, null, 2));
    console.log(`\nWrote JSON report to ${absOut}`);
  }

  const foodGateOk = (foodGate.food_false_reject ?? 0) <= 0.005 && foodGate.non_food_counted === 0;
  if (ENFORCE_GATE && (!report.gate_passed || !foodGateOk)) {
    console.error(
      `\nBENCHMARK GATE FAILED: false_verified_total=${report.overall.false_verified_total}, food_false_reject=${foodGate.food_false_reject}, non_food_counted=${foodGate.non_food_counted}.`,
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
