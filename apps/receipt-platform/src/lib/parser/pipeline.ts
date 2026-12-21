import { CsvStreamParser, type ParsedRow } from "./csv-stream";
import {
  detectBomAndEncoding,
  detectUnsupportedBinary,
  isGzipMagic,
  normalizeHeaders,
  sniffDialect,
} from "./dialect";
import { CsvProfiler } from "./profiler";
import {
  MAX_CSV_BYTES,
  MAX_DECOMPRESSED_BYTES,
  SNIFF_BYTES,
  STREAM_BATCH_ROWS,
  type DelimiterOption,
  type HeaderOption,
  type ParserInsightReport,
  type ParserStreamEvent,
} from "./types";

export interface RunPipelineOptions {
  fileName: string;
  totalBytes: number | null;
  delimiter?: DelimiterOption;
  hasHeader?: HeaderOption;
  maxBytes?: number;
  progressIntervalMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: ParserStreamEvent) => void;
}

function concatUint8(chunks: Uint8Array[], totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function round(n: number, digits = 2): number {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error("Parsing canceled by client.");
    err.name = "AbortError";
    throw err;
  }
}

function prependByteChunks(
  prefixChunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onRawBytes: (n: number) => void,
): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx < prefixChunks.length) {
        controller.enqueue(prefixChunks[idx++]!);
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) {
        onRawBytes(value.byteLength);
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export async function runCsvParserPipeline(
  source: ReadableStream<Uint8Array>,
  options: RunPipelineOptions,
): Promise<ParserInsightReport> {
  const pipelineStart = performance.now();
  const maxBytes = options.maxBytes ?? MAX_CSV_BYTES;
  const progressIntervalMs = options.progressIntervalMs ?? 60;
  const emit = options.onEvent ?? (() => undefined);

  let rawBytesRead = 0;
  let decompressedBytes = 0;

  const rawReader = source.getReader();
  const initialChunks: Uint8Array[] = [];
  let initialLen = 0;

  // Read initial header/magic slice first
  while (initialLen < 4096) {
    assertNotAborted(options.signal);
    const { value, done } = await rawReader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    rawBytesRead += value.byteLength;
    if (rawBytesRead > maxBytes) {
      await rawReader.cancel();
      throw new Error(`File exceeds maximum supported size (${Math.round(maxBytes / 1_048_576)} MB).`);
    }
    initialChunks.push(value);
    initialLen += value.byteLength;
  }

  if (initialLen === 0) {
    throw new Error("CSV file is empty (0 bytes).");
  }

  const headBytes = concatUint8(initialChunks, initialLen);
  const looksGzip =
    isGzipMagic(headBytes) || options.fileName.toLowerCase().endsWith(".gz");
  const compressed: "none" | "gzip" = looksGzip ? "gzip" : "none";

  emit({
    type: "intake",
    fileName: options.fileName,
    totalBytes: options.totalBytes,
    compressed,
    engine: "ts-stream",
    elapsedMs: round(performance.now() - pipelineStart, 2),
  });

  if (!looksGzip) {
    const binaryErr = detectUnsupportedBinary(headBytes);
    if (binaryErr) {
      await rawReader.cancel();
      throw new Error(binaryErr);
    }
  }

  // Transparent gzip decompression via Web Standard DecompressionStream
  let dataStream: ReadableStream<Uint8Array>;
  if (looksGzip) {
    const replayed = prependByteChunks(initialChunks, rawReader, (n) => {
      rawBytesRead += n;
    });
    const gunzip = new DecompressionStream("gzip");
    dataStream = replayed.pipeThrough(
      gunzip as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
  } else {
    dataStream = prependByteChunks(initialChunks, rawReader, (n) => {
      rawBytesRead += n;
    });
  }

  const detectStart = performance.now();
  const dataReader = dataStream.getReader();
  const sniffChunks: Uint8Array[] = [];
  let sniffLen = 0;

  while (sniffLen < SNIFF_BYTES) {
    assertNotAborted(options.signal);
    const { value, done } = await dataReader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    decompressedBytes += value.byteLength;
    if (rawBytesRead > maxBytes || decompressedBytes > MAX_DECOMPRESSED_BYTES) {
      await dataReader.cancel();
      throw new Error(
        `Input exceeds safe size limit (${Math.round(maxBytes / 1_048_576)} MB upload / ${Math.round(MAX_DECOMPRESSED_BYTES / 1_048_576)} MB decompressed).`,
      );
    }
    sniffChunks.push(value);
    sniffLen += value.byteLength;
  }

  if (sniffLen === 0) {
    throw new Error("CSV payload is empty after decompression.");
  }

  const sniffBytes = concatUint8(sniffChunks, sniffLen);
  if (looksGzip) {
    const binaryErr = detectUnsupportedBinary(sniffBytes);
    if (binaryErr) {
      await dataReader.cancel();
      throw new Error(binaryErr);
    }
  }

  const bomInfo = detectBomAndEncoding(sniffBytes);
  const decoder = new TextDecoder(bomInfo.encoding, { fatal: false });
  const strippedSniffBytes = bomInfo.skipBytes > 0 ? sniffBytes.subarray(bomInfo.skipBytes) : sniffBytes;
  const sniffPreviewText = decoder.decode(strippedSniffBytes, { stream: true });

  const dialect = sniffDialect(sniffPreviewText, {
    delimiter: options.delimiter ?? "auto",
    hasHeader: options.hasHeader ?? "auto",
    bom: bomInfo.bom,
    encoding: bomInfo.encoding,
    compressed,
  });

  const parser = new CsvStreamParser(dialect.delimiter);
  let profiler: CsvProfiler | null = null;
  let pendingBatch: ParsedRow[] = [];
  let headerResolved = false;

  let parseMs = 0;
  let profileMs = 0;
  let detectMs = 0;
  let lastProgressEmit = performance.now();
  let emittedFirstProgress = false;

  const flushBatch = () => {
    if (!profiler || pendingBatch.length === 0) return;
    const t0 = performance.now();
    profiler.ingestBatch(pendingBatch);
    profileMs += performance.now() - t0;
    pendingBatch = [];
  };

  const handleRow = (row: ParsedRow) => {
    if (!headerResolved) {
      headerResolved = true;
      const normalized = normalizeHeaders(row.fields, dialect.hasHeader);
      dialect.blankHeaders = normalized.blankHeaders;
      dialect.duplicateHeaders = normalized.duplicateHeaders;
      dialect.estimatedHeaderCols = normalized.headers.length;
      profiler = new CsvProfiler(normalized.headers, normalized.originalHeaders, dialect);
      detectMs = round(performance.now() - detectStart, 2);
      emit({
        type: "detected",
        dialect: { ...dialect },
        headers: normalized.headers,
        detectMs,
        elapsedMs: round(performance.now() - pipelineStart, 2),
      });
      if (dialect.hasHeader) return;
    }
    pendingBatch.push(row);
  };

  const emitProgress = () => {
    if (!profiler) return;
    const now = performance.now();
    const elapsedMs = now - pipelineStart;
    const rowsParsed = profiler.rowCount + pendingBatch.length;
    const effectiveBytes = looksGzip ? rawBytesRead : decompressedBytes;
    const pct =
      options.totalBytes && options.totalBytes > 0
        ? Math.min(99, round((rawBytesRead / options.totalBytes) * 100, 1))
        : null;
    const rowsPerSec = parseMs > 0 ? Math.round((rowsParsed / parseMs) * 1000) : 0;
    const mbPerSec =
      elapsedMs > 0 ? round(effectiveBytes / 1_048_576 / (elapsedMs / 1000), 2) : 0;

    emit({
      type: "progress",
      bytesRead: rawBytesRead,
      totalBytes: options.totalBytes,
      pct,
      rowsParsed,
      malformedRows: profiler.malformedRowCount,
      quotedFields: profiler.quotedFieldCount,
      parseMs: round(parseMs, 2),
      profileMs: round(profileMs, 2),
      elapsedMs: round(elapsedMs, 2),
      rowsPerSec,
      mbPerSec,
    });
    lastProgressEmit = now;
    emittedFirstProgress = true;
  };

  // Parse the already-decoded sniff window (header + first batch of rows)
  const tSniffParse = performance.now();
  parser.push(sniffPreviewText, handleRow);
  parseMs += performance.now() - tSniffParse;
  if (pendingBatch.length >= STREAM_BATCH_ROWS) {
    flushBatch();
  }

  // Stream remaining chunks incrementally
  while (true) {
    assertNotAborted(options.signal);
    const { value, done } = await dataReader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;

    decompressedBytes += value.byteLength;
    if (rawBytesRead > maxBytes || decompressedBytes > MAX_DECOMPRESSED_BYTES) {
      await dataReader.cancel();
      throw new Error(
        `Input exceeds safe size limit (${Math.round(maxBytes / 1_048_576)} MB upload / ${Math.round(MAX_DECOMPRESSED_BYTES / 1_048_576)} MB decompressed).`,
      );
    }

    const t0 = performance.now();
    const decoded = decoder.decode(value, { stream: true });
    parser.push(decoded, handleRow);
    parseMs += performance.now() - t0;

    if (pendingBatch.length >= STREAM_BATCH_ROWS) {
      flushBatch();
    }

    const now = performance.now();
    if (!emittedFirstProgress || now - lastProgressEmit >= progressIntervalMs) {
      emitProgress();
      if (rawBytesRead >= 256 * 1024) {
        await yieldEventLoop();
      }
    }
  }

  // Flush final UTF-8 decoder bytes and parser EOF row
  const tEndParse = performance.now();
  const tail = decoder.decode();
  if (tail) parser.push(tail, handleRow);
  parser.finish(handleRow);
  parseMs += performance.now() - tEndParse;

  const activeProfiler = profiler as CsvProfiler | null;
  if (!activeProfiler) {
    throw new Error("No CSV rows or headers could be parsed from this file.");
  }

  // Flush any remaining rows into profiler
  flushBatch();
  const finalizedDetectMs = detectMs > 0 ? detectMs : round(performance.now() - detectStart, 2);
  const finalParseMs = round(parseMs, 2);
  const finalProfileMs = round(profileMs, 2);
  const rowsPerSecParse = finalParseMs > 0 ? Math.round((activeProfiler.rowCount / finalParseMs) * 1000) : 0;

  emit({
    type: "parse_complete",
    rowsParsed: activeProfiler.rowCount,
    bytesRead: rawBytesRead,
    malformedRows: activeProfiler.malformedRowCount,
    quotedFields: activeProfiler.quotedFieldCount,
    embeddedDelimiterFields: activeProfiler.embeddedDelimiterFields,
    parseMs: finalParseMs,
    profileMs: finalProfileMs,
    elapsedMs: round(performance.now() - pipelineStart, 2),
    rowsPerSecParse,
  });

  await yieldEventLoop();
  emit({
    type: "stage",
    stage: "insights",
    elapsedMs: round(performance.now() - pipelineStart, 2),
  });

  const report = activeProfiler.finalize(
    {
      detectMs: finalizedDetectMs,
      parseMs: finalParseMs,
      profileMs: finalProfileMs,
      rowsPerSecParse,
    },
    {
      fileName: options.fileName,
      fileBytes: options.totalBytes ?? rawBytesRead,
      bytesRead: rawBytesRead,
      decompressedBytes,
    },
    pipelineStart,
  );

  emit({ type: "complete", report });
  return report;
}
