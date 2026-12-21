import { formatPlatformLabel } from "../../platforms";
import type { SpendingInsightsResult, SpendingSummaryResult } from "../../ports";
import {
  displayTopDishName,
  fmtMoney,
  formatHumanRange,
  formatCategory,
  formatMealPeriod,
  formatZeroNoiseBreakdown,
  itemPriceNote,
  merchantLabel,
  pendingFootnote,
  unsureFootnote,
} from "./presenter";
import { asksAverage, asksCount, extractCategory, extractMealPeriod } from "./nlu";
import { execTool, resolveOrReject, type HandlerContext, type PendingReceiptRow } from "./tool-runner";
import type { LocalAgentResponse } from "./types";

const countUnsure = (rows: SpendingSummaryResult["by_currency"]) => rows.reduce((n, c) => n + (c.unsure_count ?? 0), 0);

export async function handleIncludeUnverifiedTotal(ctx: HandlerContext): Promise<LocalAgentResponse> {
  let startDate: string;
  let endDate: string;
  let dateLabel: string;

  if (ctx.resolved.pendingScopeRange && !ctx.resolved.dateExpr) {
    startDate = ctx.resolved.pendingScopeRange.start_date;
    endDate = ctx.resolved.pendingScopeRange.end_date;
    dateLabel = formatHumanRange(ctx.resolved.pendingScopeRange, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
  } else {
    const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr ?? "this month", "call-resolve-inc");
    if (!resolved.ok) return resolved.response;
    startDate = resolved.range.start_date;
    endDate = resolved.range.end_date;
    dateLabel = formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
  }

  const summary = (await execTool(
    ctx.tools.get_spending_summary,
    { start_date: startDate, end_date: endDate, group_by: "none" },
    "call-inc-summary",
  )) as SpendingSummaryResult;
  ctx.invocations.push({
    toolName: "get_spending_summary",
    input: { start_date: startDate, end_date: endDate, group_by: "none" },
    output: summary,
  });

  const pendingRes = (await execTool(
    ctx.tools.list_receipts,
    { status: "needs_review", from: startDate, to: endDate, sort: "purchase_date", limit: 50 },
    "call-inc-pending",
  )) as { total: number; items: Array<PendingReceiptRow & { food_evidence?: string | null; non_food_amount?: number }> };
  ctx.invocations.push({
    toolName: "list_receipts",
    input: { status: "needs_review", from: startDate, to: endDate, sort: "purchase_date", limit: 50 },
    output: pendingRes,
  });

  const verifiedMap = new Map<string, { sum: number; count: number }>();
  for (const c of summary.by_currency) {
    verifiedMap.set(c.currency, { sum: c.grand_total, count: c.receipt_count });
  }
  const pendingMap = new Map<string, { sum: number; count: number }>();
  for (const r of pendingRes.items) {
    if (r.food_evidence === "not_food") continue;
    const foodSpend = Math.max(0, Math.round((r.total_amount - (r.non_food_amount ?? 0)) * 100) / 100);
    const cur = r.currency.toUpperCase();
    const prev = pendingMap.get(cur) ?? { sum: 0, count: 0 };
    pendingMap.set(cur, { sum: Math.round((prev.sum + foodSpend) * 100) / 100, count: prev.count + 1 });
  }

  const currencies = [...new Set([...verifiedMap.keys(), ...pendingMap.keys()])].sort();
  if (currencies.length === 0) {
    return {
      text:
        ctx.lang === "id"
          ? `Belum ada struk sama sekali (baik yang sudah maupun belum dicek) untuk **${dateLabel}**.`
          : `No receipts found (verified or pending) for **${dateLabel}**.`,
      toolInvocations: ctx.invocations,
    };
  }

  const lines = currencies.map((curr) => {
    const v = verifiedMap.get(curr) ?? { sum: 0, count: 0 };
    const p = pendingMap.get(curr) ?? { sum: 0, count: 0 };
    const combined = Math.round((v.sum + p.sum) * 100) / 100;
    if (ctx.lang === "id") {
      return `- **${curr}**: estimasi total **${fmtMoney(curr, combined)}** (${v.count} sudah dicek: ${fmtMoney(curr, v.sum)}, ${p.count} belum dicek: ${fmtMoney(curr, p.sum)})`;
    }
    return `- **${curr}**: estimated total **${fmtMoney(curr, combined)}** (${v.count} verified: ${fmtMoney(curr, v.sum)}, ${p.count} pending: ${fmtMoney(curr, p.sum)})`;
  });

  const cappedNote =
    pendingRes.total > pendingRes.items.length
      ? ctx.lang === "id"
        ? `\n\n_Catatan: perhitungan belum dicek baru mencakup ${pendingRes.items.length} dari ${pendingRes.total} struk._`
        : `\n\n_Note: pending sum includes the latest ${pendingRes.items.length} of ${pendingRes.total} pending receipts._`
      : "";

  const footer =
    ctx.lang === "id"
      ? "_Ini masih angka perkiraan ya, karena struk yang belum dicek bisa saja berubah setelah kamu konfirmasi di halaman **Receipts**._"
      : "_This is just an estimate, since pending receipts might change once you double-check them on **Receipts**._";

  return {
    text:
      ctx.lang === "id"
        ? `Kalau struk yang belum dicek ikut dihitung untuk **${dateLabel}**:\n\n${lines.join("\n")}${cappedNote}\n\n${footer}`
        : `If we include pending receipts for **${dateLabel}**:\n\n${lines.join("\n")}${cappedNote}\n\n${footer}`,
    toolInvocations: ctx.invocations,
  };
}

