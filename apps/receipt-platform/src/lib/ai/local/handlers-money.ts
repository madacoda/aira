import { SUPPORTED_CURRENCIES } from "../../currencies";
import type { ResolvedDateRange } from "../../dates/resolve";
import { formatPlatformLabel } from "../../platforms";
import type { FoodSearchResult, SpendingSummaryResult } from "../../ports";
import { extractAmountFilter, partitionFoodMatches } from "./nlu";
import {
  displayFoodName,
  fmtMoney,
  foodEvidenceTag,
  formatHumanRange,
  itemPriceNote,
  merchantLabel,
  pendingFootnote,
  unsureFootnote,
} from "./presenter";
import { execTool, resolveOrReject, type HandlerContext, type PendingReceiptRow } from "./tool-runner";
import type { LocalAgentResponse } from "./types";

/** unsure = counted receipts not yet confirmed as food (footnoted, decision §6.1). */
type Totals = Map<string, { sum: number; count: number; unsure: number }>;

const round2 = (n: number): number => Math.round(n * 100) / 100;

async function summaryTotals(ctx: HandlerContext, range: ResolvedDateRange, merchant: string | undefined, callId: string): Promise<Totals> {
  const input = { start_date: range.start_date, end_date: range.end_date, group_by: "none" as const, merchant, currency: ctx.resolved.currency ?? undefined };
  const res = (await execTool(ctx.tools.get_spending_summary, input, callId)) as SpendingSummaryResult;
  ctx.invocations.push({ toolName: "get_spending_summary", input, output: res });
  return new Map(res.by_currency.map((c) => [c.currency, { sum: c.grand_total, count: c.receipt_count, unsure: c.unsure_count ?? 0 }]));
}

async function dishTotals(ctx: HandlerContext, query: string, range: ResolvedDateRange | null, callId: string): Promise<Totals> {
  const input = { query, start_date: range?.start_date, end_date: range?.end_date, limit: 25 };
  const res = (await execTool(ctx.tools.search_food_purchases, input, callId)) as FoodSearchResult;
  ctx.invocations.push({ toolName: "search_food_purchases", input, output: res });
  const totals: Totals = new Map();
  for (const m of partitionFoodMatches(res.matches, query, ctx.resolved.merchant).exact) {
    const prev = totals.get(m.currency) ?? { sum: 0, count: 0, unsure: 0 };
    totals.set(m.currency, { sum: round2(prev.sum + m.line_total), count: prev.count + 1, unsure: 0 });
  }
  return totals;
}

