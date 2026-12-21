import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import { pruneAccountingOutlierItems, reclassifyRunningSumSubtotal } from "../../src/lib/cv/accounting-solver";
import { createVisionExtractor, FallbackVisionExtractor } from "../../src/lib/cv/extractor";
import { enrichFoodItem } from "../../src/lib/cv/food-taxonomy";
import {
  classifySummaryLabel,
  expandIndonesianFoodShorthand,
  inferIndonesianCurrency,
  isNonFoodGeoOrBoilerplate,
  matchKnownIndonesianMerchant,
  verifyExtractionPlausibility,
} from "../../src/lib/cv/id-receipt-bank";
import { parseReceiptOcrText } from "../../src/lib/cv/local-ocr";
import { generateReceiptThumbnail } from "../../src/lib/cv/preprocess";
import { RapidOcrVisionExtractor } from "../../src/lib/cv/rapid-ocr";
import { reconcileReceipt } from "../../src/lib/cv/reconcile";
import { buildItemSearchText, parseLocaleMoney } from "../../src/lib/cv/schema";
import { reconstructSpatialLayout } from "../../src/lib/cv/spatial-layout";
import { isSupportedCurrency } from "../../src/lib/currencies";
import { getEnv } from "../../src/lib/env";
import { formatRelativeTime, formatTimestamp } from "../../src/lib/format";
import { VerificationPatchSchema } from "../../src/lib/cv/schema";

describe("Indonesian Receipt Domain Bank, 2D Spatial Layout & Zero-API-Key Default", () => {
  test("classifySummaryLabel catches real OCR-mangled Indonesian accounting labels", () => {
    expect(classifySummaryLabel("HERGA JUAL")).toBe("subtotal");
    expect(classifySummaryLabel("GUB TOTAL")).toBe("subtotal");
    expect(classifySummaryLabel("UBTOTA")).toBe("subtotal");
    expect(classifySummaryLabel("SUBTT")).toBe("subtotal");
    expect(classifySummaryLabel("TOTAE")).toBe("total");
    expect(classifySummaryLabel("PISCOUN")).toBe("discount");
    expect(classifySummaryLabel("OISKON")).toBe("discount");
    expect(classifySummaryLabel("KEMBA")).toBe("tender");
    expect(classifySummaryLabel("6OBIZ")).toBe("tender");
    expect(classifySummaryLabel("Nasi Goreng Kampung")).toBeNull();
  });

  test("merchant fuzzy matcher and Indonesian geo/boilerplate filter reject city lines and recover chain typos", () => {
    expect(matchKnownIndonesianMerchant("Olaria")).toBe("Solaria");
    expect(matchKnownIndonesianMerchant("Fure Corfe")).toBe("Fore Coffee");
    expect(matchKnownIndonesianMerchant("HHB 911 METROPOLITAN MAL")).toBe("HokBen");
    expect(matchKnownIndonesianMerchant("Bebek Carok - Surabaya")).toContain("Bebek Carok");

    expect(isNonFoodGeoOrBoilerplate("CILEGON,")).toBe(true);
    expect(isNonFoodGeoOrBoilerplate("Jakarta")).toBe(true);
    expect(isNonFoodGeoOrBoilerplate("AT, BANDAR LAMPUNS")).toBe(true);
    expect(isNonFoodGeoOrBoilerplate("PEMERINTAH KABUPATEN GIANYAR")).toBe(true);
    expect(isNonFoodGeoOrBoilerplate("Nasi Padang Komplit Kikil")).toBe(false);
  });

  test("Indonesian POS shorthand expands for canonical taxonomy without mutating raw_name", () => {
    expect(expandIndonesianFoodShorthand("NASI GOR SFD TLR")).toContain("nasi goreng");
    expect(expandIndonesianFoodShorthand("SBL GR ATI/AMPLA")).toContain("hati ampela");
    expect(enrichFoodItem("NASI GOR SFD TLR").canonical_name).toBe("fried rice");
    expect(enrichFoodItem("SBL GR ATI/AMPLA").canonical_name).toBe("rice dish");
    expect(enrichFoodItem("JAHU BAKSO Grg Ayam").canonical_name).toBe("soup");
    expect(enrichFoodItem("PaketKmenangan4 1").category).toBe("combo");
    expect(enrichFoodItem("Hot Teoccino").canonical_name).toBe("coffee");
    expect(enrichFoodItem("Agua Air Mineral 600ml").canonical_name).toBe("mineral water");
    expect(enrichFoodItem("FU YUNG HAI - S").canonical_name).toBe("rice dish");
    expect(enrichFoodItem("KOL GORENG").canonical_name).toBe("indonesian snack");
    expect(enrichFoodItem("SUL LUNG TANG").canonical_name).toBe("korean bbq");
  });

  test("inferIndonesianCurrency upgrades cropped CORD receipts missing Rp while respecting explicit USD", () => {
    const idrInferred = inferIndonesianCurrency(
      "USD",
      {
        merchant_name: "Tous Les Jours",
        subtotal: 43000,
        total_amount: 43000,
        items: [
          { raw_name: "TWIST STRAWBERRY DONUT", canonical_name: "pastry", category: "dessert", food_tags: [], quantity: 1, unit_price: 10000, line_total: 10000, modifiers: [], confidence: 0.9 },
          { raw_name: "TLJ CROQUETTE", canonical_name: "pastry", category: "dessert", food_tags: [], quantity: 1, unit_price: 17000, line_total: 17000, modifiers: [], confidence: 0.9 },
        ],
      },
      "TWIST STRAWBERRY DONUT 10,000\nTLJ CROQUETTE 17,000\nTOTAL 43,000",
    );
    expect(idrInferred).toBe("IDR");

    const usdKept = inferIndonesianCurrency(
      "USD",
      {
        merchant_name: "Shake Shack",
        subtotal: 20,
        total_amount: 20,
        items: [{ raw_name: "Burger", canonical_name: "hamburger", category: "entree", food_tags: [], quantity: 1, unit_price: 20, line_total: 20, modifiers: [], confidence: 0.9 }],
      },
      "Shake Shack\nBurger $20.00\nTotal $20.00",
    );
    expect(usdKept).toBe("USD");
  });

  test("plausibility verifier blocks OCR soup, price-bearing merchants, and absurd IDR totals from auto-VERIFIED", () => {
    const noiseMerchant = verifyExtractionPlausibility({
      merchant_name: "1 Ice Matcha 28,000",
      currency: "IDR",
      subtotal: 63000,
      total_amount: 69500,
      items: [{ raw_name: "Ice Matcha", canonical_name: "tea", category: "beverage", food_tags: [], quantity: 1, unit_price: 28000, line_total: 28000, modifiers: [], confidence: 0.9 }],
    });
    expect(noiseMerchant.plausible).toBe(false);

    const lowIdr = verifyExtractionPlausibility({
      merchant_name: "TS AMED BALI",
      currency: "IDR",
      subtotal: 700,
      total_amount: 740,
      items: [{ raw_name: "Jae Che DB Sc - SO", canonical_name: "jae che db", category: "other", food_tags: [], quantity: 1, unit_price: 700, line_total: 700, modifiers: [], confidence: 0.8 }],
    });
    expect(lowIdr.plausible).toBe(false);

    const absurdItem = verifyExtractionPlausibility({
      merchant_name: "Sukses Jaya",
      currency: "IDR",
      subtotal: 301626581,
      total_amount: 301626581,
      items: [{ raw_name: "Lard Hol Ikan", canonical_name: "seafood", category: "entree", food_tags: [], quantity: 1, unit_price: 301609475, line_total: 301609475, modifiers: [], confidence: 0.8 }],
    });
    expect(absurdItem.plausible).toBe(false);

    const reconBlocked = reconcileReceipt(
      {
        merchant_name: "OT AA oes Oe 1 NU ELANG P3 ee",
        purchase_local_date: "2026-01-10",
        currency: "IDR",
        subtotal: 38000,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 38000,
        items: [{ raw_name: "Nasi Goreng", canonical_name: "fried rice", category: "entree", food_tags: [], quantity: 1, unit_price: 38000, line_total: 38000, modifiers: [], confidence: 0.9 }],
        overall_confidence: 0.9,
      },
      new Date("2026-12-20T12:00:00+07:00"),
    );
    expect(reconBlocked.recommended_status).toBe("needs_review");
  });

  test("reconstructSpatialLayout clusters split 2D columns, filters low-conf boxes, and detects giant hero totals", () => {
    const layout = reconstructSpatialLayout(
      [
        { box: [[40, 40], [320, 40], [320, 82], [40, 82]], text: "Mie Gacoan Tebet", score: 0.97 },
        { box: [[40, 140], [420, 140], [420, 230], [40, 230]], text: "-Rp277.500", score: 0.99 },
        { box: [[40, 300], [260, 300], [260, 328], [40, 328]], text: "1x Mie Gacoan Lv 2", score: 0.95 },
        { box: [[620, 302], [740, 302], [740, 330], [620, 330]], text: "Rp15.000", score: 0.96 },
        { box: [[40, 360], [180, 360], [180, 386], [40, 386]], text: "ay bo AP", score: 0.21 },
      ],
      800,
      1200,
    );
    expect(layout.droppedBoxCount).toBe(1);
    expect(layout.lines).toContain("1x Mie Gacoan Lv 2 Rp15.000");
    expect(layout.heroAmounts[0]?.amountRaw).toBe("-Rp277.500");

    const parsed = parseReceiptOcrText(
      "Mie Gacoan Tebet\n6 Juni 2025\nPembayaran QRIS",
      "2026-12-20",
      { heroAmounts: layout.heroAmounts.map((h) => h.amountRaw), meanOcrConfidence: 0.95 },
    );
    expect(parsed.merchant_name).toBe("Mie Gacoan Tebet");
    expect(parsed.total_amount).toBe(277500);
    expect(parsed.currency).toBe("IDR");

    // Regression: RapidOCR "Closed Ja1 6, 2026", "Beli 1 Grat is 1", and concatenated strikethrough "Rp18.500Rp13.500"
    const kopiDate = parseReceiptOcrText(
      "Kopt Kenangan\nBeli 1 Grat is 1 Senin & Se 48,000\nDiscount -19,000\nTotal\n(1) ALL QR 29,000\nClosed Ja1 6, 2026 13:51 PM",
      "2026-12-20",
    );
    expect(kopiDate.purchase_local_date).toBe("2026-01-06");
    expect(kopiDate.items[0]?.category).toBe("combo");
    expect(kopiDate.total_amount).toBe(29000);

    const shopeeStrike = parseReceiptOcrText(
      "Rincian Pesananmu\nItem Details\n1 x Omelet Mie Rp25.000\n1 x Nasi Goreng Padang Telor Rp24.000\nBarendo Rp30.000\n3 x Bakwan Padang Rp15.000\nSubtotal Pesanan (5 menu) Rp64.000\nVoucher Diskon -Rp22.400\nBiaya Pengiriman ① Rp18.500Rp13.500\nBiaya Layanan Rp3.000\nPaid Rp58.100",
      "2026-12-20",
    );
    expect(shopeeStrike.delivery_fee).toBe(13500);
    expect(shopeeStrike.items.length).toBe(3);
    expect(shopeeStrike.total_amount).toBe(58100);
  });

  test("buildItemSearchText isolates item text from merchant name (no coffee/burger brand bleed)", () => {
    const miloText = buildItemSearchText("Fore Coffee", {
      raw_name: "4 Classic Milo only 18K",
      canonical_name: "chocolate drink",
      food_tags: ["milo", "chocolate", "coklat"],
      modifiers: [],
    });
    expect(miloText.toLowerCase()).not.toContain("coffee");
    expect(miloText.toLowerCase()).toContain("milo");

    const cokeText = buildItemSearchText("Burger King Senayan", {
      raw_name: "Coca-Cola Regular",
      canonical_name: "soda",
      food_tags: ["soda", "coke", "cola"],
      modifiers: [],
    });
    expect(cokeText.toLowerCase()).not.toContain("burger");
  });

  test("createVisionExtractor defaults to local engines in auto mode, supports explicit ollama, and rejects removed cloud providers", () => {
    const baseEnv = getEnv();
    const withoutSidecar = createVisionExtractor({
      ...baseEnv,
      CV_PROVIDER: "auto",
      OCR_SERVICE_URL: "",
    });
    expect(withoutSidecar.name).toBe("local_ocr");

    const withSidecar = createVisionExtractor({
      ...baseEnv,
      CV_PROVIDER: "auto",
      OCR_SERVICE_URL: "http://127.0.0.1:8001",
    });
    expect(withSidecar.name).toBe("rapid_ocr->local_ocr");

    const explicitOptIn = createVisionExtractor({
      ...baseEnv,
      CV_PROVIDER: "ollama",
    });
    expect(explicitOptIn.name).toBe("ollama");

    expect(() => createVisionExtractor({ ...baseEnv, CV_PROVIDER: "gemini" as never })).toThrow("Unsupported CV_PROVIDER: gemini");
    expect(() => createVisionExtractor({ ...baseEnv, CV_PROVIDER: "openai" as never })).toThrow("Unsupported CV_PROVIDER: openai");
  });

  test("FallbackVisionExtractor preserves both primary and fallback errors when both fail", async () => {
    const primary = {
      name: "rapid_ocr",
      extract: async () => {
        throw new Error("OCR sidecar request to http://ocr:8001/ocr failed: ENOTFOUND ocr");
      },
    };
    const fallback = {
      name: "local_ocr",
      extract: async () => {
        throw new Error("spawn tesseract ENOENT");
      },
    };
    const wrapped = new FallbackVisionExtractor(primary, fallback);
    await expect(
      wrapped.extract({ pages: [{ buffer: Buffer.from("img"), mimeType: "image/png" }], defaultTimezone: "Asia/Jakarta" }),
    ).rejects.toThrow("rapid_ocr failed (OCR sidecar request to http://ocr:8001/ocr failed: ENOTFOUND ocr); fallback local_ocr failed (spawn tesseract ENOENT)");
  });

  test("RapidOcrVisionExtractor wraps network errors with endpoint URL and cause message", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND ocr") });
    }) as unknown as typeof fetch;
    try {
      const extractor = new RapidOcrVisionExtractor("http://ocr:8001");
      await expect(
        extractor.extract({ pages: [{ buffer: Buffer.from("img"), mimeType: "image/png" }], defaultTimezone: "Asia/Jakarta" }),
      ).rejects.toThrow("OCR sidecar request to http://ocr:8001/ocr failed: getaddrinfo ENOTFOUND ocr");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("formatRelativeTime and formatTimestamp handle live queue timestamps cleanly", () => {
    const base = Date.parse("2026-12-20T01:50:00Z");
    expect(formatRelativeTime("2026-12-20T01:49:58Z", base)).toBe("just now");
    expect(formatRelativeTime("2026-12-20T01:49:40Z", base)).toBe("20s ago");
    expect(formatRelativeTime("2026-12-20T01:45:00Z", base)).toBe("5m ago");
    expect(formatRelativeTime("2026-12-19T22:50:00Z", base)).toBe("3h ago");
    expect(formatRelativeTime("2026-12-17T01:50:00Z", base)).toBe("3d ago");
    expect(formatTimestamp("2026-12-20T01:43:00Z")).toMatch(/2026/);
    expect(formatTimestamp("not-a-date")).toBe("not-a-date");
  });
});

