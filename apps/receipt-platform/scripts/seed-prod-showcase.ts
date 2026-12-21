import { createHash, randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { safeRecordAudit } from "../src/lib/audit/service";
import { getContainer } from "../src/lib/container";
import { closePool } from "../src/lib/db";
import { getEnv } from "../src/lib/env";
import {
  assembleVerifiedUpload,
  computeChunkPlan,
  expectedChunkByteLength,
  removeSessionStagingDir,
  sanitizeUploadFileName,
  writeVerifiedChunk,
} from "../src/lib/parser/chunked-upload";
import { resolveRustInspectBinary, runRustParserBridge } from "../src/lib/parser/native-bridge";
import {
  DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
  MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER,
  MAX_DECOMPRESSED_BYTES,
  UPLOAD_SESSION_TTL_HOURS,
} from "../src/lib/parser/types";
import { validateParserExtension } from "../src/lib/parser/upload-store";
import type { ActorContext } from "../src/lib/ports";
import { ReceiptDomainService } from "../src/lib/receipts/service";

const RECEIPT_EXT_RE = /\.(?:jpe?g|png|webp|heic|pdf)$/i;
const BATCH_SIZE = 4;
const BATCH_TIMEOUT_MS = 90_000;

function parseArgs(argv: string[]): {
  actorEmail: string;
  receiptsDir: string | null;
  parserFile: string | null;
  pruneNeedsReview: boolean;
} {
  let actorEmail = "";
  let receiptsDir: string | null = null;
  let parserFile: string | null = null;
  let pruneNeedsReview = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--actor-email" && argv[i + 1]) {
      actorEmail = argv[++i]!.trim();
    } else if (arg === "--receipts-dir" && argv[i + 1]) {
      receiptsDir = argv[++i]!.trim();
    } else if (arg === "--parser-file" && argv[i + 1]) {
      parserFile = argv[++i]!.trim();
    } else if (arg === "--prune-needs-review") {
      pruneNeedsReview = true;
    }
  }

  if (!actorEmail) {
    throw new Error(
      "Usage: seed-prod-showcase --actor-email <email> [--prune-needs-review] [--receipts-dir <dir>] [--parser-file <path>]",
    );
  }
  return { actorEmail, receiptsDir, parserFile, pruneNeedsReview };
}

async function pruneNonVerifiedReceipts(actor: ActorContext): Promise<void> {
  const env = getEnv();
  const container = getContainer();
  let deleted = 0;

  for (const status of ["needs_review", "failed"] as const) {
    while (true) {
      const page = await container.queries.listReceipts(env.DEFAULT_USER_ID, {
        status,
        page: 1,
        limit: 100,
      });
      if (page.items.length === 0) break;

      for (const rec of page.items) {
        const res = await container.mutations.deleteReceipt(env.DEFAULT_USER_ID, rec.id);
        if (!res.deleted) continue;
        if (res.file_object_key) {
          await container.storage.delete(res.file_object_key).catch(() => undefined);
        }
        if (res.thumbnail_key) {
          await container.storage.delete(res.thumbnail_key).catch(() => undefined);
        }
        await safeRecordAudit(container.auditLogs, {
          request_id: randomUUID(),
          actor_id: actor.id,
          actor_email: actor.email,
          actor_name: actor.name,
          action: "receipt.deleted",
          resource_type: "receipt",
          resource_id: rec.id,
          http_method: "CLI",
          http_path: "/scripts/seed-prod-showcase",
          status_code: 200,
          after_json: {
            pruned_status: status,
            merchant_name: rec.merchant_name,
            currency: rec.currency,
            total_amount: rec.total_amount,
          },
        });
        deleted++;
      }
      if (page.items.length < 100) break;
    }
  }
  console.log(`PRUNE SUMMARY: deleted ${deleted} needs_review/failed receipt(s).`);
}

function bufferToStream(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      controller.close();
    },
  });
}

async function computeFileSha256(filePath: string): Promise<string> {
  const blob = await openAsBlob(filePath);
  const hash = createHash("sha256");
  const reader = blob.stream().getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    hash.update(value);
  }
  return hash.digest("hex");
}

