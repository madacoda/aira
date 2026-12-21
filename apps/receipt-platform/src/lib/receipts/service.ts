import { randomUUID } from "node:crypto";
import type {
  ActorContext,
  AuditLogPort,
  ClockPort,
  EmbeddingPort,
  ExtractionProvenance,
  FoodGateDecision,
  JobQueuePort,
  ReceiptExtraction,
  ReceiptMutationPort,
  ReceiptQueryPort,
  ReceiptRecord,
  ReceiptWithItems,
  RejectionSamplePort,
  StoragePort,
  VisionExtractorPort,
} from "../ports";
import { buildReceiptAuditSnapshot, safeRecordAudit } from "../audit/service";
import { classifyReceipt, rejectionMessage, type FoodClassification } from "../cv/food-evidence";
import { maskReceiptText } from "../cv/redact";
import { canDeleteOwnedResource } from "../auth/guard";
import { validateReceiptBuffer, validateReceiptMediaDeep } from "../cv/magic-bytes";
import { generateReceiptThumbnail, preprocessReceiptBuffer } from "../cv/preprocess";
import { reconcileReceipt } from "../cv/reconcile";
import { buildItemSearchText, VerificationPatchSchema } from "../cv/schema";
import { evaluateAutoVerifyGate, type StpBlockReason } from "../cv/stp-gate";
import { getLocalParts, localDateTimeToUtcIso, sanitizeTimezone } from "../dates/resolve";
import { ReceiptQuotaExceededError } from "../db/hardening-repository";
import { computeReceiptInsight, DEFAULT_INSIGHT_RULES, type InsightRule } from "../insights/rules";
import { logger } from "../logger";

export interface UploadOutcome {
  kind: "accepted" | "duplicate" | "invalid" | "quota_exceeded" | "rate_limited";
  status: 202 | 409 | 400 | 413 | 415 | 422 | 429 | 507;
  receipt?: ReceiptRecord;
  job_id?: string;
  existing_receipt_id?: string;
  error?: string;
}

export type DeleteReceiptOutcome =
  | { kind: "deleted"; receipt: ReceiptWithItems }
  | { kind: "not_found" }
  | { kind: "forbidden"; receipt: ReceiptWithItems };

export interface ReceiptServiceDeps {
  queries: ReceiptQueryPort;
  mutations: ReceiptMutationPort;
  jobs: JobQueuePort;
  storage: StoragePort;
  extractor: VisionExtractorPort;
  embedder: EmbeddingPort;
  clock: ClockPort;
  auditLogs?: AuditLogPort;
  maxReceiptsTotal?: number;
  maxUploadsPerHour?: number;
  insightRules?: readonly InsightRule[];
  onEnqueued?: () => void;
  /** Rollout switch for the food gate (default "enforce"). */
  foodGateMode?: FoodGateMode;
  /** Learning-loop store; omit to keep no rejection samples. */
  rejectionSamples?: RejectionSamplePort;
}

export type FoodGateMode = "shadow" | "review" | "enforce";

function toFoodGateDecision(cls: FoodClassification): FoodGateDecision {
  return {
    tier: cls.tier,
    doc_type: cls.docType,
    reasons: cls.reasons,
    version: cls.version,
    non_food_amount: cls.nonFoodAmount,
  };
}

export function shouldUseSidecarRawFastPath(extractorName: string, mimeType: string): boolean {
  return (
    (extractorName === "rapid_ocr" || extractorName === "rapid_ocr->local_ocr") &&
    mimeType !== "application/pdf" &&
    mimeType !== "image/heic"
  );
}

export class ReceiptDomainService {
  constructor(private readonly deps: ReceiptServiceDeps) {}

