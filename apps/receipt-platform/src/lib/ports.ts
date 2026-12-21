export type ReceiptPlatform =
  | "grabfood"
  | "gofood"
  | "shopeefood"
  | "ubereats"
  | "doordash"
  | "merchant_app"
  | "ewallet"
  | "pos_thermal"
  | "email_pdf"
  | "other";

export type FoodCategory =
  | "entree"
  | "side"
  | "beverage"
  | "dessert"
  | "snack"
  | "combo"
  | "grocery"
  | "condiment"
  | "other"
  /** Known non-food product on a food receipt (e.g. soap in a minimart basket): excluded from food spend. */
  | "non_food";

export type ReceiptStatus =
  | "pending"
  | "processing"
  | "needs_review"
  | "verified"
  | "failed";

export type MealPeriod =
  | "breakfast"
  | "lunch"
  | "dinner"
  | "late_night_snack"
  | "unknown";

export type JobStatus = "queued" | "running" | "succeeded" | "failed";

export interface ReceiptItemExtraction {
  raw_name: string;
  canonical_name: string;
  category: FoodCategory;
  food_tags: string[];
  quantity: number;
  unit_price: number;
  line_total: number;
  modifiers: string[];
  confidence: number;
  is_food?: boolean | null;
}

export interface ReceiptExtraction {
  is_food_receipt: boolean;
  rejection_reason: string | null;
  doc_type?: string | null;
  merchant_name: string;
  platform: ReceiptPlatform;
  order_reference: string | null;
  purchase_local_date: string;
  purchase_local_time: string | null;
  currency: string;
  subtotal: number;
  discount_amount: number;
  delivery_fee: number;
  service_fee: number;
  tax_amount: number;
  tax_inclusive?: boolean;
  tip_amount: number;
  total_amount: number;
  payment_method: string | null;
  items: ReceiptItemExtraction[];
  overall_confidence: number;
  extraction_notes: string | null;
}

export interface ReceiptRecord {
  id: string;
  user_id: string;
  merchant_name: string;
  merchant_normalized: string;
  platform: ReceiptPlatform;
  order_reference: string | null;
  purchase_local_date: string;
  purchase_local_time: string | null;
  purchased_at: string | null;
  receipt_timezone: string;
  currency: string;
  subtotal: number;
  discount_amount: number;
  delivery_fee: number;
  service_fee: number;
  tax_amount: number;
  tax_inclusive?: boolean;
  tip_amount: number;
  total_amount: number;
  payment_method: string | null;
  file_object_key: string;
  thumbnail_key: string | null;
  file_mime_type: string;
  file_size_bytes: number;
  file_sha256: string;
  cv_provider: string | null;
  cv_model: string | null;
  confidence_score: number | null;
  arithmetic_verified: boolean;
  edited_by_user: boolean;
  verified_at: string | null;
  status: ReceiptStatus;
  failure_reason: string | null;
  raw_extraction_json: unknown;
  extraction_notes: string | null;
  created_at: string;
  updated_at: string;
  uploaded_by_user_id?: string | null;
  uploaded_by_name?: string | null;
  uploaded_by_email?: string | null;
  updated_by_user_id?: string | null;
  updated_by_name?: string | null;
  updated_by_email?: string | null;
  can_delete?: boolean;
  item_count?: number;
  review_grade?: string | null;
  canceled_banner?: string | null;
  /** Food gate decision; null on rows saved before migration 0005 until the backfill runs. */
  food_evidence?: FoodGateDecision["tier"] | null;
  doc_type?: string | null;
  non_food_amount?: number;
}

export interface ReceiptItemRecord {
  id: string;
  receipt_id: string;
  user_id: string;
  purchase_local_date: string;
  raw_name: string;
  canonical_name: string;
  category: FoodCategory;
  food_tags: string[];
  quantity: number;
  unit_price: number;
  line_total: number;
  modifiers: string[];
  confidence: number;
  search_text: string;
  embedding_model: string | null;
  created_at: string;
}

export interface ReceiptInsightRecord {
  id: string;
  receipt_id: string;
  meal_period: MealPeriod;
  fee_to_food_ratio: number | null;
  discount_savings_pct: number | null;
  category_breakdown: Record<string, number>;
  is_spend_anomaly: boolean;
  anomaly_score: number | null;
  summary_text: string;
  created_at: string;
}

