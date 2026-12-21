import {
  DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
  UPLOAD_MAX_CONCURRENCY,
  type ChunkedUploadSessionInfo,
  type ParserQuotaSummary,
  type ParserUploadRecord,
  type UploadTelemetrySnapshot,
} from "./types";

const IDB_NAME = "aira_parser_uploads_v1";
const IDB_STORE = "sessions";
const IDB_VERSION = 1;
const RETRY_BACKOFF_MS = [500, 1500, 3500, 7500] as const;
const PROGRESS_EMIT_INTERVAL_MS = 100;
const EWMA_ALPHA = 0.25;

const memorySessionCache = new Map<string, CachedUploadSession>();

export interface CachedUploadSession {
  fingerprint: string;
  sessionId: string;
  fileName: string;
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
  updatedAt: number;
}

export interface UploadFileChunkedOptions {
  file: Blob & { name: string; size: number; lastModified?: number };
  chunkSizeBytes?: number;
  maxConcurrency?: number;
  signal?: AbortSignal;
  onProgress?: (snapshot: UploadTelemetrySnapshot) => void;
  fetchImpl?: typeof fetch;
  xhrFactory?: () => XhrLike;
  disableIndexedDb?: boolean;
  retryBackoffMs?: readonly number[];
}

export interface UploadFileChunkedResult {
  sessionId: string;
  upload: ParserUploadRecord;
  quota: ParserQuotaSummary;
  elapsedMs: number;
  resumedChunks: number;
}

export interface XhrLike {
  open(method: string, url: string, async?: boolean): void;
  setRequestHeader(name: string, value: string): void;
  send(body?: Blob | ArrayBuffer | ArrayBufferView | null): void;
  abort(): void;
  status: number;
  responseText: string;
  getResponseHeader(name: string): string | null;
  upload: {
    onprogress: ((evt: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
  };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  ontimeout: (() => void) | null;
}

export class ChunkUploadHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ChunkUploadHttpError";
  }
}

export function buildFileFingerprint(file: {
  name: string;
  size: number;
  lastModified?: number;
}): string {
  return `${file.name}:${file.size}:${file.lastModified ?? 0}`;
}

export function isRetryableHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status >= 520 && status <= 524)
  );
}

export function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.max(250, Math.min(15_000, Number(trimmed) * 1000));
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.max(250, Math.min(15_000, asDate - Date.now()));
  }
  return null;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const digest = await subtle.digest("SHA-256", buffer);
    const bytes = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    return hex;
  } catch {
    return null;
  }
}

function resolveAdaptiveConcurrency(requestedMax: number): number {
  const base = Math.max(1, Math.min(8, Math.trunc(requestedMax)));
  const conn = (
    globalThis.navigator as { connection?: { effectiveType?: string; saveData?: boolean } } | undefined
  )?.connection;
  if (conn?.saveData || conn?.effectiveType === "slow-2g" || conn?.effectiveType === "2g" || conn?.effectiveType === "3g") {
    return Math.min(2, base);
  }
  return base;
}