/** "this month vs last month", "Burger King vs Five Guys", "coffee or burgers". Never compares across currencies. */
export async function handleCompare(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const pair = ctx.resolved.compare!;
  const id = ctx.lang === "id";
  let labelA = pair.a;
  let labelB = pair.b;
  let a: Totals;
  let b: Totals;
  let scope = "";
  const unitWord = pair.kind === "food" ? (id ? "item" : "item") : id ? "struk" : "receipt";

  if (pair.kind === "period") {
    // "last week" alone means the last 7 days; next to "this week" it means the previous calendar week.
    const fix = (e: string) => (/^(?:last\s+week|minggu\s+lalu|pekan\s+lalu)$/i.test(e) ? "previous week" : e);
    const ra = await resolveOrReject(ctx, fix(pair.a), "call-cmp-a");
    if (!ra.ok) return ra.response;
    const rb = await resolveOrReject(ctx, fix(pair.b), "call-cmp-b");
    if (!rb.ok) return rb.response;
    labelA = formatHumanRange(ra.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
    labelB = formatHumanRange(rb.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
    a = await summaryTotals(ctx, ra.range, ctx.resolved.merchant ?? undefined, "call-cmp-sum-a");
    b = await summaryTotals(ctx, rb.range, ctx.resolved.merchant ?? undefined, "call-cmp-sum-b");
  } else {
    const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr ?? "all time", "call-cmp-range");
    if (!resolved.ok) return resolved.response;
    scope = ` (${formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang)})`;
    if (pair.kind === "merchant") {
      a = await summaryTotals(ctx, resolved.range, pair.a, "call-cmp-sum-a");
      b = await summaryTotals(ctx, resolved.range, pair.b, "call-cmp-sum-b");
    } else {
      const range = ctx.resolved.dateExpr ? resolved.range : null;
      a = await dishTotals(ctx, pair.a, range, "call-cmp-dish-a");
      b = await dishTotals(ctx, pair.b, range, "call-cmp-dish-b");
      labelA = displayFoodName(pair.a, ctx.lang);
      labelB = displayFoodName(pair.b, ctx.lang);
    }
  }

  const side = (t: Totals, c: string) => {
    const v = t.get(c);
    return v ? `**${fmtMoney(c, v.sum)}** (${v.count} ${unitWord}${!id && v.count !== 1 ? "s" : ""})` : id ? "belum ada" : "none";
  };
  const wantsCheaper = /\b(?:cheaper|cheapest|murah|hemat)\b/i.test(ctx.question);
  const lines: string[] = [];
  const verdicts: string[] = [];
  for (const c of SUPPORTED_CURRENCIES) {
    const va = a.get(c);
    const vb = b.get(c);
    if (!va && !vb) continue;
    lines.push(`- **${c}**: ${labelA} ${side(a, c)} vs ${labelB} ${side(b, c)}`);
    if (!va || !vb) continue;
    if (wantsCheaper && pair.kind === "merchant") {
      const avgA = round2(va.sum / va.count);
      const avgB = round2(vb.sum / vb.count);
      if (avgA === avgB) continue;
      const [lo, hi] = avgA < avgB ? [labelA, labelB] : [labelB, labelA];
      verdicts.push(
        id
          ? `Rata-rata per struk, **${lo}** lebih hemat (${fmtMoney(c, Math.min(avgA, avgB))} vs ${fmtMoney(c, Math.max(avgA, avgB))} di ${hi}).`
          : `Per receipt, **${lo}** is cheaper on average (${fmtMoney(c, Math.min(avgA, avgB))} vs ${fmtMoney(c, Math.max(avgA, avgB))} at ${hi}).`,
      );
    } else if (va.sum !== vb.sum) {
      const [more, diff] = va.sum > vb.sum ? [labelA, round2(va.sum - vb.sum)] : [labelB, round2(vb.sum - va.sum)];
      verdicts.push(
        id
          ? `Pengeluaran kamu lebih banyak di **${more}**, selisihnya **${fmtMoney(c, diff)}**.`
          : `You spent more on **${more}**, by **${fmtMoney(c, diff)}**.`,
      );
    }
  }

  if (lines.length === 0) {
    return {
      text: id
        ? `Belum ada data terverifikasi untuk membandingkan **${labelA}** dan **${labelB}**${scope}.`
        : `No verified data to compare **${labelA}** and **${labelB}**${scope}.`,
      toolInvocations: ctx.invocations,
    };
  }
  const sharedCurrency = SUPPORTED_CURRENCIES.some((c) => a.has(c) && b.has(c));
  // Periods with spending in only one of them are not a currency clash; "none" already says it.
  const currencyNote =
    sharedCurrency || pair.kind === "period"
    ? ""
    : id
      ? "\n\n_Keduanya tercatat di mata uang berbeda, jadi aku nggak bisa membandingkan langsung (IDR dan USD sengaja nggak dikonversi)._"
      : "\n\n_These are in different currencies, so I can't compare them directly (IDR and USD are never converted)._";
  const header = id ? `Perbandingan **${labelA}** vs **${labelB}**${scope}:` : `**${labelA}** vs **${labelB}**${scope}:`;
  const priceNote = pair.kind === "food" ? `\n\n${itemPriceNote(ctx.lang)}` : "";
  const verdictText = verdicts.length ? `\n\n${verdicts.join("\n")}` : "";
  const unsure = [...a.values(), ...b.values()].reduce((n, v) => n + v.unsure, 0);
  return {
    text: `${header}\n\n${lines.join("\n")}${verdictText}${currencyNote}${priceNote}${unsureFootnote(ctx.lang, unsure)}`,
    toolInvocations: ctx.invocations,
  };
}

/** "Which day did I spend the most?" */
export async function handleTopDay(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr ?? "this month", "call-resolve-day");
  if (!resolved.ok) return resolved.response;
  const input = {
    start_date: resolved.range.start_date,
    end_date: resolved.range.end_date,
    group_by: "day" as const,
    merchant: ctx.resolved.merchant ?? undefined,
    platform: ctx.resolved.platforms[0] ?? undefined,
    currency: ctx.resolved.currency ?? undefined,
  };
  const res = (await execTool(ctx.tools.get_spending_summary, input, "call-sum-day")) as SpendingSummaryResult;
  ctx.invocations.push({ toolName: "get_spending_summary", input, output: res });
  const id = ctx.lang === "id";
  const dateLabel = formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);

  const lines: string[] = [];
  for (const c of SUPPORTED_CURRENCIES) {
    const top = res.breakdown.filter((r) => r.currency === c).sort((x, y) => y.grand_total - x.grand_total)[0];
    if (!top) continue;
    lines.push(
      `- **${c}**: **${top.group_key}** ${id ? "dengan" : "with"} **${fmtMoney(c, top.grand_total)}** (${top.receipt_count} ${id ? "struk" : top.receipt_count === 1 ? "receipt" : "receipts"})`,
    );
  }
  if (lines.length === 0) {
    return {
      text: id ? `Belum ada pengeluaran makan untuk **${dateLabel}** ya.` : `No food spending logged for **${dateLabel}**.`,
      toolInvocations: ctx.invocations,
    };
  }
  const header = id ? `Hari paling boros kamu (**${dateLabel}**):` : `Your biggest spending day (**${dateLabel}**):`;
  const unsure = res.by_currency.reduce((n, c) => n + (c.unsure_count ?? 0), 0);
  return {
    text: `${header}\n\n${lines.join("\n")}${unsureFootnote(ctx.lang, unsure)}${pendingFootnote(ctx.lang, res.pending_review_count)}`,
    toolInvocations: ctx.invocations,
  };
}

