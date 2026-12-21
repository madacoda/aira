import { formatMoney, formatShortDate, isMissingMerchant } from "../format";
import { formatPlatformLabel } from "../platforms";
import type { ReceiptRecord } from "../ports";

export interface ExpenseReportFilterContext {
  scopeLabel: string;
  generatedDateIso: string;
  totalMatchingCount: number;
  activeFilters?: string[];
  exportCap?: number;
}

export interface CurrencyAccountingSummary {
  currency: string;
  receiptCount: number;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  serviceFee: number;
  feesTotal: number;
  taxAmount: number;
  taxInclusiveCount: number;
  includedTaxAmount: number;
  addedTaxAmount: number;
  tipAmount: number;
  roundingAdjustment: number;
  totalAmount: number;
  avgOrder: number;
  deliveryServiceFeePct: number | null;
  addedTaxPct: number | null;
  feeRatioPct: number | null;
  discountSavingsPct: number | null;
}

export interface PotentialDuplicateGroup {
  key: string;
  date: string;
  merchant: string;
  currency: string;
  totalAmount: number;
  count: number;
  receiptIds: string[];
}

export interface MerchantSummaryRow {
  merchant: string;
  visits: number;
  totalAmount: number;
  sharePct: number;
}

export interface PlatformSummaryRow {
  platform: string;
  label: string;
  count: number;
  sharePct: number;
  totalsByCurrency: Array<{ currency: string; totalAmount: number }>;
}

export interface ExpenseReportModel {
  statementRef: string;
  generatedDateIso: string;
  scopeLabel: string;
  generatedDateLabel: string;
  dateRangeLabel: string;
  activeFilters: string[];
  totalRowCount: number;
  totalMatchingCount: number;
  verifiedCount: number;
  needsReviewCount: number;
  failedCount: number;
  pendingCount: number;
  editedCount: number;
  canceledBannerCount: number;
  unverifiedCanceledCount: number;
  arithmeticVerifiedCount: number;
  unknownMerchantVerifiedCount: number;
  verifiedByCurrency: CurrencyAccountingSummary[];
  unverifiedByCurrency: Array<{ currency: string; count: number; totalAmount: number }>;
  allRowsByCurrency: Array<{ currency: string; count: number; totalAmount: number }>;
  topMerchantsByCurrency: Record<string, MerchantSummaryRow[]>;
  platformBreakdown: PlatformSummaryRow[];
  potentialDuplicateGroups: PotentialDuplicateGroup[];
  duplicateReceiptIds: string[];
  unverifiedStatusSummary: string | null;
  narrativeParagraphs: string[];
  ledgerRows: ReceiptRecord[];
  wasCapped: boolean;
}

const ZERO_DECIMAL = new Set(["IDR", "JPY", "KRW", "VND"]);

function round2(n: number): number {
  const v = Math.round(n * 100) / 100;
  return v === 0 ? 0 : v;
}

export function dispRound(currency: string, n: number): number {
  const v = ZERO_DECIMAL.has(currency.toUpperCase()) ? Math.round(n) : round2(n);
  return v === 0 ? 0 : v;
}

