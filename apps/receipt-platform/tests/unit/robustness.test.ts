import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { POST as chatPost } from "../../src/app/api/chat/route";
import { GET as foodGateStatsGet } from "../../src/app/api/insights/food-gate/route";
import { GET as insightsGet } from "../../src/app/api/insights/route";
import { POST as disputePost } from "../../src/app/api/receipts/[id]/dispute/route";
import { PATCH as receiptPatch } from "../../src/app/api/receipts/[id]/route";
import { GET as receiptsGet } from "../../src/app/api/receipts/route";
import { POST as uploadPost } from "../../src/app/api/receipts/upload/route";
import { POST as parserPost } from "../../src/app/api/tools/parser-insight/route";
import { runLocalToolOrchestrator } from "../../src/lib/ai/local-agent";
import { analyzeTurn } from "../../src/lib/ai/local/nlu";
import type { ReceiptToolDeps } from "../../src/lib/ai/tools";
import { resolveDateExpression } from "../../src/lib/dates/resolve";
import { resolveRustInspectBinary } from "../../src/lib/parser/native-bridge";

const NOW = new Date("2026-12-20T12:00:00+07:00");
const TZ = "Asia/Jakarta";
const rangeOf = (question: string) => {
  const expr = analyzeTurn(question).dateExpr;
  if (!expr) return null;
  const r = resolveDateExpression(expr, NOW, TZ);
  return `${r.start_date}..${r.end_date}`;
};

