import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import type { ReceiptWithItems, StoragePort } from "../../src/lib/ports";
import { LocalStorageAdapter, resolveUploadDir } from "../../src/lib/storage/local";
import { serveReceiptFile } from "../../src/lib/storage/serve-file";

function makeReceiptStub(overrides: Partial<ReceiptWithItems> = {}): ReceiptWithItems {
  return {
    id: "846ed9f1-89fe-472f-a6ea-209a7985cd3d",
    user_id: "default-user",
    merchant_name: "Burger King - Cideng",
    merchant_normalized: "burger king cideng",
    platform: "email_pdf",
    order_reference: null,
    purchase_local_date: "2020-05-24",
    purchase_local_time: "18:35:00",
    purchased_at: "2020-05-24T11:35:00.000Z",
    receipt_timezone: "Asia/Jakarta",
    currency: "IDR",
    subtotal: 81364,
    discount_amount: 0,
    delivery_fee: 0,
    service_fee: 0,
    tax_amount: 8136,
    tip_amount: 0,
    total_amount: 89500,
    payment_method: "Dana",
    file_object_key: "receipts/default-user/orig.jpg",
    thumbnail_key: "thumbs/default-user/thumb.webp",
    file_mime_type: "image/jpeg",
    file_size_bytes: 4,
    file_sha256: "abc123sha",
    cv_provider: "rapid_ocr",
    cv_model: "stub",
    confidence_score: 0.95,
    arithmetic_verified: true,
    edited_by_user: false,
    verified_at: null,
    status: "verified",
    failure_reason: null,
    raw_extraction_json: null,
    extraction_notes: null,
    created_at: "2026-12-20T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
    items: [],
    insight: null,
    job: null,
    ...overrides,
  };
}

