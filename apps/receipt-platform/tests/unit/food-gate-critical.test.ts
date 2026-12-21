import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import {
  computeFoodGateMetrics,
  detectFoodGateDrift,
  extractExpectedGt,
  type FoodGateCase,
  type ManifestEvalEntry,
} from "../../src/lib/cv/eval-metrics";
import {
  classifyReceipt,
  FOOD_CLASSIFIER_VERSION,
  looksLikeNonFoodBill,
  type FoodDocType,
} from "../../src/lib/cv/food-evidence";
import { enrichFoodItem } from "../../src/lib/cv/food-taxonomy";
import { parseReceiptOcrText } from "../../src/lib/cv/ocr-text-parser";
import { evaluateAutoVerifyGate } from "../../src/lib/cv/stp-gate";
import type {
  ClockPort,
  FoodGateDecision,
  JobQueuePort,
  ReceiptMutationPort,
  ReceiptQueryPort,
  ReceiptRecord,
  ReceiptWithItems,
  RejectionSampleInput,
  SaveExtractionInput,
  StoragePort,
  UserVerificationPatch,
  VisionExtractorPort,
} from "../../src/lib/ports";
import { ReceiptDomainService } from "../../src/lib/receipts/service";
import { FOOD_GATE_CORPUS, type FoodGateCorpusEntry } from "../fixtures/food-gate-corpus";

function runGateOnText(text: string) {
  const ext = parseReceiptOcrText(text, "2026-12-21");
  const cls = ext.is_food_receipt
    ? classifyReceipt({ ...ext, rawText: text })
    : classifyReceipt({ merchant_name: "", items: [], rawText: text });
  const unreadable = !ext.is_food_receipt && cls.tier !== "not_food";
  const outcome: FoodGateCase["outcome"] =
    cls.tier === "not_food" ? "rejected" : cls.needsReview ? "review" : !ext.is_food_receipt ? "rejected" : "counted";
  return { ext, cls, unreadable, outcome };
}

function toFoodGateCases(entries: readonly FoodGateCorpusEntry[]): FoodGateCase[] {
  return entries.map((e) => {
    const r = runGateOnText(e.text);
    return {
      label: e.label,
      outcome: r.unreadable && e.label === "not_food" ? "rejected" : r.outcome,
      docType: e.expectedDocType,
      tier: r.cls.tier,
    };
  });
}

describe("Food gate v3: frozen dev + held-out corpus CI gates (P1.1, P3.1)", () => {
  test("corpus satisfies minimum size and coverage across all 18 non-food document types", () => {
    const food = FOOD_GATE_CORPUS.filter((c) => c.label === "food");
    const nonFood = FOOD_GATE_CORPUS.filter((c) => c.label === "not_food");
    expect(food.length).toBeGreaterThanOrEqual(150);
    expect(nonFood.length).toBeGreaterThanOrEqual(100);

    const expectedTypes: FoodDocType[] = [
      "automotive",
      "pharmacy",
      "transport",
      "fuel",
      "retail_fashion",
      "electronics",
      "telco_credit",
      "utility",
      "household",
      "stationery",
      "hardware",
      "healthcare",
      "entertainment",
      "logistics",
      "personal_care",
      "parking_toll",
      "hotel",
      "transfer_proof",
    ];
    for (const dt of expectedTypes) {
      const count = nonFood.filter((c) => c.expectedDocType === dt).length;
      expect({ docType: dt, count }).toMatchObject({ docType: dt });
      expect(count).toBeGreaterThanOrEqual(5);
    }
  });

  for (const split of ["dev", "test_holdout"] as const) {
    test(`${split} split meets P3.1 targets (0 false reject, 0 non-food counted, >=95% kept out, <=10% food review)`, () => {
      const subset = FOOD_GATE_CORPUS.filter((c) => c.split === split);
      const cases = toFoodGateCases(subset);
      const metrics = computeFoodGateMetrics(cases);
      const foodMisses = subset
        .map((c, idx) => ({ c, k: cases[idx]! }))
        .filter(({ c, k }) => c.label === "food" && k.outcome !== "counted");
      const nonFoodMisses = subset
        .map((c, idx) => ({ c, k: cases[idx]! }))
        .filter(({ c, k }) => c.label === "not_food" && k.outcome === "counted");

      expect({ split, foodMisses, nonFoodMisses, metrics }).toMatchObject({
        split,
        foodMisses: [],
        nonFoodMisses: [],
        metrics: {
          food_false_reject: 0,
          non_food_counted: 0,
        },
      });
      expect(metrics.non_food_kept_out!).toBeGreaterThanOrEqual(0.95);
      expect(metrics.food_review_rate!).toBeLessThanOrEqual(0.1);
      expect(metrics.confusion_matrix.food.rejected).toBe(0);
      expect(metrics.confusion_matrix.not_food.counted).toBe(0);
    });
  }

  test("hotel bills and transfer proofs are always held for review (never rejected)", () => {
    const ambiguous = FOOD_GATE_CORPUS.filter((c) => c.expectedDocType === "hotel" || c.expectedDocType === "transfer_proof");
    for (const c of ambiguous) {
      const cls = classifyReceipt({ merchant_name: "", items: [], rawText: c.text });
      expect({ id: c.id, tier: cls.tier, docType: cls.docType, needsReview: cls.needsReview }).toEqual({
        id: c.id,
        tier: "unsure",
        docType: c.expectedDocType,
        needsReview: true,
      });
    }
  });

  test("every rejectable non-food corpus entry is classified not_food with the expected docType", () => {
    const rejectables = FOOD_GATE_CORPUS.filter(
      (c) => c.label === "not_food" && c.expectedDocType !== "hotel" && c.expectedDocType !== "transfer_proof",
    );
    const misses: Array<{ id: string; expected: string; gotTier: string; gotDoc: string; reasons: string[] }> = [];
    for (const c of rejectables) {
      const cls = classifyReceipt({ merchant_name: "", items: [], rawText: c.text });
      if (cls.tier !== "not_food" || cls.docType !== c.expectedDocType) {
        misses.push({ id: c.id, expected: c.expectedDocType, gotTier: cls.tier, gotDoc: cls.docType, reasons: cls.reasons });
      }
    }
    expect(misses).toEqual([]);
  });

  test("L10 CI gate math fails if even one held-out food receipt flips to rejected", () => {
    const ok: FoodGateCase[] = [
      ...Array.from({ length: 80 }, () => ({ label: "food" as const, outcome: "counted" as const })),
      ...Array.from({ length: 60 }, () => ({ label: "not_food" as const, outcome: "rejected" as const })),
    ];
    expect(computeFoodGateMetrics(ok).food_false_reject).toBe(0);

    const regressed: FoodGateCase[] = [
      { label: "food", outcome: "rejected" },
      ...ok.slice(1),
    ];
    // 1 / 80 = 0.0125 > 0.005 target
    expect(computeFoodGateMetrics(regressed).food_false_reject!).toBeGreaterThan(0.005);
  });
});

