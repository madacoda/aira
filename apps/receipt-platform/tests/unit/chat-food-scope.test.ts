import { describe, expect, test } from "bun:test";
import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { runLocalToolOrchestrator } from "../../src/lib/ai/local-agent";
import { foodScopeNote } from "../../src/lib/ai/local/presenter";
import { buildSystemPrompt } from "../../src/lib/ai/system-prompt";
import { buildReceiptTools } from "../../src/lib/ai/tools";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import type {
  ClockPort,
  CurrencySpendingSummary,
  FoodCategory,
  FoodPurchaseMatch,
  FoodSearchResult,
  MealPeriod,
  ReceiptListFilter,
  ReceiptPlatform,
  ReceiptQueryPort,
  ReceiptRecord,
  ReceiptStatus,
  ReceiptWithItems,
  SpendingBreakdownRow,
  SpendingInsightsResult,
  SpendingSummaryResult,
} from "../../src/lib/ports";

// Critical chat food-scope eval suite (todo-ai-optimization.md §4 C01–C13, P3.2 >= 60 EN/ID exact-number checks).
const FIXED_NOW = new Date("2026-12-20T12:00:00+07:00");
const TZ = "Asia/Jakarta";
const USER_ID = "scope-user";
const clock: ClockPort = { now: () => FIXED_NOW };
const embedder = new LocalSemanticEmbedder();

interface FixtureSeed {
  id: string;
  merchant_name: string;
  platform: ReceiptPlatform;
  purchase_local_date: string;
  purchase_local_time: string | null;
  currency: "IDR" | "USD";
  subtotal: number;
  tax_amount: number;
  total_amount: number;
  non_food_amount: number;
  status: ReceiptStatus;
  food_evidence: "food" | "unsure" | "not_food";
  doc_type: string;
  meal_period: MealPeriod;
  items: Array<{ raw_name: string; canonical_name: string; category: FoodCategory; food_tags: string[]; line_total: number }>;
}

const BASE_FIXTURE: FixtureSeed[] = [
  {
    id: "70000000-0000-4000-8000-000000000001",
    merchant_name: "Bebek Surga",
    platform: "gofood",
    purchase_local_date: "2026-12-15",
    purchase_local_time: "18:30:00",
    currency: "IDR",
    subtotal: 42500,
    tax_amount: 0,
    total_amount: 42500,
    non_food_amount: 0,
    status: "verified",
    food_evidence: "food",
    doc_type: "food_receipt",
    meal_period: "dinner",
    items: [{ raw_name: "Leher Bebek", canonical_name: "duck", category: "entree", food_tags: ["duck", "bebek"], line_total: 42500 }],
  },
  {
    id: "70000000-0000-4000-8000-000000000002",
    merchant_name: "Indomaret",
    platform: "pos_thermal",
    purchase_local_date: "2026-12-16",
    purchase_local_time: "14:15:00",
    currency: "IDR",
    subtotal: 24500,
    tax_amount: 0,
    total_amount: 24500,
    non_food_amount: 17500,
    status: "verified",
    food_evidence: "food",
    doc_type: "grocery_mixed",
    meal_period: "lunch",
    items: [
      { raw_name: "Indomie Goreng", canonical_name: "noodles", category: "entree", food_tags: ["noodles", "mie", "indomie"], line_total: 7000 },
      { raw_name: "Sabun Lifebuoy", canonical_name: "sabun lifebuoy", category: "non_food", food_tags: [], line_total: 5500 },
      { raw_name: "Pasta Gigi Pepsodent", canonical_name: "pasta gigi", category: "non_food", food_tags: [], line_total: 12000 },
    ],
  },
  {
    id: "70000000-0000-4000-8000-000000000003",
    merchant_name: "Bu Tini",
    platform: "pos_thermal",
    purchase_local_date: "2026-12-17",
    purchase_local_time: "12:10:00",
    currency: "IDR",
    subtotal: 30000,
    tax_amount: 0,
    total_amount: 30000,
    non_food_amount: 0,
    status: "verified",
    food_evidence: "unsure",
    doc_type: "unknown",
    meal_period: "lunch",
    items: [{ raw_name: "Gudeg Komplit", canonical_name: "gudeg komplit", category: "other", food_tags: ["gudeg"], line_total: 30000 }],
  },
  {
    id: "70000000-0000-4000-8000-000000000004",
    merchant_name: "BENGKEL SUMBER LANCAR",
    platform: "other",
    purchase_local_date: "2026-12-18",
    purchase_local_time: "09:00:00",
    currency: "IDR",
    subtotal: 5700000,
    tax_amount: 0,
    total_amount: 5700000,
    non_food_amount: 5700000,
    status: "verified",
    food_evidence: "not_food",
    doc_type: "automotive",
    meal_period: "breakfast",
    items: [
      { raw_name: "Bumper Depan", canonical_name: "bumper depan", category: "non_food", food_tags: [], line_total: 4005000 },
      { raw_name: "Grille Radiator", canonical_name: "grille radiator", category: "non_food", food_tags: [], line_total: 1695000 },
    ],
  },
  {
    id: "70000000-0000-4000-8000-000000000005",
    merchant_name: "Burger King",
    platform: "grabfood",
    purchase_local_date: "2026-12-09",
    purchase_local_time: "19:20:00",
    currency: "IDR",
    subtotal: 50000,
    tax_amount: 0,
    total_amount: 50000,
    non_food_amount: 0,
    status: "verified",
    food_evidence: "food",
    doc_type: "food_receipt",
    meal_period: "dinner",
    items: [{ raw_name: "Whopper Jr.", canonical_name: "hamburger", category: "entree", food_tags: ["hamburger", "burger"], line_total: 50000 }],
  },
  {
    id: "70000000-0000-4000-8000-000000000006",
    merchant_name: "Five Guys",
    platform: "pos_thermal",
    purchase_local_date: "2026-12-10",
    purchase_local_time: "12:30:00",
    currency: "USD",
    subtotal: 20,
    tax_amount: 2,
    total_amount: 22,
    non_food_amount: 0,
    status: "verified",
    food_evidence: "food",
    doc_type: "food_receipt",
    meal_period: "lunch",
    items: [{ raw_name: "Bacon Cheeseburger", canonical_name: "hamburger", category: "entree", food_tags: ["hamburger", "burger"], line_total: 20 }],
  },
  {
    id: "70000000-0000-4000-8000-000000000007",
    merchant_name: "Kopi Kenangan",
    platform: "merchant_app",
    purchase_local_date: "2026-11-18",
    purchase_local_time: "10:00:00",
    currency: "IDR",
    subtotal: 25000,
    tax_amount: 0,
    total_amount: 25000,
    non_food_amount: 0,
    status: "verified",
    food_evidence: "food",
    doc_type: "food_receipt",
    meal_period: "breakfast",
    items: [{ raw_name: "Kopi Kenangan Mantan", canonical_name: "coffee", category: "beverage", food_tags: ["coffee", "kopi", "latte"], line_total: 25000 }],
  },
  {
    id: "70000000-0000-4000-8000-000000000008",
    merchant_name: "HOTEL ARYADUTA",
    platform: "other",
    purchase_local_date: "2026-12-19",
    purchase_local_time: "08:00:00",
    currency: "IDR",
    subtotal: 1350000,
    tax_amount: 0,
    total_amount: 1350000,
    non_food_amount: 1200000,
    status: "needs_review",
    food_evidence: "unsure",
    doc_type: "hotel",
    meal_period: "breakfast",
    items: [
      { raw_name: "Room Charge 1 night", canonical_name: "room charge", category: "non_food", food_tags: [], line_total: 1200000 },
      { raw_name: "Breakfast Buffet", canonical_name: "breakfast buffet", category: "entree", food_tags: ["breakfast"], line_total: 150000 },
    ],
  },
];

