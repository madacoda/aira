import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { runMigrations } from "../../scripts/migrate";
import { canDeleteOwnedResource, requireActor } from "../../src/lib/auth/guard";
import { SESSION_COOKIE_NAME, signSessionToken } from "../../src/lib/auth/session-token";
import { closePool } from "../../src/lib/db";
import {
  ParserQuotaExceededError,
  PgHardeningRepository,
  ReceiptQuotaExceededError,
} from "../../src/lib/db/hardening-repository";
import { PgReceiptRepository } from "../../src/lib/db/repository";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import type { ClockPort, VisionExtractorPort } from "../../src/lib/ports";
import { ReceiptDomainService } from "../../src/lib/receipts/service";
import { LocalStorageAdapter } from "../../src/lib/storage/local";

type ReceiptIdRoute = typeof import("../../src/app/api/receipts/[id]/route");
type ReceiptHistoryRoute = typeof import("../../src/app/api/receipts/[id]/history/route");
type ParserRoute = typeof import("../../src/app/api/tools/parser-insight/route");
type ParserUploadsRoute = typeof import("../../src/app/api/tools/parser-insight/uploads/route");
type ParserUploadIdRoute = typeof import("../../src/app/api/tools/parser-insight/uploads/[id]/route");

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
const runDbTests = Boolean(TEST_DB_URL);
const TEST_SECRET = "test-secret-0123456789abcdef0123456789abcdef0123456789abcdef";

