"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { InsightWorkspace } from "@/components/tools/parser-insight/InsightWorkspace";
import {
  LiveTelemetryStrip,
  type LiveTelemetryState,
} from "@/components/tools/parser-insight/LiveTelemetryStrip";
import { SavedUploadsPanel } from "@/components/tools/parser-insight/SavedUploadsPanel";
import {
  UploadAndControls,
  type ParserRunOptions,
} from "@/components/tools/parser-insight/UploadAndControls";
import { uploadFileChunked } from "@/lib/parser/client-uploader";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
  UPLOAD_MAX_CONCURRENCY,
  type ParserInsightReport,
  type ParserQuotaSummary,
  type ParserStreamEvent,
  type ParserUploadRecord,
  type SampleDatasetInfo,
} from "@/lib/parser/types";

const INITIAL_TELEMETRY: LiveTelemetryState = {
  phase: "idle",
  source: "upload",
  fileName: "",
  totalBytes: null,
  bytesRead: 0,
  pct: null,
  rowsParsed: 0,
  malformedRows: 0,
  quotedFields: 0,
  rowsPerSec: 0,
  mbPerSec: 0,
  clientElapsedMs: 0,
  transferMs: 0,
  detectMs: null,
  parseMs: null,
  profileMs: null,
  rulesMs: null,
  insightMs: null,
  serverTotalMs: null,
  dialect: null,
  engine: null,
  compressed: null,
  errorMessage: null,
  uploadTelemetry: null,
};

const DEFAULT_SAMPLES: SampleDatasetInfo[] = [
  {
    id: "edge-cases",
    label: "Edge-case Stress CSV",
    description: "UTF-8 BOM, CRLF, escaped quotes, multiline fields, formula trigger, and ragged rows.",
    fileName: "edge-cases-stress.csv",
    sizeBytes: 0,
    available: true,
  },
];

