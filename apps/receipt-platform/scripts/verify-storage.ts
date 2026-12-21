import { detectMagicMime, sha256Hex } from "../src/lib/cv/magic-bytes";
import { closePool, getPool } from "../src/lib/db";
import { getEnv } from "../src/lib/env";
import { LocalStorageAdapter } from "../src/lib/storage/local";

interface StorageAuditRow {
  id: string;
  merchant_name: string;
  file_object_key: string;
  thumbnail_key: string | null;
  file_sha256: string;
  file_size_bytes: string | number;
  file_mime_type: string;
}

async function main() {
  const env = getEnv();
  const storage = new LocalStorageAdapter(env.UPLOAD_DIR);
  const pool = getPool(env.DATABASE_URL);

  try {
    const res = await pool.query<StorageAuditRow>(
      `SELECT id, merchant_name, file_object_key, thumbnail_key, file_sha256, file_size_bytes, file_mime_type
       FROM receipts
       ORDER BY created_at DESC`,
    );

    let originalsOk = 0;
    let thumbsOk = 0;
    let missing = 0;
    let corrupt = 0;

    for (const row of res.rows) {
      const exists = await storage.exists(row.file_object_key);
      if (!exists) {
        missing++;
        console.error(`[MISSING] ${row.id} (${row.merchant_name || "blank"}) -> ${row.file_object_key}`);
      } else {
        const buf = await storage.get(row.file_object_key);
        const expectedSize = Number(row.file_size_bytes);
        const actualSha = sha256Hex(buf);
        const actualMime = detectMagicMime(buf);
        const sizeMatch = buf.byteLength === expectedSize;
        const shaMatch = actualSha === row.file_sha256;
        const mimeMatch = actualMime === row.file_mime_type;

        if (sizeMatch && shaMatch && mimeMatch) {
          originalsOk++;
        } else {
          corrupt++;
          console.error(
            `[CORRUPT] ${row.id}: size=${buf.byteLength}/${expectedSize} sha=${actualSha === row.file_sha256 ? "ok" : "mismatch"} mime=${actualMime ?? "unknown"}/${row.file_mime_type}`,
          );
        }
      }

      if (row.thumbnail_key) {
        if (await storage.exists(row.thumbnail_key)) {
          thumbsOk++;
        } else {
          missing++;
          console.error(`[MISSING THUMB] ${row.id} -> ${row.thumbnail_key}`);
        }
      }
    }

    console.log(
      JSON.stringify({
        rootDir: storage.rootDir,
        total: res.rows.length,
        originals_ok: originalsOk,
        thumbs_ok: thumbsOk,
        missing,
        corrupt,
      }),
    );

    if (missing > 0 || corrupt > 0) {
      process.exitCode = 1;
    }
  } finally {
    await closePool();
  }
}

await main();