describe("food name survives every phrasing and date form", () => {
  const foods = ["sushi", "dim sum", "ice cream", "martabak"];
  const enDates = [
    "last 7 days", "in the last 7 days", "within the last 7 days", "over the past 30 days", "last 2 weeks",
    "in the last 3 months", "yesterday", "since yesterday", "this week", "last month", "on 20 June", "on June 20th",
    "on the 20th of June", "on 20/06", "since 1 June", "from 1 June to 20 June", "between 1 June and 20 June",
  ];
  const idDates = ["7 hari terakhir", "dalam 2 minggu terakhir", "kemarin", "bulan ini", "minggu lalu", "tanggal 20 Juni", "sejak 1 Juni"];
  const en = [
    "Where did I buy {f} {d}?", "Did I buy {f} {d}?", "How much did I spend on {f} {d}?", "How much {f} did I buy {d}?",
    "Find {f} {d}", "where i bought {f} {d}", "What did I pay for {f} {d}?", "{d} where did I buy {f}?",
  ];
  const id = ["Dimana aku beli {f} {d}?", "Aku beli {f} dimana {d}?", "{d} aku beli {f} di mana?", "Berapa habis buat {f} {d}?", "Pernah beli {f} {d}?", "Cari {f} {d}"];

  test.each([...en.map((t) => [t, enDates] as const), ...id.map((t) => [t, idDates] as const)])("%s", (template, dates) => {
    const wrong: string[] = [];
    for (const d of dates) {
      for (const f of foods) {
        const q = template.replace("{f}", f).replace("{d}", d);
        const a = analyzeTurn(q);
        if (a.foodQuery !== f || !a.dateExpr || !a.intent) wrong.push(`${q} => ${a.foodQuery}/${a.dateExpr}/${a.intent}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("asking about one dish never becomes the total for everything", () => {
    for (const q of ["How much sushi did I buy yesterday?", "Berapa habis buat sushi kemarin?", "What did I pay for sushi this month?"]) {
      expect(analyzeTurn(q)).toMatchObject({ intent: "dish_spend", foodQuery: "sushi" });
    }
    expect(analyzeTurn("When did I last buy sushi?")).toMatchObject({ intent: "last_bought", foodQuery: "sushi" });
  });

  test("general questions are not mistaken for a dish", () => {
    for (const q of [
      "What food did i buy yesterday", "Give me total expenses for food on 20 June", "How much did I spend last week?",
      "How much food did I buy yesterday?", "What did I eat last night?", "Total pengeluaran untuk makan bulan ini",
      "How many times did I order last month?",
    ]) {
      expect([q, analyzeTurn(q).foodQuery]).toEqual([q, null]);
    }
  });
});

describe("periods are read exactly or refused, never replaced", () => {
  test.each([
    ["total last 2 weeks", "2026-12-07..2026-12-20"],
    ["total last 1 week", "2026-12-14..2026-12-20"],
    ["How much did I spend in the last 3 months?", "2026-09-21..2026-12-20"],
    ["total 2 minggu terakhir", "2026-12-07..2026-12-20"],
    ["total 3 bulan terakhir", "2026-09-21..2026-12-20"],
    ["total sebulan terakhir", "2026-11-21..2026-12-20"],
    ["Total semua waktu", "2005-01-01..2026-12-20"],
    ["total last 400 days", "2025-11-16..2026-12-20"],
    ["what did i buy 400 days ago", "2025-11-15..2025-11-15"],
    ["total on 20/06", "2026-06-20..2026-06-20"],
    ["total on 20/06/2025", "2025-06-20..2025-06-20"],
    ["total on the 20th of June", "2026-06-20..2026-06-20"],
    ["spending between 1 June and 30 June", "2026-06-01..2026-06-30"],
    ["pengeluaran antara 1 Juni dan 30 Juni", "2026-06-01..2026-06-30"],
    ["spending since 1 June", "2026-06-01..2026-12-20"],
    ["What food did i buy yesterday and today", "2026-12-19..2026-12-20"],
  ])("%s", (question, expected) => {
    expect(rangeOf(question)).toBe(expected);
  });

  test("month windows clamp at short months", () => {
    const r = resolveDateExpression("last 1 month", new Date("2026-03-31T12:00:00+07:00"), TZ);
    expect(r).toMatchObject({ start_date: "2026-03-01", end_date: "2026-03-31" });
  });

  test("impossible slash dates are invalid", () => {
    expect(() => resolveDateExpression("31/02", NOW, TZ)).toThrow(/Invalid calendar date/);
    expect(() => resolveDateExpression("12/13/2026", NOW, TZ)).toThrow(/Invalid calendar date/);
  });

  test("periods it cannot read get an honest reply and call no tools", async () => {
    const deps = { clock: { now: () => NOW }, defaultTimezone: TZ, userId: "u", queries: {}, embedder: {} } as unknown as ReceiptToolDeps;
    const history = [
      { role: "user" as const, content: "How much did I spend yesterday?" },
      { role: "assistant" as const, content: "Your food spending for **yesterday (2026-12-19)**" },
    ];
    for (const q of [
      "How much did I spend last weekend?", "spending before 1 July",
      "total 2 months ago", "total 2 bulan lalu", "Pengeluaran akhir pekan berapa?",
    ]) {
      const r = await runLocalToolOrchestrator(q, deps);
      expect([q, r.toolInvocations.length]).toEqual([q, 0]);
      expect(r.text).toMatch(/can't read that period|belum bisa baca periode/);
    }
    const followUp = await runLocalToolOrchestrator("What about last weekend?", deps, history);
    expect(followUp.text).toMatch(/can't read that period/);
  });
});

describe("API routes reject bad input with 400 instead of crashing", () => {
  const url = "http://localhost:3000/api";
  const json = (body: unknown, method = "POST") => new NextRequest(`${url}/x`, { method, body: JSON.stringify(body) });

  test.each(["from=2026-13-45", "to=2026-02-30", "page=1.5", "limit=2.5", "page=1e30"])("GET /receipts?%s", async (q) => {
    expect((await receiptsGet(new NextRequest(`${url}/receipts?${q}`))).status).toBe(400);
  });

  test.each(["from=2026-13-45", "from=2026-02-30", "to=0000-00-00"])("GET /insights?%s", async (q) => {
    expect((await insightsGet(new NextRequest(`${url}/insights?${q}`))).status).toBe(400);
  });

  test("upload without a multipart body", async () => {
    const req = new NextRequest(`${url}/x`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect((await uploadPost(req)).status).toBe(400);
  });

  test.skipIf(!resolveRustInspectBinary())("a broken ZIP error names the upload, not the server's temp path", async () => {
    const res = await parserPost(
      new NextRequest(`${url}/x?filename=broken.zip`, { method: "POST", body: Buffer.from("PK\x03\x04garbage") }),
    );
    const text = await res.text();
    expect(text).toContain("broken.zip");
    expect(text).not.toContain("aira-csv-");
  });

  test("NUL bytes PostgreSQL cannot store", async () => {
    expect((await chatPost(json({ messages: [{ role: "user", content: "su\u0000shi" }] }))).status).toBe(400);
    const ctx = { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000000" }) };
    expect((await receiptPatch(json({ merchant_name: "a\u0000b" }, "PATCH"), ctx)).status).toBe(400);
  });

  test("POST /api/receipts/[id]/dispute rejects malformed UUID with 400", async () => {
    const res = await disputePost(
      new NextRequest(`${url}/receipts/not-a-uuid/dispute`, { method: "POST" }),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    expect(res.status).toBe(400);
  });

  test.each(["days=0", "days=999", "days=abc"])("GET /api/insights/food-gate?%s rejects with 400", async (q) => {
    expect((await foodGateStatsGet(new NextRequest(`${url}/insights/food-gate?${q}`))).status).toBe(400);
  });
});