export async function handleComparePlatforms(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr ?? "all time", "call-resolve-cmp");
  if (!resolved.ok) return resolved.response;

  const summary = (await execTool(
    ctx.tools.get_spending_summary,
    {
      start_date: resolved.range.start_date,
      end_date: resolved.range.end_date,
      group_by: "platform",
      currency: ctx.resolved.currency ?? undefined,
    },
    "call-cmp-1",
  )) as SpendingSummaryResult;
  ctx.invocations.push({
    toolName: "get_spending_summary",
    input: { start_date: resolved.range.start_date, end_date: resolved.range.end_date, group_by: "platform" },
    output: summary,
  });

  const [p1, p2] = ctx.resolved.platforms;
  const currencies = [...new Set(summary.breakdown.map((b) => b.currency))];
  const lines: string[] = [];
  for (const c of currencies) {
    const r1 = summary.breakdown.find((b) => b.currency === c && b.group_key === p1);
    const r2 = summary.breakdown.find((b) => b.currency === c && b.group_key === p2);
    const t1 = r1?.grand_total ?? 0;
    const t2 = r2?.grand_total ?? 0;
    const c1 = r1?.receipt_count ?? 0;
    const c2 = r2?.receipt_count ?? 0;
    if (t1 === 0 && t2 === 0 && c1 === 0 && c2 === 0) continue;
    lines.push(
      `- **${c}**: ${formatPlatformLabel(p1!)} **${fmtMoney(c, t1)}** (${c1} ${ctx.lang === "id" ? "struk" : c1 === 1 ? "receipt" : "receipts"}) vs ${formatPlatformLabel(p2!)} **${fmtMoney(c, t2)}** (${c2} ${ctx.lang === "id" ? "struk" : c2 === 1 ? "receipt" : "receipts"})`,
    );
  }
  if (lines.length === 0) {
    return {
      text:
        ctx.lang === "id"
          ? `Belum ada struk terverifikasi untuk membandingkan **${formatPlatformLabel(p1!)}** dan **${formatPlatformLabel(p2!)}**.`
          : `No verified receipts found to compare **${formatPlatformLabel(p1!)}** vs **${formatPlatformLabel(p2!)}**.`,
      toolInvocations: ctx.invocations,
    };
  }
  const dateLabel = formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
  const header =
    ctx.lang === "id"
      ? `Perbandingan **${formatPlatformLabel(p1!)}** vs **${formatPlatformLabel(p2!)}** (${dateLabel}):`
      : `Here's how **${formatPlatformLabel(p1!)}** compares to **${formatPlatformLabel(p2!)}** (${dateLabel}):`;
  return { text: `${header}\n\n${lines.join("\n")}`, toolInvocations: ctx.invocations };
}

