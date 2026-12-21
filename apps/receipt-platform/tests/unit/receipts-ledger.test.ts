import { describe, expect, test } from "bun:test";
import { formatShortDate, splitFormattedMoney } from "../../src/lib/format";
import type { ReceiptRecord } from "../../src/lib/ports";
import { buildReceiptsPdf } from "../../src/lib/receipts/export-pdf";
import { buildExpenseReportSummary, dispRound } from "../../src/lib/receipts/report-summary";

const BANNED_SLOP_RE =
  /\b(?:delve|robust|comprehensive|landscape|leverage|seamless|synergy|tapestry|foster|underscore|notable|significant|holistic|key takeaways|streamline|empower|elevate|pivotal|paramount|moreover|furthermore|additionally)\b/i;

function makeReceipt(overrides: Partial<ReceiptRecord> = {}): ReceiptRecord {
  return {
    id: "00000000-0000-4000-8000-000000000010",
    user_id: "default-user",
    merchant_name: "Kopi Kenangan",
    merchant_normalized: "kopi kenangan",
    platform: "grabfood",
    order_reference: null,
    purchase_local_date: "2026-12-20",
    purchase_local_time: "09:15:00",
    purchased_at: null,
    receipt_timezone: "Asia/Jakarta",
    currency: "IDR",
    subtotal: 45000,
    discount_amount: 5000,
    delivery_fee: 10000,
    service_fee: 2000,
    tax_amount: 0,
    tip_amount: 0,
    total_amount: 52000,
    payment_method: "GoPay",
    file_object_key: "receipts/k.jpg",
    thumbnail_key: null,
    file_mime_type: "image/jpeg",
    file_size_bytes: 1200,
    file_sha256: "abc",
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
    created_at: "2026-12-20T02:15:00Z",
    updated_at: "2026-12-20T02:15:00Z",
    item_count: 2,
    ...overrides,
  };
}