export interface ReceiptJobRecord {
  id: string;
  receipt_id: string;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  next_run_at: string;
  locked_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReceiptWithItems extends ReceiptRecord {
  items: ReceiptItemRecord[];
  insight: ReceiptInsightRecord | null;
  job: ReceiptJobRecord | null;
}

export type ReceiptSortField =
  | "created_at"
  | "purchase_date"
  | "merchant_name"
  | "total_amount"
  | "status"
  | "total_desc"
  | "total_asc";

export type ReceiptSortDirection = "asc" | "desc";

export interface ReceiptStatusCounts {
  all: number;
  needs_review: number;
  verified: number;
  failed: number;
  pending: number;
  processing: number;
}

export interface ReceiptCurrencyTotal {
  currency: string;
  count: number;
  total_amount: number;
}

export interface ReceiptListResult {
  items: ReceiptRecord[];
  total: number;
  page: number;
  limit: number;
  status_counts?: ReceiptStatusCounts;
  totals_by_currency?: ReceiptCurrencyTotal[];
}

export interface ReceiptListFilter {
  from?: string;
  to?: string;
  merchant?: string;
  platform?: ReceiptPlatform;
  currency?: string;
  status?: ReceiptStatus;
  sort?: ReceiptSortField;
  sort_dir?: ReceiptSortDirection;
  page?: number;
  limit?: number;
}

export interface CurrencySpendingSummary {
  currency: string;
  receipt_count: number;
  food_subtotal: number;
  discounts: number;
  delivery_fees: number;
  service_fees: number;
  taxes: number;
  tips: number;
  /** Food spend: receipt totals minus non-food lines (see non_food_excluded). */
  grand_total: number;
  /** Non-food lines inside food receipts, left out of grand_total. */
  non_food_excluded?: number;
  /** Counted receipts whose food status is unsure (unknown dishes): shown as a footnote. */
  unsure_count?: number;
}

export interface SpendingBreakdownRow {
  currency: string;
  group_key: string;
  receipt_count: number;
  food_subtotal: number;
  grand_total: number;
}

export interface SpendingSummaryResult {
  range: { start_date: string; end_date: string };
  pending_review_count: number;
  by_currency: CurrencySpendingSummary[];
  breakdown: SpendingBreakdownRow[];
}

export interface FoodPurchaseMatch {
  receipt_id: string;
  merchant_name: string;
  platform: ReceiptPlatform;
  purchase_local_date: string;
  currency: string;
  raw_name: string;
  canonical_name: string;
  quantity: number;
  line_total: number;
  match_source: string[];
  cosine_distance: number | null;
  rrf_score: number;
}

export interface FoodSearchResult {
  search_mode: "hybrid_rrf" | "lexical_fallback";
  pending_review_count: number;
  matches: FoodPurchaseMatch[];
  unique_merchants: string[];
}

export interface TopDishInsight {
  dish_name: string;
  category: string;
  order_count: number;
  total_quantity: number;
  currency: string;
  total_spent: number;
  sample_items: string[];
}

export interface SpendingInsightsResult {
  range: { start_date: string; end_date: string };
  sample_size: number;
  pending_review_count: number;
  top_merchants: Array<{ merchant_name: string; currency: string; visits: number; total_spent: number }>;
  top_items?: TopDishInsight[];
  fee_leakage_by_currency: Array<{ currency: string; food_subtotal: number; total_fees: number; fee_leakage_pct: number }>;
  meal_period_split: Array<{ meal_period: MealPeriod; count: number }>;
  daily_series: Array<{ date: string; currency: string; grand_total: number; receipt_count: number }>;
  category_totals: Array<{ currency: string; category: string; amount: number }>;
  anomalies: Array<{ receipt_id: string; merchant_name: string; purchase_local_date: string; currency: string; total_amount: number; summary_text: string }>;
}

/**
 * ISP + Compile-Time AI Safety: strictly READ-ONLY port injected into AI tools and insights.
 * An AI tool literally cannot compile if it tries to mutate or delete database rows.
 */
export interface ReceiptQueryPort {
  findBySha256(userId: string, sha256: string): Promise<ReceiptRecord | null>;
  listReceipts(userId: string, filter: ReceiptListFilter): Promise<ReceiptListResult>;
  getReceiptDetail(userId: string, receiptId: string): Promise<ReceiptWithItems | null>;
  getPurchasesByDateRange(
    userId: string,
    input: { start_date: string; end_date: string; include_unverified?: boolean },
  ): Promise<{ count: number; pending_review_count: number; receipts: ReceiptWithItems[] }>;
  getSpendingSummary(
    userId: string,
    input: {
      start_date: string;
      end_date: string;
      group_by?: "none" | "day" | "merchant" | "category" | "platform";
      merchant?: string;
      platform?: ReceiptPlatform;
      currency?: string;
    },
  ): Promise<SpendingSummaryResult>;
  searchFoodPurchases(
    userId: string,
    input: {
      query: string;
      start_date?: string;
      end_date?: string;
      limit?: number;
      queryEmbedding?: number[] | null;
      embeddingModel?: string | null;
      maxCosineDistance?: number;
    },
  ): Promise<FoodSearchResult>;
  getSpendingInsights(
    userId: string,
    input: { start_date: string; end_date: string; currency?: string },
  ): Promise<SpendingInsightsResult>;
  findYearsWithMonthDay(userId: string, month: number, day: number): Promise<string[]>;
  countPendingReview(userId: string, startDate?: string, endDate?: string): Promise<number>;
  getTrailingSpendBaseline(userId: string, currency: string, beforeDate: string, days?: number): Promise<number[]>;
  ping(): Promise<boolean>;
}

export interface CreatePendingReceiptInput {
  user_id: string;
  uploaded_by_user_id?: string | null;
  max_receipts_total?: number;
  merchant_name: string;
  purchase_local_date: string;
  receipt_timezone: string;
  currency: string;
  file_object_key: string;
  file_mime_type: string;
  file_size_bytes: number;
  file_sha256: string;
}

/** Stored result of the food gate (src/lib/cv/food-evidence.ts). */
export interface FoodGateDecision {
  tier: "food" | "unsure" | "not_food";
  doc_type: string;
  reasons: string[];
  version: number;
  /** Non-food lines plus their share of fees; food spend = total_amount - non_food_amount. */
  non_food_amount: number;
}

export interface SaveExtractionInput {
  receipt_id: string;
  user_id: string;
  extraction: ReceiptExtraction;
  receipt_timezone: string;
  purchased_at: string | null;
  thumbnail_key: string | null;
  cv_provider: string;
  cv_model: string;
  arithmetic_verified: boolean;
  status: "needs_review" | "verified";
  raw_extraction_json: unknown;
  insight: Omit<ReceiptInsightRecord, "id" | "receipt_id" | "created_at">;
  embeddings: Array<{ model: string; vector: number[] } | null>;
  food_gate?: FoodGateDecision;
}

export interface UserVerificationPatch {
  updated_by_user_id?: string | null;
  merchant_name: string;
  platform: ReceiptPlatform;
  purchase_local_date: string;
  purchase_local_time: string | null;
  purchased_at: string | null;
  currency: string;
  subtotal: number;
  discount_amount: number;
  delivery_fee: number;
  service_fee: number;
  tax_amount: number;
  tax_inclusive?: boolean;
  tip_amount: number;
  total_amount: number;
  payment_method: string | null;
  arithmetic_verified: boolean;
  approve: boolean;
  items: ReceiptItemExtraction[];
  insight: Omit<ReceiptInsightRecord, "id" | "receipt_id" | "created_at">;
  embeddings: Array<{ model: string; vector: number[] } | null>;
  food_gate?: FoodGateDecision;
}

export type RejectionReviewLabel = "correct_reject" | "wrong_reject_food" | "wrong_reject_unsure";

export interface RejectionSampleInput {
  receipt_id: string;
  doc_type: string;
  reason_codes: string[];
  classifier_version: number;
  /** Already masked by cv/redact.ts: never raw OCR text. */
  masked_text: string;
}

export interface RejectionSampleRecord {
  id: string;
  created_at: string;
  doc_type: string;
  reason_codes: string[];
  classifier_version: number;
  masked_text: string;
  user_disputed: boolean;
}

/** Food gate health per classifier version (P3.3): counts only, no receipt content. */
export interface FoodGateStatsRow {
  classifier_version: number | null;
  graded: number;
  food: number;
  unsure_counted: number;
  held_for_review: number;
  rejected: number;
  disputed: number;
  reviewed_wrong_reject: number;
  reviewed_correct_reject: number;
}

/** Learning loop store (P3.5): masked text of rejected uploads, kept 7 days, never images. */
export interface RejectionSamplePort {
  recordRejectionSample(input: RejectionSampleInput): Promise<void>;
  purgeExpiredRejectionSamples(): Promise<number>;
  disputeRejection(userId: string, receiptId: string): Promise<boolean>;
  listRejectionSamplesForReview(limit?: number): Promise<RejectionSampleRecord[]>;
  labelRejectionSample(id: string, label: RejectionReviewLabel): Promise<boolean>;
}

export interface ReceiptMutationPort {
  createPendingReceiptWithJob(input: CreatePendingReceiptInput): Promise<{ receipt: ReceiptRecord; job: ReceiptJobRecord }>;
  markReceiptProcessing(receiptId: string): Promise<void>;
  saveExtractionResult(input: SaveExtractionInput): Promise<ReceiptWithItems>;
  applyUserVerification(userId: string, receiptId: string, patch: UserVerificationPatch): Promise<ReceiptWithItems | null>;
  markReceiptFailed(receiptId: string, reason: string): Promise<void>;
  /** Content reject by the food gate: status failed plus the stored decision (blocks retry; the file is deleted by the caller). */
  markReceiptRejected(receiptId: string, reason: string, gate: FoodGateDecision): Promise<void>;
  deleteReceipt(userId: string, receiptId: string): Promise<{ deleted: boolean; file_object_key?: string; thumbnail_key?: string | null }>;
  updateItemEmbeddings(updates: Array<{ id: string; model: string; vector: number[] }>): Promise<void>;
  listItemsNeedingEmbedding(targetModel: string, limit?: number): Promise<Array<{ id: string; search_text: string }>>;
}

export interface JobQueuePort {
  claimNextJob(): Promise<ReceiptJobRecord | null>;
  markJobSucceeded(jobId: string): Promise<void>;
  markJobRetryOrFailed(jobId: string, errorMessage: string, backoffSeconds: number): Promise<"queued" | "failed">;
  recoverStaleLocks(olderThanMinutes: number): Promise<number>;
  retryReceipt(userId: string, receiptId: string): Promise<{ job: ReceiptJobRecord } | "not_found" | "conflict">;
}

export type TotalSource =
  | "unique_explicit"
  | "tie_broken_by_math"
  | "math_rescued"
  | "fuzzy_label"
  | "hero_fallback"
  | "tender_fallback"
  | "synthesized"
  | "none";

export type SubtotalSource =
  | "explicit"
  | "reclassified_running_sum"
  | "inferred_from_items"
  | "none";

export type DateSource = "explicit_full" | "inferred_year" | "fallback_today";

export type ExtractionSourceKind =
  | "rapid_ocr"
  | "tesseract_ocr"
  | "vlm"
  | "unknown";

export interface ExtractionProvenance {
  source_kind: ExtractionSourceKind;
  total_source: TotalSource;
  distinct_total_candidates: number;
  subtotal_source: SubtotalSource;
  date_source: DateSource;
  pruned_outliers_count: number;
  pruned_outliers: Array<{ raw_name: string; line_total: number; reason: string }>;
  tax_inclusive_explicit: boolean;
  is_summary_only: boolean;
  used_retry_merge: boolean;
  mean_ocr_confidence: number | null;
  min_critical_box_confidence: number | null;
}

export interface VisionInput {
  pages: Array<{ buffer: Buffer; mimeType: string }>;
  originalImageBuffer?: Buffer;
  rawPdfBuffer?: Buffer;
  defaultTimezone: string;
  contrastRetry?: boolean;
  isDigitalScreenshot?: boolean;
  wasInverted?: boolean;
}

export interface VisionResult {
  extraction: ReceiptExtraction;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  rawOcrText?: string;
  provenance?: ExtractionProvenance;
  audit?: Record<string, unknown>;
}

export interface VisionExtractorPort {
  readonly name: string;
  extract(input: VisionInput): Promise<VisionResult>;
}

export interface EmbeddingPort {
  readonly modelName: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface StoragePort {
  put(key: string, data: Buffer): Promise<void>;
  putFromFile?(key: string, tmpPath: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  getAbsolutePath?(key: string): string;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  listKeysUnder?(prefix: string): Promise<Array<{ key: string; sizeBytes: number; mtimeMs: number }>>;
  healthCheck?(): Promise<{ ok: boolean; location: string }>;
}

export interface ClockPort {
  now(): Date;
}

// ===== Auth, Audit & Persistent Parser Uploads =====

export type UserRole = "member" | "admin";

export interface UserRecord {
  id: string;
  google_sub: string;
  email: string;
  name: string;
  avatar_url: string | null;
  role: UserRole;
  is_banned: boolean;
  banned_at: string | null;
  banned_reason: string | null;
  created_at: string;
  last_seen_at: string;
}

export interface ActorContext {
  id: string | null;
  email: string;
  name: string;
  avatar_url: string | null;
  role: UserRole;
  is_banned: boolean;
  is_local_dev?: boolean;
}

export interface AuthUserPort {
  upsertGoogleUser(input: {
    googleSub: string;
    email: string;
    name: string;
    avatarUrl: string | null;
    adminEmails: Set<string>;
  }): Promise<UserRecord>;
  findUserById(userId: string): Promise<UserRecord | null>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  touchLastSeen(userId: string): Promise<void>;
  setUserBan(email: string, banned: boolean, reason?: string | null): Promise<UserRecord | null>;
  setUserRole(email: string, role: UserRole): Promise<UserRecord | null>;
  listUsers(limit?: number): Promise<UserRecord[]>;
}

export type AuditAction =
  | "auth.login"
  | "auth.logout"
  | "auth.denied_banned"
  | "receipt.created"
  | "receipt.processed"
  | "receipt.updated"
  | "receipt.verified"
  | "receipt.retried"
  | "receipt.disputed"
  | "receipt.deleted"
  | "receipt.delete_denied"
  | "parser_upload.created"
  | "parser_upload.inspected"
  | "parser_upload.deleted"
  | "parser_upload.delete_denied"
  | "parser_upload.session_started"
  | "parser_upload.session_resumed"
  | "parser_upload.session_aborted"
  | "parser_upload.rejected_content"
  | "chat.message_sent"
  | "user.banned"
  | "user.unbanned"
  | "user.role_changed";

export type AuditResourceType = "auth" | "receipt" | "parser_upload" | "chat_session" | "user";

export interface AuditDiffEntry {
  field: string;
  from: unknown;
  to: unknown;
}

export interface AuditLogInput {
  request_id: string;
  actor_id: string | null;
  actor_email: string;
  actor_name: string | null;
  action: AuditAction;
  resource_type: AuditResourceType;
  resource_id?: string | null;
  http_method?: string | null;
  http_path?: string | null;
  status_code?: number | null;
  client_ip?: string | null;
  user_agent?: string | null;
  before_json?: unknown;
  after_json?: unknown;
  diff_summary?: AuditDiffEntry[] | null;
}

export interface AuditLogRecord {
  id: number;
  occurred_at: string;
  request_id: string;
  actor_id: string | null;
  actor_email: string;
  actor_name: string | null;
  action: AuditAction;
  resource_type: AuditResourceType;
  resource_id: string | null;
  http_method: string | null;
  http_path: string | null;
  status_code: number | null;
  client_ip: string | null;
  user_agent: string | null;
  before_json: unknown;
  after_json: unknown;
  diff_summary: AuditDiffEntry[] | null;
}

export interface AuditListFilter {
  action?: string;
  resource_type?: AuditResourceType;
  actor_email?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

export interface AuditListResult {
  items: AuditLogRecord[];
  total: number;
  page: number;
  limit: number;
}

export interface AuditLogPort {
  record(entry: AuditLogInput): Promise<void>;
  listForResource(resourceType: AuditResourceType, resourceId: string): Promise<AuditLogRecord[]>;
  listActivity(filter: AuditListFilter): Promise<AuditListResult>;
  countRecentActorActions(actorId: string, action: AuditAction, windowMinutes: number): Promise<number>;
}

export interface ParserUploadRecord {
  id: string;
  uploaded_by_user_id: string | null;
  uploaded_by_email: string;
  uploaded_by_name: string | null;
  original_filename: string;
  storage_object_key: string;
  file_size_bytes: number;
  file_sha256: string;
  compression: string;
  row_count: number | null;
  column_count: number | null;
  quality_score: number | null;
  last_parsed_at: string | null;
  created_at: string;
  can_delete?: boolean;
}

export interface CreateParserUploadInput {
  id?: string;
  uploaded_by_user_id: string | null;
  uploaded_by_email: string;
  uploaded_by_name: string | null;
  original_filename: string;
  storage_object_key: string;
  file_size_bytes: number;
  file_sha256: string;
  compression: string;
}

export interface ParserQuotaSummary {
  used_bytes: number;
  quota_bytes: number;
  remaining_bytes: number;
  file_count: number;
  reserved_bytes?: number;
}

export interface ParserUploadPort {
  getStorageSummary(quotaBytes: number): Promise<ParserQuotaSummary>;
  listUploads(limit?: number): Promise<ParserUploadRecord[]>;
  getUploadById(id: string): Promise<ParserUploadRecord | null>;
  createUploadWithQuota(input: CreateParserUploadInput, quotaBytes: number): Promise<ParserUploadRecord>;
  updateParseStats(
    id: string,
    stats: { row_count: number; column_count: number; quality_score: number; compression?: string },
  ): Promise<void>;
  deleteUpload(id: string): Promise<ParserUploadRecord | null>;
}

export type ParserUploadSessionStatus =
  | "uploading"
  | "completing"
  | "completed"
  | "aborted"
  | "expired";

export interface ParserUploadSessionRecord {
  id: string;
  uploaded_by_user_id: string | null;
  uploaded_by_email: string;
  uploaded_by_name: string | null;
  original_filename: string;
  file_ext: string;
  file_size_bytes: number;
  chunk_size_bytes: number;
  total_chunks: number;
  received_chunks: number[];
  file_fingerprint: string | null;
  status: ParserUploadSessionStatus;
  result_upload_id: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface CreateParserUploadSessionInput {
  uploaded_by_user_id: string | null;
  uploaded_by_email: string;
  uploaded_by_name: string | null;
  original_filename: string;
  file_ext: string;
  file_size_bytes: number;
  chunk_size_bytes: number;
  total_chunks: number;
  file_fingerprint: string | null;
  ttl_hours: number;
}

export type CreateParserUploadSessionResult =
  | { ok: true; session: ParserUploadSessionRecord; resumed: boolean; quota: ParserQuotaSummary }
  | {
      ok: false;
      reason: "quota_exceeded" | "too_many_sessions";
      quota?: ParserQuotaSummary;
      activeSessions?: number;
    };

export type FinalizeSessionUploadResult =
  | { ok: true; upload: ParserUploadRecord; quota: ParserQuotaSummary }
  | { ok: false; reason: "quota_exceeded"; quota: ParserQuotaSummary };

export interface ParserUploadSessionPort {
  createOrResumeSessionWithQuota(
    input: CreateParserUploadSessionInput,
    quotaBytes: number,
    maxActivePerActor: number,
  ): Promise<CreateParserUploadSessionResult>;
  getUploadSessionById(id: string): Promise<ParserUploadSessionRecord | null>;
  markSessionChunkReceived(
    id: string,
    chunkIndex: number,
  ): Promise<{ received_chunks: number[]; total_chunks: number } | null>;
  beginSessionCompletion(
    id: string,
  ): Promise<ParserUploadSessionRecord | "already_completing" | "already_completed" | "not_ready">;
  revertSessionCompletion(id: string, nextStatus: "uploading" | "aborted"): Promise<void>;
  finalizeSessionWithUpload(
    sessionId: string,
    uploadInput: CreateParserUploadInput,
    quotaBytes: number,
  ): Promise<FinalizeSessionUploadResult>;
  abortUploadSession(id: string): Promise<ParserUploadSessionRecord | null>;
  purgeExpiredUploadSessions(staleCompletingMinutes?: number): Promise<string[]>;
  listActiveUploadSessionIds(): Promise<string[]>;
}
