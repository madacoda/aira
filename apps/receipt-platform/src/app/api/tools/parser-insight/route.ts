import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { getContainer } from "@/lib/container";
import { ParserQuotaExceededError } from "@/lib/db/hardening-repository";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import { PayloadTooLargeError, readBoundedBody } from "@/lib/http/bounded-body";
import { logger } from "@/lib/logger";
import {
  removeTempFileQuietly,
  resolveRustInspectBinary,
  runRustParserBridge,
} from "@/lib/parser/native-bridge";
import { runCsvParserPipeline } from "@/lib/parser/pipeline";
import {
  listAvailableSamples,
  openSampleStream,
  resolveSampleFilePath,
} from "@/lib/parser/samples";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
  MAX_DECOMPRESSED_BYTES,
  NATIVE_ENGINE_THRESHOLD_BYTES,
  UPLOAD_MAX_CONCURRENCY,
  type DelimiterOption,
  type HeaderOption,
  type ParserInsightReport,
  type ParserStreamEvent,
} from "@/lib/parser/types";
import {
  ParserFileEmptyError,
  ParserFileTooLargeError,
  spoolAndHashStreamToTempFile,
  tryAcquireParserSlot,
  validateParserUploadFile,
} from "@/lib/parser/upload-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isDbConnectionError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    /ECONNREFUSED|connect\s+ETIMEDOUT/i.test(msg)
  );
}

function parseDelimiterParam(raw: string | null): DelimiterOption {
  if (!raw || raw === "auto") return "auto";
  if (raw === "," || raw === ";" || raw === "|" || raw === "\t") return raw;
  if (raw === "tab" || raw === "\\t") return "\t";
  return "auto";
}

function parseHeaderParam(raw: string | null): HeaderOption {
  if (!raw || raw === "auto") return "auto";
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return "auto";
}

function sanitizeFileName(raw: string | null, fallback = "upload.csv"): string {
  if (!raw) return fallback;
  const decoded = (() => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  })();
  const base = decoded.split(/[\\/]/).pop()?.trim() || fallback;
  return base.slice(0, 180);
}

export const MAX_MULTIPART_CSV_BYTES = NATIVE_ENGINE_THRESHOLD_BYTES + 2 * 1024 * 1024;

export async function GET(request?: NextRequest) {
  return withApiAudit(
    request,
    { auth: Boolean(request), routeName: "/api/tools/parser-insight" },
    async () => {
      const env = getEnv();
      const nativeEngineAvailable = Boolean(resolveRustInspectBinary());
      const samples = listAvailableSamples().map((sample) =>
        sample.id === "customers-2m-zip"
          ? { ...sample, available: sample.available && nativeEngineAvailable }
          : sample,
      );
      return NextResponse.json({
        maxFileBytes: env.MAX_PARSER_FILE_BYTES,
        maxStorageBytes: env.MAX_PARSER_STORAGE_BYTES,
        maxDecompressedBytes: MAX_DECOMPRESSED_BYTES,
        chunkSizeBytes: DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
        chunkedThresholdBytes: CHUNKED_UPLOAD_THRESHOLD_BYTES,
        maxChunkConcurrency: UPLOAD_MAX_CONCURRENCY,
        resumableUploadSupported: true,
        supportedExtensions: nativeEngineAvailable
          ? [".csv", ".tsv", ".txt", ".csv.gz", ".zip"]
          : [".csv", ".tsv", ".txt", ".csv.gz"],
        nativeEngineAvailable,
        samples,
      });
    },
  );
}