class MemoryStorage implements StoragePort {
  map = new Map<string, Buffer>();
  async put(key: string, data: Buffer): Promise<void> {
    this.map.set(key, data);
  }
  async get(key: string): Promise<Buffer> {
    const val = this.map.get(key);
    if (!val) throw new Error(`ENOENT: ${key}`);
    return val;
  }
  async exists(key: string): Promise<boolean> {
    return this.map.has(key);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

describe("resolveUploadDir", () => {
  test("resolves relative ./data/uploads to app package root from app dir and monorepo root", () => {
    const appDir = resolve(process.cwd());
    const repoRoot = resolve(appDir, "../..");
    const expected = resolve(appDir, "data/uploads");
    expect(resolveUploadDir("./data/uploads", { cwd: appDir })).toBe(expected);
    expect(resolveUploadDir("./data/uploads", { cwd: repoRoot })).toBe(expected);
  });

  test("warns when POSIX /data/uploads is configured on Windows", () => {
    const warnings: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    resolveUploadDir("/data/uploads", {
      platform: "win32",
      warn: (msg, meta) => warnings.push({ msg, meta }),
    });
    expect(warnings.length).toBe(1);
    expect(warnings[0]!.msg).toContain("UPLOAD_DIR=./data/uploads");
  });

  test("does not warn for POSIX /data/uploads on Linux", () => {
    const warnings: string[] = [];
    const out = resolveUploadDir("/data/uploads", {
      platform: "linux",
      warn: (msg) => warnings.push(msg),
    });
    expect(warnings.length).toBe(0);
    expect(out).toBe(resolve("/data/uploads"));
  });
});

describe("LocalStorageAdapter", () => {
  test("performs atomic put/get/exists/delete with no leftover .tmp files and passes healthCheck", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aira-storage-test-"));
    try {
      const storage = new LocalStorageAdapter(dir);
      const health = await storage.healthCheck();
      expect(health.ok).toBe(true);
      expect(health.location).toBe(resolve(dir));

      const key = "receipts/u1/sample.jpg";
      const payload = Buffer.from("receipt-bytes");
      expect(await storage.exists(key)).toBe(false);
      await storage.put(key, payload);
      expect(await storage.exists(key)).toBe(true);
      expect((await storage.get(key)).equals(payload)).toBe(true);

      const files = await readdir(join(dir, "receipts/u1"));
      expect(files).toEqual(["sample.jpg"]);

      await storage.delete(key);
      expect(await storage.exists(key)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects path traversal and null bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aira-storage-sec-"));
    try {
      const storage = new LocalStorageAdapter(dir);
      await expect(storage.put("../etc/passwd", Buffer.from("x"))).rejects.toThrow(/Invalid storage object key/);
      await expect(storage.get("a\0b")).rejects.toThrow(/Invalid storage object key/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("serveReceiptFile", () => {
  test("GET returns 200 with headers and exact bytes, HEAD returns empty body, and matching ETag returns 304", async () => {
    const detail = makeReceiptStub();
    const storage = new MemoryStorage();
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    await storage.put(detail.file_object_key, bytes);
    const deps = {
      queries: { getReceiptDetail: async () => detail },
      storage,
      userId: "default-user",
    };

    const getRes = await serveReceiptFile(
      new NextRequest(`http://localhost:3000/api/receipts/${detail.id}/file`),
      detail.id,
      deps,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/jpeg");
    expect(getRes.headers.get("content-length")).toBe("4");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getRes.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(getRes.headers.get("etag")).toBe('"abc123sha"');
    expect(Buffer.from(await getRes.arrayBuffer()).equals(bytes)).toBe(true);

    const headRes = await serveReceiptFile(
      new NextRequest(`http://localhost:3000/api/receipts/${detail.id}/file`, { method: "HEAD" }),
      detail.id,
      { ...deps, headOnly: true },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe("4");
    expect(headRes.headers.get("etag")).toBe('"abc123sha"');
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    const notModRes = await serveReceiptFile(
      new NextRequest(`http://localhost:3000/api/receipts/${detail.id}/file`, {
        headers: { "if-none-match": '"abc123sha"' },
      }),
      detail.id,
      deps,
    );
    expect(notModRes.status).toBe(304);
  });

  test("serves thumbnail when present and falls back to original JPEG when thumbnail is missing", async () => {
    const detail = makeReceiptStub();
    const storage = new MemoryStorage();
    const orig = Buffer.from([1, 2, 3, 4]);
    const thumb = Buffer.from([5, 6, 7]);
    await storage.put(detail.file_object_key, orig);
    await storage.put(detail.thumbnail_key!, thumb);

    const deps = {
      queries: { getReceiptDetail: async () => detail },
      storage,
      userId: "default-user",
    };

    const thumbRes = await serveReceiptFile(
      new NextRequest(`http://localhost:3000/api/receipts/${detail.id}/file?variant=thumb`),
      detail.id,
      deps,
    );
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/webp");
    expect(thumbRes.headers.get("etag")).toBe('"abc123sha-thumb"');
    expect(Buffer.from(await thumbRes.arrayBuffer()).equals(thumb)).toBe(true);

    await storage.delete(detail.thumbnail_key!);
    const fallbackRes = await serveReceiptFile(
      new NextRequest(`http://localhost:3000/api/receipts/${detail.id}/file?variant=thumb`),
      detail.id,
      deps,
    );
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("content-type")).toBe("image/jpeg");
    expect(fallbackRes.headers.get("etag")).toBe('"abc123sha"');
    expect(Buffer.from(await fallbackRes.arrayBuffer()).equals(orig)).toBe(true);
  });

  test("returns 404 with no-store when original is missing and 400 with no-store for invalid UUID", async () => {
    const detail = makeReceiptStub();
    const storage = new MemoryStorage();
    const deps = {
      queries: { getReceiptDetail: async () => detail },
      storage,
      userId: "default-user",
    };

    const missingRes = await serveReceiptFile(
      new NextRequest(`http://localhost:3000/api/receipts/${detail.id}/file`),
      detail.id,
      deps,
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get("cache-control")).toBe("no-store");

    const badUuidRes = await serveReceiptFile(
      new NextRequest("http://localhost:3000/api/receipts/not-a-uuid/file"),
      "not-a-uuid",
      deps,
    );
    expect(badUuidRes.status).toBe(400);
    expect(badUuidRes.headers.get("cache-control")).toBe("no-store");
  });
});
