import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { buildReceiptAuditSnapshot, computeReceiptDiff } from "../../src/lib/audit/service";
import { createPkcePair, exchangeGoogleCode } from "../../src/lib/auth/google-oauth";
import { canDeleteOwnedResource } from "../../src/lib/auth/guard";
import {
  sanitizeReturnTo,
  signOAuthState,
  signSessionToken,
  verifyOAuthState,
  verifySessionToken,
} from "../../src/lib/auth/session-token";
import { validateReceiptMediaDeep } from "../../src/lib/cv/magic-bytes";
import {
  cleanupOrphanedParserUploads,
  tryAcquireParserSlot,
  validateParserUploadFile,
} from "../../src/lib/parser/upload-store";
import type { ActorContext, ParserUploadPort, ParserUploadRecord, ReceiptWithItems, StoragePort } from "../../src/lib/ports";
import { serveReceiptFile } from "../../src/lib/storage/serve-file";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fakesig`;
}

function makeReceiptStub(overrides: Partial<ReceiptWithItems> = {}): ReceiptWithItems {
  return {
    id: "846ed9f1-89fe-472f-a6ea-209a7985cd3d",
    user_id: "default-user",
    uploaded_by_user_id: "u-owner",
    merchant_name: "Warung Kopi",
    merchant_normalized: "warung kopi",
    platform: "pos_thermal",
    order_reference: null,
    purchase_local_date: "2026-12-20",
    purchase_local_time: "10:15:00",
    purchased_at: "2026-12-20T03:15:00.000Z",
    receipt_timezone: "Asia/Jakarta",
    currency: "IDR",
    subtotal: 25000,
    discount_amount: 0,
    delivery_fee: 0,
    service_fee: 0,
    tax_amount: 2500,
    tax_inclusive: false,
    tip_amount: 0,
    total_amount: 27500,
    payment_method: "QRIS",
    file_object_key: "receipts/default-user/orig.png",
    thumbnail_key: null,
    file_mime_type: "image/png",
    file_size_bytes: 128,
    file_sha256: "abc123",
    cv_provider: "rapid_ocr",
    cv_model: "ppocrv5",
    confidence_score: 0.9,
    arithmetic_verified: true,
    edited_by_user: false,
    verified_at: null,
    status: "needs_review",
    failure_reason: null,
    raw_extraction_json: { huge: "ocr_dump_should_not_appear" },
    extraction_notes: null,
    created_at: "2026-12-20T03:15:00.000Z",
    updated_at: "2026-12-20T03:15:00.000Z",
    items: [
      {
        id: "item-1",
        receipt_id: "846ed9f1-89fe-472f-a6ea-209a7985cd3d",
        user_id: "default-user",
        purchase_local_date: "2026-12-20",
        raw_name: "Kopi Tubruk",
        canonical_name: "coffee",
        category: "beverage",
        food_tags: ["coffee"],
        quantity: 1,
        unit_price: 25000,
        line_total: 25000,
        modifiers: [],
        confidence: 0.95,
        search_text: "warung kopi coffee",
        embedding_model: null,
        created_at: "2026-12-20T03:15:00.000Z",
      },
    ],
    insight: null,
    job: null,
    ...overrides,
  };
}

describe("Auth, PKCE, Session Signing & Return-To Hardening", () => {
  test("PKCE S256 verifier matches SHA-256 base64url challenge", () => {
    const { codeVerifier, codeChallenge } = createPkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    const expected = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
    expect(codeChallenge).toBe(expected);
  });

  test("session tokens verify when intact and reject tampering, expiry, or short secrets", async () => {
    const now = 1_700_000_000_000;
    const token = await signSessionToken("user-123", TEST_SECRET, now, 3600);
    const valid = await verifySessionToken(token, TEST_SECRET, now + 10_000);
    expect(valid?.uid).toBe("user-123");

    // Tampered payload
    const [body, sig] = token.split(".");
    const tamperedBody = Buffer.from(JSON.stringify({ uid: "admin-999", iat: 1, exp: 9_999_999_999 })).toString(
      "base64url",
    );
    expect(await verifySessionToken(`${tamperedBody}.${sig}`, TEST_SECRET, now + 10_000)).toBeNull();
    expect(await verifySessionToken(`${body}.invalid`, TEST_SECRET, now + 10_000)).toBeNull();

    // Expired token
    expect(await verifySessionToken(token, TEST_SECRET, now + 3_700_000)).toBeNull();

    // Short secret rejected
    expect(await verifySessionToken(token, "short-secret", now + 10_000)).toBeNull();
  });

  test("OAuth state cookies verify PKCE state/nonce and reject tampering", async () => {
    const now = 1_700_000_000_000;
    const signed = await signOAuthState(
      {
        state: "st-1",
        nonce: "nc-1",
        code_verifier: "cv-1",
        return_to: "/receipts",
        exp: Math.floor(now / 1000) + 600,
      },
      TEST_SECRET,
    );
    const ok = await verifyOAuthState(signed, TEST_SECRET, now + 10_000);
    expect(ok?.state).toBe("st-1");
    expect(ok?.nonce).toBe("nc-1");
    expect(await verifyOAuthState(signed, TEST_SECRET, now + 700_000)).toBeNull();
  });

  test("sanitizeReturnTo blocks open redirects, protocol-relative URLs, and login loops", () => {
    expect(sanitizeReturnTo("/receipts?status=needs_review")).toBe("/receipts?status=needs_review");
    expect(sanitizeReturnTo("/tools/parser-insight")).toBe("/tools/parser-insight");
    expect(sanitizeReturnTo("//evil.example/phish")).toBe("/");
    expect(sanitizeReturnTo("https://evil.example")).toBe("/");
    expect(sanitizeReturnTo("/\\evil.example")).toBe("/");
    expect(sanitizeReturnTo("/login?next=/")).toBe("/");
    expect(sanitizeReturnTo("/api/auth/me")).toBe("/");
    expect(sanitizeReturnTo("/receipts\r\nSet-Cookie:x=1")).toBe("/");
  });

  test("exchangeGoogleCode validates ID token claims, nonce, and verified email", async () => {
    const nowSec = 1_700_000_000;
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({
            access_token: "acc-123",
            id_token: makeJwt({
              iss: "https://accounts.google.com",
              aud: "client-abc",
              exp: nowSec + 3600,
              nonce: "nonce-xyz",
              sub: "google-sub-42",
              email_verified: true,
            }),
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          sub: "google-sub-42",
          email: "HR.Reviewer@Example.com",
          email_verified: true,
          name: "HR Reviewer",
          picture: "https://lh3.googleusercontent.com/avatar.png",
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const profile = await exchangeGoogleCode({
      code: "code-1",
      codeVerifier: "verifier-1",
      clientId: "client-abc",
      clientSecret: "sec-1",
      redirectUri: "https://aira.madacoda.dev/api/auth/callback/google",
      expectedNonce: "nonce-xyz",
      fetchImpl: mockFetch,
      nowSec,
    });
    expect(profile).toEqual({
      sub: "google-sub-42",
      email: "hr.reviewer@example.com",
      name: "HR Reviewer",
      avatarUrl: "https://lh3.googleusercontent.com/avatar.png",
    });

    await expect(
      exchangeGoogleCode({
        code: "code-1",
        codeVerifier: "verifier-1",
        clientId: "client-abc",
        clientSecret: "sec-1",
        redirectUri: "https://aira.madacoda.dev/api/auth/callback/google",
        expectedNonce: "wrong-nonce",
        fetchImpl: mockFetch,
        nowSec,
      }),
    ).rejects.toThrow(/nonce mismatch/i);
  });
});

describe("Owner-Only Delete ACL & Chronological Audit Diff Engine", () => {
  const owner: ActorContext = {
    id: "u-1",
    email: "owner@example.com",
    name: "Owner",
    avatar_url: null,
    role: "member",
    is_banned: false,
  };
  const peer: ActorContext = {
    id: "u-2",
    email: "peer@example.com",
    name: "Peer",
    avatar_url: null,
    role: "member",
    is_banned: false,
  };
  const admin: ActorContext = {
    id: "u-3",
    email: "admin@example.com",
    name: "Admin",
    avatar_url: null,
    role: "admin",
    is_banned: false,
  };

  test("canDeleteOwnedResource restricts delete to uploader or admin and protects seeded rows", () => {
    expect(canDeleteOwnedResource(owner, "u-1")).toBe(true);
    expect(canDeleteOwnedResource(peer, "u-1")).toBe(false);
    expect(canDeleteOwnedResource(admin, "u-1")).toBe(true);
    expect(canDeleteOwnedResource(owner, null)).toBe(false);
    expect(canDeleteOwnedResource(admin, null)).toBe(true);
  });

  test("buildReceiptAuditSnapshot strips OCR blobs and computeReceiptDiff records exact sequential changes", () => {
    const before = buildReceiptAuditSnapshot(makeReceiptStub());
    expect(JSON.stringify(before)).not.toContain("ocr_dump_should_not_appear");

    const edited = makeReceiptStub({
      merchant_name: "Warung Kopi Nusantara",
      total_amount: 30000,
      status: "verified",
    });
    const after = buildReceiptAuditSnapshot(edited);
    const diff = computeReceiptDiff(before, after);
    expect(diff).toEqual([
      { field: "merchant_name", from: "Warung Kopi", to: "Warung Kopi Nusantara" },
      { field: "total_amount", from: 27500, to: 30000 },
      { field: "status", from: "needs_review", to: "verified" },
    ]);
  });
});

describe("Deep Receipt Media Validation, CSP Sandbox & Parser File Hardening", () => {
  test("validateReceiptMediaDeep accepts valid images/PDFs and rejects corrupt, polyglot, tiny, or encrypted payloads", async () => {
    const validPng = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();
    expect(await validateReceiptMediaDeep(validPng, "image/png")).toEqual({
      ok: true,
      width: 64,
      height: 64,
    });

    // Polyglot: PNG payload claimed as JPEG
    const polyglot = await validateReceiptMediaDeep(validPng, "image/jpeg");
    expect(polyglot.ok).toBe(false);
    if (!polyglot.ok) expect(polyglot.status).toBe(415);

    // Too small (<32px)
    const tinyPng = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .png()
      .toBuffer();
    const tinyRes = await validateReceiptMediaDeep(tinyPng, "image/png");
    expect(tinyRes.ok).toBe(false);
    if (!tinyRes.ok) expect(tinyRes.status).toBe(422);

    // Corrupt PNG bytes
    const corruptPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, 2, 3]);
    const corruptRes = await validateReceiptMediaDeep(corruptPng, "image/png");
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) expect(corruptRes.status).toBe(422);

    // Valid vs truncated vs encrypted PDF
    const okPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n");
    expect(await validateReceiptMediaDeep(okPdf, "application/pdf")).toEqual({ ok: true });

    const truncPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\n" + " ".repeat(80));
    expect((await validateReceiptMediaDeep(truncPdf, "application/pdf")).ok).toBe(false);

    const encPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Encrypt 5 0 R >>\nendobj\n%%EOF\n");
    expect((await validateReceiptMediaDeep(encPdf, "application/pdf")).ok).toBe(false);
  });

  test("serveReceiptFile applies strict sandbox CSP header", async () => {
    const detail = makeReceiptStub();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const storage: StoragePort = {
      async put() {},
      async get() {
        return bytes;
      },
      async exists() {
        return true;
      },
      async delete() {},
    };
    const res = await serveReceiptFile(
      new NextRequest(`http://localhost/api/receipts/${detail.id}/file`),
      detail.id,
      { queries: { getReceiptDetail: async () => detail }, storage, userId: "default-user" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("validateParserUploadFile blocks disguised binaries, invalid extensions, and oversized files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aira-parser-val-"));
    try {
      const csvPath = join(dir, "good.csv");
      await writeFile(csvPath, "id,amount\n1,25000\n");
      const okCsv = await validateParserUploadFile(csvPath, "good.csv", 19, 1024 * 1024);
      expect(okCsv).toEqual({ ok: true, ext: ".csv", compression: "none" });

      const fakeCsvExe = join(dir, "payload.csv");
      await writeFile(fakeCsvExe, Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]));
      const badExe = await validateParserUploadFile(fakeCsvExe, "payload.csv", 6, 1024 * 1024);
      expect(badExe.ok).toBe(false);
      if (!badExe.ok) expect(badExe.status).toBe(415);

      const fakeZip = join(dir, "bad.zip");
      await writeFile(fakeZip, "not-a-zip");
      const badZip = await validateParserUploadFile(fakeZip, "bad.zip", 9, 1024 * 1024);
      expect(badZip.ok).toBe(false);
      if (!badZip.ok) expect(badZip.status).toBe(415);

      const badExt = await validateParserUploadFile(csvPath, "script.sh", 19, 1024 * 1024);
      expect(badExt.ok).toBe(false);
      if (!badExt.ok) expect(badExt.status).toBe(415);

      const tooBig = await validateParserUploadFile(csvPath, "good.csv", 2048, 1024);
      expect(tooBig.ok).toBe(false);
      if (!tooBig.ok) expect(tooBig.status).toBe(413);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tryAcquireParserSlot caps concurrent parses and cleanupOrphanedParserUploads deletes only stale orphans", async () => {
    const r1 = tryAcquireParserSlot(2);
    const r2 = tryAcquireParserSlot(2);
    const r3 = tryAcquireParserSlot(2);
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(r3).toBeNull();
    r1?.();
    const r4 = tryAcquireParserSlot(2);
    expect(r4).not.toBeNull();
    r2?.();
    r4?.();

    const deletedKeys: string[] = [];
    const now = Date.now();
    const storage: StoragePort = {
      async put() {},
      async get() {
        return Buffer.alloc(0);
      },
      async exists() {
        return true;
      },
      async delete(k) {
        deletedKeys.push(k);
      },
      async listKeysUnder() {
        return [
          { key: "parser-uploads/u1/known.csv", sizeBytes: 100, mtimeMs: now - 3_600_000 },
          { key: "parser-uploads/u1/fresh-orphan.csv", sizeBytes: 100, mtimeMs: now - 10_000 },
          { key: "parser-uploads/u1/stale-orphan.csv", sizeBytes: 100, mtimeMs: now - 600_000 },
        ];
      },
    };
    const uploadsRepo: ParserUploadPort = {
      async getStorageSummary(quotaBytes) {
        return { used_bytes: 100, quota_bytes: quotaBytes, remaining_bytes: quotaBytes - 100, file_count: 1 };
      },
      async listUploads() {
        return [
          {
            id: "11111111-1111-4111-8111-111111111111",
            uploaded_by_user_id: "u1",
            uploaded_by_email: "u1@example.com",
            uploaded_by_name: "U1",
            original_filename: "known.csv",
            storage_object_key: "parser-uploads/u1/known.csv",
            file_size_bytes: 100,
            file_sha256: "a".repeat(64),
            compression: "none",
            row_count: 1,
            column_count: 1,
            quality_score: 100,
            last_parsed_at: null,
            created_at: new Date().toISOString(),
          } satisfies ParserUploadRecord,
        ];
      },
      async getUploadById() {
        return null;
      },
      async createUploadWithQuota() {
        throw new Error("unused");
      },
      async updateParseStats() {},
      async deleteUpload() {
        return null;
      },
    };

    const removed = await cleanupOrphanedParserUploads(storage, uploadsRepo, { minAgeMs: 300_000 });
    expect(removed).toBe(1);
    expect(deletedKeys).toEqual(["parser-uploads/u1/stale-orphan.csv"]);
  });
});