describe("Food gate v3: adversarial food-word collisions & R5 taxonomy guards", () => {
  test("non-food bills with food words in address, pickup, color, scent, or homonyms are rejected", () => {
    const cases: Array<{ name: string; text: string; docType: FoodDocType }> = [
      {
        name: "Bengkel with Jl. Raya Kebon Jeruk",
        text: "BENGKEL SUMBER LANCAR\nJl. Raya Kebon Jeruk No. 46\nBumper Depan 1 Rp 850.000\nRadiator 1 Rp 300.000\nTotal Rp 1.150.000",
        docType: "automotive",
      },
      {
        name: "Bengkel with Menu Service Berkala",
        text: "BENGKEL MAJU\nMenu Service Berkala\nGanti Oli Mesin 1 Rp 350.000\nTotal Rp 350.000",
        docType: "automotive",
      },
      {
        name: "GrabCar with pickup at Cafe Kopi Kenangan",
        text: "Grab\nGrabCar\nDetail Perjalanan\nPenjemputan: Cafe Kopi Kenangan\nTujuan: Restoran Sederhana\nTarif perjalanan Rp 45.000\nTotal Rp 45.000",
        docType: "transport",
      },
      {
        name: "Uniqlo Kaos Coklat and Celana Orange",
        text: "UNIQLO\nKaos Polos Coklat 1 Rp 199.000\nCelana Orange 1 Rp 499.000\nTotal Rp 698.000",
        docType: "retail_fashion",
      },
      {
        name: "Apotek Obat Batuk Rasa Jeruk",
        text: "APOTEK K24\nObat Batuk Rasa Jeruk 1 Rp 25.000\nParacetamol 1 Rp 12.000\nTotal Rp 37.000",
        docType: "pharmacy",
      },
      {
        name: "Alfamart Sabun Sunlight Jeruk Nipis & Shampoo Teh Hijau",
        text: "Alfamart\nSabun Cuci Piring Sunlight Jeruk Nipis 1 Rp 15.000\nShampoo Pantene Teh Hijau 1 Rp 28.000\nTotal Rp 43.000",
        docType: "household",
      },
      {
        name: "Fotokopi Jaya Foto Kopi A4",
        text: "Fotokopi Jaya\nFoto Kopi A4 50 Rp 25.000\nJilid Spiral 1 Rp 10.000\nTotal Rp 35.000",
        docType: "stationery",
      },
      {
        name: "RSUD Rontgen Dada & Poli Paru",
        text: "RSUD Jakarta\nPoli Paru 1 Rp 150.000\nRontgen Dada 1 Rp 225.000\nTotal Rp 375.000",
        docType: "healthcare",
      },
      {
        name: "Computer store Pasta Thermal",
        text: "Toko Komputer Jaya\nPasta Thermal Arctic 1 Rp 95.000\nSSD NVMe 1TB 1 Rp 950.000\nTotal Rp 1.045.000",
        docType: "electronics",
      },
      {
        name: "Skincare Tea Tree Oil",
        text: "Sociolla\nTea Tree Oil Serum 1 Rp 145.000\nMoisturizer Gel 1 Rp 120.000\nTotal Rp 265.000",
        docType: "personal_care",
      },
      {
        name: "SROIE Western Eastern Stationery (no items)",
        text: "WESTERN EASTERN STATIONERY SDN. BHD\nJalan Masai\nTotal RM 24.00",
        docType: "stationery",
      },
    ];
    for (const c of cases) {
      const cls = classifyReceipt({ merchant_name: "", items: [], rawText: c.text });
      expect({ name: c.name, tier: cls.tier, docType: cls.docType }).toEqual({
        name: c.name,
        tier: "not_food",
        docType: c.docType,
      });
      expect(looksLikeNonFoodBill(c.text)).toBe(true);
    }
  });

  test("R5 food-taxonomy phrase collisions classify non-food products as non_food", () => {
    const nonFoodItems = [
      "Pasta Gigi Pepsodent",
      "Pasta Thermal Arctic",
      "Foto Kopi A4",
      "Tea Tree Oil Serum",
      "Minyak Ikan Omega 3",
      "Rontgen Dada",
      "Poli Paru",
      "Sabun Cuci Piring Jeruk Nipis",
      "Kaos Polos Coklat",
      "Kemeja Orange",
      "Aqua Fresh Mouthwash",
      "Teknik Mesin Book",
    ];
    for (const name of nonFoodItems) {
      const enriched = enrichFoodItem(name);
      if (name === "Teknik Mesin Book") {
        expect(enriched.canonical_name).not.toBe("tea");
      } else {
        expect({ name, category: enriched.category }).toEqual({ name, category: "non_food" });
      }
    }
    expect(enrichFoodItem("Pasta Carbonara").category).toBe("entree");
    expect(enrichFoodItem("Es Teh Manis").category).toBe("beverage");
    expect(enrichFoodItem("Kopi Susu Gula Aren").category).toBe("beverage");
    // Gudeg stays unknown (other) so U11/U20/integration invariants remain intact.
    expect(enrichFoodItem("Gudeg Komplit").category).toBe("other");
  });

  test("food dishes that share substrings with non-food terms are never flagged non_food", () => {
    const safeDishes = [
      { merchant: "Warung Laut", item: "Ikan Bakar Kiloan" },
      { merchant: "Warung Bu Rani", item: "Ayam Goreng Resep Nenek" },
      { merchant: "Spice House", item: "Chicken Tiki Masala" },
      { merchant: "Green Diner", item: "Ranch Dress" },
      { merchant: "Solar Coffee", item: "Solar Coffee Latte" },
    ];
    for (const d of safeDishes) {
      expect({ item: d.item, category: enrichFoodItem(d.item).category }).not.toEqual({ item: d.item, category: "non_food" });
      const cls = classifyReceipt({
        merchant_name: d.merchant,
        items: [{ raw_name: d.item, line_total: 25000 }],
      });
      expect({ item: d.item, tier: cls.tier }).toEqual({ item: d.item, tier: "food" });
    }
    expect(
      classifyReceipt({
        merchant_name: "GrabFood",
        platform: "grabfood",
        items: [{ raw_name: "Big Mac", line_total: 52000 }],
        rawText: "GrabFood Pickup\nBig Mac 52.000",
      }).tier,
    ).toBe("food");
  });

  test("auditor-caught food receipts and cafe tropes are never falsely rejected", () => {
    const safeCases = [
      { merchant: "Maxim's", items: [{ raw_name: "Dim Sum", line_total: 45000 }], expectTier: "food" },
      { merchant: "Barber's", items: [{ raw_name: "Poutine", line_total: 12 }], expectTier: "food" },
      { merchant: "IKEA", items: [{ raw_name: "Swedish Meatballs", line_total: 6.99 }], expectTier: "food" },
      { merchant: "Bengkel Perut", items: [{ raw_name: "Gudeg Komplit", line_total: 30000 }], expectTier: "unsure" },
      { merchant: "Klinik Kopi", items: [{ raw_name: "Arabica V60", line_total: 28000 }], expectTier: "food" },
      { merchant: "Apotek Rasa", items: [{ raw_name: "Pecel Madiun", line_total: 20000 }], expectTier: "unsure" },
      { merchant: "Indomaret", items: [{ raw_name: "Aqua Fresh 600ml", line_total: 4000 }], expectTier: "food" },
      { merchant: "Alfamart", items: [{ raw_name: "You C1000 Vitamin C 1000", line_total: 8500 }], expectTier: "food" },
    ] as const;
    for (const c of safeCases) {
      const cls = classifyReceipt({ merchant_name: c.merchant, items: [...c.items] });
      expect({ merchant: c.merchant, tier: cls.tier, docType: cls.docType }).toMatchObject({
        merchant: c.merchant,
        tier: c.expectTier,
      });
    }
    // GoSend on a catering order must not deduct the delivery line as non_food.
    const catering = classifyReceipt({
      merchant_name: "Catering Bu Ani",
      total_amount: 120000,
      items: [
        { raw_name: "Nasi Kotak Ayam", line_total: 100000 },
        { raw_name: "GoSend", line_total: 20000 },
      ],
    });
    expect(catering.tier).toBe("food");
    expect(catering.nonFoodAmount).toBe(0);
  });

  test("auditor-caught non-food bypasses (brand words, context lines, VLM category, transfer memo) are blocked", () => {
    const blocked: Array<{ name: string; input: Parameters<typeof classifyReceipt>[0]; expectTier: "not_food" | "unsure" }> = [
      {
        name: "Best Buy + Apple Watch",
        input: { merchant_name: "Best Buy", items: [{ raw_name: "Apple Watch Series 10", line_total: 399 }] },
        expectTier: "not_food",
      },
      {
        name: "iBox + Apple iPhone 16",
        input: { merchant_name: "iBox", items: [{ raw_name: "Apple iPhone 16", line_total: 16999000 }] },
        expectTier: "not_food",
      },
      {
        name: "UNIQLO + Cardigan Wine",
        input: { merchant_name: "UNIQLO", items: [{ raw_name: "Cardigan Wine Red", line_total: 399000 }] },
        expectTier: "not_food",
      },
      {
        name: "Sephora + Strawberry Lip Balm",
        input: { merchant_name: "Sephora", items: [{ raw_name: "Strawberry Lip Balm", line_total: 24 }] },
        expectTier: "not_food",
      },
      {
        name: "Sociolla + Coffee Body Scrub",
        input: { merchant_name: "Sociolla", items: [{ raw_name: "Coffee Body Scrub", line_total: 95000 }] },
        expectTier: "not_food",
      },
      {
        name: "Home Depot + Chocolate Brown Paint",
        input: { merchant_name: "Home Depot", items: [{ raw_name: "Chocolate Brown Paint", line_total: 45 }] },
        expectTier: "not_food",
      },
      {
        name: "Staples + Mango Folder",
        input: { merchant_name: "Staples", items: [{ raw_name: "Mango Folder 10pk", line_total: 9.99 }] },
        expectTier: "not_food",
      },
      {
        name: "City Medical Clinic + Milk Allergy Panel",
        input: { merchant_name: "City Medical Clinic", items: [{ raw_name: "Milk Allergy Panel", line_total: 180 }] },
        expectTier: "not_food",
      },
      {
        name: "Ace Hardware + Deli Tools Hammer",
        input: { merchant_name: "Ace Hardware", items: [{ raw_name: "Deli Tools Hammer", line_total: 85000 }] },
        expectTier: "not_food",
      },
      {
        name: "FedEx + Ship To Starbucks Corp",
        input: { merchant_name: "FedEx", items: [], rawText: "FedEx\nShip To: Starbucks Corp\nShipping Label $18.45" },
        expectTier: "not_food",
      },
      {
        name: "Secure Parking + Food Court Entrance",
        input: { merchant_name: "Secure Parking", items: [], rawText: "Secure Parking\nFood Court Entrance\nTiket Parkir Rp 15.000" },
        expectTier: "not_food",
      },
      {
        name: "Bengkel + free teh/kopi note",
        input: { merchant_name: "Bengkel Jaya", items: [], rawText: "Bengkel Jaya\nGanti Oli Mesin\nNote: free teh/kopi while waiting\nTotal Rp 200.000" },
        expectTier: "not_food",
      },
      {
        name: "VLM automotive doc_type with hallucinated entree category",
        input: { merchant_name: "Bengkel Jaya", doc_type: "automotive", items: [{ raw_name: "Jasa Las", category: "entree", line_total: 500000 }] },
        expectTier: "not_food",
      },
      {
        name: "Transfer Berhasil with 1 food-looking memo line stays unsure+review",
        input: { merchant_name: "WARUNG BU SRI", items: [{ raw_name: "Nasi Goreng", line_total: 35000 }], rawText: "Transfer Berhasil\nQRIS\nPenerima: WARUNG BU SRI\nTotal Rp 35.000" },
        expectTier: "unsure",
      },
    ];
    for (const c of blocked) {
      const cls = classifyReceipt(c.input);
      expect({ name: c.name, tier: cls.tier, reasons: cls.reasons }).toMatchObject({ name: c.name, tier: c.expectTier });
    }
  });

  test("redact.ts masks US phones, dotted NPWP, spaceless plates, English addresses, passports, handles, and long phone tails", async () => {
    const { maskReceiptText } = await import("../../src/lib/cv/redact");
    const masked = maskReceiptText(
      [
        "Penumpang: Siti Aminah",
        "Pasien: Andi Wijaya",
        "Phone: +1 (415) 555-0199",
        "ID Phone: 08123456789012345678",
        "NPWP: 01.234.567.8-012.000",
        "Plat: B1234XYZ",
        "123 Main Street, CA 94102",
        "Passport: A1234567",
        "IG: @johndoe",
      ].join("\n"),
    );
    for (const leak of ["Siti", "Aminah", "Andi", "Wijaya", "415", "555-0199", "5678", "01.234.567", "B1234XYZ", "123 Main Street", "94102", "A1234567", "johndoe"]) {
      expect({ leak, found: masked.includes(leak) }).toEqual({ leak, found: false });
    }
  });
});