  async intakeUpload(
    userId: string,
    rawBuffer: Buffer,
    timezoneInput?: string | null,
    opts?: { actor?: ActorContext },
  ): Promise<UploadOutcome> {
    const valid = validateReceiptBuffer(rawBuffer);
    if (!valid.ok) {
      return { kind: "invalid", status: valid.status, error: valid.error };
    }

    const mediaCheck = await validateReceiptMediaDeep(rawBuffer, valid.mime);
    if (!mediaCheck.ok) {
      return { kind: "invalid", status: mediaCheck.status, error: mediaCheck.error };
    }

    const existing = await this.deps.queries.findBySha256(userId, valid.sha256);
    if (existing) {
      return {
        kind: "duplicate",
        status: 409,
        existing_receipt_id: existing.id,
        error: "Duplicate receipt already uploaded.",
      };
    }

    const actorId = opts?.actor?.id ?? null;
    if (this.deps.auditLogs && actorId && this.deps.maxUploadsPerHour && this.deps.maxUploadsPerHour > 0) {
      const recentUploads = await this.deps.auditLogs.countRecentActorActions(
        actorId,
        "receipt.created",
        60,
      );
      if (recentUploads >= this.deps.maxUploadsPerHour) {
        return {
          kind: "rate_limited",
          status: 429,
          error: `Upload rate limit exceeded (${this.deps.maxUploadsPerHour} receipts per hour). Please wait before uploading more.`,
        };
      }
    }

    const tz = sanitizeTimezone(timezoneInput);
    const localDate = getLocalParts(this.deps.clock.now(), tz).date;
    const objectKey = `receipts/${userId}/${randomUUID()}.${valid.ext}`;

    await this.deps.storage.put(objectKey, rawBuffer);

    try {
      const { receipt, job } = await this.deps.mutations.createPendingReceiptWithJob({
        user_id: userId,
        uploaded_by_user_id: actorId,
        max_receipts_total: this.deps.maxReceiptsTotal,
        merchant_name: "Processing receipt...",
        purchase_local_date: localDate,
        receipt_timezone: tz,
        currency: "USD",
        file_object_key: objectKey,
        file_mime_type: valid.mime,
        file_size_bytes: valid.sizeBytes,
        file_sha256: valid.sha256,
      });
      this.deps.onEnqueued?.();
      return { kind: "accepted", status: 202, receipt, job_id: job.id };
    } catch (err) {
      await this.deps.storage.delete(objectKey).catch(() => undefined);
      if (err instanceof ReceiptQuotaExceededError) {
        return { kind: "quota_exceeded", status: 507, error: err.message };
      }
      // Handle race condition where two identical uploads arrive simultaneously
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === "23505") {
        const dup = await this.deps.queries.findBySha256(userId, valid.sha256);
        return {
          kind: "duplicate",
          status: 409,
          existing_receipt_id: dup?.id,
          error: "Duplicate receipt already uploaded.",
        };
      }
      throw err;
    }
  }

  private async safeEmbedItems(
    merchantName: string,
    items: ReceiptExtraction["items"],
  ): Promise<Array<{ model: string; vector: number[] } | null>> {
    if (items.length === 0) return [];
    try {
      const texts = items.map((item) => buildItemSearchText(merchantName, item));
      const vectors = await this.deps.embedder.embed(texts);
      return vectors.map((vector) => ({ model: this.deps.embedder.modelName, vector }));
    } catch (err) {
      logger.warn("Embedding generation failed during ingestion; saving items for lexical fallback", {
        model: this.deps.embedder.modelName,
        error: err instanceof Error ? err.message : String(err),
      });
      return items.map(() => null);
    }
  }

  async processReceiptJob(receiptId: string, userId: string): Promise<ReceiptWithItems | null> {
    const receipt = await this.deps.queries.getReceiptDetail(userId, receiptId);
    if (!receipt) {
      throw new Error(`Receipt ${receiptId} not found for job processing.`);
    }

    await this.deps.mutations.markReceiptProcessing(receipt.id);
    const t0 = Date.now();
    const rawBuffer = await this.deps.storage.get(receipt.file_object_key);

    // RapidOCR sidecar performs adaptive OpenCV cleansing directly on decoded JPEG/PNG/WebP bytes;
    // PDFs and HEIC images must be rasterized/decoded to PNG first because cv2.imdecode rejects them.
    const isPdf = receipt.file_mime_type === "application/pdf";
    const isHeic = receipt.file_mime_type === "image/heic";
    const useSidecarRawFastPath = shouldUseSidecarRawFastPath(this.deps.extractor.name, receipt.file_mime_type);
    const origImgBuf = isPdf || isHeic ? undefined : rawBuffer;
    let thumbnailKey: string | null = null;
    let pass1Pages: Array<{ buffer: Buffer; mimeType: string }>;
    let pass1RawPdf: Buffer | undefined;
    let pass1IsDigital: boolean | undefined;
    let pass1WasInverted: boolean | undefined;

    if (useSidecarRawFastPath) {
      const thumbBuf = await generateReceiptThumbnail(rawBuffer, receipt.file_mime_type);
      if (thumbBuf) {
        thumbnailKey = `thumbs/${userId}/${receipt.id}.webp`;
        await this.deps.storage.put(thumbnailKey, thumbBuf);
      }
      pass1Pages = [{ buffer: rawBuffer, mimeType: receipt.file_mime_type }];
    } else {
      // Pass 1: RGB preprocessing preserves promo colors/strikethroughs
      const pass1 = await preprocessReceiptBuffer(rawBuffer, receipt.file_mime_type, { contrastEnhance: false });
      if (pass1.thumbnailBuffer) {
        thumbnailKey = `thumbs/${userId}/${receipt.id}.webp`;
        await this.deps.storage.put(thumbnailKey, pass1.thumbnailBuffer);
      }
      pass1Pages = pass1.pages;
      pass1RawPdf = pass1.rawPdfBuffer;
      pass1IsDigital = pass1.isDigitalScreenshot;
      pass1WasInverted = pass1.wasInverted;
    }

    let vision = await this.deps.extractor.extract({
      pages: pass1Pages,
      originalImageBuffer: origImgBuf,
      rawPdfBuffer: pass1RawPdf,
      defaultTimezone: receipt.receipt_timezone,
      isDigitalScreenshot: pass1IsDigital,
      wasInverted: pass1WasInverted,
    });

    const pass1Recon = vision.extraction.is_food_receipt
      ? reconcileReceipt(vision.extraction, this.deps.clock.now(), receipt.receipt_timezone, {
          meanOcrConfidence:
            typeof vision.audit?.mean_ocr_confidence === "number" ? vision.audit.mean_ocr_confidence : undefined,
        })
      : null;

    let usedRetryMerge = false;

    // Retry once with mild grayscale contrast enhancement only if pass 1 rejected, low confidence, or math failed
    if (
      pass1Pages.length > 0 &&
      (!vision.extraction.is_food_receipt ||
        vision.extraction.overall_confidence < 0.75 ||
        !pass1Recon?.arithmetic_verified)
    ) {
      const retryVision = useSidecarRawFastPath
        ? await this.deps.extractor.extract({
            pages: pass1Pages,
            originalImageBuffer: origImgBuf,
            defaultTimezone: receipt.receipt_timezone,
            contrastRetry: true,
          })
        : await (async () => {
            const pass2 = await preprocessReceiptBuffer(rawBuffer, receipt.file_mime_type, { contrastEnhance: true });
            return this.deps.extractor.extract({
              pages: pass2.pages,
              originalImageBuffer: origImgBuf,
              defaultTimezone: receipt.receipt_timezone,
              contrastRetry: true,
              isDigitalScreenshot: pass2.isDigitalScreenshot,
              wasInverted: pass2.wasInverted,
            });
          })();
      const retryRecon = retryVision.extraction.is_food_receipt
        ? reconcileReceipt(retryVision.extraction, this.deps.clock.now(), receipt.receipt_timezone, {
            meanOcrConfidence:
              typeof retryVision.audit?.mean_ocr_confidence === "number"
                ? retryVision.audit.mean_ocr_confidence
                : undefined,
          })
        : null;

      const scorePass = (ext: ReceiptExtraction, recon: ReturnType<typeof reconcileReceipt> | null): number => {
        if (!ext.is_food_receipt) return 0;
        let s = 10;
        if (recon?.arithmetic_verified) s += 50;
        if (ext.items.length > 0 && !/order$/i.test(ext.items[0]!.raw_name)) s += 15 + Math.min(ext.items.length * 2, 12);
        else if (ext.items.length > 0) s += 4;
        if (ext.total_amount > 0) s += 10;
        if (ext.merchant_name.trim().length >= 3) s += 5;
        if (ext.purchase_local_time) s += 4;
        s += Math.round(ext.overall_confidence * 10);
        return s;
      };

      const pass1Score = scorePass(vision.extraction, pass1Recon);
      const pass2Score = scorePass(retryVision.extraction, retryRecon);

      if (pass2Score > pass1Score) {
        usedRetryMerge = true;
        const donor = vision.extraction;
        const winner = retryVision.extraction;
        const today = getLocalParts(this.deps.clock.now(), receipt.receipt_timezone).date;
        const mergedExtraction: ReceiptExtraction =
          donor.is_food_receipt && winner.is_food_receipt
            ? {
                ...winner,
                purchase_local_date:
                  winner.purchase_local_date === today && donor.purchase_local_date !== today
                    ? donor.purchase_local_date
                    : winner.purchase_local_date,
                purchase_local_time: winner.purchase_local_time ?? donor.purchase_local_time,
                currency: winner.currency === "USD" && donor.currency !== "USD" ? donor.currency : winner.currency,
                payment_method: winner.payment_method ?? donor.payment_method,
                tax_inclusive: Boolean(winner.tax_inclusive || donor.tax_inclusive),
              }
            : winner;
        vision = { ...retryVision, extraction: mergedExtraction };
      }
    }

    const ext: ReceiptExtraction = {
      ...vision.extraction,
      merchant_name: vision.extraction.merchant_name.trim(),
    };
    const mode = this.deps.foodGateMode ?? "enforce";
    if (!ext.is_food_receipt) {
      // The parser found no receipt. If the text is clearly a non-food bill, it is a content reject (image deleted);
      // otherwise it is unreadable and the image is kept so the user can retry.
      const textOnly = classifyReceipt({ merchant_name: "", items: [], rawText: vision.rawOcrText ?? null });
      if (mode === "enforce" && textOnly.tier === "not_food") {
        await this.rejectNonFood(receipt, textOnly, vision.provider, vision.rawOcrText ?? null, thumbnailKey);
        return null;
      }
      const reason = ext.rejection_reason || "Uploaded image is not a readable food receipt.";
      await this.deps.mutations.markReceiptFailed(receipt.id, reason);
      await safeRecordAudit(this.deps.auditLogs, {
        request_id: randomUUID(),
        actor_id: null,
        actor_email: "system@aira.local",
        actor_name: "OCR Worker",
        action: "receipt.processed",
        resource_type: "receipt",
        resource_id: receipt.id,
        after_json: { status: "failed", cv_provider: vision.provider, reason },
      });
      logger.info("Rejected unreadable receipt", {
        receipt_id: receipt.id,
        cv_provider: vision.provider,
        reason,
      });
      return null;
    }

    // Food gate: one decision for every extractor (local OCR or vision model), so neither alone can verify non-food.
    const foodGate = classifyReceipt({ ...ext, doc_type: ext.doc_type ?? null, rawText: vision.rawOcrText ?? null });
    logger.info("food_gate.decision", {
      receipt_id: receipt.id,
      tier: foodGate.tier,
      doc_type: foodGate.docType,
      reasons: foodGate.reasons,
      classifier_version: foodGate.version,
      cv_provider: vision.provider,
      mode,
    });
    if (foodGate.tier === "not_food" && mode === "enforce") {
      await this.rejectNonFood(receipt, foodGate, vision.provider, vision.rawOcrText ?? null, thumbnailKey);
      return null;
    }
    // Known non-food lines stay on the receipt but are tagged, so item and category totals skip them.
    ext.items = ext.items.map((item, idx) => (foodGate.itemIsFood[idx] === false ? { ...item, category: "non_food" } : item));
    const foodNotConfirmed = mode !== "shadow" && (foodGate.needsReview || foodGate.tier === "not_food");

    const hasExplicitDate = !/Date missing|Year inferred/i.test(ext.extraction_notes ?? "");
    const meanOcrConfidence =
      typeof vision.audit?.mean_ocr_confidence === "number" ? vision.audit.mean_ocr_confidence : undefined;
    const cleansingObj =
      vision.audit?.cleansing && typeof vision.audit.cleansing === "object"
        ? (vision.audit.cleansing as Record<string, unknown>)
        : null;
    const cleansingMode = typeof cleansingObj?.mode === "string" ? cleansingObj.mode : undefined;
    const effectiveProvenance: ExtractionProvenance | undefined = vision.provenance
      ? {
          ...vision.provenance,
          used_retry_merge: vision.provenance.used_retry_merge || usedRetryMerge,
        }
      : usedRetryMerge
        ? {
            source_kind:
              vision.provider === "rapid_ocr"
                ? "rapid_ocr"
                : vision.provider === "local_ocr"
                  ? "tesseract_ocr"
                  : "unknown",
            total_source: "unique_explicit",
            distinct_total_candidates: 1,
            subtotal_source: "explicit",
            date_source: hasExplicitDate ? "explicit_full" : "fallback_today",
            pruned_outliers_count: 0,
            pruned_outliers: [],
            tax_inclusive_explicit: Boolean(ext.tax_inclusive),
            is_summary_only: false,
            used_retry_merge: true,
            mean_ocr_confidence: meanOcrConfidence ?? null,
            min_critical_box_confidence: null,
          }
        : undefined;

    const stp = evaluateAutoVerifyGate(ext, effectiveProvenance, {
      rawOcrText: vision.rawOcrText ?? null,
      meanOcrConfidence,
      cleansingMode,
      now: this.deps.clock.now(),
      timeZone: receipt.receipt_timezone,
    });
    const { reconciliation, review } = stp;
    const finalStatus = foodNotConfirmed ? "needs_review" : stp.status;
    const blockReasons = foodNotConfirmed ? [...stp.block_reasons, "food_not_confirmed" satisfies StpBlockReason] : stp.block_reasons;

    const baseline = await this.deps.queries.getTrailingSpendBaseline(userId, ext.currency, ext.purchase_local_date, 30);
    const insight = computeReceiptInsight(
      { receipt: ext, trailing30dTotals: baseline },
      this.deps.insightRules ?? DEFAULT_INSIGHT_RULES,
    );
    const embeddings = await this.safeEmbedItems(ext.merchant_name, ext.items);
    const purchasedAt = localDateTimeToUtcIso(ext.purchase_local_date, ext.purchase_local_time, receipt.receipt_timezone);
    const rawAuditPayload = {
      ...ext,
      _audit: {
        raw_ocr_text: vision.rawOcrText ?? null,
        ...(vision.audit ?? {}),
        reconciliation_issues: reconciliation.issues,
        review,
        provenance: effectiveProvenance ?? null,
        food_gate: { tier: foodGate.tier, doc_type: foodGate.docType, reasons: foodGate.reasons, version: foodGate.version, mode },
        stp_gate: {
          approved: stp.approved && !foodNotConfirmed,
          structural_eligible: stp.structural_eligible,
          gate_confidence: stp.gate_confidence,
          block_reasons: blockReasons,
          matched_equation: reconciliation.matched_equation,
          inferred_tax_inclusive: reconciliation.inferred_tax_inclusive,
        },
      },
    };

    const saved = await this.deps.mutations.saveExtractionResult({
      receipt_id: receipt.id,
      user_id: userId,
      extraction: ext,
      receipt_timezone: receipt.receipt_timezone,
      purchased_at: purchasedAt,
      thumbnail_key: thumbnailKey,
      cv_provider: vision.provider,
      cv_model: vision.model,
      arithmetic_verified: reconciliation.arithmetic_verified,
      status: finalStatus,
      raw_extraction_json: rawAuditPayload,
      insight,
      embeddings,
      food_gate: toFoodGateDecision(foodGate),
    });

    await safeRecordAudit(this.deps.auditLogs, {
      request_id: randomUUID(),
      actor_id: null,
      actor_email: "system@aira.local",
      actor_name: "OCR Worker",
      action: "receipt.processed",
      resource_type: "receipt",
      resource_id: receipt.id,
      after_json: buildReceiptAuditSnapshot(saved),
    });

    logger.info("Receipt processed", {
      receipt_id: receipt.id,
      cv_provider: vision.provider,
      cv_model: vision.model,
      status: saved.status,
      arithmetic_verified: reconciliation.arithmetic_verified,
      confidence_score: ext.overall_confidence,
      review_grade: review.grade,
      trust_score: review.trust_score,
      stp_block_reasons: blockReasons,
      orphaned_lines: review.orphaned_priced_lines.length,
      input_tokens: vision.inputTokens,
      output_tokens: vision.outputTokens,
      latency_ms: Date.now() - t0,
    });

    return saved;
  }

  /**
   * Content reject (decision §6.3): mark failed with the reason, delete the image and thumbnail now,
   * keep only a masked text sample for the weekly review. The audit entry holds reason codes, never text.
   */
  private async rejectNonFood(
    receipt: ReceiptWithItems,
    cls: FoodClassification,
    cvProvider: string,
    rawOcrText: string | null,
    thumbnailKey: string | null,
  ): Promise<void> {
    const message = rejectionMessage(cls.docType);
    await this.deps.mutations.markReceiptRejected(receipt.id, message, toFoodGateDecision(cls));
    for (const key of [receipt.file_object_key, thumbnailKey, receipt.thumbnail_key]) {
      if (key) await this.deps.storage.delete(key).catch(() => undefined);
    }
    if (this.deps.rejectionSamples && rawOcrText) {
      try {
        await this.deps.rejectionSamples.recordRejectionSample({
          receipt_id: receipt.id,
          doc_type: cls.docType,
          reason_codes: cls.reasons,
          classifier_version: cls.version,
          masked_text: maskReceiptText(rawOcrText),
        });
      } catch (err) {
        // Fail closed: no sample is better than an unmasked or partial one. The reject itself already happened.
        logger.warn("Rejection sample not stored", { receipt_id: receipt.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    await safeRecordAudit(this.deps.auditLogs, {
      request_id: randomUUID(),
      actor_id: null,
      actor_email: "system@aira.local",
      actor_name: "OCR Worker",
      action: "receipt.processed",
      resource_type: "receipt",
      resource_id: receipt.id,
      after_json: { status: "failed", cv_provider: cvProvider, doc_type: cls.docType, reason_codes: cls.reasons, classifier_version: cls.version },
    });
    logger.info("food_gate.rejected", {
      receipt_id: receipt.id,
      doc_type: cls.docType,
      reasons: cls.reasons,
      classifier_version: cls.version,
      cv_provider: cvProvider,
    });
  }

  async verifyAndEditReceipt(
    userId: string,
    receiptId: string,
    rawBody: unknown,
    actor?: ActorContext,
  ): Promise<{ ok: true; data: ReceiptWithItems; before: ReceiptWithItems } | { ok: false; status: 400 | 404 | 409 | 422; error: string }> {
    const parsed = VerificationPatchSchema.safeParse(rawBody);
    if (!parsed.success) {
      return { ok: false, status: 400, error: parsed.error.issues.map((i) => i.message).join("; ") };
    }
    const existing = await this.deps.queries.getReceiptDetail(userId, receiptId);
    if (!existing) {
      return { ok: false, status: 404, error: "Receipt not found." };
    }
    if (existing.status === "failed" && existing.food_evidence === "not_food") {
      return {
        ok: false,
        status: 409,
        error: "Rejected non-food receipts cannot be verified because the image was deleted. Flag it with 'This is actually food' instead.",
      };
    }

    const patch = parsed.data;
    const rawJson = existing.raw_extraction_json as { tax_inclusive?: boolean } | null;
    const taxInclusive = patch.tax_inclusive ?? existing.tax_inclusive ?? Boolean(rawJson?.tax_inclusive);
    const reconciliation = reconcileReceipt(
      { ...patch, tax_inclusive: taxInclusive, overall_confidence: 1.0 },
      this.deps.clock.now(),
      existing.receipt_timezone,
    );
    if (patch.strict_math && !reconciliation.arithmetic_verified) {
      return { ok: false, status: 422, error: reconciliation.issues.join(" ") };
    }

    const baseline = await this.deps.queries.getTrailingSpendBaseline(
      userId,
      patch.currency,
      patch.purchase_local_date,
      30,
    );
    const insight = computeReceiptInsight(
      { receipt: { ...patch, tax_inclusive: taxInclusive }, trailing30dTotals: baseline },
      this.deps.insightRules ?? DEFAULT_INSIGHT_RULES,
    );
    // A person reviewed this version: re-grade it so stored food spend follows their edits (approval is the override).
    const foodGate = classifyReceipt({ ...patch, rawText: null });
    const overrideAllNonFood = patch.approve && foodGate.tier === "not_food" && foodGate.itemIsFood.every((f) => f === false);
    const items = overrideAllNonFood
      ? patch.items
      : patch.items.map((item, idx) => (foodGate.itemIsFood[idx] === false ? { ...item, category: "non_food" as const } : item));
    const gateDecision: FoodGateDecision = patch.approve
      ? {
          ...toFoodGateDecision(foodGate),
          tier: "food",
          doc_type:
            foodGate.docType === "hotel" || foodGate.docType === "transfer_proof" || foodGate.tier === "not_food"
              ? "food_receipt"
              : foodGate.docType,
          reasons: foodGate.tier === "food" ? foodGate.reasons : [...foodGate.reasons, "human_approved"],
          non_food_amount: overrideAllNonFood ? 0 : foodGate.nonFoodAmount,
        }
      : toFoodGateDecision(foodGate);
    const embeddings = await this.safeEmbedItems(patch.merchant_name, items);
    const purchasedAt = localDateTimeToUtcIso(
      patch.purchase_local_date,
      patch.purchase_local_time,
      existing.receipt_timezone,
    );

    const updated = await this.deps.mutations.applyUserVerification(userId, receiptId, {
      updated_by_user_id: actor?.id ?? null,
      merchant_name: patch.merchant_name,
      platform: patch.platform,
      purchase_local_date: patch.purchase_local_date,
      purchase_local_time: patch.purchase_local_time,
      purchased_at: purchasedAt,
      currency: patch.currency,
      subtotal: patch.subtotal,
      discount_amount: patch.discount_amount,
      delivery_fee: patch.delivery_fee,
      service_fee: patch.service_fee,
      tax_amount: patch.tax_amount,
      tax_inclusive: taxInclusive,
      tip_amount: patch.tip_amount,
      total_amount: patch.total_amount,
      payment_method: patch.payment_method,
      arithmetic_verified: reconciliation.arithmetic_verified,
      approve: patch.approve,
      items,
      insight,
      embeddings,
      food_gate: gateDecision,
    });
    if (!updated) return { ok: false, status: 404, error: "Receipt not found." };
    return { ok: true, data: updated, before: existing };
  }

  async deleteReceiptAndFiles(userId: string, receiptId: string): Promise<boolean> {
    const res = await this.deps.mutations.deleteReceipt(userId, receiptId);
    if (!res.deleted) return false;
    if (res.file_object_key) await this.deps.storage.delete(res.file_object_key).catch(() => undefined);
    if (res.thumbnail_key) await this.deps.storage.delete(res.thumbnail_key).catch(() => undefined);
    return true;
  }

  async deleteReceiptWithOwnerCheck(
    userId: string,
    receiptId: string,
    actor: ActorContext,
  ): Promise<DeleteReceiptOutcome> {
    const existing = await this.deps.queries.getReceiptDetail(userId, receiptId);
    if (!existing) {
      return { kind: "not_found" };
    }
    if (!canDeleteOwnedResource(actor, existing.uploaded_by_user_id)) {
      return { kind: "forbidden", receipt: existing };
    }
    const res = await this.deps.mutations.deleteReceipt(userId, receiptId);
    if (!res.deleted) return { kind: "not_found" };
    if (res.file_object_key) await this.deps.storage.delete(res.file_object_key).catch(() => undefined);
    if (res.thumbnail_key) await this.deps.storage.delete(res.thumbnail_key).catch(() => undefined);
    return { kind: "deleted", receipt: existing };
  }
}
