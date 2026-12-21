export type CsvDelimiter = "," | ";" | "\t" | "|";
export type DelimiterOption = "auto" | CsvDelimiter;
export type HeaderOption = "auto" | boolean;
export type LineEndingKind = "CRLF" | "LF" | "CR" | "MIXED" | "NONE";
export type BomKind = "none" | "utf-8" | "utf-16le" | "utf-16be";

export const MAX_CSV_BYTES = 512 * 1024 * 1024; // 512 MB upload cap
export const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB zip-bomb guard
export const NATIVE_ENGINE_THRESHOLD_BYTES = 25 * 1024 * 1024; // Offload >25 MB & all ZIPs to Rust
export const UPLOAD_CHUNK_ALIGNMENT_BYTES = 256 * 1024; // 256 KiB alignment for proxy/Cloudflare compatibility
export const MIN_UPLOAD_CHUNK_SIZE_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_UPLOAD_CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_UPLOAD_CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const CHUNKED_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024; // Use resumable parallel chunks above 4 MiB
export const UPLOAD_MAX_CONCURRENCY = 4;
export const UPLOAD_SESSION_TTL_HOURS = 24;
export const MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER = 5;
export const PREVIEW_ROW_LIMIT = 50;
export const MALFORMED_ROW_LIMIT = 50;
export const STREAM_BATCH_ROWS = 2048;
export const SNIFF_BYTES = 16 * 1024;

export type CompressionKind = "none" | "gzip" | "zip_store" | "zip_deflate" | "zip_bzip2";
export type ParserEngineKind = "ts-stream" | "rust-native";

export interface DialectInfo {
  delimiter: CsvDelimiter;
  delimiterLabel: string;
  delimiterAutoDetected: boolean;
  lineEnding: LineEndingKind;
  hasHeader: boolean;
  hasHeaderAutoDetected: boolean;
  bom: BomKind;
  encoding: string;
  compressed: CompressionKind;
  zipEntryName?: string;
  engine?: ParserEngineKind;
  estimatedHeaderCols: number;
  blankHeaders: number;
  duplicateHeaders: number;
  headerConfidence: number;
}

export type ColumnSemanticType =
  | "empty"
  | "boolean"
  | "integer"
  | "decimal"
  | "currency"
  | "date"
  | "datetime"
  | "email"
  | "url"
  | "phone"
  | "id"
  | "categorical"
  | "text";

export interface TopValueItem {
  value: string;
  count: number;
  sharePct: number;
}

export interface NumericStats {
  count: number;
  min: number;
  max: number;
  mean: number;
  stddev: number;
  sum: number;
  zeros: number;
  negatives: number;
}

export interface DateYearCohort {
  year: string;
  count: number;
  minDate: string;
  maxDate: string;
  activeDays: number;
  rowsPerDay: number;
}

export interface DateStats {
  count: number;
  minDate: string;
  maxDate: string;
  expectedCalendarDays: number;
  presentCalendarDays: number;
  missingCalendarDays: number;
  calendarCapped: boolean;
  yearlyCohorts: DateYearCohort[];
}

export interface UrlStats {
  httpsCount: number;
  httpCount: number;
  otherCount: number;
  topTlds: Array<{ tld: string; count: number; sharePct: number }>;
}

export interface PhoneStats {
  withExtensionCount: number;
  extensionPct: number;
}

export type TopValuesMode = "exact" | "heavy_hitters" | "mostly_unique";

export interface ColumnProfile {
  index: number;
  name: string;
  originalName: string;
  inferredType: ColumnSemanticType;
  typeConfidence: number;
  typeBreakdown: Partial<Record<ColumnSemanticType, number>>;
  nonNullCount: number;
  nullCount: number;
  nullPct: number;
  distinctCount: number;
  distinctMode: "exact" | "hll";
  uniquenessPct: number;
  minLength: number;
  maxLength: number;
  avgLength: number;
  whitespacePaddedCount: number;
  embeddedDelimiterCount: number;
  multilineCount: number;
  formulaRiskCount: number;
  numeric: NumericStats | null;
  dates: DateStats | null;
  urlStats?: UrlStats | null;
  phoneStats?: PhoneStats | null;
  topValuesMode: TopValuesMode;
  topValues: TopValueItem[];
  sampleValues: string[];
  outlierCategories: Array<{ value: string; count: number; zScore: number }>;
  isConstant: boolean;
  isPrimaryKeyCandidate: boolean;
}

