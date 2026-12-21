import { describe, expect, test } from "bun:test";
import { parseReceiptOcrText } from "../../src/lib/cv/ocr-text-parser";
import {
  detectCanceledOrderBanner,
  detectOrphanedPricedLines,
  reviewReceiptExtraction,
  reviewStoredReceipt,
  type ReviewableExtraction,
} from "../../src/lib/cv/reviewer";
import { evaluateAutoVerifyGate } from "../../src/lib/cv/stp-gate";
import type { ReceiptWithItems } from "../../src/lib/ports";

const FIXED_NOW = new Date("2026-12-20T12:00:00+07:00");

function baseExtraction(overrides: Partial<ReviewableExtraction> = {}): ReviewableExtraction {
  return {
    merchant_name: "Kopi Kenangan",
    purchase_local_date: "2026-12-19",
    currency: "IDR",
    subtotal: 45000,
    discount_amount: 0,
    delivery_fee: 0,
    service_fee: 0,
    tax_amount: 0,
    tax_inclusive: false,
    tip_amount: 0,
    total_amount: 45000,
    items: [
      {
        raw_name: "Kopi Kenangan Mantan",
        canonical_name: "coffee",
        category: "beverage",
        food_tags: ["coffee", "kopi"],
        quantity: 1,
        unit_price: 25000,
        line_total: 25000,
        modifiers: [],
        confidence: 0.96,
      },
      {
        raw_name: "Roti Coklat",
        canonical_name: "bread",
        category: "snack",
        food_tags: ["bread", "roti"],
        quantity: 1,
        unit_price: 20000,
        line_total: 20000,
        modifiers: [],
        confidence: 0.95,
      },
    ],
    overall_confidence: 0.95,
    extraction_notes: "RapidOCR",
    ...overrides,
  };
}