describe.skipIf(!runDbTests)("PostgreSQL 17 Hardening Integration (Auth, Audit, Quotas & Owner Delete)", () => {
  let pool: Pool;
  let repo: PgReceiptRepository;
  let hardening: PgHardeningRepository;
  let tmpUploads: string;
  const runTag = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
  const createdReceiptIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdUploadIds: string[] = [];
  let receiptDelete: ReceiptIdRoute["DELETE"];
  let receiptPatch: ReceiptIdRoute["PATCH"];
  let receiptHistoryGet: ReceiptHistoryRoute["GET"];
  let parserPost: ParserRoute["POST"];
  let parserUploadsGet: ParserUploadsRoute["GET"];
  let parserUploadDelete: ParserUploadIdRoute["DELETE"];

  const prevEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    UPLOAD_DIR: process.env.UPLOAD_DIR,
    AUTH_REQUIRED: process.env.AUTH_REQUIRED,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    AUTH_SESSION_SECRET: process.env.AUTH_SESSION_SECRET,
  };

  beforeAll(async () => {
    tmpUploads = await mkdtemp(join(tmpdir(), "aira-it-hardening-"));
    const m1 = await runMigrations(TEST_DB_URL);
    expect(m1.applied.length + m1.skipped.length).toBeGreaterThanOrEqual(4);
    const m2 = await runMigrations(TEST_DB_URL);
    expect(m2.applied.length).toBe(0);

    process.env.DATABASE_URL = TEST_DB_URL;
    process.env.UPLOAD_DIR = tmpUploads;
    process.env.AUTH_REQUIRED = "true";
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
    process.env.AUTH_SESSION_SECRET = TEST_SECRET;
    await closePool();

    pool = new Pool({ connectionString: TEST_DB_URL });
    repo = new PgReceiptRepository(pool);
    hardening = new PgHardeningRepository(pool);

    const receiptRoute = await import("../../src/app/api/receipts/[id]/route");
    receiptDelete = receiptRoute.DELETE;
    receiptPatch = receiptRoute.PATCH;
    receiptHistoryGet = (await import("../../src/app/api/receipts/[id]/history/route")).GET;
    parserPost = (await import("../../src/app/api/tools/parser-insight/route")).POST;
    parserUploadsGet = (await import("../../src/app/api/tools/parser-insight/uploads/route")).GET;
    parserUploadDelete = (await import("../../src/app/api/tools/parser-insight/uploads/[id]/route")).DELETE;
  });

  afterAll(async () => {
    for (const rid of createdReceiptIds) {
      await pool.query("DELETE FROM receipts WHERE id = $1::uuid", [rid]).catch(() => undefined);
    }
    for (const uid of createdUploadIds) {
      await pool.query("DELETE FROM parser_uploads WHERE id = $1::uuid", [uid]).catch(() => undefined);
    }
    for (const userId of createdUserIds) {
      await pool.query("DELETE FROM users WHERE id = $1::uuid", [userId]).catch(() => undefined);
    }
    await closePool();
    await pool.end();
    await rm(tmpUploads, { recursive: true, force: true });

    process.env.DATABASE_URL = prevEnv.DATABASE_URL;
    process.env.UPLOAD_DIR = prevEnv.UPLOAD_DIR;
    process.env.AUTH_REQUIRED = prevEnv.AUTH_REQUIRED;
    process.env.GOOGLE_CLIENT_ID = prevEnv.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = prevEnv.GOOGLE_CLIENT_SECRET;
    process.env.AUTH_SESSION_SECRET = prevEnv.AUTH_SESSION_SECRET;
  });

  test("audit_logs immutability trigger blocks UPDATE and DELETE", async () => {
    const reqId = randomUUID();
    await hardening.record({
      request_id: reqId,
      actor_id: null,
      actor_email: `immutable-${runTag}@example.com`,
      actor_name: "Trigger Test",
      action: "auth.login",
      resource_type: "auth",
      resource_id: reqId,
    });

    // Bun's expect().rejects hangs on live pg queries on Windows, so await the rejection directly.
    const messageOf = (query: Promise<unknown>) => query.then(() => "resolved", (err: Error) => err.message);
    expect(
      await messageOf(pool.query("UPDATE audit_logs SET action = 'tampered' WHERE request_id = $1::uuid", [reqId])),
    ).toMatch(/append-only/i);
    expect(
      await messageOf(pool.query("DELETE FROM audit_logs WHERE request_id = $1::uuid", [reqId])),
    ).toMatch(/append-only/i);
  });

  test("user upsert, instant ban enforcement via requireActor, and unban", async () => {
    const email = `banned-${runTag}@example.com`;
    const user = await hardening.upsertGoogleUser({
      googleSub: `sub-${runTag}`,
      email,
      name: "Suspect User",
      avatarUrl: null,
      adminEmails: new Set(["admin@example.com"]),
    });
    createdUserIds.push(user.id);
    expect(user.role).toBe("member");
    expect(user.is_banned).toBe(false);

    const token = await signSessionToken(user.id, TEST_SECRET);
    const makeAuthedReq = () =>
      new NextRequest("http://127.0.0.1:3000/api/receipts", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` },
      });

    const okAuth = await requireActor(makeAuthedReq());
    expect(okAuth.ok).toBe(true);

    await hardening.setUserBan(email, true, "Automated spam upload");
    const bannedAuth = await requireActor(makeAuthedReq());
    expect(bannedAuth.ok).toBe(false);
    if (!bannedAuth.ok) {
      expect(bannedAuth.status).toBe(403);
      expect(bannedAuth.error).toContain("Automated spam upload");
    }

    await hardening.setUserBan(email, false);
    const restoredAuth = await requireActor(makeAuthedReq());
    expect(restoredAuth.ok).toBe(true);
  });

  test("multi-user chronological audit history, cross-user edit, owner-only delete, and seeded protection", async () => {
    const userA = await hardening.upsertGoogleUser({
      googleSub: `sub-a-${runTag}`,
      email: `usera-${runTag}@example.com`,
      name: "User Alpha",
      avatarUrl: null,
      adminEmails: new Set(),
    });
    const userB = await hardening.upsertGoogleUser({
      googleSub: `sub-b-${runTag}`,
      email: `userb-${runTag}@example.com`,
      name: "User Beta",
      avatarUrl: null,
      adminEmails: new Set(),
    });
    const adminUser = await hardening.upsertGoogleUser({
      googleSub: `sub-admin-${runTag}`,
      email: `admin-${runTag}@example.com`,
      name: "Admin User",
      avatarUrl: null,
      adminEmails: new Set([`admin-${runTag}@example.com`]),
    });
    createdUserIds.push(userA.id, userB.id, adminUser.id);
    expect(adminUser.role).toBe("admin");

    const tokA = await signSessionToken(userA.id, TEST_SECRET);
    const tokB = await signSessionToken(userB.id, TEST_SECRET);
    const tokAdmin = await signSessionToken(adminUser.id, TEST_SECRET);

    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const storage = new LocalStorageAdapter(tmpUploads);
    const clock: ClockPort = { now: () => new Date("2026-12-20T10:00:00+07:00") };
    const extractor: VisionExtractorPort = {
      name: "fake-vlm",
      extract: async () => ({
        provider: "fake-vlm",
        model: "stub-1",
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: "Bakmi Menteng",
          platform: "pos_thermal",
          order_reference: null,
          purchase_local_date: "2026-12-20",
          purchase_local_time: "09:30:00",
          currency: "IDR",
          subtotal: 35000,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 35000,
          payment_method: "QRIS",
          items: [
            {
              raw_name: "Bakmi Ayam",
              canonical_name: "noodles",
              category: "entree",
              food_tags: ["noodles"],
              quantity: 1,
              unit_price: 35000,
              line_total: 35000,
              modifiers: [],
              confidence: 0.9,
            },
          ],
          overall_confidence: 0.9,
          extraction_notes: null,
        },
      }),
    };

    const service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor,
      embedder: new LocalSemanticEmbedder(),
      clock,
      auditLogs: hardening,
      maxReceiptsTotal: 200,
    });

    // 1. User A creates receipt
    const intake = await service.intakeUpload("default-user", png, "Asia/Jakarta", {
      actor: {
        id: userA.id,
        email: userA.email,
        name: userA.name,
        avatar_url: null,
        role: "member",
        is_banned: false,
      },
    });
    expect(intake.status).toBe(202);
    const receiptId = intake.receipt!.id;
    createdReceiptIds.push(receiptId);

    await hardening.record({
      request_id: randomUUID(),
      actor_id: userA.id,
      actor_email: userA.email,
      actor_name: userA.name,
      action: "receipt.created",
      resource_type: "receipt",
      resource_id: receiptId,
    });

    // 2. Worker processes OCR
    await service.processReceiptJob(receiptId, "default-user");

    // 3. User B edits receipt via PATCH API
    const patchBody1 = {
      merchant_name: "Bakmi Menteng Cabang 2",
      platform: "pos_thermal",
      purchase_local_date: "2026-12-20",
      purchase_local_time: "09:30:00",
      currency: "IDR",
      subtotal: 35000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 35000,
      payment_method: "QRIS",
      items: [
        {
          raw_name: "Bakmi Ayam",
          canonical_name: "noodles",
          category: "entree",
          food_tags: ["noodles"],
          quantity: 1,
          unit_price: 35000,
          line_total: 35000,
          modifiers: [],
          confidence: 1,
        },
      ],
      approve: false,
    };
    const editRes = await receiptPatch(
      new NextRequest(`http://127.0.0.1:3000/api/receipts/${receiptId}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE_NAME}=${tokB}`,
        },
        body: JSON.stringify(patchBody1),
      }),
      { params: Promise.resolve({ id: receiptId }) },
    );
    expect(editRes.status).toBe(200);

    // 4. User A re-edits and verifies
    const verifyRes = await receiptPatch(
      new NextRequest(`http://127.0.0.1:3000/api/receipts/${receiptId}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE_NAME}=${tokA}`,
        },
        body: JSON.stringify({ ...patchBody1, merchant_name: "Bakmi Menteng Verified", approve: true }),
      }),
      { params: Promise.resolve({ id: receiptId }) },
    );
    expect(verifyRes.status).toBe(200);

    // 5. History endpoint returns exact chronological actors & diffs
    const histRes = await receiptHistoryGet(
      new NextRequest(`http://127.0.0.1:3000/api/receipts/${receiptId}/history`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokB}` },
      }),
      { params: Promise.resolve({ id: receiptId }) },
    );
    expect(histRes.status).toBe(200);
    const histJson = (await histRes.json()) as {
      events: Array<{ action: string; actor_email: string; diff_summary: Array<{ field: string }> | null }>;
    };
    expect(histJson.events.map((e) => e.action)).toEqual([
      "receipt.created",
      "receipt.processed",
      "receipt.updated",
      "receipt.verified",
    ]);
    expect(histJson.events.map((e) => e.actor_email)).toEqual([
      userA.email,
      "system@aira.local",
      userB.email,
      userA.email,
    ]);
    expect(histJson.events[2]!.diff_summary?.some((d) => d.field === "merchant_name")).toBe(true);

    // 6. User B cannot delete User A's receipt (403 + logged)
    const deniedDel = await receiptDelete(
      new NextRequest(`http://127.0.0.1:3000/api/receipts/${receiptId}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokB}` },
      }),
      { params: Promise.resolve({ id: receiptId }) },
    );
    expect(deniedDel.status).toBe(403);

    // 7. User A CAN delete own receipt
    const okDel = await receiptDelete(
      new NextRequest(`http://127.0.0.1:3000/api/receipts/${receiptId}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokA}` },
      }),
      { params: Promise.resolve({ id: receiptId }) },
    );
    expect(okDel.status).toBe(200);

    // 8. Seeded/legacy receipt (uploaded_by_user_id IS NULL) cannot be deleted by member, CAN be deleted by admin
    const { receipt: seededRec } = await repo.createPendingReceiptWithJob({
      user_id: "default-user",
      uploaded_by_user_id: null,
      merchant_name: "Seeded Stall",
      purchase_local_date: "2026-12-20",
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      file_object_key: `receipts/default-user/seeded-${runTag}.png`,
      file_mime_type: "image/png",
      file_size_bytes: png.byteLength,
      file_sha256: createHash("sha256").update(`seeded-${runTag}`).digest("hex"),
    });
    createdReceiptIds.push(seededRec.id);
    await storage.put(seededRec.file_object_key, png);

    const memberSeedDel = await receiptDelete(
      new NextRequest(`http://127.0.0.1:3000/api/receipts/${seededRec.id}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokB}` },
      }),
      { params: Promise.resolve({ id: seededRec.id }) },
    );
    expect(memberSeedDel.status).toBe(403);

    const adminSeedDel = await receiptDelete(
      new NextRequest(`http://127.0.0.1:3000/api/receipts/${seededRec.id}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokAdmin}` },
      }),
      { params: Promise.resolve({ id: seededRec.id }) },
    );
    expect(adminSeedDel.status).toBe(200);
  });

  test("advisory lock enforces 200-receipt cap and 2 GiB parser quota under concurrent inserts", async () => {
    const baseCount = await repo.countAllReceipts();
    const tightCap = baseCount + 1;
    const baseInput = (tag: string) => ({
      user_id: "default-user",
      max_receipts_total: tightCap,
      merchant_name: `Race ${tag}`,
      purchase_local_date: "2026-12-20",
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      file_object_key: `receipts/default-user/race-${runTag}-${tag}.png`,
      file_mime_type: "image/png",
      file_size_bytes: 128,
      file_sha256: createHash("sha256").update(`race-${runTag}-${tag}`).digest("hex"),
    });

    const raceReceipts = await Promise.allSettled([
      repo.createPendingReceiptWithJob(baseInput("1")),
      repo.createPendingReceiptWithJob(baseInput("2")),
    ]);
    const okReceipts = raceReceipts.filter((r) => r.status === "fulfilled");
    const errReceipts = raceReceipts.filter((r) => r.status === "rejected");
    expect(okReceipts.length).toBe(1);
    expect(errReceipts.length).toBe(1);
    expect((errReceipts[0] as PromiseRejectedResult).reason).toBeInstanceOf(ReceiptQuotaExceededError);
    createdReceiptIds.push((okReceipts[0] as PromiseFulfilledResult<{ receipt: { id: string } }>).value.receipt.id);

    // Concurrent parser quota race + owner-only delete freeing quota
    const owner = await hardening.upsertGoogleUser({
      googleSub: `sub-po-${runTag}`,
      email: `parser-owner-${runTag}@example.com`,
      name: "Parser Owner",
      avatarUrl: null,
      adminEmails: new Set(),
    });
    const peer = await hardening.upsertGoogleUser({
      googleSub: `sub-pp-${runTag}`,
      email: `parser-peer-${runTag}@example.com`,
      name: "Parser Peer",
      avatarUrl: null,
      adminEmails: new Set(),
    });
    createdUserIds.push(owner.id, peer.id);

    const beforeSummary = await hardening.getStorageSummary(10_000_000);
    const tightParserQuota = beforeSummary.used_bytes + 500;
    const raceParsers = await Promise.allSettled([
      hardening.createUploadWithQuota(
        {
          uploaded_by_user_id: owner.id,
          uploaded_by_email: owner.email,
          uploaded_by_name: owner.name,
          original_filename: "a.csv",
          storage_object_key: `parser-uploads/${owner.id}/race-a-${runTag}.csv`,
          file_size_bytes: 300,
          file_sha256: "a".repeat(64),
          compression: "none",
        },
        tightParserQuota,
      ),
      hardening.createUploadWithQuota(
        {
          uploaded_by_user_id: owner.id,
          uploaded_by_email: owner.email,
          uploaded_by_name: owner.name,
          original_filename: "b.csv",
          storage_object_key: `parser-uploads/${owner.id}/race-b-${runTag}.csv`,
          file_size_bytes: 300,
          file_sha256: "b".repeat(64),
          compression: "none",
        },
        tightParserQuota,
      ),
    ]);
    const okParsers = raceParsers.filter((r) => r.status === "fulfilled");
    const errParsers = raceParsers.filter((r) => r.status === "rejected");
    expect(okParsers.length).toBe(1);
    expect(errParsers.length).toBe(1);
    expect((errParsers[0] as PromiseRejectedResult).reason).toBeInstanceOf(ParserQuotaExceededError);

    const savedUpload = (okParsers[0] as PromiseFulfilledResult<{ id: string; storage_object_key: string }>).value;
    createdUploadIds.push(savedUpload.id);
    const storage = new LocalStorageAdapter(tmpUploads);
    await storage.put(savedUpload.storage_object_key, Buffer.from("id,val\n1,2\n"));

    expect(canDeleteOwnedResource({ id: peer.id, role: "member" }, owner.id)).toBe(false);
    const peerTok = await signSessionToken(peer.id, TEST_SECRET);
    const ownerTok = await signSessionToken(owner.id, TEST_SECRET);

    const peerDel = await parserUploadDelete(
      new NextRequest(`http://127.0.0.1:3000/api/tools/parser-insight/uploads/${savedUpload.id}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${peerTok}` },
      }),
      { params: Promise.resolve({ id: savedUpload.id }) },
    );
    expect(peerDel.status).toBe(403);
    expect(await storage.exists(savedUpload.storage_object_key)).toBe(true);

    const ownerDel = await parserUploadDelete(
      new NextRequest(`http://127.0.0.1:3000/api/tools/parser-insight/uploads/${savedUpload.id}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${ownerTok}` },
      }),
      { params: Promise.resolve({ id: savedUpload.id }) },
    );
    expect(ownerDel.status).toBe(200);
    expect(await storage.exists(savedUpload.storage_object_key)).toBe(false);
  });

  test("end-to-end parser upload route persists dataset, enables peer re-inspect, enforces owner delete, and CLI user-admin bans/unbans", async () => {
    const owner = await hardening.upsertGoogleUser({
      googleSub: `sub-e2e-po-${runTag}`,
      email: `e2e-po-${runTag}@example.com`,
      name: "E2E Parser Owner",
      avatarUrl: null,
      adminEmails: new Set(),
    });
    const peer = await hardening.upsertGoogleUser({
      googleSub: `sub-e2e-pp-${runTag}`,
      email: `e2e-pp-${runTag}@example.com`,
      name: "E2E Parser Peer",
      avatarUrl: null,
      adminEmails: new Set(),
    });
    createdUserIds.push(owner.id, peer.id);

    const ownerTok = await signSessionToken(owner.id, TEST_SECRET);
    const peerTok = await signSessionToken(peer.id, TEST_SECRET);

    // 1. Owner uploads CSV via POST /api/tools/parser-insight
    const csvText = "order_id,merchant,amount\n1,Warung Kopi,25000\n2,Bakmi GM,42000\n";
    const uploadRes = await parserPost(
      new NextRequest("http://127.0.0.1:3000/api/tools/parser-insight?filename=e2e-orders.csv", {
        method: "POST",
        headers: {
          "content-type": "text/csv",
          cookie: `${SESSION_COOKIE_NAME}=${ownerTok}`,
        },
        body: csvText,
      }),
    );
    expect(uploadRes.status).toBe(200);
    const uploadNdjson = await uploadRes.text();
    const uploadEvents = uploadNdjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; report?: { summary: { rowCount: number } } });
    const completeEvt = uploadEvents.find((e) => e.type === "complete");
    expect(completeEvt?.report?.summary.rowCount).toBe(2);

    // 2. Peer sees saved upload in GET /uploads with can_delete === false
    const listPeerRes = await parserUploadsGet(
      new NextRequest("http://127.0.0.1:3000/api/tools/parser-insight/uploads", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${peerTok}` },
      }),
    );
    expect(listPeerRes.status).toBe(200);
    const listPeerJson = (await listPeerRes.json()) as {
      uploads: Array<{
        id: string;
        original_filename: string;
        row_count: number | null;
        can_delete: boolean;
      }>;
    };
    const found = listPeerJson.uploads.find((u) => u.original_filename === "e2e-orders.csv");
    expect(found).toBeDefined();
    expect(found!.row_count).toBe(2);
    expect(found!.can_delete).toBe(false);
    createdUploadIds.push(found!.id);

    // 3. Peer re-inspects saved dataset via ?uploadId=<id>
    const reinspectRes = await parserPost(
      new NextRequest(`http://127.0.0.1:3000/api/tools/parser-insight?uploadId=${found!.id}`, {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${peerTok}` },
      }),
    );
    expect(reinspectRes.status).toBe(200);
    expect(await reinspectRes.text()).toContain('"type":"complete"');

    // 4. Peer cannot delete (403); Owner CAN delete (200)
    const peerDel = await parserUploadDelete(
      new NextRequest(`http://127.0.0.1:3000/api/tools/parser-insight/uploads/${found!.id}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${peerTok}` },
      }),
      { params: Promise.resolve({ id: found!.id }) },
    );
    expect(peerDel.status).toBe(403);

    const ownerDel = await parserUploadDelete(
      new NextRequest(`http://127.0.0.1:3000/api/tools/parser-insight/uploads/${found!.id}`, {
        method: "DELETE",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${ownerTok}` },
      }),
      { params: Promise.resolve({ id: found!.id }) },
    );
    expect(ownerDel.status).toBe(200);

    // 5. CLI scripts/user-admin.ts ban & unban smoke check
    const banProc = Bun.spawn(["bun", "run", "scripts/user-admin.ts", "ban", peer.email, "CLI integration ban"], {
      env: { ...process.env, DATABASE_URL: TEST_DB_URL },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await banProc.exited).toBe(0);
    const bannedUser = await hardening.findUserByEmail(peer.email);
    expect(bannedUser?.is_banned).toBe(true);
    expect(bannedUser?.banned_reason).toBe("CLI integration ban");

    const unbanProc = Bun.spawn(["bun", "run", "scripts/user-admin.ts", "unban", peer.email], {
      env: { ...process.env, DATABASE_URL: TEST_DB_URL },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await unbanProc.exited).toBe(0);
    const unbannedUser = await hardening.findUserByEmail(peer.email);
    expect(unbannedUser?.is_banned).toBe(false);
  });
});
