import { SUPPORTED_CURRENCIES } from "../../currencies";
import type { FoodEvidence } from "../../cv/food-evidence";
import { addDaysToIsoDate, type ResolvedDateRange } from "../../dates/resolve";
import { formatPlatformLabel } from "../../platforms";
import type { FoodSearchResult } from "../../ports";
import {
  displayFoodName,
  fmtMoney,
  formatHumanDate,
  formatHumanRange,
  formatInlineDateTime,
  formatItemSummary,
  formatCategory,
  foodEvidenceTag,
  foodScopeNote,
  formatTimeSuffix,
  itemPriceNote,
  merchantLabel,
} from "./presenter";
import { asksCount, extractCategory, partitionFoodMatches } from "./nlu";
import { daysBetween, execTool, resolveOrReject, type HandlerContext, type PendingReceiptRow } from "./tool-runner";
import type { LocalAgentResponse } from "./types";

const foodSpendOf = (r: { total_amount: number; non_food_amount?: number }): number =>
  Math.max(0, Math.round((r.total_amount - (r.non_food_amount ?? 0)) * 100) / 100);

export async function handleExtremes(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const isMax = ctx.resolved.intent === "extremes_max";
  let range: ResolvedDateRange | null = null;
  if (ctx.resolved.dateExpr) {
    const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr, "call-resolve-ext");
    if (!resolved.ok) return resolved.response;
    range = resolved.range;
  }
  const scope = range
    ? formatHumanRange(range, ctx.todayIso, ctx.yesterdayIso, ctx.lang)
    : ctx.lang === "id"
      ? "sejauh ini"
      : "so far";

  // A dish ("cheapest coffee") ranks items by price per unit, not whole receipts.
  if (ctx.resolved.foodQuery) {
    const input = { query: ctx.resolved.foodQuery, start_date: range?.start_date, end_date: range?.end_date, limit: 25 };
    const searchRes = (await execTool(ctx.tools.search_food_purchases, input, "call-ext-dish")) as FoodSearchResult;
    ctx.invocations.push({ toolName: "search_food_purchases", input, output: searchRes });
    const { exact } = partitionFoodMatches(searchRes.matches, ctx.resolved.foodQuery, ctx.resolved.merchant);
    const foodLabel = displayFoodName(ctx.resolved.foodQuery, ctx.lang);
    const unit = (m: FoodSearchResult["matches"][number]) => Math.round((m.line_total / Math.max(m.quantity, 1)) * 100) / 100;
    const lines: string[] = [];
    for (const c of SUPPORTED_CURRENCIES) {
      const pick = exact
        .filter((m) => m.currency.toUpperCase() === c)
        .sort((a, b) => (isMax ? unit(b) - unit(a) : unit(a) - unit(b)))[0];
      if (!pick) continue;
      lines.push(
        ctx.lang === "id"
          ? `- **${c}**: ${pick.raw_name} di **${merchantLabel(pick.merchant_name, ctx.lang)}**, **${fmtMoney(c, unit(pick))}** per item (${pick.purchase_local_date})`
          : `- **${c}**: ${pick.raw_name} at **${merchantLabel(pick.merchant_name, ctx.lang)}**, **${fmtMoney(c, unit(pick))}** each (${pick.purchase_local_date})`,
      );
    }
    if (lines.length === 0) {
      return {
        text: ctx.lang === "id" ? `Belum ada catatan pembelian **${foodLabel}** (${scope}) ya.` : `No **${foodLabel}** purchases logged (${scope}).`,
        toolInvocations: ctx.invocations,
      };
    }
    const title =
      ctx.lang === "id"
        ? `**${foodLabel}** ${isMax ? "paling mahal" : "paling murah"} yang kamu beli (${scope}):`
        : `Your ${isMax ? "priciest" : "cheapest"} **${foodLabel}** (${scope}):`;
    return { text: `${title}\n\n${lines.join("\n")}`, toolInvocations: ctx.invocations };
  }

  // "priciest drink": ranking a whole category needs item-level sorting the tools don't offer; say so instead of ranking receipts.
  const category = extractCategory(ctx.question);
  if (category) {
    const label = formatCategory(category, ctx.lang).toLowerCase();
    return {
      text:
        ctx.lang === "id"
          ? `Aku belum bisa mengurutkan semua **${label}** sekaligus. Coba sebut menunya, misalnya *"kopi paling mahal"* atau *"teh paling murah"*, atau tanya *"transaksi paling mahal"* untuk struk termahal.`
          : `I can't rank all **${label}** at once yet. Name the item instead, like *"priciest coffee"* or *"cheapest tea"*, or ask *"most expensive meal"* for your priciest receipt.`,
      toolInvocations: ctx.invocations,
    };
  }

  const sort = isMax ? ("total_desc" as const) : ("total_asc" as const);
  const targetCurrencies = ctx.resolved.currency ? [ctx.resolved.currency] : [...SUPPORTED_CURRENCIES];
  const blocks: string[] = [];
  for (const c of targetCurrencies) {
    const input = {
      status: "verified" as const,
      currency: c,
      merchant: ctx.resolved.merchant ?? undefined,
      platform: ctx.resolved.platforms[0] ?? undefined,
      from: range?.start_date,
      to: range?.end_date,
      sort,
      limit: 50,
    };
    const res = (await execTool(ctx.tools.list_receipts, input, `call-ext-${c}`)) as {
      items: Array<PendingReceiptRow & { food_evidence?: FoodEvidence | null; non_food_amount?: number }>;
    };
    ctx.invocations.push({ toolName: "list_receipts", input, output: res });
    const foodRows = res.items
      .filter((r) => r.food_evidence !== "not_food")
      .sort((a, b) => (isMax ? foodSpendOf(b) - foodSpendOf(a) : foodSpendOf(a) - foodSpendOf(b)));
    const top = foodRows[0];
    if (!top) continue;
    blocks.push(
      `- **${c}**: **${merchantLabel(top.merchant_name, ctx.lang)}** (**${fmtMoney(top.currency, foodSpendOf(top))}**, ${top.purchase_local_date}, ${formatPlatformLabel(top.platform)})${foodEvidenceTag(ctx.lang, top.food_evidence)}`,
    );
  }
  if (blocks.length === 0) {
    return {
      text:
        ctx.lang === "id"
          ? `Belum ada struk terverifikasi (${scope}) nih.`
          : `No verified receipts (${scope}) yet.`,
      toolInvocations: ctx.invocations,
    };
  }
  const title = isMax
    ? ctx.lang === "id"
      ? `Transaksi makan paling besar kamu (${scope}):`
      : `Your priciest meal (${scope}):`
    : ctx.lang === "id"
      ? `Transaksi makan paling hemat kamu (${scope}):`
      : `Your most budget-friendly meal (${scope}):`;
  return { text: `${title}\n\n${blocks.join("\n")}`, toolInvocations: ctx.invocations };
}