/** "receipts over 100k", "struk di bawah 30 ribu". */
export async function handleAmountFilter(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const filter = extractAmountFilter(ctx.question)!;
  const id = ctx.lang === "id";
  let range: ResolvedDateRange | null = null;
  if (ctx.resolved.dateExpr) {
    const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr, "call-resolve-amt");
    if (!resolved.ok) return resolved.response;
    range = resolved.range;
  }
  const input = {
    status: "verified" as const,
    currency: filter.currency,
    merchant: ctx.resolved.merchant ?? undefined,
    platform: ctx.resolved.platforms[0] ?? undefined,
    from: range?.start_date,
    to: range?.end_date,
    sort: filter.op === "gte" ? ("total_desc" as const) : ("total_asc" as const),
    limit: 50,
  };
  const res = (await execTool(ctx.tools.list_receipts, input, "call-list-amt")) as {
    total: number;
    items: Array<PendingReceiptRow & { food_evidence?: string | null; non_food_amount?: number }>;
  };
  ctx.invocations.push({ toolName: "list_receipts", input, output: res });

  const foodSpend = (r: { total_amount: number; non_food_amount?: number }) =>
    Math.max(0, Math.round((r.total_amount - (r.non_food_amount ?? 0)) * 100) / 100);
  const hits = res.items
    .filter((r) => r.food_evidence !== "not_food")
    .filter((r) => (filter.op === "gte" ? foodSpend(r) >= filter.amount : foodSpend(r) <= filter.amount));
  const bound = fmtMoney(filter.currency, filter.amount);
  const opLabel = filter.op === "gte" ? (id ? "di atas" : "over") : id ? "di bawah" : "under";
  const scope = range ? ` (${formatHumanRange(range, ctx.todayIso, ctx.yesterdayIso, ctx.lang)})` : "";
  if (hits.length === 0) {
    return {
      text: id ? `Nggak ada struk ${opLabel} **${bound}**${scope}.` : `No receipts ${opLabel} **${bound}**${scope}.`,
      toolInvocations: ctx.invocations,
    };
  }
  const sum = round2(hits.reduce((acc, r) => acc + foodSpend(r), 0));
  const rows = hits.map(
    (r) => `- **${merchantLabel(r.merchant_name, ctx.lang)}**: **${fmtMoney(r.currency, foodSpend(r))}** (${r.purchase_local_date}, ${formatPlatformLabel(r.platform)})${foodEvidenceTag(ctx.lang, r.food_evidence)}`,
  );
  // shortcut: only the top 50 receipts by amount are scanned; enough for a chat answer, add a min_total filter to list_receipts if users need more
  const capNote =
    res.items.length === 50
      ? id
        ? "\n\n_Aku memeriksa 50 struk teratas dulu ya._"
        : "\n\n_Checked the top 50 receipts._"
      : "";
  const header = id
    ? `Ada **${hits.length} struk** ${opLabel} **${bound}**${scope}, totalnya **${fmtMoney(filter.currency, sum)}**:`
    : `**${hits.length} receipt${hits.length === 1 ? "" : "s"}** ${opLabel} **${bound}**${scope}, **${fmtMoney(filter.currency, sum)}** in total:`;
  return { text: `${header}\n\n${rows.join("\n")}${capNote}`, toolInvocations: ctx.invocations };
}
