"use client";

import { AlertTriangle, CheckCircle2, Clock, Loader2, Square, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import type {
  CompressionKind,
  DialectInfo,
  ParserEngineKind,
  ParserInsightReport,
  UploadTelemetrySnapshot,
} from "@/lib/parser/types";
import { cn } from "cn";

export type PipelinePhase =
  | "idle"
  | "uploading"
  | "detecting"
  | "parsing"
  | "insights"
  | "complete"
  | "canceled"
  | "error";

export type RunSource = "sample" | "upload";

export interface LiveTelemetryState {
  phase: PipelinePhase;
  /** "sample" files are read from disk on the server, so nothing is uploaded. */
  source: RunSource;
  fileName: string;
  totalBytes: number | null;
  bytesRead: number;
  pct: number | null;
  rowsParsed: number;
  malformedRows: number;
  quotedFields: number;
  rowsPerSec: number;
  mbPerSec: number;
  clientElapsedMs: number;
  transferMs: number;
  detectMs: number | null;
  parseMs: number | null;
  profileMs: number | null;
  rulesMs: number | null;
  insightMs: number | null;
  serverTotalMs: number | null;
  dialect: DialectInfo | null;
  engine: ParserEngineKind | null;
  compressed: CompressionKind | null;
  errorMessage: string | null;
  uploadTelemetry?: UploadTelemetrySnapshot | null;
}

function compressionBadgeLabel(kind: CompressionKind): string {
  switch (kind) {
    case "zip_bzip2":
      return "ZIP · BZIP2";
    case "zip_deflate":
      return "ZIP · DEFLATE";
    case "zip_store":
      return "ZIP · STORE";
    case "gzip":
      return "GZIP";
    default:
      return "Plain";
  }
}

/** First stage: everything before the engine's own detect step. Only uploads actually upload. */
export function startStageLabels(source: RunSource, engine: ParserEngineKind | null): { title: string; part: string } {
  if (source === "sample") return { title: "Start & Detect", part: "Start" };
  // The stream engine parses while the rest of the file is still arriving, so only the first bytes land here.
  if (engine !== "rust-native") return { title: "Upload & Detect", part: "First bytes" };
  return { title: "Upload & Detect", part: "Upload" };
}

/** The parse timer reads through the decompressor, so compressed files include unzip time. */
export function parseStageLabel(compressed: CompressionKind | null | undefined): string {
  if (compressed === "zip_bzip2" || compressed === "zip_deflate" || compressed === "zip_store") return "Read + unzip + parse";
  if (compressed === "gzip") return "Read + decompress + parse";
  return "Parse CSV";
}

interface LiveTelemetryStripProps {
  telemetry: LiveTelemetryState;
  report: ParserInsightReport | null;
  onCancel: () => void;
}

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "Pending";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function fmtEta(etaSec: number | null): string | null {
  if (etaSec === null || !Number.isFinite(etaSec) || etaSec < 0.5) return null;
  if (etaSec >= 60) {
    const mins = Math.floor(etaSec / 60);
    const secs = Math.round(etaSec % 60);
    return `~${mins}m ${secs}s left`;
  }
  return `~${Math.ceil(etaSec)}s left`;
}

function buildMilestoneAnnouncement(telemetry: LiveTelemetryState): string {
  if (telemetry.phase === "uploading") {
    const up = telemetry.uploadTelemetry;
    if (!up) {
      return telemetry.source === "sample"
        ? `Starting ${telemetry.fileName}.`
        : `Uploading ${telemetry.fileName}.`;
    }
    if (up.phase === "assembling") {
      return `Upload complete for ${telemetry.fileName}. Assembling and verifying checksum.`;
    }
    const bucket = Math.floor(up.pct / 25) * 25;
    if (bucket >= 25 && bucket < 100) {
      return `Uploading ${telemetry.fileName}, ${bucket} percent complete.`;
    }
    if (up.resumedChunks > 0) {
      return `Resumed upload of ${telemetry.fileName} from chunk ${up.resumedChunks + 1} of ${up.totalChunks}.`;
    }
    return `Uploading ${telemetry.fileName}.`;
  }
  if (telemetry.phase === "detecting") return `Checking file format for ${telemetry.fileName}.`;
  if (telemetry.phase === "parsing") return `Parsing ${telemetry.fileName}.`;
  if (telemetry.phase === "insights") return `Running data quality checks for ${telemetry.fileName}.`;
  if (telemetry.phase === "complete") {
    return `Finished inspecting ${telemetry.fileName}: ${telemetry.rowsParsed.toLocaleString()} rows processed.`;
  }
  if (telemetry.phase === "canceled") {
    return `Canceled ${telemetry.fileName}.`;
  }
  return "";
}

function phaseLabel(phase: PipelinePhase, source: RunSource, uploadPhase?: "uploading" | "assembling"): string {
  switch (phase) {
    case "uploading":
      if (source === "sample") return "Starting";
      return uploadPhase === "assembling" ? "Verifying" : "Uploading";
    case "detecting":
      return "Checking format";
    case "parsing":
      return "Parsing CSV";
    case "insights":
      return "Running checks";
    case "complete":
      return "Done";
    case "canceled":
      return "Canceled";
    case "error":
      return "Failed";
    default:
      return "Idle";
  }
}

export function LiveTelemetryStrip({ telemetry, report, onCancel }: LiveTelemetryStripProps) {
  if (telemetry.phase === "idle") return null;

  const isRunning =
    telemetry.phase === "uploading" ||
    telemetry.phase === "detecting" ||
    telemetry.phase === "parsing" ||
    telemetry.phase === "insights";

  const up = telemetry.phase === "uploading" ? telemetry.uploadTelemetry ?? null : null;
  const showDeterminate =
    telemetry.phase === "complete" ||
    (telemetry.phase === "uploading" && up !== null) ||
    (telemetry.phase === "parsing" && telemetry.pct !== null) ||
    telemetry.phase === "insights";

  const progressValue =
    telemetry.phase === "complete"
      ? 100
      : telemetry.phase === "insights"
        ? 99
        : telemetry.phase === "uploading" && up
          ? up.phase === "assembling"
            ? 100
            : Math.max(0, Math.min(100, Math.round(up.pct)))
          : telemetry.pct ?? undefined;

  const milestoneAnnouncement = buildMilestoneAnnouncement(telemetry);
  const etaLabel = up ? fmtEta(up.etaSec) : null;

  const detectTotalMs = (telemetry.detectMs ?? 0) + telemetry.transferMs;
  const liveInsightMs =
    telemetry.insightMs !== null
      ? telemetry.insightMs
      : telemetry.profileMs !== null
        ? telemetry.profileMs + (telemetry.rulesMs ?? 0)
        : null;

  const displayTotalMs =
    telemetry.phase === "complete"
      ? Math.max(telemetry.serverTotalMs ?? 0, telemetry.clientElapsedMs)
      : telemetry.clientElapsedMs;

  const compressedKind = telemetry.dialect?.compressed ?? telemetry.compressed;
  const startLabels = startStageLabels(telemetry.source, telemetry.dialect?.engine ?? telemetry.engine);
  const parseLabel = parseStageLabel(compressedKind);

  const accountedMs = report
    ? telemetry.transferMs + report.timings.detectMs + report.timings.parseMs + report.timings.profileMs + report.timings.rulesMs
    : 0;
  // Time no stage measured (report delivery, network, rendering). Without it the shares would not add up to what you waited.
  const otherMs = report ? Math.max(0, displayTotalMs - accountedMs) : 0;
  const waterfallTotal = report ? Math.max(0.01, accountedMs + otherMs) : 0;
  const pctOf = (ms: number) => ((ms / waterfallTotal) * 100).toFixed(1);

  return (
    <Card
      className={cn(
        "ring-1",
        telemetry.phase === "complete"
          ? "border-emerald-200/90 bg-emerald-50/35 ring-emerald-200/60 dark:border-emerald-500/35 dark:bg-emerald-950/20 dark:ring-emerald-500/25"
          : telemetry.phase === "error"
            ? "border-red-200/90 bg-red-50/40 ring-red-200/60 dark:border-red-500/35 dark:bg-red-950/20 dark:ring-red-500/25"
            : telemetry.phase === "canceled"
              ? "border-amber-200/90 bg-amber-50/40 ring-amber-200/60 dark:border-amber-500/35 dark:bg-amber-950/20 dark:ring-amber-500/25"
              : "border-primary/25 bg-accent/35 ring-primary/15",
      )}
    >
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              {isRunning ? (
                <Loader2 className="size-4 animate-spin text-primary" aria-hidden="true" />
              ) : telemetry.phase === "complete" ? (
                <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              ) : telemetry.phase === "canceled" ? (
                <AlertTriangle className="size-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              ) : (
                <XCircle className="size-4 text-destructive" aria-hidden="true" />
              )}
              <span className="truncate text-sm font-semibold text-foreground">
                {telemetry.fileName}
              </span>
              <Badge variant="outline" className="font-mono text-[11px]">
                {phaseLabel(telemetry.phase, telemetry.source, up?.phase)}
              </Badge>
              {up && up.resumedChunks > 0 && up.phase === "uploading" && (
                <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">
                  Resumed {up.resumedChunks}/{up.totalChunks}
                </Badge>
              )}
              {(telemetry.dialect?.engine ?? telemetry.engine) && (
                <Badge
                  variant="outline"
                  className={cn(
                    "font-mono text-[10px]",
                    (telemetry.dialect?.engine ?? telemetry.engine) === "rust-native"
                      ? "border-primary/40 bg-primary/10 text-primary"
                      : "text-muted-foreground",
                  )}
                >
                  {(telemetry.dialect?.engine ?? telemetry.engine) === "rust-native"
                    ? "Native engine"
                    : "Stream engine"}
                </Badge>
              )}
              {(telemetry.dialect?.compressed ?? telemetry.compressed) &&
                (telemetry.dialect?.compressed ?? telemetry.compressed) !== "none" && (
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {compressionBadgeLabel((telemetry.dialect?.compressed ?? telemetry.compressed)!)}
                  </Badge>
                )}
              {telemetry.dialect && (
                <>
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {telemetry.dialect.delimiterLabel}
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {telemetry.dialect.encoding.toUpperCase()}
                    {telemetry.dialect.bom !== "none" ? ` (${telemetry.dialect.bom.toUpperCase()} BOM)` : ""}
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {telemetry.dialect.lineEnding}
                  </Badge>
                </>
              )}
            </div>

            {telemetry.phase === "error" ? (
              <p role="alert" className="text-xs text-destructive tabular-nums">
                {telemetry.errorMessage ?? "Unable to parse CSV file."}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground tabular-nums">
                {telemetry.phase === "canceled"
                  ? `Stopped after ${telemetry.rowsParsed.toLocaleString()} rows (${fmtMs(telemetry.clientElapsedMs)}).`
                  : up && up.phase === "assembling"
                    ? `Assembling ${up.totalChunks} chunks & verifying SHA-256… (${fmtBytes(up.totalBytes)})`
                    : up
                      ? `${fmtBytes(up.uploadedBytes)} of ${fmtBytes(up.totalBytes)} (${Math.round(up.pct)}%) · Chunk ${Math.min(up.totalChunks, up.chunksCompleted)}/${up.totalChunks}${
                          up.speedBytesPerSec > 0 ? ` · ${(up.speedBytesPerSec / 1_048_576).toFixed(1)} MB/s` : ""
                        }${etaLabel ? ` · ${etaLabel}` : ""}${up.retryNotice ? ` · ${up.retryNotice}` : ""}`
                      : `${telemetry.rowsParsed.toLocaleString()} rows processed · ${fmtBytes(telemetry.bytesRead)}${
                          telemetry.totalBytes ? ` of ${fmtBytes(telemetry.totalBytes)}` : ""
                        }${telemetry.rowsPerSec > 0 ? ` · ${telemetry.rowsPerSec.toLocaleString()} rows/s` : ""}${
                          telemetry.mbPerSec > 0 ? ` · ${telemetry.mbPerSec.toFixed(1)} MB/s` : ""
                        }`}
              </p>
            )}
            <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
              {milestoneAnnouncement}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/80 px-2.5 py-1 font-mono text-xs font-semibold text-foreground tabular-nums">
              <Clock className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {fmtMs(displayTotalMs)}
            </span>
            {isRunning && (
              <Button type="button" variant="outline" size="sm" onClick={onCancel} className="h-7 text-xs">
                <Square className="size-3" aria-hidden="true" />
                Cancel
              </Button>
            )}
          </div>
        </div>

        {telemetry.phase !== "error" && (
          <>
            <span id="parser-progress-label" className="sr-only">
              {telemetry.phase === "uploading" ? "File upload progress" : "CSV parsing progress"}
            </span>
            <progress
              className="parser-progress h-2 w-full"
              max={100}
              value={showDeterminate ? progressValue : undefined}
              aria-labelledby="parser-progress-label"
            />
          </>
        )}

        <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          <div className="rounded-lg border border-border/80 bg-background/85 p-3">
            <p className="text-[11px] font-medium text-muted-foreground">{startLabels.title}</p>
            <p className="mt-1 font-mono text-base font-semibold text-foreground tabular-nums">
              {telemetry.detectMs !== null || telemetry.transferMs > 0 ? fmtMs(detectTotalMs) : "Pending"}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {telemetry.detectMs !== null
                ? `Format ${fmtMs(telemetry.detectMs)} · ${startLabels.part} ${fmtMs(telemetry.transferMs)}`
                : up?.phase === "assembling"
                  ? "Verifying SHA-256"
                  : up
                    ? `Chunk ${up.chunksCompleted}/${up.totalChunks} · ${up.activeStreams} stream${up.activeStreams === 1 ? "" : "s"}`
                    : telemetry.source === "sample"
                      ? "Starting engine"
                      : telemetry.engine === "rust-native"
                        ? "Spooling upload"
                        : "Reading header"}
            </p>
          </div>

          <div className="rounded-lg border border-border/80 bg-background/85 p-3">
            <p className="text-[11px] font-medium text-muted-foreground">{parseLabel}</p>
            <p className="mt-1 font-mono text-base font-semibold text-foreground tabular-nums">
              {fmtMs(telemetry.parseMs)}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {report
                ? `${report.timings.rowsPerSecParse.toLocaleString("en-US")} rows/s`
                : telemetry.rowsPerSec > 0
                  ? `${telemetry.rowsPerSec.toLocaleString("en-US")} rows/s live`
                  : "Quoted CSV parser"}
            </p>
          </div>

          <div className="rounded-lg border border-border/80 bg-background/85 p-3">
            <p className="text-[11px] font-medium text-muted-foreground">Profile &amp; Checks</p>
            <p className="mt-1 font-mono text-base font-semibold text-foreground tabular-nums">
              {fmtMs(liveInsightMs)}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {telemetry.profileMs !== null
                ? `Profile ${fmtMs(telemetry.profileMs)} · Checks ${fmtMs(telemetry.rulesMs)}`
                : "Stats & quality rules"}
            </p>
          </div>

          <div className="rounded-lg border border-border/80 bg-background/85 p-3">
            <p className="text-[11px] font-medium text-muted-foreground">Total time</p>
            <p className="mt-1 font-mono text-base font-semibold text-foreground tabular-nums">
              {fmtMs(displayTotalMs)}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {report
                ? `Server ${fmtMs(report.timings.totalMs)} · ${report.timings.mbPerSecTotal.toFixed(1)} MB/s`
                : "Elapsed time"}
            </p>
          </div>
        </div>

        {report && (
          <div className="space-y-1.5">
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="bg-sky-600 dark:bg-sky-400"
                style={{ width: `${pctOf(telemetry.transferMs + report.timings.detectMs)}%` }}
                title={`${startLabels.title}: ${fmtMs(telemetry.transferMs + report.timings.detectMs)}`}
              />
              <div
                className="bg-primary"
                style={{ width: `${pctOf(report.timings.parseMs)}%` }}
                title={`${parseLabel}: ${fmtMs(report.timings.parseMs)}`}
              />
              <div
                className="bg-amber-500 dark:bg-amber-400"
                style={{ width: `${pctOf(report.timings.profileMs)}%` }}
                title={`Column Profiling: ${fmtMs(report.timings.profileMs)}`}
              />
              <div
                className="bg-violet-600 dark:bg-violet-400"
                style={{ width: `${pctOf(report.timings.rulesMs)}%` }}
                title={`Insight Rules: ${fmtMs(report.timings.rulesMs)}`}
              />
              {otherMs > 0 && (
                <div
                  className="bg-muted-foreground/40"
                  style={{ width: `${pctOf(otherMs)}%` }}
                  title={`Other (report, network, display): ${fmtMs(otherMs)}`}
                />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-sky-600 dark:bg-sky-400" aria-hidden="true" />
                {startLabels.title} ({pctOf(telemetry.transferMs + report.timings.detectMs)}%)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-primary" aria-hidden="true" />
                {parseLabel} ({pctOf(report.timings.parseMs)}%)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-amber-500 dark:bg-amber-400" aria-hidden="true" />
                Profile ({pctOf(report.timings.profileMs)}%)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-violet-600 dark:bg-violet-400" aria-hidden="true" />
                Checks ({pctOf(report.timings.rulesMs)}%)
              </span>
              {otherMs > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-muted-foreground/40" aria-hidden="true" />
                  Other ({pctOf(otherMs)}%)
                </span>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