describe("Food gate v3: VLM parity (P1.3), accounting STP block (P1.4), merchant hygiene (P1.5)", () => {
  test("P1.3 VLM doc_type and item is_food hints tighten the gate without allowing bypass", () => {
    // VLM says food on a workshop -> rules reject
    expect(
      classifyReceipt({
        merchant_name: "BENGKEL SUMBER LANCAR",
        items: [
          { raw_name: "Bumper Depan", category: "other", is_food: true },
          { raw_name: "Radiator", category: "other", is_food: true },
        ],
      }).tier,
    ).toBe("not_food");

    // VLM marks doc_type as pharmacy with no food evidence -> rejected with vlm_doc reason
    const vlmPharmacy = classifyReceipt({
      merchant_name: "Kiosk 24",
      doc_type: "pharmacy",
      items: [{ raw_name: "Item A", category: "other" }],
    });
    expect(vlmPharmacy.tier).toBe("not_food");
    expect(vlmPharmacy.docType).toBe("pharmacy");
    expect(vlmPharmacy.reasons.some((r) => r === "vlm_doc:pharmacy")).toBe(true);

    // VLM marks a single line is_food=false -> excluded from food spend
    const mixed = classifyReceipt({
      merchant_name: "Indomaret",
      total_amount: 25000,
      items: [
        { raw_name: "Indomie Goreng", line_total: 7000, is_food: true },
        { raw_name: "Mystery Non-Food Item", line_total: 18000, is_food: false },
      ],
    });
    expect(mixed.itemIsFood).toEqual([true, false]);
    expect(mixed.nonFoodAmount).toBe(18000);
  });

  test("P1.4 mismatched items (4,005,000) vs total (5,700,000) blocks STP auto-verify", () => {
    const stp = evaluateAutoVerifyGate({
      merchant_name: "Catering Jaya",
      purchase_local_date: "2026-12-20",
      currency: "IDR",
      subtotal: 4005000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 5700000,
      items: [
        { raw_name: "Nasi Kotak", canonical_name: "rice dish", category: "entree", food_tags: [], quantity: 1, unit_price: 4005000, line_total: 4005000, modifiers: [], confidence: 0.96 },
      ],
      overall_confidence: 0.96,
      extraction_notes: null,
    });
    expect(stp.approved).toBe(false);
    expect(stp.block_reasons).toContain("reconciliation_not_verified");
  });

  test("P1.5 merchant extraction rejects labels and strips MBER logo-merge prefix", () => {
    expect(parseReceiptOcrText("GrabCar\nDetail Perjalanan\nTarif perjalanan Rp 45.000\nTotal Rp 45.000", "2026-12-21").merchant_name).not.toBe("Detail Perjalanan");
    expect(parseReceiptOcrText("Transfer Berhasil\nQRIS\nPenerima: WARUNG BU SRI\nNominal Rp 35.000\nTotal Rp 35.000", "2026-12-21").merchant_name).toBe("WARUNG BU SRI");
    expect(parseReceiptOcrText("MBER BENGKEL SUMBER LANCAR\nNasi Goreng 1 Rp 25.000\nTotal Rp 25.000", "2026-12-21").merchant_name).toBe("BENGKEL SUMBER LANCAR");
    expect(parseReceiptOcrText("Warung Sederhana\nNasi Goreng 1 Rp 25.000\nTotal Rp 25.000", "2026-12-21").merchant_name).toBe("Warung Sederhana");
  });
});

