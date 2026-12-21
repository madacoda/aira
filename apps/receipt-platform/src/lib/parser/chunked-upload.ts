import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { getEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import type {
  ActorContext,
  ParserUploadSessionPort,
  ParserUploadSessionRecord,
  StoragePort,
} from "@/lib/ports";
import {
  DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
  MAX_UPLOAD_CHUNK_SIZE_BYTES,
  MIN_UPLOAD_CHUNK_SIZE_BYTES,
  UPLOAD_CHUNK_ALIGNMENT_BYTES,
} from "./types";
import { validateParserHeadBytes, validateParserUploadFile } from "./upload-store";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const STREAM_HIGH_WATER_MARK = 256 * 1024;
const HEAD_CAPTURE_BYTES = 4096;

export function sanitizeUploadFileName(raw: string, fallback = "upload.csv"): string {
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

export function normalizeChunkSize(requestedBytes?: number): number {
  if (
    requestedBytes === undefined ||
    requestedBytes === null ||
    !Number.isFinite(requestedBytes) ||
    requestedBytes <= 0
  ) {
    return DEFAULT_UPLOAD_CHUNK_SIZE_BYTES;
  }
  const clamped = Math.max(
    MIN_UPLOAD_CHUNK_SIZE_BYTES,
    Math.min(MAX_UPLOAD_CHUNK_SIZE_BYTES, Math.trunc(requestedBytes)),
  );
  const aligned =
    Math.floor(clamped / UPLOAD_CHUNK_ALIGNMENT_BYTES) * UPLOAD_CHUNK_ALIGNMENT_BYTES;
  return Math.max(MIN_UPLOAD_CHUNK_SIZE_BYTES, aligned);
}

export function computeChunkPlan(
  fileSize: number,
  chunkSize: number,
): { chunkSize: number; totalChunks: number } {
  const safeChunkSize = normalizeChunkSize(chunkSize);
  const totalChunks = Math.max(1, Math.ceil(fileSize / safeChunkSize));
  return { chunkSize: safeChunkSize, totalChunks };
}

export function expectedChunkByteLength(
  fileSize: number,
  chunkSize: number,
  chunkIndex: number,
): number {
  const start = chunkIndex * chunkSize;
  if (start >= fileSize || chunkIndex < 0) return 0;
  return Math.min(chunkSize, fileSize - start);
}

export function partFileName(chunkIndex: number): string {
  return `part-${String(chunkIndex).padStart(6, "0")}.bin`;
}

export function canAccessUploadSession(
  actor: Pick<ActorContext, "id" | "email" | "role" | "is_local_dev">,
  session: Pick<ParserUploadSessionRecord, "uploaded_by_user_id" | "uploaded_by_email">,
  allowAdminOverride = false,
): boolean {
  if (allowAdminOverride && actor.role === "admin") return true;
  if (session.uploaded_by_user_id) {
    return Boolean(actor.id && actor.id === session.uploaded_by_user_id);
  }
  return Boolean(
    actor.is_local_dev &&
      !actor.id &&
      actor.email.trim().toLowerCase() === session.uploaded_by_email.trim().toLowerCase(),
  );
}

export function getStagingRootDir(storage: StoragePort): string {
  if (storage.getAbsolutePath) {
    return storage.getAbsolutePath(".staging");
  }
  return path.resolve(/*turbopackIgnore: true*/ getEnv().UPLOAD_DIR, ".staging");
}

export function getSessionStagingDir(storage: StoragePort, sessionId: string): string {
  if (!UUID_RE.test(sessionId)) {
    throw new Error(`Invalid upload session UUID: ${sessionId}`);
  }
  const root = path.resolve(/*turbopackIgnore: true*/ getStagingRootDir(storage));
  const resolved = path.resolve(/*turbopackIgnore: true*/ root, sessionId);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error(`Staging path traversal rejected: ${sessionId}`);
  }
  return resolved;
}

export function buildParserStorageKey(
  uploadedByUserId: string | null,
  uploadId: string,
  fileExt: string,
): string {
  const ownerDir = uploadedByUserId && UUID_RE.test(uploadedByUserId) ? uploadedByUserId : "local-dev";
  return `parser-uploads/${ownerDir}/${uploadId}${fileExt}`;
}

export async function verifyPresentChunksOnDisk(
  storage: StoragePort,
  sessionId: string,
  fileSize: number,
  chunkSize: number,
  candidateIndices: number[],
): Promise<number[]> {
  if (candidateIndices.length === 0) return [];
  const dir = getSessionStagingDir(storage, sessionId);
  const unique = [...new Set(candidateIndices)].sort((a, b) => a - b);
  const verified: number[] = [];

  for (const idx of unique) {
    const expected = expectedChunkByteLength(fileSize, chunkSize, idx);
    if (expected <= 0) continue;
    try {
      const st = await stat(/*turbopackIgnore: true*/ path.join(dir, partFileName(idx)));
      if (st.isFile() && st.size === expected) {
        verified.push(idx);
      }
    } catch {
      // Missing or unreadable chunk must be re-uploaded
    }
  }
  return verified;
}

export type WriteVerifiedChunkResult =
  | { ok: true; bytesWritten: number; sha256: string }
  | { ok: false; status: 400 | 413 | 415 | 422 | 499; error: string };

function waitForDrain(out: NodeJS.WritableStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      out.removeListener("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      out.removeListener("drain", onDrain);
      reject(err);
    };
    out.once("drain", onDrain);
    out.once("error", onError);
  });
}

