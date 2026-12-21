import { describe, expect, test } from "bun:test";
import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { buildSystemPrompt } from "../../src/lib/ai/system-prompt";
import { buildReceiptTools } from "../../src/lib/ai/tools";
import { LocalSemanticEmbedder } from "../../src/lib/cv/embeddings";
import type { ClockPort, ReceiptQueryPort } from "../../src/lib/ports";

const fixedClock: ClockPort = { now: () => new Date("2026-12-19T12:00:00+07:00") };

const stubQueryPort: ReceiptQueryPort = {
  findBySha256: async () => null,
  listReceipts: async () => ({ items: [], total: 0, page: 1, limit: 25 }),
  getReceiptDetail: async () => null,
  countPendingReview: async () => 0,
  getTrailingSpendBaseline: async () => [],
  ping: async () => true,
  findYearsWithMonthDay: async () => ["2026-06-20", "2025-06-20"],
  getPurchasesByDateRange: async () => ({ count: 0, pending_review_count: 1, receipts: [] }),
  getSpendingSummary: async (_u, input) => ({
    range: { start_date: input.start_date, end_date: input.end_date },
    pending_review_count: 0,
    by_currency: [
      {
        currency: "IDR",
        receipt_count: 1,
        food_subtotal: 55000,
        discounts: 5000,
        delivery_fees: 10000,
        service_fees: 2000,
        taxes: 0,
        tips: 0,
        grand_total: 62000,
      },
    ],
    breakdown: [],
  }),
  searchFoodPurchases: async () => ({
    search_mode: "hybrid_rrf",
    pending_review_count: 0,
    matches: [],
    unique_merchants: [],
  }),
  getSpendingInsights: async (_u, input) => ({
    range: { start_date: input.start_date, end_date: input.end_date },
    sample_size: 0,
    pending_review_count: 0,
    top_merchants: [],
    fee_leakage_by_currency: [],
    meal_period_split: [],
    daily_series: [],
    category_totals: [],
    anomalies: [],
  }),
};

describe("Vercel AI SDK v7 tool({ inputSchema, execute }) & Temporal Prompt Contract", () => {
  test("system prompt injects exact Asia/Jakarta anchors including [TODAY - 6d .. TODAY]", () => {
    const prompt = buildSystemPrompt(fixedClock.now(), "Asia/Jakarta");
    expect(prompt).toContain("TODAY: 2026-12-19");
    expect(prompt).toContain("YESTERDAY: 2026-12-18");
    expect(prompt).toContain("2026-12-13 to 2026-12-19");
  });

  test("generateText executes real AI SDK v7 multi-step tool call loop with MockLanguageModelV4", async () => {
    let callNum = 0;
    const mockModel = new MockLanguageModelV4({
      doGenerate: async () => {
        callNum += 1;
        if (callNum === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "tc-1",
                toolName: "get_spending_summary",
                input: JSON.stringify({ start_date: "2026-06-20", end_date: "2026-06-20", group_by: "none" }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: { inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 0, reasoning: 0 } },
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "On 20 June 2026 your grand total was IDR 62,000." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 15, text: 15, reasoning: 0 } },
          warnings: [],
        };
      },
    });

    const tools = buildReceiptTools({
      queries: stubQueryPort,
      embedder: new LocalSemanticEmbedder(),
      clock: fixedClock,
      userId: "u1",
      defaultTimezone: "Asia/Jakarta",
    });

    const res = await generateText({
      model: mockModel,
      system: buildSystemPrompt(fixedClock.now(), "Asia/Jakarta"),
      prompt: "Give me total expenses for food on 20 June",
      tools,
      stopWhen: isStepCount(5),
    });

    expect(res.text).toContain("IDR 62,000");
    expect(res.steps.length).toBe(2);
    expect(res.steps[0]?.toolResults[0]?.toolName).toBe("get_spending_summary");
  });
});
