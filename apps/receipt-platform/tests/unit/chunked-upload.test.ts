import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, utimes, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getEnv } from "../../src/lib/env";
import {
  assembleVerifiedUpload,
  canAccessUploadSession,
  cleanupExpiredUploadSessions,
  computeChunkPlan,
  expectedChunkByteLength,
  getSessionStagingDir,
  normalizeChunkSize,
  removeSessionStagingDir,
  writeVerifiedChunk,
} from "../../src/lib/parser/chunked-upload";
import {
  uploadFileChunked,
  type XhrLike,
} from "../../src/lib/parser/client-uploader";
import { DEFAULT_UPLOAD_CHUNK_SIZE_BYTES } from "../../src/lib/parser/types";
import type { ActorContext, ParserUploadSessionPort, ParserUploadSessionRecord } from "../../src/lib/ports";
import { LocalStorageAdapter } from "../../src/lib/storage/local";

function toWebStream(data: Uint8Array, splitSize = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(data.byteLength, offset + splitSize);
      controller.enqueue(data.subarray(offset, end));
      offset = end;
    },
  });
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeFakeZip(totalBytes: number): Buffer {
  const buf = Buffer.alloc(totalBytes, 0x41);
  // PK\x03\x04 ZIP magic header
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x03;
  buf[3] = 0x04;
  return buf;
}

describe("Chunked Upload Math & Limits", () => {
  test("MAX_PARSER_FILE_BYTES defaults to 200 MiB (209,715,200 bytes)", () => {
    const prev = process.env.MAX_PARSER_FILE_BYTES;
    delete process.env.MAX_PARSER_FILE_BYTES;
    try {
      expect(getEnv().MAX_PARSER_FILE_BYTES).toBe(200 * 1024 * 1024);
    } finally {
      if (prev !== undefined) process.env.MAX_PARSER_FILE_BYTES = prev;
    }
  });

  test("normalizeChunkSize aligns to 256 KiB and clamps within [256 KiB, 16 MiB]", () => {
    expect(normalizeChunkSize()).toBe(DEFAULT_UPLOAD_CHUNK_SIZE_BYTES);
    expect(normalizeChunkSize(0)).toBe(DEFAULT_UPLOAD_CHUNK_SIZE_BYTES);
    expect(normalizeChunkSize(1024)).toBe(256 * 1024);
    expect(normalizeChunkSize(50 * 1024 * 1024)).toBe(16 * 1024 * 1024);
    expect(normalizeChunkSize(8 * 1024 * 1024 + 12345)).toBe(8 * 1024 * 1024);
  });

  test("computeChunkPlan and expectedChunkByteLength handle customers-2000000.zip and edge sizes", () => {
    // 109,965,875 bytes = 13 * 8 MiB + 914,995 bytes
    const zipSize = 109_965_875;
    const plan = computeChunkPlan(zipSize, 8 * 1024 * 1024);
    expect(plan.chunkSize).toBe(8 * 1024 * 1024);
    expect(plan.totalChunks).toBe(14);
    expect(expectedChunkByteLength(zipSize, plan.chunkSize, 0)).toBe(8 * 1024 * 1024);
    expect(expectedChunkByteLength(zipSize, plan.chunkSize, 13)).toBe(zipSize - 13 * 8 * 1024 * 1024);
    expect(expectedChunkByteLength(zipSize, plan.chunkSize, 14)).toBe(0);

    // Exact boundary: 200 MiB / 8 MiB = 25 chunks
    const twoHundredMiB = 200 * 1024 * 1024;
    expect(computeChunkPlan(twoHundredMiB, 8 * 1024 * 1024).totalChunks).toBe(25);
    expect(expectedChunkByteLength(twoHundredMiB, 8 * 1024 * 1024, 24)).toBe(8 * 1024 * 1024);

    // Single byte file
    expect(computeChunkPlan(1, 8 * 1024 * 1024).totalChunks).toBe(1);
    expect(expectedChunkByteLength(1, 8 * 1024 * 1024, 0)).toBe(1);
  });

  test("canAccessUploadSession isolates real users and handles local-dev actor safely", () => {
    const alice: ActorContext = {
      id: "11111111-1111-4111-8111-111111111111",
      email: "alice@example.com",
      name: "Alice",
      avatar_url: null,
      role: "member",
      is_banned: false,
    };
    const bob: ActorContext = { ...alice, id: "22222222-2222-4222-8222-222222222222", email: "bob@example.com" };
    const admin: ActorContext = { ...bob, role: "admin" };
    const localDev: ActorContext = {
      id: null,
      email: "local-dev@aira.local",
      name: "Local Dev",
      avatar_url: null,
      role: "admin",
      is_banned: false,
      is_local_dev: true,
    };

    const aliceSession = { uploaded_by_user_id: alice.id, uploaded_by_email: alice.email };
    expect(canAccessUploadSession(alice, aliceSession)).toBe(true);
    expect(canAccessUploadSession(bob, aliceSession)).toBe(false);
    expect(canAccessUploadSession(admin, aliceSession, false)).toBe(false);
    expect(canAccessUploadSession(admin, aliceSession, true)).toBe(true);

    const devSession = { uploaded_by_user_id: null, uploaded_by_email: localDev.email };
    expect(canAccessUploadSession(localDev, devSession)).toBe(true);
    expect(canAccessUploadSession(bob, devSession)).toBe(false);
  });
});