function hydrate(seeds: readonly FixtureSeed[]): ReceiptWithItems[] {
  return seeds.map((s) => {
    const rec: ReceiptRecord = {
      id: s.id,
      user_id: USER_ID,
      merchant_name: s.merchant_name,
      merchant_normalized: s.merchant_name.toLowerCase(),
      platform: s.platform,
      order_reference: null,
      purchase_local_date: s.purchase_local_date,
      purchase_local_time: s.purchase_local_time,
      purchased_at: null,
      receipt_timezone: TZ,
      currency: s.currency,
      subtotal: s.subtotal,
      discount_amount: 0,
      delivery_fee: 0,
      service_fee: 0,
      tax_amount: s.tax_amount,
      tip_amount: 0,
      total_amount: s.total_amount,
      payment_method: "QRIS",
      file_object_key: `receipts/${s.id}.jpg`,
      thumbnail_key: null,
      file_mime_type: "image/jpeg",
      file_size_bytes: 1000,
      file_sha256: s.id.replaceAll("-", "").padEnd(64, "0"),
      cv_provider: "rapid_ocr",
      cv_model: "test",
      confidence_score: 0.96,
      arithmetic_verified: s.status === "verified",
      edited_by_user: false,
      verified_at: s.status === "verified" ? `${s.purchase_local_date}T12:00:00Z` : null,
      status: s.status,
      failure_reason: null,
      raw_extraction_json: null,
      extraction_notes: null,
      food_evidence: s.food_evidence,
      doc_type: s.doc_type,
      non_food_amount: s.non_food_amount,
      created_at: `${s.purchase_local_date}T12:00:00Z`,
      updated_at: `${s.purchase_local_date}T12:00:00Z`,
    };
    return {
      ...rec,
      items: s.items.map((it, i) => ({
        id: `${s.id.slice(0, 34)}${String(i).padStart(2, "0")}`,
        receipt_id: s.id,
        user_id: USER_ID,
        purchase_local_date: s.purchase_local_date,
        raw_name: it.raw_name,
        canonical_name: it.canonical_name,
        category: it.category,
        food_tags: it.food_tags,
        quantity: 1,
        unit_price: it.line_total,
        line_total: it.line_total,
        modifiers: [],
        confidence: 0.95,
        search_text: [it.raw_name, it.canonical_name, ...it.food_tags].join(" "),
        embedding_model: embedder.modelName,
        created_at: `${s.purchase_local_date}T12:00:00Z`,
      })),
      insight: {
        id: s.id,
        receipt_id: s.id,
        meal_period: s.meal_period,
        fee_to_food_ratio: 0,
        discount_savings_pct: 0,
        category_breakdown: {},
        is_spend_anomaly: false,
        anomaly_score: 0,
        summary_text: `${s.merchant_name} ${s.currency} ${s.total_amount}`,
        created_at: `${s.purchase_local_date}T12:00:00Z`,
      },
      job: null,
    };
  });
}

