import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { logger } from "../logger";
import type { ReceiptQueryPort, StoragePort } from "../ports";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;
const CACHE_HEADERS = "private, max-age=3600";

export async function serveReceiptFile(
  req: NextRequest,
  id: string,
  deps: {
    queries: Pick<ReceiptQueryPort, "getReceiptDetail">;
    storage: StoragePort;
    userId: string;
    headOnly?: boolean;
  },
): Promise<NextResponse> {
  if (!UUID_RE.test(id)) {
    return NextResponse.json({ error: "Invalid receipt UUID." }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const detail = await deps.queries.getReceiptDetail(deps.userId, id);
  if (!detail) {
    return NextResponse.json({ error: "Receipt not found." }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const requestedThumb = req.nextUrl.searchParams.get("variant") === "thumb";
  const wantRaw = req.nextUrl.searchParams.get("raw") === "1";

  let bytes: Buffer | null = null;
  let mime = detail.file_mime_type;
  let servedThumb = false;
  let etagSuffix = "";

  if (requestedThumb && detail.thumbnail_key) {
    try {
      bytes = await deps.storage.get(detail.thumbnail_key);
      mime = "image/webp";
      servedThumb = true;
      etagSuffix = "-thumb";
    } catch (err) {
      logger.warn("Stored receipt thumbnail missing; checking fallback", {
        receipt_id: id,
        key: detail.thumbnail_key,
        variant: "thumb",
        error: err instanceof Error ? err.message : String(err),
      });
      if (detail.file_mime_type === "application/pdf") {
        return NextResponse.json(
          { error: "Stored receipt thumbnail not found." },
          { status: 404, headers: NO_STORE_HEADERS },
        );
      }
    }
  }

  if (!bytes) {
    const key = detail.file_object_key;
    try {
      bytes = await deps.storage.get(key);
      mime = detail.file_mime_type;
      servedThumb = false;
      etagSuffix = "";
    } catch (err) {
      logger.warn("Stored receipt file missing", {
        receipt_id: id,
        key,
        variant: requestedThumb ? "thumb" : "original",
        error: err instanceof Error ? err.message : String(err),
      });
      return NextResponse.json(
        { error: "Stored receipt file not found." },
        { status: 404, headers: NO_STORE_HEADERS },
      );
    }
  }

  if (!servedThumb && mime === "image/heic" && !wantRaw) {
    try {
      bytes = await sharp(bytes).rotate().jpeg({ quality: 90 }).toBuffer();
      mime = "image/jpeg";
      etagSuffix = "-jpeg";
    } catch (err) {
      logger.warn("HEIC transcoding failed; attempting thumbnail fallback", {
        receipt_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
      if (detail.thumbnail_key) {
        try {
          bytes = await deps.storage.get(detail.thumbnail_key);
          mime = "image/webp";
          servedThumb = true;
          etagSuffix = "-thumb";
        } catch {
          // Serve original HEIC bytes when neither transcoding nor thumbnail is available
        }
      }
    }
  }

  const etag = `"${detail.file_sha256}${etagSuffix}"`;
  if (req.headers.get("if-none-match") === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        etag,
        "cache-control": CACHE_HEADERS,
      },
    });
  }

  return new NextResponse(deps.headOnly ? null : new Uint8Array(bytes), {
    status: 200,
    headers: {
      "content-type": mime,
      "content-length": String(bytes.byteLength),
      "content-disposition": "inline",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": CACHE_HEADERS,
      etag,
    },
  });
}
