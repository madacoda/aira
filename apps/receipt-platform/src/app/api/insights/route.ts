import { NextRequest, NextResponse } from "next/server";
import { getContainer } from "@/lib/container";
import { CURRENCY_CODE_RE } from "@/lib/currencies";
import { SafeDateSchema } from "@/lib/cv/schema";
import { addDaysToIsoDate, getLocalParts } from "@/lib/dates/resolve";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/insights" }, async () => {
    const env = getEnv();
    const { queries, clock } = getContainer();
    const sp = req.nextUrl.searchParams;
    const today = getLocalParts(clock.now(), env.DEFAULT_TIMEZONE).date;

    const from = sp.get("from") ?? addDaysToIsoDate(today, -364);
    const to = sp.get("to") ?? today;
    const currency = sp.get("currency")?.trim().toUpperCase() || undefined;
    if (!SafeDateSchema.safeParse(from).success || !SafeDateSchema.safeParse(to).success) {
      return NextResponse.json({ error: "Invalid date format (expected YYYY-MM-DD)." }, { status: 400 });
    }
    if (currency && !CURRENCY_CODE_RE.test(currency)) {
      return NextResponse.json(
        { error: "Invalid currency filter (expected 3-letter ISO code)." },
        { status: 400 },
      );
    }

    const [insights, summary] = await Promise.all([
      queries.getSpendingInsights(env.DEFAULT_USER_ID, { start_date: from, end_date: to, currency }),
      queries.getSpendingSummary(env.DEFAULT_USER_ID, { start_date: from, end_date: to, group_by: "none" }),
    ]);

    return NextResponse.json({
      kpis: summary.by_currency,
      sample_size: insights.sample_size,
      pending_review_count: insights.pending_review_count,
      daily_series: insights.daily_series,
      categories: insights.category_totals,
      meal_periods: insights.meal_period_split,
      top_merchants: insights.top_merchants,
      fee_leakage_by_currency: insights.fee_leakage_by_currency,
      anomalies: insights.anomalies,
      range: { from, to },
    });
  });
}
