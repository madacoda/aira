import { describe, expect, test } from "bun:test";
import { getLocalParts, localDateTimeToUtcIso, resolveDateExpression } from "../../src/lib/dates/resolve";
import { computeReceiptInsight } from "../../src/lib/insights/rules";

describe("Temporal Date Resolution & Insight Rules Edge Cases", () => {
  test("Asia/Jakarta 00:30 stays on 2026-12-19 (UTC is still 2026-12-18 17:30)", () => {
    const instant = new Date("2026-12-18T17:30:00Z");
    const jkt = getLocalParts(instant, "Asia/Jakarta");
    expect(jkt.date).toBe("2026-12-19");
    expect(jkt.time).toBe("00:30:00");
    expect(localDateTimeToUtcIso("2026-12-19", "00:30:00", "Asia/Jakarta")).toBe("2026-12-18T17:30:00.000Z");
  });

  test("last 7 days resolves strictly to 7 calendar days inclusive [TODAY - 6d .. TODAY]", () => {
    const now = new Date("2026-12-19T12:00:00+07:00");
    const r = resolveDateExpression("last 7 days", now, "Asia/Jakarta");
    expect(r.start_date).toBe("2026-12-13");
    expect(r.end_date).toBe("2026-12-19");
    expect(resolveDateExpression("yesterday", now, "Asia/Jakarta").start_date).toBe("2026-12-18");
  });

  test("partial month/day '20 June' picks most recent past occurrence & handles leap day 29 Feb", () => {
    expect(resolveDateExpression("20 June", new Date("2026-12-19T12:00:00+07:00"), "Asia/Jakarta").start_date).toBe("2026-06-20");
    expect(resolveDateExpression("20 June", new Date("2026-02-10T12:00:00+07:00"), "Asia/Jakarta").start_date).toBe("2025-06-20");
    expect(resolveDateExpression("29 Feb", new Date("2026-12-19T12:00:00+07:00"), "Asia/Jakarta").start_date).toBe("2024-02-29");
    expect(() => resolveDateExpression("2026-02-30", new Date("2026-12-19T12:00:00+07:00"), "Asia/Jakarta")).toThrow();
  });

  test("insights handle null purchase_local_time, zero subtotal, and n < 5 anomaly guard", () => {
    const ins = computeReceiptInsight({
      receipt: {
        merchant_name: "Corner Cafe",
        purchase_local_date: "2026-12-18",
        purchase_local_time: null,
        currency: "IDR",
        subtotal: 0,
        discount_amount: 0,
        delivery_fee: 10000,
        service_fee: 0,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 10000,
        items: [],
      },
      trailing30dTotals: [20000, 21000, 19000], // n=3 < 5 -> no anomaly
    });
    expect(ins.meal_period).toBe("unknown");
    expect(ins.fee_to_food_ratio).toBeNull();
    expect(ins.discount_savings_pct).toBeNull();
    expect(ins.is_spend_anomaly).toBe(false);

    const anomaly = computeReceiptInsight({
      receipt: {
        merchant_name: "Feast Catering",
        purchase_local_date: "2026-12-18",
        purchase_local_time: "19:00:00",
        currency: "IDR",
        subtotal: 300000,
        discount_amount: 30000,
        delivery_fee: 80000,
        service_fee: 10000,
        tax_amount: 0,
        tip_amount: 0,
        total_amount: 360000,
        items: [{ raw_name: "Platter", canonical_name: "platter", category: "combo", food_tags: [], quantity: 1, unit_price: 300000, line_total: 300000, modifiers: [], confidence: 0.9 }],
      },
      trailing30dTotals: [30000, 32000, 29000, 31000, 30500],
    });
    expect(anomaly.meal_period).toBe("dinner");
    expect(anomaly.fee_to_food_ratio).toBe(0.3);
    expect(anomaly.discount_savings_pct).toBe(0.1);
    expect(anomaly.is_spend_anomaly).toBe(true);
  });
});
