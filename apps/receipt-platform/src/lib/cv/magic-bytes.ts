import { createHash } from "node:crypto";
import sharp from "sharp";

// Match preprocess.ts: single-threaded libvips avoids Bun/glibc arena bloat and Windows thread races
sharp.concurrency(1);
sharp.cache(false);

// ponytail: 35-line pure Uint8Array sniffer replaces file-type package for the 5 allowed receipt formats.
// ceiling: detects JPEG/PNG/WebP/PDF/HEIC/HEIF only. upgrade: add file-type if arbitrary document formats are needed.

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_IMAGE_PIXELS = 25_000_000; // 25 MP decompression bomb guard
export const MIN_IMAGE_DIM = 32;
export const MAX_IMAGE_DIM = 10_000;

export type DetectedReceiptMime =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "image/heic"
  | "application/pdf";

export function detectMagicMime(bytes: Uint8Array): DetectedReceiptMime | null {
  if (bytes.length < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  // PDF: %PDF-
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return "application/pdf";
  }

  // HEIC / HEIF ISO BMFF: ....ftyp(heic|heix|hevc|hevx|heim|heis|mif1|msf1)
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(brand)) {
      return "image/heic";
    }
  }

  return null;
}

export function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function extensionForMime(mime: DetectedReceiptMime): string {
  switch (mime) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/heic":
      return "heic";
    case "application/pdf":
      return "pdf";
  }
}

export interface FileValidationResult {
  ok: true;
  mime: DetectedReceiptMime;
  sha256: string;
  sizeBytes: number;
  ext: string;
}

export interface FileValidationError {
  ok: false;
  status: 400 | 413 | 415;
  error: string;
}

export function validateReceiptBuffer(buffer: Buffer): FileValidationResult | FileValidationError {
  if (buffer.byteLength === 0) {
    return { ok: false, status: 400, error: "Uploaded file is empty." };
  }
  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    return { ok: false, status: 413, error: `File exceeds ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit.` };
  }
  const mime = detectMagicMime(buffer);
  if (!mime) {
    return {
      ok: false,
      status: 415,
      error: "Unsupported file format. Only valid JPEG, PNG, WebP, HEIC, or PDF receipts are accepted.",
    };
  }
  return {
    ok: true,
    mime,
    sha256: sha256Hex(buffer),
    sizeBytes: buffer.byteLength,
    ext: extensionForMime(mime),
  };
}

export type DeepMediaValidationResult =
  | { ok: true; width?: number; height?: number }
  | { ok: false; status: 415 | 422; error: string };

const EXPECTED_SHARP_FORMAT: Record<Exclude<DetectedReceiptMime, "application/pdf">, string> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heif",
};

function validateImageDimensions(width?: number, height?: number): string | null {
  if (!width || !height || width < MIN_IMAGE_DIM || height < MIN_IMAGE_DIM) {
    return `Image dimensions too small (minimum ${MIN_IMAGE_DIM}x${MIN_IMAGE_DIM} pixels).`;
  }
  if (width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM || width * height > MAX_IMAGE_PIXELS) {
    return `Image exceeds maximum supported resolution (${MAX_IMAGE_PIXELS / 1_000_000} MP / ${MAX_IMAGE_DIM}px side).`;
  }
  return null;
}

export async function validateReceiptMediaDeep(
  buffer: Buffer,
  mime: DetectedReceiptMime,
): Promise<DeepMediaValidationResult> {
  if (mime === "application/pdf") {
    if (buffer.byteLength < 64) {
      return { ok: false, status: 422, error: "PDF file is truncated or invalid." };
    }
    const header = buffer.subarray(0, 16).toString("latin1");
    if (!/^%PDF-(?:1\.[0-7]|2\.0)/.test(header)) {
      return { ok: false, status: 422, error: "Invalid PDF header version." };
    }
    const tailSlice = buffer.subarray(Math.max(0, buffer.byteLength - 4096)).toString("latin1");
    if (!tailSlice.includes("%%EOF")) {
      return { ok: false, status: 422, error: "PDF file appears truncated (missing %%EOF trailer)." };
    }
    const fullLatin1 = buffer.toString("latin1");
    if (/\/Encrypt(?:\s+\d+\s+\d+\s+R|\s*<<)/.test(fullLatin1)) {
      return { ok: false, status: 422, error: "Password-protected or encrypted PDFs are not supported." };
    }
    return { ok: true };
  }

  if (mime === "image/heic") {
    if (buffer.byteLength < 32) {
      return { ok: false, status: 422, error: "HEIC file is truncated or invalid." };
    }
    const boxSize = buffer.readUInt32BE(0);
    if (boxSize < 16 || boxSize > buffer.byteLength) {
      return { ok: false, status: 422, error: "Malformed HEIC ISO BMFF container header." };
    }
    try {
      const meta = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "error" }).metadata();
      if (meta.format !== EXPECTED_SHARP_FORMAT[mime]) {
        return { ok: false, status: 415, error: "File contents do not match HEIC image format." };
      }
      const dimErr = validateImageDimensions(meta.width, meta.height);
      if (dimErr) return { ok: false, status: 422, error: dimErr };
      return { ok: true, width: meta.width, height: meta.height };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/No decoding plugin|Unsupported compression/i.test(msg)) {
        return { ok: true };
      }
      return { ok: false, status: 422, error: "Corrupt or oversized HEIC image." };
    }
  }

  try {
    const opts = { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "error" as const };
    const meta = await sharp(buffer, opts).metadata();
    if (meta.format !== EXPECTED_SHARP_FORMAT[mime]) {
      return { ok: false, status: 415, error: `Uploaded file does not decode as ${mime}.` };
    }
    const dimErr = validateImageDimensions(meta.width, meta.height);
    if (dimErr) return { ok: false, status: 422, error: dimErr };
    await sharp(buffer, opts).stats();
    return { ok: true, width: meta.width, height: meta.height };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Input image exceeds pixel limit/i.test(msg)) {
      return { ok: false, status: 422, error: `Image exceeds maximum supported resolution (${MAX_IMAGE_PIXELS / 1_000_000} MP).` };
    }
    return { ok: false, status: 422, error: "Uploaded image is corrupt or unreadable." };
  }
}