function foodSpend(r: ReceiptWithItems): number {
  return Math.max(0, Math.round((r.total_amount - (r.non_food_amount ?? 0)) * 100) / 100);
}

function createScopePort(seeds: readonly FixtureSeed[]): ReceiptQueryPort {
  const all = hydrate(seeds);
  const match = (r: ReceiptWithItems, f: ReceiptListFilter) =>
    (!f.from || r.purchase_local_date >= f.from) &&
    (!f.to || r.purchase_local_date <= f.to) &&
    (!f.merchant || r.merchant_normalized.includes(f.merchant.toLowerCase())) &&
    (!f.platform || r.platform === f.platform) &&
    (!f.currency || r.currency === f.currency.toUpperCase()) &&
    (!f.status || r.status === f.status);

  return {
    ping: async () => true,
    findBySha256: async () => null,
    getTrailingSpendBaseline: async () => [],
    countPendingReview: async (_u, start, end) =>
      all.filter(
        (r) =>
          ["pending", "processing", "needs_review"].includes(r.status) &&
          (!start || r.purchase_local_date >= start) &&
          (!end || r.purchase_local_date <= end),
      ).length,
    findYearsWithMonthDay: async (_u, month, day) => {
      const suffix = `-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      return all
        .filter((r) => r.status === "verified" && r.food_evidence !== "not_food" && r.purchase_local_date.endsWith(suffix))
        .map((r) => r.purchase_local_date);
    },
    getReceiptDetail: async (_u, id) => all.find((r) => r.id === id) ?? null,
    listReceipts: async (_u, filter) => {
      const rows = all.filter((r) => match(r, filter));
      if (filter.sort === "total_desc") rows.sort((a, b) => foodSpend(b) - foodSpend(a));
      else if (filter.sort === "total_asc") rows.sort((a, b) => foodSpend(a) - foodSpend(b));
      else rows.sort((a, b) => b.purchase_local_date.localeCompare(a.purchase_local_date));
      const limit = filter.limit ?? 25;
      return { items: rows.slice(0, limit), total: rows.length, page: filter.page ?? 1, limit };
    },
    getPurchasesByDateRange: async (_u, input) => {
      const allowed = input.include_unverified ? ["verified", "needs_review"] : ["verified"];
      const matched = all.filter(
        (r) =>
          allowed.includes(r.status) &&
          r.purchase_local_date >= input.start_date &&
          r.purchase_local_date <= input.end_date,
      );
      return {
        count: matched.length,
        pending_review_count: all.filter(
          (r) => r.status === "needs_review" && r.purchase_local_date >= input.start_date && r.purchase_local_date <= input.end_date,
        ).length,
        receipts: matched,
      };
    },
    getSpendingSummary: async (_u, input): Promise<SpendingSummaryResult> => {
      const matched = all.filter(
        (r) =>
          r.status === "verified" &&
          r.food_evidence !== "not_food" &&
          r.purchase_local_date >= input.start_date &&
          r.purchase_local_date <= input.end_date &&
          (!input.merchant || r.merchant_normalized.includes(input.merchant.toLowerCase())) &&
          (!input.platform || r.platform === input.platform) &&
          (!input.currency || r.currency === input.currency.toUpperCase()),
      );
      const byCurr = new Map<string, CurrencySpendingSummary>();
      const breakdownMap = new Map<string, SpendingBreakdownRow>();
      for (const r of matched) {
        const cur = byCurr.get(r.currency) ?? {
          currency: r.currency,
          receipt_count: 0,
          food_subtotal: 0,
          discounts: 0,
          delivery_fees: 0,
          service_fees: 0,
          taxes: 0,
          tips: 0,
          grand_total: 0,
          non_food_excluded: 0,
          unsure_count: 0,
        };
        cur.receipt_count += 1;
        cur.food_subtotal += r.subtotal;
        cur.taxes += r.tax_amount;
        cur.grand_total += foodSpend(r);
        cur.non_food_excluded = (cur.non_food_excluded ?? 0) + (r.non_food_amount ?? 0);
        if (r.food_evidence === "unsure") cur.unsure_count = (cur.unsure_count ?? 0) + 1;
        byCurr.set(r.currency, cur);

        const groupBy = input.group_by ?? "none";
        if (groupBy === "category") {
          for (const it of r.items) {
            if (it.category === "non_food") continue;
            const key = `${r.currency}:${it.category}`;
            const row = breakdownMap.get(key) ?? { currency: r.currency, group_key: it.category, receipt_count: 0, food_subtotal: 0, grand_total: 0 };
            row.receipt_count += 1;
            row.food_subtotal += it.line_total;
            row.grand_total += it.line_total;
            breakdownMap.set(key, row);
          }
        } else if (groupBy !== "none") {
          const gk = groupBy === "merchant" ? r.merchant_name : groupBy === "platform" ? r.platform : r.purchase_local_date;
          const key = `${r.currency}:${gk}`;
          const row = breakdownMap.get(key) ?? { currency: r.currency, group_key: gk, receipt_count: 0, food_subtotal: 0, grand_total: 0 };
          row.receipt_count += 1;
          row.food_subtotal += r.subtotal;
          row.grand_total += foodSpend(r);
          breakdownMap.set(key, row);
        }
      }
      return {
        range: { start_date: input.start_date, end_date: input.end_date },
        pending_review_count: all.filter(
          (r) => r.status === "needs_review" && r.purchase_local_date >= input.start_date && r.purchase_local_date <= input.end_date,
        ).length,
        by_currency: [...byCurr.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
        breakdown: [...breakdownMap.values()].sort((a, b) => b.grand_total - a.grand_total),
      };
    },
    searchFoodPurchases: async (_u, input): Promise<FoodSearchResult> => {
      const start = input.start_date ?? "2015-01-01";
      const end = input.end_date ?? "2099-12-31";
      const q = input.query.toLowerCase();
      const matches: FoodPurchaseMatch[] = [];
      for (const r of all) {
        if (r.status !== "verified" || r.food_evidence === "not_food") continue;
        if (r.purchase_local_date < start || r.purchase_local_date > end) continue;
        for (const it of r.items) {
          if (it.category === "non_food") continue;
          if (it.search_text.toLowerCase().includes(q)) {
            matches.push({
              receipt_id: r.id,
              merchant_name: r.merchant_name,
              platform: r.platform,
              purchase_local_date: r.purchase_local_date,
              currency: r.currency,
              raw_name: it.raw_name,
              canonical_name: it.canonical_name,
              quantity: it.quantity,
              line_total: it.line_total,
              match_source: ["lexical"],
              cosine_distance: 0.1,
              rrf_score: 0.03,
            });
          }
        }
      }
      return { search_mode: "hybrid_rrf", pending_review_count: 0, matches, unique_merchants: [...new Set(matches.map((m) => m.merchant_name))] };
    },
    getSpendingInsights: async (_u, input): Promise<SpendingInsightsResult> => {
      const matched = all.filter(
        (r) =>
          r.status === "verified" &&
          r.food_evidence !== "not_food" &&
          r.purchase_local_date >= input.start_date &&
          r.purchase_local_date <= input.end_date &&
          (!input.currency || r.currency === input.currency.toUpperCase()),
      );
      const merchMap = new Map<string, { merchant_name: string; currency: string; visits: number; total_spent: number }>();
      const catMap = new Map<string, { currency: string; category: string; amount: number }>();
      const feeMap = new Map<string, { currency: string; food_subtotal: number; total_fees: number }>();
      for (const r of matched) {
        const share = r.total_amount > 0 ? foodSpend(r) / r.total_amount : 1;
        const mk = `${r.currency}:${r.merchant_name}`;
        const m = merchMap.get(mk) ?? { merchant_name: r.merchant_name, currency: r.currency, visits: 0, total_spent: 0 };
        m.visits += 1;
        m.total_spent += foodSpend(r);
        merchMap.set(mk, m);
        for (const it of r.items) {
          if (it.category === "non_food") continue;
          const ck = `${r.currency}:${it.category}`;
          const c = catMap.get(ck) ?? { currency: r.currency, category: it.category, amount: 0 };
          c.amount += it.line_total;
          catMap.set(ck, c);
        }
        const f = feeMap.get(r.currency) ?? { currency: r.currency, food_subtotal: 0, total_fees: 0 };
        f.food_subtotal += Math.round(r.subtotal * share * 100) / 100;
        f.total_fees += Math.round(r.tax_amount * share * 100) / 100;
        feeMap.set(r.currency, f);
      }
      return {
        range: { start_date: input.start_date, end_date: input.end_date },
        sample_size: matched.length,
        pending_review_count: all.filter(
          (r) => r.status === "needs_review" && r.purchase_local_date >= input.start_date && r.purchase_local_date <= input.end_date,
        ).length,
        top_merchants: [...merchMap.values()].sort((a, b) => b.total_spent - a.total_spent),
        fee_leakage_by_currency: [...feeMap.values()].map((f) => ({
          ...f,
          fee_leakage_pct: f.food_subtotal > 0 ? Math.round((f.total_fees / f.food_subtotal) * 1000) / 10 : 0,
        })),
        meal_period_split: [],
        daily_series: [],
        category_totals: [...catMap.values()].sort((a, b) => b.amount - a.amount),
        anomalies: [],
      };
    },
  };
}

const ask = (q: string, seeds: readonly FixtureSeed[] = BASE_FIXTURE) =>
  runLocalToolOrchestrator(q, { queries: createScopePort(seeds), embedder, clock, userId: USER_ID, defaultTimezone: TZ });

describe("Chat food-scope matrix C01–C13 (EN + ID exact-number evals, P3.2)", () => {
  test("C01 last meal skips legacy not_food workshop and shows last meal + skipped note (EN + ID)", async () => {
    const id = await ask("terakhir kali aku makan apa");
    expect(id.text).toContain("Bu Tini");
    expect(id.text).toContain("Gudeg Komplit");
    expect(id.text).toContain("Indomaret");
    expect(id.text).toContain("Indomie Goreng");
    expect(id.text).toContain("IDR 7,000");
    expect(id.text).not.toContain("24,500");
    expect(id.text).toContain("BENGKEL SUMBER LANCAR");
    expect(id.text).toContain("sepertinya bukan makanan");
    expect(id.text).not.toContain("Bumper");

    const en = await ask("what did I eat last?");
    expect(en.text).toContain("Bu Tini");
    expect(en.text).toContain("Indomaret");
    expect(en.text).toContain("IDR 7,000");
    expect(en.text).not.toContain("24,500");
    expect(en.text).toContain("BENGKEL SUMBER LANCAR");
    expect(en.text).toContain("doesn't look like food");
    expect(en.text).not.toContain("Bumper");
  });

  test("C02 unsure newest hedges and includes last confirmed meal (EN + ID)", async () => {
    const noWorkshop = BASE_FIXTURE.filter((r) => r.id !== "70000000-0000-4000-8000-000000000004");
    const id = await ask("terakhir kali aku makan apa", noWorkshop);
    expect(id.text).toContain("belum yakin");
    expect(id.text).toContain("Gudeg Komplit");
    expect(id.text).toContain("Indomaret");
    expect(id.text).toContain("IDR 7,000");

    const en = await ask("what was my last meal?", noWorkshop);
    expect(en.text).toContain("not sure");
    expect(en.text).toContain("Gudeg Komplit");
    expect(en.text).toContain("Indomaret");
    expect(en.text).toContain("IDR 7,000");
  });

  test("C03 only not_food receipts returns no-food-receipt message (EN + ID)", async () => {
    const onlyWorkshop = BASE_FIXTURE.filter((r) => r.food_evidence === "not_food");
    const id = await ask("terakhir kali aku makan apa", onlyWorkshop);
    expect(id.text).toContain("belum nemu struk makanan");
    expect(id.text).not.toContain("Bumper");

    const en = await ask("what was my last meal?", onlyWorkshop);
    expect(en.text).toContain("couldn't find a food receipt");
    expect(en.text).not.toContain("Bumper");
  });

  test("C04 priciest and cheapest meals use food spend and exclude workshop/hotel (EN + ID)", async () => {
    const maxId = await ask("transaksi makan paling mahal?");
    expect(maxId.text).toContain("Burger King");
    expect(maxId.text).toContain("IDR 50,000");
    expect(maxId.text).toContain("Five Guys");
    expect(maxId.text).toContain("USD 22.00");
    expect(maxId.text).not.toContain("BENGKEL");
    expect(maxId.text).not.toContain("HOTEL");

    const maxEn = await ask("what was my most expensive meal?");
    expect(maxEn.text).toContain("Burger King");
    expect(maxEn.text).toContain("IDR 50,000");
    expect(maxEn.text).not.toContain("BENGKEL");

    // Mixed basket food spend is 7,000 (not 24,500 gross)
    const minEn = await ask("cheapest meal this month?");
    expect(minEn.text).toContain("Indomaret");
    expect(minEn.text).toContain("IDR 7,000");
    expect(minEn.text).not.toContain("24,500");
  });

  test("C05 monthly total counts food only, excludes non-food lines, footnotes unsure & keeps USD separate (EN + ID)", async () => {
    const id = await ask("berapa total pengeluaran makan bulan ini?");
    expect(id.text).toContain("IDR 129,500");
    expect(id.text).toContain("USD 22.00");
    expect(id.text).toContain("Barang bukan makanan -IDR 17,500");
    expect(id.text).toContain("Termasuk 1 struk yang belum pasti makanan");
    expect(id.text).not.toContain("BENGKEL");
    expect(id.text).not.toContain("5,700,000");

    const en = await ask("what is my total food spending this month?");
    expect(en.text).toContain("IDR 129,500");
    expect(en.text).toContain("USD 22.00");
    expect(en.text).toContain("Non-food items -IDR 17,500");
    expect(en.text).toContain("Includes 1 receipt I couldn't confirm as food");
    expect(en.text).not.toContain("BENGKEL");
  });

  test("C06 overview and category breakdowns exclude workshop and non_food items (EN + ID)", async () => {
    const en = await ask("where did my money go this month?");
    expect(en.text).toContain("IDR 129,500");
    expect(en.text).toContain("USD 22.00");
    expect(en.text).not.toContain("BENGKEL");
    expect(en.text).not.toContain("Non-food");
    expect(en.text).toContain("Includes 1 receipt I couldn't confirm as food");

    const id = await ask("uangku habis ke mana bulan ini?");
    expect(id.text).toContain("IDR 129,500");
    expect(id.text).not.toContain("BENGKEL");
    expect(id.text).not.toContain("Bukan makanan");
    expect(id.text).toContain("Termasuk 1 struk yang belum pasti makanan");

    const catEn = await ask("spending by category this month");
    expect(catEn.text).not.toContain("Non-food");
    expect(catEn.text).toContain("IDR 99,500"); // 42,500 bebek + 7,000 indomie + 50,000 burger
    expect(catEn.text).toContain("IDR 30,000"); // gudeg (other)
  });

  test("C07 average per meal uses food spend only (EN + ID)", async () => {
    const id = await ask("rata-rata sekali makan berapa bulan ini?");
    expect(id.text).toContain("IDR 32,375"); // 129,500 / 4
    expect(id.text).toContain("USD 22.00");
    expect(id.text).not.toContain("BENGKEL");

    const en = await ask("average spend per meal this month");
    expect(en.text).toContain("IDR 32,375");
    expect(en.text).toContain("USD 22.00");
  });

  test("C08 period comparisons exclude not_food week & footnote unsure receipts (EN + ID)", async () => {
    const id = await ask("bandingkan minggu ini vs minggu lalu");
    expect(id.text).toContain("IDR 79,500"); // 42,500 + 7,000 + 30,000 (workshop excluded!)
    expect(id.text).toContain("IDR 50,000"); // Burger King
    expect(id.text).toContain("USD 22.00");
    expect(id.text).toContain("Termasuk 1 struk yang belum pasti makanan");
    expect(id.text).not.toContain("5,700,000");

    const en = await ask("this month vs last month");
    expect(en.text).toContain("IDR 129,500");
    expect(en.text).toContain("IDR 25,000"); // Kopi Kenangan Nov
    expect(en.text).toContain("Includes 1 receipt I couldn't confirm as food");
  });

  test("C09 recent receipts list, amount filters & date purchases skip/tag properly (EN + ID)", async () => {
    const recentId = await ask("struk terbaru aku apa aja?");
    expect(recentId.text).toContain("BENGKEL SUMBER LANCAR");
    expect(recentId.text).toContain("sepertinya bukan makanan");
    expect(recentId.text).toContain("Bu Tini");
    expect(recentId.text).toContain("belum pasti makanan");

    const overEn = await ask("receipts over 40k");
    expect(overEn.text).toContain("Burger King");
    expect(overEn.text).toContain("Bebek Surga");
    expect(overEn.text).toContain("IDR 92,500");
    expect(overEn.text).not.toContain("BENGKEL");
    expect(overEn.text).not.toContain("Indomaret");

    // 2026-12-16 mixed basket: meal list excludes soap/toothpaste & displays IDR 7,000 food spend
    const dec16 = await ask("what did I eat on 2026-12-16?");
    expect(dec16.text).toContain("Indomie Goreng");
    expect(dec16.text).toContain("IDR 7,000");
    expect(dec16.text).not.toContain("Sabun");
    expect(dec16.text).not.toContain("Pepsodent");

    // 2026-12-18 has only legacy workshop: skipped cleanly
    const dec18 = await ask("what did I eat on 2026-12-18?");
    expect(dec18.text).toContain("Nothing logged");
    expect(dec18.text).toContain("Skipped 1 non-food receipt");
  });

  test("C10 non-food item queries return domain message in EN and ID across all categories", async () => {
    const queries = [
      ["kapan terakhir beli radiator?", "cuma mencatat pengeluaran makanan"],
      ["when did I last buy paracetamol?", "only track food spending"],
      ["pernah beli pulsa nggak?", "cuma mencatat pengeluaran makanan"],
      ["did I ever buy sabun?", "only track food spending"],
      ["kapan terakhir beli shampoo?", "cuma mencatat pengeluaran makanan"],
      ["did I buy a charger?", "only track food spending"],
      ["kapan terakhir beli fotokopi?", "cuma mencatat pengeluaran makanan"],
      ["did I ever buy toothpaste?", "only track food spending"],
    ] as const;
    for (const [q, expected] of queries) {
      const res = await ask(q);
      expect({ q, tools: res.toolInvocations.length, ok: res.text.includes(expected) }).toEqual({
        q,
        tools: 0,
        ok: true,
      });
    }
  });

  test("C11 explainability questions explain food gate rules (EN + ID)", async () => {
    const id = await ask("kenapa struk bengkel aku ditolak?");
    expect(id.text).toContain("pengeluaran makanan");
    expect(id.text).toContain("dihapus");
    expect(id.text).toContain("Needs review");

    const en = await ask("why was my pharmacy receipt rejected?");
    expect(en.text).toContain("food spending");
    expect(en.text).toContain("deleted");
    expect(en.text).toContain("Needs review");
  });

  test("C12 user override / approval changes food_evidence to food and updates totals immediately", async () => {
    const overridden = BASE_FIXTURE.map((r) =>
      r.id === "70000000-0000-4000-8000-000000000004"
        ? { ...r, food_evidence: "food" as const, non_food_amount: 0 }
        : r,
    );
    const id = await ask("berapa total pengeluaran makan bulan ini?", overridden);
    expect(id.text).toContain("IDR 5,829,500"); // 129,500 + 5,700,000
    const en = await ask("what was my most expensive meal?", overridden);
    expect(en.text).toContain("BENGKEL SUMBER LANCAR");
    expect(en.text).toContain("IDR 5,700,000");
  });

  test("C13 LLM path tools expose food_evidence, non_food_amount, omit non_food items, and inject rules 15–16", async () => {
    const prompt = buildSystemPrompt(FIXED_NOW, TZ);
    expect(prompt).toContain("food_evidence");
    expect(prompt).toContain("non_food_excluded");
    expect(prompt).toContain("unsure_count");

    let step = 0;
    const mockModel = new MockLanguageModelV4({
      doGenerate: async () => {
        step++;
        if (step === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "tc-1",
                toolName: "get_food_purchases_by_date_range",
                input: JSON.stringify({ start_date: "2026-12-16", end_date: "2026-12-18", include_unverified: false }),
              },
              {
                type: "tool-call",
                toolCallId: "tc-2",
                toolName: "get_spending_summary",
                input: JSON.stringify({ start_date: "2026-12-01", end_date: "2026-12-31", group_by: "none" }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: { inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 0, reasoning: 0 } },
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "Your December food spend is IDR 129,500 and USD 22.00." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 15, text: 15, reasoning: 0 } },
          warnings: [],
        };
      },
    });

    const tools = buildReceiptTools({
      queries: createScopePort(BASE_FIXTURE),
      embedder,
      clock,
      userId: USER_ID,
      defaultTimezone: TZ,
    });
    const res = await generateText({
      model: mockModel,
      system: prompt,
      prompt: "Summarize my recent food receipts and December spending",
      tools,
      stopWhen: isStepCount(5),
    });

    const purchasesOut = res.steps[0]?.toolResults.find((t) => t.toolName === "get_food_purchases_by_date_range")?.output as {
      receipts: Array<{ merchant_name: string; food_evidence: string; non_food_amount: number; items: Array<{ raw_name: string }> }>;
    };
    const indomaret = purchasesOut.receipts.find((r) => r.merchant_name === "Indomaret")!;
    expect(indomaret.food_evidence).toBe("food");
    expect(indomaret.non_food_amount).toBe(17500);
    expect(indomaret.items.map((i) => i.raw_name)).toEqual(["Indomie Goreng"]);

    const summaryOut = res.steps[0]?.toolResults.find((t) => t.toolName === "get_spending_summary")?.output as SpendingSummaryResult;
    const idr = summaryOut.by_currency.find((c) => c.currency === "IDR")!;
    expect(idr.grand_total).toBe(129500);
    expect(idr.non_food_excluded).toBe(17500);
    expect(idr.unsure_count).toBe(1);
    expect(res.text).toContain("IDR 129,500");
  });

  test("additional EN/ID exact-number matrix: top day, platform, merchant, currency, pending & month totals", async () => {
    const checks: Array<{ q: string; must: string[]; mustNot?: string[] }> = [
      { q: "which day did I spend the most this month?", must: ["2026-12-09", "IDR 50,000", "2026-12-10", "USD 22.00"], mustNot: ["2026-12-18", "5,700,000"] },
      { q: "hari paling boros bulan ini?", must: ["2026-12-09", "IDR 50,000"], mustNot: ["2026-12-18", "5,700,000"] },
      { q: "total food spending this week", must: ["IDR 79,500", "Termasuk".replace("Termasuk", "Includes 1")], mustNot: ["BENGKEL", "5,700,000"] },
      { q: "pengeluaran makan minggu ini berapa?", must: ["IDR 79,500", "Termasuk 1 struk"], mustNot: ["BENGKEL"] },
      { q: "total food spending last month", must: ["IDR 25,000", "Kopi Kenangan"] },
      { q: "pengeluaran bulan lalu berapa?", must: ["IDR 25,000", "Kopi Kenangan"] },
      { q: "how much did I spend at Indomaret?", must: ["total **IDR 7,000**", "Subtotal IDR 24,500", "Non-food items -IDR 17,500"], mustNot: ["total **IDR 24,500**"] },
      { q: "habis berapa di Indomaret?", must: ["IDR 7,000", "Barang bukan makanan -IDR 17,500"] },
      { q: "how much did I spend at Bebek Surga?", must: ["IDR 42,500"] },
      { q: "how much did I spend at Five Guys?", must: ["USD 22.00"] },
      { q: "total food spending in USD this month", must: ["USD 22.00"], mustNot: ["IDR"] },
      { q: "total pengeluaran dalam rupiah bulan ini", must: ["IDR 129,500"], mustNot: ["USD"] },
      { q: "how much did I spend all time?", must: ["IDR 154,500", "USD 22.00"], mustNot: ["BENGKEL"] },
      { q: "total pengeluaran sepanjang waktu", must: ["IDR 154,500", "USD 22.00"], mustNot: ["BENGKEL"] },
      { q: "average spend per meal all time", must: ["IDR 30,900", "USD 22.00"] }, // 154,500 / 5
      { q: "rata-rata sekali makan sepanjang waktu?", must: ["IDR 30,900", "USD 22.00"] },
      { q: "which receipts need review?", must: ["HOTEL ARYADUTA"], mustNot: ["BENGKEL"] },
      { q: "struk mana yang belum diverifikasi?", must: ["HOTEL ARYADUTA"], mustNot: ["BENGKEL"] },
      { q: "struk di atas 30 ribu", must: ["Burger King", "Bebek Surga", "Bu Tini", "IDR 122,500"], mustNot: ["BENGKEL", "Indomaret"] },
      { q: "receipts under 35k", must: ["Bu Tini", "Indomaret", "Kopi Kenangan", "IDR 62,000"], mustNot: ["BENGKEL", "Burger King"] },
      { q: "compare GoFood vs GrabFood", must: ["IDR 42,500", "IDR 50,000"] },
      { q: "bandingkan GrabFood dan GoFood", must: ["IDR 42,500", "IDR 50,000"] },
      { q: "how many receipts this month?", must: ["**5 receipts**", "IDR 129,500", "USD 22.00"] },
      { q: "what did I eat on 2026-12-15?", must: ["Bebek Surga", "Leher Bebek", "IDR 42,500"] },
      { q: "what did I eat on 2026-12-17?", must: ["Bu Tini", "Gudeg Komplit", "not sure this is food"] },
      { q: "compare Bebek Surga vs Burger King", must: ["IDR 42,500", "IDR 50,000"] },
    ];
    for (const c of checks) {
      const res = await ask(c.q);
      for (const s of c.must) {
        expect({ q: c.q, missing: s, text: res.text }).toMatchObject({ q: c.q, missing: s });
        expect(res.text).toContain(s);
      }
      for (const s of c.mustNot ?? []) {
        expect({ q: c.q, forbidden: s, found: res.text.includes(s) }).toEqual({ q: c.q, forbidden: s, found: false });
      }
    }
  });

  test("handleDetail displays food spend and tags excluded non_food items on mixed baskets", async () => {
    const idRes = await ask("tampilkan detail 70000000-0000-4000-8000-000000000002");
    expect(idRes.text).toContain("bukan makanan, tidak dihitung");
    expect(idRes.text).toContain("Total struk: IDR 24,500");
    expect(idRes.text).toContain("Barang bukan makanan: -IDR 17,500");
    expect(idRes.text).toContain("Pengeluaran makanan: **IDR 7,000**");

    const enRes = await ask("show receipt 70000000-0000-4000-8000-000000000002");
    expect(enRes.text).toContain("non-food, excluded");
    expect(enRes.text).toContain("Receipt total: IDR 24,500");
    expect(enRes.text).toContain("Non-food excluded: -IDR 17,500");
    expect(enRes.text).toContain("Food spend: **IDR 7,000**");
  });

  test("handleIncludeUnverifiedTotal excludes not_food pending rows and uses food spend for mixed pending rows", async () => {
    const withPendingWorkshop: FixtureSeed[] = [
      ...BASE_FIXTURE,
      {
        id: "70000000-0000-4000-8000-000000000099",
        merchant_name: "BENGKEL PENDING",
        platform: "other",
        purchase_local_date: "2026-12-19",
        purchase_local_time: "10:00:00",
        currency: "IDR",
        subtotal: 900000,
        tax_amount: 0,
        total_amount: 900000,
        non_food_amount: 900000,
        status: "needs_review",
        food_evidence: "not_food",
        doc_type: "automotive",
        meal_period: "breakfast",
        items: [{ raw_name: "Ganti Oli", canonical_name: "ganti oli", category: "non_food", food_tags: [], line_total: 900000 }],
      },
    ];
    // Verified Dec IDR = 129,500; Hotel pending food spend = 150,000 (1,350,000 - 1,200,000); Bengkel pending skipped.
    const idRes = await ask("kalau yang belum dicek dimasukin jadi berapa?", withPendingWorkshop);
    expect(idRes.text).toContain("IDR 279,500");
    expect(idRes.text).toContain("1 belum dicek: IDR 150,000");
    expect(idRes.text).not.toContain("900,000");

    const enRes = await ask("what if we include unverified receipts?", withPendingWorkshop);
    expect(enRes.text).toContain("IDR 279,500");
    expect(enRes.text).toContain("1 pending: IDR 150,000");
  });

  test("foodScopeNote formats skipped merchants, counts, and unsure footnotes consistently without em-dashes or middots", () => {
    const idMerch = foodScopeNote("id", {
      skippedMerchants: [{ merchant_name: "Bengkel A", purchase_local_date: "2026-12-18" }],
      unsure: 2,
    });
    expect(idMerch).toContain("Bengkel A");
    expect(idMerch).toContain("Receipts");
    expect(idMerch).toContain("Termasuk 2 struk");
    expect(idMerch).not.toMatch(/[—·]/);

    const enInline = foodScopeNote("en", { skippedCount: 1, inline: true });
    expect(enInline).toBe(" (Skipped 1 non-food receipt.)");
    const enPara = foodScopeNote("en", { skippedCount: 2 });
    expect(enPara).toBe("\n\n_Skipped 2 receipts that don't look like food._");
  });
});