function openSessionDb(): Promise<IDBDatabase | null> {
  if (typeof globalThis.indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = globalThis.indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "fingerprint" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadCachedSession(
  fingerprint: string,
  disableIndexedDb = false,
): Promise<CachedUploadSession | null> {
  const mem = memorySessionCache.get(fingerprint);
  if (mem) return mem;
  if (disableIndexedDb) return null;

  const db = await openSessionDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(fingerprint);
      req.onsuccess = () => resolve((req.result as CachedUploadSession | undefined) ?? null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function saveCachedSession(
  entry: CachedUploadSession,
  disableIndexedDb = false,
): Promise<void> {
  memorySessionCache.set(entry.fingerprint, entry);
  if (disableIndexedDb) return;

  const db = await openSessionDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(entry);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function deleteCachedSession(
  fingerprint: string,
  disableIndexedDb = false,
): Promise<void> {
  memorySessionCache.delete(fingerprint);
  if (disableIndexedDb) return;

  const db = await openSessionDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(fingerprint);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

function makeAbortError(message = "Upload canceled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function chunkByteLen(fileSize: number, chunkSize: number, index: number): number {
  const start = index * chunkSize;
  if (start >= fileSize) return 0;
  return Math.min(chunkSize, fileSize - start);
}

function extractErrorMessage(responseText: string, fallback: string): string {
  try {
    const parsed = JSON.parse(responseText) as { error?: string };
    if (typeof parsed.error === "string" && parsed.error.trim().length > 0) {
      return parsed.error;
    }
  } catch {
    // Non-JSON response body
  }
  return fallback;
}

function sendSingleChunkXhr(opts: {
  url: string;
  body: ArrayBuffer;
  sha256: string | null;
  signal: AbortSignal;
  xhrFactory: () => XhrLike;
  onChunkProgress: (loaded: number) => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(makeAbortError());
      return;
    }

    const xhr = opts.xhrFactory();
    let settled = false;

    const cleanup = () => {
      opts.signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // Ignore abort errors on closed XHR
      }
      if (!settled) {
        settled = true;
        cleanup();
        reject(makeAbortError());
      }
    };

    opts.signal.addEventListener("abort", onAbort, { once: true });
    xhr.open("PUT", opts.url, true);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    if (opts.sha256) {
      xhr.setRequestHeader("X-Chunk-Sha256", opts.sha256);
    }

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        opts.onChunkProgress(Math.min(opts.body.byteLength, Math.max(0, evt.loaded)));
      }
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        opts.onChunkProgress(opts.body.byteLength);
        resolve();
        return;
      }
      reject(
        new ChunkUploadHttpError(
          xhr.status,
          extractErrorMessage(xhr.responseText, `Chunk upload failed (HTTP ${xhr.status}).`),
          parseRetryAfterMs(xhr.getResponseHeader("retry-after")),
        ),
      );
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ChunkUploadHttpError(0, "Network error while uploading chunk."));
    };

    xhr.ontimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ChunkUploadHttpError(408, "Chunk upload timed out."));
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };

    xhr.send(opts.body);
  });
}

