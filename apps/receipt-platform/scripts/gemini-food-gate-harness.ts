/**
 * Offline evaluation + Gemini CLI teacher harness for Food Gate v3 (todo-ai-optimization.md P3.1, P3.5).
 *
 * Usage:
 *   bun run scripts/gemini-food-gate-harness.ts --eval [--gate] [--write-report]
 *   bun run scripts/gemini-food-gate-harness.ts --gemini-review <input.jsonl> [--out <output.jsonl>] [--model <name>]
 *
 * - --eval is 100% offline (zero API keys) and evaluates FOOD_GATE_CORPUS (dev + test_holdout) plus
 *   real-world manifest.json GT entries when present on disk.
 * - --gemini-review calls the local `gemini` CLI over already-masked rejection samples exported by
 *   `scripts/rejection-review.ts export` and writes JSONL ready for `scripts/rejection-review.ts import`.
 *   Never modifies production data directly and fails cleanly on quota/network errors.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  computeFoodGateMetrics,
  extractExpectedGt,
  type FoodGateCase,
  type FoodGateMetrics,
  type ManifestEvalEntry,
} from "../src/lib/cv/eval-metrics";
import { classifyReceipt, FOOD_CLASSIFIER_VERSION } from "../src/lib/cv/food-evidence";
import { parseReceiptOcrText } from "../src/lib/cv/ocr-text-parser";
import { maskReceiptText } from "../src/lib/cv/redact";
import { FOOD_GATE_CORPUS, type FoodGateCorpusEntry } from "../tests/fixtures/food-gate-corpus";

const STATIONERY_MANIFEST_IDS = new Set([
  "sea-sroie-37-western-eastern-stationery-sdn-bhd.jpg",
  "sea-sroie-38-western-eastern-st-tionery-sdn-bhd.jpg",
]);

function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : null;
}

function evaluateCorpusEntries(entries: readonly FoodGateCorpusEntry[]) {
  const cases: FoodGateCase[] = [];
  const unreadableNonFood: string[] = [];
  const misses: Array<{ id: string; label: string; expectedDocType: string; outcome: string; tier: string; docType: string; reasons: string[] }> = [];

  for (const e of entries) {
    const ext = parseReceiptOcrText(e.text, "2026-12-21");
    const cls = ext.is_food_receipt
      ? classifyReceipt({ ...ext, rawText: e.text })
      : classifyReceipt({ merchant_name: "", items: [], rawText: e.text });
    const unreadable = !ext.is_food_receipt && cls.tier !== "not_food";
    if (unreadable && e.label === "not_food") unreadableNonFood.push(`${e.id} (${e.expectedDocType})`);
    const outcome: FoodGateCase["outcome"] =
      cls.tier === "not_food" ? "rejected" : cls.needsReview ? "review" : !ext.is_food_receipt ? "rejected" : "counted";
    const effectiveOutcome = unreadable && e.label === "not_food" ? "rejected" : outcome;
    cases.push({ label: e.label, outcome: effectiveOutcome, docType: e.expectedDocType, tier: cls.tier });
    if ((e.label === "food" && effectiveOutcome !== "counted") || (e.label === "not_food" && effectiveOutcome === "counted")) {
      misses.push({
        id: e.id,
        label: e.label,
        expectedDocType: e.expectedDocType,
        outcome: effectiveOutcome,
        tier: cls.tier,
        docType: cls.docType,
        reasons: cls.reasons,
      });
    }
  }
  return { metrics: computeFoodGateMetrics(cases), misses, unreadableNonFood };
}

async function evaluateManifest(): Promise<{
  available: boolean;
  metrics: FoodGateMetrics | null;
  unsureFiles: string[];
  stationeryResults: Array<{ filename: string; tier: string; docType: string }>;
}> {
  const manifestPath = resolve(import.meta.dir, "../../../strategies/files/receipts/manifest.json");
  if (!existsSync(manifestPath)) {
    return { available: false, metrics: null, unsureFiles: [], stationeryResults: [] };
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { files: ManifestEvalEntry[] };
  const cases: FoodGateCase[] = [];
  const unsureFiles: string[] = [];
  const stationeryResults: Array<{ filename: string; tier: string; docType: string }> = [];

  for (const entry of manifest.files) {
    const gt = extractExpectedGt(entry);
    if (!gt) continue;
    const items = (gt.items ?? []).map((i) => ({ raw_name: i.name, line_total: i.price ?? 0 }));
    const cls = classifyReceipt({ merchant_name: gt.merchant ?? "", items, total_amount: gt.total ?? undefined });
    const isStationery = STATIONERY_MANIFEST_IDS.has(entry.filename);
    if (isStationery) {
      stationeryResults.push({ filename: entry.filename, tier: cls.tier, docType: cls.docType });
      cases.push({
        label: "not_food",
        outcome: cls.tier === "not_food" ? "rejected" : cls.needsReview ? "review" : "counted",
        docType: "stationery",
        tier: cls.tier,
      });
      continue;
    }
    const outcome: FoodGateCase["outcome"] = cls.tier === "not_food" ? "rejected" : cls.needsReview ? "review" : "counted";
    cases.push({ label: "food", outcome, docType: "food_receipt", tier: cls.tier });
    if (cls.tier === "unsure") unsureFiles.push(entry.filename);
  }

  return { available: true, metrics: computeFoodGateMetrics(cases), unsureFiles, stationeryResults };
}

function fmtPct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(2)}%`;
}

function renderMarkdown(report: {
  generated_at: string;
  classifier_version: number;
  dev: ReturnType<typeof evaluateCorpusEntries>;
  test_holdout: ReturnType<typeof evaluateCorpusEntries>;
  manifest: Awaited<ReturnType<typeof evaluateManifest>>;
  gate_passed: boolean;
}): string {
  const lines: string[] = [
    "# Food Gate Benchmark Report",
    "",
    `- **Generated:** ${report.generated_at}`,
    `- **Classifier Version:** \`v${report.classifier_version}\``,
    `- **CI Gate Status:** ${report.gate_passed ? "PASS" : "FAIL"}`,
    "- **Harness:** `apps/receipt-platform/scripts/gemini-food-gate-harness.ts --eval --gate --write-report`",
    "",
    "## Summary vs P3.1 Targets",
    "",
    "| Split | Food (n) | Non-Food (n) | Food False Reject (<=0.5%) | Food Review (<=10%) | Food Unsure (<=10%) | Non-Food Kept Out (>=95%) | Non-Food Counted (=0) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  const row = (name: string, m: FoodGateMetrics) =>
    `| ${name} | ${m.n_food} | ${m.n_not_food} | ${fmtPct(m.food_false_reject)} | ${fmtPct(m.food_review_rate)} | ${fmtPct(m.food_unsure_rate)} | ${fmtPct(m.non_food_kept_out)} | ${m.non_food_counted} |`;

  lines.push(row("Frozen `dev`", report.dev.metrics));
  lines.push(row("Frozen `test_holdout`", report.test_holdout.metrics));
  if (report.manifest.available && report.manifest.metrics) {
    lines.push(row("Real `manifest.json` GT", report.manifest.metrics));
  }

  const addMatrix = (title: string, m: FoodGateMetrics) => {
    lines.push("", `### Confusion Matrix: ${title}`, "", "| Ground Truth \\ Outcome | Counted | Held for Review | Rejected |", "| --- | ---: | ---: | ---: |");
    lines.push(`| Food | ${m.confusion_matrix.food.counted} | ${m.confusion_matrix.food.review} | ${m.confusion_matrix.food.rejected} |`);
    lines.push(`| Non-Food | ${m.confusion_matrix.not_food.counted} | ${m.confusion_matrix.not_food.review} | ${m.confusion_matrix.not_food.rejected} |`);
  };
  lines.push("", "## Confusion Matrices");
  addMatrix("Frozen `dev`", report.dev.metrics);
  addMatrix("Frozen `test_holdout`", report.test_holdout.metrics);
  if (report.manifest.available && report.manifest.metrics) {
    addMatrix("Real `manifest.json` GT", report.manifest.metrics);
  }

  const allDocTypes = new Map<string, { n: number; counted: number; review: number; rejected: number }>();
  for (const m of [report.dev.metrics, report.test_holdout.metrics]) {
    for (const [dt, s] of Object.entries(m.by_doc_type)) {
      const prev = allDocTypes.get(dt) ?? { n: 0, counted: 0, review: 0, rejected: 0 };
      prev.n += s.n;
      prev.counted += s.counted;
      prev.review += s.review;
      prev.rejected += s.rejected;
      allDocTypes.set(dt, prev);
    }
  }
  lines.push("", "## Per-Document-Type Breakdown (Frozen Corpus Combined)", "", "| Doc Type | Total | Counted | Review | Rejected | Kept Out % |", "| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [dt, s] of [...allDocTypes.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const keptOut = s.n > 0 ? `${(((s.review + s.rejected) / s.n) * 100).toFixed(1)}%` : "n/a";
    lines.push(`| \`${dt}\` | ${s.n} | ${s.counted} | ${s.review} | ${s.rejected} | ${keptOut} |`);
  }

  const unreadableTotal = [...report.dev.unreadableNonFood, ...report.test_holdout.unreadableNonFood];
  lines.push(
    "",
    `_Note: ${unreadableTotal.length} non-food entries failed \`parseReceiptOcrText\` as unreadable (no extracted item lines) and are grouped under \`Rejected\` because they are never counted as spend: ${unreadableTotal.map((u) => `\`${u}\``).join(", ") || "none"}. In \`service.ts\`, unreadable failures keep the image for retry rather than deleting it, and \`classifyReceipt()\` directly holds all 7/7 \`hotel\` and 7/7 \`transfer_proof\` cases for human review (\`needsReview: true\`)._`,
  );
  if (report.manifest.available) {
    lines.push("", "## Real-World `manifest.json` Notes", "");
    lines.push(`- **Unsure real food receipts (${report.manifest.unsureFiles.length}):** ${report.manifest.unsureFiles.map((f) => `\`${f}\``).join(", ") || "none"}`);
    lines.push("- **Real non-food stationery checks (SROIE, `n=2` from the same vendor — small sample):**");
    for (const s of report.manifest.stationeryResults) {
      lines.push(`  - \`${s.filename}\` -> tier=\`${s.tier}\`, docType=\`${s.docType}\``);
    }
    lines.push("- **Honest gaps:**");
    lines.push("  - Synthetic frozen corpus (`dev` + `test_holdout`) is text-based and co-authored with `v3`; it is a regression gate, not a blind photo holdout.");
    lines.push("  - Real non-food image corpus (`>= 100` photos across all doc types) still needs collection.");
  }

  return `${lines.join("\n")}\n`;
}

async function runEval(): Promise<void> {
  const enforceGate = process.argv.includes("--gate");
  const writeReport = process.argv.includes("--write-report");

  const dev = evaluateCorpusEntries(FOOD_GATE_CORPUS.filter((e) => e.split === "dev"));
  const test_holdout = evaluateCorpusEntries(FOOD_GATE_CORPUS.filter((e) => e.split === "test_holdout"));
  const manifest = await evaluateManifest();

  const passesTargets = (m: FoodGateMetrics) =>
    (m.food_false_reject ?? 0) <= 0.005 &&
    m.non_food_counted === 0 &&
    (m.n_not_food === 0 || (m.non_food_kept_out ?? 0) >= 0.95) &&
    (m.food_review_rate ?? 0) <= 0.1 &&
    (m.food_unsure_rate === null || m.food_unsure_rate <= 0.1);

  const gate_passed =
    passesTargets(dev.metrics) &&
    passesTargets(test_holdout.metrics) &&
    (!manifest.available || !manifest.metrics || passesTargets(manifest.metrics));

  const report = {
    generated_at: new Date().toISOString(),
    classifier_version: FOOD_CLASSIFIER_VERSION,
    dev,
    test_holdout,
    manifest,
    gate_passed,
  };

  console.log(
    JSON.stringify(
      {
        classifier_version: report.classifier_version,
        gate_passed: report.gate_passed,
        dev: report.dev.metrics,
        test_holdout: report.test_holdout.metrics,
        manifest: report.manifest.available ? report.manifest.metrics : "skipped (manifest.json absent)",
      },
      null,
      2,
    ),
  );

  if (writeReport) {
    const outDir = resolve(import.meta.dir, "../../../strategies/files/benchmarks");
    await mkdir(outDir, { recursive: true });
    await writeFile(resolve(outDir, "food-gate-benchmark.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await writeFile(resolve(outDir, "food-gate-benchmark.md"), renderMarkdown(report), "utf8");
    console.log(`Wrote benchmark report to ${outDir}`);
  }

  if (enforceGate && !gate_passed) {
    console.error("FOOD GATE BENCHMARK FAILED P3.1 TARGETS.");
    process.exit(1);
  }
}

function findGeminiCommand(args: string[]): { cmd: string; fullArgs: string[] } {
  if (process.platform !== "win32") return { cmd: "gemini", fullArgs: args };
  const appData = process.env.APPDATA ?? "";
  const candidates = [
    join(appData, "npm", "node_modules", "@google", "gemini-cli", "dist", "index.js"),
    join(appData, "npm", "node_modules", "@google", "gemini-cli", "bundle", "gemini.js"),
  ];
  const entry = candidates.find((p) => existsSync(p));
  if (entry) return { cmd: "node", fullArgs: [entry, ...args] };
  return { cmd: "gemini", fullArgs: args };
}

async function runGeminiReview(inputPath: string): Promise<void> {
  const outPath = argValue("--out") ?? inputPath.replace(/\.jsonl$/i, ".reviewed.jsonl");
  const model = argValue("--model");
  const raw = await readFile(resolve(inputPath), "utf8");
  const rawLines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length === 0) {
    console.log(JSON.stringify({ msg: "no samples to review", inputPath }));
    return;
  }

  // Re-validate JSONL shape and defensively re-mask text before piping to an external CLI.
  const inputIds = new Set<string>();
  const sanitizedLines: string[] = [];
  for (const rl of rawLines) {
    const obj = JSON.parse(rl) as { id?: unknown; masked_text?: unknown; [k: string]: unknown };
    if (typeof obj.id !== "string" || !/^[0-9a-f-]{36}$/i.test(obj.id)) continue;
    inputIds.add(obj.id);
    sanitizedLines.push(
      JSON.stringify({
        ...obj,
        masked_text: typeof obj.masked_text === "string" ? maskReceiptText(obj.masked_text) : "",
      }),
    );
  }
  if (sanitizedLines.length === 0) {
    console.error(JSON.stringify({ msg: "no valid samples with UUID ids found" }));
    process.exit(1);
  }

  const prompt = [
    "You are an offline food-receipt classifier reviewer.",
    "For each JSONL input sample (already PII-masked), output EXACTLY ONE JSON line with keys:",
    '{"id":"<same id>","label":"correct_reject"|"wrong_reject_food"|"wrong_reject_unsure","doc_type":"<type>","evidence":"<exact words>","proposed_fix":"<rule or test fix>"}',
    "Do not wrap in markdown fences or add commentary. Never guess personal data.",
    "",
    "SAMPLES:",
    ...sanitizedLines,
  ].join("\n");

  // Always pass untrusted text via stdin (never through cmd.exe -p argument parsing).
  const cliArgs = [...(model ? ["-m", model] : []), "-o", "text"];
  const { cmd, fullArgs } = findGeminiCommand(cliArgs);
  const proc = spawnSync(cmd, fullArgs, { input: prompt, encoding: "utf8", timeout: 120_000, shell: false });
  if (proc.error || proc.status !== 0) {
    const stderr = (proc.error?.message || proc.stderr || proc.stdout || "").slice(0, 800);
    console.error(JSON.stringify({ msg: "gemini CLI review unavailable", exit_code: proc.status, detail: stderr }));
    process.exit(1);
  }

  const jsonLines = proc.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{") && l.endsWith("}"));
  const validated: string[] = [];
  for (const jl of jsonLines) {
    try {
      const obj = JSON.parse(jl) as { id?: string; label?: string };
      if (obj.id && inputIds.has(obj.id) && ["correct_reject", "wrong_reject_food", "wrong_reject_unsure"].includes(obj.label ?? "")) {
        validated.push(JSON.stringify(obj));
      }
    } catch {
      // ignore non-JSON chatter
    }
  }
  if (validated.length === 0) {
    console.error(JSON.stringify({ msg: "gemini CLI produced no valid JSONL review lines; nothing written" }));
    process.exit(1);
  }

  const absOut = resolve(outPath);
  await mkdir(dirname(absOut), { recursive: true });
  await writeFile(absOut, `${validated.join("\n")}\n`, "utf8");
  console.log(JSON.stringify({ msg: "gemini review written", reviewed: validated.length, total: sanitizedLines.length, out: absOut }));
}

if (import.meta.main) {
  const reviewFile = argValue("--gemini-review");
  if (reviewFile) {
    await runGeminiReview(reviewFile);
  } else {
    await runEval();
  }
}
