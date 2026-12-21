import type { ParsedRow } from "./csv-stream";
import { AdaptiveCardinality, SpaceSavingTopK, WelfordStats } from "./sketches";
import {
  MALFORMED_ROW_LIMIT,
  PREVIEW_ROW_LIMIT,
  type ColumnProfile,
  type ColumnSemanticType,
  type DateStats,
  type DateYearCohort,
  type DialectInfo,
  type FindingSeverity,
  type MalformedReason,
  type MalformedRow,
  type ParserFinding,
  type ParserInsightReport,
  type ParserSummary,
  type PhoneStats,
  type PreviewRow,
  type QualityScoreBreakdown,
  type TimingBreakdown,
  type TopValueItem,
  type TopValuesMode,
  type UrlStats,
} from "./types";

const MAX_EXACT_CATEGORY_MAP = 1000;
const MAX_DISTINCT_DATES = 20_000;
const MAX_TRACKED_TLDS = 200;
const SEVERITY_RANK: Record<FindingSeverity, number> = {
  CRITICAL: 0,
  WARN: 1,
  INFO: 2,
};

const RE_INT = /^[+-]?\d+$/;
const RE_DEC = /^[+-]?\d*\.\d+$/;
const RE_EU_DEC = /^[+-]?\d+,\d+$/;
const RE_CURRENCY = /^(?:(?:Rp\.?|IDR|USD|EUR|GBP|SGD|JPY|MYR)\s*|\$|€|£)[+-]?[\d.,]+(?:\s*(?:IDR|USD|EUR|GBP))?$/i;
const RE_BOOL = /^(?:true|false|yes|no|y|n)$/i;
const RE_ISO_DATE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const RE_ISO_DATETIME = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[T ]\d{2}:\d{2}(?::\d{2})?/;
const RE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RE_URL = /^(?:https?:\/\/|www\.)[^\s/$.?#].[^\s]*$/i;
const RE_PHONE_SHAPE = /^\+?[\d().\s-]{7,24}(?:\s*(?:x|ext\.?)\s*\d{1,6})?$/i;
const RE_KEY_ID_TOKEN = /(^|[\s_-])(id|uuid|guid|sku|index|seq|code|key)([\s_-]|$)/i;

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtNum(n: number, maxDigits = 1): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: maxDigits });
}

function plural(n: number, singular: string, pluralForm?: string): string {
  return n === 1 ? singular : (pluralForm ?? `${singular}s`);
}

function isValidSignedNumber(v: string): boolean {
  return RE_INT.test(v) || RE_DEC.test(v);
}

function isFormulaRisk(trimmed: string): boolean {
  if (!trimmed) return false;
  const c0 = trimmed.charCodeAt(0);
  if (c0 !== 61 && c0 !== 43 && c0 !== 45 && c0 !== 64 && c0 !== 9 && c0 !== 13) {
    return false;
  }
  if ((c0 === 43 || c0 === 45) && isValidSignedNumber(trimmed)) return false;
  if (c0 === 43 && RE_PHONE_SHAPE.test(trimmed)) return false;
  return true;
}

function extractEmailDomain(email: string): string | null {
  const at = email.indexOf("@");
  if (at <= 0 || at + 1 >= email.length) return null;
  const dom = email.slice(at + 1).toLowerCase();
  return dom.includes(".") ? dom : null;
}

function parseUrlParts(url: string): { scheme: "https" | "http" | "other"; bareHost: string; tld: string } {
  const lower = url.toLowerCase();
  let scheme: "https" | "http" | "other" = "other";
  let rest = lower;
  if (lower.startsWith("https://")) {
    scheme = "https";
    rest = lower.slice(8);
  } else if (lower.startsWith("http://")) {
    scheme = "http";
    rest = lower.slice(7);
  }
  let hostEnd = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest.charCodeAt(i);
    if (ch === 47 || ch === 63 || ch === 35) {
      hostEnd = i;
      break;
    }
  }
  let bareHost = rest.slice(0, hostEnd);
  if (bareHost.startsWith("www.")) bareHost = bareHost.slice(4);
  const dot = bareHost.lastIndexOf(".");
  const tld = dot >= 0 && dot + 1 < bareHost.length ? bareHost.slice(dot + 1) : "";
  return { scheme, bareHost, tld };
}