export async function handleLatestMeal(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const listInput = {
    status: "verified" as const,
    currency: ctx.resolved.currency ?? undefined,
    merchant: ctx.resolved.merchant ?? undefined,
    platform: ctx.resolved.platforms[0] ?? undefined,
    sort: "purchase_date" as const,
    limit: 1,
  };
  const listRes = (await execTool(ctx.tools.list_receipts, listInput, "call-latest-meal-1")) as {
    items: Array<PendingReceiptRow & { purchase_local_time: string | null }>;
  };
  ctx.invocations.push({ toolName: "list_receipts", input: listInput, output: listRes });

  if (listRes.items.length === 0) {
    const pendingRes = (await execTool(
      ctx.tools.list_receipts,
      { status: "needs_review", sort: "purchase_date", limit: 1 },
      "call-latest-meal-pending",
    )) as { total: number };
    ctx.invocations.push({
      toolName: "list_receipts",
      input: { status: "needs_review", sort: "purchase_date", limit: 1 },
      output: pendingRes,
    });
    if (pendingRes.total > 0) {
      return {
        text:
          ctx.lang === "id"
            ? `Belum ada struk yang selesai dicek nih. Masih ada **${pendingRes.total} struk** yang menunggu review di halaman **Receipts**.`
            : `No verified receipts yet. You've got **${pendingRes.total} receipt${pendingRes.total === 1 ? "" : "s"}** waiting for review on **Receipts**.`,
        toolInvocations: ctx.invocations,
      };
    }
    return {
      text: ctx.lang === "id" ? "Belum ada catatan makan yang tersimpan nih." : "No verified receipts yet.",
      toolInvocations: ctx.invocations,
    };
  }

  type DayReceipt = {
    receipt_id: string;
    merchant_name: string;
    platform: string;
    purchase_local_date: string;
    purchase_local_time: string | null;
    currency: string;
    total_amount: number;
    non_food_amount?: number;
    food_evidence: FoodEvidence;
    items: Array<{ raw_name: string; quantity: number; line_total: number }>;
  };
  const id = ctx.lang === "id";
  const fetchDay = async (date: string, hop: number) => {
    const input = { start_date: date, end_date: date, include_unverified: false };
    const res = (await execTool(ctx.tools.get_food_purchases_by_date_range, input, `call-latest-meal-day-${hop}`)) as {
      pending_review_count: number;
      receipts: DayReceipt[];
    };
    ctx.invocations.push({ toolName: "get_food_purchases_by_date_range", input, output: res });
    const filtered = res.receipts.filter((r) => {
      if (ctx.resolved.currency && r.currency.toUpperCase() !== ctx.resolved.currency) return false;
      if (ctx.resolved.platforms[0] && r.platform !== ctx.resolved.platforms[0]) return false;
      if (ctx.resolved.merchant && !r.merchant_name.toLowerCase().includes(ctx.resolved.merchant.toLowerCase())) return false;
      return true;
    });
    const rows = filtered.sort((a, b) =>
      (b.purchase_local_time ?? "").localeCompare(a.purchase_local_time ?? ""),
    );
    return { rows, pending: res.pending_review_count };
  };
  const previousDate = async (before: string, hop: number): Promise<string | null> => {
    const input = { ...listInput, to: addDaysToIsoDate(before, -1) };
    const res = (await execTool(ctx.tools.list_receipts, input, `call-latest-meal-prev-${hop}`)) as {
      items: Array<{ purchase_local_date: string }>;
    };
    ctx.invocations.push({ toolName: "list_receipts", input, output: res });
    const next = res.items[0]?.purchase_local_date ?? null;
    return next && next < before ? next : null;
  };

  // Walk back day by day: skip receipts that are clearly not food, hedge on ones we can't confirm.
  // shortcut: stops after 5 receipt days, raise if users log many non-food bills in a row.
  const MAX_DAYS = 5;
  const skipped: DayReceipt[] = [];
  let unsure: { date: string; rows: DayReceipt[] } | null = null;
  let food: { date: string; rows: DayReceipt[] } | null = null;
  let firstPending = 0;
  let date: string | null = listRes.items[0]!.purchase_local_date;
  for (let hop = 0; date && hop < MAX_DAYS && !food; hop++) {
    const day = await fetchDay(date, hop);
    if (hop === 0) firstPending = day.pending;
    const foodRows = day.rows.filter((r) => r.food_evidence === "food");
    const unsureRows = day.rows.filter((r) => r.food_evidence === "unsure");
    if (!food && !unsure) skipped.push(...day.rows.filter((r) => r.food_evidence === "not_food"));
    if (foodRows.length > 0) {
      // Same-day unsure receipts stay in the list, marked, unless an earlier day already holds the unsure answer.
      food = { date, rows: unsure ? foodRows : [...foodRows, ...unsureRows] };
    } else if (unsureRows.length > 0 && !unsure) {
      unsure = { date, rows: unsureRows };
    }
    if (!food) date = await previousDate(date, hop);
  }

  const pendingNote =
    firstPending > 0
      ? id
        ? `\n\n_Catatan: masih ada ${firstPending} struk lain di tanggal ini yang menunggu dicek, jadi belum masuk hitungan ya._`
        : `\n\n_Heads up: ${firstPending} more receipt${firstPending === 1 ? "" : "s"} from this date ${firstPending === 1 ? "is" : "are"} still waiting for review, so ${firstPending === 1 ? "it isn't" : "they aren't"} counted yet._`
      : "";
  const skippedNote = foodScopeNote(ctx.lang, { skippedMerchants: skipped });
  const unsureTag = id ? " _(belum yakin ini makanan)_" : " _(not sure this is food)_";
  const row = (r: DayReceipt, tag: boolean) =>
    `- **${merchantLabel(r.merchant_name, ctx.lang)}** (${formatTimeSuffix(r.purchase_local_time, ctx.lang)}, ${formatPlatformLabel(r.platform)}): ${formatItemSummary(r.items, r.currency, foodSpendOf(r))}${tag && r.food_evidence === "unsure" ? unsureTag : ""}`;
  const block = (b: { date: string; rows: DayReceipt[] }, tag: boolean) =>
    `**${formatHumanDate(b.date, ctx.todayIso, ctx.yesterdayIso, ctx.lang)}**\n${b.rows.map((r) => row(r, tag)).join("\n")}`;

  if (food && !unsure) {
    if (food.rows.length === 1) {
      const r = food.rows[0]!;
      const whenLabel = formatInlineDateTime(food.date, r.purchase_local_time, ctx.todayIso, ctx.yesterdayIso, ctx.lang, true);
      const itemSummary = formatItemSummary(r.items, r.currency, foodSpendOf(r));
      const lead = id
        ? `Terakhir kamu pesan di **${merchantLabel(r.merchant_name, ctx.lang)}** lewat ${formatPlatformLabel(r.platform)} (${whenLabel}):`
        : `Your last meal was from **${merchantLabel(r.merchant_name, ctx.lang)}** via ${formatPlatformLabel(r.platform)} (${whenLabel}):`;
      return { text: `${lead}\n\n- ${itemSummary}${pendingNote}${skippedNote}`, toolInvocations: ctx.invocations };
    }
    const humanDate = formatHumanDate(food.date, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
    const rows = food.rows.map((r) => row(r, true));
    return {
      text: id
        ? `Terakhir kamu makan **${humanDate}** (${food.rows.length} pesanan):\n\n${rows.join("\n")}${pendingNote}${skippedNote}`
        : `Your latest meals on **${humanDate}** (${food.rows.length} orders):\n\n${rows.join("\n")}${pendingNote}${skippedNote}`,
      toolInvocations: ctx.invocations,
    };
  }

  if (unsure) {
    const lead = id
      ? `Aku belum yakin struk terbaru kamu ini makanan, tapi ini pengeluaran terakhir kamu:\n\n${block(unsure, false)}`
      : `I'm not sure your latest receipt is food, but this is your latest spend:\n\n${block(unsure, false)}`;
    const confirmed = food
      ? id
        ? `\n\nMakan terakhir yang jelas tercatat:\n\n${block(food, true)}`
        : `\n\nYour last confirmed meal:\n\n${block(food, true)}`
      : "";
    return { text: `${lead}${confirmed}${pendingNote}${skippedNote}`, toolInvocations: ctx.invocations };
  }

  return {
    text: id
      ? `Aku belum nemu struk makanan di catatan terbaru kamu.${skippedNote}`
      : `I couldn't find a food receipt among your latest records.${skippedNote}`,
    toolInvocations: ctx.invocations,
  };
}

export async function handleLatest(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const res = (await execTool(
    ctx.tools.list_receipts,
    { status: "verified", currency: ctx.resolved.currency ?? undefined, sort: "purchase_date", limit: 3 },
    "call-latest-1",
  )) as { items: Array<PendingReceiptRow & { purchase_local_time: string | null; food_evidence?: FoodEvidence | null; non_food_amount?: number }> };
  ctx.invocations.push({
    toolName: "list_receipts",
    input: { status: "verified", sort: "purchase_date", limit: 3 },
    output: res,
  });
  if (res.items.length === 0) {
    return {
      text: ctx.lang === "id" ? "Belum ada catatan struk yang terverifikasi nih." : "No verified receipts yet.",
      toolInvocations: ctx.invocations,
    };
  }
  const rows = res.items.map((r) => {
    const whenLabel = formatInlineDateTime(r.purchase_local_date, r.purchase_local_time, ctx.todayIso, ctx.yesterdayIso, ctx.lang, false);
    const tag = foodEvidenceTag(ctx.lang, r.food_evidence);
    return `- **${merchantLabel(r.merchant_name, ctx.lang)}**: **${fmtMoney(r.currency, foodSpendOf(r))}** (${whenLabel}, ${formatPlatformLabel(r.platform)})${tag}`;
  });
  return {
    text:
      ctx.lang === "id"
        ? `Ini ${res.items.length} struk terbaru kamu:\n\n${rows.join("\n")}`
        : `Here are your ${res.items.length} most recent receipts:\n\n${rows.join("\n")}`,
    toolInvocations: ctx.invocations,
  };
}

export async function handleDishSpend(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const foodQuery = ctx.resolved.foodQuery!;
  let resolvedRange: ResolvedDateRange | null = null;
  if (ctx.resolved.dateExpr) {
    const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr, "call-resolve-dish");
    if (!resolved.ok) return resolved.response;
    resolvedRange = resolved.range;
  }

  const searchRes = (await execTool(
    ctx.tools.search_food_purchases,
    { query: foodQuery, start_date: resolvedRange?.start_date, end_date: resolvedRange?.end_date, limit: 25 },
    "call-dish-search",
  )) as FoodSearchResult;
  ctx.invocations.push({
    toolName: "search_food_purchases",
    input: { query: foodQuery, start_date: resolvedRange?.start_date, end_date: resolvedRange?.end_date, limit: 25 },
    output: searchRes,
  });

  const foodLabel = displayFoodName(foodQuery, ctx.lang);
  const dateSuffix = resolvedRange ? `${formatHumanRange(resolvedRange, ctx.todayIso, ctx.yesterdayIso, ctx.lang)}, ` : "";
  const emptyDateSuffix = resolvedRange
    ? ctx.lang === "id"
      ? ` untuk **${formatHumanRange(resolvedRange, ctx.todayIso, ctx.yesterdayIso, ctx.lang)}**`
      : ` for **${formatHumanRange(resolvedRange, ctx.todayIso, ctx.yesterdayIso, ctx.lang)}**`
    : "";

  const { exact, near } = partitionFoodMatches(searchRes.matches, foodQuery, ctx.resolved.merchant);
  if (exact.length === 0) {
    if (near.length > 0) return { text: nearMissText(ctx, foodLabel, near, emptyDateSuffix), toolInvocations: ctx.invocations };
    return {
      text:
        ctx.lang === "id"
          ? `Belum ada catatan pembelian **${foodLabel}**${emptyDateSuffix} ya.`
          : `No **${foodLabel}** purchases logged${emptyDateSuffix}.`,
      toolInvocations: ctx.invocations,
    };
  }

  const sums = new Map<string, number>();
  for (const m of exact) {
    sums.set(m.currency, Math.round(((sums.get(m.currency) ?? 0) + m.line_total) * 100) / 100);
  }
  const sumLines = [...sums.entries()].map(([c, amt]) => `- **${fmtMoney(c, amt)}** (${itemPriceNote(ctx.lang)})`);
  const itemLines = exact.slice(0, 8).map(
    (m) => `- **${merchantLabel(m.merchant_name, ctx.lang)}**: ${m.quantity}x ${m.raw_name} (${m.purchase_local_date}, ${fmtMoney(m.currency, m.line_total)})`,
  );
  const truncNote =
    exact.length > 8
      ? ctx.lang === "id"
        ? `\n\n_Menampilkan 8 dari ${exact.length} item._`
        : `\n\n_Showing 8 of ${exact.length} items._`
      : "";
  const fallbackNote = searchRes.search_mode === "lexical_fallback" ? "\n\n_(Search mode: `lexical_fallback`)_" : "";
  const receiptCount = new Set(exact.map((m) => m.receipt_id)).size;
  const countLead = asksCount(ctx.question)
    ? ctx.lang === "id"
      ? `Kamu beli **${foodLabel}** **${receiptCount} kali**${dateSuffix ? ` (${dateSuffix.replace(/, $/, "")})` : ""}.\n\n`
      : `You bought **${foodLabel}** **${receiptCount} time${receiptCount === 1 ? "" : "s"}**${dateSuffix ? ` (${dateSuffix.replace(/, $/, "")})` : ""}.\n\n`
    : "";
  return {
    text:
      ctx.lang === "id"
        ? `${countLead}Total pengeluaran buat **${foodLabel}** (${dateSuffix}${exact.length} item):\n\n${sumLines.join("\n")}\n\n${itemLines.join("\n")}${truncNote}${fallbackNote}`
        : `${countLead}What you spent on **${foodLabel}** (${dateSuffix}${exact.length} item${exact.length === 1 ? "" : "s"}):\n\n${sumLines.join("\n")}\n\n${itemLines.join("\n")}${truncNote}${fallbackNote}`,
    toolInvocations: ctx.invocations,
  };
}