export default function ParserInsightPage() {
  const [options, setOptions] = useState<ParserRunOptions>({
    delimiter: "auto",
    hasHeader: "auto",
  });
  const [samples, setSamples] = useState<SampleDatasetInfo[]>(DEFAULT_SAMPLES);
  const [nativeEngineAvailable, setNativeEngineAvailable] = useState(true);
  const [maxFileBytes, setMaxFileBytes] = useState(200 * 1024 * 1024);
  const [chunkSizeBytes, setChunkSizeBytes] = useState(DEFAULT_UPLOAD_CHUNK_SIZE_BYTES);
  const [chunkedThresholdBytes, setChunkedThresholdBytes] = useState(CHUNKED_UPLOAD_THRESHOLD_BYTES);
  const [maxChunkConcurrency, setMaxChunkConcurrency] = useState(UPLOAD_MAX_CONCURRENCY);
  const [uploads, setUploads] = useState<ParserUploadRecord[]>([]);
  const [quota, setQuota] = useState<ParserQuotaSummary | null>(null);
  const [loadingUploads, setLoadingUploads] = useState(true);
  const [deletingUploadId, setDeletingUploadId] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<LiveTelemetryState>(INITIAL_TELEMETRY);
  const [report, setReport] = useState<ParserInsightReport | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const runStartRef = useRef<number>(0);

  const loadUploads = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch("/api/tools/parser-insight/uploads", {
        signal,
        cache: "no-store",
      });
      if (!res.ok) return;
      const json = (await res.json()) as {
        uploads?: ParserUploadRecord[];
        quota?: ParserQuotaSummary;
      };
      setUploads(json.uploads ?? []);
      if (json.quota) setQuota(json.quota);
    } catch {
      // Ignore abort / transient fetch errors
    } finally {
      if (!signal?.aborted) setLoadingUploads(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/tools/parser-insight", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as {
          samples?: SampleDatasetInfo[];
          nativeEngineAvailable?: boolean;
          maxFileBytes?: number;
          chunkSizeBytes?: number;
          chunkedThresholdBytes?: number;
          maxChunkConcurrency?: number;
        };
        if (typeof json.nativeEngineAvailable === "boolean") {
          setNativeEngineAvailable(json.nativeEngineAvailable);
        }
        if (typeof json.maxFileBytes === "number" && json.maxFileBytes > 0) {
          setMaxFileBytes(json.maxFileBytes);
        }
        if (typeof json.chunkSizeBytes === "number" && json.chunkSizeBytes > 0) {
          setChunkSizeBytes(json.chunkSizeBytes);
        }
        if (typeof json.chunkedThresholdBytes === "number" && json.chunkedThresholdBytes > 0) {
          setChunkedThresholdBytes(json.chunkedThresholdBytes);
        }
        if (typeof json.maxChunkConcurrency === "number" && json.maxChunkConcurrency > 0) {
          setMaxChunkConcurrency(json.maxChunkConcurrency);
        }
        if (Array.isArray(json.samples) && json.samples.length > 0) {
          setSamples(json.samples);
        }
      })
      .catch(() => undefined);
    const timer = setTimeout(() => {
      void loadUploads(controller.signal);
    }, 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [loadUploads]);

  const isRunning =
    telemetry.phase === "uploading" ||
    telemetry.phase === "detecting" ||
    telemetry.phase === "parsing" ||
    telemetry.phase === "insights";

  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => {
      setTelemetry((prev) => ({
        ...prev,
        clientElapsedMs: Math.max(0, performance.now() - runStartRef.current),
      }));
    }, 80);
    return () => clearInterval(timer);
  }, [isRunning]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  function buildQueryParams(extra: Record<string, string>): string {
    const params = new URLSearchParams(extra);
    params.set("delimiter", options.delimiter);
    params.set("hasHeader", options.hasHeader);
    return params.toString();
  }

  async function runStream(
    url: string,
    fileName: string,
    totalBytes: number | null,
    init: RequestInit,
    opts?: {
      controller?: AbortController;
      startedAt?: number;
      source?: "upload" | "sample";
      uploadElapsedMs?: number;
    },
  ) {
    let controller = opts?.controller;
    if (!controller) {
      abortRef.current?.abort();
      controller = new AbortController();
      abortRef.current = controller;
    }
    const startedAt = opts?.startedAt ?? performance.now();
    runStartRef.current = startedAt;
    const source = opts?.source ?? (init.body ? "upload" : "sample");
    const preTransferMs = opts?.uploadElapsedMs ?? 0;

    setClientError(null);
    setReport(null);
    setTelemetry({
      ...INITIAL_TELEMETRY,
      phase: opts?.uploadElapsedMs ? "detecting" : "uploading",
      source,
      fileName,
      totalBytes,
      transferMs: preTransferMs,
      clientElapsedMs: Math.max(0, performance.now() - startedAt),
    });

    let sawFirstEvent = false;
    let firstEventMs = preTransferMs;
    let startupMs: number | null = null;

    try {
      const response = await fetch(url, {
        ...init,
        method: "POST",
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const errJson = (await response.json().catch(() => ({}))) as { error?: string };
        const message = errJson.error ?? `Request failed (HTTP ${response.status}).`;
        setTelemetry((prev) => ({
          ...prev,
          phase: "error",
          clientElapsedMs: performance.now() - startedAt,
          errorMessage: message,
        }));
        setClientError(message);
        void loadUploads();
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const handleEvent = (event: ParserStreamEvent) => {
        if (!sawFirstEvent) {
          sawFirstEvent = true;
          firstEventMs = Math.max(preTransferMs, performance.now() - startedAt);
        }

        switch (event.type) {
          case "intake":
            if (event.uploadId) {
              void loadUploads();
            }
            setTelemetry((prev) => ({
              ...prev,
              phase: event.engine === "rust-native" && prev.detectMs === null ? "uploading" : "detecting",
              fileName: event.fileName,
              totalBytes: event.totalBytes ?? prev.totalBytes,
              engine: event.engine ?? prev.engine,
              compressed: event.compressed,
              transferMs: firstEventMs,
              clientElapsedMs: performance.now() - startedAt,
            }));
            break;

          case "detected": {
            const startup = Math.max(0, performance.now() - startedAt - event.detectMs);
            startupMs = startup;
            setTelemetry((prev) => ({
              ...prev,
              phase: "parsing",
              dialect: event.dialect,
              engine: event.dialect.engine ?? prev.engine,
              compressed: event.dialect.compressed,
              detectMs: event.detectMs,
              transferMs: startup,
              clientElapsedMs: performance.now() - startedAt,
            }));
            break;
          }

          case "progress":
            setTelemetry((prev) => ({
              ...prev,
              phase: "parsing",
              bytesRead: event.bytesRead,
              totalBytes: event.totalBytes ?? prev.totalBytes,
              pct: event.pct,
              rowsParsed: event.rowsParsed,
              malformedRows: event.malformedRows,
              quotedFields: event.quotedFields,
              parseMs: event.parseMs,
              profileMs: event.profileMs,
              rowsPerSec: event.rowsPerSec,
              mbPerSec: event.mbPerSec,
              clientElapsedMs: performance.now() - startedAt,
            }));
            break;

          case "parse_complete":
            setTelemetry((prev) => ({
              ...prev,
              phase: "insights",
              bytesRead: event.bytesRead,
              pct: 99,
              rowsParsed: event.rowsParsed,
              malformedRows: event.malformedRows,
              quotedFields: event.quotedFields,
              parseMs: event.parseMs,
              profileMs: event.profileMs,
              rowsPerSec: event.rowsPerSecParse,
              clientElapsedMs: performance.now() - startedAt,
            }));
            break;

          case "stage":
            setTelemetry((prev) => ({
              ...prev,
              phase: event.stage,
              clientElapsedMs: performance.now() - startedAt,
            }));
            break;

          case "complete":
            setReport(event.report);
            setTelemetry((prev) => ({
              ...prev,
              phase: "complete",
              bytesRead: event.report.summary.bytesRead,
              totalBytes: event.report.summary.fileBytes,
              pct: 100,
              rowsParsed: event.report.summary.rowCount,
              malformedRows: event.report.summary.malformedRowCount,
              quotedFields: event.report.summary.quotedFieldCount,
              rowsPerSec: event.report.timings.rowsPerSecTotal,
              mbPerSec: event.report.timings.mbPerSecTotal,
              detectMs: event.report.timings.detectMs,
              parseMs: event.report.timings.parseMs,
              profileMs: event.report.timings.profileMs,
              rulesMs: event.report.timings.rulesMs,
              insightMs: event.report.timings.insightMs,
              serverTotalMs: event.report.timings.totalMs,
              dialect: event.report.dialect,
              engine: event.report.dialect.engine ?? prev.engine,
              compressed: event.report.dialect.compressed,
              transferMs: startupMs ?? firstEventMs,
              clientElapsedMs: performance.now() - startedAt,
            }));
            void loadUploads();
            break;

          case "error":
            setTelemetry((prev) => ({
              ...prev,
              phase: "error",
              errorMessage: event.message,
              clientElapsedMs: performance.now() - startedAt,
            }));
            setClientError(event.message);
            void loadUploads();
            break;
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (line.length > 0) {
            handleEvent(JSON.parse(line) as ParserStreamEvent);
          }
          nlIdx = buffer.indexOf("\n");
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail.length > 0) {
        handleEvent(JSON.parse(tail) as ParserStreamEvent);
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        setTelemetry((prev) => ({
          ...prev,
          phase: "canceled",
          clientElapsedMs: performance.now() - startedAt,
        }));
      } else {
        const message = err instanceof Error ? err.message : "Stream connection failed.";
        setTelemetry((prev) => ({
          ...prev,
          phase: "error",
          errorMessage: message,
          clientElapsedMs: performance.now() - startedAt,
        }));
        setClientError(message);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }

  async function runChunkedUploadAndInspect(file: File) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = performance.now();
    runStartRef.current = startedAt;

    setClientError(null);
    setReport(null);
    setTelemetry({
      ...INITIAL_TELEMETRY,
      phase: "uploading",
      source: "upload",
      fileName: file.name,
      totalBytes: file.size,
    });

    try {
      const result = await uploadFileChunked({
        file,
        chunkSizeBytes,
        maxConcurrency: maxChunkConcurrency,
        signal: controller.signal,
        onProgress: (snap) => {
          setTelemetry((prev) => ({
            ...prev,
            phase: "uploading",
            bytesRead: snap.uploadedBytes,
            totalBytes: snap.totalBytes,
            pct: snap.pct,
            mbPerSec: snap.speedBytesPerSec / 1_048_576,
            transferMs: Math.max(0, performance.now() - startedAt),
            clientElapsedMs: Math.max(0, performance.now() - startedAt),
            uploadTelemetry: snap,
          }));
        },
      });

      if (controller.signal.aborted) return;
      void loadUploads();
      const qs = buildQueryParams({ uploadId: result.upload.id });
      await runStream(`/api/tools/parser-insight?${qs}`, file.name, file.size, {}, {
        controller,
        startedAt,
        source: "upload",
        uploadElapsedMs: result.elapsedMs,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        setTelemetry((prev) => ({
          ...prev,
          phase: "canceled",
          uploadTelemetry: null,
          clientElapsedMs: performance.now() - startedAt,
        }));
      } else {
        const message = err instanceof Error ? err.message : "Chunked upload failed.";
        setTelemetry((prev) => ({
          ...prev,
          phase: "error",
          errorMessage: message,
          uploadTelemetry: null,
          clientElapsedMs: performance.now() - startedAt,
        }));
        setClientError(message);
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }

  function handleSelectFile(file: File) {
    if (file.size <= 0) {
      setClientError("Selected file is empty (0 bytes).");
      return;
    }
    if (file.size > maxFileBytes) {
      const maxMb = Math.round(maxFileBytes / 1_048_576);
      const fileMb = (file.size / 1_048_576).toFixed(1);
      const message = `File is ${fileMb} MB, which exceeds the ${maxMb} MB upload limit.`;
      setClientError(message);
      setTelemetry({
        ...INITIAL_TELEMETRY,
        phase: "error",
        fileName: file.name,
        totalBytes: file.size,
        errorMessage: message,
      });
      return;
    }

    if (file.size > chunkedThresholdBytes) {
      void runChunkedUploadAndInspect(file);
      return;
    }

    const qs = buildQueryParams({ filename: file.name });
    void runStream(`/api/tools/parser-insight?${qs}`, file.name, file.size, {
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-File-Name": encodeURIComponent(file.name),
        "X-File-Size": String(file.size),
      },
      body: file,
    });
  }

  function handleRunSample(sampleId: SampleDatasetInfo["id"]) {
    const meta = samples.find((s) => s.id === sampleId);
    const qs = buildQueryParams({ sample: sampleId });
    void runStream(
      `/api/tools/parser-insight?${qs}`,
      meta?.fileName ?? `${sampleId}.csv`,
      meta?.sizeBytes || null,
      {},
    );
  }

  function handleInspectSavedUpload(upload: ParserUploadRecord) {
    const qs = buildQueryParams({ uploadId: upload.id });
    void runStream(
      `/api/tools/parser-insight?${qs}`,
      upload.original_filename,
      upload.file_size_bytes,
      {},
    );
  }

  async function handleDeleteSavedUpload(upload: ParserUploadRecord) {
    if (!window.confirm(`Delete "${upload.original_filename}" permanently?`)) return;
    setDeletingUploadId(upload.id);
    setClientError(null);
    try {
      const res = await fetch(`/api/tools/parser-insight/uploads/${upload.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { error?: string } | null;
        setClientError(json?.error ?? "Failed to delete dataset.");
        return;
      }
      await loadUploads();
    } catch (err) {
      setClientError(err instanceof Error ? err.message : "Failed to delete dataset.");
    } finally {
      setDeletingUploadId(null);
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Parser Insight</h1>
        <p className="text-sm text-muted-foreground">
          {nativeEngineAvailable
            ? "Inspect any CSV, TSV, or ZIP file with live parse timing, schema inference, and data quality checks."
            : "Inspect any CSV, TSV, or GZIP file with live parse timing, schema inference, and data quality checks."}
        </p>
      </div>

      <UploadAndControls
        options={options}
        onOptionsChange={setOptions}
        samples={samples}
        nativeEngineAvailable={nativeEngineAvailable}
        maxFileBytes={maxFileBytes}
        disabled={isRunning}
        onSelectFile={handleSelectFile}
        onRunSample={handleRunSample}
      />

      <SavedUploadsPanel
        uploads={uploads}
        quota={quota}
        loading={loadingUploads}
        disabled={isRunning}
        deletingId={deletingUploadId}
        onInspect={handleInspectSavedUpload}
        onDelete={(u) => void handleDeleteSavedUpload(u)}
      />

      {clientError && telemetry.phase !== "error" && (
        <Alert variant="destructive">
          <AlertDescription>{clientError}</AlertDescription>
        </Alert>
      )}

      <LiveTelemetryStrip telemetry={telemetry} report={report} onCancel={handleCancel} />

      {report && (
        <InsightWorkspace
          report={report}
          source={telemetry.source}
          clientTransferMs={telemetry.transferMs}
          clientElapsedMs={telemetry.clientElapsedMs}
        />
      )}
    </div>
  );
}