describe("Deep Result Reviewer", () => {
  test("grades clean verified receipt A with all 6 checks passing", () => {
    const report = reviewReceiptExtraction(baseExtraction(), {
      rawOcrText: [
        "Kopi Kenangan",
        "19 Des 2026 10:15",
        "Kopi Kenangan Mantan Rp 25.000",
        "Roti Coklat Rp 20.000",
        "Subtotal Rp 45.000",
        "Total Rp 45.000",
        "QRIS Rp 45.000",
      ].join("\n"),
      meanOcrConfidence: 0.94,
      now: FIXED_NOW,
      timeZone: "Asia/Jakarta",
    });

    expect(report.grade).toBe("A");
    expect(report.trust_score).toBeGreaterThanOrEqual(0.9);
    expect(report.needs_attention).toBe(false);
    expect(report.checks).toHaveLength(6);
    expect(report.checks.every((c) => c.status === "pass")).toBe(true);
    expect(report.orphaned_priced_lines).toHaveLength(0);
    expect(report.root_cause_tags).toHaveLength(0);
  });

  test("hard-caps trust_score <= 0.64 on math failure and <= 0.44 on zero items despite high OCR confidence", () => {
    const mathFail = reviewReceiptExtraction(
      baseExtraction({ total_amount: 55000 }),
      { meanOcrConfidence: 0.98, now: FIXED_NOW, timeZone: "Asia/Jakarta" },
    );
    expect(mathFail.math_summary.balanced).toBe(false);
    expect(mathFail.trust_score).toBeLessThanOrEqual(0.64);
    expect(["C", "D", "F"]).toContain(mathFail.grade);
    expect(mathFail.needs_attention).toBe(true);
    expect(mathFail.root_cause_tags).toContain("math_delta");

    const zeroItems = reviewReceiptExtraction(
      baseExtraction({ items: [], subtotal: 0, total_amount: 45000 }),
      { meanOcrConfidence: 0.99, now: FIXED_NOW, timeZone: "Asia/Jakarta" },
    );
    expect(zeroItems.trust_score).toBeLessThanOrEqual(0.44);
    expect(zeroItems.grade).toBe("F");
    expect(zeroItems.needs_attention).toBe(true);
    expect(zeroItems.root_cause_tags).toContain("zero_items");
  });

  test("detects orphaned Indonesian service fee matching exact math delta and emits high-confidence fix", () => {
    const ext = baseExtraction({
      subtotal: 45000,
      service_fee: 0,
      total_amount: 48000,
    });
    const ocr = [
      "Kopi Kenangan",
      "19 Dec 2026",
      "Kopi Kenangan Mantan 25.000",
      "Roti Coklat 20.000",
      "Subtotal 45.000",
      "Biaya Layanan 3.000",
      "Total 48.000",
    ].join("\n");

    const report = reviewReceiptExtraction(ext, { rawOcrText: ocr, now: FIXED_NOW, timeZone: "Asia/Jakarta" });
    expect(report.orphaned_priced_lines).toHaveLength(1);
    expect(report.orphaned_priced_lines[0]!.suggested_role).toBe("service_fee");
    expect(report.orphaned_priced_lines[0]!.matches_math_delta).toBe(true);
    expect(report.root_cause_tags).toContain("orphaned_explains_delta");

    const fix = report.suggestions.find((s) => s.action.kind === "set_field" && s.action.field === "service_fee");
    expect(fix).toBeDefined();
    expect(fix?.confidence).toBe("high");
    expect(fix?.resolves_math).toBe(true);
    if (fix && fix.action.kind === "set_field") {
      expect(fix.action.value).toBe(3000);
    }
  });

  test("detects dropped English menu item matching exact subtotal & total delta", () => {
    const ext = baseExtraction({
      merchant_name: "Corner Bistro",
      currency: "USD",
      subtotal: 12.5,
      total_amount: 16.5,
      items: [
        {
          raw_name: "Cheeseburger",
          canonical_name: "hamburger",
          category: "entree",
          food_tags: ["hamburger", "burger"],
          quantity: 1,
          unit_price: 12.5,
          line_total: 12.5,
          modifiers: [],
          confidence: 0.94,
        },
      ],
    });
    const ocr = [
      "Corner Bistro",
      "12/19/2026 12:30",
      "Cheeseburger $12.50",
      "French Fries $4.00",
      "Subtotal $16.50",
      "Total $16.50",
      "Visa $16.50",
    ].join("\n");

    const report = reviewReceiptExtraction(ext, { rawOcrText: ocr, now: FIXED_NOW, timeZone: "Asia/Jakarta" });
    const orphan = report.orphaned_priced_lines.find((o) => o.label.includes("French Fries"));
    expect(orphan).toBeDefined();
    expect(orphan?.suggested_role).toBe("item");
    expect(orphan?.matches_math_delta).toBe(true);

    const fix = report.suggestions.find((s) => s.action.kind === "add_item");
    expect(fix).toBeDefined();
    expect(fix?.resolves_math).toBe(true);
    if (fix && fix.action.kind === "add_item") {
      expect(fix.action.amount).toBe(4);
    }
  });

  test("ignores addresses, phones, timestamps, tender/change, and extracted items in orphan detector", () => {
    const ext = baseExtraction({ total_amount: 45000, subtotal: 45000 });
    const ocr = [
      "Kopi Kenangan",
      "Jl. Sudirman No 45",
      "1234 Main St",
      "Tel: 081234567890",
      "19/12/2026 18:45",
      "Order #12345",
      "Kopi Kenangan Mantan Rp 25.000",
      "Roti Coklat Rp 20.000",
      "Subtotal Rp 45.000",
      "Total Rp 45.000",
      "Tunai Rp 100.000",
      "Kembalian Rp 55.000",
      "QRIS Rp 45.000",
      "Cash Rp 50.000",
      "Tendered: 50.000,00",
      "Change Rp 5.000",
    ].join("\n");

    const orphans = detectOrphanedPricedLines(ocr, ext, "IDR");
    expect(orphans).toHaveLength(0);
  });

  test("respects tax_inclusive parity on Indonesian PB1-inclusive receipt", () => {
    const report = reviewReceiptExtraction(
      baseExtraction({
        subtotal: 45000,
        tax_amount: 4091,
        tax_inclusive: true,
        total_amount: 45000,
      }),
      { meanOcrConfidence: 0.94, now: FIXED_NOW, timeZone: "Asia/Jakarta" },
    );

    expect(report.math_summary.balanced).toBe(true);
    expect(report.math_summary.tax_inclusive).toBe(true);
    expect(report.grade).toBe("A");
    expect(report.checks.find((c) => c.key === "math")?.status).toBe("pass");
  });

  test("emits subtotal-sync suggestion when items_sum balances total but subtotal was misread", () => {
    const report = reviewReceiptExtraction(
      baseExtraction({
        subtotal: 40000,
        delivery_fee: 5000,
        total_amount: 50000,
      }),
      { now: FIXED_NOW, timeZone: "Asia/Jakarta" },
    );

    expect(report.math_summary.balanced).toBe(false);
    const fix = report.suggestions.find((s) => s.action.kind === "set_field" && s.action.field === "subtotal");
    expect(fix).toBeDefined();
    expect(fix?.confidence).toBe("high");
    expect(fix?.resolves_math).toBe(true);
    if (fix && fix.action.kind === "set_field") {
      expect(fix.action.value).toBe(45000);
    }
  });

  test("reviewStoredReceipt handles legacy null raw_extraction_json and promotes human-verified balanced receipts", () => {
    const legacyDetail: ReceiptWithItems = {
      id: "00000000-0000-4000-8000-000000000001",
      user_id: "user-1",
      merchant_name: "Bebek Carok",
      merchant_normalized: "bebek carok",
      platform: "pos_thermal",
      order_reference: null,
      purchase_local_date: "2026-12-19",
      purchase_local_time: "19:00:00",
      purchased_at: null,
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      subtotal: 65000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 65000,
      payment_method: "QRIS",
      file_object_key: "receipts/legacy.jpg",
      thumbnail_key: null,
      file_mime_type: "image/jpeg",
      file_size_bytes: 1234,
      file_sha256: "abc",
      cv_provider: "local_ocr",
      cv_model: "tesseract",
      confidence_score: 0.78,
      arithmetic_verified: true,
      edited_by_user: true,
      verified_at: "2026-12-20T01:00:00Z",
      status: "verified",
      failure_reason: null,
      raw_extraction_json: null,
      extraction_notes: null,
      created_at: "2026-12-19T12:00:00Z",
      updated_at: "2026-12-20T01:00:00Z",
      items: [
        {
          id: "item-1",
          receipt_id: "00000000-0000-4000-8000-000000000001",
          user_id: "user-1",
          purchase_local_date: "2026-12-19",
          raw_name: "Bebek Hitam Madura",
          canonical_name: "duck",
          category: "entree",
          food_tags: ["duck", "bebek"],
          quantity: 1,
          unit_price: 65000,
          line_total: 65000,
          modifiers: [],
          confidence: 1,
          search_text: "Bebek Hitam Madura duck bebek",
          embedding_model: "local",
          created_at: "2026-12-19T12:00:00Z",
        },
      ],
      insight: null,
      job: null,
    };

    const report = reviewStoredReceipt(legacyDetail, FIXED_NOW);
    expect(report.human_verified).toBe(true);
    expect(report.grade).toBe("A");
    expect(report.trust_score).toBe(1);
    expect(report.needs_attention).toBe(false);
    expect(report.orphaned_priced_lines).toHaveLength(0);
  });

  test("suppresses decorated summary/info/tender lines on balanced receipts and emits 0 spurious suggestions", () => {
    const idReport = reviewReceiptExtraction(
      baseExtraction({
        subtotal: 29000,
        tax_amount: 2636.36,
        tax_inclusive: true,
        service_fee: 24000,
        total_amount: 53000,
        items: [
          {
            raw_name: "Kopi Latte",
            canonical_name: "coffee",
            category: "beverage",
            food_tags: ["coffee"],
            quantity: 1,
            unit_price: 29000,
            line_total: 29000,
            modifiers: [],
            confidence: 0.95,
          },
        ],
      }),
      {
        rawOcrText: [
          "Fore Coffee",
          "Kopi Latte 29.000",
          "SUBTOTAL Rp : 29.000",
          "PB1 10% Rp 2.636,36",
          "TAX 10% .2,636.36",
          "P.Rest 10 % 2.636,36",
          "6 items SC : 24.000",
          "ITEMS: 12 29.000",
          "Total Inc Tax Rp 53.000",
          "Price inclusive of Tax : 5,091",
          "03/22 9:53pTOTAL : 53.000",
          "Other Rp 53.000",
        ].join("\n"),
        now: FIXED_NOW,
        timeZone: "Asia/Jakarta",
      },
    );
    expect(idReport.math_summary.balanced).toBe(true);
    expect(idReport.orphaned_priced_lines).toHaveLength(0);
    expect(idReport.suggestions).toHaveLength(0);

    const myrReport = reviewReceiptExtraction(
      baseExtraction({
        merchant_name: "Nando's Malaysia",
        currency: "MYR",
        subtotal: 129.3,
        tax_amount: 7.3,
        tax_inclusive: true,
        total_amount: 129.3,
        items: [
          {
            raw_name: "PERi-PERi Chicken",
            canonical_name: "chicken",
            category: "entree",
            food_tags: ["chicken"],
            quantity: 1,
            unit_price: 129.3,
            line_total: 129.3,
            modifiers: [],
            confidence: 0.95,
          },
        ],
      }),
      {
        rawOcrText: [
          "Nando's Malaysia",
          "PERi-PERi Chicken 129.30",
          "GST @6% 7.30",
          "TOTALINCLUDES6%GST 7.30",
          "MASTER 129.30",
        ].join("\n"),
        now: FIXED_NOW,
        timeZone: "Asia/Jakarta",
      },
    );
    expect(myrReport.math_summary.balanced).toBe(true);
    expect(myrReport.orphaned_priced_lines).toHaveLength(0);
    expect(myrReport.suggestions).toHaveLength(0);
  });

  test("classifies Surcharge 3.75% SC* as service_fee resolving exact math delta on unbalanced receipt", () => {
    const report = reviewReceiptExtraction(
      baseExtraction({
        merchant_name: "Bistro NY",
        currency: "USD",
        subtotal: 80.7,
        service_fee: 0,
        total_amount: 83.5,
        items: [
          {
            raw_name: "Steak Frites",
            canonical_name: "steak",
            category: "entree",
            food_tags: ["steak"],
            quantity: 1,
            unit_price: 80.7,
            line_total: 80.7,
            modifiers: [],
            confidence: 0.95,
          },
        ],
      }),
      {
        rawOcrText: [
          "Bistro NY",
          "Steak Frites 80.70",
          "Surcharge 3.75% SC* 2.80",
          "Total 83.50",
        ].join("\n"),
        now: FIXED_NOW,
        timeZone: "Asia/Jakarta",
      },
    );
    expect(report.math_summary.balanced).toBe(false);
    const orphan = report.orphaned_priced_lines.find((o) => o.label.includes("Surcharge"));
    expect(orphan).toBeDefined();
    expect(orphan?.suggested_role).toBe("service_fee");
    expect(orphan?.matches_math_delta).toBe(true);

    const fix = report.suggestions.find((s) => s.action.kind === "set_field" && s.action.field === "service_fee");
    expect(fix).toBeDefined();
    expect(fix?.confidence).toBe("high");
    expect(fix?.resolves_math).toBe(true);
    if (fix && fix.action.kind === "set_field") {
      expect(fix.action.value).toBe(2.8);
    }
  });

  test("per-item reviewer marks clean items pass with OCR grounding", () => {
    const report = reviewReceiptExtraction(baseExtraction(), {
      rawOcrText: [
        "Kopi Kenangan",
        "Kopi Kenangan Mantan Rp 25.000",
        "Roti Coklat Rp 20.000",
        "Subtotal Rp 45.000",
        "Total Rp 45.000",
      ].join("\n"),
      meanOcrConfidence: 0.94,
      now: FIXED_NOW,
      timeZone: "Asia/Jakarta",
    });

    expect(report.item_reviews).toHaveLength(2);
    for (const ir of report.item_reviews) {
      expect(ir.status).toBe("pass");
      expect(ir.matched_in_ocr).toBe(true);
      expect(ir.issues).toHaveLength(0);
    }
  });

  test("per-item reviewer flags broken Fore Coffee metadata outlier, overlong merged name, and emits remove_item fix", () => {
    const glued = "Buttercream Latte Regular Iced Butterscotch Sea Salt Latte Regular Iced Buttercream Latte";
    const report = reviewReceiptExtraction(
      baseExtraction({
        merchant_name: "Fore Coffee",
        purchase_local_date: "2026-10-08",
        subtotal: 59400,
        discount_amount: 6600,
        tax_amount: 5400,
        tax_inclusive: false,
        total_amount: 59400,
        items: [
          {
            raw_name: "Kastr: Calwahning Aini",
            canonical_name: "kastr calwahning aini",
            category: "other",
            food_tags: ["kastr"],
            quantity: 1,
            unit_price: 59000,
            line_total: 59000,
            modifiers: [],
            confidence: 0.84,
          },
          {
            raw_name: glued,
            canonical_name: "coffee",
            category: "beverage",
            food_tags: ["coffee"],
            quantity: 1,
            unit_price: 66000,
            line_total: 66000,
            modifiers: [],
            confidence: 0.84,
          },
        ],
      }),
      {
        rawOcrText: [
          "Fore Coffee",
          "Kastr: Calwahning Aini 59.000",
          "1 Buttercream Latte Rp 66.000",
          "Discount : -Rp 6.600",
          "Sub Total Rp 59.400",
          "PB1 10% Rp 5.400",
          "Total Pembayaran Rp 59.400",
        ].join("\n"),
        now: FIXED_NOW,
        timeZone: "Asia/Jakarta",
      },
    );

    expect(report.item_reviews).toHaveLength(2);
    expect(report.item_reviews[0]?.status).toBe("fail");
    expect(report.item_reviews[0]?.flags).toContain("metadata_or_boilerplate");
    expect(report.item_reviews[0]?.flags).toContain("outlier_breaks_math");
    expect(report.item_reviews[1]?.status).toBe("warn");
    expect(report.item_reviews[1]?.flags).toContain("overlong_merged_name");
    expect(report.checks.find((c) => c.key === "items")?.status).toBe("fail");

    const removeFix = report.suggestions.find((s) => s.action.kind === "remove_item");
    expect(removeFix).toBeDefined();
    expect(removeFix?.confidence).toBe("high");
    expect(removeFix?.resolves_math).toBe(true);
    if (removeFix && removeFix.action.kind === "remove_item") {
      expect(removeFix.action.item_index).toBe(0);
    }
  });

  test("per-item reviewer detects unit_math_mismatch and tolerates rounding, and flags unverified_in_ocr", () => {
    const report = reviewReceiptExtraction(
      baseExtraction({
        subtotal: 30000,
        total_amount: 30000,
        items: [
          {
            raw_name: "Ayam Goreng",
            canonical_name: "fried chicken",
            category: "entree",
            food_tags: ["chicken"],
            quantity: 2,
            unit_price: 15000,
            line_total: 20000,
            modifiers: [],
            confidence: 0.9,
          },
          {
            raw_name: "Kerupuk Udang",
            canonical_name: "snack",
            category: "snack",
            food_tags: ["snack"],
            quantity: 3,
            unit_price: 3333.33,
            line_total: 10000,
            modifiers: [],
            confidence: 0.9,
          },
          {
            raw_name: "Phantom Truffle",
            canonical_name: "truffle",
            category: "entree",
            food_tags: ["truffle"],
            quantity: 1,
            unit_price: 0,
            line_total: 0,
            modifiers: [],
            confidence: 0.9,
          },
        ],
      }),
      {
        rawOcrText: [
          "Ayam Goreng 20.000",
          "Kerupuk Udang 10.000",
          "Total 30.000",
        ].join("\n"),
        now: FIXED_NOW,
        timeZone: "Asia/Jakarta",
      },
    );

    expect(report.item_reviews[0]?.status).toBe("fail");
    expect(report.item_reviews[0]?.flags).toContain("unit_math_mismatch");
    expect(report.item_reviews[1]?.status).toBe("pass");
    expect(report.item_reviews[1]?.flags).not.toContain("unit_math_mismatch");
    expect(report.item_reviews[2]?.status).toBe("warn");
    expect(report.item_reviews[2]?.matched_in_ocr).toBe(false);
    expect(report.item_reviews[2]?.flags).toContain("unverified_in_ocr");
  });

  test("flags standalone canceled-order banners without adding a 7th check or false-positiving on partial refunds", () => {
    expect(detectCanceledOrderBanner("ORDER GW3ELWZ9\nOrder Canceled\nTOTAL Rp. 89.500")).toBe("Order Canceled");
    expect(detectCanceledOrderBanner("Pesanan Dibatalkan\nTotal Rp 50.000")).toBe("Pesanan Dibatalkan");
    expect(
      detectCanceledOrderBanner(
        "Pengembalian dana telah selesai\nKamu telah menerima pengembalian dana sebesar Rp16.250 karena pesanan yang diubah Resto.",
      ),
    ).toBeNull();
    expect(detectCanceledOrderBanner("Free cancellation before restaurant confirms")).toBeNull();

    const canceledReport = reviewReceiptExtraction(baseExtraction(), {
      rawOcrText: "Kopi Kenangan\nOrder Canceled\nKopi Kenangan Mantan Rp 25.000\nRoti Coklat Rp 20.000\nSubtotal Rp 45.000\nTotal Rp 45.000",
      meanOcrConfidence: 0.99,
      now: FIXED_NOW,
      timeZone: "Asia/Jakarta",
    });
    expect(canceledReport.canceled_banner).toBe("Order Canceled");
    expect(canceledReport.checks).toHaveLength(6);
    expect(canceledReport.root_cause_tags).toContain("canceled_order_banner");
    expect(canceledReport.needs_attention).toBe(true);
    expect(canceledReport.trust_score).toBeLessThanOrEqual(0.55);
    expect(["D", "F"]).toContain(canceledReport.grade);
    expect(canceledReport.summary).toContain("Canceled order banner detected");

    const blankMerchant = reviewReceiptExtraction(baseExtraction({ merchant_name: "" }), {
      meanOcrConfidence: 0.95,
      now: FIXED_NOW,
      timeZone: "Asia/Jakarta",
    });
    const mCheck = blankMerchant.checks.find((c) => c.key === "merchant");
    expect(mCheck?.status).toBe("fail");
    expect(mCheck?.detail).toContain("missing");
    expect(mCheck?.detail).not.toContain("\"\"");
  });

  test("soft-rejects unsupported currencies (e.g. MYR) while keeping 6 checks", () => {
    const report = reviewReceiptExtraction(
      baseExtraction({
        merchant_name: "Nando's Malaysia",
        currency: "MYR",
        subtotal: 50,
        total_amount: 50,
        items: [
          {
            raw_name: "PERi-PERi Chicken",
            canonical_name: "chicken",
            category: "entree",
            food_tags: ["chicken"],
            quantity: 1,
            unit_price: 50,
            line_total: 50,
            modifiers: [],
            confidence: 0.95,
          },
        ],
      }),
      { meanOcrConfidence: 0.96, now: FIXED_NOW, timeZone: "Asia/Jakarta" },
    );
    expect(report.unsupported_currency).toBe("MYR");
    expect(report.checks).toHaveLength(6);
    expect(report.checks.find((c) => c.key === "currency")?.status).toBe("fail");
    expect(report.root_cause_tags).toContain("unsupported_currency");
    expect(report.needs_attention).toBe(true);
    expect(report.summary).toContain("Only IDR and USD are supported right now.");
  });

  test("reviewStoredReceipt passes human-verified receipt explicitly saved with unknown merchant", () => {
    const unknownVerified: ReceiptWithItems = {
      id: "00000000-0000-4000-8000-000000000002",
      user_id: "user-1",
      merchant_name: "",
      merchant_normalized: "",
      platform: "pos_thermal",
      order_reference: null,
      purchase_local_date: "2026-12-19",
      purchase_local_time: "12:30:00",
      purchased_at: null,
      receipt_timezone: "Asia/Jakarta",
      currency: "IDR",
      subtotal: 30000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 30000,
      payment_method: "QRIS",
      file_object_key: "receipts/unknown.jpg",
      thumbnail_key: null,
      file_mime_type: "image/jpeg",
      file_size_bytes: 1234,
      file_sha256: "def",
      cv_provider: "local_ocr",
      cv_model: "tesseract",
      confidence_score: 0.75,
      arithmetic_verified: true,
      edited_by_user: true,
      verified_at: "2026-12-20T01:00:00Z",
      status: "verified",
      failure_reason: null,
      raw_extraction_json: null,
      extraction_notes: null,
      created_at: "2026-12-19T12:00:00Z",
      updated_at: "2026-12-20T01:00:00Z",
      items: [
        {
          id: "item-2",
          receipt_id: "00000000-0000-4000-8000-000000000002",
          user_id: "user-1",
          purchase_local_date: "2026-12-19",
          raw_name: "Nasi Uduk",
          canonical_name: "rice",
          category: "entree",
          food_tags: ["rice", "nasi"],
          quantity: 1,
          unit_price: 30000,
          line_total: 30000,
          modifiers: [],
          confidence: 1,
          search_text: "Nasi Uduk rice nasi",
          embedding_model: "local",
          created_at: "2026-12-19T12:00:00Z",
        },
      ],
      insight: null,
      job: null,
    };

    const report = reviewStoredReceipt(unknownVerified, FIXED_NOW);
    expect(report.grade).toBe("A");
    expect(report.trust_score).toBe(1);
    expect(report.needs_attention).toBe(false);
    const merchantCheck = report.checks.find((c) => c.key === "merchant");
    expect(merchantCheck?.status).toBe("pass");
    expect(merchantCheck?.detail.toLowerCase()).toContain("unknown merchant");
    expect(report.root_cause_tags).not.toContain("merchant_noise");
  });

  test("blocks platform-only merchants, logo gibberish, implausible tax, and left-column leaked item metadata from auto-approval", () => {
    const grabMerchant = reviewReceiptExtraction(baseExtraction({ merchant_name: "Grab" }), {
      meanOcrConfidence: 0.99,
      now: FIXED_NOW,
      timeZone: "Asia/Jakarta",
    });
    expect(grabMerchant.checks.find((c) => c.key === "merchant")?.status).toBe("fail");
    expect(grabMerchant.needs_attention).toBe(true);

    const logoMerchant = reviewReceiptExtraction(baseExtraction({ merchant_name: "qUJ9" }), {
      meanOcrConfidence: 0.99,
      now: FIXED_NOW,
      timeZone: "Asia/Jakarta",
    });
    expect(logoMerchant.checks.find((c) => c.key === "merchant")?.status).toBe("fail");
    expect(logoMerchant.needs_attention).toBe(true);

    const badTax = reviewReceiptExtraction(
      baseExtraction({ subtotal: 58500, tax_amount: 58500, tax_inclusive: true, total_amount: 58500 }),
      { meanOcrConfidence: 0.99, now: FIXED_NOW, timeZone: "Asia/Jakarta" },
    );
    expect(badTax.checks.find((c) => c.key === "math")?.status).toBe("fail");
    expect(badTax.needs_attention).toBe(true);

    const leakedItem = reviewReceiptExtraction(
      baseExtraction({
        items: [
          {
            raw_name: "Pesanan Dari: 1x Chicken popcorn",
            canonical_name: "chicken",
            category: "entree",
            food_tags: ["chicken"],
            quantity: 1,
            unit_price: 45000,
            line_total: 45000,
            modifiers: [],
            confidence: 0.99,
          },
        ],
      }),
      { meanOcrConfidence: 0.99, now: FIXED_NOW, timeZone: "Asia/Jakarta" },
    );
    expect(leakedItem.item_reviews[0]?.flags).toContain("metadata_or_boilerplate");
    expect(leakedItem.checks.find((c) => c.key === "items")?.status).toBe("fail");
    expect(leakedItem.needs_attention).toBe(true);
  });

  test("clears multi-line additive fee/discount sums, packaging charges, voucher codes, and Pawoon parent echoes without hiding uncaptured fees", () => {
    const grabMultiFeeOcr = [
      "CFC - RSUD Undata Palu",
      "8 FEB 2025 11:53",
      "1x Dada 21.000",
      "1x Rame Ber-2 34.999",
      "Subtotal Rp75.999",
      "Ongkos kirim 22.000",
      "Biaya pemesanan 1.000",
      "Biaya parkir 3.000",
      "Biaya kemasan 2.000",
      "KOTA HEMAT 10rb -10.000",
      "Diskon 20% -15.200",
      "Total (termasuk pajak) Rp78.799",
    ].join("\n");

    const grabBalanced = baseExtraction({
      merchant_name: "CFC - RSUD Undata Palu",
      purchase_local_date: "2025-02-08",
      subtotal: 75999,
      delivery_fee: 22000,
      service_fee: 6000,
      discount_amount: 25200,
      tax_amount: 0,
      total_amount: 78799,
      items: [
        { raw_name: "Dada", canonical_name: "chicken", category: "entree", food_tags: ["chicken"], quantity: 1, unit_price: 21000, line_total: 21000, modifiers: [], confidence: 0.98 },
        { raw_name: "Rame Ber-2", canonical_name: "combo", category: "combo", food_tags: [], quantity: 1, unit_price: 34999, line_total: 34999, modifiers: [], confidence: 0.98 },
        { raw_name: "Kopi Susu", canonical_name: "coffee", category: "beverage", food_tags: ["coffee"], quantity: 1, unit_price: 20000, line_total: 20000, modifiers: [], confidence: 0.98 },
      ],
    });
    expect(detectOrphanedPricedLines(grabMultiFeeOcr, grabBalanced, "IDR")).toHaveLength(0);

    // Negative safety proof: if parser missed fees (service_fee=3000 instead of 6000), orphans MUST still trigger
    const grabMissingFees = { ...grabBalanced, service_fee: 3000 };
    const missingOrphans = detectOrphanedPricedLines(grabMultiFeeOcr, grabMissingFees, "IDR");
    expect(missingOrphans.length).toBeGreaterThanOrEqual(2);

    // GrabFood English UI packaging charge + unsigned ALL-CAPS promo voucher code
    const grabPkgOcr = [
      "GrabFood",
      "Pesanan Dari:",
      "Oseng Endok - Gading Serpong",
      "TANGGAL WAKTU",
      "14 Dec 26 11:29 +0700",
      "1x #B1G1 Paket Oseng Cumi Rp 82000",
      "Subtotal Rp 82000",
      "Biaya Pengiriman Rp 11000",
      "Restaurant packaging charge Rp 3000",
      "Rp10.000 off delivery - Rp 10000",
      "DISKONPUASJKTJ6 - Rp 24600",
      "Biaya Pemesanan Rp 3000",
      "TOTAL (INCL. TAX) Rp 64400",
    ].join("\n");
    const parsedPkg = parseReceiptOcrText(grabPkgOcr, "2026-12-20");
    expect(parsedPkg.service_fee).toBe(6000);
    expect(parsedPkg.discount_amount).toBe(34600);
    const pkgGate = evaluateAutoVerifyGate(parsedPkg, undefined, { rawOcrText: grabPkgOcr, now: FIXED_NOW, timeZone: "Asia/Jakarta" });
    expect(pkgGate.reconciliation.arithmetic_verified).toBe(true);
    expect(pkgGate.review.orphaned_priced_lines).toHaveLength(0);

    const grabUnsignedPromoOcr = [
      "GrabFood",
      "Pesanan Dari:",
      "BINGXUE - Faraday Gading Serpong",
      "TANGGAL WAKTU",
      "11 Dec 26 10:51 +0700",
      "1x Ice Cream Bucket Rp 59400",
      "Subtotal Rp 59400",
      "Biaya Pengiriman Rp 10000",
      "MANTAPDISKONBSMID2HXBRB Rp 21384",
      "Rp10.000 off delivery - Rp 10000",
      "Biaya Pemesanan Rp 3000",
      "TOTAL (INCL. TAX) Rp 41016",
    ].join("\n");
    const parsedPromo = parseReceiptOcrText(grabUnsignedPromoOcr, "2026-12-20");
    expect(parsedPromo.discount_amount).toBe(31384);
    const promoGate = evaluateAutoVerifyGate(parsedPromo, undefined, { rawOcrText: grabUnsignedPromoOcr, now: FIXED_NOW, timeZone: "Asia/Jakarta" });
    expect(promoGate.reconciliation.arithmetic_verified).toBe(true);
    expect(promoGate.review.orphaned_priced_lines).toHaveLength(0);

    // Subtotal N Produk, Food Subtotal, Carry Out, and Pawoon "+ Harga (27.500)" echoes
    const hagiaOcr = [
      "WARUNG HAGIA",
      "1 Ice Matcha 28,000",
      "Subtotal 2 Produk 28,000",
      "Total Tagihan 28,000",
    ].join("\n");
    const hagiaExt = baseExtraction({
      merchant_name: "WARUNG HAGIA",
      subtotal: 28000,
      total_amount: 28000,
      items: [{ raw_name: "Ice Matcha", canonical_name: "matcha", category: "beverage", food_tags: ["matcha"], quantity: 1, unit_price: 28000, line_total: 28000, modifiers: [], confidence: 0.98 }],
    });
    expect(detectOrphanedPricedLines(hagiaOcr, hagiaExt, "IDR")).toHaveLength(0);

    const pawoonOcr = [
      "Geprek Bensu",
      "Paket Geprek Bensu x 1 27.500",
      "+ Harga (27.500)",
      "Subtotal 27.500",
      "Total 27.500",
    ].join("\n");
    const pawoonExt = baseExtraction({
      merchant_name: "Geprek Bensu",
      subtotal: 27500,
      total_amount: 27500,
      items: [{ raw_name: "Paket Geprek Bensu", canonical_name: "chicken", category: "entree", food_tags: ["chicken"], quantity: 1, unit_price: 27500, line_total: 27500, modifiers: [], confidence: 0.98 }],
    });
    expect(detectOrphanedPricedLines(pawoonOcr, pawoonExt, "IDR")).toHaveLength(0);

    const usOcr = [
      "Crisfield Seafood",
      "Crab Cake 29.52",
      "Food Subtotal 29.52",
      "Carry Out 1.93",
      "Total 31.45",
    ].join("\n");
    const usExt = baseExtraction({
      merchant_name: "Crisfield Seafood",
      currency: "USD",
      subtotal: 29.52,
      service_fee: 1.93,
      total_amount: 31.45,
      items: [{ raw_name: "Crab Cake", canonical_name: "crab", category: "entree", food_tags: ["seafood"], quantity: 1, unit_price: 29.52, line_total: 29.52, modifiers: [], confidence: 0.98 }],
    });
    expect(detectOrphanedPricedLines(usOcr, usExt, "USD")).toHaveLength(0);
  });
});