describe("Food gate v3: service lifecycle L05, L09, U17, U19", () => {
  function buildMemoryService(opts: { keepRejectionSamples: boolean; extractor: VisionExtractorPort }) {
    const receipts = new Map<string, ReceiptWithItems>();
    const files = new Map<string, Buffer>();
    const samples: RejectionSampleInput[] = [];
    const gateDecisions = new Map<string, FoodGateDecision>();
    let seq = 1;
    const queries = {
      findBySha256: async (userId: string, sha256: string) =>
        [...receipts.values()].find((r) => r.user_id === userId && r.file_sha256 === sha256 && r.status !== "failed") ?? null,
      getReceiptDetail: async (userId: string, id: string) => {
        const r = receipts.get(id);
        return r && r.user_id === userId ? r : null;
      },
      getTrailingSpendBaseline: async () => [],
    } as unknown as ReceiptQueryPort;
    const mutations = {
      createPendingReceiptWithJob: async (input: {
        user_id: string;
        merchant_name: string;
        purchase_local_date: string;
        receipt_timezone: string;
        currency: string;
        file_object_key: string;
        file_mime_type: string;
        file_size_bytes: number;
        file_sha256: string;
      }) => {
        const id = `00000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`;
        const now = "2026-12-21T00:00:00.000Z";
        const r: ReceiptWithItems = {
          id,
          user_id: input.user_id,
          merchant_name: input.merchant_name,
          merchant_normalized: input.merchant_name.toLowerCase(),
          platform: "other",
          order_reference: null,
          purchase_local_date: input.purchase_local_date,
          purchase_local_time: null,
          purchased_at: null,
          receipt_timezone: input.receipt_timezone,
          currency: input.currency,
          subtotal: 0,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 0,
          payment_method: null,
          file_object_key: input.file_object_key,
          thumbnail_key: null,
          file_mime_type: input.file_mime_type,
          file_size_bytes: input.file_size_bytes,
          file_sha256: input.file_sha256,
          cv_provider: null,
          cv_model: null,
          confidence_score: null,
          arithmetic_verified: false,
          edited_by_user: false,
          verified_at: null,
          status: "pending",
          failure_reason: null,
          raw_extraction_json: null,
          extraction_notes: null,
          created_at: now,
          updated_at: now,
          items: [],
          insight: null,
          job: null,
        };
        receipts.set(id, r);
        return { receipt: r as ReceiptRecord, job: { id: `j-${id}`, receipt_id: id, status: "queued", attempts: 0, max_attempts: 3, next_run_at: now, locked_at: null, last_error: null, created_at: now, updated_at: now } };
      },
      markReceiptProcessing: async (id: string) => {
        receipts.get(id)!.status = "processing";
      },
      saveExtractionResult: async (input: SaveExtractionInput) => {
        const r = receipts.get(input.receipt_id)!;
        Object.assign(r, { ...input.extraction, status: input.status, thumbnail_key: input.thumbnail_key, food_evidence: input.food_gate?.tier ?? null, doc_type: input.food_gate?.doc_type ?? null, non_food_amount: input.food_gate?.non_food_amount ?? 0 });
        return r;
      },
      applyUserVerification: async (userId: string, receiptId: string, patch: UserVerificationPatch) => {
        const r = receipts.get(receiptId);
        if (!r || r.user_id !== userId) return null;
        Object.assign(r, {
          merchant_name: patch.merchant_name,
          platform: patch.platform,
          purchase_local_date: patch.purchase_local_date,
          purchase_local_time: patch.purchase_local_time,
          currency: patch.currency,
          subtotal: patch.subtotal,
          discount_amount: patch.discount_amount,
          delivery_fee: patch.delivery_fee,
          service_fee: patch.service_fee,
          tax_amount: patch.tax_amount,
          tip_amount: patch.tip_amount,
          total_amount: patch.total_amount,
          arithmetic_verified: patch.arithmetic_verified,
          edited_by_user: true,
          status: patch.approve ? "verified" : "needs_review",
          food_evidence: patch.food_gate?.tier ?? r.food_evidence,
          doc_type: patch.food_gate?.doc_type ?? r.doc_type,
          non_food_amount: patch.food_gate?.non_food_amount ?? r.non_food_amount,
          items: patch.items.map((it, idx) => ({
            ...it,
            id: `it-${idx}`,
            receipt_id: receiptId,
            user_id: userId,
            purchase_local_date: patch.purchase_local_date,
            search_text: it.raw_name,
            embedding_model: null,
            created_at: r.created_at,
          })),
        });
        if (patch.food_gate) gateDecisions.set(receiptId, patch.food_gate);
        return r;
      },
      markReceiptFailed: async (id: string, reason: string) => {
        const r = receipts.get(id)!;
        r.status = "failed";
        r.failure_reason = reason;
      },
      markReceiptRejected: async (id: string, reason: string, gate: FoodGateDecision) => {
        const r = receipts.get(id)!;
        r.status = "failed";
        r.failure_reason = reason;
        r.food_evidence = gate.tier;
        r.doc_type = gate.doc_type;
      },
    } as unknown as ReceiptMutationPort;
    const storage: StoragePort = {
      put: async (key, data) => { files.set(key, data); },
      get: async (key) => files.get(key)!,
      exists: async (key) => files.has(key),
      delete: async (key) => { files.delete(key); },
    };
    const clock: ClockPort = { now: () => new Date("2026-12-21T12:00:00+07:00") };
    const service = new ReceiptDomainService({
      queries,
      mutations,
      jobs: {} as JobQueuePort,
      storage,
      extractor: opts.extractor,
      embedder: new LocalSemanticEmbedder(),
      clock,
      foodGateMode: "enforce",
      rejectionSamples: opts.keepRejectionSamples
        ? {
            recordRejectionSample: async (s) => { samples.push(s); },
            purgeExpiredRejectionSamples: async () => 0,
            disputeRejection: async () => false,
            listRejectionSamplesForReview: async () => [],
            labelRejectionSample: async () => false,
          }
        : undefined,
    });
    return { service, receipts, files, samples, gateDecisions };
  }

  test("L05 REJECTION_SAMPLES=off stores nothing while still deleting original + thumbnail (U19)", async () => {
    const extractor: VisionExtractorPort = {
      name: "fake-vlm",
      extract: async () => ({
        provider: "fake-vlm",
        model: "stub",
        rawOcrText: "APOTEK K24\nParacetamol 500mg 2 Rp 12.000\nVitamin C 1000 1 Rp 45.000\nTotal Rp 57.000",
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: "APOTEK K24",
          platform: "other",
          order_reference: null,
          purchase_local_date: "2026-12-21",
          purchase_local_time: "10:00:00",
          currency: "IDR",
          subtotal: 57000,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 57000,
          payment_method: null,
          items: [
            { raw_name: "Paracetamol 500mg", canonical_name: "paracetamol", category: "other", food_tags: [], quantity: 2, unit_price: 6000, line_total: 12000, modifiers: [], confidence: 0.95 },
            { raw_name: "Vitamin C 1000", canonical_name: "vitamin", category: "other", food_tags: [], quantity: 1, unit_price: 45000, line_total: 45000, modifiers: [], confidence: 0.95 },
          ],
          overall_confidence: 0.95,
          extraction_notes: null,
        },
      }),
    };
    const env = buildMemoryService({ keepRejectionSamples: false, extractor });
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toBuffer();
    const up = await env.service.intakeUpload("u1", png, "Asia/Jakarta");
    expect(up.status).toBe(202);
    expect(await env.service.processReceiptJob(up.receipt!.id, "u1")).toBeNull();
    expect(env.files.size).toBe(0); // both original AND thumbnail deleted
    expect(env.samples).toHaveLength(0);
    expect(env.receipts.get(up.receipt!.id)!.status).toBe("failed");
    expect(env.receipts.get(up.receipt!.id)!.doc_type).toBe("pharmacy");
  });

  test("U17 duplicate verified food receipt returns 409", async () => {
    const extractor: VisionExtractorPort = {
      name: "fake-vlm",
      extract: async () => ({
        provider: "fake-vlm",
        model: "stub",
        rawOcrText: "Warung Sederhana\nNasi Goreng 1 Rp 25.000\nTotal Rp 25.000",
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: "Warung Sederhana",
          platform: "other",
          order_reference: null,
          purchase_local_date: "2026-12-21",
          purchase_local_time: "12:00:00",
          currency: "IDR",
          subtotal: 25000,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 25000,
          payment_method: null,
          items: [
            { raw_name: "Nasi Goreng", canonical_name: "fried rice", category: "entree", food_tags: [], quantity: 1, unit_price: 25000, line_total: 25000, modifiers: [], confidence: 0.96 },
          ],
          overall_confidence: 0.96,
          extraction_notes: null,
        },
      }),
    };
    const env = buildMemoryService({ keepRejectionSamples: true, extractor });
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 200, b: 30 } } }).png().toBuffer();
    const first = await env.service.intakeUpload("u1", png, "Asia/Jakarta");
    expect(first.status).toBe(202);
    await env.service.processReceiptJob(first.receipt!.id, "u1");
    const dup = await env.service.intakeUpload("u1", png, "Asia/Jakarta");
    expect(dup.status).toBe(409);
    expect(dup.existing_receipt_id).toBe(first.receipt!.id);
  });

  test("L09 classifier version is v3 and real-world manifest regression holds (when present)", () => {
    expect(FOOD_CLASSIFIER_VERSION).toBe(3);
    const manifestPath = resolve(import.meta.dir, "../../../../strategies/files/receipts/manifest.json");
    if (!existsSync(manifestPath)) return;

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { files: ManifestEvalEntry[] };
    const stationeryIds = new Set([
      "sea-sroie-37-western-eastern-stationery-sdn-bhd.jpg",
      "sea-sroie-38-western-eastern-st-tionery-sdn-bhd.jpg",
    ]);
    const foodCases: FoodGateCase[] = [];
    const foodUnsure: string[] = [];
    const foodBad: string[] = [];

    for (const entry of manifest.files) {
      const gt = extractExpectedGt(entry);
      if (!gt) continue;
      const items = (gt.items ?? []).map((i) => ({ raw_name: i.name, line_total: i.price ?? 0 }));
      const cls = classifyReceipt({ merchant_name: gt.merchant ?? "", items, total_amount: gt.total ?? undefined });
      if (stationeryIds.has(entry.filename)) {
        expect({ file: entry.filename, tier: cls.tier, docType: cls.docType }).toEqual({
          file: entry.filename,
          tier: "not_food",
          docType: "stationery",
        });
        continue;
      }
      const outcome: FoodGateCase["outcome"] = cls.tier === "not_food" ? "rejected" : cls.needsReview ? "review" : "counted";
      foodCases.push({ label: "food", outcome, tier: cls.tier });
      if (outcome !== "counted") foodBad.push(`${entry.filename}: ${outcome} ${cls.reasons.join(",")}`);
      if (cls.tier === "unsure") foodUnsure.push(`${entry.filename}: m="${gt.merchant}" items=${items.slice(0, 3).map((i) => i.raw_name).join("|")}`);
    }

    const m = computeFoodGateMetrics(foodCases);
    expect({ foodBad, metrics: m }).toMatchObject({
      foodBad: [],
      metrics: { food_false_reject: 0, food_review_rate: 0 },
    });
    expect(m.food_unsure_rate!).toBeLessThanOrEqual(0.1);
  });

  test("real RapidOCR multi-line SROIE headers (incl. ST:TIONERY) reject as stationery without hurting food addresses", () => {
    const sroie37 = [
      "3180404",
      "WESTERN EASTERN",
      "STATIONERY SDN.BHD",
      "CO REG NO : 21003B-K",
      "B/W P.S A4/A3",
      "TOTAL RM1.38",
    ].join("\n");
    const sroie38 = [
      "3180404",
      "WESTERN EASTERN",
      "ST:TIONERY SDN. BHD",
      "COREG NO :210038-K",
      "CLR P.S A4/A3",
      "TOTAL RM5.00",
    ].join("\n");
    expect(classifyReceipt({ merchant_name: "CO REG NO : 21003B-K", items: [], rawText: sroie37 })).toMatchObject({
      tier: "not_food",
      docType: "stationery",
    });
    expect(classifyReceipt({ merchant_name: "WESTERN EASTERN", items: [], rawText: sroie38 })).toMatchObject({
      tier: "not_food",
      docType: "stationery",
    });
    const foodWithBengkelAddress = [
      "Warung Mba Yanti",
      "Outlet Pusat",
      "Jl. Bengkel No. 5, Bandung",
      "Nasi Goreng 1 Rp 22.000",
      "Total Rp 22.000",
    ].join("\n");
    expect(classifyReceipt({ merchant_name: "Warung Mba Yanti", items: [{ raw_name: "Nasi Goreng", line_total: 22000 }], rawText: foodWithBengkelAddress }).tier).toBe("food");
  });

  test("R5 Tehnik Mesin is never categorized as beverage tea", () => {
    expect(enrichFoodItem("Tehnik Mesin").category).not.toBe("beverage");
  });

  test("detectFoodGateDrift flags dispute, wrong-reject, and review thresholds while suppressing tiny samples", () => {
    expect(
      detectFoodGateDrift([
        { classifier_version: 3, graded: 4, food: 3, unsure_counted: 0, held_for_review: 1, rejected: 1, disputed: 1, reviewed_wrong_reject: 1, reviewed_correct_reject: 0 },
      ]),
    ).toEqual([]);
    expect(
      detectFoodGateDrift([
        { classifier_version: 3, graded: 50, food: 40, unsure_counted: 2, held_for_review: 2, rejected: 8, disputed: 0, reviewed_wrong_reject: 0, reviewed_correct_reject: 8 },
      ]),
    ).toEqual([]);
    const alerts = detectFoodGateDrift([
      { classifier_version: 3, graded: 40, food: 20, unsure_counted: 2, held_for_review: 6, rejected: 10, disputed: 2, reviewed_wrong_reject: 1, reviewed_correct_reject: 5 },
    ]);
    expect(alerts.map((a) => a.kind).sort()).toEqual(["dispute_rate", "review_rate", "wrong_reject_rate"]);
  });

  test("false-hold regressions: Burger King delivered to hotel, warung near hotel, POS Ref. ID, allergy note, Korean staples", () => {
    const bkDeliveryRaw = [
      "ORDER GW3ELWZ9",
      "DELIVER TO",
      "Yello Hotel Harmoni",
      "Petojo Utara, Jalan Hayam Wuruk, Jakarta, Indonesia, 10130",
      "Chicken Burger x 1 Rp. 10.000",
      "Cheesy Fries x 1 Rp. 7.273",
      "MINERAL WATER x 2 Rp. 16.364",
      "Paket Kemenangan 4 x 1 Rp. 47.727",
      "Subtotal 81.364",
      "Delivery Fee 0",
      "PPN 10% 8.136",
      "TOTAL Rp. 89.500",
    ].join("\n");
    const bkItems = [
      { raw_name: "Chicken Burger", line_total: 10000 },
      { raw_name: "Cheesy Fries", line_total: 7273 },
      { raw_name: "MINERAL WATER", line_total: 16364 },
      { raw_name: "Paket Kemenangan 4", line_total: 47727 },
    ];
    for (const merchant of ["Burger King - Cideng", ""]) {
      const cls = classifyReceipt({ merchant_name: merchant, total_amount: 89500, items: bkItems, rawText: bkDeliveryRaw });
      expect({ merchant, tier: cls.tier, docType: cls.docType, needsReview: cls.needsReview }).toEqual({
        merchant,
        tier: "food",
        docType: "food_receipt",
        needsReview: false,
      });
    }

    const nearHotel = classifyReceipt({
      merchant_name: "Warung Samping Hotel Mulia",
      total_amount: 25000,
      items: [{ raw_name: "Nasi Goreng", line_total: 25000 }],
      rawText: "Warung Samping Hotel Mulia\nNasi Goreng 1 Rp 25.000\nTotal Rp 25.000",
    });
    expect({ tier: nearHotel.tier, docType: nearHotel.docType, needsReview: nearHotel.needsReview }).toEqual({
      tier: "food",
      docType: "food_receipt",
      needsReview: false,
    });

    for (const refLine of ["Ref. ID: 981273", "No. Ref: 882192"]) {
      const posRef = classifyReceipt({
        merchant_name: "Kopi Tuku",
        total_amount: 18000,
        items: [{ raw_name: "Es Kopi Susu", line_total: 18000 }],
        rawText: `Kopi Tuku\nEs Kopi Susu 1 Rp 18.000\n${refLine}\nTotal Rp 18.000`,
      });
      expect({ refLine, tier: posRef.tier, docType: posRef.docType, needsReview: posRef.needsReview }).toEqual({
        refLine,
        tier: "food",
        docType: "food_receipt",
        needsReview: false,
      });
    }

    const allergyNote = classifyReceipt({
      merchant_name: "Warung Bu Rani",
      total_amount: 28000,
      items: [{ raw_name: "Nasi Goreng (no peanut allergy)", line_total: 28000 }],
      rawText: "Warung Bu Rani\nNasi Goreng (no peanut allergy) 1 Rp 28.000\nTotal Rp 28.000",
    });
    expect(allergyNote.tier).toBe("food");
    expect(
      classifyReceipt({
        merchant_name: "City Medical Clinic",
        items: [{ raw_name: "Milk Allergy Panel", line_total: 180 }],
      }).tier,
    ).toBe("not_food");

    const korean = classifyReceipt({
      merchant_name: "BIBIMBAB",
      total_amount: 564425,
      items: [
        { raw_name: "YANG YUM GUI", line_total: 97000 },
        { raw_name: "SOONDUBU CHIGE", line_total: 75000 },
        { raw_name: "JAP CHAE", line_total: 105000 },
        { raw_name: "MAKOLI", line_total: 120000 },
        { raw_name: "GOCHUJANG", line_total: 85000 },
      ],
    });
    expect(korean.tier).toBe("food");
    expect(korean.docType).toBe("food_receipt");
  });

  test("verifyAndEditReceipt blocks rejected non-food with 409 and promotes approved overrides to food", async () => {
    const workshopExtractor: VisionExtractorPort = {
      name: "fake-vlm",
      extract: async () => ({
        provider: "fake-vlm",
        model: "stub",
        rawOcrText: "BENGKEL JAYA\nBumper Depan 1 Rp 500.000\nRadiator 1 Rp 300.000\nTotal Rp 800.000",
        extraction: {
          is_food_receipt: true,
          rejection_reason: null,
          merchant_name: "BENGKEL JAYA",
          platform: "other",
          order_reference: null,
          purchase_local_date: "2026-12-21",
          purchase_local_time: "10:00:00",
          currency: "IDR",
          subtotal: 800000,
          discount_amount: 0,
          delivery_fee: 0,
          service_fee: 0,
          tax_amount: 0,
          tip_amount: 0,
          total_amount: 800000,
          payment_method: null,
          items: [
            { raw_name: "Bumper Depan", canonical_name: "bumper depan", category: "other", food_tags: [], quantity: 1, unit_price: 500000, line_total: 500000, modifiers: [], confidence: 0.95 },
            { raw_name: "Radiator", canonical_name: "radiator", category: "other", food_tags: [], quantity: 1, unit_price: 300000, line_total: 300000, modifiers: [], confidence: 0.95 },
          ],
          overall_confidence: 0.95,
          extraction_notes: null,
        },
      }),
    };

    // 1. Enforce-mode reject cannot be PATCH-verified (image already deleted) -> 409
    const enforceEnv = buildMemoryService({ keepRejectionSamples: false, extractor: workshopExtractor });
    const png1 = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 100, g: 100, b: 100 } } }).png().toBuffer();
    const up1 = await enforceEnv.service.intakeUpload("u1", png1, "Asia/Jakarta");
    await enforceEnv.service.processReceiptJob(up1.receipt!.id, "u1");
    const blocked = await enforceEnv.service.verifyAndEditReceipt("u1", up1.receipt!.id, {
      merchant_name: "BENGKEL JAYA",
      platform: "other",
      purchase_local_date: "2026-12-21",
      purchase_local_time: "10:00:00",
      currency: "IDR",
      subtotal: 800000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 800000,
      payment_method: null,
      items: [{ raw_name: "Bumper Depan", canonical_name: "bumper", category: "entree", food_tags: [], quantity: 1, unit_price: 800000, line_total: 800000, modifiers: [], confidence: 1 }],
      approve: true,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.status).toBe(409);

    // 2. Held/review-mode all-non-food override with approve=true promotes to food with non_food_amount=0
    const reviewEnv = buildMemoryService({ keepRejectionSamples: false, extractor: workshopExtractor });
    const r2 = reviewEnv.receipts;
    const png2 = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 120, b: 120 } } }).png().toBuffer();
    const up2 = await reviewEnv.service.intakeUpload("u1", png2, "Asia/Jakarta");
    const rec2 = r2.get(up2.receipt!.id)!;
    rec2.status = "needs_review";
    rec2.food_evidence = "not_food";
    const approvedAll = await reviewEnv.service.verifyAndEditReceipt("u1", rec2.id, {
      merchant_name: "BENGKEL JAYA",
      platform: "other",
      purchase_local_date: "2026-12-21",
      purchase_local_time: "10:00:00",
      currency: "IDR",
      subtotal: 800000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 800000,
      payment_method: null,
      items: [
        { raw_name: "Bumper Depan", canonical_name: "bumper depan", category: "other", food_tags: [], quantity: 1, unit_price: 500000, line_total: 500000, modifiers: [], confidence: 1 },
        { raw_name: "Radiator", canonical_name: "radiator", category: "other", food_tags: [], quantity: 1, unit_price: 300000, line_total: 300000, modifiers: [], confidence: 1 },
      ],
      approve: true,
    });
    expect(approvedAll.ok).toBe(true);
    if (approvedAll.ok) {
      expect(approvedAll.data.food_evidence).toBe("food");
      expect(approvedAll.data.doc_type).toBe("food_receipt");
      expect(reviewEnv.gateDecisions.get(rec2.id)?.reasons).toContain("human_approved");
      expect(approvedAll.data.non_food_amount).toBe(0);
    }

    // 3. Hotel approval keeps Room Charge excluded while promoting food_evidence to food
    const hotelUp = await reviewEnv.service.intakeUpload("u1", await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 140, g: 140, b: 140 } } }).png().toBuffer(), "Asia/Jakarta");
    const hotelRec = r2.get(hotelUp.receipt!.id)!;
    hotelRec.status = "needs_review";
    hotelRec.food_evidence = "unsure";
    const approvedHotel = await reviewEnv.service.verifyAndEditReceipt("u1", hotelRec.id, {
      merchant_name: "HOTEL ARYADUTA",
      platform: "other",
      purchase_local_date: "2026-12-21",
      purchase_local_time: "08:00:00",
      currency: "IDR",
      subtotal: 1350000,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 1350000,
      payment_method: null,
      items: [
        { raw_name: "Room Charge 1 night", canonical_name: "room charge", category: "non_food", food_tags: [], quantity: 1, unit_price: 1200000, line_total: 1200000, modifiers: [], confidence: 1 },
        { raw_name: "Breakfast Buffet", canonical_name: "breakfast buffet", category: "entree", food_tags: [], quantity: 1, unit_price: 150000, line_total: 150000, modifiers: [], confidence: 1 },
      ],
      approve: true,
    });
    expect(approvedHotel.ok).toBe(true);
    if (approvedHotel.ok) {
      expect(approvedHotel.data.food_evidence).toBe("food");
      expect(approvedHotel.data.doc_type).toBe("food_receipt");
      expect(reviewEnv.gateDecisions.get(hotelRec.id)?.reasons).toContain("human_approved");
      expect(approvedHotel.data.non_food_amount).toBe(1200000);
    }
  });
});