export async function writeVerifiedChunk(opts: {
  storage: StoragePort;
  sessionId: string;
  chunkIndex: number;
  expectedBytes: number;
  fileExt: string;
  expectedSha256?: string | null;
  stream: ReadableStream<Uint8Array>;
  signal?: AbortSignal;
}): Promise<WriteVerifiedChunkResult> {
  if (opts.expectedBytes <= 0) {
    return { ok: false, status: 400, error: "Invalid chunk index or empty expected chunk length." };
  }
  if (opts.expectedSha256 && !SHA256_HEX_RE.test(opts.expectedSha256)) {
    return { ok: false, status: 400, error: "Invalid X-Chunk-Sha256 header format." };
  }

  const dir = getSessionStagingDir(opts.storage, opts.sessionId);
  await mkdir(/*turbopackIgnore: true*/ dir, { recursive: true });

  const finalPartPath = path.join(dir, partFileName(opts.chunkIndex));
  const tmpPartPath = path.join(dir, `${partFileName(opts.chunkIndex)}.${randomUUID()}.tmp`);
  const out = createWriteStream(/*turbopackIgnore: true*/ tmpPartPath, {
    highWaterMark: STREAM_HIGH_WATER_MARK,
  });
  const hash = createHash("sha256");
  const reader = opts.stream.getReader();

  let bytesWritten = 0;
  let headCaptured = 0;
  const headBuf = opts.chunkIndex === 0 ? Buffer.alloc(HEAD_CAPTURE_BYTES) : null;

  try {
    while (true) {
      if (opts.signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        out.destroy();
        await rm(/*turbopackIgnore: true*/ tmpPartPath, { force: true }).catch(() => undefined);
        return { ok: false, status: 499, error: "Chunk upload canceled." };
      }

      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      bytesWritten += value.byteLength;
      if (bytesWritten > opts.expectedBytes) {
        await reader.cancel().catch(() => undefined);
        out.destroy();
        await rm(/*turbopackIgnore: true*/ tmpPartPath, { force: true }).catch(() => undefined);
        return {
          ok: false,
          status: 413,
          error: `Chunk ${opts.chunkIndex} exceeded expected length of ${opts.expectedBytes} bytes.`,
        };
      }

      hash.update(value);
      if (headBuf && headCaptured < HEAD_CAPTURE_BYTES) {
        const take = Math.min(value.byteLength, HEAD_CAPTURE_BYTES - headCaptured);
        headBuf.set(value.subarray(0, take), headCaptured);
        headCaptured += take;
      }

      if (!out.write(value)) {
        await waitForDrain(out);
      }
    }

    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (bytesWritten !== opts.expectedBytes) {
      await rm(/*turbopackIgnore: true*/ tmpPartPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        status: 400,
        error: `Chunk ${opts.chunkIndex} length mismatch: expected ${opts.expectedBytes} bytes, received ${bytesWritten}.`,
      };
    }

    const digestHex = hash.digest("hex");
    if (opts.expectedSha256) {
      const got = Buffer.from(digestHex, "hex");
      const want = Buffer.from(opts.expectedSha256.toLowerCase(), "hex");
      if (got.length !== want.length || !timingSafeEqual(got, want)) {
        await rm(/*turbopackIgnore: true*/ tmpPartPath, { force: true }).catch(() => undefined);
        return { ok: false, status: 422, error: "Chunk SHA-256 checksum mismatch." };
      }
    }

    if (headBuf) {
      const headCheck = validateParserHeadBytes(headBuf.subarray(0, headCaptured), opts.fileExt);
      if (!headCheck.ok) {
        await rm(/*turbopackIgnore: true*/ tmpPartPath, { force: true }).catch(() => undefined);
        return { ok: false, status: 415, error: headCheck.error };
      }
    }

    await rename(/*turbopackIgnore: true*/ tmpPartPath, /*turbopackIgnore: true*/ finalPartPath);
    return { ok: true, bytesWritten, sha256: digestHex };
  } catch (err) {
    out.destroy();
    await rm(/*turbopackIgnore: true*/ tmpPartPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export type AssembleVerifiedUploadResult =
  | {
      ok: true;
      uploadId: string;
      storageKey: string;
      finalPath: string;
      sha256: string;
      bytesWritten: number;
      compression: "none" | "gzip" | "zip";
      reusedSingleChunk: boolean;
      sourcePartPath?: string;
    }
  | { ok: false; status: 409; error: string; missingChunks: number[] }
  | { ok: false; status: 413 | 415 | 400; error: string };

async function hashFileStreaming(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(/*turbopackIgnore: true*/ filePath, {
    highWaterMark: STREAM_HIGH_WATER_MARK,
  });
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function appendPartToStream(
  partPath: string,
  out: NodeJS.WritableStream,
  hash: ReturnType<typeof createHash>,
): Promise<number> {
  let bytes = 0;
  const src = createReadStream(/*turbopackIgnore: true*/ partPath, {
    highWaterMark: STREAM_HIGH_WATER_MARK,
  });
  for await (const chunk of src) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.byteLength;
    hash.update(buf);
    if (!out.write(buf)) {
      await waitForDrain(out);
    }
  }
  return bytes;
}

export async function assembleVerifiedUpload(opts: {
  storage: StoragePort;
  session: Pick<
    ParserUploadSessionRecord,
    "id" | "uploaded_by_user_id" | "original_filename" | "file_ext" | "file_size_bytes" | "chunk_size_bytes" | "total_chunks"
  >;
  maxFileBytes: number;
}): Promise<AssembleVerifiedUploadResult> {
  const { storage, session, maxFileBytes } = opts;
  const dir = getSessionStagingDir(storage, session.id);

  const missingChunks: number[] = [];
  for (let i = 0; i < session.total_chunks; i++) {
    const expected = expectedChunkByteLength(session.file_size_bytes, session.chunk_size_bytes, i);
    try {
      const st = await stat(/*turbopackIgnore: true*/ path.join(dir, partFileName(i)));
      if (!st.isFile() || st.size !== expected) missingChunks.push(i);
    } catch {
      missingChunks.push(i);
    }
  }
  if (missingChunks.length > 0) {
    return {
      ok: false,
      status: 409,
      error: `Upload is missing ${missingChunks.length} chunk(s). Resume uploading before completing.`,
      missingChunks,
    };
  }

  const uploadId = randomUUID();
  const storageKey = buildParserStorageKey(session.uploaded_by_user_id, uploadId, session.file_ext);
  const finalPath = storage.getAbsolutePath
    ? storage.getAbsolutePath(storageKey)
    : path.resolve(/*turbopackIgnore: true*/ getEnv().UPLOAD_DIR, storageKey);
  await mkdir(/*turbopackIgnore: true*/ path.dirname(finalPath), { recursive: true });

  // Fast path: single chunk avoids copying bytes across disk
  if (session.total_chunks === 1) {
    const part0 = path.join(dir, partFileName(0));
    const check = await validateParserUploadFile(
      part0,
      session.original_filename,
      session.file_size_bytes,
      maxFileBytes,
    );
    if (!check.ok) {
      return { ok: false, status: check.status, error: check.error };
    }
    const sha256 = await hashFileStreaming(part0);
    await rename(/*turbopackIgnore: true*/ part0, /*turbopackIgnore: true*/ finalPath);
    return {
      ok: true,
      uploadId,
      storageKey,
      finalPath,
      sha256,
      bytesWritten: session.file_size_bytes,
      compression: check.compression,
      reusedSingleChunk: true,
      sourcePartPath: part0,
    };
  }

  const tmpFinal = `${finalPath}.${randomUUID()}.tmp`;
  const out = createWriteStream(/*turbopackIgnore: true*/ tmpFinal, {
    highWaterMark: STREAM_HIGH_WATER_MARK,
  });
  const hash = createHash("sha256");
  let bytesWritten = 0;

  try {
    for (let i = 0; i < session.total_chunks; i++) {
      bytesWritten += await appendPartToStream(path.join(dir, partFileName(i)), out, hash);
    }
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (bytesWritten !== session.file_size_bytes) {
      await rm(/*turbopackIgnore: true*/ tmpFinal, { force: true }).catch(() => undefined);
      return {
        ok: false,
        status: 400,
        error: `Assembled file size mismatch: expected ${session.file_size_bytes} bytes, got ${bytesWritten}.`,
      };
    }

    const check = await validateParserUploadFile(
      tmpFinal,
      session.original_filename,
      bytesWritten,
      maxFileBytes,
    );
    if (!check.ok) {
      await rm(/*turbopackIgnore: true*/ tmpFinal, { force: true }).catch(() => undefined);
      return { ok: false, status: check.status, error: check.error };
    }

    await rename(/*turbopackIgnore: true*/ tmpFinal, /*turbopackIgnore: true*/ finalPath);
    return {
      ok: true,
      uploadId,
      storageKey,
      finalPath,
      sha256: hash.digest("hex"),
      bytesWritten,
      compression: check.compression,
      reusedSingleChunk: false,
    };
  } catch (err) {
    out.destroy();
    await rm(/*turbopackIgnore: true*/ tmpFinal, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function removeSessionStagingDir(
  storage: StoragePort,
  sessionId: string,
): Promise<void> {
  if (!UUID_RE.test(sessionId)) return;
  const dir = getSessionStagingDir(storage, sessionId);
  await rm(/*turbopackIgnore: true*/ dir, { recursive: true, force: true }).catch(() => undefined);
}

export async function cleanupExpiredUploadSessions(
  storage: StoragePort,
  sessionsRepo: ParserUploadSessionPort,
  opts?: { staleCompletingMinutes?: number; minOrphanAgeMs?: number },
): Promise<{ expiredCount: number; orphanDirsRemoved: number }> {
  const expiredIds = await sessionsRepo.purgeExpiredUploadSessions(
    opts?.staleCompletingMinutes ?? 15,
  );
  for (const id of expiredIds) {
    await removeSessionStagingDir(storage, id);
  }

  let orphanDirsRemoved = 0;
  const stagingRoot = getStagingRootDir(storage);
  const minOrphanAgeMs = opts?.minOrphanAgeMs ?? 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - minOrphanAgeMs;

  try {
    const entries = await readdir(/*turbopackIgnore: true*/ stagingRoot, { withFileTypes: true });
    if (entries.length > 0) {
      const activeIds = new Set(await sessionsRepo.listActiveUploadSessionIds());
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (activeIds.has(entry.name)) continue;
        const full = path.join(stagingRoot, entry.name);
        try {
          const st = await stat(/*turbopackIgnore: true*/ full);
          if (st.mtimeMs <= cutoff) {
            await rm(/*turbopackIgnore: true*/ full, { recursive: true, force: true });
            orphanDirsRemoved++;
          }
        } catch {
          // Directory disappeared concurrently
        }
      }
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== "ENOENT") {
      throw err;
    }
  }

  if (expiredIds.length > 0 || orphanDirsRemoved > 0) {
    logger.info("Cleaned up expired/orphaned parser upload sessions", {
      expired_sessions: expiredIds.length,
      orphan_dirs_removed: orphanDirsRemoved,
    });
  }
  return { expiredCount: expiredIds.length, orphanDirsRemoved };
}