export type MalformedReason =
  | "too_few_columns"
  | "too_many_columns"
  | "bare_quote"
  | "unclosed_quote";

export interface MalformedRow {
  rowNumber: number;
  reason: MalformedReason;
  expectedColumns: number;
  actualColumns: number;
  snippet: string;
}

export type FindingSeverity = "CRITICAL" | "WARN" | "INFO";

export interface ParserFinding {
  severity: FindingSeverity;
  code: string;
  title: string;
  detail: string;
  column?: string;
}

export interface QualityScoreBreakdown {
  overall: number;
  completeness: number;
  rowIntegrity: number;
  headerHygiene: number;
  typeConsistency: number;
  formulaSafety: number;
}

export interface TimingBreakdown {
  detectMs: number;
  parseMs: number;
  profileMs: number;
  rulesMs: number;
  insightMs: number;
  totalMs: number;
  rowsPerSecParse: number;
  rowsPerSecTotal: number;
  mbPerSecTotal: number;
}

export interface ParserSummary {
  fileName: string;
  fileBytes: number;
  bytesRead: number;
  decompressedBytes: number;
  rowCount: number;
  columnCount: number;
  totalCells: number;
  nullCells: number;
  completenessPct: number;
  quotedFieldCount: number;
  embeddedDelimiterFields: number;
  multilineFields: number;
  malformedRowCount: number;
  malformedRowsTruncated: boolean;
  formulaRiskCells: number;
  whitespacePaddedCells: number;
  maxRowBytes: number;
}

export interface PreviewRow {
  rowNumber: number;
  values: string[];
  embeddedDelimiterIndices: number[];
  multilineIndices: number[];
  formulaRiskIndices: number[];
}

export interface ParserInsightReport {
  generatedAt: string;
  dialect: DialectInfo;
  summary: ParserSummary;
  timings: TimingBreakdown;
  quality: QualityScoreBreakdown;
  findings: ParserFinding[];
  columns: ColumnProfile[];
  headers: string[];
  previewRows: PreviewRow[];
  malformedRows: MalformedRow[];
}

export type ParserStreamEvent =
  | {
      type: "intake";
      fileName: string;
      totalBytes: number | null;
      compressed: CompressionKind;
      engine?: ParserEngineKind;
      uploadId?: string;
      elapsedMs: number;
    }
  | {
      type: "detected";
      dialect: DialectInfo;
      headers: string[];
      detectMs: number;
      elapsedMs: number;
    }
  | {
      type: "progress";
      bytesRead: number;
      totalBytes: number | null;
      pct: number | null;
      rowsParsed: number;
      malformedRows: number;
      quotedFields: number;
      parseMs: number;
      profileMs: number;
      elapsedMs: number;
      rowsPerSec: number;
      mbPerSec: number;
    }
  | {
      type: "parse_complete";
      rowsParsed: number;
      bytesRead: number;
      malformedRows: number;
      quotedFields: number;
      embeddedDelimiterFields: number;
      parseMs: number;
      profileMs: number;
      elapsedMs: number;
      rowsPerSecParse: number;
    }
  | {
      type: "stage";
      stage: "insights";
      elapsedMs: number;
    }
  | {
      type: "complete";
      report: ParserInsightReport;
    }
  | {
      type: "error";
      message: string;
      code?: string;
    };

export interface SampleDatasetInfo {
  id: "customers-100k" | "customers-2m-zip" | "edge-cases";
  label: string;
  description: string;
  fileName: string;
  sizeBytes: number;
  available: boolean;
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

export interface ParserQuotaSummary {
  used_bytes: number;
  quota_bytes: number;
  remaining_bytes: number;
  file_count: number;
  reserved_bytes?: number;
}

export type ChunkedUploadSessionStatus =
  | "uploading"
  | "completing"
  | "completed"
  | "aborted"
  | "expired";

export interface ChunkedUploadSessionInfo {
  sessionId: string;
  fileName: string;
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  resumed: boolean;
  status: ChunkedUploadSessionStatus;
  expiresAt: string;
  upload?: ParserUploadRecord;
  quota?: ParserQuotaSummary;
}

export interface UploadTelemetrySnapshot {
  uploadedBytes: number;
  totalBytes: number;
  pct: number;
  speedBytesPerSec: number;
  etaSec: number | null;
  chunksCompleted: number;
  totalChunks: number;
  activeStreams: number;
  resumedChunks: number;
  retryNotice: string | null;
  phase: "uploading" | "assembling";
}
