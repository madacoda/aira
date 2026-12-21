import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { PgHardeningRepository } from "../../src/lib/db/hardening-repository";
import {
  assembleVerifiedUpload,
  cleanupExpiredUploadSessions,
  writeVerifiedChunk,
} from "../../src/lib/parser/chunked-upload";
import { LocalStorageAdapter } from "../../src/lib/storage/local";

const dbUrl = process.env.DATABASE_URL;
const shouldRun = Boolean(dbUrl && /receipt_test/i.test(dbUrl));

function toStream(buf: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(buf);
      c.close();
    },
  });
}

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe.skipIf(!shouldRun)("PG17 Resumable Chunked Upload Integration", () => {
  let pool: Pool;
  let repo: PgHardeningRepository;
  let rootDir = "";
  let storage: LocalStorageAdapter;
  const createdSessionIds: string[] = [];
  const createdUploadIds: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: dbUrl, max: 6 });
    repo = new PgHardeningRepository(pool);
    rootDir = await mkdtemp(path.join(tmpdir(), "aira-chunk-pg-"));
    storage = new LocalStorageAdapter(rootDir);
  });

  afterAll(async () => {
    for (const sid of createdSessionIds) {
      await pool?.query("DELETE FROM parser_upload_sessions WHERE id = $1::uuid", [sid]).catch(() => undefined);
    }
    for (const uid of createdUploadIds) {
      await pool?.query("DELETE FROM parser_uploads WHERE id = $1::uuid", [uid]).catch(() => undefined);
    }
    await pool?.end();
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
  });

  test("full session init -> parallel chunks -> resume -> lock -> assemble -> finalize -> quota -> expire", async () => {
    const chunkSize = 256 * 1024;
    const totalSize = chunkSize * 2 + 500;
    const payload = Buffer.alloc(totalSize, 0x31);
    payload[0] = 0x50;
    payload[1] = 0x4b;
    payload[2] = 0x03;
    payload[3] = 0x04;
    const beforeSummary = await repo.getStorageSummary(100_000_000);
    const quotaBytes = beforeSummary.used_bytes + totalSize + 100_000;

    // 1. Create session (reserves totalSize)
    const created = await repo.createOrResumeSessionWithQuota(
      {
        uploaded_by_user_id: null,
        uploaded_by_email: "local-dev@aira.local",
        uploaded_by_name: "Local Dev",
        original_filename: "orders.zip",
        file_ext: ".zip",
        file_size_bytes: totalSize,
        chunk_size_bytes: chunkSize,
        total_chunks: 3,
        file_fingerprint: "orders.zip:fp:1",
        ttl_hours: 24,
      },
      quotaBytes,
      5,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.resumed).toBe(false);
    const session = created.session;
    createdSessionIds.push(session.id);

    // 2. Active session counts against quota -> second session exceeding quota fails
    const overQuota = await repo.createOrResumeSessionWithQuota(
      {
        uploaded_by_user_id: null,
        uploaded_by_email: "local-dev@aira.local",
        uploaded_by_name: "Local Dev",
        original_filename: "other.zip",
        file_ext: ".zip",
        file_size_bytes: 200_000,
        chunk_size_bytes: chunkSize,
        total_chunks: 1,
        file_fingerprint: "other.zip:fp:2",
        ttl_hours: 24,
      },
      quotaBytes,
      5,
    );
    expect(overQuota.ok).toBe(false);
    if (!overQuota.ok) expect(overQuota.reason).toBe("quota_exceeded");

    // 3. Parallel chunk writes + idempotent markSessionChunkReceived
    const parts = [
      payload.subarray(0, chunkSize),
      payload.subarray(chunkSize, chunkSize * 2),
      payload.subarray(chunkSize * 2),
    ];
    await Promise.all(
      parts.map(async (part, idx) => {
        const wr = await writeVerifiedChunk({
          storage,
          sessionId: session.id,
          chunkIndex: idx,
          expectedBytes: part.byteLength,
          fileExt: ".zip",
          expectedSha256: sha256(part),
          stream: toStream(part),
        });
        expect(wr.ok).toBe(true);
        await repo.markSessionChunkReceived(session.id, idx);
      }),
    );
    // Re-marking index 1 must stay idempotent
    const afterReplay = await repo.markSessionChunkReceived(session.id, 1);
    expect(afterReplay?.received_chunks).toEqual([0, 1, 2]);

    // 4. Resume by fingerprint returns same session & received_chunks
    const resumed = await repo.createOrResumeSessionWithQuota(
      {
        uploaded_by_user_id: null,
        uploaded_by_email: "local-dev@aira.local",
        uploaded_by_name: "Local Dev",
        original_filename: "orders.zip",
        file_ext: ".zip",
        file_size_bytes: totalSize,
        chunk_size_bytes: chunkSize,
        total_chunks: 3,
        file_fingerprint: "orders.zip:fp:1",
        ttl_hours: 24,
      },
      quotaBytes,
      5,
    );
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.resumed).toBe(true);
    expect(resumed.session.id).toBe(session.id);
    expect(resumed.session.received_chunks.sort()).toEqual([0, 1, 2]);

    // 5. Concurrent beginSessionCompletion: only one wins
    const [claimA, claimB] = await Promise.all([
      repo.beginSessionCompletion(session.id),
      repo.beginSessionCompletion(session.id),
    ]);
    const claims = [claimA, claimB];
    expect(claims.filter((c) => typeof c === "object").length).toBe(1);
    expect(claims.includes("already_completing")).toBe(true);

    // 6. Assemble and finalize (must NOT double-count session's own reservation!)
    const assembled = await assembleVerifiedUpload({
      storage,
      session,
      maxFileBytes: 200 * 1024 * 1024,
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const finalized = await repo.finalizeSessionWithUpload(
      session.id,
      {
        id: assembled.uploadId,
        uploaded_by_user_id: null,
        uploaded_by_email: "local-dev@aira.local",
        uploaded_by_name: "Local Dev",
        original_filename: session.original_filename,
        storage_object_key: assembled.storageKey,
        file_size_bytes: assembled.bytesWritten,
        file_sha256: assembled.sha256,
        compression: assembled.compression,
      },
      quotaBytes,
    );
    expect(finalized.ok).toBe(true);
    if (!finalized.ok) return;
    createdUploadIds.push(finalized.upload.id);
    expect(finalized.upload.file_sha256).toBe(sha256(payload));
    expect((await readFile(assembled.finalPath)).equals(payload)).toBe(true);

    // 7. Calling beginSessionCompletion again returns already_completed
    expect(await repo.beginSessionCompletion(session.id)).toBe("already_completed");

    // 8. Expired session purge releases quota and cleans staging dir
    const stale = await repo.createOrResumeSessionWithQuota(
      {
        uploaded_by_user_id: null,
        uploaded_by_email: "local-dev@aira.local",
        uploaded_by_name: "Local Dev",
        original_filename: "stale.csv",
        file_ext: ".csv",
        file_size_bytes: 50_000,
        chunk_size_bytes: chunkSize,
        total_chunks: 1,
        file_fingerprint: "stale.csv:fp:3",
        ttl_hours: 1,
      },
      quotaBytes,
      5,
    );
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    createdSessionIds.push(stale.session.id);
    await pool.query(
      "UPDATE parser_upload_sessions SET expires_at = now() - INTERVAL '5 minutes' WHERE id = $1::uuid",
      [stale.session.id],
    );
    const cleaned = await cleanupExpiredUploadSessions(storage, repo);
    expect(cleaned.expiredCount).toBe(1);
    const afterExpire = await repo.getUploadSessionById(stale.session.id);
    expect(afterExpire?.status).toBe("expired");
  });
});