describe("Receipts Ledger helpers", () => {
  test("splitFormattedMoney separates currency code, integer part, and decimal fraction", () => {
    expect(splitFormattedMoney("IDR", 52000)).toEqual({
      code: "IDR",
      whole: "52,000",
      fraction: "",
    });
    expect(splitFormattedMoney("usd", 1234.5)).toEqual({
      code: "USD",
      whole: "1,234",
      fraction: ".50",
    });
    expect(splitFormattedMoney("USD", 0)).toEqual({
      code: "USD",
      whole: "0",
      fraction: ".00",
    });
    expect(splitFormattedMoney("JPY", 1500)).toEqual({
      code: "JPY",
      whole: "1,500",
      fraction: "",
    });
  });

  test("formatShortDate formats calendar dates without UTC timezone shifting", () => {
    expect(formatShortDate("2026-12-20")).toBe("20 Dec 2026");
    expect(formatShortDate("2025-01-05")).toBe("5 Jan 2025");
    expect(formatShortDate("invalid")).toBe("invalid");
    expect(formatShortDate("2026-13-01")).toBe("2026-13-01");
  });

  test("buildExpenseReportSummary isolates currencies, excludes unverified/unknown merchants, handles tax-inclusive PB1, and stays free of AI slop", () => {
    const rows: ReceiptRecord[] = [
      makeReceipt({
        id: "1",
        merchant_name: "Fore Coffee",
        merchant_normalized: "fore coffee",
        platform: "gofood",
        purchase_local_date: "2026-12-10",
        currency: "IDR",
        subtotal: 50000,
        discount_amount: 10000,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 3636, // PB1 already included in subtotal 50000 - 10000 = 40000
        tip_amount: 0,
        total_amount: 40000,
      }),
      makeReceipt({
        id: "2",
        merchant_name: "",
        merchant_normalized: "",
        platform: "pos_thermal",
        purchase_local_date: "2026-12-12",
        currency: "IDR",
        subtotal: 30000,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 30000,
        edited_by_user: true,
        status: "verified",
      }),
      makeReceipt({
        id: "3",
        merchant_name: "Five Guys",
        merchant_normalized: "five guys",
        platform: "doordash",
        purchase_local_date: "2026-12-15",
        currency: "USD",
        subtotal: 20,
        discount_amount: 0,
        delivery_fee: 4,
        service_fee: 2,
        tax_amount: 1.8,
        tip_amount: 3,
        total_amount: 30.8,
      }),
      makeReceipt({
        id: "4",
        merchant_name: "Pending Cafe",
        merchant_normalized: "pending cafe",
        platform: "other",
        purchase_local_date: "2026-12-18",
        currency: "IDR",
        subtotal: 99000,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 99000,
        status: "needs_review",
      }),
    ];

    const model = buildExpenseReportSummary(rows, {
      scopeLabel: "All receipts",
      generatedDateIso: "2026-12-20",
      totalMatchingCount: 4,
    });

    expect(model.verifiedCount).toBe(3);
    expect(model.needsReviewCount).toBe(1);
    expect(model.unknownMerchantVerifiedCount).toBe(1);

    const idr = model.verifiedByCurrency.find((c) => c.currency === "IDR")!;
    expect(idr.totalAmount).toBe(70000);
    expect(idr.taxInclusiveCount).toBe(1);
    expect(idr.addedTaxAmount).toBe(0);
    expect(idr.feeRatioPct).toBe(0);
    expect(model.topMerchantsByCurrency.IDR?.map((m) => m.merchant)).toEqual(["Fore Coffee"]);

    const usd = model.verifiedByCurrency.find((c) => c.currency === "USD")!;
    expect(usd.totalAmount).toBe(30.8);
    expect(usd.addedTaxAmount).toBe(1.8);

    const pendingIdr = model.unverifiedByCurrency.find((c) => c.currency === "IDR")!;
    expect(pendingIdr.totalAmount).toBe(99000);

    const prose = model.narrativeParagraphs.join(" ");
    expect(prose).not.toContain("\u2014");
    expect(prose).not.toContain("!");
    expect(prose).not.toMatch(BANNED_SLOP_RE);
    expect(prose).toContain("IDR 70,000");
    expect(prose).toContain("USD 30.80");
    expect(prose).toContain("unknown merchant");
  });

  test("buildReceiptsPdf emits valid single- and multi-page PDF 1.4 with accurate xref offsets and escaped literals", () => {
    const specialRows = [
      makeReceipt({
        id: "a1",
        merchant_name: "Kopi (Promo) \\ Test’s — Café",
        payment_method: "QRIS",
      }),
      makeReceipt({
        id: "a2",
        merchant_name: "",
        currency: "USD",
        subtotal: 12.5,
        discount_amount: 0,
        delivery_fee: 2,
        service_fee: 0,
        tax_amount: 1,
        tip_amount: 0,
        total_amount: 15.5,
        status: "needs_review",
      }),
    ];

    const singleBytes = buildReceiptsPdf(specialRows, {
      scopeLabel: "Filtered ledger export",
      generatedDateIso: "2026-12-20",
      totalMatchingCount: 2,
      activeFilters: ["Currency: IDR"],
    });
    const singleText = new TextDecoder("latin1").decode(singleBytes);

    expect(singleText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(singleText.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(singleText).toContain("/Count 1");
    expect(singleText).toContain("\\(Promo\\) \\\\ Test\\222s \\227 Caf\\351");

    // Verify every xref byte offset points directly to "N 0 obj"
    const xrefIdx = singleText.indexOf("xref\n");
    expect(xrefIdx).toBeGreaterThan(0);
    const xrefSection = singleText.slice(xrefIdx).split("trailer")[0]!;
    const entries = xrefSection.trim().split("\n").slice(2);
    for (let i = 1; i < entries.length; i++) {
      const offset = Number(entries[i]!.slice(0, 10));
      expect(singleText.slice(offset, offset + `${i} 0 obj`.length)).toBe(`${i} 0 obj`);
    }

    // Multi-page pagination check (65 rows spans >= 2 pages and repeats header)
    const manyRows = Array.from({ length: 65 }, (_, i) =>
      makeReceipt({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        merchant_name: `Merchant #${i + 1}`,
        total_amount: 20000 + i * 1000,
      }),
    );
    const multiBytes = buildReceiptsPdf(manyRows, {
      scopeLabel: "All receipts",
      generatedDateIso: "2026-12-20",
      totalMatchingCount: 65,
    });
    const multiText = new TextDecoder("latin1").decode(multiBytes);
    const countMatch = /\/Count\s+(\d+)/.exec(multiText);
    expect(Number(countMatch?.[1])).toBeGreaterThanOrEqual(2);
    expect(multiText).toContain("ITEMIZED RECEIPT LEDGER \\(CONTINUED\\)");
    expect(multiText).toContain("Page 1 of ");
    expect(multiText).toContain("Page 2 of ");
    expect(singleText).toMatch(/\/Info \d+ 0 R/);
    expect(singleText).toContain("/CreationDate (D:20261220000000Z)");
    expect(singleText).toContain("STMT-20261220-");
  });

  test("reconciles vertically across tax-inclusive, post-discount POS, and cash rounding receipts", () => {
    const rows: ReceiptRecord[] = [
      // Classic PB1 tax-inclusive (Indomaret)
      makeReceipt({
        id: "r1",
        merchant_name: "Indomaret",
        currency: "IDR",
        subtotal: 79100,
        discount_amount: 10400,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 7839,
        tip_amount: 0,
        total_amount: 68700,
      }),
      // Post-discount tax-inclusive POS memo tax (Fore Coffee)
      makeReceipt({
        id: "r2",
        merchant_name: "Fore Coffee",
        currency: "IDR",
        subtotal: 59400,
        discount_amount: 6600,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 5400,
        tip_amount: 0,
        total_amount: 59400,
      }),
      // Cash rounding variance (Djournal Coffee)
      makeReceipt({
        id: "r3",
        merchant_name: "Djournal Coffee",
        currency: "IDR",
        subtotal: 56078,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 56000,
      }),
      // USD receipt with separate service fee (0.9%) and added tax (8.0%)
      makeReceipt({
        id: "r4",
        merchant_name: "1660 India Street",
        currency: "USD",
        subtotal: 528.24,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 4.73,
        tax_amount: 42.21,
        tip_amount: 0,
        total_amount: 575.18,
      }),
    ];

    const model = buildExpenseReportSummary(rows, {
      scopeLabel: "All receipts",
      generatedDateIso: "2026-12-20",
      totalMatchingCount: rows.length,
    });

    const idr = model.verifiedByCurrency.find((c) => c.currency === "IDR")!;
    expect(idr.taxInclusiveCount).toBe(2);
    expect(idr.includedTaxAmount).toBe(13239);
    expect(idr.addedTaxAmount).toBe(0);
    expect(idr.roundingAdjustment).toBe(6522); // +6600 post-discount Fore memo - 78 Djournal rounding

    const usd = model.verifiedByCurrency.find((c) => c.currency === "USD")!;
    expect(usd.deliveryServiceFeePct).toBe(0.9);
    expect(usd.addedTaxPct).toBe(8.0);
    expect(usd.roundingAdjustment).toBe(0);

    for (const c of model.verifiedByCurrency) {
      const reconciled = dispRound(
        c.currency,
        dispRound(c.currency, c.subtotal) -
          dispRound(c.currency, c.discount) +
          dispRound(c.currency, c.feesTotal) +
          dispRound(c.currency, c.addedTaxAmount) +
          dispRound(c.currency, c.tipAmount) +
          c.roundingAdjustment,
      );
      expect(reconciled).toBe(dispRound(c.currency, c.totalAmount));
    }
  });

  test("sorts ledger newest-first, flags duplicates and canceled notices, and builds exact exclusion summary", () => {
    const rows: ReceiptRecord[] = [
      makeReceipt({
        id: "old-1",
        merchant_name: "Spiral Diner",
        merchant_normalized: "spiral diner",
        purchase_local_date: "2019-06-16",
        purchase_local_time: "18:00:00",
        currency: "USD",
        subtotal: 46.54,
        delivery_fee: 0,
        service_fee: 0,
        discount_amount: 0,
        tax_amount: 3.84,
        total_amount: 50.38,
      }),
      makeReceipt({
        id: "dup-a",
        merchant_name: "SABILAL GRUP",
        merchant_normalized: "sabilal grup",
        purchase_local_date: "2026-01-21",
        purchase_local_time: "12:00:00",
        created_at: "2026-01-21T05:00:00Z",
        currency: "IDR",
        subtotal: 249000,
        delivery_fee: 0,
        service_fee: 0,
        discount_amount: 0,
        total_amount: 249000,
      }),
      makeReceipt({
        id: "dup-b",
        merchant_name: "SABILAL GRUP",
        merchant_normalized: "sabilal grup",
        purchase_local_date: "2026-01-21",
        purchase_local_time: "12:00:00",
        created_at: "2026-01-21T05:05:00Z",
        currency: "IDR",
        subtotal: 249000,
        delivery_fee: 0,
        service_fee: 0,
        discount_amount: 0,
        total_amount: 249000,
      }),
      makeReceipt({
        id: "cancel-1",
        merchant_name: "",
        merchant_normalized: "",
        purchase_local_date: "2026-12-20",
        purchase_local_time: "20:01:00",
        currency: "IDR",
        subtotal: 81364,
        delivery_fee: 0,
        service_fee: 0,
        discount_amount: 0,
        tax_amount: 8136,
        total_amount: 89500,
        status: "needs_review",
        canceled_banner: "Order Canceled",
      }),
    ];

    const model = buildExpenseReportSummary(rows, {
      scopeLabel: "All receipts",
      generatedDateIso: "2026-12-20",
      totalMatchingCount: 4,
    });

    expect(model.ledgerRows.map((r) => r.id)).toEqual(["cancel-1", "dup-b", "dup-a", "old-1"]);
    expect(model.potentialDuplicateGroups).toHaveLength(1);
    expect(model.duplicateReceiptIds).toEqual(["dup-b", "dup-a"]);
    expect(model.canceledBannerCount).toBe(1);
    expect(model.unverifiedCanceledCount).toBe(1);
    expect(model.unverifiedStatusSummary).toBe(
      "Excluded from verified totals: 1 waiting for review (IDR 89,500). 1 shows a canceled notice.",
    );
    expect(model.unverifiedStatusSummary).not.toContain("failed");

    const prose = model.narrativeParagraphs.join(" ");
    expect(prose).not.toContain("\u2014");
    expect(prose).not.toContain("!");
    expect(prose).not.toMatch(BANNED_SLOP_RE);
  });

  test("renders dual-currency merchants, /Info metadata, Pending/failed rows, and valid xref offsets", () => {
    const rows: ReceiptRecord[] = [
      makeReceipt({
        id: "id-1",
        merchant_name: "SABILAL GRUP",
        merchant_normalized: "sabilal grup",
        currency: "IDR",
        subtotal: 249000,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        total_amount: 249000,
        edited_by_user: true,
      }),
      makeReceipt({
        id: "us-1",
        merchant_name: "Spiral Diner",
        merchant_normalized: "spiral diner",
        currency: "USD",
        subtotal: 46.54,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 3.84,
        total_amount: 50.38,
      }),
      makeReceipt({
        id: "pend-1",
        merchant_name: "",
        merchant_normalized: "",
        currency: "IDR",
        subtotal: 0,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        total_amount: 0,
        status: "pending",
      }),
      makeReceipt({
        id: "fail-1",
        merchant_name: "",
        merchant_normalized: "",
        currency: "IDR",
        subtotal: 0,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        total_amount: 0,
        status: "failed",
      }),
    ];

    const bytes = buildReceiptsPdf(rows, {
      scopeLabel: "Filtered receipts",
      generatedDateIso: "2026-12-20",
      totalMatchingCount: 6,
      activeFilters: ["From: 2026-01-01"],
    });
    const text = new TextDecoder("latin1").decode(bytes);
    expect(text).toContain("TOP MERCHANTS \\(IDR\\)");
    expect(text).toContain("TOP MERCHANTS \\(USD\\)");
    expect(text).toContain("AUDIT SUMMARY");
    expect(text).toContain("(Pending) Tj");
    expect(text).toContain("/Title (AIRA Food Expense Statement \\(STMT-");
    expect(text).toContain("Showing the first 4 of 6 matching receipts.");
    expect(text).toContain("Edited manually after scan.");
    expect(text).not.toContain("\\227");

    // Verify /Info and every indirect object xref offset points directly to "N 0 obj"
    const xrefIdx = text.indexOf("xref\n");
    const xrefSection = text.slice(xrefIdx).split("trailer")[0]!;
    const entries = xrefSection.trim().split("\n").slice(2);
    expect(entries.length).toBeGreaterThanOrEqual(8);
    for (let i = 1; i < entries.length; i++) {
      const offset = Number(entries[i]!.slice(0, 10));
      expect(text.slice(offset, offset + `${i} 0 obj`.length)).toBe(`${i} 0 obj`);
    }
  });
});