async function waitForBatch(
  ids: string[],
  userId: string,
  queries: ReturnType<typeof getContainer>["queries"],
): Promise<Array<{ id: string; status: string; merchant: string; currency: string; total: number }>> {
  const pending = new Set(ids);
  const results: Array<{ id: string; status: string; merchant: string; currency: string; total: number }> = [];
  const deadline = Date.now() + BATCH_TIMEOUT_MS;

  while (pending.size > 0 && Date.now() < deadline) {
    for (const id of [...pending]) {
      const detail = await queries.getReceiptDetail(userId, id);
      if (!detail) {
        pending.delete(id);
        continue;
      }
      if (["verified", "needs_review", "failed"].includes(detail.status)) {
        pending.delete(id);
        results.push({
          id: detail.id,
          status: detail.status,
          merchant: detail.merchant_name,
          currency: detail.currency,
          total: detail.total_amount,
        });
      }
    }
    if (pending.size > 0) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  for (const id of pending) {
    results.push({ id, status: "timeout", merchant: "", currency: "", total: 0 });
  }
  return results;
}

async function seedReceipts(receiptsDir: string, actor: ActorContext): Promise<void> {
  const env = getEnv();
  const container = getContainer();
  const service = new ReceiptDomainService({
    queries: container.queries,
    mutations: container.mutations,
    jobs: container.jobs,
    storage: container.storage,
    extractor: container.extractor,
    embedder: container.embedder,
    clock: container.clock,
    auditLogs: container.auditLogs,
    maxReceiptsTotal: env.MAX_RECEIPTS_TOTAL,
    maxUploadsPerHour: 0, // Operator batch mode; quota cap still enforced
    foodGateMode: env.FOOD_GATE_MODE,
    rejectionSamples: env.REJECTION_SAMPLES === "on" ? container.repo : undefined,
  });

  const entries = (await readdir(receiptsDir))
    .filter((name) => RECEIPT_EXT_RE.test(name))
    .sort((a, b) => a.localeCompare(b));

  console.log(`Seeding ${entries.length} real receipt file(s) from ${receiptsDir}...`);
  let skippedDup = 0;
  let verified = 0;
  let needsReview = 0;
  let failed = 0;
  let timedOut = 0;

  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const slice = entries.slice(i, i + BATCH_SIZE);
    const queued: Array<{ id: string; fileName: string }> = [];

    for (const fileName of slice) {
      const buf = await readFile(join(receiptsDir, fileName));
      const outcome = await service.intakeUpload(env.DEFAULT_USER_ID, buf, env.DEFAULT_TIMEZONE, {
        actor,
      });
      if (outcome.kind === "duplicate") {
        skippedDup++;
        console.log(`[SKIP dup] ${fileName}`);
        continue;
      }
      if (outcome.kind !== "accepted" || !outcome.receipt) {
        failed++;
        console.log(`[FAIL intake ${outcome.status}] ${fileName}: ${outcome.error}`);
        continue;
      }

      await safeRecordAudit(container.auditLogs, {
        request_id: randomUUID(),
        actor_id: actor.id,
        actor_email: actor.email,
        actor_name: actor.name,
        action: "receipt.created",
        resource_type: "receipt",
        resource_id: outcome.receipt.id,
        http_method: "CLI",
        http_path: "/scripts/seed-prod-showcase",
        status_code: 202,
        after_json: {
          source_filename: fileName,
          file_mime_type: outcome.receipt.file_mime_type,
          file_size_bytes: outcome.receipt.file_size_bytes,
          file_sha256: outcome.receipt.file_sha256,
          receipt_timezone: outcome.receipt.receipt_timezone,
        },
      });
      queued.push({ id: outcome.receipt.id, fileName });
    }

    if (queued.length > 0) {
      const settled = await waitForBatch(
        queued.map((q) => q.id),
        env.DEFAULT_USER_ID,
        container.queries,
      );
      const nameById = new Map(queued.map((q) => [q.id, q.fileName]));
      for (const r of settled) {
        const fn = nameById.get(r.id) ?? r.id;
        if (r.status === "verified") verified++;
        else if (r.status === "needs_review") needsReview++;
        else if (r.status === "timeout") timedOut++;
        else failed++;
        console.log(`[${r.status.toUpperCase()}] ${fn} -> ${r.merchant} (${r.currency} ${r.total})`);
      }
    }
  }

  console.log(
    `RECEIPT SUMMARY: total=${entries.length} skipped_dup=${skippedDup} verified=${verified} needs_review=${needsReview} failed=${failed} timeout=${timedOut}`,
  );
  if (timedOut > 0) {
    throw new Error(`${timedOut} receipt(s) timed out waiting for worker processing.`);
  }
}

