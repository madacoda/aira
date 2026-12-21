import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { RapidOcrVisionExtractor } from "../src/lib/cv/rapid-ocr";
import { reviewReceiptExtraction, type ReviewGrade } from "../src/lib/cv/reviewer";

const CORPUS_DIR = process.env.CORPUS_DIR ?? resolve(import.meta.dir, "../../../strategies/files/receipts");
const REPORT_PATH =
  process.env.REVIEW_REPORT_PATH ?? resolve(import.meta.dir, "../../../strategies/results/deep-review-report.md");
const OCR_SERVICE_URL = (process.env.OCR_SERVICE_URL ?? "http://127.0.0.1:8001").replace(/\/+$/, "");
const RUN_FULL = process.argv.includes("--full");
const RUN_ALL = process.argv.includes("--all");
const INCLUDE_INTL = process.argv.includes("--include-intl");
const FOCUS_SOURCES = new Set([
  "mousserlane/id_receipt_dataset",
  "github:Ibnu/Nota-Dataset",
  "mychen76/receipt_cord_ocr_v2",
  "docjay131/receipts-ocr-dataset",
]);

interface ManifestEntry {
  filename: string;
  source: string;
  ground_truth: Record<string, unknown> | null;
}

interface ExpectedFields {
  total: number | null;
  currency: string | null;
}

interface SliceStats {
  n: number;
  arithOk: number;
  verified: number;
  orphansFound: number;
  unbalanced: number;
  recoverable: number;
  trustSum: number;
  grades: Record<ReviewGrade, number>;
}

interface ReviewedRow {
  filename: string;
  source: string;
  currency: string;
  modality: string;
  grade: ReviewGrade;
  trustScore: number;
  arithOk: boolean;
  verified: boolean;
  total: number;
  gtTotal: number | null;
  orphans: string[];
  suggestions: string[];
  resolvesMath: boolean;
  tags: string[];
  error?: string;
}

function mimeOf(file: string): string {
  const e = extname(file).toLowerCase();
  if (e === ".png") return "image/png";
  if (e === ".webp") return "image/webp";
  return "image/jpeg";
}

function parseGtNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;
  let s = v.replace(/[^0-9.,]/g, "").trim();
  if (!s) return null;
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  else if (/^\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, "");
  else if (/^\d{1,3}(\.\d{3})+,\d{2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function extractExpected(entry: ManifestEntry): ExpectedFields | null {
  const gt = entry.ground_truth;
  if (!gt) return null;
  if (entry.source === "mousserlane/id_receipt_dataset") {
    const raw = (gt.raw_gt_parse ?? {}) as Record<string, unknown>;
    const summary = (raw.summary ?? null) as Record<string, unknown> | null;
    const totalObj = raw.total && typeof raw.total === "object" ? (raw.total as Record<string, unknown>) : null;
    return { total: parseGtNum(summary?.total ?? totalObj?.total_price ?? raw.total ?? raw.grand_total ?? null), currency: "IDR" };
  }
  if (entry.source === "mychen76/receipt_cord_ocr_v2") {
    const totRaw =
      gt.total && typeof gt.total === "object"
        ? ((gt.total as Record<string, unknown>).total_price ??
          (gt.total as Record<string, unknown>).total ??
          Object.values(gt.total as Record<string, unknown>)[0])
        : gt.total;
    return { total: parseGtNum(totRaw), currency: "IDR" };
  }
  if (entry.source === "docjay131/receipts-ocr-dataset") {
    return { total: parseGtNum(gt.total ?? gt.totalAmount), currency: "USD" };
  }
  if (entry.source === "jsdnrs/ICDAR2019-SROIE") {
    return { total: parseGtNum(gt.total), currency: "MYR" };
  }
  if (entry.source === "podbilabs/wildreceipt-donut") {
    return { total: parseGtNum(gt.Total_value), currency: null };
  }
  return null;
}

function emptySlice(): SliceStats {
  return {
    n: 0,
    arithOk: 0,
    verified: 0,
    orphansFound: 0,
    unbalanced: 0,
    recoverable: 0,
    trustSum: 0,
    grades: { A: 0, B: 0, C: 0, D: 0, F: 0 },
  };
}

function recordSlice(map: Map<string, SliceStats>, key: string, row: ReviewedRow) {
  const s = map.get(key) ?? emptySlice();
  map.set(key, s);
  s.n++;
  if (row.arithOk) s.arithOk++;
  if (row.verified) s.verified++;
  if (row.orphans.length > 0) s.orphansFound++;
  if (!row.arithOk) {
    s.unbalanced++;
    if (row.resolvesMath) s.recoverable++;
  }
  s.trustSum += row.trustScore;
  s.grades[row.grade]++;
}

function pct(num: number, den: number): string {
  if (den === 0) return "n/a";
  return `${Math.round((num / den) * 100)}%`;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function renderSliceTable(title: string, map: Map<string, SliceStats>): string {
  const lines = [
    `## ${title}`,
    "",
    "| Slice | n | Avg Trust | Arith OK | Auto-Verified | A | B | C | D | F | Orphans | Recoverable |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [key, s] of [...map.entries()].sort((a, b) => b[1].n - a[1].n)) {
    const avgTrust = s.n > 0 ? Math.round((s.trustSum / s.n) * 100) : 0;
    lines.push(
      `| \`${key}\` | ${s.n} | ${avgTrust}% | ${s.arithOk}/${s.n} (${pct(s.arithOk, s.n)}) | ${s.verified}/${s.n} (${pct(s.verified, s.n)}) | ${s.grades.A} | ${s.grades.B} | ${s.grades.C} | ${s.grades.D} | ${s.grades.F} | ${s.orphansFound} (${pct(s.orphansFound, s.n)}) | ${s.recoverable}/${s.unbalanced} (${pct(s.recoverable, s.unbalanced)}) |`,
    );
  }
  return lines.join("\n");
}

async function main() {
  const t0 = Date.now();
  const manifest = JSON.parse(await readFile(join(CORPUS_DIR, "manifest.json"), "utf8")) as { files: ManifestEntry[] };
  const bySrc = new Map<string, ManifestEntry[]>();
  for (const e of manifest.files) {
    if (e.source === "existing_corpus") continue;
    const list = bySrc.get(e.source) ?? [];
    list.push(e);
    bySrc.set(e.source, list);
  }

  const sample: ManifestEntry[] = RUN_FULL
    ? manifest.files.filter((e) => INCLUDE_INTL || FOCUS_SOURCES.has(e.source) || (e.source === "existing_corpus" && !e.filename.includes("s5vd1cuj4w081")))
    : RUN_ALL
      ? manifest.files.filter((e) => e.source !== "existing_corpus" && (INCLUDE_INTL || FOCUS_SOURCES.has(e.source)))
      : [
          ...(bySrc.get("mousserlane/id_receipt_dataset") ?? []),
          ...(bySrc.get("github:Ibnu/Nota-Dataset") ?? []).slice(0, 10),
          ...(bySrc.get("mychen76/receipt_cord_ocr_v2") ?? []).filter((_, i) => i % 6 === 0).slice(0, 10),
          ...(bySrc.get("docjay131/receipts-ocr-dataset") ?? []).filter((_, i) => i % 8 === 0).slice(0, 16),
          ...(INCLUDE_INTL
            ? [
                ...(bySrc.get("jsdnrs/ICDAR2019-SROIE") ?? []).filter((_, i) => i % 6 === 0).slice(0, 10),
                ...(bySrc.get("podbilabs/wildreceipt-donut") ?? []).filter((_, i) => i % 5 === 0).slice(0, 10),
              ]
            : []),
        ];

  const extractor = new RapidOcrVisionExtractor(OCR_SERVICE_URL, 30_000);
  const rows: ReviewedRow[] = [];
  const bySource = new Map<string, SliceStats>();
  const byCurrency = new Map<string, SliceStats>();
  const byModality = new Map<string, SliceStats>();
  const tagCounts = new Map<string, { count: number; samples: string[] }>();
  const suspectedGtNoise: ReviewedRow[] = [];

  for (const entry of sample) {
    try {
      const buf = await readFile(join(CORPUS_DIR, entry.filename));
      const vis = await extractor.extract({
        originalImageBuffer: buf,
        pages: [{ buffer: buf, mimeType: mimeOf(entry.filename) }],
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
      const modality = typeof cleansing?.mode === "string" ? cleansing.mode : "unknown";
      const hasExplicitDate = !/Date missing|Year inferred/i.test(vis.extraction.extraction_notes ?? "");
      const review = reviewReceiptExtraction(vis.extraction, {
        rawOcrText: vis.rawOcrText ?? null,
        meanOcrConfidence,
        cleansingMode: modality,
        hasExplicitDate,
        timeZone: "Asia/Jakarta",
      });
      const exp = extractExpected(entry);
      const row: ReviewedRow = {
        filename: entry.filename,
        source: entry.source,
        currency: vis.extraction.currency,
        modality,
        grade: review.grade,
        trustScore: review.trust_score,
        arithOk: review.math_summary.balanced,
        verified: !review.needs_attention && review.math_summary.balanced,
        total: vis.extraction.total_amount,
        gtTotal: exp?.total ?? null,
        orphans: review.orphaned_priced_lines.map((o) => `${o.raw_line} [${o.suggested_role}${o.matches_math_delta ? ", Δ" : ""}]`),
        suggestions: review.suggestions.map((s) => `${s.label}${s.resolves_math ? " (resolves math)" : ""}`),
        resolvesMath: review.suggestions.some((s) => s.resolves_math),
        tags: review.root_cause_tags,
      };
      rows.push(row);
      recordSlice(bySource, row.source, row);
      recordSlice(byCurrency, row.currency, row);
      recordSlice(byModality, row.modality, row);
      for (const tag of row.tags) {
        const entryTag = tagCounts.get(tag) ?? { count: 0, samples: [] };
        entryTag.count++;
        if (entryTag.samples.length < 4) {
          const orphanNote = tag.startsWith("orphaned") && row.orphans[0] ? ` — ${row.orphans[0]}` : "";
          entryTag.samples.push(`\`${row.filename}\` (${row.currency} ${row.total}${orphanNote})`);
        }
        tagCounts.set(tag, entryTag);
      }

      if (exp?.total && exp.total > 0 && row.grade === "A" && row.arithOk) {
        const tol = row.currency === "IDR" ? 100 : 0.05;
        if (Math.abs(row.total - exp.total) > tol) {
          suspectedGtNoise.push(row);
        }
      }
    } catch (err) {
      rows.push({
        filename: entry.filename,
        source: entry.source,
        currency: "UNK",
        modality: "error",
        grade: "F",
        trustScore: 0,
        arithOk: false,
        verified: false,
        total: 0,
        gtTotal: null,
        orphans: [],
        suggestions: [],
        resolvesMath: false,
        tags: ["runtime_error"],
        error: String(err),
      });
    }
  }

  const totalN = rows.length;
  const grades: Record<ReviewGrade, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
  let arithOk = 0;
  let verified = 0;
  let orphanRows = 0;
  let gradeAOrphans = 0;
  let unbalanced = 0;
  let recoverable = 0;
  let runtimeErrors = 0;
  const trusts: number[] = [];

  for (const r of rows) {
    grades[r.grade]++;
    trusts.push(r.trustScore);
    if (r.arithOk) arithOk++;
    else {
      unbalanced++;
      if (r.resolvesMath) recoverable++;
    }
    if (r.verified) verified++;
    if (r.orphans.length > 0) orphanRows++;
    if ((r.grade === "A" || r.arithOk) && r.orphans.length > 0) gradeAOrphans++;
    if (r.error) runtimeErrors++;
  }

  const avgTrust = trusts.length > 0 ? Math.round((trusts.reduce((a, b) => a + b, 0) / trusts.length) * 100) : 0;
  const medTrust = Math.round(median(trusts) * 100);
  const arithVerifiedTotal = rows.filter((r) => r.arithOk).length;
  const modeLabel = RUN_FULL ? "full" : RUN_ALL ? "all-new-datasets" : "stratified";
  const scopeLabel = INCLUDE_INTL ? "All currencies (--include-intl)" : "IDR + USD focus";
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);

  const sortedTags = [...tagCounts.entries()].sort((a, b) => b[1].count - a[1].count);
  const recommendations: string[] = [];
  if ((tagCounts.get("orphaned_explains_delta")?.count ?? 0) > 0) {
    recommendations.push(
      `Inspect the ${tagCounts.get("orphaned_explains_delta")!.count} receipts with \`orphaned_explains_delta\` — these represent directly recoverable parser recall losses where a valid OCR priced line matched the exact arithmetic delta.`,
    );
  }
  if ((tagCounts.get("subtotal_mismatch")?.count ?? 0) > 0) {
    recommendations.push(
      `Prioritize \`subtotal_mismatch\` (${tagCounts.get("subtotal_mismatch")!.count} receipts): review 2-line POS item continuations or interleaved discounts inside those slices.`,
    );
  }
  if ((tagCounts.get("low_ocr_conf")?.count ?? 0) > 0) {
    recommendations.push(
      `Receipts flagged \`low_ocr_conf\` (${tagCounts.get("low_ocr_conf")!.count}) should continue routing to human review rather than lowering confidence thresholds.`,
    );
  }
  if (suspectedGtNoise.length > 0) {
    recommendations.push(
      `Audit ${suspectedGtNoise.length} suspected ground-truth noise cases where Grade A + balanced arithmetic disagrees with dataset GT before tuning heuristics against them.`,
    );
  }

  const reportLines: string[] = [
    "# Deep Receipt Extraction Review Report",
    "",
    `- Generated: ${new Date().toISOString()}`,
    `- Mode: \`${modeLabel}\` (n=${totalN}, runtime: ${elapsedSec}s, errors: ${runtimeErrors})`,
    `- Scope: ${scopeLabel}`,
    `- Engine: local zero-API-key \`RapidOcrVisionExtractor\` + \`reconcileReceipt\` + \`reviewReceiptExtraction\``,
    "",
    "## Executive Summary",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Grade Distribution | A: ${grades.A} · B: ${grades.B} · C: ${grades.C} · D: ${grades.D} · F: ${grades.F} |`,
    `| Trust Score (Mean / Median) | ${avgTrust}% / ${medTrust}% |`,
    `| Arithmetic Verified | ${arithOk}/${totalN} (${pct(arithOk, totalN)}) |`,
    `| Auto-Verified (No Attention Needed) | ${verified}/${totalN} (${pct(verified, totalN)}) |`,
    `| Receipts with Orphaned OCR Priced Lines | ${orphanRows}/${totalN} (${pct(orphanRows, totalN)}) |`,
    `| Orphaned Rate on Arith-Verified Receipts | ${gradeAOrphans}/${arithVerifiedTotal} (${pct(gradeAOrphans, arithVerifiedTotal)}) |`,
    `| Unbalanced Receipts w/ Math-Resolving Suggestion | ${recoverable}/${unbalanced} (${pct(recoverable, unbalanced)}) |`,
    `| Suspected Ground-Truth Noise (Grade A + Balanced) | ${suspectedGtNoise.length} |`,
    "",
    renderSliceTable("Slice Error Analysis — By Source", bySource),
    "",
    renderSliceTable("Slice Error Analysis — By Detected Currency", byCurrency),
    "",
    renderSliceTable("Slice Error Analysis — By Cleansing Modality", byModality),
    "",
    "## Root-Cause Tag Clusters",
    "",
    "| Root Cause Tag | Count | Share | Sample Receipts |",
    "| --- | ---: | ---: | --- |",
    ...sortedTags.map(
      ([tag, info]) => `| \`${tag}\` | ${info.count} | ${pct(info.count, totalN)} | ${info.samples.join("<br>")} |`,
    ),
    "",
    "## Suspected Ground-Truth Noise (Grade A & Balanced vs GT)",
    "",
    ...(suspectedGtNoise.length === 0
      ? ["None detected in this run."]
      : [
          "| File | Currency | Extracted Total | GT Total | Source |",
          "| --- | --- | ---: | ---: | --- |",
          ...suspectedGtNoise.slice(0, 15).map(
            (r) => `| \`${r.filename}\` | ${r.currency} | ${r.total} | ${r.gtTotal ?? "n/a"} | \`${r.source}\` |`,
          ),
        ]),
    "",
    "## Prioritized Recommendations",
    "",
    ...(recommendations.length === 0
      ? ["- No systemic regressions detected."]
      : recommendations.map((r, i) => `${i + 1}. ${r}`)),
    "",
  ];

  await mkdir(resolve(REPORT_PATH, ".."), { recursive: true });
  await writeFile(REPORT_PATH, reportLines.join("\n"), "utf8");

  console.log(`\n=== DEEP REVIEW CORPUS (${scopeLabel}, ${modeLabel}, n=${totalN}, ${elapsedSec}s) ===`);
  console.log(`Grades: A=${grades.A} B=${grades.B} C=${grades.C} D=${grades.D} F=${grades.F}`);
  console.log(`Trust: mean=${avgTrust}% median=${medTrust}% | Arith=${arithOk}/${totalN} (${pct(arithOk, totalN)}) | Verified=${verified}/${totalN} (${pct(verified, totalN)})`);
  console.log(`Orphans: ${orphanRows}/${totalN} (${pct(orphanRows, totalN)}) | On arith-verified: ${gradeAOrphans}/${arithVerifiedTotal} (${pct(gradeAOrphans, arithVerifiedTotal)})`);
  console.log(`1-click math recovery on unbalanced: ${recoverable}/${unbalanced} (${pct(recoverable, unbalanced)})`);
  console.log(`Suspected GT noise: ${suspectedGtNoise.length} | Errors: ${runtimeErrors}`);
  console.log(`Report written to: ${REPORT_PATH}`);
}

main().catch((err) => {
  console.error("Deep corpus review failed:", err);
  process.exit(1);
});
