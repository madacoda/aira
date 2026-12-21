import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { logger } from "@/lib/logger";
import type { ParserUploadPort, StoragePort } from "@/lib/ports";
import { detectUnsupportedBinary, isGzipMagic } from "./dialect";

const ALLOWED_PARSER_EXTENSIONS = [".csv.gz", ".csv", ".tsv", ".txt", ".gz", ".zip"] as const;

export class ParserFileEmptyError extends Error {
  constructor() {
    super("CSV file is empty (0 bytes).");
    this.name = "ParserFileEmptyError";
  }
}

export class ParserFileTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`File exceeds maximum supported size (${Math.round(maxBytes / 1_048_576)} MB).`);
    this.name = "ParserFileTooLargeError";
  }
}

export function parserExtForFilename(fileName: string): string | null {
  const lower = fileName.trim().toLowerCase();
  for (const ext of ALLOWED_PARSER_EXTENSIONS) {
    if (lower.endsWith(ext)) return ext;
  }
  return null;
}

export type ParserExtensionValidationResult =
  | { ok: true; ext: string; compression: "none" | "gzip" | "zip" }
  | { ok: false; status: 415; error: string };

export function validateParserExtension(fileName: string): ParserExtensionValidationResult {
  const ext = parserExtForFilename(fileName);
  if (!ext) {
    return {
      ok: false,
      status: 415,
      error: "Unsupported file format. Only .csv, .tsv, .txt, .csv.gz, and .zip files are allowed.",
    };
  }
  const compression = ext === ".zip" ? "zip" : ext === ".gz" || ext === ".csv.gz" ? "gzip" : "none";
  return { ok: true, ext, compression };
}

export function validateParserHeadBytes(
  head: Buffer,
  ext: string,
): { ok: true } | { ok: false; status: 415; error: string } {
  const bytesRead = head.byteLength;
  if (ext === ".zip") {
    const isPkZip =
      bytesRead >= 4 &&
      head[0] === 0x50 &&
      head[1] === 0x4b &&
      ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06));
    if (!isPkZip) {
      return { ok: false, status: 415, error: "File has .zip extension but is not a valid ZIP archive." };
    }
    return { ok: true };
  }

  if (ext === ".gz" || ext === ".csv.gz") {
    if (!isGzipMagic(head)) {
      return { ok: false, status: 415, error: "File has .gz extension but is not a valid GZIP stream." };
    }
    return { ok: true };
  }

  const binarySig = detectUnsupportedBinary(head);
  if (binarySig) {
    return {
      ok: false,
      status: 415,
      error: `Disguised binary file rejected (${binarySig}). Upload plain UTF-8/UTF-16 text CSV/TSV only.`,
    };
  }

  // Reject ELF / PE executables or raw GZIP/binary streams disguised as .csv
  if (
    (bytesRead >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) ||
    (bytesRead >= 2 && head[0] === 0x4d && head[1] === 0x5a) ||
    isGzipMagic(head)
  ) {
    return {
      ok: false,
      status: 415,
      error: "Disguised binary or executable file rejected. Upload plain text CSV/TSV only.",
    };
  }

  const hasUtf16Bom =
    bytesRead >= 2 &&
    ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff));
  if (!hasUtf16Bom && head.includes(0x00)) {
    return {
      ok: false,
      status: 415,
      error: "File contains binary NUL bytes and cannot be parsed as plain text CSV/TSV.",
    };
  }

  return { ok: true };
}

export type ParserFileValidationResult =
  | { ok: true; ext: string; compression: "none" | "gzip" | "zip" }
  | { ok: false; status: 400 | 413 | 415; error: string };

export async function validateParserUploadFile(
  filePath: string,
  fileName: string,
  sizeBytes: number,
  maxFileBytes: number,
): Promise<ParserFileValidationResult> {
  if (sizeBytes <= 0) {
    return { ok: false, status: 400, error: "Uploaded dataset file is empty." };
  }
  if (sizeBytes > maxFileBytes) {
    return {
      ok: false,
      status: 413,
      error: `File exceeds maximum supported size (${Math.round(maxFileBytes / 1_048_576)} MB).`,
    };
  }

  const extCheck = validateParserExtension(fileName);
  if (!extCheck.ok) {
    return extCheck;
  }

  const fh = await open(/*turbopackIgnore: true*/ filePath, "r");
  const head = Buffer.alloc(4096);
  let bytesRead = 0;
  try {
    const res = await fh.read(head, 0, head.length, 0);
    bytesRead = res.bytesRead;
  } finally {
    await fh.close();
  }

  const headCheck = validateParserHeadBytes(head.subarray(0, bytesRead), extCheck.ext);
  if (!headCheck.ok) {
    return headCheck;
  }

  return extCheck;
}

export async function spoolAndHashStreamToTempFile(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ tmpPath: string; bytesWritten: number; sha256: string }> {
  const tmpPath = path.join(/*turbopackIgnore: true*/ os.tmpdir(), `aira-csv-${randomUUID()}.tmp`);
  const out = createWriteStream(/*turbopackIgnore: true*/ tmpPath, { highWaterMark: 64 * 1024 });
  const hash = createHash("sha256");
  const reader = stream.getReader();
  let bytesWritten = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel();
        const err = new Error("Upload canceled by client.");
        err.name = "AbortError";
        throw err;
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      bytesWritten += value.byteLength;
      if (bytesWritten > maxBytes) {
        await reader.cancel();
        throw new ParserFileTooLargeError(maxBytes);
      }

      hash.update(value);
      if (!out.write(value)) {
        await new Promise<void>((resolve, reject) => {
          out.once("drain", resolve);
          out.once("error", reject);
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (bytesWritten === 0) {
      throw new ParserFileEmptyError();
    }

    return { tmpPath, bytesWritten, sha256: hash.digest("hex") };
  } catch (err) {
    out.destroy();
    await unlink(/*turbopackIgnore: true*/ tmpPath).catch(() => undefined);
    throw err;
  }
}

const g = globalThis as typeof globalThis & { __airaActiveParserJobs?: number };

export function tryAcquireParserSlot(maxConcurrent: number): (() => void) | null {
  const active = g.__airaActiveParserJobs ?? 0;
  if (active >= Math.max(1, maxConcurrent)) return null;
  g.__airaActiveParserJobs = active + 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    g.__airaActiveParserJobs = Math.max(0, (g.__airaActiveParserJobs ?? 1) - 1);
  };
}

export async function cleanupOrphanedParserUploads(
  storage: StoragePort,
  parserUploads: ParserUploadPort,
  opts?: { minAgeMs?: number },
): Promise<number> {
  if (!storage.listKeysUnder) return 0;
  const minAgeMs = opts?.minAgeMs ?? 5 * 60 * 1000;
  const cutoff = Date.now() - minAgeMs;
  const [diskFiles, dbRows] = await Promise.all([
    storage.listKeysUnder("parser-uploads"),
    parserUploads.listUploads(500),
  ]);
  const knownKeys = new Set(dbRows.map((row) => row.storage_object_key));
  let removed = 0;

  for (const file of diskFiles) {
    if (knownKeys.has(file.key)) continue;
    if (file.mtimeMs > cutoff) continue;
    await storage.delete(file.key).catch(() => undefined);
    removed++;
  }
  if (removed > 0) {
    logger.info("Cleaned up orphaned parser upload files", { removed });
  }
  return removed;
}