function currencyTol(currency: string): number {
  return ZERO_DECIMAL.has(currency.toUpperCase()) ? 100 : 0.02;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

function capitalize(text: string): string {
  return text.length === 0 ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

function isRowTaxInclusive(r: ReceiptRecord): boolean {
  if (r.tax_inclusive === true) return true;
  if (r.tax_amount <= 0) return false;
  const tol = currencyTol(r.currency);
  const withoutAddedTax = r.subtotal - r.discount_amount + r.delivery_fee + r.service_fee + r.tip_amount;
  const withAddedTax = withoutAddedTax + r.tax_amount;
  // Classic PB1/PPN check: excluding tax matches total while adding it overshoots
  if (Math.abs(withoutAddedTax - r.total_amount) <= tol && Math.abs(withAddedTax - r.total_amount) > tol) {
    return true;
  }
  // Post-discount tax-inclusive POS check (e.g. memo tax line printed when subtotal equals total)
  if (
    r.discount_amount > 0 &&
    r.delivery_fee === 0 &&
    r.service_fee === 0 &&
    r.tip_amount === 0 &&
    Math.abs(r.subtotal - r.total_amount) <= tol &&
    r.tax_amount < r.subtotal
  ) {
    return true;
  }
  return false;
}

function sortCurrencyCodes(a: string, b: string): number {
  return a.localeCompare(b);
}

// Deterministic browser-safe FNV-1a statement reference (zero node:* imports)
function buildStatementRef(
  generatedDateIso: string,
  scopeLabel: string,
  activeFilters: string[],
  rows: ReceiptRecord[],
): string {
  const compactDate = /^\d{4}-\d{2}-\d{2}$/.test(generatedDateIso)
    ? generatedDateIso.replaceAll("-", "")
    : "00000000";
  const sortedIds = rows.map((r) => r.id).sort().join(",");
  const payload = `${generatedDateIso}|${scopeLabel}|${activeFilters.join("|")}|${sortedIds}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const shortHex = ((hash ^ (hash >>> 16)) & 0xffff).toString(16).toUpperCase().padStart(4, "0");
  return `STMT-${compactDate}-${shortHex}`;
}

function aggregateCurrencyRows(rows: ReceiptRecord[]): CurrencyAccountingSummary[] {
  const map = new Map<string, CurrencyAccountingSummary & { discountBase: number }>();

  for (const r of rows) {
    const cur = r.currency.toUpperCase();
    const acc = map.get(cur) ?? {
      currency: cur,
      receiptCount: 0,
      subtotal: 0,
      discount: 0,
      deliveryFee: 0,
      serviceFee: 0,
      feesTotal: 0,
      taxAmount: 0,
      taxInclusiveCount: 0,
      includedTaxAmount: 0,
      addedTaxAmount: 0,
      tipAmount: 0,
      roundingAdjustment: 0,
      totalAmount: 0,
      avgOrder: 0,
      deliveryServiceFeePct: null,
      addedTaxPct: null,
      feeRatioPct: null,
      discountSavingsPct: null,
      discountBase: 0,
    };

    const incl = isRowTaxInclusive(r);
    acc.receiptCount += 1;
    acc.subtotal = round2(acc.subtotal + r.subtotal);
    acc.discount = round2(acc.discount + r.discount_amount);
    acc.deliveryFee = round2(acc.deliveryFee + r.delivery_fee);
    acc.serviceFee = round2(acc.serviceFee + r.service_fee);
    acc.taxAmount = round2(acc.taxAmount + r.tax_amount);
    if (incl) {
      acc.taxInclusiveCount += 1;
      acc.includedTaxAmount = round2(acc.includedTaxAmount + r.tax_amount);
    } else {
      acc.addedTaxAmount = round2(acc.addedTaxAmount + r.tax_amount);
    }
    acc.tipAmount = round2(acc.tipAmount + r.tip_amount);
    acc.totalAmount = round2(acc.totalAmount + r.total_amount);
    acc.discountBase = round2(
      acc.discountBase +
        Math.max(
          r.subtotal,
          r.total_amount + r.discount_amount - r.delivery_fee - r.service_fee - r.tip_amount,
        ),
    );
    map.set(cur, acc);
  }

  return [...map.values()]
    .sort((a, b) => b.receiptCount - a.receiptCount || sortCurrencyCodes(a.currency, b.currency))
    .map(({ discountBase, ...acc }) => {
      const feesTotal = round2(acc.deliveryFee + acc.serviceFee);
      const dSub = dispRound(acc.currency, acc.subtotal);
      const dDisc = dispRound(acc.currency, acc.discount);
      const dFees = dispRound(acc.currency, feesTotal);
      const dAddedTax = dispRound(acc.currency, acc.addedTaxAmount);
      const dTip = dispRound(acc.currency, acc.tipAmount);
      const dTotal = dispRound(acc.currency, acc.totalAmount);
      const roundingAdjustment = dispRound(
        acc.currency,
        dTotal - (dSub - dDisc + dFees + dAddedTax + dTip),
      );
      const overhead = round2(feesTotal + acc.tipAmount + acc.addedTaxAmount);
      const deliveryServiceFeePct =
        acc.subtotal > 0 && feesTotal > 0 ? Math.round((feesTotal / acc.subtotal) * 1000) / 10 : null;
      const addedTaxPct =
        acc.subtotal > 0 && acc.addedTaxAmount > 0 ? Math.round((acc.addedTaxAmount / acc.subtotal) * 1000) / 10 : null;
      const feeRatioPct = acc.subtotal > 0 ? Math.round((overhead / acc.subtotal) * 1000) / 10 : null;
      const discountSavingsPct =
        acc.discount > 0 && discountBase > 0 ? Math.round((acc.discount / discountBase) * 1000) / 10 : null;
      return {
        ...acc,
        feesTotal,
        roundingAdjustment,
        avgOrder: acc.receiptCount > 0 ? round2(acc.totalAmount / acc.receiptCount) : 0,
        deliveryServiceFeePct,
        addedTaxPct,
        feeRatioPct,
        discountSavingsPct,
      };
    });
}

function sumByCurrency(rows: ReceiptRecord[]): Array<{ currency: string; count: number; totalAmount: number }> {
  const map = new Map<string, { currency: string; count: number; totalAmount: number }>();
  for (const r of rows) {
    const cur = r.currency.toUpperCase();
    const prev = map.get(cur) ?? { currency: cur, count: 0, totalAmount: 0 };
    prev.count += 1;
    prev.totalAmount = round2(prev.totalAmount + r.total_amount);
    map.set(cur, prev);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || sortCurrencyCodes(a.currency, b.currency));
}

function detectPotentialDuplicates(rows: ReceiptRecord[]): PotentialDuplicateGroup[] {
  const groups = new Map<string, PotentialDuplicateGroup>();
  for (const r of rows) {
    if (isMissingMerchant(r.merchant_name) || r.total_amount <= 0 || r.status === "failed") continue;
    const cur = r.currency.toUpperCase();
    const merchantKey = (r.merchant_normalized || r.merchant_name).trim().toLowerCase();
    const roundedTotal = dispRound(cur, r.total_amount);
    const key = `${r.purchase_local_date}|${merchantKey}|${cur}|${roundedTotal}`;
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      existing.receiptIds.push(r.id);
    } else {
      groups.set(key, {
        key,
        date: r.purchase_local_date,
        merchant: r.merchant_name.trim(),
        currency: cur,
        totalAmount: roundedTotal,
        count: 1,
        receiptIds: [r.id],
      });
    }
  }
  return [...groups.values()]
    .filter((g) => g.count >= 2)
    .sort((a, b) => b.date.localeCompare(a.date) || b.totalAmount - a.totalAmount || a.merchant.localeCompare(b.merchant));
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

function formatDateSpan(rows: ReceiptRecord[]): string {
  if (rows.length === 0) return "No receipts";
  const dates = rows.map((r) => r.purchase_local_date).sort();
  const min = dates[0]!;
  const max = dates[dates.length - 1]!;
  if (min === max) return formatShortDate(min);
  return `${formatShortDate(min)} to ${formatShortDate(max)}`;
}

export function buildExpenseReportSummary(
  rows: ReceiptRecord[],
  ctx: ExpenseReportFilterContext,
): ExpenseReportModel {
  const activeFilters = ctx.activeFilters ?? [];
  const ledgerRows = [...rows].sort(
    (a, b) =>
      b.purchase_local_date.localeCompare(a.purchase_local_date) ||
      (b.purchase_local_time ?? "").localeCompare(a.purchase_local_time ?? "") ||
      b.created_at.localeCompare(a.created_at) ||
      b.id.localeCompare(a.id),
  );

  const verifiedRows = ledgerRows.filter((r) => r.status === "verified");
  const unverifiedRows = ledgerRows.filter((r) => r.status !== "verified");
  const needsReviewCount = ledgerRows.filter((r) => r.status === "needs_review").length;
  const failedCount = ledgerRows.filter((r) => r.status === "failed").length;
  const pendingCount = ledgerRows.filter((r) => r.status === "pending" || r.status === "processing").length;
  const editedCount = ledgerRows.filter((r) => r.edited_by_user).length;
  const canceledBannerCount = ledgerRows.filter((r) => Boolean(r.canceled_banner)).length;
  const unverifiedCanceledCount = unverifiedRows.filter((r) => Boolean(r.canceled_banner)).length;
  const arithmeticVerifiedCount = ledgerRows.filter((r) => r.arithmetic_verified).length;
  const unknownMerchantVerifiedCount = verifiedRows.filter((r) => isMissingMerchant(r.merchant_name)).length;

  const verifiedByCurrency = aggregateCurrencyRows(verifiedRows);
  const unverifiedByCurrency = sumByCurrency(unverifiedRows);
  const allRowsByCurrency = sumByCurrency(ledgerRows);
  const potentialDuplicateGroups = detectPotentialDuplicates(ledgerRows);
  const duplicateReceiptIds = potentialDuplicateGroups.flatMap((g) => g.receiptIds);

  // Top 5 named verified merchants per currency (exclude blank / unknown merchants from leaderboard)
  const topMerchantsByCurrency: Record<string, MerchantSummaryRow[]> = {};
  for (const curSum of verifiedByCurrency) {
    const merchantMap = new Map<string, { merchant: string; visits: number; totalAmount: number }>();
    for (const r of verifiedRows) {
      if (r.currency.toUpperCase() !== curSum.currency) continue;
      if (isMissingMerchant(r.merchant_name)) continue;
      const key = r.merchant_normalized || r.merchant_name.trim().toLowerCase();
      const prev = merchantMap.get(key) ?? {
        merchant: r.merchant_name.trim(),
        visits: 0,
        totalAmount: 0,
      };
      prev.visits += 1;
      prev.totalAmount = round2(prev.totalAmount + r.total_amount);
      merchantMap.set(key, prev);
    }
    topMerchantsByCurrency[curSum.currency] = [...merchantMap.values()]
      .sort((a, b) => b.totalAmount - a.totalAmount || b.visits - a.visits || a.merchant.localeCompare(b.merchant))
      .slice(0, 5)
      .map((m) => ({
        ...m,
        sharePct: curSum.totalAmount > 0 ? Math.round((m.totalAmount / curSum.totalAmount) * 1000) / 10 : 0,
      }));
  }

  // Ordering channel mix across verified rows (falls back to all rows if none verified yet)
  const channelSource = verifiedRows.length > 0 ? verifiedRows : ledgerRows;
  const platformMap = new Map<string, { count: number; curTotals: Map<string, number> }>();
  for (const r of channelSource) {
    const entry = platformMap.get(r.platform) ?? { count: 0, curTotals: new Map<string, number>() };
    entry.count += 1;
    const cur = r.currency.toUpperCase();
    entry.curTotals.set(cur, round2((entry.curTotals.get(cur) ?? 0) + r.total_amount));
    platformMap.set(r.platform, entry);
  }
  const platformBreakdown: PlatformSummaryRow[] = [...platformMap.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .map(([platform, entry]) => ({
      platform,
      label: formatPlatformLabel(platform),
      count: entry.count,
      sharePct: channelSource.length > 0 ? Math.round((entry.count / channelSource.length) * 1000) / 10 : 0,
      totalsByCurrency: [...entry.curTotals.entries()]
        .sort(([a], [b]) => sortCurrencyCodes(a, b))
        .map(([currency, totalAmount]) => ({ currency, totalAmount })),
    }));

  // Exact non-alarmist exclusion summary for unverified receipts
  let unverifiedStatusSummary: string | null = null;
  if (unverifiedRows.length > 0) {
    const statusParts: string[] = [];
    if (needsReviewCount > 0) statusParts.push(`${needsReviewCount} waiting for review`);
    if (failedCount > 0) statusParts.push(`${failedCount} failed`);
    if (pendingCount > 0) statusParts.push(`${pendingCount} processing`);
    const nonzeroTotals = unverifiedByCurrency
      .filter((u) => u.totalAmount > 0)
      .map((u) => formatMoney(u.currency, u.totalAmount));
    const totalsText = nonzeroTotals.length > 0 ? ` (${joinList(nonzeroTotals)})` : "";
    const cancelNote =
      unverifiedCanceledCount > 0
        ? ` ${unverifiedCanceledCount} ${unverifiedCanceledCount === 1 ? "shows" : "show"} a canceled notice.`
        : "";
    unverifiedStatusSummary = `Excluded from verified totals: ${joinList(statusParts)}${totalsText}.${cancelNote}`;
  }

  const dateRangeLabel = formatDateSpan(ledgerRows);
  const wasCapped = ctx.totalMatchingCount > ledgerRows.length;
  const narrativeParagraphs: string[] = [];

  if (ledgerRows.length === 0) {
    narrativeParagraphs.push("No receipts match the selected filters.");
  } else if (verifiedRows.length === 0) {
    const unvTotals = unverifiedByCurrency
      .filter((u) => u.totalAmount > 0)
      .map((u) => `${formatMoney(u.currency, u.totalAmount)} across ${u.count} ${plural(u.count, "receipt")}`);
    const lead =
      ledgerRows.length === 1
        ? "The 1 receipt in this period is not verified yet, so verified spending is zero."
        : `None of the ${ledgerRows.length} receipts in this period are verified yet, so verified spending is zero.`;
    narrativeParagraphs.push(
      unvTotals.length > 0
        ? `${lead} Unverified receipts (${joinList(unvTotals)}) appear below for review.`
        : `${lead} Review the entries below to confirm totals.`,
    );
    if (wasCapped) {
      narrativeParagraphs.push(
        `Showing the first ${ledgerRows.length} of ${ctx.totalMatchingCount} matching receipts. Narrow your date range or filters to export the rest.`,
      );
    }
  } else {
    const totalParts = verifiedByCurrency.map(
      (c) =>
        `${formatMoney(c.currency, c.totalAmount)} across ${c.receiptCount} ${plural(c.receiptCount, "order")} (avg ${formatMoney(c.currency, c.avgOrder)})`,
    );
    const p1Parts: string[] = [`Verified spending totaled ${joinList(totalParts)}.`];

    const primaryCur = verifiedByCurrency[0];
    const topMerchant = primaryCur ? topMerchantsByCurrency[primaryCur.currency]?.[0] : undefined;
    const topChannel = platformBreakdown[0];
    if (topMerchant && primaryCur && topChannel) {
      const channelClause =
        topChannel.platform === "pos_thermal"
          ? `${topChannel.count} of ${channelSource.length} verified ${plural(channelSource.length, "order")} ${topChannel.count === 1 ? "was" : "were"} in-store (${Math.round(topChannel.sharePct)}%)`
          : `${topChannel.label} made up ${topChannel.count} of ${channelSource.length} verified ${plural(channelSource.length, "order")} (${Math.round(topChannel.sharePct)}%)`;
      p1Parts.push(
        `Top ${primaryCur.currency} merchant was ${topMerchant.merchant} (${formatMoney(primaryCur.currency, topMerchant.totalAmount)}, ${topMerchant.visits} ${plural(topMerchant.visits, "visit")}), and ${channelClause}.`,
      );
    } else if (topMerchant && primaryCur) {
      p1Parts.push(
        `Top ${primaryCur.currency} merchant was ${topMerchant.merchant} (${formatMoney(primaryCur.currency, topMerchant.totalAmount)}, ${topMerchant.visits} ${plural(topMerchant.visits, "visit")}).`,
      );
    } else if (topChannel) {
      const channelSentence =
        topChannel.platform === "pos_thermal"
          ? `${topChannel.count} of ${channelSource.length} verified ${plural(channelSource.length, "order")} ${topChannel.count === 1 ? "was" : "were"} in-store (${Math.round(topChannel.sharePct)}%).`
          : `${topChannel.label} made up ${topChannel.count} of ${channelSource.length} verified ${plural(channelSource.length, "order")} (${Math.round(topChannel.sharePct)}%).`;
      p1Parts.push(channelSentence);
    }

    if (unknownMerchantVerifiedCount > 0) {
      p1Parts.push(
        `${unknownMerchantVerifiedCount} verified ${plural(unknownMerchantVerifiedCount, "receipt")} with an unknown merchant ${unknownMerchantVerifiedCount === 1 ? "is" : "are"} excluded from top merchants.`,
      );
    }
    narrativeParagraphs.push(p1Parts.join(" "));

    // Paragraph 2: fees/discounts/duplicates/cap (only emit clauses backed by nonzero data)
    const p2Parts: string[] = [];
    const multiCur = verifiedByCurrency.length > 1;
    if (primaryCur) {
      const overhead = round2(primaryCur.feesTotal + primaryCur.tipAmount + primaryCur.addedTaxAmount);
      const costLabels: string[] = [];
      if (primaryCur.feesTotal > 0) costLabels.push("fees");
      if (primaryCur.tipAmount > 0) costLabels.push("tips");
      if (primaryCur.addedTaxAmount > 0) costLabels.push("added tax");
      const curSuffix = multiCur ? ` in ${primaryCur.currency}` : "";
      const hasOverhead = overhead > 0 && primaryCur.feeRatioPct !== null && costLabels.length > 0;
      const hasDiscount = primaryCur.discount > 0 && primaryCur.discountSavingsPct !== null;

      if (hasOverhead && hasDiscount) {
        p2Parts.push(
          `${capitalize(joinList(costLabels))} added ${formatMoney(primaryCur.currency, overhead)} (${primaryCur.feeRatioPct!.toFixed(1)}% of food subtotal)${curSuffix}, while discounts saved ${formatMoney(primaryCur.currency, primaryCur.discount)} (${primaryCur.discountSavingsPct!.toFixed(1)}%).`,
        );
      } else if (hasOverhead) {
        p2Parts.push(
          `${capitalize(joinList(costLabels))} added ${formatMoney(primaryCur.currency, overhead)} (${primaryCur.feeRatioPct!.toFixed(1)}% of food subtotal)${curSuffix}.`,
        );
      } else if (hasDiscount) {
        p2Parts.push(
          `Discounts saved ${formatMoney(primaryCur.currency, primaryCur.discount)} (${primaryCur.discountSavingsPct!.toFixed(1)}%)${curSuffix}.`,
        );
      }
    }

    if (potentialDuplicateGroups.length > 0) {
      const dupCount = potentialDuplicateGroups.length;
      p2Parts.push(
        `${dupCount} possible duplicate ${plural(dupCount, "pair")} ${dupCount === 1 ? "is" : "are"} flagged in the ledger below.`,
      );
    }

    if (wasCapped) {
      p2Parts.push(
        `Showing the first ${ledgerRows.length} of ${ctx.totalMatchingCount} matching receipts. Narrow your date range or filters to export the rest.`,
      );
    }

    if (p2Parts.length > 0) {
      narrativeParagraphs.push(p2Parts.join(" "));
    }
  }

  return {
    statementRef: buildStatementRef(ctx.generatedDateIso, ctx.scopeLabel, activeFilters, ledgerRows),
    generatedDateIso: ctx.generatedDateIso,
    scopeLabel: ctx.scopeLabel,
    generatedDateLabel: formatShortDate(ctx.generatedDateIso),
    dateRangeLabel,
    activeFilters,
    totalRowCount: ledgerRows.length,
    totalMatchingCount: ctx.totalMatchingCount,
    verifiedCount: verifiedRows.length,
    needsReviewCount,
    failedCount,
    pendingCount,
    editedCount,
    canceledBannerCount,
    unverifiedCanceledCount,
    arithmeticVerifiedCount,
    unknownMerchantVerifiedCount,
    verifiedByCurrency,
    unverifiedByCurrency,
    allRowsByCurrency,
    topMerchantsByCurrency,
    platformBreakdown,
    potentialDuplicateGroups,
    duplicateReceiptIds,
    unverifiedStatusSummary,
    narrativeParagraphs,
    ledgerRows,
    wasCapped,
  };
}