async function seedParserFile(parserFilePath: string, actor: ActorContext): Promise<void> {
  const env = getEnv();
  const container = getContainer();
  const fileName = sanitizeUploadFileName(basename(parserFilePath));
  const st = await stat(parserFilePath);
  const fileSize = st.size;

  const extCheck = validateParserExtension(fileName);
  if (!extCheck.ok) throw new Error(extCheck.error);
  if (fileSize > env.MAX_PARSER_FILE_BYTES) {
    throw new Error(
      `Parser file ${fileName} (${fileSize} B) exceeds MAX_PARSER_FILE_BYTES (${env.MAX_PARSER_FILE_BYTES} B).`,
    );
  }

  const expectedSha = await computeFileSha256(parserFilePath);
  const existingUploads = await container.parserUploads.listUploads(200);
  const duplicate = existingUploads.find((u) => u.file_sha256 === expectedSha);
  if (duplicate) {
    console.log(`[SKIP dup parser] ${fileName} already stored as ${duplicate.id}`);
    return;
  }

  const { chunkSize, totalChunks } = computeChunkPlan(fileSize, DEFAULT_UPLOAD_CHUNK_SIZE_BYTES);
  const sessionRes = await container.parserUploadSessions.createOrResumeSessionWithQuota(
    {
      uploaded_by_user_id: actor.id,
      uploaded_by_email: actor.email,
      uploaded_by_name: actor.name,
      original_filename: fileName,
      file_ext: extCheck.ext,
      file_size_bytes: fileSize,
      chunk_size_bytes: chunkSize,
      total_chunks: totalChunks,
      file_fingerprint: `cli:${fileName}:${fileSize}:${expectedSha.slice(0, 16)}`,
      ttl_hours: UPLOAD_SESSION_TTL_HOURS,
    },
    env.MAX_PARSER_STORAGE_BYTES,
    MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER,
  );
  if (!sessionRes.ok) {
    throw new Error(`Failed to initialize parser upload session: ${sessionRes.reason}`);
  }
  const session = sessionRes.session;
  console.log(
    `Uploading ${fileName} (${(fileSize / 1_048_576).toFixed(2)} MiB) via ${totalChunks} verified chunks...`,
  );

  const blob = await openAsBlob(parserFilePath);
  const receivedSet = new Set(session.received_chunks);
  for (let i = 0; i < totalChunks; i++) {
    if (receivedSet.has(i)) continue;
    const start = i * chunkSize;
    const expectedLen = expectedChunkByteLength(fileSize, chunkSize, i);
    const buf = Buffer.from(await blob.slice(start, start + expectedLen).arrayBuffer());
    const chunkSha = createHash("sha256").update(buf).digest("hex");
    const wr = await writeVerifiedChunk({
      storage: container.storage,
      sessionId: session.id,
      chunkIndex: i,
      expectedBytes: expectedLen,
      fileExt: extCheck.ext,
      expectedSha256: chunkSha,
      stream: bufferToStream(buf),
    });
    if (!wr.ok) {
      await container.parserUploadSessions.abortUploadSession(session.id);
      await removeSessionStagingDir(container.storage, session.id);
      throw new Error(`Chunk ${i} rejected (${wr.status}): ${wr.error}`);
    }
    await container.parserUploadSessions.markSessionChunkReceived(session.id, i);
  }

  const claimed = await container.parserUploadSessions.beginSessionCompletion(session.id);
  if (typeof claimed !== "object") {
    throw new Error(`Unexpected session completion state: ${claimed}`);
  }

  const assembled = await assembleVerifiedUpload({
    storage: container.storage,
    session: claimed,
    maxFileBytes: env.MAX_PARSER_FILE_BYTES,
  });
  if (!assembled.ok) {
    await container.parserUploadSessions.revertSessionCompletion(session.id, "aborted");
    await removeSessionStagingDir(container.storage, session.id);
    throw new Error(`Assembly failed (${assembled.status}): ${assembled.error}`);
  }
  if (assembled.sha256 !== expectedSha) {
    await container.parserUploadSessions.revertSessionCompletion(session.id, "aborted");
    await removeSessionStagingDir(container.storage, session.id);
    throw new Error(`Assembled SHA-256 mismatch: expected ${expectedSha}, got ${assembled.sha256}`);
  }

  const finalized = await container.parserUploadSessions.finalizeSessionWithUpload(
    session.id,
    {
      id: assembled.uploadId,
      uploaded_by_user_id: actor.id,
      uploaded_by_email: actor.email,
      uploaded_by_name: actor.name,
      original_filename: fileName,
      storage_object_key: assembled.storageKey,
      file_size_bytes: assembled.bytesWritten,
      file_sha256: assembled.sha256,
      compression: assembled.compression,
    },
    env.MAX_PARSER_STORAGE_BYTES,
  );
  if (!finalized.ok) {
    await container.parserUploadSessions.revertSessionCompletion(session.id, "uploading");
    throw new Error("Storage quota exceeded while finalizing parser dataset.");
  }
  await removeSessionStagingDir(container.storage, session.id);

  await safeRecordAudit(container.auditLogs, {
    request_id: randomUUID(),
    actor_id: actor.id,
    actor_email: actor.email,
    actor_name: actor.name,
    action: "parser_upload.created",
    resource_type: "parser_upload",
    resource_id: finalized.upload.id,
    http_method: "CLI",
    http_path: "/scripts/seed-prod-showcase",
    status_code: 201,
    after_json: {
      original_filename: finalized.upload.original_filename,
      file_size_bytes: finalized.upload.file_size_bytes,
      compression: finalized.upload.compression,
      file_sha256: finalized.upload.file_sha256,
      upload_session_id: session.id,
      total_chunks: totalChunks,
    },
  });

  const rustBin = resolveRustInspectBinary();
  if (!rustBin) {
    console.log(`Uploaded ${finalized.upload.id}, skipping Rust parse (binary unavailable).`);
    return;
  }

  console.log(`Inspecting ${fileName} with Rust engine (${rustBin})...`);
  const report = await runRustParserBridge({
    binaryPath: rustBin,
    filePath: assembled.finalPath,
    fileName,
    fileSize: assembled.bytesWritten,
    delimiter: "auto",
    hasHeader: "auto",
    maxDecompressedBytes: MAX_DECOMPRESSED_BYTES,
    progressMs: 500,
  });

  await container.parserUploads.updateParseStats(finalized.upload.id, {
    row_count: report.summary.rowCount,
    column_count: report.summary.columnCount,
    quality_score: report.quality.overall,
    compression: report.dialect.compressed,
  });

  await safeRecordAudit(container.auditLogs, {
    request_id: randomUUID(),
    actor_id: actor.id,
    actor_email: actor.email,
    actor_name: actor.name,
    action: "parser_upload.inspected",
    resource_type: "parser_upload",
    resource_id: finalized.upload.id,
    http_method: "CLI",
    http_path: "/scripts/seed-prod-showcase",
    status_code: 200,
    after_json: {
      fileName,
      rows: report.summary.rowCount,
      columns: report.summary.columnCount,
      quality: report.quality.overall,
      compression: report.dialect.compressed,
      server_total_ms: report.timings.totalMs,
    },
  });

  console.log(
    `PARSER SEEDED: id=${finalized.upload.id} rows=${report.summary.rowCount} cols=${report.summary.columnCount} quality=${report.quality.overall} compression=${report.dialect.compressed} sha256=${finalized.upload.file_sha256} parseMs=${report.timings.totalMs}`,
  );
}

async function main() {
  const { actorEmail, receiptsDir, parserFile, pruneNeedsReview } = parseArgs(process.argv.slice(2));
  const { authUsers } = getContainer();

  try {
    const user = await authUsers.findUserByEmail(actorEmail);
    if (!user) {
      throw new Error(`Actor user not found in users table: ${actorEmail}`);
    }
    const actor: ActorContext = {
      id: user.id,
      email: user.email,
      name: user.name,
      avatar_url: user.avatar_url,
      role: user.role,
      is_banned: user.is_banned,
    };

    if (pruneNeedsReview) {
      await pruneNonVerifiedReceipts(actor);
    }
    if (receiptsDir) {
      await seedReceipts(receiptsDir, actor);
    }
    if (parserFile) {
      await seedParserFile(parserFile, actor);
    }
    if (!pruneNeedsReview && !receiptsDir && !parserFile) {
      console.log("Nothing requested (pass --prune-needs-review, --receipts-dir, and/or --parser-file).");
    }
  } finally {
    await closePool();
  }
}

if (import.meta.main) {
  await main();
}