export async function POST(request: NextRequest) {
  return withApiAudit(request, { routeName: "/api/tools/parser-insight" }, async (ctx) => {
    const env = getEnv();
    const maxFileBytes = env.MAX_PARSER_FILE_BYTES;
    const maxStorageBytes = env.MAX_PARSER_STORAGE_BYTES;
    const url = request.nextUrl;
    const sampleParam = url.searchParams.get("sample");
    const uploadIdParam = url.searchParams.get("uploadId");
    const delimiter = parseDelimiterParam(url.searchParams.get("delimiter"));
    const hasHeader = parseHeaderParam(url.searchParams.get("hasHeader"));
    const rustBin = resolveRustInspectBinary();

    let inputStream: ReadableStream<Uint8Array> | null = null;
    let directFilePath: string | null = null;
    let fileName = sanitizeFileName(
      url.searchParams.get("filename") ?? request.headers.get("x-file-name"),
    );
    let totalBytes: number | null = null;
    let savedUploadId: string | null = null;
    let savedObjectKey: string | null = null;

    const { parserUploads, storage, auditLogs } = getContainer();

    if (sampleParam === "customers-100k" || sampleParam === "customers-2m-zip") {
      const sampleMeta = resolveSampleFilePath(sampleParam);
      if (!sampleMeta) {
        return NextResponse.json(
          { error: `Sample dataset '${sampleParam}' is not available in this environment.` },
          { status: 404 },
        );
      }
      fileName = sampleMeta.fileName;
      totalBytes = sampleMeta.sizeBytes;
      if (sampleParam === "customers-2m-zip") {
        directFilePath = sampleMeta.filePath;
      } else {
        const opened = openSampleStream("customers-100k");
        if (!opened) {
          return NextResponse.json(
            { error: "Sample dataset 'customers-100k' is not available." },
            { status: 404 },
          );
        }
        inputStream = opened.stream;
      }
    } else if (sampleParam === "edge-cases") {
      const sample = openSampleStream("edge-cases")!;
      inputStream = sample.stream;
      fileName = sample.fileName;
      totalBytes = sample.sizeBytes;
    } else if (sampleParam) {
      return NextResponse.json(
        { error: `Unknown sample '${sampleParam}'.` },
        { status: 400 },
      );
    } else if (uploadIdParam) {
      if (!UUID_RE.test(uploadIdParam)) {
        return NextResponse.json({ error: "Invalid parser upload UUID." }, { status: 400 });
      }
      const existing = await parserUploads.getUploadById(uploadIdParam);
      if (!existing) {
        return NextResponse.json({ error: "Saved parser dataset not found." }, { status: 404 });
      }
      savedUploadId = existing.id;
      savedObjectKey = existing.storage_object_key;
      fileName = existing.original_filename;
      totalBytes = existing.file_size_bytes;
      if (storage.getAbsolutePath) {
        directFilePath = storage.getAbsolutePath(existing.storage_object_key);
      } else {
        const buf = await storage.get(existing.storage_object_key);
        inputStream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(buf));
            c.close();
          },
        });
      }
    } else {
      const contentType = request.headers.get("content-type") ?? "";
      if (contentType.includes("multipart/form-data")) {
        let rawBody: Buffer;
        try {
          rawBody = await readBoundedBody(request, MAX_MULTIPART_CSV_BYTES);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            return NextResponse.json(
              {
                error: `Multipart form upload exceeds ${Math.round(NATIVE_ENGINE_THRESHOLD_BYTES / 1_048_576)} MB limit. Stream files larger than ${Math.round(NATIVE_ENGINE_THRESHOLD_BYTES / 1_048_576)} MB directly as application/octet-stream.`,
              },
              { status: 413 },
            );
          }
          throw err;
        }
        const formData = await new Response(new Uint8Array(rawBody), {
          headers: { "content-type": contentType },
        }).formData();
        const entry = formData.get("file");
        if (!(entry instanceof File)) {
          return NextResponse.json(
            { error: "Missing CSV or ZIP file in multipart field 'file'." },
            { status: 400 },
          );
        }
        fileName = sanitizeFileName(entry.name);
        totalBytes = entry.size;
        if (entry.size > maxFileBytes) {
          return NextResponse.json(
            { error: `File exceeds maximum supported size (${Math.round(maxFileBytes / 1_048_576)} MB).` },
            { status: 413 },
          );
        }
        inputStream = entry.stream();
      } else {
        const sizeHeader = request.headers.get("x-file-size") ?? request.headers.get("content-length");
        if (sizeHeader) {
          const parsedSize = Number(sizeHeader);
          if (Number.isFinite(parsedSize) && parsedSize > 0) {
            if (parsedSize > maxFileBytes) {
              return NextResponse.json(
                { error: `File exceeds maximum supported size (${Math.round(maxFileBytes / 1_048_576)} MB).` },
                { status: 413 },
              );
            }
            totalBytes = parsedSize;
          }
        }
        inputStream = request.body;
      }
    }

    const isZip = fileName.toLowerCase().endsWith(".zip");
    if ((isZip || sampleParam === "customers-2m-zip") && !rustBin) {
      return NextResponse.json(
        {
          error:
            "Native Rust engine 'aira-csv-inspect' is not built yet. Run `cargo build --manifest-path parser/Cargo.toml --release --no-default-features --bin aira-csv-inspect` to parse ZIP (including BZip2) archives.",
        },
        { status: 503 },
      );
    }

    if (!directFilePath && !inputStream) {
      return NextResponse.json(
        { error: "Request body is empty. Upload a .csv, .tsv, .txt, .csv.gz, or .zip file." },
        { status: 400 },
      );
    }

    const releaseSlot = tryAcquireParserSlot(env.MAX_PARSER_CONCURRENT_JOBS);
    if (!releaseSlot) {
      return NextResponse.json(
        { error: "Too many concurrent parser inspections running. Please retry in a few seconds." },
        { status: 429, headers: { "Retry-After": "5" } },
      );
    }

    const isNewUpload = !sampleParam && !uploadIdParam && Boolean(inputStream);
    let spooledTempPath: string | null = null;
    let spooledSha256 = "";
    let uploadExt = ".csv";
    let uploadCompression: "none" | "gzip" | "zip" = "none";
    let persistToDb = isNewUpload;

    try {
      if (isNewUpload && inputStream) {
        let spooled: { tmpPath: string; bytesWritten: number; sha256: string };
        try {
          spooled = await spoolAndHashStreamToTempFile(inputStream, maxFileBytes, request.signal);
        } catch (err) {
          releaseSlot();
          if (err instanceof ParserFileEmptyError) {
            return NextResponse.json({ error: err.message }, { status: 400 });
          }
          if (err instanceof ParserFileTooLargeError) {
            return NextResponse.json({ error: err.message }, { status: 413 });
          }
          if (err instanceof Error && err.name === "AbortError") {
            return NextResponse.json({ error: "Upload canceled." }, { status: 499 });
          }
          throw err;
        }

        spooledTempPath = spooled.tmpPath;
        spooledSha256 = spooled.sha256;
        totalBytes = spooled.bytesWritten;
        directFilePath = spooled.tmpPath;

        const checked = await validateParserUploadFile(
          spooled.tmpPath,
          fileName,
          spooled.bytesWritten,
          maxFileBytes,
        );
        if (!checked.ok) {
          await removeTempFileQuietly(spooledTempPath);
          spooledTempPath = null;
          releaseSlot();
          return NextResponse.json({ error: checked.error }, { status: checked.status });
        }
        uploadExt = checked.ext;
        uploadCompression = checked.compression;

        try {
          const summary = await parserUploads.getStorageSummary(maxStorageBytes);
          if (summary.used_bytes + spooled.bytesWritten > maxStorageBytes) {
            const quotaErr = new ParserQuotaExceededError(
              summary.used_bytes,
              maxStorageBytes,
              spooled.bytesWritten,
            );
            await removeTempFileQuietly(spooledTempPath);
            spooledTempPath = null;
            releaseSlot();
            return NextResponse.json(
              {
                error: quotaErr.message,
                used_bytes: summary.used_bytes,
                quota_bytes: summary.quota_bytes,
                incoming_bytes: spooled.bytesWritten,
              },
              { status: 507 },
            );
          }
        } catch (dbErr) {
          if (env.AUTH_REQUIRED !== "true" && isDbConnectionError(dbErr)) {
            persistToDb = false;
            logger.warn("Parser DB unavailable in dev/unit mode; running stateless inspection", {
              fileName,
              error: dbErr instanceof Error ? dbErr.message : String(dbErr),
            });
          } else {
            await removeTempFileQuietly(spooledTempPath);
            spooledTempPath = null;
            releaseSlot();
            throw dbErr;
          }
        }
      }
    } catch (err) {
      await removeTempFileQuietly(spooledTempPath);
      releaseSlot();
      throw err;
    }

    const useRust =
      Boolean(rustBin) &&
      (sampleParam === "customers-2m-zip" ||
        isZip ||
        (totalBytes !== null && totalBytes > NATIVE_ENGINE_THRESHOLD_BYTES));

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        let completedReport: ParserInsightReport | null = null;

        const writeEvent = (event: ParserStreamEvent) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            closed = true;
          }
        };

        const handleEngineEvent = (event: ParserStreamEvent) => {
          if (event.type === "complete") {
            completedReport = event.report;
            return;
          }
          if (event.type === "intake" && savedUploadId && !event.uploadId) {
            event = { ...event, uploadId: savedUploadId };
          }
          writeEvent(event);
        };

        const onAbort = () => {
          closed = true;
        };
        request.signal.addEventListener("abort", onAbort, { once: true });

        try {
          if (useRust && rustBin && directFilePath) {
            await runRustParserBridge({
              binaryPath: rustBin,
              filePath: directFilePath,
              fileName,
              fileSize: totalBytes,
              delimiter,
              hasHeader,
              maxDecompressedBytes: MAX_DECOMPRESSED_BYTES,
              signal: request.signal,
              onEvent: handleEngineEvent,
            });
          } else {
            let parseStream = inputStream;
            if (directFilePath) {
              parseStream = Readable.toWeb(
                createReadStream(/*turbopackIgnore: true*/ directFilePath),
              ) as unknown as ReadableStream<Uint8Array>;
            } else if (!parseStream && savedObjectKey) {
              const buf = await storage.get(savedObjectKey);
              parseStream = new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(new Uint8Array(buf));
                  c.close();
                },
              });
            }
            await runCsvParserPipeline(parseStream!, {
              fileName,
              totalBytes,
              delimiter,
              hasHeader,
              maxBytes: maxFileBytes,
              signal: request.signal,
              onEvent: handleEngineEvent,
            });
          }

          if (completedReport) {
            const report: ParserInsightReport = completedReport;

            if (isNewUpload && persistToDb && spooledTempPath && totalBytes !== null) {
              const uploadUuid = randomUUID();
              const ownerDir = ctx.actor.id ?? "local-dev";
              const objectKey = `parser-uploads/${ownerDir}/${uploadUuid}${uploadExt}`;
              let created;
              try {
                created = await parserUploads.createUploadWithQuota(
                  {
                    id: uploadUuid,
                    uploaded_by_user_id: ctx.actor.id,
                    uploaded_by_email: ctx.actor.email,
                    uploaded_by_name: ctx.actor.name,
                    original_filename: fileName,
                    storage_object_key: objectKey,
                    file_size_bytes: totalBytes,
                    file_sha256: spooledSha256,
                    compression: uploadCompression,
                  },
                  maxStorageBytes,
                );
              } catch (err) {
                if (err instanceof ParserQuotaExceededError) {
                  writeEvent({ type: "error", message: err.message, code: "QUOTA_EXCEEDED" });
                  return;
                }
                throw err;
              }

              try {
                if (storage.putFromFile) {
                  await storage.putFromFile(objectKey, spooledTempPath);
                  spooledTempPath = null;
                } else {
                  await storage.put(objectKey, await readFile(/*turbopackIgnore: true*/ spooledTempPath));
                  await removeTempFileQuietly(spooledTempPath);
                  spooledTempPath = null;
                }
              } catch (storeErr) {
                await parserUploads.deleteUpload(created.id).catch(() => undefined);
                throw storeErr;
              }

              savedUploadId = created.id;
              await parserUploads
                .updateParseStats(created.id, {
                  row_count: report.summary.rowCount,
                  column_count: report.summary.columnCount,
                  quality_score: report.quality.overall,
                  compression: report.dialect.compressed,
                })
                .catch(() => undefined);

              await safeRecordAudit(auditLogs, {
                request_id: ctx.requestId,
                actor_id: ctx.actor.id,
                actor_email: ctx.actor.email,
                actor_name: ctx.actor.name,
                action: "parser_upload.created",
                resource_type: "parser_upload",
                resource_id: created.id,
                http_method: "POST",
                http_path: "/api/tools/parser-insight",
                status_code: 200,
                client_ip: ctx.clientIp,
                user_agent: ctx.userAgent,
                after_json: {
                  original_filename: created.original_filename,
                  file_size_bytes: created.file_size_bytes,
                  compression: created.compression,
                  file_sha256: created.file_sha256,
                },
              });
              await safeRecordAudit(auditLogs, {
                request_id: ctx.requestId,
                actor_id: ctx.actor.id,
                actor_email: ctx.actor.email,
                actor_name: ctx.actor.name,
                action: "parser_upload.inspected",
                resource_type: "parser_upload",
                resource_id: created.id,
                http_method: "POST",
                http_path: "/api/tools/parser-insight",
                status_code: 200,
                client_ip: ctx.clientIp,
                user_agent: ctx.userAgent,
                after_json: {
                  fileName,
                  rows: report.summary.rowCount,
                  columns: report.summary.columnCount,
                  quality: report.quality.overall,
                },
              });
            } else if (uploadIdParam && savedUploadId) {
              await parserUploads
                .updateParseStats(savedUploadId, {
                  row_count: report.summary.rowCount,
                  column_count: report.summary.columnCount,
                  quality_score: report.quality.overall,
                  compression: report.dialect.compressed,
                })
                .catch(() => undefined);

              await safeRecordAudit(auditLogs, {
                request_id: ctx.requestId,
                actor_id: ctx.actor.id,
                actor_email: ctx.actor.email,
                actor_name: ctx.actor.name,
                action: "parser_upload.inspected",
                resource_type: "parser_upload",
                resource_id: savedUploadId,
                http_method: "POST",
                http_path: "/api/tools/parser-insight",
                status_code: 200,
                client_ip: ctx.clientIp,
                user_agent: ctx.userAgent,
                after_json: {
                  fileName,
                  rows: report.summary.rowCount,
                  columns: report.summary.columnCount,
                  quality: report.quality.overall,
                },
              });
            }

            writeEvent({ type: "complete", report });
          }
        } catch (err) {
          if (!(err instanceof Error && err.name === "AbortError")) {
            const message = err instanceof Error ? err.message : "Failed to parse CSV stream.";
            writeEvent({ type: "error", message });
          }
        } finally {
          request.signal.removeEventListener("abort", onAbort);
          await removeTempFileQuietly(spooledTempPath);
          releaseSlot();
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              // Stream already closed by consumer
            }
          }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  });
}