describe("VLM-Distilled Structural Parser & Multi-Currency Upgrade", () => {
  const FALLBACK_DATE = "2026-12-20";

  test("parses 2-line Indonesian POS items (Moka, Fore Coffee modifiers, Kasir Pintar, CORD)", () => {
    const dapur = parseReceiptOcrText(
      [
        "Dapur Cianjur",
        "05 Des 2023 12:15",
        "DADA GORENG",
        "1x @24.000 24.000",
        "TAHU GORENG",
        "1x @4.000 4.000",
        "TEMPE GORENG",
        "1x @4.000 4.000",
        "SAMBEL",
        "1x @3.000 3.000",
        "Subtotal Rp 35.000",
        "PB1 (10%) Rp 3.500",
        "Total Rp 38.500",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(dapur.merchant_name).toBe("Dapur Cianjur");
    expect(dapur.currency).toBe("IDR");
    expect(dapur.items).toHaveLength(4);
    expect(dapur.total_amount).toBe(38500);
    expect(reconcileReceipt(dapur).arithmetic_verified).toBe(true);

    const fore = parseReceiptOcrText(
      [
        "FORE COFFEE",
        "Minggu, 3 Desember 2023, 13:41",
        "Iced Manuka Americano",
        "1x @Rp 29.000 Rp 29.000",
        "> Iced / Regular",
        "1x @Rp 0 Rp 0",
        "Total Inc Tax Rp 29.000",
        "SUBTOTAL Rp 29.000",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(fore.merchant_name).toBe("Fore Coffee");
    expect(fore.items).toHaveLength(1);
    expect(fore.items[0]!.modifiers).toEqual(["Iced / Regular"]);
    expect(fore.total_amount).toBe(29000);
    expect(reconcileReceipt(fore).arithmetic_verified).toBe(true);

    const kasirPintar = parseReceiptOcrText(
      [
        "CHICKEN PLANET",
        "2026-01-10 13:48:59",
        "NASI+DADA/PAHA ATAS",
        "1 X 16,000 Rp 16.000",
        "Air Es",
        "1 X 2,000 Rp 2.000",
        "Total Rp 18.000",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(kasirPintar.items).toHaveLength(2);
    expect(kasirPintar.total_amount).toBe(18000);
    expect(reconcileReceipt(kasirPintar).arithmetic_verified).toBe(true);

    const cord = parseReceiptOcrText(
      [
        "ZAI Milk Choco Egg Avenger60gr",
        "1 53,636.00 53,636.00",
        "ZAI Milk Choco Egg Frozen 60gr",
        "53,636.00 53,636.00",
        "TOTAL 107,272.00",
        "TAX 10,727.00",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(cord.currency).toBe("IDR");
    expect(cord.items).toHaveLength(2);
    expect(cord.items[0]!.line_total).toBe(53636);
  });

  test("enforces Zone 3 stop and Tax-before-Total ordering across US/MYR/ID receipts", () => {
    const cornerstone = parseReceiptOcrText(
      [
        "Cornerstone Cafe",
        "8/16/17 11:04 AM",
        "1 Steak & Eggs 16.00",
        "Sub-total 16.00",
        "Sales Tax 1.42",
        "TOTAL 17.42",
        "Cash Payment 20.00",
        "CHANGE 2.58",
        "Balance Due 0.00",
        "Suggested Tips:",
        "18% = 2.88",
        "20% = 3.20",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(cornerstone.total_amount).toBe(17.42);
    expect(cornerstone.items).toHaveLength(1);
    expect(reconcileReceipt(cornerstone).arithmetic_verified).toBe(true);

    const spiral = parseReceiptOcrText(
      [
        "Spiral Diner & Bakery",
        "Date: 6/16/19, 10:04 AM",
        "Real Smooth $7.99",
        "Short Stack $8.59",
        "Coffee $2.99",
        "Breakfast Quesadilla $13.99",
        "Grilled Spinach +$1.99",
        "Southern Comfort $10.99",
        "Subtotal: $46.54",
        "Total Tax: $3.84",
        "Total: $50.38",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(spiral.tax_amount).toBe(3.84);
    expect(spiral.total_amount).toBe(50.38);
    expect(reconcileReceipt(spiral).arithmetic_verified).toBe(true);

    const mcdMy = parseReceiptOcrText(
      [
        "Gerbang Alaf Restaurants Sdn Bhd",
        "Petaling Jaya, Selangor",
        "18/01/2018 10:27:03",
        "1 ChicMcMuffin 8.02",
        "TakeOut Total (incl GST) 8.50",
        "TOTAL INCLUDES 6% GST 0.48",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(mcdMy.currency).toBe("MYR");
    expect(mcdMy.merchant_name).toBe("McDonald's");
    expect(mcdMy.total_amount).toBe(8.5);
    expect(mcdMy.tax_inclusive).toBe(true);
  });

  test("handles middle-dot, leading-dot, Aloha inline TOTAL, COUPON, SC, GRATUITY, ITEMS:, and TL", () => {
    const sederhana = parseReceiptOcrText(
      [
        "RESTORAN SEDERHANA",
        "REG 26-12-2023 12:37",
        "1 SATE KETUPAT ·28,000",
        "2 NASI GORENG ·60,000",
        "SUBTOTAL ·88,000",
        "TAX 10% ·8,800",
        "TL ·96,800",
        "CASH ·96,800",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(sederhana.total_amount).toBe(96800);
    expect(sederhana.items).toHaveLength(2);
    expect(reconcileReceipt(sederhana).arithmetic_verified).toBe(true);

    const inNOut = parseReceiptOcrText(
      [
        "YOUR GUEST NUMBER IS",
        "12",
        "IN-N-OUT BURGER SANTA CLARA",
        "2012-04-27 12:48 PM",
        "HAMB 2.00",
        "Counter-Take Out 2.00",
        "TAX 8.25% .17",
        "Amount Due $2.17",
        "Cash Tender $3.00",
        "Change $.83",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(inNOut.merchant_name).toBe("In-N-Out Burger");
    expect(inNOut.tax_amount).toBe(0.17);
    expect(inNOut.total_amount).toBe(2.17);
    expect(inNOut.items[0]!.canonical_name).toBe("hamburger");
    expect(reconcileReceipt(inNOut).arithmetic_verified).toBe(true);

    const sage = parseReceiptOcrText(
      [
        "SAGE",
        "FRENCH CAFE & WINE BAR",
        "06/02/15 1:56p",
        "2 SAUV BLANC JB 18.00",
        "1 VEGGIE SANDWICH 11.00",
        "1 QUICHE LORAINE 12.00",
        "Sub Total: 41.00",
        "OPEN $DISCOUNT *Discount*: 11.00",
        "Tax : 1.80",
        "Sub Total: 31.80",
        "GRATUITY 18 7.38",
        "06/02 2:44pTOTAL: 39.18",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(sage.discount_amount).toBe(11);
    expect(sage.tax_amount).toBe(1.8);
    expect(sage.tip_amount).toBe(7.38);
    expect(sage.total_amount).toBe(39.18);
    expect(reconcileReceipt(sage).arithmetic_verified).toBe(true);

    const penang = parseReceiptOcrText(
      [
        "Certified Since: 07/28/2016",
        "PENANG 3ISTRO",
        "Jakarta Selatan",
        "Date: 01 December 2023 20:13:33",
        "SINGAPORE SOTONG 1 81,000",
        "ITEMS: 12 81,000",
        "Service Charge 5,670",
        "PB1 8,667",
        "Total 95,337",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(penang.currency).toBe("IDR");
    expect(penang.merchant_name).toBe("Penang Bistro");
    expect(penang.purchase_local_date).toBe("2023-12-01");
    expect(penang.service_fee).toBe(5670);
    expect(penang.total_amount).toBe(95337);
    expect(reconcileReceipt(penang).arithmetic_verified).toBe(true);

    const yakiniku = parseReceiptOcrText(
      [
        "TASTYI QUICK! VALUE!",
        "YAKINIKL IKE!!",
        "Yakiniku Like Grand Indonesia",
        "Date : 27-01-2024 12:21",
        "1 COUPLE SET 300GR 269.000",
        "1 OCHA COLD 15.000",
        "1 OCHA HOT 15.000",
        "Subtotal : 299.000",
        "SC : 8.970",
        "PB1 : 30.797",
        "Grand Total : 338.767",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(yakiniku.merchant_name).toBe("Yakiniku Like");
    expect(yakiniku.service_fee).toBe(8970);
    expect(yakiniku.total_amount).toBe(338767);
    expect(reconcileReceipt(yakiniku).arithmetic_verified).toBe(true);
  });

  test("detects MYR/SGD/INR/EUR/CHF currencies and flexible international dates", () => {
    expect(parseReceiptOcrText("RESTAURANT JIAWEI\nMEDAN NIAGA SG BESI\n1 Chicken 10.00\nTOTAL 10.00\nwww.food.com.my", FALLBACK_DATE).currency).toBe("MYR");
    expect(parseReceiptOcrText("Crossings Cafe\nSingapore 187954\n1 Coffee 5.00\nTotal 5.00", FALLBACK_DATE).currency).toBe("SGD");
    expect(parseReceiptOcrText("Artisanal Studio Pvt.Ltd.\nKhan Market New Delhi\n1 Coffee 200.00\nTotal 200.00", FALLBACK_DATE).currency).toBe("INR");
    expect(parseReceiptOcrText("FACTURE\nMcDonald's\nTVA INTRA FR11420466708\n1 Burger 10.00\nTotal 10.00", FALLBACK_DATE).currency).toBe("EUR");
    expect(parseReceiptOcrText("Berghotel Grosse Scheidegg\n3818 Grindelwald\nRech. Nr. 4572 30.07.2007/13:29:17\n1 Rosti 20.00\nTotal 20.00", FALLBACK_DATE).currency).toBe("CHF");

    expect(parseReceiptOcrText("BRASAS RESTAURANT\n02-Mar-2019 12:53:48P\n1 Taco 9.97\nTotal 9.97", FALLBACK_DATE).purchase_local_date).toBe("2019-03-02");
    expect(parseReceiptOcrText("TWO BROTHERS RESTAURANT\n04Jan-2017\n1 Gyro 10.00\nTotal 10.00", FALLBACK_DATE).purchase_local_date).toBe("2017-01-04");
    expect(parseReceiptOcrText("Berghotel\n30.07.2007/13:29:17\n1 Rosti 20.00\nTotal 20.00", FALLBACK_DATE).purchase_local_date).toBe("2007-07-30");
  });

  test("uses headerCandidates for merchant scoring, skips noise headers, and enforces non-IDR plausibility", () => {
    const sabilal = parseReceiptOcrText(
      ["No.Antri", "F128", "SABILAL GRUP", "Tgl: 21 Jan 2026", "1 Ayam penyet kecil 15,000", "Grand Total 15,000"].join("\n"),
      FALLBACK_DATE,
      { headerCandidates: ["SABILAL GRUP"] },
    );
    expect(sabilal.merchant_name).toBe("SABILAL GRUP");

    const crossings = parseReceiptOcrText(
      ["cavinteo.blogspot.com", "Crossings Cafe", "1 Coffee 5.00", "Total 5.00"].join("\n"),
      FALLBACK_DATE,
    );
    expect(crossings.merchant_name).toBe("Crossings Cafe");

    const pizzaHut = parseReceiptOcrText(
      ["PIZZA HUT", "DINE_IN", "Ticket #00100", "Item Count: 3", "01 1 $FiveLU 12.49", "02 1 $FiveLU 7.69", "Subtotal 20.18", "Total 20.18"].join("\n"),
      FALLBACK_DATE,
    );
    expect(pizzaHut.items).toHaveLength(2);
    expect(pizzaHut.total_amount).toBe(20.18);

    expect(parseLocaleMoney(".17", "USD")).toBe(0.17);
    expect(parseLocaleMoney("RM 26.60", "MYR")).toBe(26.6);
    expect(enrichFoodItem("HAMB").canonical_name).toBe("hamburger");
    expect(enrichFoodItem("Double-Double").canonical_name).toBe("hamburger");

    const badUsd = verifyExtractionPlausibility({
      merchant_name: "Laurel Tavern",
      currency: "USD",
      total_amount: 90375.5,
      subtotal: 40.5,
      items: [{ raw_name: "Fries", canonical_name: "fries", category: "side", food_tags: ["fries"], quantity: 1, unit_price: 4.5, line_total: 4.5, modifiers: [], confidence: 0.8 }],
    });
    expect(badUsd.plausible).toBe(false);
    expect(badUsd.issues.some((i) => i.includes("USD total"))).toBe(true);

    // Same-day receipt with explicit date note absent stays plausible
    const sameDay = parseReceiptOcrText(
      ["Chicken Planet", "2026-12-20 12:00:00", "1 Ayam Goreng 18.000", "Total Rp 18.000"].join("\n"),
      FALLBACK_DATE,
    );
    expect(sameDay.extraction_notes).not.toContain("Date missing");
  });

  test("generateReceiptThumbnail creates WebP thumbnail without full-res PNG pipeline", async () => {
    const sampleJpg = await sharp({
      create: { width: 800, height: 1200, channels: 3, background: { r: 245, g: 245, b: 245 } },
    })
      .jpeg()
      .toBuffer();
    const thumb = await generateReceiptThumbnail(sampleJpg, "image/jpeg");
    expect(thumb).not.toBeNull();
    const meta = await sharp(thumb!).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBeLessThanOrEqual(400);
    expect(await generateReceiptThumbnail(Buffer.from("%PDF-1.4"), "application/pdf")).toBeNull();
  });

  test("regression guards: header GST/tax IDs never enter Zone 3, CORD dot-thousands, inline SC:, double Sub Total, Sederhana TL, Total Change", () => {
    const yauatcha = parseReceiptOcrText(
      [
        "YAUATCHA",
        "CHK 1867 TBL 84/1 GST 3",
        "1 Tender Branch Hibiscus 8.00",
        "1 Seafood Puff 10.80",
        "Subtotal $18.80",
        "Tax $1.50",
        "Total Due $20.30",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(yauatcha.items).toHaveLength(2);
    expect(yauatcha.tax_amount).toBe(1.5);
    expect(reconcileReceipt(yauatcha).arithmetic_verified).toBe(true);

    const bBest = parseReceiptOcrText(
      [
        "B& BEST RESTAURANT",
        "GST N0. : 001800839168",
        "PETALING JAYA, SELANGOR",
        "BIZDATE: 10/02/2017",
        "1 FISHBALL NOODLE 7.00",
        "GST 6% 0.42",
        "NET TOTAL 7.42",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(bBest.currency).toBe("MYR");
    expect(bBest.items).toHaveLength(1);
    expect(bBest.total_amount).toBe(7.42);
    expect(reconcileReceipt(bBest).arithmetic_verified).toBe(true);

    const rustom = parseReceiptOcrText(
      [
        "Rustom's",
        "New Delhi - 110017",
        "S. TAX - AAKFD4293JSD001",
        "16-05-2015 02:02 pm",
        "1x CARAMEL CUSTARD 225.00",
        "Sub Total 225.00",
        "Total Change 133.00",
        "Total 225.00",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(rustom.currency).toBe("INR");
    expect(rustom.items).toHaveLength(1);
    expect(rustom.total_amount).toBe(225);

    const cord = parseReceiptOcrText(
      [
        "Rice Organik 6.818",
        "1 1pc Chicken OR 15.909",
        "Sub Total 22,727",
        "P.Rest 10 % 2.273",
        "Total 25,000",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(cord.currency).toBe("IDR");
    expect(cord.items).toHaveLength(2);
    expect(cord.total_amount).toBe(25000);
    expect(reconcileReceipt(cord).arithmetic_verified).toBe(true);

    const pancake = parseReceiptOcrText(
      [
        "The Pancake.Co",
        "Date : 10-12-2023 14:19",
        "Chicken Katsu Curry",
        "1x @80.000 80.000",
        "Subtotal : 80.000",
        "1 items SC : 6.000",
        "PB1 : 8.600",
        "Grand Total : 94.600",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(pancake.service_fee).toBe(6000);
    expect(pancake.total_amount).toBe(94600);
    expect(reconcileReceipt(pancake).arithmetic_verified).toBe(true);

    const grandLux = parseReceiptOcrText(
      [
        "GRAND LUX CAFE",
        "04/25/15",
        "Coffee 2.95",
        "Chicken Parmesan 17.95",
        "Sub Total: 20.90",
        "Tax: 1.80",
        "Sub Total: 22.70",
        "04/25 17:42 TOTAL. : 22.70",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(grandLux.subtotal).toBe(20.9);
    expect(grandLux.total_amount).toBe(22.7);
    expect(reconcileReceipt(grandLux).arithmetic_verified).toBe(true);

    const sederhana = parseReceiptOcrText(
      [
        "RESTORAN SEDERHANA",
        "REG 26-12-2023 12:37",
        "1 SATE KETUPAT . 28,000",
        "2 NASI GORENG •60,000",
        "SUBTOTAL ·88,000",
        "TAX 10% .8,800",
        "TL 96 800",
        "CASH •96,800",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(sederhana.tax_amount).toBe(8800);
    expect(sederhana.total_amount).toBe(96800);
    expect(reconcileReceipt(sederhana).arithmetic_verified).toBe(true);

    const blend = parseReceiptOcrText(
      [
        "BLEND CAFE",
        "06-Feb-2016 8:13:49P",
        "Crab Cake & Calamari $14.00",
        "Subtotal $14.00",
        "Tax $1.12",
        "$15.12",
        "Total",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(blend.total_amount).toBe(15.12);
  });

  test("promoted reviewer patterns auto-verify bare Service, Carry Out, Surcharge, Domino's footer, TAX %, and Indomaret TOTAL BELANJA", () => {
    const yangYum = parseReceiptOcrText(
      [
        "YANG YUM GUI 97,000",
        "SOONDUBU CHIGE 1 75,000",
        "JAP CHAE 1 105,000",
        "MAKOLI 1 120,000",
        "GOCHUJANG 1 85,000",
        "BIBIMBAB",
        "Sub Total 482,000",
        "Service 33,740",
        "Tax 48,685",
        "Discount O",
        "TOTAL 564,425",
        "Card 564,425",
        "CHANGE",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(yangYum.service_fee).toBe(33740);
    expect(yangYum.tax_amount).toBe(48685);
    expect(reconcileReceipt(yangYum).arithmetic_verified).toBe(true);

    const crisfield = parseReceiptOcrText(
      [
        "Crisfield seafood",
        "12/29/2017 8:38:16 PM GUESTS 1",
        "1 Crisfield Special Platter 27.00",
        "1 Pint Bisque 11.50",
        "SUBTOTAL: 38.50",
        "Carry Out 1.93",
        "TAX: 2.31",
        "TOTAL : $42.74",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(crisfield.service_fee).toBe(1.93);
    expect(reconcileReceipt(crisfield).arithmetic_verified).toBe(true);

    const surcharge = parseReceiptOcrText(
      [
        "1660 India Street",
        "12/17/2017",
        "G1 Karma Cab Sauv 12.00",
        "PKLI Piri Piri Chicken 23.75",
        "Subtotal 35.75",
        "Tax 2.86",
        "Surcharge 3.75% SC* 1.34",
        "Total 39.95",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(surcharge.service_fee).toBe(1.34);
    expect(reconcileReceipt(surcharge).arithmetic_verified).toBe(true);

    const dominos = parseReceiptOcrText(
      [
        "DOMINO'S PIZZA",
        "Johor",
        "Date :17/04/18",
        '1 6"HT (TE) FPP-FREI 12.80',
        '1 6"HT (BP) WTUE1A-I 12.80',
        "Sub-Total 25.60",
        "Coupon Discount 21.70",
        "Grand Total 3.90",
        "Payment 5.00",
        "Change Due 01.10",
        "*6% GST Included 0.22",
        "receive a 30% off side item e-coupon",
        "1 - 3 0 0 - 8 8 3 - 3 3 3",
        "Dommal Food Services Sdn Bhd",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(dominos.currency).toBe("MYR");
    expect(dominos.discount_amount).toBe(21.7);
    expect(dominos.service_fee).toBe(0);
    expect(reconcileReceipt(dominos).arithmetic_verified).toBe(true);

    const afung = parseReceiptOcrText(
      [
        "NASI FUTIH 1 6,000 6.000",
        "BASO KLIAH 1 43.636 43.636",
        "TOTAL 49.636",
        "TAX 10.00 % 4.964 AFUNG A FUNG",
        "GRAND TOTAL 54.600",
        "TLNAI 54.600",
        "KEMBALI 0",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(afung.tax_amount).toBe(4964);
    expect(afung.total_amount).toBe(54600);
    expect(reconcileReceipt(afung).arithmetic_verified).toBe(true);

    const indomaret = parseReceiptOcrText(
      [
        "CV BARAIAT TIGA",
        "KEC PARINGIN SELATAN KAB BALANGAN, 71618",
        "12.02.26-15:59/4.1.5/FLW9-1439/AMELI/01",
        "INDOMILK SWIS CH0535 1 17400 17,400",
        "VOUCHER : (3,500)",
        "SARI ROTI TAWAR JMBO 19000 19,000",
        "UIXAL KMR MD KUAT720 1 19300 19,300",
        "VOUCHER : (4,400)",
        "NSCAFE AMERICANO 10S 13900 13.900",
        "ADEMSARI CK HR.T 320 9500 9,500",
        "VOUCHER: (2,500)",
        "TOTAL BELANJA 68,700",
        "NON TUNAI : 68,700",
        "ANDA HEMAT : 10.400",
        "PPN : DPP= 65,323 PPN= 7,839",
        "HARGA JUAL : 71,261",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(indomaret.items).toHaveLength(5);
    expect(indomaret.total_amount).toBe(68700);
    expect(indomaret.discount_amount).toBe(10400);
    expect(indomaret.tax_amount).toBe(7839);
    expect(reconcileReceipt(indomaret).arithmetic_verified).toBe(true);
  });

  test("2D Fore Coffee b36188ee filters off-paper sticker, skips fuzzy cashier, merges wrapped combo, and indents modifiers", () => {
    const box = (x1: number, x2: number, y1: number, y2: number, text: string, score: number) => ({
      box: [
        [x1, y1],
        [x2, y1],
        [x2, y2],
        [x1, y2],
      ],
      text,
      score,
    });
    const layout = reconstructSpatialLayout(
      [
        box(408, 579, 445, 469, "tah Flaza, 6", 0.67),
        box(407, 645, 463, 495, "4:1.805.2-007.000", 0.85),
        box(389, 632, 490, 522, "UET INODHEBIA TBK", 0.71),
        box(387, 513, 543, 603, "5098", 1.0),
        box(378, 549, 595, 631, "ie In Order", 0.87),
        box(684, 919, 621, 692, "59.000", 0.99),
        box(182, 512, 649, 699, "Kastr:Camsshn1ng Aini", 0.82),
        box(113, 567, 685, 733, "«anis.8 0ktobe: 2026, 14:26:22", 0.92),
        box(114, 565, 720, 770, "Order ID:#261021061006-Kk Nindy", 0.96),
        box(108, 201, 791, 840, "Order", 1.0),
        box(599, 785, 803, 847, "Total -Order: 1", 0.92),
        box(114, 539, 870, 917, "1x 1 ButterscotchS Latte &", 0.95),
        box(170, 456, 911, 954, "1 Buttercream Latte", 1.0),
        box(650, 790, 913, 956, "Rp 66.000", 0.92),
        box(210, 580, 950, 988, "RegularIced Butterscotch", 1.0),
        box(213, 428, 984, 1026, "Sea Salt Latte", 0.99),
        box(214, 566, 1023, 1062, "Regular Iced Buttercream", 0.99),
        box(214, 299, 1061, 1099, "Latte", 1.0),
        box(168, 310, 1097, 1137, "Discount :", 1.0),
        box(659, 789, 1098, 1136, "-Rp 6.600", 0.96),
        box(653, 791, 1136, 1177, "Rp 59.400", 0.97),
        box(100, 245, 1245, 1284, "Sub Total", 0.94),
        box(653, 791, 1247, 1288, "Rp 59.400", 0.94),
        box(96, 215, 1280, 1324, "PB1 10%", 0.97),
        box(666, 790, 1288, 1325, "Rp 5.400", 0.98),
        box(96, 345, 1361, 1404, "Total Peabayaran", 0.97),
        box(650, 791, 1359, 1404, "8p 59.400", 0.95),
        box(93, 360, 1402, 1443, "Hetode Penbayaran", 0.94),
        box(694, 789, 1401, 1439, "Tikton", 0.89),
        box(304, 571, 1474, 1514, "FREE WIFI", 0.96),
        box(360, 514, 1509, 1549, "FORE GUEST", 0.99),
        box(317, 557, 1546, 1584, "Pass :Foreveryone", 0.98),
        box(261, 609, 1640, 1682, "Terima.Kasih", 0.93),
        box(132, 728, 1670, 1710, "Khusus pengguna baru apl ikass Fore Coffee,", 0.89),
      ],
      1200,
      2136,
    );

    expect(layout.droppedOutlierBoxes).toBeGreaterThanOrEqual(1);
    expect(layout.lines.some((l) => l.includes("59.000"))).toBe(false);
    expect(layout.heroAmounts.some((h) => h.amountRaw.includes("59.000"))).toBe(false);

    const parsed = parseReceiptOcrText(layout.reconstructedText, FALLBACK_DATE, {
      heroAmounts: layout.heroAmounts.map((h) => h.amountRaw),
      headerCandidates: layout.headerCandidates,
      meanOcrConfidence: layout.meanConfidence,
      spatialRows: layout.structuredRows,
      medianHeight: layout.medianHeight,
      paperXMin: layout.paperXMin,
      paperXMax: layout.paperXMax,
    });

    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]?.raw_name).toContain("Butterscotch");
    expect(parsed.items[0]?.raw_name).toContain("Buttercream Latte");
    expect(parsed.items[0]?.line_total).toBe(66000);
    expect(parsed.items[0]?.modifiers).toHaveLength(2);
    expect(parsed.items[0]?.modifiers[0]).toContain("Butterscotch");
    expect(parsed.items[0]?.modifiers[1]).toContain("Buttercream");
    expect(parsed.purchase_local_date).toBe("2026-10-08");
    expect(parsed.subtotal).toBe(59400);
    expect(parsed.discount_amount).toBe(6600);
    expect(parsed.tax_amount).toBe(5400);
    expect(parsed.total_amount).toBe(59400);
    expect(parsed.payment_method).toBe("TikTok");
    expect(reconcileReceipt(parsed, new Date("2026-12-20T12:00:00+07:00")).arithmetic_verified).toBe(true);
  });

  test("2D KFC Banda Aceh 496e4e93 skips divider text, classifies Sub Tutai as subtotal, and balances math", () => {
    const box = (x1: number, x2: number, y1: number, y2: number, text: string, score: number) => ({
      box: [
        [x1, y1],
        [x2, y1],
        [x2, y2],
        [x1, y2],
      ],
      text,
      score,
    });
    const layout = reconstructSpatialLayout(
      [
        box(449, 636, 409, 448, "Banda Aceh", 1.0),
        box(358, 708, 423, 493, "J1. Nyak Ans No. 20", 0.99),
        box(502, 583, 481, 516, "Aceh", 1.0),
        box(396, 513, 512, 552, "Telp.", 1.0),
        box(493, 691, 498, 555, "0651-26696", 1.0),
        box(166, 295, 571, 620, "EAT IN", 1.0),
        box(785, 909, 640, 689, "40,909", 1.0),
        box(254, 514, 657, 705, "K SPR STAR HC", 0.99),
        box(786, 915, 680, 736, "10,000", 1.0),
        box(251, 497, 698, 746, "2 TU FFries", 0.99),
        box(249, 515, 742, 788, "KSS TRIPLE HC", 1.0),
        box(788, 919, 726, 781, "60,909", 1.0),
        box(137, 415, 823, 868, "Item yg tidak", 1.0),
        box(228, 492, 906, 959, "CD NOAH WKHL", 0.97),
        box(809, 946, 905, 956, "35,000", 1.0),
        box(224, 513, 954, 1004, "CD ARI L WKHL", 1.0),
        box(813, 952, 952, 1006, "35,000", 1.0),
        box(810, 967, 1051, 1111, "181,818", 1.0),
        box(461, 661, 1068, 1106, "Sub Tutai", 0.73),
        box(409, 672, 1105, 1166, "P.Rest 10 %", 0.96),
        box(827, 976, 1103, 1166, "11,182", 1.0),
        box(812, 1004, 1207, 1328, "193,000", 0.99),
        box(549, 674, 1266, 1326, "Total", 1.0),
        box(571, 680, 1320, 1378, "Cash", 1.0),
        box(823, 1005, 1307, 1377, "200,000", 1.0),
        box(882, 1024, 1429, 1500, "7,000", 1.0),
        box(499, 682, 1438, 1508, "Kembali", 1.0),
      ],
      1200,
      1600,
    );

    const parsed = parseReceiptOcrText(layout.reconstructedText, FALLBACK_DATE, {
      heroAmounts: layout.heroAmounts.map((h) => h.amountRaw),
      headerCandidates: layout.headerCandidates,
      meanOcrConfidence: layout.meanConfidence,
      spatialRows: layout.structuredRows,
      medianHeight: layout.medianHeight,
      paperXMin: layout.paperXMin,
      paperXMax: layout.paperXMax,
    });

    expect(parsed.items).toHaveLength(5);
    expect(parsed.items.some((i) => /sub\s*tutai/i.test(i.raw_name))).toBe(false);
    expect(parsed.items.some((i) => /item\s+yg\s+tidak/i.test(i.raw_name))).toBe(false);
    expect(parsed.subtotal).toBe(181818);
    expect(parsed.tax_amount).toBe(11182);
    expect(parsed.total_amount).toBe(193000);
    expect(reconcileReceipt(parsed, new Date("2026-12-20T12:00:00+07:00")).arithmetic_verified).toBe(true);
  });

  test("accounting solver reclassifies running-sum subtotal and only prunes suspect outliers", () => {
    const running = reclassifyRunningSumSubtotal(
      [
        { raw_name: "Item A", canonical_name: "item a", category: "other", food_tags: [], quantity: 1, unit_price: 20000, line_total: 20000, modifiers: [], confidence: 0.9 },
        { raw_name: "Item B", canonical_name: "item b", category: "other", food_tags: [], quantity: 1, unit_price: 30000, line_total: 30000, modifiers: [], confidence: 0.9 },
        { raw_name: "Svb Ttl", canonical_name: "svb ttl", category: "other", food_tags: [], quantity: 1, unit_price: 50000, line_total: 50000, modifiers: [], confidence: 0.7 },
      ],
      [
        { lineIndex: 1, leftX: 120, aboveItemAnchor: false, hasColonLabel: false },
        { lineIndex: 2, leftX: 120, aboveItemAnchor: false, hasColonLabel: false },
        { lineIndex: 3, leftX: 460, aboveItemAnchor: false, hasColonLabel: false },
      ],
      "IDR",
      40,
    );
    expect(running.reclassified).toBe(true);
    expect(running.subtotalAmount).toBe(50000);
    expect(running.remainingItems).toHaveLength(2);

    const now = new Date("2026-12-20T12:00:00+07:00");
    // Prunes suspect metadata outlier that resolves math
    const withOutlier = pruneAccountingOutlierItems(
      {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Fore Coffee",
        platform: "pos_thermal",
        order_reference: null,
        purchase_local_date: "2026-10-08",
        purchase_local_time: "14:26:22",
        currency: "IDR",
        subtotal: 59400,
        discount_amount: 6600,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 5400,
        tax_inclusive: true,
        tip_amount: 0,
        total_amount: 59400,
        payment_method: "TikTok",
        items: [
          { raw_name: "Kastr: Aini", canonical_name: "kastr aini", category: "other", food_tags: [], quantity: 1, unit_price: 59000, line_total: 59000, modifiers: [], confidence: 0.8 },
          { raw_name: "Buttercream Latte", canonical_name: "coffee", category: "beverage", food_tags: ["coffee"], quantity: 1, unit_price: 66000, line_total: 66000, modifiers: [], confidence: 0.9 },
        ],
        overall_confidence: 0.88,
        extraction_notes: null,
      },
      [
        { lineIndex: 0, leftX: 180, aboveItemAnchor: true, hasColonLabel: true },
        { lineIndex: 5, leftX: 114, aboveItemAnchor: false, hasColonLabel: false },
      ],
      now,
      "Asia/Jakarta",
    );
    expect(withOutlier.items).toHaveLength(1);
    expect(withOutlier.items[0]?.raw_name).toBe("Buttercream Latte");
    expect(withOutlier.pruned).toHaveLength(1);

    // Refuses to prune a genuine recognized food item even if removing it would balance math
    const protectedFood = pruneAccountingOutlierItems(
      {
        is_food_receipt: true,
        rejection_reason: null,
        merchant_name: "Cafe",
        platform: "pos_thermal",
        order_reference: null,
        purchase_local_date: "2026-10-08",
        purchase_local_time: "12:00:00",
        currency: "IDR",
        subtotal: 50000,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tax_inclusive: false,
        tip_amount: 0,
        total_amount: 50000,
        payment_method: "QRIS",
        items: [
          { raw_name: "Nasi Goreng", canonical_name: "fried rice", category: "entree", food_tags: ["rice"], quantity: 1, unit_price: 25000, line_total: 25000, modifiers: [], confidence: 0.9 },
          { raw_name: "Es Kopi Latte", canonical_name: "coffee", category: "beverage", food_tags: ["coffee"], quantity: 1, unit_price: 50000, line_total: 50000, modifiers: [], confidence: 0.9 },
        ],
        overall_confidence: 0.9,
        extraction_notes: null,
      },
      [
        { lineIndex: 2, leftX: 110, aboveItemAnchor: false, hasColonLabel: false },
        { lineIndex: 3, leftX: 110, aboveItemAnchor: false, hasColonLabel: false },
      ],
      now,
      "Asia/Jakarta",
    );
    expect(protectedFood.items).toHaveLength(2);
    expect(protectedFood.pruned).toHaveLength(0);
  });

  test("regression: height-mismatch guard keeps small body digits on row, and +modifier does not swallow next 2-line POS item", () => {
    const box = (x1: number, x2: number, y1: number, y2: number, text: string, score: number) => ({
      box: [
        [x1, y1],
        [x2, y1],
        [x2, y2],
        [x1, y2],
      ],
      text,
      score,
    });
    const layout = reconstructSpatialLayout(
      [
        box(352, 1000, 100, 160, "ZAl. Milk Choco Egg Avenger60gr", 0.99),
        box(529, 550, 194, 221, "1", 0.98),
        box(701, 1276, 177, 239, "53,636.00 53,636.00", 0.99),
        box(386, 1279, 300, 360, "TOTAL 53,636.00", 0.99),
      ],
      1800,
      800,
    );
    expect(layout.lines).toContain("1 53,636.00 53,636.00");

    const moka = parseReceiptOcrText(
      [
        "Susu Susi",
        "16 Apr 2024 14:41",
        "Indomie Biasa",
        "1x @11.000 11.000",
        "+GORENG",
        "00 0",
        "Nast Goreng",
        "2x 06.000 12.000",
        "Subtotal Rp 23.000",
        "Total Rp 23.000",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(moka.items).toHaveLength(2);
    expect(moka.items[0]?.line_total).toBe(11000);
    expect(moka.items[0]?.modifiers).toContain("GORENG");
    expect(moka.items[1]?.raw_name).toBe("Nast Goreng");
    expect(moka.items[1]?.line_total).toBe(12000);
    expect(reconcileReceipt(moka, new Date("2026-12-20T12:00:00+07:00")).arithmetic_verified).toBe(true);
  });

  test("merchant hygiene rejects UI headers, addresses, tables, phones, and tender labels; merges bare venue nouns; detects platform", () => {
    const bkCanceled = parseReceiptOcrText(
      [
        ".XL 20.01 85%",
        "ORDER GW3ELWZ9",
        "Order Canceled",
        "DELIVER TO",
        "Yello Hotel Harmoni",
        "Petojo Utara, Jalan Hayam Wuruk, Jakarta,",
        "Indonesia, 10130",
        "Yello Hotel Harmoni",
        "Chicken Burger × 1 Rp. 10.000",
        "Cheesy Fries × 1 Rp. 7.273",
        "MINERAL WATER × 2 Rp. 16.364",
        "Paket Kemenangan 4 × 1 Rp. 47.727",
        "Subtotal 81.364",
        "Delivery Fee 0",
        "PPN 10% 8.136",
        "TOTAL Rp. 89.500",
      ].join("\n"),
      FALLBACK_DATE,
      { isDigitalScreenshot: true },
    );
    expect(bkCanceled.merchant_name).toBe("");
    expect(bkCanceled.platform).toBe("merchant_app");
    expect(bkCanceled.items).toHaveLength(4);
    expect(bkCanceled.items.find((i) => /mineral/i.test(i.raw_name))?.quantity).toBe(2);
    expect(bkCanceled.subtotal).toBe(81364);
    expect(bkCanceled.tax_amount).toBe(8136);
    expect(bkCanceled.total_amount).toBe(89500);
    const bkRecon = reconcileReceipt(bkCanceled, new Date("2026-12-20T12:00:00+07:00"));
    expect(bkRecon.arithmetic_verified).toBe(true);
    expect(bkRecon.recommended_status).toBe("needs_review");

    expect(
      parseReceiptOcrText(
        ["J1. Nyak Ans No. 20", "Banda Aceh", "1 Ayam Goreng 25.000", "Total 25.000"].join("\n"),
        FALLBACK_DATE,
      ).merchant_name,
    ).toBe("");

    expect(
      parseReceiptOcrText(
        ["1660 India Street", "Server: Jake 12/17/2017", "1 Chicken 20.00", "Total 20.00"].join("\n"),
        FALLBACK_DATE,
      ).merchant_name,
    ).toBe("");

    expect(
      parseReceiptOcrText(
        ["0193 Table 54 #Party 2", "1 Steak 46.00", "Total 46.00"].join("\n"),
        FALLBACK_DATE,
      ).merchant_name,
    ).toBe("");

    expect(
      parseReceiptOcrText(
        ["NASI PUTIH 1 6.000 6.000", "TOTAL 6.000", "TUNAI 6.000", "KEMBALI 0"].join("\n"),
        FALLBACK_DATE,
      ).merchant_name,
    ).toBe("");

    expect(
      parseReceiptOcrText(
        ["9.25 47", "Rincian Pesananmu", "walleerorajawallee – (+62) 852-6368-7576", "SHOPEEFOOD", "1 x Omelet Mie Rp25.000", "Paid Rp25.000"].join("\n"),
        FALLBACK_DATE,
        { isDigitalScreenshot: true },
      ).merchant_name,
    ).toBe("");

    const crisfield = parseReceiptOcrText(
      ["Crisfield seafood", "Restaurant", "8012 Georgia Ave.", "1 Crab Platter 27.00", "Total 27.00"].join("\n"),
      FALLBACK_DATE,
    );
    expect(crisfield.merchant_name).toBe("Crisfield seafood Restaurant");

    const kkApp = parseReceiptOcrText(
      ["16.57 LTE 70", "Pickup", "KOPI KENANGAN", "Pesanan Total 1 items", "1 x KrunChi Strike", "Total Pesanan Rp 38.000", "Kenangan Points - Rp 1.454", "GoPay Rp 36.546"].join("\n"),
      FALLBACK_DATE,
      { isDigitalScreenshot: true },
    );
    expect(kkApp.merchant_name).toBe("Kopi Kenangan");
    expect(kkApp.platform).toBe("merchant_app");

    const shopeePayVoucher = parseReceiptOcrText(
      [
        "9:45 YE 56",
        "Rincian Pesanan",
        "Rp McDonald's Voucher Deals 100.000 Rp85.000",
        "x 1",
        "Tukarkan",
        "Informasi Pembayaran",
        "Total Pembayaran Rp85.000",
        "Metode Pembayaran",
        "ShopeePay",
        "Beli Lagi",
      ].join("\n"),
      FALLBACK_DATE,
      { isDigitalScreenshot: true },
    );
    expect(shopeePayVoucher.merchant_name).toBe("McDonald's");
    expect(shopeePayVoucher.platform).toBe("ewallet");

    const thermalGoPay = parseReceiptOcrText(
      ["Kopi Tuku", "12 Des 2026", "1 Es Kopi Susu Tetangga 20.000", "Total 20.000", "GoPay 20.000"].join("\n"),
      FALLBACK_DATE,
      { isDigitalScreenshot: false },
    );
    expect(thermalGoPay.platform).toBe("pos_thermal");

    const whitespacePatch = VerificationPatchSchema.safeParse({
      merchant_name: "   ",
      platform: "merchant_app",
      purchase_local_date: "2026-12-20",
      currency: "IDR",
      subtotal: 10000,
      total_amount: 10000,
      items: [
        {
          raw_name: "Chicken Burger",
          canonical_name: "hamburger",
          category: "entree",
          food_tags: ["burger"],
          quantity: 1,
          unit_price: 10000,
          line_total: 10000,
          modifiers: [],
          confidence: 1,
        },
      ],
    });
    expect(whitespacePatch.success).toBe(false);
  });

  test("supports only IDR and USD, soft-rejecting foreign currencies in reconcileReceipt and VerificationPatchSchema", () => {
    expect(isSupportedCurrency("IDR")).toBe(true);
    expect(isSupportedCurrency("usd")).toBe(true);
    expect(isSupportedCurrency("MYR")).toBe(false);
    expect(isSupportedCurrency("SGD")).toBe(false);
    expect(isSupportedCurrency("EUR")).toBe(false);
    expect(isSupportedCurrency("CAD")).toBe(false);
    expect(isSupportedCurrency("")).toBe(false);

    const myrBalanced = reconcileReceipt(
      {
        merchant_name: "Nando's Malaysia",
        purchase_local_date: "2026-12-19",
        currency: "MYR",
        subtotal: 50,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tax_inclusive: false,
        tip_amount: 0,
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
        overall_confidence: 0.95,
      },
      new Date("2026-12-20T12:00:00+07:00"),
    );
    expect(myrBalanced.arithmetic_verified).toBe(true);
    expect(myrBalanced.recommended_status).toBe("needs_review");
    expect(myrBalanced.issues.some((i) => i.includes("Unsupported currency (MYR)"))).toBe(true);

    const basePatch = {
      merchant_name: "Cafe",
      platform: "pos_thermal" as const,
      purchase_local_date: "2026-12-20",
      subtotal: 10,
      total_amount: 10,
      items: [
        {
          raw_name: "Coffee",
          canonical_name: "coffee",
          category: "beverage" as const,
          food_tags: ["coffee"],
          quantity: 1,
          unit_price: 10,
          line_total: 10,
          modifiers: [],
          confidence: 1,
        },
      ],
    };
    expect(VerificationPatchSchema.safeParse({ ...basePatch, currency: "idr" }).data?.currency).toBe("IDR");
    expect(VerificationPatchSchema.safeParse({ ...basePatch, currency: "USD" }).success).toBe(true);
    const myrPatch = VerificationPatchSchema.safeParse({ ...basePatch, currency: "MYR" });
    expect(myrPatch.success).toBe(false);
    if (!myrPatch.success) {
      expect(myrPatch.error.issues[0]?.message).toBe("Only IDR and USD are supported right now.");
    }
    expect(VerificationPatchSchema.safeParse({ ...basePatch, currency: "EUR" }).success).toBe(false);
  });

  test("allows blank merchant_name only when merchant_unknown is true and normalizes it to empty string", () => {
    const base = {
      platform: "pos_thermal" as const,
      purchase_local_date: "2026-12-20",
      currency: "IDR",
      subtotal: 25000,
      total_amount: 25000,
      items: [
        {
          raw_name: "Nasi Goreng",
          canonical_name: "fried rice",
          category: "entree" as const,
          food_tags: ["rice"],
          quantity: 1,
          unit_price: 25000,
          line_total: 25000,
          modifiers: [],
          confidence: 1,
        },
      ],
    };

    const allowedBlank = VerificationPatchSchema.safeParse({ ...base, merchant_name: "", merchant_unknown: true });
    expect(allowedBlank.success).toBe(true);
    expect(allowedBlank.data?.merchant_name).toBe("");
    expect(allowedBlank.data?.merchant_unknown).toBe(true);

    const normalizedOld = VerificationPatchSchema.safeParse({
      ...base,
      merchant_name: "Old Name",
      merchant_unknown: true,
    });
    expect(normalizedOld.success).toBe(true);
    expect(normalizedOld.data?.merchant_name).toBe("");

    const rejectedFalse = VerificationPatchSchema.safeParse({
      ...base,
      merchant_name: "   ",
      merchant_unknown: false,
    });
    expect(rejectedFalse.success).toBe(false);

    const rejectedOmitted = VerificationPatchSchema.safeParse({
      ...base,
      merchant_name: "",
    });
    expect(rejectedOmitted.success).toBe(false);
  });

  test("de-interleaves 2-column GrabFood email receipts, deduplicates overlap stutters, parses glued promo minus, and handles TOTAL (INCL. TAX)", () => {
    const mkBox = (x1: number, y1: number, x2: number, y2: number, text: string, score = 0.99) => ({
      box: [
        [x1, y1],
        [x2, y1],
        [x2, y2],
        [x1, y2],
      ],
      text,
      score,
    });

    // Synthetic anonymized 2-column GrabFood receipt covering overlap stutter, glued discount, postal code tail, and TOTAL (INCL. TAX)
    const boxes = [
      mkBox(86, 22, 262, 105, "qUJ9", 0.78),
      mkBox(95, 322, 765, 362, "Selamat menikmati makanan Anda!", 0.99),
      mkBox(93, 402, 178, 434, "TOTAL", 1.0),
      mkBox(539, 401, 662, 435, "TANGGAL", 1.0),
      mkBox(690, 402, 788, 434, "WAKTU", 1.0),
      mkBox(91, 443, 348, 507, "Rp 60375", 1.0),
      mkBox(538, 441, 728, 478, "16 Dec 26 1", 0.98),
      mkBox(708, 441, 920, 478, "11:04 +0700", 0.99),
      mkBox(93, 580, 299, 616, "Detail Pesanan", 0.99),
      mkBox(545, 579, 743, 619, "Detail Tagihan", 1.0),
      mkBox(93, 647, 255, 673, "Jenis Kendaraan:", 1.0),
      mkBox(573, 664, 776, 695, "Detail Pembayaran:", 1.0),
      mkBox(93, 681, 215, 711, "GrabFood", 1.0),
      mkBox(575, 701, 757, 731, "Visa : Rp 60375", 1.0),
      mkBox(93, 729, 347, 759, "Diterbitkan oleh Pengemudi", 1.0),
      mkBox(94, 763, 234, 798, "Driver Contoh", 1.0),
      mkBox(574, 760, 776, 794, "Detail Pembayaran:", 1.0),
      mkBox(934, 760, 1023, 794, "Jumlah:", 1.0),
      mkBox(94, 811, 251, 835, "Diterbitkan untuk", 1.0),
      mkBox(93, 840, 320, 869, "Budi Santoso", 1.0),
      mkBox(577, 832, 607, 857, "1x", 1.0),
      mkBox(617, 829, 710, 861, "Original", 1.0),
      mkBox(935, 827, 1042, 860, "Rp 33750", 1.0),
      mkBox(576, 868, 608, 894, "1x", 1.0),
      mkBox(618, 866, 760, 896, "Lava Cheese", 1.0),
      mkBox(936, 865, 1041, 898, "Rp 37500", 1.0),
      mkBox(94, 891, 205, 914, "Pesanan ID", 1.0),
      mkBox(577, 908, 608, 934, "1x", 1.0),
      mkBox(618, 907, 678, 936, "Oreo", 1.0),
      mkBox(936, 905, 1042, 939, "Rp 37500", 1.0),
      mkBox(94, 925, 358, 952, "A-A7SYNTH0001", 1.0),
      mkBox(94, 978, 226, 1002, "Pesanan Dari:", 1.0),
      mkBox(575, 985, 665, 1012, "Subtotal", 1.0),
      mkBox(937, 981, 1053, 1015, "Rp 108750", 1.0),
      mkBox(94, 1011, 188, 1042, "Cheezy", 1.0),
      mkBox(172, 1012, 502, 1042, "y Coin - Scientia", 0.98),
      mkBox(573, 1020, 757, 1055, "Biaya Pengiriman", 1.0),
      mkBox(937, 1022, 1042, 1053, "Rp 14000", 1.0),
      mkBox(93, 1049, 455, 1082, "Jl. Contoh No. 1, Kelapa", 1.0),
      mkBox(574, 1060, 789, 1093, "Rp10.000 off delivery", 0.98),
      mkBox(915, 1062, 1042, 1092, "- Rp 10000", 0.99),
      mkBox(93, 1127, 250, 1159, "DUA, 15810", 1.0),
      mkBox(574, 1099, 1043, 1129, "MANTAPDISKONPRRHIGH134LZS- Rp 54375", 1.0),
      mkBox(575, 1138, 762, 1170, "Biaya Pemesanan", 0.99),
      mkBox(935, 1135, 1030, 1173, "Rp 2000", 0.99),
      mkBox(95, 1180, 284, 1207, "Lokasi Pengantaran:", 0.99),
      mkBox(93, 1215, 162, 1244, "Work", 1.0),
      mkBox(684, 1222, 907, 1258, "TOTAL (INCL. TAX)", 1.0),
      mkBox(936, 1221, 1053, 1258, "Rp 60375", 1.0),
    ];

    const layout = reconstructSpatialLayout(boxes, 1199, 1384);
    expect(layout.reconstructedText).toContain("Cheezy Coin - Scientia");
    expect(layout.reconstructedText).toContain("16 Dec 26 11:04 +0700");
    expect(layout.reconstructedText).not.toContain("Pesanan Dari: 1x");

    const ext = parseReceiptOcrText(layout.reconstructedText, FALLBACK_DATE, {
      heroAmounts: layout.heroAmounts.map((h) => h.amountRaw),
      headerCandidates: layout.headerCandidates,
      meanOcrConfidence: layout.meanConfidence,
      spatialRows: layout.structuredRows,
      medianHeight: layout.medianHeight,
      paperXMin: layout.paperXMin,
      paperXMax: layout.paperXMax,
      isDigitalScreenshot: true,
    });
    expect(ext.merchant_name).toBe("Cheezy Coin - Scientia");
    expect(ext.order_reference).toBe("A-A7SYNTH0001");
    expect(ext.purchase_local_date).toBe("2026-12-16");
    expect(ext.purchase_local_time).toBe("11:04:00");
    expect(ext.discount_amount).toBe(64375);
    expect(ext.tax_amount).toBe(0);
    expect(ext.tax_inclusive).toBe(true);
    expect(ext.total_amount).toBe(60375);
    expect(ext.items.map((i) => i.raw_name)).toEqual(["Original", "Lava Cheese", "Oreo"]);
    expect(reconcileReceipt(ext).arithmetic_verified).toBe(true);

    // Wrapped item + standalone Rp price + non-indented continuation + Pajak Rp 4200
    const wrapped = parseReceiptOcrText(
      [
        "GrabFood",
        "Pesanan Dari:",
        "Warung Contoh (Nasi Uduk & Nasi",
        "Sayur) - Bojong",
        "Jl. Contoh No. 2",
        "1x Nasi Uduk Medan + Ayam",
        "Rp 46200",
        "Goreng",
        "Subtotal Rp 46200",
        "Pajak Rp 4200",
        "Biaya Pengiriman Rp 4000",
        "Rp10.000 off delivery - Rp 4000",
        "PASTIDISKONSN - Rp 11550",
        "Biaya Pemesanan Rp 2000",
        "TOTAL (INCL. TAX) Rp 36650",
      ].join("\n"),
      FALLBACK_DATE,
    );
    expect(wrapped.merchant_name).toBe("Warung Contoh (Nasi Uduk & Nasi Sayur) - Bojong");
    expect(wrapped.tax_amount).toBe(4200);
    expect(wrapped.tax_inclusive).toBe(true);
    expect(wrapped.items).toHaveLength(1);
    expect(wrapped.items[0]?.raw_name).toBe("Nasi Uduk Medan + Ayam Goreng");
    expect(wrapped.items[0]?.line_total).toBe(46200);
    expect(reconcileReceipt(wrapped).arithmetic_verified).toBe(true);
  });
});