/** No exact dish match: say so plainly, then show the closest items without counting them as purchases. */
function nearMissText(
  ctx: HandlerContext,
  foodLabel: string,
  near: FoodSearchResult["matches"],
  windowLabel: string,
): string {
  const rows = near
    .slice(0, 3)
    .map((m) => `- ${m.raw_name} di **${merchantLabel(m.merchant_name, ctx.lang)}** (${m.purchase_local_date}, ${fmtMoney(m.currency, m.line_total)})`);
  if (ctx.lang === "id") {
    return `Belum ada catatan **${foodLabel}** yang persis sama${windowLabel} ya. Yang paling mirip (belum aku hitung sebagai ${foodLabel}):\n\n${rows.join("\n")}`;
  }
  return `I couldn't find an exact **${foodLabel}** purchase${windowLabel}. Closest items (not counted as ${foodLabel}):\n\n${rows
    .map((r) => r.replace(" di **", " at **"))
    .join("\n")}`;
}

export async function handlePurchases(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const defaultExpr = ctx.resolved.merchant || ctx.resolved.platforms.length > 0 ? "all time" : "yesterday";
  const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr ?? defaultExpr, "call-resolve-purch");
  if (!resolved.ok) return resolved.response;

  const spanDays = daysBetween(resolved.range.start_date, resolved.range.end_date);
  if (ctx.resolved.merchant || ctx.resolved.platforms.length > 0 || spanDays > 90) {
    const listRes = (await execTool(
      ctx.tools.list_receipts,
      {
        status: "verified",
        merchant: ctx.resolved.merchant ?? undefined,
        platform: ctx.resolved.platforms[0] ?? undefined,
        currency: ctx.resolved.currency ?? undefined,
        from: resolved.range.start_date,
        to: resolved.range.end_date,
        sort: "purchase_date",
        limit: 20,
      },
      "call-list-purch",
    )) as { total: number; items: Array<PendingReceiptRow & { food_evidence?: FoodEvidence | null; non_food_amount?: number }> };
    ctx.invocations.push({
      toolName: "list_receipts",
      input: {
        status: "verified",
        ...(ctx.resolved.merchant ? { merchant: ctx.resolved.merchant } : {}),
        ...(ctx.resolved.platforms[0] ? { platform: ctx.resolved.platforms[0] } : {}),
        from: resolved.range.start_date,
        to: resolved.range.end_date,
      },
      output: listRes,
    });
    const keptItems = listRes.items.filter((r) => r.food_evidence !== "not_food");
    const skippedCount = listRes.items.length - keptItems.length;
    if (keptItems.length === 0) {
      const skippedNote = foodScopeNote(ctx.lang, { skippedCount, inline: true });
      return {
        text: `${ctx.lang === "id" ? "Belum nemu struk makanan yang cocok nih." : "Couldn't find any matching food receipts."}${skippedNote}`,
        toolInvocations: ctx.invocations,
      };
    }
    // Few receipts: show what was ordered, since "what did I eat at X" is about the items.
    const withItems = keptItems.length <= 5;
    const rows: string[] = [];
    for (const r of keptItems) {
      let items = "";
      if (withItems) {
        const detail = (await execTool(ctx.tools.get_receipt_detail, { receipt_id: r.receipt_id }, `call-purch-detail-${rows.length}`)) as {
          items?: Array<{ raw_name: string; quantity: number; line_total: number; category?: string }>;
        };
        ctx.invocations.push({ toolName: "get_receipt_detail", input: { receipt_id: r.receipt_id }, output: detail });
        const foodItems = detail.items?.filter((i) => i.category !== "non_food") ?? [];
        if (foodItems.length) items = `: ${foodItems.map((i) => `${i.quantity}x ${i.raw_name}`).join(", ")}`;
      }
      rows.push(
        `- **${merchantLabel(r.merchant_name, ctx.lang)}** (${r.purchase_local_date}, ${formatPlatformLabel(r.platform)}, **${fmtMoney(r.currency, foodSpendOf(r))}**)${items}${foodEvidenceTag(ctx.lang, r.food_evidence)}`,
      );
    }
    const skippedNote = foodScopeNote(ctx.lang, { skippedCount });
    const truncatedNote =
      listRes.total > listRes.items.length
        ? ctx.lang === "id"
          ? `\n\n_Menampilkan ${listRes.items.length} dari ${listRes.total} struk terbaru._`
          : `\n\n_Showing the latest ${listRes.items.length} of ${listRes.total} receipts._`
        : "";
    return {
      text:
        ctx.lang === "id"
          ? `Ketemu **${keptItems.length} struk** yang cocok:\n\n${rows.join("\n")}${skippedNote}${truncatedNote}`
          : `Found **${keptItems.length} matching receipt${keptItems.length === 1 ? "" : "s"}**:\n\n${rows.join("\n")}${skippedNote}${truncatedNote}`,
      toolInvocations: ctx.invocations,
    };
  }

  const purchases = (await execTool(
    ctx.tools.get_food_purchases_by_date_range,
    { start_date: resolved.range.start_date, end_date: resolved.range.end_date, include_unverified: false },
    "call-purchases-1",
  )) as {
    count: number;
    pending_review_count: number;
    receipts: Array<{
      receipt_id: string;
      merchant_name: string;
      purchase_local_date: string;
      purchase_local_time: string | null;
      currency: string;
      total_amount: number;
      non_food_amount?: number;
      food_evidence?: FoodEvidence;
      items: Array<{ raw_name: string; quantity: number; line_total: number }>;
    }>;
  };
  ctx.invocations.push({
    toolName: "get_food_purchases_by_date_range",
    input: { start_date: resolved.range.start_date, end_date: resolved.range.end_date },
    output: purchases,
  });

  const dateLabel = formatHumanRange(resolved.range, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
  const foodReceipts = purchases.receipts.filter((r) => r.food_evidence !== "not_food");
  const skippedNotFood = purchases.receipts.length - foodReceipts.length;
  if (foodReceipts.length === 0) {
    const pendingNote =
      purchases.pending_review_count > 0
        ? ctx.lang === "id"
          ? ` (Masih ada ${purchases.pending_review_count} struk di tanggal ini yang menunggu dicek.)`
          : ` (${purchases.pending_review_count} receipt${purchases.pending_review_count === 1 ? "" : "s"} from this date ${purchases.pending_review_count === 1 ? "is" : "are"} waiting for review.)`
        : "";
    const skippedNote = foodScopeNote(ctx.lang, { skippedCount: skippedNotFood, inline: true });
    return {
      text:
        ctx.lang === "id"
          ? `Belum ada catatan makan untuk **${dateLabel}**.${skippedNote}${pendingNote}`
          : `Nothing logged for **${dateLabel}**.${skippedNote}${pendingNote}`,
      toolInvocations: ctx.invocations,
    };
  }

  const lines = foodReceipts.map((r) => {
    const spend = foodSpendOf(r);
    const itemSummary = formatItemSummary(r.items, r.currency, spend);
    const timeSuffix = formatTimeSuffix(r.purchase_local_time, ctx.lang, false);
    const whenPart =
      resolved.range.start_date === resolved.range.end_date
        ? timeSuffix
          ? ` (${timeSuffix})`
          : ""
        : ` (${r.purchase_local_date}${timeSuffix ? `, ${timeSuffix}` : ""})`;
    return `- **${merchantLabel(r.merchant_name, ctx.lang)}**${whenPart}: ${itemSummary}${foodEvidenceTag(ctx.lang, r.food_evidence)}`;
  });
  const skippedNote = foodScopeNote(ctx.lang, { skippedCount: skippedNotFood });
  const pendingNote =
    purchases.pending_review_count > 0
      ? ctx.lang === "id"
        ? `\n\n_Catatan: masih ada ${purchases.pending_review_count} struk lain di tanggal ini yang menunggu dicek, jadi belum masuk hitungan ya._`
        : `\n\n_Heads up: ${purchases.pending_review_count} more receipt${purchases.pending_review_count === 1 ? "" : "s"} from this date ${purchases.pending_review_count === 1 ? "is" : "are"} still waiting for review, so ${purchases.pending_review_count === 1 ? "it isn't" : "they aren't"} counted yet._`
      : "";
  return {
    text:
      ctx.lang === "id"
        ? `Ini yang kamu makan **${dateLabel}** (${foodReceipts.length} struk):\n\n${lines.join("\n")}${skippedNote}${pendingNote}`
        : `Here's what you had on **${dateLabel}** (${foodReceipts.length} receipt${foodReceipts.length === 1 ? "" : "s"}):\n\n${lines.join("\n")}${skippedNote}${pendingNote}`,
    toolInvocations: ctx.invocations,
  };
}