export async function handleFeesOrDiscounts(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr ?? "this month", "call-resolve-fee");
  if (!resolved.ok) return resolved.response;

  const summary = (await execTool(
    ctx.tools.get_spending_summary,
    {
      start_date: resolved.range.start_date,
      end_date: resolved.range.end_date,
      group_by: "none",
      merchant: ctx.resolved.merchant ?? undefined,
      platform: ctx.resolved.platforms[0] ?? undefined,
      currency: ctx.resolved.currency ?? undefined,
    },
    "call-sum-fee",
  )) as SpendingSummaryResult;
  ctx.invocations.push({
    toolName: "get_spending_summary",
    input: { start_date: resolved.range.start_date, end_date: resolved.range.end_date, group_by: "none" },
    output: summary,
  });

  const dateLabel = formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
  if (summary.by_currency.length === 0) {
    return {
      text:
        ctx.lang === "id"
          ? `Belum ada data struk untuk **${dateLabel}** ya.`
          : `No verified receipts logged for **${dateLabel}**.`,
      toolInvocations: ctx.invocations,
    };
  }

  if (ctx.resolved.intent === "discounts") {
    const active = summary.by_currency.filter((c) => c.discounts > 0);
    if (active.length === 0) {
      return {
        text:
          ctx.lang === "id"
            ? `Belum ada diskon yang tercatat untuk **${dateLabel}** ya.`
            : `No discounts logged for **${dateLabel}**.`,
        toolInvocations: ctx.invocations,
      };
    }
    const lines = active.map(
      (c) => `- **${c.currency}**: **${fmtMoney(c.currency, c.discounts)}** (${c.receipt_count} ${ctx.lang === "id" ? "struk" : c.receipt_count === 1 ? "receipt" : "receipts"})`,
    );
    const heading =
      ctx.lang === "id"
        ? `Total diskon yang kamu dapat (**${dateLabel}**):`
        : `Discounts you saved (**${dateLabel}**):`;
    return { text: `${heading}\n\n${lines.join("\n")}`, toolInvocations: ctx.invocations };
  }

  const lines = summary.by_currency.map((c) => {
    const totalOverhead = c.delivery_fees + c.service_fees + c.taxes + c.tips;
    const parts: string[] = [];
    if (c.delivery_fees > 0) parts.push(`${ctx.lang === "id" ? "ongkir" : "delivery"} ${fmtMoney(c.currency, c.delivery_fees)}`);
    if (c.service_fees > 0) parts.push(`${ctx.lang === "id" ? "layanan" : "service"} ${fmtMoney(c.currency, c.service_fees)}`);
    if (c.taxes > 0) parts.push(`${ctx.lang === "id" ? "pajak" : "tax"} ${fmtMoney(c.currency, c.taxes)}`);
    if (c.tips > 0) parts.push(`tip ${fmtMoney(c.currency, c.tips)}`);
    return `- **${c.currency}**: **${fmtMoney(c.currency, totalOverhead)}**${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
  });
  const heading =
    ctx.lang === "id"
      ? `Total ongkir, biaya layanan & pajak (**${dateLabel}**):`
      : `Your fees, tax & tip (**${dateLabel}**):`;
  return { text: `${heading}\n\n${lines.join("\n")}`, toolInvocations: ctx.invocations };
}

export async function handleInsights(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const defaultAllTime =
    ctx.resolved.intent === "insights_anomaly" ||
    ctx.resolved.intent === "insights_top_dishes" ||
    ctx.resolved.intent === "insights_meal";
  const categoryFilter = ctx.resolved.intent === "insights_category" ? extractCategory(ctx.question) : null;
  const expr = ctx.resolved.dateExpr ?? (defaultAllTime ? "all time" : categoryFilter ? "this month" : "last 30 days");
  const resolved = await resolveOrReject(ctx, expr, "call-resolve-ins");
  if (!resolved.ok) return resolved.response;

  const insights = (await execTool(
    ctx.tools.get_spending_insights,
    {
      start_date: resolved.range.start_date,
      end_date: resolved.range.end_date,
      currency: ctx.resolved.currency ?? undefined,
    },
    "call-insights-1",
  )) as SpendingInsightsResult;
  ctx.invocations.push({
    toolName: "get_spending_insights",
    input: { start_date: resolved.range.start_date, end_date: resolved.range.end_date },
    output: insights,
  });

  const dateLabel = formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
  if (ctx.resolved.intent === "insights_category" && categoryFilter) {
    const rows = insights.category_totals.filter((c) => c.category === categoryFilter);
    const label = formatCategory(categoryFilter, ctx.lang);
    if (rows.length === 0) {
      return {
        text:
          ctx.lang === "id"
            ? `Belum ada pengeluaran **${label.toLowerCase()}** untuk **${dateLabel}** ya.`
            : `No **${label.toLowerCase()}** spending logged for **${dateLabel}**.`,
        toolInvocations: ctx.invocations,
      };
    }
    const lines = rows.map((r) => `- **${fmtMoney(r.currency, r.amount)}**`);
    return {
      text:
        ctx.lang === "id"
          ? `Pengeluaran **${label.toLowerCase()}** kamu (**${dateLabel}**), ${itemPriceNote(ctx.lang)}:\n\n${lines.join("\n")}`
          : `Your **${label.toLowerCase()}** spending (**${dateLabel}**), ${itemPriceNote(ctx.lang)}:\n\n${lines.join("\n")}`,
      toolInvocations: ctx.invocations,
    };
  }

  if (ctx.resolved.intent === "insights_category") {
    if (insights.category_totals.length === 0) {
      return {
        text: ctx.lang === "id" ? `Belum ada data kategori untuk **${dateLabel}** ya.` : `No category data for **${dateLabel}**.`,
        toolInvocations: ctx.invocations,
      };
    }
    const byCurr = new Map<string, Array<{ category: string; amount: number }>>();
    for (const c of insights.category_totals) {
      const list = byCurr.get(c.currency) ?? [];
      list.push({ category: c.category, amount: c.amount });
      byCurr.set(c.currency, list);
    }
    const sections = [...byCurr.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([curr, rows]) => `**${curr}**\n${rows.map((r) => `- ${formatCategory(r.category, ctx.lang)}: **${fmtMoney(curr, r.amount)}**`).join("\n")}`);
    return {
      text: `${ctx.lang === "id" ? "Pengeluaran per kategori" : "Spending by category"} (**${dateLabel}**):\n\n${sections.join("\n\n")}`,
      toolInvocations: ctx.invocations,
    };
  }

  if (ctx.resolved.intent === "insights_top_dishes") {
    const rawItems = insights.top_items ?? [];
    if (rawItems.length === 0) {
      return {
        text:
          ctx.lang === "id"
            ? `Belum ada catatan menu untuk **${dateLabel}** ya.`
            : `No dish history logged for **${dateLabel}** yet.`,
        toolInvocations: ctx.invocations,
      };
    }

    // Merge identical canonical dish names across currencies ONLY for order/qty counts; keep spend isolated per currency.
    const merged = new Map<
      string,
      {
        dish_name: string;
        category: string;
        order_count: number;
        total_quantity: number;
        spendByCurrency: Map<string, number>;
        examples: Set<string>;
      }
    >();
    for (const row of rawItems) {
      const key = `${row.dish_name.toLowerCase()}::${row.category}`;
      const existing = merged.get(key) ?? {
        dish_name: row.dish_name,
        category: row.category,
        order_count: 0,
        total_quantity: 0,
        spendByCurrency: new Map<string, number>(),
        examples: new Set<string>(),
      };
      existing.order_count += row.order_count;
      existing.total_quantity = Math.round((existing.total_quantity + row.total_quantity) * 100) / 100;
      existing.spendByCurrency.set(
        row.currency,
        Math.round(((existing.spendByCurrency.get(row.currency) ?? 0) + row.total_spent) * 100) / 100,
      );
      for (const ex of row.sample_items) existing.examples.add(ex);
      merged.set(key, existing);
    }

    const allRanked = [...merged.values()].sort(
      (a, b) => b.order_count - a.order_count || b.total_quantity - a.total_quantity,
    );

    const lowerQ = ctx.question.toLowerCase();
    const wantsDrinkOnly =
      /\b(?:minum(?:an)?|drinks?|beverages?)\b/i.test(lowerQ) &&
      !/\b(?:makan(?:an)?|food|dish(?:es)?|meal(?:s)?)\b/i.test(lowerQ);
    const wantsFoodOnly =
      /\b(?:makan(?:an)?|food|dish(?:es)?|meal(?:s)?)\b/i.test(lowerQ) &&
      !/\b(?:minum(?:an)?|drinks?|beverages?)\b/i.test(lowerQ);

    const mainList = wantsDrinkOnly
      ? allRanked.filter((r) => r.category === "beverage")
      : wantsFoodOnly
        ? allRanked.filter((r) => r.category !== "beverage")
        : allRanked;
    const shown = (mainList.length > 0 ? mainList : allRanked).slice(0, 5);

    const rows = shown.map((item, idx) => {
      const label = displayTopDishName(item.dish_name, ctx.lang);
      const spendLabel = [...item.spendByCurrency.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([curr, amt]) => fmtMoney(curr, amt))
        .join(" + ");
      const qtyStr = Number.isInteger(item.total_quantity)
        ? String(item.total_quantity)
        : item.total_quantity.toFixed(1);
      const diffExamples = [...item.examples]
        .filter((ex) => ex.trim().toLowerCase() !== label.trim().toLowerCase())
        .slice(0, 2);
      const mainLine =
        ctx.lang === "id"
          ? `${idx + 1}. **${label}**: **${item.order_count} kali pesan** (${qtyStr} item, ${spendLabel})`
          : `${idx + 1}. **${label}**: **${item.order_count} order${item.order_count === 1 ? "" : "s"}** (${qtyStr} item${item.total_quantity === 1 ? "" : "s"}, ${spendLabel})`;
      const exLine =
        diffExamples.length > 0
          ? ctx.lang === "id"
            ? `\n   Contoh: ${diffExamples.join(", ")}`
            : `\n   e.g. ${diffExamples.join(", ")}`
          : "";
      return `${mainLine}${exLine}`;
    });

    const topBev = wantsFoodOnly ? allRanked.find((r) => r.category === "beverage" && r.order_count >= 2) : undefined;
    const bevNote = topBev
      ? ctx.lang === "id"
        ? `\n\n_Untuk minuman, yang paling sering kamu pesan itu **${displayTopDishName(topBev.dish_name, ctx.lang)}** (${topBev.order_count} kali pesan)._`
        : `\n\n_For drinks, your most ordered is **${displayTopDishName(topBev.dish_name, ctx.lang)}** (${topBev.order_count} orders)._`
      : "";

    const header =
      ctx.lang === "id"
        ? wantsDrinkOnly
          ? `Minuman yang paling sering kamu pesan (**${dateLabel}**):`
          : wantsFoodOnly
            ? `Makanan yang paling sering kamu makan (**${dateLabel}**):`
            : `Menu yang paling sering kamu pesan (**${dateLabel}**):`
        : wantsDrinkOnly
          ? `Drinks you order most often (**${dateLabel}**):`
          : wantsFoodOnly
            ? `Foods you eat most often (**${dateLabel}**):`
            : `Items you order most often (**${dateLabel}**):`;
    return { text: `${header}\n\n${rows.join("\n")}${bevNote}`, toolInvocations: ctx.invocations };
  }

  if (ctx.resolved.intent === "insights_meal") {
    const rows = insights.meal_period_split.map(
      (m) => `- ${formatMealPeriod(m.meal_period, ctx.lang)}: **${m.count}** ${ctx.lang === "id" ? "struk" : m.count === 1 ? "receipt" : "receipts"}`,
    );
    const askedSpend =
      extractMealPeriod(ctx.question) !== null &&
      /\b(?:spend|spent|spending|cost|how\s+much|habis|pengeluaran|berapa|biaya)\b/i.test(ctx.question);
    const spendNote = askedSpend
      ? ctx.lang === "id"
        ? "Aku belum mencatat pengeluaran per waktu makan (sarapan, makan siang, makan malam), jadi daripada salah hitung, ini jumlah struk per waktu makan dulu ya.\n\n"
        : "I don't track spending per meal time (breakfast, lunch, dinner) yet, so rather than guess, here's how many receipts fall in each meal time.\n\n"
      : "";
    return {
      text:
        rows.length > 0
          ? `${spendNote}${ctx.lang === "id" ? "Waktu makan paling sering kamu" : "When you usually eat"} (**${dateLabel}**):\n\n${rows.join("\n")}`
          : ctx.lang === "id"
            ? `Belum ada data waktu makan untuk **${dateLabel}** ya.`
            : `No meal-time data for **${dateLabel}**.`,
      toolInvocations: ctx.invocations,
    };
  }

  if (ctx.resolved.intent === "insights_anomaly") {
    if (insights.anomalies.length === 0) {
      return {
        text:
          ctx.lang === "id"
            ? `Aman, nggak ada lonjakan pengeluaran yang janggal untuk **${dateLabel}**.`
            : `Looks steady, no unusual spending spikes for **${dateLabel}**.`,
        toolInvocations: ctx.invocations,
      };
    }
    const rows = insights.anomalies.map(
      (a) => `- **${merchantLabel(a.merchant_name, ctx.lang)}** (${a.purchase_local_date}): **${fmtMoney(a.currency, a.total_amount)}**`,
    );
    return {
      text: `${ctx.lang === "id" ? "Ada beberapa transaksi yang lebih tinggi dari biasanya" : "A few orders stood out as higher than usual"} (**${dateLabel}**):\n\n${rows.join("\n")}`,
      toolInvocations: ctx.invocations,
    };
  }

  // "Where did my money go?": exact SQL totals first, then where they went (merchants, categories, fees).
  const sumInput = {
    start_date: resolved.range.start_date,
    end_date: resolved.range.end_date,
    group_by: "none" as const,
    currency: ctx.resolved.currency ?? undefined,
  };
  const summary = (await execTool(ctx.tools.get_spending_summary, sumInput, "call-ins-total")) as SpendingSummaryResult;
  ctx.invocations.push({ toolName: "get_spending_summary", input: sumInput, output: summary });

  const id = ctx.lang === "id";
  if (summary.by_currency.length === 0) {
    return {
      text: id
        ? `Belum ada pengeluaran makan yang terverifikasi untuk **${dateLabel}** ya.${pendingFootnote(ctx.lang, summary.pending_review_count)}`
        : `No verified food spending for **${dateLabel}** yet.${pendingFootnote(ctx.lang, summary.pending_review_count)}`,
      toolInvocations: ctx.invocations,
    };
  }
  const totalLines = summary.by_currency.map(
    (c) => `- **${fmtMoney(c.currency, c.grand_total)}** (${c.receipt_count} ${id ? "struk" : c.receipt_count === 1 ? "receipt" : "receipts"})`,
  );
  const topLines = insights.top_merchants
    .slice(0, 5)
    .map((m) => `- ${merchantLabel(m.merchant_name, ctx.lang)}: **${fmtMoney(m.currency, m.total_spent)}** (${m.visits} ${id ? "kali" : m.visits === 1 ? "visit" : "visits"})`);
  const catLines = [...insights.category_totals]
    .sort((a, b) => a.currency.localeCompare(b.currency) || b.amount - a.amount)
    .map((c) => `- ${formatCategory(c.category, ctx.lang)}: **${fmtMoney(c.currency, c.amount)}**`);
  const feeLines = insights.fee_leakage_by_currency
    .filter((f) => f.total_fees > 0)
    .map((f) =>
      id
        ? `- **${fmtMoney(f.currency, f.total_fees)}**, sekitar ${f.fee_leakage_pct}% dari harga makanan`
        : `- **${fmtMoney(f.currency, f.total_fees)}**, about ${f.fee_leakage_pct}% on top of the food itself`,
    );
  const sections = id
    ? [
        `Ini ke mana uang makan kamu pergi (**${dateLabel}**):`,
        `**Total**\n${totalLines.join("\n")}`,
        `**Paling banyak ke**\n${topLines.join("\n") || "- Belum ada"}`,
        catLines.length ? `**Per kategori** (${itemPriceNote(ctx.lang)})\n${catLines.join("\n")}` : "",
        feeLines.length ? `**Ongkir, biaya layanan & pajak**\n${feeLines.join("\n")}` : "",
      ]
    : [
        `Here's where your food money went (**${dateLabel}**):`,
        `**Total**\n${totalLines.join("\n")}`,
        `**Top merchants**\n${topLines.join("\n") || "- None"}`,
        catLines.length ? `**By category** (${itemPriceNote(ctx.lang)})\n${catLines.join("\n")}` : "",
        feeLines.length ? `**Fees, service & tax**\n${feeLines.join("\n")}` : "",
      ];
  return {
    text: `${sections.filter(Boolean).join("\n\n")}${unsureFootnote(ctx.lang, countUnsure(summary.by_currency))}${pendingFootnote(ctx.lang, summary.pending_review_count)}`,
    toolInvocations: ctx.invocations,
  };
}