export async function uploadFileChunked(
  opts: UploadFileChunkedOptions,
): Promise<UploadFileChunkedResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const xhrFactory =
    opts.xhrFactory ?? (() => new globalThis.XMLHttpRequest() as unknown as XhrLike);
  const disableIdb = opts.disableIndexedDb ?? false;
  const backoffTable = opts.retryBackoffMs ?? RETRY_BACKOFF_MS;
  const startedAt = performance.now();
  const fingerprint = buildFileFingerprint(opts.file);
  const requestedChunkSize = opts.chunkSizeBytes ?? DEFAULT_UPLOAD_CHUNK_SIZE_BYTES;

  if (opts.signal?.aborted) {
    throw makeAbortError();
  }

  let session: ChunkedUploadSessionInfo | null = null;

  // 1. Check IndexedDB cache first and validate against server manifest
  const cached = await loadCachedSession(fingerprint, disableIdb);
  if (
    cached &&
    cached.fileName === opts.file.name &&
    cached.fileSize === opts.file.size
  ) {
    try {
      const checkRes = await fetchFn(
        `/api/tools/parser-insight/uploads/sessions/${encodeURIComponent(cached.sessionId)}`,
        { signal: opts.signal, cache: "no-store" },
      );
      if (checkRes.ok) {
        const info = (await checkRes.json()) as ChunkedUploadSessionInfo;
        if (info.status === "completed" && info.upload && info.quota) {
          await deleteCachedSession(fingerprint, disableIdb);
          return {
            sessionId: info.sessionId,
            upload: info.upload,
            quota: info.quota,
            elapsedMs: Math.max(0, performance.now() - startedAt),
            resumedChunks: info.totalChunks,
          };
        }
        if (
          info.status === "uploading" &&
          info.fileSize === opts.file.size &&
          info.fileName === opts.file.name
        ) {
          session = { ...info, resumed: info.receivedChunks.length > 0 };
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      // Fall through to creating/resuming via POST /sessions
    }
  }

  // 2. Initialize or server-side resume session
  if (!session) {
    const initRes = await fetchFn("/api/tools/parser-insight/uploads/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: opts.file.name,
        fileSize: opts.file.size,
        chunkSize: requestedChunkSize,
        fingerprint,
      }),
      signal: opts.signal,
    });

    if (!initRes.ok) {
      const errJson = (await initRes.json().catch(() => ({}))) as { error?: string };
      throw new Error(errJson.error ?? `Failed to initialize upload (HTTP ${initRes.status}).`);
    }

    session = (await initRes.json()) as ChunkedUploadSessionInfo;
    await saveCachedSession(
      {
        fingerprint,
        sessionId: session.sessionId,
        fileName: session.fileName,
        fileSize: session.fileSize,
        chunkSize: session.chunkSize,
        totalChunks: session.totalChunks,
        updatedAt: Date.now(),
      },
      disableIdb,
    );
  }

  const receivedSet = new Set(session.receivedChunks);
  const resumedChunks = receivedSet.size;
  let completedBytes = 0;
  for (const idx of receivedSet) {
    completedBytes += chunkByteLen(session.fileSize, session.chunkSize, idx);
  }
  const initialResumedBytes = completedBytes;
  const pendingIndices: number[] = [];
  for (let i = 0; i < session.totalChunks; i++) {
    if (!receivedSet.has(i)) pendingIndices.push(i);
  }

  const inFlightBytes = new Map<number, number>();
  let chunksCompleted = receivedSet.size;
  let retryNotice: string | null = null;
  let lastEmitAt = 0;
  let ewmaSpeed = 0;
  let lastSampleAt = performance.now();
  let lastSampleBytes = completedBytes;
  let currentConcurrency = resolveAdaptiveConcurrency(
    opts.maxConcurrency ?? UPLOAD_MAX_CONCURRENCY,
  );
  let activeStreams = 0;

  const emitProgress = (phase: "uploading" | "assembling", force = false) => {
    if (!opts.onProgress) return;
    const now = performance.now();
    if (!force && now - lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;

    let inFlightTotal = 0;
    for (const v of inFlightBytes.values()) inFlightTotal += v;
    const uploadedBytes = Math.min(session!.fileSize, completedBytes + inFlightTotal);

    const dtSec = Math.max(0.05, (now - lastSampleAt) / 1000);
    if (now - lastSampleAt >= 150 || force) {
      const deltaBytes = Math.max(0, uploadedBytes - lastSampleBytes);
      const instSpeed = deltaBytes / dtSec;
      if (instSpeed > 0) {
        ewmaSpeed = ewmaSpeed > 0 ? EWMA_ALPHA * instSpeed + (1 - EWMA_ALPHA) * ewmaSpeed : instSpeed;
      } else if (ewmaSpeed === 0 && uploadedBytes > initialResumedBytes) {
        const totalSec = Math.max(0.05, (now - startedAt) / 1000);
        ewmaSpeed = (uploadedBytes - initialResumedBytes) / totalSec;
      }
      lastSampleAt = now;
      lastSampleBytes = uploadedBytes;
    }

    const remainingBytes = Math.max(0, session!.fileSize - uploadedBytes);
    const etaSec =
      phase === "uploading" && ewmaSpeed > 1024 ? remainingBytes / ewmaSpeed : null;
    const pct =
      session!.fileSize > 0
        ? Math.min(phase === "assembling" ? 100 : 99.5, (uploadedBytes / session!.fileSize) * 100)
        : 0;

    lastEmitAt = now;
    opts.onProgress({
      uploadedBytes,
      totalBytes: session!.fileSize,
      pct,
      speedBytesPerSec: ewmaSpeed,
      etaSec,
      chunksCompleted,
      totalChunks: session!.totalChunks,
      activeStreams,
      resumedChunks,
      retryNotice,
      phase,
    });
  };

  emitProgress("uploading", true);

  // Local controller lets any fatal chunk error (e.g. 415 on chunk 0) cancel sibling workers fast
  const batchController = new AbortController();
  let externalAborted = Boolean(opts.signal?.aborted);
  const onExternalAbort = () => {
    externalAborted = true;
    batchController.abort();
  };
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  let fatalError: Error | null = null;
  let nextCursor = 0;

  const workerLoop = async () => {
    while (true) {
      if (batchController.signal.aborted) return;
      if (activeStreams > currentConcurrency) {
        await sleepWithAbort(50, batchController.signal).catch(() => undefined);
        continue;
      }

      const queuePos = nextCursor++;
      if (queuePos >= pendingIndices.length) return;
      const chunkIndex = pendingIndices[queuePos]!;
      const start = chunkIndex * session!.chunkSize;
      const end = Math.min(session!.fileSize, start + session!.chunkSize);
      const chunkExpectedLen = end - start;

      const sliceBuf = await opts.file.slice(start, end).arrayBuffer();
      const sha256 = await sha256Hex(sliceBuf);
      const chunkUrl = `/api/tools/parser-insight/uploads/sessions/${encodeURIComponent(
        session!.sessionId,
      )}/chunks/${chunkIndex}`;

      activeStreams++;
      try {
        let attempt = 0;
        while (true) {
          try {
            await sendSingleChunkXhr({
              url: chunkUrl,
              body: sliceBuf,
              sha256,
              signal: batchController.signal,
              xhrFactory,
              onChunkProgress: (loaded) => {
                inFlightBytes.set(chunkIndex, loaded);
                emitProgress("uploading");
              },
            });
            inFlightBytes.delete(chunkIndex);
            completedBytes += chunkExpectedLen;
            chunksCompleted++;
            if (retryNotice) retryNotice = null;
            emitProgress("uploading", true);
            break;
          } catch (err) {
            inFlightBytes.delete(chunkIndex);
            if (err instanceof Error && err.name === "AbortError") {
              throw err;
            }

            const isHttp = err instanceof ChunkUploadHttpError;
            const retryable =
              isHttp && (err.status === 0 || isRetryableHttpStatus(err.status));
            if (!retryable || attempt >= backoffTable.length) {
              throw err instanceof Error ? err : new Error(String(err));
            }

            // Back off adaptive concurrency on transient failures
            currentConcurrency = Math.min(currentConcurrency, 2);
            const baseWait = err.retryAfterMs ?? backoffTable[attempt]!;
            const jitter = Math.round(baseWait * Math.random() * 0.25);
            retryNotice = `Retrying chunk ${chunkIndex + 1}/${session!.totalChunks} (attempt ${attempt + 2}/${backoffTable.length + 1})…`;
            emitProgress("uploading", true);
            attempt++;
            await sleepWithAbort(baseWait + jitter, batchController.signal);
          }
        }
      } catch (err) {
        if (!fatalError) {
          fatalError = err instanceof Error ? err : new Error(String(err));
          batchController.abort();
        }
        return;
      } finally {
        activeStreams = Math.max(0, activeStreams - 1);
      }
    }
  };

  try {
    if (pendingIndices.length > 0) {
      const workerCount = Math.min(currentConcurrency, pendingIndices.length);
      await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));
    }

    if (externalAborted || opts.signal?.aborted) {
      throw makeAbortError();
    }
    if (fatalError) {
      throw fatalError;
    }

    // 3. Finalize & verify SHA-256 on server
    emitProgress("assembling", true);
    const completeRes = await fetchFn(
      `/api/tools/parser-insight/uploads/sessions/${encodeURIComponent(session.sessionId)}/complete`,
      {
        method: "POST",
        signal: opts.signal,
      },
    );

    if (!completeRes.ok) {
      const errJson = (await completeRes.json().catch(() => ({}))) as { error?: string };
      // Content rejection or gone session should not remain cached
      if (completeRes.status === 415 || completeRes.status === 410 || completeRes.status === 404) {
        await deleteCachedSession(fingerprint, disableIdb);
      }
      throw new Error(errJson.error ?? `Failed to finalize upload (HTTP ${completeRes.status}).`);
    }

    const done = (await completeRes.json()) as {
      upload: ParserUploadRecord;
      quota: ParserQuotaSummary;
    };
    await deleteCachedSession(fingerprint, disableIdb);

    return {
      sessionId: session.sessionId,
      upload: done.upload,
      quota: done.quota,
      elapsedMs: Math.max(0, performance.now() - startedAt),
      resumedChunks,
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError" && externalAborted) {
      // Explicit user cancel: abort server session immediately to free reserved quota
      await deleteCachedSession(fingerprint, disableIdb);
      await fetchFn(
        `/api/tools/parser-insight/uploads/sessions/${encodeURIComponent(session.sessionId)}`,
        {
          method: "DELETE",
          keepalive: true,
        },
      ).catch(() => undefined);
    } else if (err instanceof ChunkUploadHttpError && (err.status === 415 || err.status === 410 || err.status === 404)) {
      await deleteCachedSession(fingerprint, disableIdb);
    }
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}