describe("Server Streaming Chunk Engine", () => {
  let rootDir = "";
  let storage: LocalStorageAdapter;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "aira-chunk-test-"));
    storage = new LocalStorageAdapter(rootDir);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  test("writes out-of-order chunks concurrently, verifies SHA-256, and assembles byte-for-byte", async () => {
    const sessionId = randomUUID();
    const chunkSize = 256 * 1024;
    const totalSize = chunkSize * 2 + 12345;
    const payload = makeFakeZip(totalSize);
    for (let i = 4; i < payload.length; i++) {
      payload[i] = (i * 31) & 0xff;
    }

    const slices = [
      payload.subarray(0, chunkSize),
      payload.subarray(chunkSize, chunkSize * 2),
      payload.subarray(chunkSize * 2),
    ];

    // Write out-of-order concurrently (2, 0, 1)
    const results = await Promise.all([
      writeVerifiedChunk({
        storage,
        sessionId,
        chunkIndex: 2,
        expectedBytes: slices[2]!.byteLength,
        fileExt: ".zip",
        expectedSha256: sha256(slices[2]!),
        stream: toWebStream(slices[2]!),
      }),
      writeVerifiedChunk({
        storage,
        sessionId,
        chunkIndex: 0,
        expectedBytes: slices[0]!.byteLength,
        fileExt: ".zip",
        expectedSha256: sha256(slices[0]!),
        stream: toWebStream(slices[0]!),
      }),
      writeVerifiedChunk({
        storage,
        sessionId,
        chunkIndex: 1,
        expectedBytes: slices[1]!.byteLength,
        fileExt: ".zip",
        expectedSha256: sha256(slices[1]!),
        stream: toWebStream(slices[1]!),
      }),
    ]);

    for (const r of results) {
      expect(r.ok).toBe(true);
    }

    // Idempotent re-write of chunk 1
    const replay = await writeVerifiedChunk({
      storage,
      sessionId,
      chunkIndex: 1,
      expectedBytes: slices[1]!.byteLength,
      fileExt: ".zip",
      expectedSha256: sha256(slices[1]!),
      stream: toWebStream(slices[1]!),
    });
    expect(replay.ok).toBe(true);

    const assembled = await assembleVerifiedUpload({
      storage,
      session: {
        id: sessionId,
        uploaded_by_user_id: null,
        original_filename: "customers.zip",
        file_ext: ".zip",
        file_size_bytes: totalSize,
        chunk_size_bytes: chunkSize,
        total_chunks: 3,
      },
      maxFileBytes: 200 * 1024 * 1024,
    });

    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.reusedSingleChunk).toBe(false);
    expect(assembled.sha256).toBe(sha256(payload));
    expect(assembled.bytesWritten).toBe(totalSize);
    expect(assembled.compression).toBe("zip");
    const onDisk = await readFile(assembled.finalPath);
    expect(onDisk.equals(payload)).toBe(true);

    await removeSessionStagingDir(storage, sessionId);
    await expect(stat(getSessionStagingDir(storage, sessionId))).rejects.toThrow();
  });

  test("rejects corrupted chunk (422), oversized chunk (413), short chunk (400), and disguised binary chunk 0 (415)", async () => {
    const sessionId = randomUUID();
    const good = Buffer.from("id,name\n1,Alice\n");

    const badHash = await writeVerifiedChunk({
      storage,
      sessionId,
      chunkIndex: 0,
      expectedBytes: good.byteLength,
      fileExt: ".csv",
      expectedSha256: "0".repeat(64),
      stream: toWebStream(good),
    });
    expect(badHash).toEqual({ ok: false, status: 422, error: "Chunk SHA-256 checksum mismatch." });

    const tooLong = await writeVerifiedChunk({
      storage,
      sessionId,
      chunkIndex: 1,
      expectedBytes: 8,
      fileExt: ".csv",
      stream: toWebStream(good),
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.status).toBe(413);

    const tooShort = await writeVerifiedChunk({
      storage,
      sessionId,
      chunkIndex: 1,
      expectedBytes: 100,
      fileExt: ".csv",
      stream: toWebStream(good),
    });
    expect(tooShort.ok).toBe(false);
    if (!tooShort.ok) expect(tooShort.status).toBe(400);

    // Disguised PE executable as .csv
    const exe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    const badMagic = await writeVerifiedChunk({
      storage,
      sessionId,
      chunkIndex: 0,
      expectedBytes: exe.byteLength,
      fileExt: ".csv",
      stream: toWebStream(exe),
    });
    expect(badMagic.ok).toBe(false);
    if (!badMagic.ok) expect(badMagic.status).toBe(415);

    // Corrupt .zip on chunk 0
    const badZip = Buffer.from("not-a-zip-archive");
    const zipFail = await writeVerifiedChunk({
      storage,
      sessionId,
      chunkIndex: 0,
      expectedBytes: badZip.byteLength,
      fileExt: ".zip",
      stream: toWebStream(badZip),
    });
    expect(zipFail.ok).toBe(false);
    if (!zipFail.ok) expect(zipFail.status).toBe(415);
  });

  test("single-chunk assembly reuses part file via zero-copy rename and detects missing chunks (409)", async () => {
    const sessionId = randomUUID();
    const csv = Buffer.from("id,amount\n1,50000\n");

    const missing = await assembleVerifiedUpload({
      storage,
      session: {
        id: sessionId,
        uploaded_by_user_id: null,
        original_filename: "one.csv",
        file_ext: ".csv",
        file_size_bytes: csv.byteLength,
        chunk_size_bytes: 256 * 1024,
        total_chunks: 1,
      },
      maxFileBytes: 1024 * 1024,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok && missing.status === 409) {
      expect(missing.missingChunks).toEqual([0]);
    }

    const written = await writeVerifiedChunk({
      storage,
      sessionId,
      chunkIndex: 0,
      expectedBytes: csv.byteLength,
      fileExt: ".csv",
      stream: toWebStream(csv),
    });
    expect(written.ok).toBe(true);

    const assembled = await assembleVerifiedUpload({
      storage,
      session: {
        id: sessionId,
        uploaded_by_user_id: null,
        original_filename: "one.csv",
        file_ext: ".csv",
        file_size_bytes: csv.byteLength,
        chunk_size_bytes: 256 * 1024,
        total_chunks: 1,
      },
      maxFileBytes: 1024 * 1024,
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.reusedSingleChunk).toBe(true);
    expect(assembled.sha256).toBe(sha256(csv));
    expect((await readFile(assembled.finalPath)).equals(csv)).toBe(true);
  });

  test("cleanupExpiredUploadSessions deletes expired and stale orphan staging dirs only", async () => {
    const expiredId = randomUUID();
    const activeId = randomUUID();
    const staleOrphanId = randomUUID();
    const freshOrphanId = randomUUID();

    for (const id of [expiredId, activeId, staleOrphanId, freshOrphanId]) {
      await mkdir(getSessionStagingDir(storage, id), { recursive: true });
    }
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(getSessionStagingDir(storage, staleOrphanId), oldTime, oldTime);

    const fakeRepo: ParserUploadSessionPort = {
      async createOrResumeSessionWithQuota() {
        throw new Error("unused");
      },
      async getUploadSessionById(): Promise<ParserUploadSessionRecord | null> {
        return null;
      },
      async markSessionChunkReceived() {
        return null;
      },
      async beginSessionCompletion() {
        return "not_ready";
      },
      async revertSessionCompletion() {},
      async finalizeSessionWithUpload() {
        throw new Error("unused");
      },
      async abortUploadSession() {
        return null;
      },
      async purgeExpiredUploadSessions() {
        return [expiredId];
      },
      async listActiveUploadSessionIds() {
        return [activeId];
      },
    };

    const res = await cleanupExpiredUploadSessions(storage, fakeRepo, {
      minOrphanAgeMs: 24 * 60 * 60 * 1000,
    });
    expect(res).toEqual({ expiredCount: 1, orphanDirsRemoved: 1 });
    await expect(stat(getSessionStagingDir(storage, expiredId))).rejects.toThrow();
    await expect(stat(getSessionStagingDir(storage, staleOrphanId))).rejects.toThrow();
    expect((await stat(getSessionStagingDir(storage, activeId))).isDirectory()).toBe(true);
    expect((await stat(getSessionStagingDir(storage, freshOrphanId))).isDirectory()).toBe(true);
  });
});

describe("Browser Chunked Upload Client", () => {
  test("resumes skipped chunks, attaches SHA-256, retries transient 503, and reaches 100%", async () => {
    const chunkSize = 256 * 1024;
    const totalBytes = chunkSize * 3 + 1000;
    const raw = Buffer.alloc(totalBytes, 0x42);
    const fakeFile = new Blob([raw]) as Blob & { name: string; size: number; lastModified: number };
    Object.defineProperty(fakeFile, "name", { value: "resume-test.csv" });
    Object.defineProperty(fakeFile, "lastModified", { value: 12345 });

    const seenChunks: Array<{ idx: number; sha: string | null; attempt: number }> = [];
    const attempts = new Map<number, number>();
    const progressPcts: number[] = [];

    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/sessions") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            sessionId: "sess-1",
            fileName: "resume-test.csv",
            fileSize: totalBytes,
            chunkSize,
            totalChunks: 4,
            receivedChunks: [1], // Server already has chunk 1
            resumed: true,
            status: "uploading",
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/sessions/sess-1/complete")) {
        return new Response(
          JSON.stringify({
            upload: {
              id: "up-1",
              uploaded_by_user_id: null,
              uploaded_by_email: "local-dev@aira.local",
              uploaded_by_name: "Local Dev",
              original_filename: "resume-test.csv",
              storage_object_key: "parser-uploads/local-dev/up-1.csv",
              file_size_bytes: totalBytes,
              file_sha256: sha256(raw),
              compression: "none",
              row_count: null,
              column_count: null,
              quality_score: null,
              last_parsed_at: null,
              created_at: new Date().toISOString(),
            },
            quota: { used_bytes: totalBytes, quota_bytes: 10_000_000, remaining_bytes: 10_000_000 - totalBytes, file_count: 1 },
          }),
          { status: 201 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const xhrFactory = (): XhrLike => {
      let url = "";
      const headers = new Map<string, string>();
      const xhr: XhrLike = {
        open(_method, u) {
          url = u;
        },
        setRequestHeader(k, v) {
          headers.set(k.toLowerCase(), v);
        },
        getResponseHeader() {
          return null;
        },
        status: 0,
        responseText: "",
        upload: { onprogress: null },
        onload: null,
        onerror: null,
        onabort: null,
        ontimeout: null,
        abort() {
          xhr.onabort?.();
        },
        send(body) {
          const idx = Number(url.split("/").pop());
          const n = (attempts.get(idx) ?? 0) + 1;
          attempts.set(idx, n);
          seenChunks.push({ idx, sha: headers.get("x-chunk-sha256") ?? null, attempt: n });
          const len = body instanceof ArrayBuffer ? body.byteLength : 0;
          setTimeout(() => {
            if (idx === 2 && n === 1) {
              xhr.status = 503;
              xhr.responseText = JSON.stringify({ error: "transient upstream" });
              xhr.onload?.();
              return;
            }
            xhr.upload.onprogress?.({ lengthComputable: true, loaded: Math.floor(len / 2), total: len });
            xhr.upload.onprogress?.({ lengthComputable: true, loaded: len, total: len });
            xhr.status = 200;
            xhr.responseText = JSON.stringify({ index: idx, bytesWritten: len });
            xhr.onload?.();
          }, 5);
        },
      };
      return xhr;
    };

    const result = await uploadFileChunked({
      file: fakeFile,
      chunkSizeBytes: chunkSize,
      maxConcurrency: 2,
      fetchImpl: mockFetch,
      xhrFactory,
      disableIndexedDb: true,
      retryBackoffMs: [5, 10],
      onProgress: (snap) => {
        progressPcts.push(snap.pct);
      },
    });

    expect(result.upload.id).toBe("up-1");
    expect(result.resumedChunks).toBe(1);
    // Chunk 1 must be skipped; chunk 2 retried once after 503
    expect(seenChunks.some((c) => c.idx === 1)).toBe(false);
    expect(seenChunks.filter((c) => c.idx === 2).length).toBe(2);
    expect(seenChunks.every((c) => c.sha === null || /^[0-9a-f]{64}$/.test(c.sha))).toBe(true);
    expect(progressPcts[progressPcts.length - 1]).toBe(100);
  });

  test("abort triggers DELETE session cleanup", async () => {
    const chunkSize = 256 * 1024;
    const raw = Buffer.alloc(chunkSize * 2, 0x43);
    const fakeFile = new Blob([raw]) as Blob & { name: string; size: number; lastModified: number };
    Object.defineProperty(fakeFile, "name", { value: "cancel-test.csv" });
    Object.defineProperty(fakeFile, "lastModified", { value: 999 });

    let deleteCalled = false;
    const controller = new AbortController();

    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/sessions") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            sessionId: "sess-cancel",
            fileName: "cancel-test.csv",
            fileSize: raw.byteLength,
            chunkSize,
            totalChunks: 2,
            receivedChunks: [],
            resumed: false,
            status: "uploading",
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      if (url.endsWith("/sessions/sess-cancel") && init?.method === "DELETE") {
        deleteCalled = true;
        return new Response(JSON.stringify({ aborted: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const xhrFactory = (): XhrLike => {
      const xhr: XhrLike = {
        open() {},
        setRequestHeader() {},
        getResponseHeader() {
          return null;
        },
        status: 0,
        responseText: "",
        upload: { onprogress: null },
        onload: null,
        onerror: null,
        onabort: null,
        ontimeout: null,
        abort() {
          xhr.onabort?.();
        },
        send() {
          setTimeout(() => controller.abort(), 5);
        },
      };
      return xhr;
    };

    await expect(
      uploadFileChunked({
        file: fakeFile,
        chunkSizeBytes: chunkSize,
        maxConcurrency: 2,
        signal: controller.signal,
        fetchImpl: mockFetch,
        xhrFactory,
        disableIndexedDb: true,
      }),
    ).rejects.toThrow(/canceled/i);

    expect(deleteCalled).toBe(true);
  });
});