function parseNumericValue(raw: string, preferEuCommaDecimal: boolean): number | null {
  let cleaned = raw.replace(/^(?:Rp\.?|IDR|USD|EUR|GBP|SGD|JPY|MYR)\s*/i, "");
  cleaned = cleaned.replace(/\s*(?:IDR|USD|EUR|GBP)$/i, "");
  cleaned = cleaned.replace(/[$€£\s]/g, "");
  if (!cleaned) return null;
  if (preferEuCommaDecimal && cleaned.includes(",") && !cleaned.includes(".")) {
    cleaned = cleaned.replace(",", ".");
  } else if (cleaned.includes(",") && cleaned.includes(".")) {
    const lastComma = cleaned.lastIndexOf(",");
    const lastDot = cleaned.lastIndexOf(".");
    if (lastComma > lastDot) {
      cleaned = cleaned.replace(/\./g, "").replace(",", ".");
    } else {
      cleaned = cleaned.replace(/,/g, "");
    }
  } else if (cleaned.includes(",")) {
    if (/^[+-]?\d{1,3}(?:,\d{3})+$/.test(cleaned)) {
      cleaned = cleaned.replace(/,/g, "");
    } else if (/^[+-]?\d+,\d{1,2}$/.test(cleaned)) {
      cleaned = cleaned.replace(",", ".");
    } else {
      return null;
    }
  }
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function daysInRangeInclusive(startIso: string, endIso: string): number {
  const start = Date.parse(`${startIso}T00:00:00Z`);
  const end = Date.parse(`${endIso}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 1;
  return Math.round((end - start) / 86_400_000) + 1;
}

interface YearSpan {
  count: number;
  minDate: string;
  maxDate: string;
}

class ColumnAccumulator {
  readonly index: number;
  readonly name: string;
  readonly originalName: string;

  nonNullCount = 0;
  nullCount = 0;
  minLength = Infinity;
  maxLength = 0;
  sumLength = 0;
  whitespacePaddedCount = 0;
  embeddedDelimiterCount = 0;
  multilineCount = 0;
  formulaRiskCount = 0;

  countInt = 0;
  countDec = 0;
  countCurrency = 0;
  countBool = 0;
  countDate = 0;
  countDatetime = 0;
  countEmail = 0;
  countUrl = 0;
  countPhone = 0;

  httpsCount = 0;
  httpCount = 0;
  otherSchemeCount = 0;
  readonly tldCounts = new Map<string, number>();
  phoneWithExtCount = 0;

  readonly numeric = new WelfordStats();
  readonly cardinality = new AdaptiveCardinality();
  readonly topK = new SpaceSavingTopK(128);
  readonly sampleValues: string[] = [];
  private readonly sampleSeen = new Set<string>();

  // Exact frequency map up to 1,000 distinct categories for exact topValues & Z-score outliers
  categoryCounts: Map<string, number> | null = new Map<string, number>();

  minDate = "";
  maxDate = "";
  readonly distinctDates = new Set<string>();
  calendarCapped = false;
  readonly byYear = new Map<string, YearSpan>();

  constructor(index: number, name: string, originalName: string) {
    this.index = index;
    this.name = name;
    this.originalName = originalName;
  }

  addCell(
    raw: string,
    hasEmbeddedDelim: boolean,
    hasMultiline: boolean,
    preferEuCommaDecimal: boolean,
  ): boolean {
    if (hasEmbeddedDelim) this.embeddedDelimiterCount++;
    if (hasMultiline) this.multilineCount++;

    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      this.nullCount++;
      return false;
    }

    this.nonNullCount++;
    if (trimmed.length !== raw.length) {
      this.whitespacePaddedCount++;
    }

    const rlen = raw.length;
    if (rlen < this.minLength) this.minLength = rlen;
    if (rlen > this.maxLength) this.maxLength = rlen;
    this.sumLength += rlen;

    const formulaRisk = isFormulaRisk(trimmed);
    if (formulaRisk) this.formulaRiskCount++;

    this.cardinality.add(trimmed);
    this.topK.add(trimmed);

    if (this.sampleValues.length < 4 && !this.sampleSeen.has(trimmed)) {
      this.sampleSeen.add(trimmed);
      this.sampleValues.push(trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed);
    }

    if (this.categoryCounts) {
      const prev = this.categoryCounts.get(trimmed);
      if (prev !== undefined) {
        this.categoryCounts.set(trimmed, prev + 1);
      } else if (this.categoryCounts.size < MAX_EXACT_CATEGORY_MAP) {
        this.categoryCounts.set(trimmed, 1);
      } else {
        this.categoryCounts = null;
      }
    }

    const c0 = trimmed.charCodeAt(0);
    const tlen = trimmed.length;

    if ((c0 >= 48 && c0 <= 57) || c0 === 43 || c0 === 45 || c0 === 46) {
      if (RE_INT.test(trimmed)) {
        this.countInt++;
        if (tlen <= 18) this.numeric.add(Number(trimmed));
      } else if (RE_DEC.test(trimmed) || (preferEuCommaDecimal && RE_EU_DEC.test(trimmed))) {
        this.countDec++;
        const n = parseNumericValue(trimmed, preferEuCommaDecimal);
        if (n !== null) this.numeric.add(n);
      } else if (tlen === 10 && trimmed.charCodeAt(4) === 45 && trimmed.charCodeAt(7) === 45 && RE_ISO_DATE.test(trimmed)) {
        this.countDate++;
        this.trackDate(trimmed);
      } else if (tlen >= 16 && trimmed.charCodeAt(4) === 45 && trimmed.charCodeAt(7) === 45 && RE_ISO_DATETIME.test(trimmed)) {
        this.countDatetime++;
        this.trackDate(trimmed.slice(0, 10));
      } else if (tlen >= 7 && tlen <= 32 && RE_PHONE_SHAPE.test(trimmed)) {
        const digits = countDigits(trimmed);
        if (digits >= 7 && digits <= 18) {
          this.countPhone++;
          if (trimmed.includes("x") || trimmed.includes("X")) this.phoneWithExtCount++;
        }
      }
      if (tlen <= 5 && RE_BOOL.test(trimmed)) this.countBool++;
      return formulaRisk;
    }

    if (tlen <= 5 && RE_BOOL.test(trimmed)) {
      this.countBool++;
      return formulaRisk;
    }

    if (trimmed.includes("@") && RE_EMAIL.test(trimmed)) {
      this.countEmail++;
      return formulaRisk;
    }

    if ((c0 === 104 || c0 === 72 || c0 === 119 || c0 === 87) && RE_URL.test(trimmed)) {
      this.countUrl++;
      const parts = parseUrlParts(trimmed);
      if (parts.scheme === "https") this.httpsCount++;
      else if (parts.scheme === "http") this.httpCount++;
      else this.otherSchemeCount++;
      if (parts.tld) {
        const prev = this.tldCounts.get(parts.tld);
        if (prev !== undefined) this.tldCounts.set(parts.tld, prev + 1);
        else if (this.tldCounts.size < MAX_TRACKED_TLDS) this.tldCounts.set(parts.tld, 1);
      }
      return formulaRisk;
    }

    if (
      (c0 === 36 || c0 === 82 || c0 === 114 || c0 === 73 || c0 === 85 || c0 === 69 || c0 === 83 || c0 === 8364 || c0 === 163) &&
      RE_CURRENCY.test(trimmed)
    ) {
      this.countCurrency++;
      const n = parseNumericValue(trimmed, preferEuCommaDecimal);
      if (n !== null) this.numeric.add(n);
      return formulaRisk;
    }

    if (c0 === 40 && tlen >= 7 && tlen <= 32 && RE_PHONE_SHAPE.test(trimmed)) {
      const digits = countDigits(trimmed);
      if (digits >= 7 && digits <= 18) {
        this.countPhone++;
        if (trimmed.includes("x") || trimmed.includes("X")) this.phoneWithExtCount++;
      }
    }

    return formulaRisk;
  }

  private trackDate(isoDate: string): void {
    if (!this.minDate || isoDate < this.minDate) this.minDate = isoDate;
    if (!this.maxDate || isoDate > this.maxDate) this.maxDate = isoDate;
    if (!this.calendarCapped) {
      if (this.distinctDates.size < MAX_DISTINCT_DATES) {
        this.distinctDates.add(isoDate);
      } else {
        this.calendarCapped = true;
      }
    }
    const year = isoDate.slice(0, 4);
    const existing = this.byYear.get(year);
    if (!existing) {
      this.byYear.set(year, { count: 1, minDate: isoDate, maxDate: isoDate });
    } else {
      existing.count++;
      if (isoDate < existing.minDate) existing.minDate = isoDate;
      if (isoDate > existing.maxDate) existing.maxDate = isoDate;
    }
  }
}

function countDigits(s: string): number {
  let d = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) d++;
  }
  return d;
}

function round(n: number, digits = 2): number {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function detectColumnOutliers(
  acc: ColumnAccumulator,
): Array<{ value: string; count: number; zScore: number }> {
  const map = acc.categoryCounts;
  if (!map || map.size < 10 || map.size > MAX_EXACT_CATEGORY_MAP) return [];
  const counts = [...map.values()];
  const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
  if (mean < 5) return [];
  let sumSq = 0;
  for (const c of counts) {
    const d = c - mean;
    sumSq += d * d;
  }
  const std = Math.sqrt(sumSq / counts.length);
  if (std <= 0) return [];
  const outliers: Array<{ value: string; count: number; zScore: number }> = [];
  for (const [value, count] of map) {
    const z = (count - mean) / std;
    if (z > 3.0) {
      outliers.push({ value, count, zScore: round(z, 2) });
    }
  }
  outliers.sort((a, b) => b.zScore - a.zScore || b.count - a.count);
  return outliers.slice(0, 5);
}

function buildDateStats(acc: ColumnAccumulator): DateStats | null {
  if (acc.countDate + acc.countDatetime === 0 || !acc.minDate || !acc.maxDate) {
    return null;
  }
  const expectedCalendarDays = daysInRangeInclusive(acc.minDate, acc.maxDate);
  const presentCalendarDays = acc.distinctDates.size;
  const yearlyCohorts: DateYearCohort[] = [...acc.byYear.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([year, span]) => {
      const activeDays = daysInRangeInclusive(span.minDate, span.maxDate);
      return {
        year,
        count: span.count,
        minDate: span.minDate,
        maxDate: span.maxDate,
        activeDays,
        rowsPerDay: round(span.count / activeDays, 2),
      };
    });
  return {
    count: acc.countDate + acc.countDatetime,
    minDate: acc.minDate,
    maxDate: acc.maxDate,
    expectedCalendarDays,
    presentCalendarDays,
    missingCalendarDays: acc.calendarCapped ? 0 : Math.max(0, expectedCalendarDays - presentCalendarDays),
    calendarCapped: acc.calendarCapped,
    yearlyCohorts,
  };
}

function buildUrlStats(acc: ColumnAccumulator, inferredType: ColumnSemanticType): UrlStats | null {
  if (inferredType !== "url" || acc.countUrl === 0) return null;
  const topTlds = [...acc.tldCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([tld, count]) => ({
      tld,
      count,
      sharePct: round((count / acc.countUrl) * 100, 1),
    }));
  return {
    httpsCount: acc.httpsCount,
    httpCount: acc.httpCount,
    otherCount: acc.otherSchemeCount,
    topTlds,
  };
}

function buildPhoneStats(acc: ColumnAccumulator, inferredType: ColumnSemanticType): PhoneStats | null {
  if (inferredType !== "phone" || acc.countPhone === 0) return null;
  return {
    withExtensionCount: acc.phoneWithExtCount,
    extensionPct: round((acc.phoneWithExtCount / acc.countPhone) * 100, 1),
  };
}

function resolveSemanticType(
  acc: ColumnAccumulator,
  totalRows: number,
): {
  inferredType: ColumnSemanticType;
  typeConfidence: number;
  typeBreakdown: Partial<Record<ColumnSemanticType, number>>;
} {
  const n = acc.nonNullCount;
  if (n === 0) {
    return { inferredType: "empty", typeConfidence: 1, typeBreakdown: {} };
  }
  const breakdown: Partial<Record<ColumnSemanticType, number>> = {};
  if (acc.countInt > 0) breakdown.integer = acc.countInt;
  if (acc.countDec > 0) breakdown.decimal = acc.countDec;
  if (acc.countCurrency > 0) breakdown.currency = acc.countCurrency;
  if (acc.countBool > 0) breakdown.boolean = acc.countBool;
  if (acc.countDate > 0) breakdown.date = acc.countDate;
  if (acc.countDatetime > 0) breakdown.datetime = acc.countDatetime;
  if (acc.countEmail > 0) breakdown.email = acc.countEmail;
  if (acc.countUrl > 0) breakdown.url = acc.countUrl;
  if (acc.countPhone > 0) breakdown.phone = acc.countPhone;

  const threshold = 0.85;
  const distinct = acc.cardinality.estimate();
  const uniqueness = distinct / n;

  if (acc.countEmail / n >= threshold) return { inferredType: "email", typeConfidence: round(acc.countEmail / n, 3), typeBreakdown: breakdown };
  if (acc.countUrl / n >= threshold) return { inferredType: "url", typeConfidence: round(acc.countUrl / n, 3), typeBreakdown: breakdown };
  if (acc.countDatetime / n >= threshold) return { inferredType: "datetime", typeConfidence: round(acc.countDatetime / n, 3), typeBreakdown: breakdown };
  if (acc.countDate / n >= threshold) return { inferredType: "date", typeConfidence: round(acc.countDate / n, 3), typeBreakdown: breakdown };
  if (acc.countBool / n >= threshold) return { inferredType: "boolean", typeConfidence: round(acc.countBool / n, 3), typeBreakdown: breakdown };
  if (acc.countCurrency / n >= threshold) return { inferredType: "currency", typeConfidence: round(acc.countCurrency / n, 3), typeBreakdown: breakdown };
  if (acc.countInt / n >= threshold) return { inferredType: "integer", typeConfidence: round(acc.countInt / n, 3), typeBreakdown: breakdown };
  if ((acc.countInt + acc.countDec) / n >= threshold) {
    return { inferredType: "decimal", typeConfidence: round((acc.countInt + acc.countDec) / n, 3), typeBreakdown: breakdown };
  }
  if (acc.countPhone / n >= 0.75) return { inferredType: "phone", typeConfidence: round(acc.countPhone / n, 3), typeBreakdown: breakdown };

  const hasIdToken = RE_KEY_ID_TOKEN.test(acc.name);
  if (
    totalRows >= 10 &&
    acc.nullCount === 0 &&
    uniqueness >= 0.98 &&
    acc.maxLength <= 64 &&
    (acc.minLength === acc.maxLength || hasIdToken)
  ) {
    return { inferredType: "id", typeConfidence: round(uniqueness, 3), typeBreakdown: breakdown };
  }

  // Require real repetition (<= 65% unique) so unique names/merchants stay "text"
  if (uniqueness <= 0.65 && (distinct <= 50 || (n >= 50 && uniqueness <= 0.15 && distinct <= 1000))) {
    return { inferredType: "categorical", typeConfidence: round(1 - uniqueness * 0.3, 3), typeBreakdown: breakdown };
  }

  return { inferredType: "text", typeConfidence: 0.7, typeBreakdown: breakdown };
}

function buildTopValues(acc: ColumnAccumulator): { topValues: TopValueItem[]; topValuesMode: TopValuesMode } {
  if (acc.nonNullCount === 0) {
    return { topValues: [], topValuesMode: "exact" };
  }
  if (acc.categoryCounts !== null) {
    const sorted = [...acc.categoryCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8);
    return {
      topValuesMode: "exact",
      topValues: sorted.map(([value, count]) => ({
        value: value.length > 80 ? `${value.slice(0, 77)}...` : value,
        count,
        sharePct: round((count / acc.nonNullCount) * 100, 2),
      })),
    };
  }
  // Overflowed exact map (>1,000 distinct): only surface true repeated heavy hitters (count - error >= 2)
  const heavy = acc.topK.topK(8).filter((item) => item.guaranteed >= 2);
  if (heavy.length === 0) {
    return { topValues: [], topValuesMode: "mostly_unique" };
  }
  return {
    topValuesMode: "heavy_hitters",
    topValues: heavy.map((item) => ({
      value: item.value.length > 80 ? `${item.value.slice(0, 77)}...` : item.value,
      count: item.guaranteed,
      sharePct: round((item.guaranteed / acc.nonNullCount) * 100, 2),
    })),
  };
}

function isPrimaryKeyCandidate(
  acc: ColumnAccumulator,
  inferredType: ColumnSemanticType,
  distinctCount: number,
  uniquenessPct: number,
  totalRows: number,
): boolean {
  if (totalRows < 5 || acc.nullCount > 0) return false;
  const isUnique =
    (acc.cardinality.mode === "exact" && distinctCount === acc.nonNullCount) ||
    (acc.cardinality.mode === "hll" && uniquenessPct >= 99.0);
  if (!isUnique) return false;

  const hasIdToken = RE_KEY_ID_TOKEN.test(acc.name);
  if (inferredType === "id") return true;
  if (inferredType === "integer") {
    const isContiguousOneBased = acc.numeric.min === 1 && acc.numeric.max === totalRows;
    return isContiguousOneBased || hasIdToken;
  }
  return hasIdToken && inferredType !== "email" && inferredType !== "date" && inferredType !== "datetime";
}

function detectPartialPeriods(cohorts: DateYearCohort[]): Array<{
  year: string;
  count: number;
  activeDays: number;
  maxDate: string;
  rowsPerDay: number;
  fullYearAvgCount: number;
  fullYearAvgRate: number;
  rawDropPct: number;
  paceMatches: boolean;
}> {
  const fullYears = cohorts.filter((c) => c.activeDays >= 300 && c.count >= 10);
  if (fullYears.length === 0) return [];
  const avgCount = fullYears.reduce((s, c) => s + c.count, 0) / fullYears.length;
  const avgRate = fullYears.reduce((s, c) => s + c.rowsPerDay, 0) / fullYears.length;
  if (avgCount <= 0 || avgRate <= 0) return [];

  const lastYear = cohorts[cohorts.length - 1]?.year;
  const flagged = [];
  for (const c of cohorts) {
    if (c.activeDays >= 300 || c.count >= 0.8 * avgCount) continue;
    const paceMatches = Math.abs(c.rowsPerDay - avgRate) / avgRate <= 0.15;
    if (paceMatches || c.year === lastYear) {
      flagged.push({
        year: c.year,
        count: c.count,
        activeDays: c.activeDays,
        maxDate: c.maxDate,
        rowsPerDay: c.rowsPerDay,
        fullYearAvgCount: round(avgCount, 1),
        fullYearAvgRate: round(avgRate, 2),
        rawDropPct: round((1 - c.count / avgCount) * 100, 1),
        paceMatches,
      });
    }
  }
  return flagged;
}

function evaluateFindingsAndQuality(
  columns: ColumnProfile[],
  dialect: DialectInfo,
  summary: ParserSummary,
  crossDomain: { emailCol?: string; urlCol?: string; pairs: number; matches: number },
): { findings: ParserFinding[]; quality: QualityScoreBreakdown } {
  const findings: ParserFinding[] = [];

  if (summary.malformedRowCount > 0) {
    const n = summary.malformedRowCount;
    findings.push({
      severity: n >= Math.max(5, summary.rowCount * 0.01) ? "CRITICAL" : "WARN",
      code: "MALFORMED_ROWS",
      title: `${fmtInt(n)} ragged or malformed ${plural(n, "row")} recovered`,
      detail: `Rows with missing columns, extra columns, or bad quotes were padded or trimmed so the rest of the file still loaded. Open Preview to inspect them.`,
    });
  }

  if (summary.formulaRiskCells > 0) {
    const n = summary.formulaRiskCells;
    const affectedCols = columns.filter((c) => c.formulaRiskCount > 0).map((c) => c.name);
    findings.push({
      severity: "WARN",
      code: "CSV_FORMULA_INJECTION_RISK",
      title: `${fmtInt(n)} spreadsheet formula ${plural(n, "trigger")} found`,
      detail: `Values starting with =, +, -, or @ can run formulas if opened in Excel or Sheets. Found in ${affectedCols.slice(0, 4).join(", ")}${affectedCols.length > 4 ? " and others" : ""}.`,
      column: affectedCols[0],
    });
  }

  if (dialect.blankHeaders > 0 || dialect.duplicateHeaders > 0) {
    const parts: string[] = [];
    if (dialect.blankHeaders > 0) {
      parts.push(`${fmtInt(dialect.blankHeaders)} blank ${plural(dialect.blankHeaders, "header")}`);
    }
    if (dialect.duplicateHeaders > 0) {
      parts.push(`${fmtInt(dialect.duplicateHeaders)} duplicate ${plural(dialect.duplicateHeaders, "header")}`);
    }
    findings.push({
      severity: "WARN",
      code: "DUPLICATE_OR_BLANK_HEADERS",
      title: "Header names were cleaned up",
      detail: `Renamed ${parts.join(" and ")} so every column has a unique label.`,
    });
  }

  if (summary.embeddedDelimiterFields > 0) {
    const n = summary.embeddedDelimiterFields;
    const pct = summary.rowCount > 0 ? round((n / summary.rowCount) * 100, 1) : 0;
    const dLabel = dialect.delimiter === "\t" ? "tabs" : `'${dialect.delimiter}'`;
    findings.push({
      severity: "WARN",
      code: "QUOTED_DELIMITERS_PRESENT",
      title: `${fmtInt(n)} values contain quoted ${dLabel}`,
      detail: `About ${pct}% relative to row count. Basic string splitting breaks these rows, so use a proper quoted CSV reader downstream.`,
    });
  }

  if (summary.multilineFields > 0) {
    const n = summary.multilineFields;
    findings.push({
      severity: "WARN",
      code: "MULTILINE_QUOTED_FIELDS",
      title: `${fmtInt(n)} multiline quoted ${plural(n, "value")} kept intact`,
      detail: `Line-by-line reading would split ${n === 1 ? "this cell" : "these cells"} across multiple rows.`,
    });
  }

  if (dialect.bom !== "none") {
    findings.push({
      severity: "INFO",
      code: "BOM_STRIPPED",
      title: `Stripped ${dialect.bom.toUpperCase()} byte order mark`,
      detail: `Removed the invisible file prefix so the first column header stays clean.`,
    });
  }

  if (summary.whitespacePaddedCells > 0) {
    const n = summary.whitespacePaddedCells;
    const affected = columns.filter((c) => c.whitespacePaddedCount > 0).map((c) => c.name);
    findings.push({
      severity: "INFO",
      code: "WHITESPACE_PADDED_CELLS",
      title: `${fmtInt(n)} ${plural(n, "cell")} had extra leading or trailing spaces`,
      detail: `Trim values in ${affected.slice(0, 4).join(", ")}${affected.length > 4 ? " and others" : ""} before matching or grouping.`,
      column: affected[0],
    });
  }

  const highNullCols = columns.filter((c) => c.nullPct >= 20);
  if (summary.nullCells === 0 && summary.rowCount > 0) {
    findings.push({
      severity: "INFO",
      code: "COMPLETENESS_CLEAN",
      title: "No missing values",
      detail: `All ${fmtInt(summary.columnCount)} columns are filled across ${fmtInt(summary.rowCount)} ${plural(summary.rowCount, "row")}.`,
    });
  } else if (highNullCols.length > 0) {
    const list = highNullCols
      .slice(0, 4)
      .map((c) => `${c.name} (${c.nullPct}%)`)
      .join(", ");
    findings.push({
      severity: "WARN",
      code: "HIGH_NULL_COLUMNS",
      title: `${fmtInt(highNullCols.length)} sparse ${plural(highNullCols.length, "column")} (20%+ empty)`,
      detail: `Check ${list}${highNullCols.length > 4 ? " and others" : ""} before relying on them in filters or joins.`,
      column: highNullCols[0]?.name,
    });
  }

  let mixedTypeCount = 0;
  for (const col of columns) {
    if (
      col.nonNullCount >= 10 &&
      (col.inferredType === "integer" ||
        col.inferredType === "decimal" ||
        col.inferredType === "currency" ||
        col.inferredType === "date" ||
        col.inferredType === "email" ||
        col.inferredType === "url") &&
      col.typeConfidence < 0.99
    ) {
      mixedTypeCount++;
      findings.push({
        severity: "WARN",
        code: "MIXED_COLUMN_TYPES",
        title: `${col.name} mixes formats`,
        detail: `${round(col.typeConfidence * 100, 1)}% of ${fmtInt(col.nonNullCount)} populated rows look like ${col.inferredType} values.`,
        column: col.name,
      });
    }
  }

  const pkCols = columns.filter((c) => c.isPrimaryKeyCandidate);
  if (pkCols.length > 0) {
    const names = pkCols.map((c) => c.name).slice(0, 3).join(", ");
    const allExact = pkCols.every((c) => c.distinctMode === "exact");
    findings.push({
      severity: "INFO",
      code: "PRIMARY_KEY_CANDIDATES",
      title: `Unique key ${plural(pkCols.length, "candidate")}: ${names}`,
      detail: allExact
        ? `No blanks and 100% unique across all ${fmtInt(summary.rowCount)} rows.`
        : `No blanks and near-100% unique (estimated via HLL). Confirm with exact SQL before adding a unique constraint.`,
      column: pkCols[0]?.name,
    });
  }

  for (const col of columns) {
    const looksKey = col.inferredType === "email" || RE_KEY_ID_TOKEN.test(col.name);
    if (
      looksKey &&
      col.nonNullCount >= 10 &&
      col.distinctMode === "exact" &&
      col.distinctCount < col.nonNullCount
    ) {
      const dupRows = col.nonNullCount - col.distinctCount;
      const blankNote =
        col.nullCount > 0 ? ` and ${fmtInt(col.nullCount)} blank ${plural(col.nullCount, "row")}` : "";
      findings.push({
        severity: dupRows >= 100 ? "CRITICAL" : "WARN",
        code: "UNSAFE_KEY_DUPLICATES",
        title: `${col.name} has ${fmtInt(dupRows)} duplicate ${plural(dupRows, "value")}`,
        detail: `${fmtInt(col.distinctCount)} unique values across ${fmtInt(col.nonNullCount)} filled rows${blankNote}. Deduplicate before using it as a join key.`,
        column: col.name,
      });
    } else if (
      looksKey &&
      col.inferredType === "email" &&
      col.distinctMode === "hll" &&
      col.nonNullCount >= 1000
    ) {
      findings.push({
        severity: "INFO",
        code: "KEY_CARDINALITY_ESTIMATED",
        title: `${col.name} uniqueness is estimated, not exact`,
        detail: `Estimated ${fmtInt(col.distinctCount)} unique values out of ${fmtInt(col.nonNullCount)} rows (~0.8% HLL margin). Run an exact GROUP BY before treating email as unique.`,
        column: col.name,
      });
    }
  }

  for (const col of columns) {
    if (col.outlierCategories.length > 0) {
      const shown = col.outlierCategories.slice(0, 3);
      const top = shown
        .map((o) => `${o.value} (${fmtInt(o.count)}, +${o.zScore}σ)`)
        .join(", ");
      const verb = shown.length === 1 ? "sits" : "sit";
      findings.push({
        severity: "WARN",
        code: "CATEGORICAL_SKEW_OUTLIERS",
        title: `${col.name} has unusually frequent categories`,
        detail: `${top} ${verb} well above the column average. Check for collapsed labels or sampling bias.`,
        column: col.name,
      });
    }
  }

  if (
    crossDomain.emailCol &&
    crossDomain.urlCol &&
    crossDomain.pairs >= 100 &&
    crossDomain.matches / crossDomain.pairs < 0.01
  ) {
    const pct = round((crossDomain.matches / crossDomain.pairs) * 100, 3);
    findings.push({
      severity: "INFO",
      code: "INDEPENDENT_DOMAIN_COLUMNS",
      title: `${crossDomain.emailCol} and ${crossDomain.urlCol} domains rarely match`,
      detail: `Only ${fmtInt(crossDomain.matches)} of ${fmtInt(crossDomain.pairs)} rows (${pct}%) share the same domain. That pattern is common in generated test data or personal-email lists.`,
      column: crossDomain.emailCol,
    });
  }

  for (const col of columns) {
    if (!col.dates) continue;
    const partial = detectPartialPeriods(col.dates.yearlyCohorts);
    for (const c of partial) {
      findings.push({
        severity: "WARN",
        code: "RIGHT_CENSORED_PERIOD",
        title: `${c.year} looks like a partial year`,
        detail: c.paceMatches
          ? `${fmtInt(c.count)} rows look ${c.rawDropPct}% lower than the ${fmtNum(c.fullYearAvgCount)} full-year average only because data stops on ${c.maxDate} (${fmtInt(c.activeDays)} days). Daily pace (${c.rowsPerDay}/day) matches prior years (${c.fullYearAvgRate}/day).`
          : `${fmtInt(c.count)} rows cover ${fmtInt(c.activeDays)} days ending ${c.maxDate}, versus a ${fmtNum(c.fullYearAvgCount)} full-year average. Compare daily rates (${c.rowsPerDay}/day vs ${c.fullYearAvgRate}/day) rather than raw totals.`,
        column: col.name,
      });
    }
  }

  for (const col of columns) {
    if (
      col.numeric &&
      col.numeric.count >= 5 &&
      col.numeric.negatives >= 1 &&
      col.numeric.negatives / col.numeric.count <= 0.1
    ) {
      const n = col.numeric.negatives;
      findings.push({
        severity: "INFO",
        code: "NEGATIVE_VALUES_PRESENT",
        title: `${col.name} includes ${fmtInt(n)} negative ${plural(n, "value")}`,
        detail: `Minimum is ${fmtNum(col.numeric.min, 2)} while most values are positive. Confirm whether this represents a refund, adjustment, or data entry error.`,
        column: col.name,
      });
    }
  }

  const constantCols = columns.filter((c) => c.isConstant);
  if (constantCols.length > 0) {
    const n = constantCols.length;
    findings.push({
      severity: "INFO",
      code: "CONSTANT_COLUMN",
      title: `${fmtInt(n)} constant ${plural(n, "column")}`,
      detail: `${constantCols.map((c) => c.name).slice(0, 4).join(", ")} ${n === 1 ? "holds" : "hold"} the exact same value on every populated row.`,
      column: constantCols[0]?.name,
    });
  }

  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  const completeness = summary.totalCells > 0 ? round(summary.completenessPct, 1) : 100;
  const rowIntegrity =
    summary.rowCount > 0
      ? round(Math.max(0, 100 - (summary.malformedRowCount / summary.rowCount) * 100 * 5), 1)
      : 100;
  const headerHygiene = round(
    Math.max(0, 100 - (dialect.blankHeaders + dialect.duplicateHeaders) * 15),
    1,
  );
  const typeConsistency =
    summary.columnCount > 0
      ? round(Math.max(0, 100 - (mixedTypeCount / summary.columnCount) * 40), 1)
      : 100;
  const formulaSafety =
    summary.formulaRiskCells === 0
      ? 100
      : round(Math.max(0, 100 - Math.min(60, summary.formulaRiskCells * 10)), 1);

  const overall = round(
    completeness * 0.3 +
      rowIntegrity * 0.3 +
      headerHygiene * 0.1 +
      typeConsistency * 0.15 +
      formulaSafety * 0.15,
    1,
  );

  return {
    findings,
    quality: {
      overall,
      completeness,
      rowIntegrity,
      headerHygiene,
      typeConsistency,
      formulaSafety,
    },
  };
}

export class CsvProfiler {
  readonly headers: string[];
  readonly dialect: DialectInfo;
  private readonly cols: ColumnAccumulator[];
  private readonly preferEuCommaDecimal: boolean;

  private emailColIdx = -1;
  private urlColIdx = -1;
  private emailUrlPairs = 0;
  private emailUrlMatches = 0;

  rowCount = 0;
  quotedFieldCount = 0;
  embeddedDelimiterFields = 0;
  multilineFields = 0;
  malformedRowCount = 0;
  malformedRowsTruncated = false;
  formulaRiskCells = 0;
  maxRowBytes = 0;

  readonly previewRows: PreviewRow[] = [];
  readonly malformedRows: MalformedRow[] = [];

  constructor(headers: string[], originalHeaders: string[], dialect: DialectInfo) {
    this.headers = headers;
    this.dialect = dialect;
    this.preferEuCommaDecimal = dialect.delimiter === ";";
    this.cols = headers.map((name, idx) => new ColumnAccumulator(idx, name, originalHeaders[idx] ?? name));
  }

  private recordMalformed(rowNumber: number, reason: MalformedReason, actualCols: number, fields: string[]): void {
    this.malformedRowCount++;
    if (this.malformedRows.length >= MALFORMED_ROW_LIMIT) {
      this.malformedRowsTruncated = true;
      return;
    }
    const rawSnippet = fields.slice(0, 6).join(this.dialect.delimiter === "\t" ? " \\t " : ` ${this.dialect.delimiter} `);
    this.malformedRows.push({
      rowNumber,
      reason,
      expectedColumns: this.cols.length,
      actualColumns: actualCols,
      snippet: rawSnippet.length > 180 ? `${rawSnippet.slice(0, 177)}...` : rawSnippet,
    });
  }

  ingestBatch(rows: ParsedRow[]): void {
    const expected = this.cols.length;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      this.rowCount++;
      const rowNumber = this.rowCount;
      this.quotedFieldCount += row.quotedFieldCount;
      this.embeddedDelimiterFields += row.embeddedDelimiterIndices.length;
      this.multilineFields += row.multilineIndices.length;
      if (row.byteLength > this.maxRowBytes) this.maxRowBytes = row.byteLength;

      const actual = row.fields.length;
      if (row.unclosedQuoteError) {
        this.recordMalformed(rowNumber, "unclosed_quote", actual, row.fields);
      } else if (row.bareQuoteError) {
        this.recordMalformed(rowNumber, "bare_quote", actual, row.fields);
      } else if (actual < expected) {
        this.recordMalformed(rowNumber, "too_few_columns", actual, row.fields);
      } else if (actual > expected) {
        this.recordMalformed(rowNumber, "too_many_columns", actual, row.fields);
      }

      const delimSet =
        row.embeddedDelimiterIndices.length > 0 ? new Set(row.embeddedDelimiterIndices) : null;
      const multiSet = row.multilineIndices.length > 0 ? new Set(row.multilineIndices) : null;
      const formulaRiskIndices: number[] = [];

      const capturePreview = this.previewRows.length < PREVIEW_ROW_LIMIT;
      const previewValues = capturePreview ? new Array<string>(expected) : null;

      for (let c = 0; c < expected; c++) {
        const val = c < actual ? row.fields[c]! : "";
        const risk = this.cols[c]!.addCell(
          val,
          delimSet ? delimSet.has(c) : false,
          multiSet ? multiSet.has(c) : false,
          this.preferEuCommaDecimal,
        );
        if (risk) {
          this.formulaRiskCells++;
          if (capturePreview) formulaRiskIndices.push(c);
        }
        if (previewValues) {
          previewValues[c] = val.length > 240 ? `${val.slice(0, 237)}...` : val;
        }
        if (this.emailColIdx === -1 && val.includes("@") && RE_EMAIL.test(val.trim())) {
          this.emailColIdx = c;
        } else if (
          this.urlColIdx === -1 &&
          val.length >= 10 &&
          RE_URL.test(val.trim())
        ) {
          this.urlColIdx = c;
        }
      }

      if (this.emailColIdx !== -1 && this.urlColIdx !== -1 && this.emailColIdx < actual && this.urlColIdx < actual) {
        const em = row.fields[this.emailColIdx]!.trim();
        const url = row.fields[this.urlColIdx]!.trim();
        if (em && url) {
          const dom = extractEmailDomain(em);
          if (dom) {
            this.emailUrlPairs++;
            const { bareHost } = parseUrlParts(url);
            if (dom === bareHost) this.emailUrlMatches++;
          }
        }
      }

      if (previewValues) {
        this.previewRows.push({
          rowNumber,
          values: previewValues,
          embeddedDelimiterIndices: row.embeddedDelimiterIndices.filter((i) => i < expected),
          multilineIndices: row.multilineIndices.filter((i) => i < expected),
          formulaRiskIndices,
        });
      }
    }
  }

  finalize(
    timingsWithoutRules: Omit<TimingBreakdown, "rulesMs" | "insightMs" | "totalMs" | "rowsPerSecTotal" | "mbPerSecTotal">,
    fileMeta: { fileName: string; fileBytes: number; bytesRead: number; decompressedBytes: number },
    pipelineStartMs: number,
  ): ParserInsightReport {
    const rulesStarted = performance.now();

    let nullCells = 0;
    let whitespacePaddedCells = 0;

    const columns: ColumnProfile[] = this.cols.map((acc) => {
      nullCells += acc.nullCount;
      whitespacePaddedCells += acc.whitespacePaddedCount;

      const distinctCount = acc.cardinality.estimate();
      const uniquenessPct = acc.nonNullCount > 0 ? round((distinctCount / acc.nonNullCount) * 100, 2) : 0;
      const nullPct = this.rowCount > 0 ? round((acc.nullCount / this.rowCount) * 100, 2) : 0;
      const { inferredType, typeConfidence, typeBreakdown } = resolveSemanticType(acc, this.rowCount);
      const { topValues, topValuesMode } = buildTopValues(acc);

      const numeric =
        acc.numeric.count > 0 &&
        (inferredType === "integer" || inferredType === "decimal" || inferredType === "currency")
          ? {
              count: acc.numeric.count,
              min: round(acc.numeric.min, 4),
              max: round(acc.numeric.max, 4),
              mean: round(acc.numeric.mean, 4),
              stddev: round(acc.numeric.stddev(), 4),
              sum: round(acc.numeric.sum, 4),
              zeros: acc.numeric.zeros,
              negatives: acc.numeric.negatives,
            }
          : null;

      const dates = buildDateStats(acc);
      const urlStats = buildUrlStats(acc, inferredType);
      const phoneStats = buildPhoneStats(acc, inferredType);
      const isConstant = acc.nonNullCount > 1 && distinctCount === 1;
      const pkCandidate = isPrimaryKeyCandidate(
        acc,
        inferredType,
        distinctCount,
        uniquenessPct,
        this.rowCount,
      );

      const outlierCategories =
        inferredType === "categorical" || inferredType === "text"
          ? detectColumnOutliers(acc)
          : [];

      return {
        index: acc.index,
        name: acc.name,
        originalName: acc.originalName,
        inferredType,
        typeConfidence,
        typeBreakdown,
        nonNullCount: acc.nonNullCount,
        nullCount: acc.nullCount,
        nullPct,
        distinctCount,
        distinctMode: acc.cardinality.mode,
        uniquenessPct,
        minLength: acc.nonNullCount > 0 ? acc.minLength : 0,
        maxLength: acc.nonNullCount > 0 ? acc.maxLength : 0,
        avgLength: acc.nonNullCount > 0 ? round(acc.sumLength / acc.nonNullCount, 1) : 0,
        whitespacePaddedCount: acc.whitespacePaddedCount,
        embeddedDelimiterCount: acc.embeddedDelimiterCount,
        multilineCount: acc.multilineCount,
        formulaRiskCount: acc.formulaRiskCount,
        numeric,
        dates,
        urlStats,
        phoneStats,
        topValuesMode,
        topValues,
        sampleValues: acc.sampleValues,
        outlierCategories,
        isConstant,
        isPrimaryKeyCandidate: pkCandidate,
      };
    });

    const totalCells = this.rowCount * this.cols.length;
    const completenessPct = totalCells > 0 ? round(((totalCells - nullCells) / totalCells) * 100, 2) : 100;

    const summary: ParserSummary = {
      fileName: fileMeta.fileName,
      fileBytes: fileMeta.fileBytes,
      bytesRead: fileMeta.bytesRead,
      decompressedBytes: fileMeta.decompressedBytes,
      rowCount: this.rowCount,
      columnCount: this.cols.length,
      totalCells,
      nullCells,
      completenessPct,
      quotedFieldCount: this.quotedFieldCount,
      embeddedDelimiterFields: this.embeddedDelimiterFields,
      multilineFields: this.multilineFields,
      malformedRowCount: this.malformedRowCount,
      malformedRowsTruncated: this.malformedRowsTruncated,
      formulaRiskCells: this.formulaRiskCells,
      whitespacePaddedCells,
      maxRowBytes: this.maxRowBytes,
    };

    const emailCol =
      this.emailColIdx >= 0 && columns[this.emailColIdx]?.inferredType === "email"
        ? columns[this.emailColIdx]!.name
        : undefined;
    const urlCol =
      this.urlColIdx >= 0 && columns[this.urlColIdx]?.inferredType === "url"
        ? columns[this.urlColIdx]!.name
        : undefined;

    const { findings, quality } = evaluateFindingsAndQuality(columns, this.dialect, summary, {
      emailCol,
      urlCol,
      pairs: this.emailUrlPairs,
      matches: this.emailUrlMatches,
    });
    const rulesMs = round(performance.now() - rulesStarted, 2);
    const insightMs = round(timingsWithoutRules.profileMs + rulesMs, 2);
    const totalMs = round(performance.now() - pipelineStartMs, 2);
    const effectiveBytes = Math.max(fileMeta.bytesRead, fileMeta.decompressedBytes);
    const rowsPerSecTotal = totalMs > 0 ? Math.round((this.rowCount / totalMs) * 1000) : 0;
    const mbPerSecTotal = totalMs > 0 ? round(effectiveBytes / 1_048_576 / (totalMs / 1000), 2) : 0;

    return {
      generatedAt: new Date().toISOString(),
      dialect: this.dialect,
      summary,
      timings: {
        ...timingsWithoutRules,
        rulesMs,
        insightMs,
        totalMs,
        rowsPerSecTotal,
        mbPerSecTotal,
      },
      quality,
      findings,
      columns,
      headers: this.headers,
      previewRows: this.previewRows,
      malformedRows: this.malformedRows,
    };
  }
}
