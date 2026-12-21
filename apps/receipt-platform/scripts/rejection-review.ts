/**
 * Learning loop (todo-ai-optimization.md P3.5): weekly review of rejected uploads.
 *
 *   bun run scripts/rejection-review.ts export [file]   # unreviewed, unexpired samples → JSONL (disputed first)
 *   bun run scripts/rejection-review.ts import <file>   # write review labels back
 *
 * The export holds masked text only (never images or user ids) and defaults to ./data/, which git ignores.
 * Review flow: open the export with Claude Code, label each line, propose rule + test changes; a person approves;
 * CI (tests/unit/food-gate*.test.ts) must stay green before release.
 *
 * Import format, one JSON object per line:
 *   {"id":"<sample id>","label":"correct_reject"|"wrong_reject_food"|"wrong_reject_unsure","doc_type":"...","evidence":"...","proposed_fix":"..."}
 * Only id + label are written to the database; the rest is for the change proposal.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { closePool, getPool } from "../src/lib/db";
import { PgReceiptRepository } from "../src/lib/db/repository";
import type { RejectionReviewLabel, RejectionSamplePort } from "../src/lib/ports";

const LABELS = new Set<RejectionReviewLabel>(["correct_reject", "wrong_reject_food", "wrong_reject_unsure"]);

export async function exportSamples(store: RejectionSamplePort, file: string): Promise<number> {
  await store.purgeExpiredRejectionSamples();
  const samples = await store.listRejectionSamplesForReview(500);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, samples.map((s) => JSON.stringify(s)).join("\n") + (samples.length ? "\n" : ""), "utf8");
  return samples.length;
}

export async function importLabels(
  store: RejectionSamplePort,
  jsonl: string,
): Promise<{ labelled: number; skipped: Array<{ line: number; reason: string }> }> {
  let labelled = 0;
  const skipped: Array<{ line: number; reason: string }> = [];
  const lines = jsonl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw) continue;
    let row: { id?: unknown; label?: unknown };
    try {
      row = JSON.parse(raw);
    } catch {
      skipped.push({ line: i + 1, reason: "invalid JSON" });
      continue;
    }
    if (typeof row.id !== "string" || !/^[0-9a-f-]{36}$/i.test(row.id)) {
      skipped.push({ line: i + 1, reason: "missing or malformed id" });
      continue;
    }
    if (typeof row.label !== "string" || !LABELS.has(row.label as RejectionReviewLabel)) {
      skipped.push({ line: i + 1, reason: "unknown label" });
      continue;
    }
    if (await store.labelRejectionSample(row.id, row.label as RejectionReviewLabel)) labelled++;
    else skipped.push({ line: i + 1, reason: "sample not found (expired or deleted)" });
  }
  return { labelled, skipped };
}

if (import.meta.main) {
  const [cmd, fileArg] = process.argv.slice(2);
  const store = new PgReceiptRepository(getPool());
  try {
    if (cmd === "export") {
      const file = resolve(fileArg ?? `data/rejection-review/${new Date().toISOString().slice(0, 10)}.jsonl`);
      const n = await exportSamples(store, file);
      console.log(JSON.stringify({ msg: "exported", samples: n, file }));
    } else if (cmd === "import" && fileArg) {
      const result = await importLabels(store, await readFile(resolve(fileArg), "utf8"));
      console.log(JSON.stringify({ msg: "imported", ...result }));
    } else {
      console.error("usage: rejection-review.ts export [file] | import <file>");
      process.exitCode = 2;
    }
  } finally {
    await closePool();
  }
}
