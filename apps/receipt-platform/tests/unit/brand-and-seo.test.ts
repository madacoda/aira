import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import manifest from "../../src/app/manifest";
import robots from "../../src/app/robots";
import sitemap from "../../src/app/sitemap";
import {
  getSiteUrl,
  SITE_BRAND_COLOR,
  SITE_DESCRIPTION,
  SITE_NAME,
  SITE_THEME_COLOR_LIGHT,
  SITE_TITLE,
} from "../../src/lib/site";

const APP_ROOT = resolve(import.meta.dir, "../..");

async function assertOpaqueImage(relPath: string, width: number, height: number): Promise<void> {
  const fullPath = resolve(APP_ROOT, relPath);
  expect(existsSync(fullPath)).toBe(true);
  const meta = await sharp(fullPath).metadata();
  expect(meta.width).toBe(width);
  expect(meta.height).toBe(height);

  if (meta.hasAlpha) {
    const stats = await sharp(fullPath).stats();
    const alpha = stats.channels[3];
    expect(alpha?.min).toBe(255);
  }
}

describe("AIRA Brand Assets & SEO Metadata", () => {
  test("favicon.ico is a valid multi-resolution 16/32/48 ICO containing PNG frames", () => {
    const icoPath = resolve(APP_ROOT, "public/favicon.ico");
    expect(existsSync(icoPath)).toBe(true);
    const buf = readFileSync(icoPath);
    expect(buf.readUInt16LE(0)).toBe(0); // reserved
    expect(buf.readUInt16LE(2)).toBe(1); // icon type
    expect(buf.readUInt16LE(4)).toBe(3); // 3 frames

    const sizes = [0, 1, 2].map((i) => {
      const entry = 6 + i * 16;
      return [buf.readUInt8(entry), buf.readUInt8(entry + 1)];
    });
    expect(sizes).toEqual([
      [16, 16],
      [32, 32],
      [48, 48],
    ]);
  });

  test("raster icons, maskable PWA icon, Apple touch icon, and social cards match exact dimensions & opacity rules", async () => {
    const checks: Array<[string, number, number]> = [
      ["public/icons/icon-48.png", 48, 48],
      ["public/icons/icon-192.png", 192, 192],
      ["public/icons/icon-512.png", 512, 512],
      ["public/brand/aira-icon-1024.png", 1024, 1024],
    ];
    for (const [relPath, w, h] of checks) {
      const fullPath = resolve(APP_ROOT, relPath);
      expect(existsSync(fullPath)).toBe(true);
      const meta = await sharp(fullPath).metadata();
      expect(meta.width).toBe(w);
      expect(meta.height).toBe(h);
    }

    await assertOpaqueImage("public/icons/icon-512-maskable.png", 512, 512);
    await assertOpaqueImage("public/icons/apple-touch-icon.png", 180, 180);
    await assertOpaqueImage("src/app/opengraph-image.png", 1200, 630);
    await assertOpaqueImage("src/app/twitter-image.png", 1200, 630);

    expect(existsSync(resolve(APP_ROOT, "src/app/opengraph-image.alt.txt"))).toBe(true);
    expect(existsSync(resolve(APP_ROOT, "src/app/twitter-image.alt.txt"))).toBe(true);
  });

  test("SVG icon variants satisfy adaptive dark-mode and Safari pinned-tab monochrome rules", () => {
    const adaptiveSvg = readFileSync(resolve(APP_ROOT, "public/icons/icon.svg"), "utf8");
    expect(adaptiveSvg).toContain("prefers-color-scheme: dark");
    expect(adaptiveSvg).toContain("#3BB293");

    const pinnedSvg = readFileSync(resolve(APP_ROOT, "public/icons/safari-pinned-tab.svg"), "utf8");
    expect(pinnedSvg).toContain('fill="#000000"');
    expect(pinnedSvg).not.toContain("linearGradient");
    expect(pinnedSvg).not.toContain("stroke=");

    for (const brandFile of [
      "public/brand/aira-icon.svg",
      "public/brand/aira-icon-dark.svg",
      "public/brand/aira-icon-mono.svg",
    ]) {
      expect(existsSync(resolve(APP_ROOT, brandFile))).toBe(true);
    }
    expect(readFileSync(resolve(APP_ROOT, "public/brand/aira-icon-mono.svg"), "utf8")).toContain("currentColor");
  });

  test("getSiteUrl honors NEXT_PUBLIC_SITE_URL, falls back cleanly on malformed values, and supports APP_PORT", () => {
    expect(getSiteUrl({ APP_PORT: "4123" }).origin).toBe("http://127.0.0.1:4123");
    expect(getSiteUrl({ NEXT_PUBLIC_SITE_URL: "https://ledger.aira.example/app" }).href).toBe(
      "https://ledger.aira.example/app",
    );
    expect(getSiteUrl({ NEXT_PUBLIC_SITE_URL: "not-a-valid-url", APP_PORT: "3000" }).origin).toBe(
      "http://127.0.0.1:3000",
    );
    expect(getSiteUrl({ NEXT_PUBLIC_SITE_URL: "javascript:alert(1)" }).origin).toBe(
      "http://127.0.0.1:3000",
    );
  });

  test("manifest(), robots(), and sitemap() emit valid PWA and SEO definitions", () => {
    const m = manifest();
    expect(m.name).toBe(SITE_TITLE);
    expect(m.short_name).toBe(SITE_NAME);
    expect(m.display).toBe("standalone");
    expect(m.background_color).toBe(SITE_THEME_COLOR_LIGHT);
    expect(m.theme_color).toBe(SITE_BRAND_COLOR);
    expect(m.icons?.some((i) => i.src === "/icons/icon-512-maskable.png" && i.purpose === "maskable")).toBe(true);
    expect(m.icons?.some((i) => i.src === "/icons/icon-192.png" && i.sizes === "192x192")).toBe(true);

    const r = robots();
    expect(r.sitemap).toMatch(/\/sitemap\.xml$/);
    expect(r.rules).toEqual({ userAgent: "*", allow: "/", disallow: ["/api/"] });

    const s = sitemap();
    const urls = s.map((entry) => new URL(entry.url).pathname);
    expect(urls).toEqual(["/", "/upload", "/receipts", "/chat"]);
  });

  test("SEO and social alt copy avoid em-dashes, newlines, and leaked internal stack jargon", () => {
    const ogAlt = readFileSync(resolve(APP_ROOT, "src/app/opengraph-image.alt.txt"), "utf8");
    const twAlt = readFileSync(resolve(APP_ROOT, "src/app/twitter-image.alt.txt"), "utf8");
    const copies = [SITE_TITLE, SITE_DESCRIPTION, ogAlt, twAlt];
    for (const text of copies) {
      expect(text).not.toContain("—");
      expect(text).not.toMatch(/[\r\n]/);
      expect(text).not.toMatch(/RapidOCR|pgvector|PP-OCRv5/i);
    }
  });
});
