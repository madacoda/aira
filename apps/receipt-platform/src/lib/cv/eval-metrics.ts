import type { ExtractionProvenance, FoodGateStatsRow, ReceiptExtraction, ReceiptItemExtraction } from "../ports";
import { isValidCalendarDate } from "../dates/resolve";
import { getMerchantSearchPatterns } from "./id-receipt-bank";
import { currencyTolerance } from "./reconcile";
import type { StpBlockReason, StpGateResult } from "./stp-gate";

export type CorpusSplit = "dev" | "val" | "test_holdout" | "unlabeled_smoke";

export interface ManifestEvalEntry {
  filename: string;
  source: string;
  sha256?: string;
  ground_truth: Record<string, unknown> | null;
}

export interface ExpectedGtItem {
  name: string;
  price: number | null;
  quantity: number | null;
}

export interface ExpectedGt {
  merchant: string | null;
  date_iso: string | null;
  raw_date: string | null;
  total: number | null;
  currency: string | null;
  items: ExpectedGtItem[] | null;
}

export interface LineItemScore {
  item_count_exact: boolean | null;
  item_count_abs_err: number | null;
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

export interface EvalRecord {
  filename: string;
  source: string;
  split: CorpusSplit;
  has_gt: boolean;
  error: string | null;
  auto_verified: boolean;
  arithmetic_verified: boolean;
  structural_stp_eligible: boolean;
  gate_confidence: number | null;
  block_reasons: StpBlockReason[];
  total_source: ExtractionProvenance["total_source"] | null;
  merchant_ok: boolean | null;
  total_ok: boolean | null;
  date_ok: boolean | null;
  currency_ok: boolean | null;
  item_score: LineItemScore;
  false_verified_total: boolean;
  false_verified_core: boolean;
  problems: string[];
}

export interface AggregateBucketMetrics {
  n: number;
  err: number;
  auto_verified: number;
  arithmetic_verified: number;
  safe_verified_total: number;
  safe_verified_core: number;
  false_verified_total: number;
  false_verified_core: number;
  favr_total: number | null;
  favr_core: number | null;
  safe_stp_coverage: number | null;
  merchant_ok: number;
  merchant_tot: number;
  merchant_acc: number | null;
  total_ok: number;
  total_tot: number;
  total_acc: number | null;
  date_ok: number;
  date_tot: number;
  date_acc: number | null;
  currency_ok: number;
  currency_tot: number;
  currency_acc: number | null;
  item_count_exact: number;
  item_count_tot: number;
  item_count_exact_rate: number | null;
  item_tp: number;
  item_fp: number;
  item_fn: number;
  item_precision: number | null;
  item_recall: number | null;
  item_f1: number | null;
}

export interface CalibrationBin {
  label: string;
  min: number;
  max: number;
  count: number;
  avg_confidence: number | null;
  empirical_total_accuracy: number | null;
}

export interface PrecisionCoveragePoint {
  cutoff: number;
  auto_verified: number;
  false_verified_total: number;
  coverage: number | null;
  favr_total: number | null;
  precision: number | null;
}

export interface AggregateEvalReport {
  by_source: Record<string, AggregateBucketMetrics>;
  overall: AggregateBucketMetrics;
  unlabeled_smoke: AggregateBucketMetrics;
  calibration_bins: CalibrationBin[];
  ece: number | null;
  precision_coverage_curve: PrecisionCoveragePoint[];
  false_auto_verifications: EvalRecord[];
  gate_passed: boolean;
}

const EVAL_MONTH_MAP: Record<string, number> = {
  jan: 1, january: 1, januari: 1,
  feb: 2, february: 2, februari: 2,
  mar: 3, march: 3, maret: 3,
  apr: 4, april: 4,
  may: 5, mei: 5,
  jun: 6, june: 6, juni: 6,
  jul: 7, july: 7, juli: 7,
  aug: 8, august: 8, agustus: 8, agu: 8, agt: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, oktober: 10, okt: 10,
  nov: 11, november: 11, nop: 11, nopember: 11,
  dec: 12, december: 12, desember: 12, des: 12,
};

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function parseGtNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;
  let s = v.replace(/[^0-9.,-]/g, "").trim();
  if (!s || s === "-") return null;
  if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  else if (/^-?\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, "");
  else if (/^-?\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^-?\d+,\d{1,2}$/.test(s)) s = s.replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function expandTwoDigitYear(yy: string): number {
  const n = Number(yy);
  return n >= 70 ? 1900 + n : 2000 + n;
}

function formatIso(year: number, month: number, day: number): string | null {
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function parseGtDateToIso(raw: string | null | undefined, source?: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;

  const iso = /\b((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(s);
  if (iso) {
    return formatIso(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  const dmyWord = /\b(\d{1,2})[\s./-]*([A-Za-z]{3,12})[.,]?[\s./-]+((?:19|20)\d{2}|\d{2})\b/.exec(s);
  if (dmyWord) {
    const day = Number(dmyWord[1]);
    const key = dmyWord[2]!.toLowerCase();
    const month = EVAL_MONTH_MAP[key] ?? EVAL_MONTH_MAP[key.slice(0, 3)] ?? 0;
    const year = dmyWord[3]!.length === 2 ? expandTwoDigitYear(dmyWord[3]!) : Number(dmyWord[3]);
    if (month > 0) return formatIso(year, month, day);
  }

  const mdyWord = /\b([A-Za-z]{3,12})[.,]?[\s./-]+(\d{1,2}),?[\s./-]+((?:19|20)\d{2}|\d{2})\b/.exec(s);
  if (mdyWord) {
    const key = mdyWord[1]!.toLowerCase();
    const month = EVAL_MONTH_MAP[key] ?? EVAL_MONTH_MAP[key.slice(0, 3)] ?? 0;
    const day = Number(mdyWord[2]);
    const year = mdyWord[3]!.length === 2 ? expandTwoDigitYear(mdyWord[3]!) : Number(mdyWord[3]);
    if (month > 0) return formatIso(year, month, day);
  }

  const num = /\b(\d{1,2})([./-])(\d{1,2})\2((?:19|20)\d{2}|\d{2})\b/.exec(s);
  if (num) {
    const a = Number(num[1]);
    const sep = num[2]!;
    const b = Number(num[3]);
    const year = num[4]!.length === 2 ? expandTwoDigitYear(num[4]!) : Number(num[4]);
    const preferMdy = source === "docjay131/receipts-ocr-dataset" && sep === "/";
    let day = preferMdy ? b : a;
    let month = preferMdy ? a : b;
    if (month > 12 && day <= 12) {
      [day, month] = [month, day];
    }
    return formatIso(year, month, day);
  }

  return null;
}

export function normalizeMerchantForEval(s: string): string {
  return (s || "")
    .toLowerCase()
    .replace(/\b(?:pt|cv|tbk|sdn\.?\s*bhd|sdn|bhd|inc|llc|ltd|pte|co|corp|gmbh)\b\.?/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function matchMerchantName(got: string, expected: string): boolean {
  const rawGot = got.trim();
  const rawExp = expected.trim();
  if (!rawGot || !rawExp) return false;

  const patternsGot = getMerchantSearchPatterns(rawGot).map((p) => p.slice(1, -1));
  const patternsExp = new Set(getMerchantSearchPatterns(rawExp).map((p) => p.slice(1, -1)));
  if (patternsGot.some((p) => patternsExp.has(p))) return true;

  const gm = normalizeMerchantForEval(rawGot);
  const em = normalizeMerchantForEval(rawExp);
  if (!gm || !em) return false;
  if (gm === em) return true;
  if (Math.min(gm.length, em.length) >= 4 && (gm.includes(em) || em.includes(gm))) {
    return true;
  }

  const a = new Set(gm.split(" ").filter((t) => t.length >= 2));
  const b = new Set(em.split(" ").filter((t) => t.length >= 2));
  if (a.size === 0 || b.size === 0) return false;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 && inter / union >= 0.5;
}

function parseItemList(rawItems: unknown[], kind: "generic" | "cord" | "wild"): ExpectedGtItem[] {
  const out: ExpectedGtItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    let name = "";
    let price: number | null = null;
    let quantity: number | null = null;
    if (kind === "wild") {
      name = String(r.Prod_item_value ?? "").trim();
      price = parseGtNum(r.Prod_price_value);
      quantity = parseGtNum(r.Prod_quantity_value);
    } else if (kind === "cord") {
      name = String(r.name ?? r.item_name ?? "").trim();
      price = parseGtNum(r.price ?? r.item_value ?? r.item_price);
      quantity = parseGtNum(r.qty ?? r.item_quantity);
    } else {
      name = String(r.name ?? r.nm ?? r.item_name ?? r.description ?? r.title ?? "").trim();
      price = parseGtNum(r.price ?? r.line_total ?? r.total ?? r.amount ?? r.sub_total ?? r.value);
      quantity = parseGtNum(r.quantity ?? r.qty ?? r.cnt);
    }
    if (!name && price === null) continue;
    out.push({ name, price, quantity });
  }
  return out;
}

export function extractExpectedGt(entry: ManifestEvalEntry): ExpectedGt | null {
  const gt = entry.ground_truth;
  if (!gt) return null;

  if (entry.source === "mousserlane/id_receipt_dataset") {
    const raw = (gt.raw_gt_parse ?? {}) as Record<string, unknown>;
    const summary = raw.summary && typeof raw.summary === "object" ? (raw.summary as Record<string, unknown>) : null;
    const totalObj = raw.total && typeof raw.total === "object" ? (raw.total as Record<string, unknown>) : null;
    const totalRaw = summary?.total ?? totalObj?.total_price ?? raw.total ?? raw.grand_total ?? null;
    const rawDate = typeof gt.date === "string" ? gt.date : null;
    const rawItems = Array.isArray(gt.items) ? gt.items : [];
    return {
      merchant: typeof gt.merchant === "string" ? gt.merchant : null,
      raw_date: rawDate,
      date_iso: parseGtDateToIso(rawDate, entry.source),
      total: parseGtNum(totalRaw),
      currency: "IDR",
      items: parseItemList(rawItems, "generic"),
    };
  }

  if (entry.source === "mychen76/receipt_cord_ocr_v2") {
    const rawItems = Array.isArray(gt.line_items) ? gt.line_items : [];
    const totRaw =
      gt.total && typeof gt.total === "object"
        ? ((gt.total as Record<string, unknown>).total_price ??
          (gt.total as Record<string, unknown>).total ??
          Object.values(gt.total as Record<string, unknown>)[0])
        : gt.total;
    return {
      merchant: null,
      raw_date: null,
      date_iso: null,
      total: parseGtNum(totRaw),
      currency: "IDR",
      items: parseItemList(rawItems, "cord"),
    };
  }

  if (entry.source === "docjay131/receipts-ocr-dataset") {
    const rawItems = Array.isArray(gt.items) ? gt.items : Array.isArray(gt.lineItems) ? gt.lineItems : null;
    const rawDate = typeof gt.date === "string" ? gt.date : null;
    return {
      merchant: typeof gt.merchantName === "string" ? gt.merchantName : null,
      raw_date: rawDate,
      date_iso: parseGtDateToIso(rawDate, entry.source),
      total: parseGtNum(gt.total ?? gt.totalAmount),
      currency: "USD",
      items: rawItems ? parseItemList(rawItems, "generic") : null,
    };
  }

  if (entry.source === "jsdnrs/ICDAR2019-SROIE") {
    const rawDate = typeof gt.date === "string" ? gt.date : null;
    return {
      merchant: typeof gt.company === "string" ? gt.company : null,
      raw_date: rawDate,
      date_iso: parseGtDateToIso(rawDate, entry.source),
      total: parseGtNum(gt.total),
      currency: "MYR",
      items: null,
    };
  }

  if (entry.source === "podbilabs/wildreceipt-donut") {
    const rawItems = Array.isArray(gt.Prod_list) ? gt.Prod_list : [];
    const rawDate = typeof gt.Date_value === "string" ? gt.Date_value : null;
    return {
      merchant: typeof gt.Store_name_value === "string" ? gt.Store_name_value : null,
      raw_date: rawDate,
      date_iso: parseGtDateToIso(rawDate, entry.source),
      total: parseGtNum(gt.Total_value),
      currency: null,
      items: rawItems.length > 0 ? parseItemList(rawItems, "wild") : null,
    };
  }

  return null;
}

export function identifyLegacyTunedFilenames(entries: readonly ManifestEvalEntry[]): Set<string> {
  const bySrc = new Map<string, ManifestEvalEntry[]>();
  for (const e of entries) {
    if (e.source === "existing_corpus") continue;
    const list = bySrc.get(e.source) ?? [];
    list.push(e);
    bySrc.set(e.source, list);
  }
  const legacy = new Set<string>();
  const buckets = [
    bySrc.get("mousserlane/id_receipt_dataset") ?? [],
    (bySrc.get("github:Ibnu/Nota-Dataset") ?? []).slice(0, 10),
    (bySrc.get("mychen76/receipt_cord_ocr_v2") ?? []).filter((_, i) => i % 6 === 0).slice(0, 10),
    (bySrc.get("docjay131/receipts-ocr-dataset") ?? []).filter((_, i) => i % 8 === 0).slice(0, 16),
    (bySrc.get("jsdnrs/ICDAR2019-SROIE") ?? []).filter((_, i) => i % 6 === 0).slice(0, 10),
    (bySrc.get("podbilabs/wildreceipt-donut") ?? []).filter((_, i) => i % 5 === 0).slice(0, 10),
  ];
  for (const group of buckets) {
    for (const e of group) legacy.add(e.filename);
  }
  return legacy;
}

export function assignCorpusSplits(
  entries: readonly ManifestEvalEntry[],
  legacyDevFilenames?: ReadonlySet<string>,
): Record<string, CorpusSplit> {
  const splits: Record<string, CorpusSplit> = {};
  for (const entry of entries) {
    if (entry.ground_truth === null) {
      splits[entry.filename] = "unlabeled_smoke";
      continue;
    }
    if (legacyDevFilenames?.has(entry.filename)) {
      splits[entry.filename] = "dev";
      continue;
    }
    const exp = extractExpectedGt(entry);
    const merchantGroup = normalizeMerchantForEval(exp?.merchant ?? "") || entry.sha256 || entry.filename;
    const groupKey = `${entry.source}::${merchantGroup}`;
    const bucket = fnv1a32(groupKey) % 100;
    splits[entry.filename] = bucket < 40 ? "dev" : bucket < 60 ? "val" : "test_holdout";
  }
  return splits;
}

function itemNameSimilarity(gotName: string, expectedName: string): number {
  const aStr = gotName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const bStr = expectedName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!aStr && !bStr) return 1;
  if (!aStr || !bStr) return 0;
  if (aStr === bStr) return 1;

  const aCompact = aStr.replace(/\s+/g, "");
  const bCompact = bStr.replace(/\s+/g, "");
  let subSim = 0;
  const minCompact = Math.min(aCompact.length, bCompact.length);
  if (minCompact >= 4 && (aCompact.includes(bCompact) || bCompact.includes(aCompact))) {
    subSim = minCompact / Math.max(aCompact.length, bCompact.length);
  }

  const aToks = new Set(aStr.split(" ").filter((t) => t.length >= 2));
  const bToks = new Set(bStr.split(" ").filter((t) => t.length >= 2));
  let dice = 0;
  if (aToks.size > 0 && bToks.size > 0) {
    let inter = 0;
    for (const t of aToks) {
      if (bToks.has(t)) inter++;
    }
    dice = (2 * inter) / (aToks.size + bToks.size);
  }
  return Math.max(dice, subSim);
}

export function scoreLineItems(
  gotItems: readonly Pick<ReceiptItemExtraction, "raw_name" | "line_total">[],
  expectedItems: readonly ExpectedGtItem[] | null,
  currency: string | null,
): LineItemScore {
  if (expectedItems === null) {
    return {
      item_count_exact: null,
      item_count_abs_err: null,
      tp: 0,
      fp: 0,
      fn: 0,
      precision: null,
      recall: null,
      f1: null,
    };
  }

  const itemCountExact = gotItems.length === expectedItems.length;
  const itemCountAbsErr = Math.abs(gotItems.length - expectedItems.length);
  if (expectedItems.length === 0) {
    const clean = gotItems.length === 0 ? 1 : 0;
    return {
      item_count_exact: itemCountExact,
      item_count_abs_err: itemCountAbsErr,
      tp: 0,
      fp: gotItems.length,
      fn: 0,
      precision: clean,
      recall: 1,
      f1: clean,
    };
  }

  const tol = currency ? Math.max(0.05, currencyTolerance(currency)) : 100;
  const pairs: Array<{ gi: number; ei: number; sim: number }> = [];
  for (let gi = 0; gi < gotItems.length; gi++) {
    const got = gotItems[gi]!;
    for (let ei = 0; ei < expectedItems.length; ei++) {
      const exp = expectedItems[ei]!;
      if (exp.price !== null && Math.abs(got.line_total - exp.price) > tol) continue;
      const sim = !exp.name.trim() ? 1 : itemNameSimilarity(got.raw_name, exp.name);
      if (sim >= 0.45) {
        pairs.push({ gi, ei, sim });
      }
    }
  }
  pairs.sort((a, b) => b.sim - a.sim || a.gi - b.gi || a.ei - b.ei);

  const usedGot = new Set<number>();
  const usedExp = new Set<number>();
  let tp = 0;
  for (const p of pairs) {
    if (usedGot.has(p.gi) || usedExp.has(p.ei)) continue;
    usedGot.add(p.gi);
    usedExp.add(p.ei);
    tp++;
  }

  const fp = gotItems.length - tp;
  const fn = expectedItems.length - tp;
  const precision = gotItems.length > 0 ? round4(tp / gotItems.length) : 0;
  const recall = expectedItems.length > 0 ? round4(tp / expectedItems.length) : 0;
  const f1 = precision + recall > 0 ? round4((2 * precision * recall) / (precision + recall)) : 0;

  return {
    item_count_exact: itemCountExact,
    item_count_abs_err: itemCountAbsErr,
    tp,
    fp,
    fn,
    precision,
    recall,
    f1,
  };
}

export function evaluateSingleReceipt(
  entry: ManifestEvalEntry,
  split: CorpusSplit,
  extraction: ReceiptExtraction,
  provenance: ExtractionProvenance | undefined,
  stpResult: StpGateResult,
  todayIso: string,
): EvalRecord {
  const exp = extractExpectedGt(entry);
  const hasGt = exp !== null;
  const problems: string[] = [];

  let merchantOk: boolean | null = null;
  let totalOk: boolean | null = null;
  let dateOk: boolean | null = null;
  let currencyOk: boolean | null = null;

  if (exp?.merchant) {
    merchantOk = matchMerchantName(extraction.merchant_name, exp.merchant);
    if (!merchantOk) problems.push(`MERCHANT got="${extraction.merchant_name}" exp="${exp.merchant}"`);
  }
  if (exp?.total !== null && exp?.total !== undefined && exp.total > 0) {
    const refCurrency = exp.currency ?? extraction.currency;
    const tol = Math.max(0.05, currencyTolerance(refCurrency));
    totalOk = Math.abs(extraction.total_amount - exp.total) <= tol;
    if (!totalOk) problems.push(`TOTAL got=${extraction.total_amount} exp=${exp.total}`);
  }
  if (exp?.raw_date) {
    const missingDate = /Date missing/i.test(extraction.extraction_notes ?? "");
    const notTodayFallback = extraction.purchase_local_date !== todayIso || exp.date_iso === todayIso;
    if (exp.date_iso === null) {
      dateOk = null;
    } else {
      dateOk = !missingDate && notTodayFallback && extraction.purchase_local_date === exp.date_iso;
      if (!dateOk) problems.push(`DATE got=${extraction.purchase_local_date} exp=${exp.date_iso}`);
    }
  }
  if (exp?.currency) {
    currencyOk = extraction.currency === exp.currency;
    if (!currencyOk) problems.push(`CURR got=${extraction.currency} exp=${exp.currency}`);
  }

  const itemScore = scoreLineItems(extraction.items, exp?.items ?? null, exp?.currency ?? extraction.currency);
  if (extraction.items.length === 0) problems.push("ZERO_ITEMS");
  else if (itemScore.f1 !== null && itemScore.f1 < 0.8) {
    problems.push(`ITEM_F1=${itemScore.f1} (tp=${itemScore.tp} fp=${itemScore.fp} fn=${itemScore.fn})`);
  }

  const autoVerified = stpResult.approved;
  const falseVerifiedTotal = autoVerified && totalOk === false;
  const falseVerifiedCore =
    autoVerified && (totalOk === false || dateOk === false || merchantOk === false || currencyOk === false);

  return {
    filename: entry.filename,
    source: entry.source,
    split,
    has_gt: hasGt,
    error: null,
    auto_verified: autoVerified,
    arithmetic_verified: stpResult.reconciliation.arithmetic_verified,
    structural_stp_eligible: stpResult.structural_eligible,
    gate_confidence: stpResult.gate_confidence,
    block_reasons: stpResult.block_reasons,
    total_source: provenance?.total_source ?? null,
    merchant_ok: merchantOk,
    total_ok: totalOk,
    date_ok: dateOk,
    currency_ok: currencyOk,
    item_score: itemScore,
    false_verified_total: falseVerifiedTotal,
    false_verified_core: falseVerifiedCore,
    problems,
  };
}

function emptyBucket(): AggregateBucketMetrics {
  return {
    n: 0,
    err: 0,
    auto_verified: 0,
    arithmetic_verified: 0,
    safe_verified_total: 0,
    safe_verified_core: 0,
    false_verified_total: 0,
    false_verified_core: 0,
    favr_total: null,
    favr_core: null,
    safe_stp_coverage: null,
    merchant_ok: 0,
    merchant_tot: 0,
    merchant_acc: null,
    total_ok: 0,
    total_tot: 0,
    total_acc: null,
    date_ok: 0,
    date_tot: 0,
    date_acc: null,
    currency_ok: 0,
    currency_tot: 0,
    currency_acc: null,
    item_count_exact: 0,
    item_count_tot: 0,
    item_count_exact_rate: null,
    item_tp: 0,
    item_fp: 0,
    item_fn: 0,
    item_precision: null,
    item_recall: null,
    item_f1: null,
  };
}

function accumulateBucket(b: AggregateBucketMetrics, r: EvalRecord): void {
  b.n++;
  if (r.error) {
    b.err++;
    return;
  }
  if (r.auto_verified) {
    b.auto_verified++;
    if (r.false_verified_total) b.false_verified_total++;
    else if (r.total_ok === true) b.safe_verified_total++;

    if (r.false_verified_core) b.false_verified_core++;
    else b.safe_verified_core++;
  }
  if (r.arithmetic_verified) b.arithmetic_verified++;
  if (r.merchant_ok !== null) {
    b.merchant_tot++;
    if (r.merchant_ok) b.merchant_ok++;
  }
  if (r.total_ok !== null) {
    b.total_tot++;
    if (r.total_ok) b.total_ok++;
  }
  if (r.date_ok !== null) {
    b.date_tot++;
    if (r.date_ok) b.date_ok++;
  }
  if (r.currency_ok !== null) {
    b.currency_tot++;
    if (r.currency_ok) b.currency_ok++;
  }
  if (r.item_score.item_count_exact !== null) {
    b.item_count_tot++;
    if (r.item_score.item_count_exact) b.item_count_exact++;
    b.item_tp += r.item_score.tp;
    b.item_fp += r.item_score.fp;
    b.item_fn += r.item_score.fn;
  }
}

function finalizeBucket(b: AggregateBucketMetrics): AggregateBucketMetrics {
  const safeDiv = (num: number, den: number): number | null => (den > 0 ? round4(num / den) : null);
  const precision = b.item_tp + b.item_fp > 0 ? round4(b.item_tp / (b.item_tp + b.item_fp)) : null;
  const recall = b.item_tp + b.item_fn > 0 ? round4(b.item_tp / (b.item_tp + b.item_fn)) : null;
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? round4((2 * precision * recall) / (precision + recall))
      : null;

  return {
    ...b,
    favr_total: safeDiv(b.false_verified_total, b.auto_verified),
    favr_core: safeDiv(b.false_verified_core, b.auto_verified),
    safe_stp_coverage: safeDiv(b.safe_verified_core, b.n),
    merchant_acc: safeDiv(b.merchant_ok, b.merchant_tot),
    total_acc: safeDiv(b.total_ok, b.total_tot),
    date_acc: safeDiv(b.date_ok, b.date_tot),
    currency_acc: safeDiv(b.currency_ok, b.currency_tot),
    item_count_exact_rate: safeDiv(b.item_count_exact, b.item_count_tot),
    item_precision: precision,
    item_recall: recall,
    item_f1: f1,
  };
}

export function aggregateEvalReport(
  records: readonly EvalRecord[],
  opts?: { maxFavrTotal?: number; cutoffs?: number[] },
): AggregateEvalReport {
  const gtRecords = records.filter((r) => r.has_gt && r.split !== "unlabeled_smoke");
  const smokeRecords = records.filter((r) => !r.has_gt || r.split === "unlabeled_smoke");

  const bySrcRaw = new Map<string, AggregateBucketMetrics>();
  const overallRaw = emptyBucket();
  const smokeRaw = emptyBucket();

  for (const r of gtRecords) {
    const srcBucket = bySrcRaw.get(r.source) ?? emptyBucket();
    bySrcRaw.set(r.source, srcBucket);
    accumulateBucket(srcBucket, r);
    accumulateBucket(overallRaw, r);
  }
  for (const r of smokeRecords) {
    accumulateBucket(smokeRaw, r);
  }

  const bySource: Record<string, AggregateBucketMetrics> = {};
  for (const [src, b] of bySrcRaw.entries()) {
    bySource[src] = finalizeBucket(b);
  }
  const overall = finalizeBucket(overallRaw);
  const unlabeledSmoke = finalizeBucket(smokeRaw);

  const binSpecs = [
    { label: "<0.75", min: 0, max: 0.75 },
    { label: "0.75-0.85", min: 0.75, max: 0.85 },
    { label: "0.85-0.95", min: 0.85, max: 0.95 },
    { label: ">=0.95", min: 0.95, max: 1.01 },
  ];
  const calibrated = gtRecords.filter((r) => !r.error && r.gate_confidence !== null && r.total_ok !== null);
  const calibrationBins: CalibrationBin[] = binSpecs.map((spec) => {
    const inBin = calibrated.filter(
      (r) => r.gate_confidence! >= spec.min && r.gate_confidence! < spec.max,
    );
    if (inBin.length === 0) {
      return { ...spec, count: 0, avg_confidence: null, empirical_total_accuracy: null };
    }
    const avgConf = round4(inBin.reduce((s, r) => s + r.gate_confidence!, 0) / inBin.length);
    const empAcc = round4(inBin.filter((r) => r.total_ok === true).length / inBin.length);
    return {
      ...spec,
      count: inBin.length,
      avg_confidence: avgConf,
      empirical_total_accuracy: empAcc,
    };
  });

  let ece: number | null = null;
  if (calibrated.length > 0) {
    let eceSum = 0;
    for (const bin of calibrationBins) {
      if (bin.count > 0 && bin.avg_confidence !== null && bin.empirical_total_accuracy !== null) {
        eceSum += (bin.count / calibrated.length) * Math.abs(bin.empirical_total_accuracy - bin.avg_confidence);
      }
    }
    ece = round4(eceSum);
  }

  const cutoffs = opts?.cutoffs ?? [0.75, 0.8, 0.85, 0.9, 0.95];
  const curve: PrecisionCoveragePoint[] = cutoffs.map((cutoff) => {
    const eligible = gtRecords.filter(
      (r) => !r.error && r.structural_stp_eligible && r.gate_confidence !== null && r.gate_confidence >= cutoff,
    );
    const autoVer = eligible.length;
    const falseVer = eligible.filter((r) => r.total_ok === false).length;
    return {
      cutoff,
      auto_verified: autoVer,
      false_verified_total: falseVer,
      coverage: gtRecords.length > 0 ? round4(autoVer / gtRecords.length) : null,
      favr_total: autoVer > 0 ? round4(falseVer / autoVer) : null,
      precision: autoVer > 0 ? round4((autoVer - falseVer) / autoVer) : null,
    };
  });

  const falseAutoVerifications = gtRecords.filter((r) => r.false_verified_core);
  const maxFavr = opts?.maxFavrTotal ?? 0;
  const favrRate = overall.favr_total ?? 0;
  const gatePassed = maxFavr === 0 ? overall.false_verified_total === 0 : favrRate <= maxFavr;

  return {
    by_source: bySource,
    overall,
    unlabeled_smoke: unlabeledSmoke,
    calibration_bins: calibrationBins,
    ece,
    precision_coverage_curve: curve,
    false_auto_verifications: falseAutoVerifications,
    gate_passed: gatePassed,
  };
}

// ===== Food gate metrics (todo-ai-optimization.md P3.1) =====

export interface FoodGateCase {
  /** Ground truth: is this document a food receipt? */
  label: "food" | "not_food";
  /** What the gate did. "rejected" = parser or gate turned it away; "review" = unsure/ambiguous held for a person. */
  outcome: "rejected" | "review" | "counted";
  /** Optional document type for per-type breakdown metrics. */
  docType?: string;
  /** Optional raw classifier tier ("food" | "unsure" | "not_food") for unsure-rate tracking. */
  tier?: "food" | "unsure" | "not_food";
}

export interface FoodGateDocTypeStats {
  n: number;
  counted: number;
  review: number;
  rejected: number;
  kept_out_rate: number | null;
}

export interface FoodGateMetrics {
  n_food: number;
  n_not_food: number;
  /** Share of non-food documents that never reach totals (rejected or held for review). Target >= 0.95. */
  non_food_kept_out: number | null;
  /** Share of non-food documents rejected outright. */
  non_food_rejected_rate: number | null;
  /** Share of real food receipts rejected outright: the costly, unrecoverable error. Target <= 0.005. */
  food_false_reject: number | null;
  /** Non-food documents counted as food spend. Target 0. */
  non_food_counted: number;
  /** Share of real food receipts held for review instead of counted. Target <= 0.10, or the queue floods. */
  food_review_rate: number | null;
  /** Number of food receipts graded tier="unsure" (when tier is provided). */
  food_unsure_count: number;
  /** Share of food receipts graded tier="unsure" (when tier is provided). Target <= 0.10. */
  food_unsure_rate: number | null;
  confusion_matrix: {
    food: { counted: number; review: number; rejected: number };
    not_food: { counted: number; review: number; rejected: number };
  };
  by_doc_type: Record<string, FoodGateDocTypeStats>;
}

export function computeFoodGateMetrics(cases: readonly FoodGateCase[]): FoodGateMetrics {
  const food = cases.filter((c) => c.label === "food");
  const nonFood = cases.filter((c) => c.label === "not_food");
  const rate = (num: number, den: number) => (den === 0 ? null : Math.round((num / den) * 10_000) / 10_000);

  const countOutcomes = (list: readonly FoodGateCase[]) => ({
    counted: list.filter((c) => c.outcome === "counted").length,
    review: list.filter((c) => c.outcome === "review").length,
    rejected: list.filter((c) => c.outcome === "rejected").length,
  });
  const foodCounts = countOutcomes(food);
  const nonFoodCounts = countOutcomes(nonFood);

  const foodWithTier = food.filter((c) => c.tier !== undefined);
  const foodUnsureCount = foodWithTier.filter((c) => c.tier === "unsure").length;

  const byDocType: Record<string, FoodGateDocTypeStats> = {};
  for (const c of cases) {
    if (!c.docType) continue;
    const prev = byDocType[c.docType] ?? { n: 0, counted: 0, review: 0, rejected: 0, kept_out_rate: null };
    prev.n += 1;
    prev[c.outcome] += 1;
    byDocType[c.docType] = prev;
  }
  for (const stats of Object.values(byDocType)) {
    stats.kept_out_rate = rate(stats.review + stats.rejected, stats.n);
  }

  return {
    n_food: food.length,
    n_not_food: nonFood.length,
    non_food_kept_out: rate(nonFoodCounts.review + nonFoodCounts.rejected, nonFood.length),
    non_food_rejected_rate: rate(nonFoodCounts.rejected, nonFood.length),
    food_false_reject: rate(foodCounts.rejected, food.length),
    non_food_counted: nonFoodCounts.counted,
    food_review_rate: rate(foodCounts.review, food.length),
    food_unsure_count: foodUnsureCount,
    food_unsure_rate: rate(foodUnsureCount, foodWithTier.length),
    confusion_matrix: {
      food: foodCounts,
      not_food: nonFoodCounts,
    },
    by_doc_type: byDocType,
  };
}

export interface FoodGateDriftAlert {
  kind: "dispute_rate" | "wrong_reject_rate" | "review_rate";
  version: number;
  rate: number;
  message: string;
}

/**
 * Pure drift check for the Activity dashboard (todo-ai-optimization.md P3.3).
 * Evaluates the latest versioned row so small early samples do not emit noisy warnings.
 */
export function detectFoodGateDrift(rows: readonly FoodGateStatsRow[]): FoodGateDriftAlert[] {
  const latest = rows.find((r) => r.classifier_version !== null);
  if (!latest || latest.classifier_version === null) return [];
  const version = latest.classifier_version;
  const alerts: FoodGateDriftAlert[] = [];

  if (latest.rejected >= 5) {
    const rate = latest.disputed / latest.rejected;
    if (rate > 0.05) {
      alerts.push({
        kind: "dispute_rate",
        version,
        rate: Math.round(rate * 10_000) / 10_000,
        message: `v${version} dispute rate is ${(rate * 100).toFixed(1)}% (${latest.disputed}/${latest.rejected}), above the 5% drift threshold.`,
      });
    }
  }

  const reviewed = latest.reviewed_wrong_reject + latest.reviewed_correct_reject;
  if (reviewed >= 5 && latest.reviewed_wrong_reject / reviewed > 0.05) {
    const rate = latest.reviewed_wrong_reject / reviewed;
    alerts.push({
      kind: "wrong_reject_rate",
      version,
      rate: Math.round(rate * 10_000) / 10_000,
      message: `v${version} reviewed wrong-reject rate is ${(rate * 100).toFixed(1)}% (${latest.reviewed_wrong_reject}/${reviewed}).`,
    });
  } else if (latest.graded >= 20 && latest.reviewed_wrong_reject / latest.graded > 0.005) {
    const rate = latest.reviewed_wrong_reject / latest.graded;
    alerts.push({
      kind: "wrong_reject_rate",
      version,
      rate: Math.round(rate * 10_000) / 10_000,
      message: `v${version} wrongly rejected food rate is ${(rate * 100).toFixed(2)}% (${latest.reviewed_wrong_reject}/${latest.graded}), above the 0.5% target.`,
    });
  }

  if (latest.graded >= 10) {
    const rate = latest.held_for_review / latest.graded;
    if (rate > 0.1) {
      alerts.push({
        kind: "review_rate",
        version,
        rate: Math.round(rate * 10_000) / 10_000,
        message: `v${version} held-for-review rate is ${(rate * 100).toFixed(1)}% (${latest.held_for_review}/${latest.graded}), above the 10% target.`,
      });
    }
  }

  return alerts;
}