export async function handleFoodSearch(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const rawFoodQuery = ctx.resolved.foodQuery?.trim() ?? "";
  if (!rawFoodQuery) {
    return {
      text:
        ctx.lang === "id"
          ? 'Makanan atau item apa yang mau kamu cari? Coba tanya misalnya "Dimana aku beli sushi 7 hari terakhir?".'
          : 'Which food or item are you looking for? Try something like "Where did I buy sushi last 7 days?".',
      toolInvocations: [],
    };
  }
  let resolvedRange: ResolvedDateRange | null = null;
  if (ctx.resolved.dateExpr) {
    const resolved = await resolveOrReject(ctx, ctx.resolved.dateExpr, "call-resolve-search");
    if (!resolved.ok) return resolved.response;
    resolvedRange = resolved.range;
  }

  const searchRes = (await execTool(
    ctx.tools.search_food_purchases,
    { query: rawFoodQuery, start_date: resolvedRange?.start_date, end_date: resolvedRange?.end_date, limit: 15 },
    "call-search-1",
  )) as FoodSearchResult;
  ctx.invocations.push({
    toolName: "search_food_purchases",
    input: { query: rawFoodQuery, start_date: resolvedRange?.start_date, end_date: resolvedRange?.end_date, limit: 15 },
    output: searchRes,
  });

  const foodLabel = displayFoodName(rawFoodQuery, ctx.lang);
  const fallbackNote =
    searchRes.search_mode === "lexical_fallback"
      ? ctx.lang === "id"
        ? "\n\n_(Mode pencarian cadangan: `lexical_fallback`)_"
        : "\n\n_(Fallback search active: `lexical_fallback`)_"
      : "";
  const windowLabel = resolvedRange
    ? ctx.lang === "id"
      ? ` pada **${formatHumanRange(resolvedRange, ctx.todayIso, ctx.yesterdayIso, ctx.lang)}**`
      : ` for **${formatHumanRange(resolvedRange, ctx.todayIso, ctx.yesterdayIso, ctx.lang)}**`
    : "";

  const { exact, near } = partitionFoodMatches(searchRes.matches, rawFoodQuery, ctx.resolved.merchant);
  if (exact.length === 0 && near.length > 0) {
    return { text: `${nearMissText(ctx, foodLabel, near, windowLabel)}${fallbackNote}`, toolInvocations: ctx.invocations };
  }
  if (exact.length === 0) {
    const pendingNote =
      searchRes.pending_review_count > 0
        ? ctx.lang === "id"
          ? ` (Ada ${searchRes.pending_review_count} struk yang menunggu dicek.)`
          : ` (${searchRes.pending_review_count} receipt${searchRes.pending_review_count === 1 ? "" : "s"} waiting for review.)`
        : "";
    return {
      text:
        ctx.lang === "id"
          ? `Belum nemu catatan pembelian **${foodLabel}**${windowLabel} ya.${pendingNote}${fallbackNote}`
          : `Couldn't find any **${foodLabel}** purchases${windowLabel}.${pendingNote}${fallbackNote}`,
      toolInvocations: ctx.invocations,
    };
  }

  if (ctx.resolved.intent === "last_bought") {
    const sorted = [...exact].sort((a, b) => b.purchase_local_date.localeCompare(a.purchase_local_date));
    const m = sorted[0]!;
    const detail = (await execTool(ctx.tools.get_receipt_detail, { receipt_id: m.receipt_id }, "call-last-bought-detail")) as {
      purchase_local_time?: string | null;
    };
    ctx.invocations.push({ toolName: "get_receipt_detail", input: { receipt_id: m.receipt_id }, output: detail });
    const whenLabel = formatInlineDateTime(
      m.purchase_local_date,
      detail.purchase_local_time ?? null,
      ctx.todayIso,
      ctx.yesterdayIso,
      ctx.lang,
      false,
    );
    return {
      text:
        ctx.lang === "id"
          ? `Terakhir kamu beli **${foodLabel}** di **${merchantLabel(m.merchant_name, ctx.lang)}** (${whenLabel}): ${m.quantity}x ${m.raw_name} (${fmtMoney(m.currency, m.line_total)}).${fallbackNote}`
          : `You last bought **${foodLabel}** at **${merchantLabel(m.merchant_name, ctx.lang)}** (${whenLabel}): ${m.quantity}x ${m.raw_name} (${fmtMoney(m.currency, m.line_total)}).${fallbackNote}`,
      toolInvocations: ctx.invocations,
    };
  }

  const rows = exact.map(
    (m) => `- **${merchantLabel(m.merchant_name, ctx.lang)}**: ${m.quantity}x ${m.raw_name} (${m.purchase_local_date}, ${fmtMoney(m.currency, m.line_total)})`,
  );
  const merchantsLabel = [...new Set(exact.map((m) => merchantLabel(m.merchant_name, ctx.lang)))].join(", ");
  if (ctx.resolved.intent === "ever_bought") {
    return {
      text:
        ctx.lang === "id"
          ? `Pernah! Kamu sempat beli **${foodLabel}** di **${merchantsLabel}**:\n\n${rows.join("\n")}${fallbackNote}`
          : `Yes, you've bought **${foodLabel}** from **${merchantsLabel}**:\n\n${rows.join("\n")}${fallbackNote}`,
      toolInvocations: ctx.invocations,
    };
  }

  return {
    text:
      ctx.lang === "id"
        ? `Kamu beli **${foodLabel}**${windowLabel} di **${merchantsLabel}**:\n\n${rows.join("\n")}${fallbackNote}`
        : `You bought **${foodLabel}**${windowLabel} from **${merchantsLabel}**:\n\n${rows.join("\n")}${fallbackNote}`,
    toolInvocations: ctx.invocations,
  };
}