export async function handleExpenses(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const defaultExpr = ctx.resolved.merchant || ctx.resolved.platforms.length > 0 ? "all time" : "this month";
  const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr ?? defaultExpr, "call-resolve-exp");
  if (!resolved.ok) return resolved.response;

  const summary = (await execTool(
    ctx.tools.get_spending_summary,
    {
      start_date: resolved.range.start_date,
      end_date: resolved.range.end_date,
      group_by: "merchant",
      merchant: ctx.resolved.merchant ?? undefined,
      platform: ctx.resolved.platforms[0] ?? undefined,
      currency: ctx.resolved.currency ?? undefined,
    },
    "call-sum-exp",
  )) as SpendingSummaryResult;
  ctx.invocations.push({
    toolName: "get_spending_summary",
    input: {
      start_date: resolved.range.start_date,
      end_date: resolved.range.end_date,
      group_by: "merchant",
      ...(ctx.resolved.merchant ? { merchant: ctx.resolved.merchant } : {}),
      ...(ctx.resolved.platforms[0] ? { platform: ctx.resolved.platforms[0] } : {}),
    },
    output: summary,
  });

  const dateLabel = formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
  const scopeParts: string[] = [];
  if (ctx.resolved.merchant) scopeParts.push(ctx.resolved.merchant);
  if (ctx.resolved.platforms[0]) scopeParts.push(formatPlatformLabel(ctx.resolved.platforms[0]));
  if (ctx.resolved.currency) scopeParts.push(ctx.resolved.currency);
  const scopeSuffix = scopeParts.length > 0 ? ` (${scopeParts.join(" • ")})` : "";

  if (summary.by_currency.length === 0) {
    const yearsNote =
      resolved.range.other_years_with_data && resolved.range.other_years_with_data.length > 0
        ? ctx.lang === "id"
          ? ` Ada data di tahun lain untuk tanggal yang sama: ${resolved.range.other_years_with_data.join(", ")}.`
          : ` There's also data for that same date in ${resolved.range.other_years_with_data.join(", ")}.`
        : "";
    const pendingNote =
      summary.pending_review_count > 0
        ? ctx.lang === "id"
          ? ` (${summary.pending_review_count} struk masih menunggu dicek.)`
          : ` (${summary.pending_review_count} receipt${summary.pending_review_count === 1 ? "" : "s"} still waiting for review.)`
        : "";
    return {
      text:
        ctx.lang === "id"
          ? `Belum ada pengeluaran makan untuk **${dateLabel}**${scopeSuffix}.${yearsNote}${pendingNote}`
          : `No food spending logged for **${dateLabel}**${scopeSuffix}.${yearsNote}${pendingNote}`,
      toolInvocations: ctx.invocations,
    };
  }

  const MAX_MERCHANTS_SHOWN = 8;
  const blocks = summary.by_currency.map((c) => {
    const breakdownLine = formatZeroNoiseBreakdown(c, ctx.lang);
    const currencyMerchants = summary.breakdown.filter((b) => b.currency === c.currency);
    const shownMerch = currencyMerchants
      .slice(0, MAX_MERCHANTS_SHOWN)
      .map(
        (b) =>
          `  - ${merchantLabel(b.group_key, ctx.lang)}: **${fmtMoney(c.currency, b.grand_total)}** (${b.receipt_count} ${ctx.lang === "id" ? "struk" : b.receipt_count === 1 ? "receipt" : "receipts"})`,
      );
    if (currencyMerchants.length > MAX_MERCHANTS_SHOWN) {
      const rem = currencyMerchants.length - MAX_MERCHANTS_SHOWN;
      shownMerch.push(
        ctx.lang === "id" ? `  - _…dan ${rem} merchant lainnya_` : `  - _…and ${rem} more merchant${rem === 1 ? "" : "s"}_`,
      );
    }
    return ctx.lang === "id"
      ? `- **${c.currency}**: total **${fmtMoney(c.currency, c.grand_total)}** (${c.receipt_count} struk)${breakdownLine}\n${shownMerch.join("\n")}`
      : `- **${c.currency}**: total **${fmtMoney(c.currency, c.grand_total)}** (${c.receipt_count} receipt${c.receipt_count === 1 ? "" : "s"})${breakdownLine}\n${shownMerch.join("\n")}`;
  });

  const yearsNote =
    resolved.range.other_years_with_data && resolved.range.other_years_with_data.length > 0
      ? ctx.lang === "id"
        ? `\n\n_Catatan: ada struk di tanggal yang sama pada tahun lain: ${resolved.range.other_years_with_data.join(", ")}._`
        : `\n\n_Heads up: also found receipts for this same date in ${resolved.range.other_years_with_data.join(", ")}._`
      : "";
  const pendingNote =
    unsureFootnote(ctx.lang, countUnsure(summary.by_currency)) + pendingFootnote(ctx.lang, summary.pending_review_count);
  const header =
    ctx.lang === "id"
      ? `Total pengeluaran makan kamu (**${dateLabel}**)${scopeSuffix}:`
      : `Your food spending for **${dateLabel}**${scopeSuffix}:`;

  // Count / average questions get the number first; the breakdown below still shows where it came from.
  let lead = "";
  if (asksCount(ctx.question)) {
    const n = summary.by_currency.reduce((acc, c) => acc + c.receipt_count, 0);
    const where = ctx.resolved.merchant ?? (ctx.resolved.platforms[0] ? formatPlatformLabel(ctx.resolved.platforms[0]) : null);
    lead =
      ctx.lang === "id"
        ? where
          ? `Kamu pesan di **${where}** **${n} kali** (${dateLabel}).\n\n`
          : `Kamu punya **${n} struk** makan (${dateLabel}).\n\n`
        : where
          ? `You ordered from **${where}** **${n} time${n === 1 ? "" : "s"}** (${dateLabel}).\n\n`
          : `You have **${n} receipt${n === 1 ? "" : "s"}** (${dateLabel}).\n\n`;
  } else if (asksAverage(ctx.question)) {
    const avgs = summary.by_currency
      .filter((c) => c.receipt_count > 0)
      .map((c) => `**${fmtMoney(c.currency, Math.round((c.grand_total / c.receipt_count) * 100) / 100)}**`);
    lead =
      ctx.lang === "id"
        ? `Rata-rata per struk (${dateLabel}): ${avgs.join(" dan ")}.\n\n`
        : `Average per receipt (${dateLabel}): ${avgs.join(" and ")}.\n\n`;
  }
  return { text: `${lead}${header}\n\n${blocks.join("\n\n")}${yearsNote}${pendingNote}`, toolInvocations: ctx.invocations };
}
