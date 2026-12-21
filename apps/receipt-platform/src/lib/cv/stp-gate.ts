import type { ExtractionProvenance } from "../ports";
import { reconcileReceipt, type ReconciliationResult } from "./reconcile";
import { reviewReceiptExtraction, type ReceiptReviewReport, type ReviewableExtraction } from "./reviewer";

export type StpBlockReason =
  | "reconciliation_not_verified"
  | "ambiguous_equation"
  | "reviewer_attention_required"
  | "non_unique_total"
  | "items_pruned_by_solver"
  | "subtotal_reclassified"
  | "date_not_explicit"
  | "retry_pass_merged"
  | "summary_only_receipt"
  | "uncalibrated_ocr_engine"
  | "low_field_box_confidence"
  /** Set by the food gate (receipts/service.ts): ambiguous document type such as a hotel bill or transfer proof. */
  | "food_not_confirmed";

export interface StpGateOptions {
  minBoxConfidence?: number;
  minMeanConfidence?: number;
  rawOcrText?: string | null;
  cleansingMode?: string;
  meanOcrConfidence?: number;
  humanVerified?: boolean;
  now?: Date;
  timeZone?: string;
}

export interface StpGateResult {
  approved: boolean;
  status: "verified" | "needs_review";
  structural_eligible: boolean;
  gate_confidence: number | null;
  block_reasons: StpBlockReason[];
  reconciliation: ReconciliationResult;
  review: ReceiptReviewReport;
}

export const DEFAULT_STP_MIN_BOX_CONFIDENCE = 0.85;
export const DEFAULT_STP_MIN_MEAN_CONFIDENCE = 0.88;

const AMBIGUOUS_EQUATION_ISSUE_PREFIXES = [
  "Tax-inclusive accounting inferred",
  "Zero-priced itemized bundle matched",
  "Double-subtotal tax convention matched",
] as const;

export function evaluateAutoVerifyGate(
  extraction: ReviewableExtraction,
  provenance?: ExtractionProvenance | null,
  opts?: StpGateOptions,
): StpGateResult {
  const minBoxConfidence = opts?.minBoxConfidence ?? DEFAULT_STP_MIN_BOX_CONFIDENCE;
  const minMeanConfidence = opts?.minMeanConfidence ?? DEFAULT_STP_MIN_MEAN_CONFIDENCE;
  const effectiveMeanConf = opts?.meanOcrConfidence ?? provenance?.mean_ocr_confidence ?? undefined;
  const hasExplicitDate = provenance
    ? provenance.date_source === "explicit_full"
    : !/Date missing|Year inferred/i.test(extraction.extraction_notes ?? "");
  const isLocalOcr = provenance
    ? provenance.source_kind === "rapid_ocr" || provenance.source_kind === "tesseract_ocr"
    : Boolean(
        extraction.extraction_notes?.includes("Tesseract") ||
          extraction.extraction_notes?.includes("RapidOCR"),
      );

  const plausibilityOpts = {
    hasExplicitDate: isLocalOcr ? hasExplicitDate : undefined,
    meanOcrConfidence: effectiveMeanConf,
  };

  const reconciliation = reconcileReceipt(extraction, opts?.now, opts?.timeZone, plausibilityOpts);
  const review = reviewReceiptExtraction(extraction, {
    rawOcrText: opts?.rawOcrText ?? null,
    meanOcrConfidence: effectiveMeanConf,
    cleansingMode: opts?.cleansingMode,
    hasExplicitDate: isLocalOcr ? hasExplicitDate : undefined,
    humanVerified: opts?.humanVerified,
    now: opts?.now,
    timeZone: opts?.timeZone,
  });

  const structuralReasons: StpBlockReason[] = [];
  const confidenceReasons: StpBlockReason[] = [];

  const isAmbiguousEq =
    reconciliation.inferred_tax_inclusive ||
    reconciliation.matched_equation === 5 ||
    reconciliation.matched_equation === 6 ||
    ((reconciliation.matched_equation === 2 || reconciliation.matched_equation === 4) &&
      extraction.tax_amount > 0 &&
      !(provenance ? provenance.tax_inclusive_explicit : extraction.tax_inclusive));

  const nonAmbiguousIssues = reconciliation.issues.filter(
    (msg) =>
      !msg.startsWith("Minor IDR rounding variance") &&
      !AMBIGUOUS_EQUATION_ISSUE_PREFIXES.some((prefix) => msg.startsWith(prefix)),
  );

  if (!reconciliation.arithmetic_verified || nonAmbiguousIssues.length > 0) {
    structuralReasons.push("reconciliation_not_verified");
  }
  if (isAmbiguousEq) {
    structuralReasons.push("ambiguous_equation");
  }

  if (
    review.needs_attention ||
    review.checks.some((c) => c.status !== "pass") ||
    review.orphaned_priced_lines.length > 0 ||
    Boolean(review.canceled_banner)
  ) {
    structuralReasons.push("reviewer_attention_required");
  }

  let gateConfidence: number | null = extraction.overall_confidence;

  if (provenance) {
    if (provenance.total_source !== "unique_explicit") {
      structuralReasons.push("non_unique_total");
    }
    if (provenance.pruned_outliers_count > 0) {
      structuralReasons.push("items_pruned_by_solver");
    }
    if (provenance.subtotal_source === "reclassified_running_sum") {
      structuralReasons.push("subtotal_reclassified");
    }
    if (provenance.date_source !== "explicit_full") {
      structuralReasons.push("date_not_explicit");
    }
    if (provenance.used_retry_merge) {
      structuralReasons.push("retry_pass_merged");
    }
    if (provenance.is_summary_only) {
      structuralReasons.push("summary_only_receipt");
    }

    if (provenance.source_kind === "tesseract_ocr") {
      structuralReasons.push("uncalibrated_ocr_engine");
      gateConfidence = null;
    } else if (provenance.source_kind === "rapid_ocr") {
      const boxConf = provenance.min_critical_box_confidence;
      const meanConf = provenance.mean_ocr_confidence ?? effectiveMeanConf ?? null;
      gateConfidence =
        boxConf !== null && meanConf !== null
          ? Math.round(Math.min(boxConf, meanConf) * 1000) / 1000
          : null;
      if (
        boxConf === null ||
        boxConf < minBoxConfidence ||
        meanConf === null ||
        meanConf < minMeanConfidence
      ) {
        confidenceReasons.push("low_field_box_confidence");
      }
    }
  } else {
    if (extraction.overall_confidence < 0.85) {
      confidenceReasons.push("low_field_box_confidence");
    }
    if (
      reconciliation.recommended_status !== "verified" &&
      !isAmbiguousEq &&
      !structuralReasons.includes("reconciliation_not_verified") &&
      !confidenceReasons.includes("low_field_box_confidence")
    ) {
      structuralReasons.push("reconciliation_not_verified");
    }
  }

  const blockReasons = [...new Set<StpBlockReason>([...structuralReasons, ...confidenceReasons])];
  const approved = blockReasons.length === 0;

  return {
    approved,
    status: approved ? "verified" : "needs_review",
    structural_eligible: structuralReasons.length === 0,
    gate_confidence: gateConfidence,
    block_reasons: blockReasons,
    reconciliation,
    review,
  };
}
