"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, ArrowUpRight, Receipt, TrendingUp } from "lucide-react";
import { InteractiveSpendChart } from "@/components/insights/InteractiveSpendChart";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { addDaysToIsoDate, getLocalParts, sanitizeTimezone } from "@/lib/dates/resolve";
import { formatMerchantLabel, formatMoney } from "@/lib/format";
import type { CurrencySpendingSummary, MealPeriod } from "@/lib/ports";
import { cn } from "cn";

type RangeKey = "all" | "365d" | "90d" | "30d";

const RANGE_LABELS: Record<RangeKey, string> = {
  all: "All time",
  "365d": "1Y",
  "90d": "90D",
  "30d": "30D",
};

const MEAL_COLORS: Record<string, string> = {
  breakfast: "bg-amber-500/85",
  lunch: "bg-primary",
  dinner: "bg-slate-600 dark:bg-slate-400",
  late_night_snack: "bg-sky-600/85 dark:bg-sky-400/85",
  unknown: "bg-muted-foreground/35",
};

interface InsightsPayload {
  kpis: CurrencySpendingSummary[];
  sample_size: number;
  pending_review_count: number;
  daily_series: Array<{ date: string; currency: string; grand_total: number; receipt_count: number }>;
  categories: Array<{ currency: string; category: string; amount: number }>;
  meal_periods: Array<{ meal_period: MealPeriod; count: number }>;
  top_merchants: Array<{ merchant_name: string; currency: string; visits: number; total_spent: number }>;
  fee_leakage_by_currency: Array<{ currency: string; food_subtotal: number; total_fees: number; fee_leakage_pct: number }>;
  anomalies: Array<{ receipt_id: string; merchant_name: string; purchase_local_date: string; currency: string; total_amount: number; summary_text: string }>;
  range: { from: string; to: string };
}

function DashboardSkeleton() {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-2">
          <Skeleton className="h-7 w-36" />
          <Skeleton className="h-4 w-52" />
        </div>
        <Skeleton className="h-8 w-64" />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-28 rounded-xl" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Skeleton className="h-72 rounded-xl lg:col-span-2" />
        <Skeleton className="h-72 rounded-xl" />
      </div>
    </div>
  );
}

export default function DashboardPage() {
  const [data, setData] = useState<InsightsPayload | null>(null);
  const [rangeKey, setRangeKey] = useState<RangeKey>("all");
  const [selectedCurrency, setSelectedCurrency] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const sp = new URLSearchParams();
    const clientTz = sanitizeTimezone(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      "Asia/Jakarta",
    );
    const today = getLocalParts(new Date(), clientTz).date;
    if (rangeKey === "all") {
      sp.set("from", "2005-01-01");
    } else if (rangeKey === "90d") {
      sp.set("from", addDaysToIsoDate(today, -89));
    } else if (rangeKey === "30d") {
      sp.set("from", addDaysToIsoDate(today, -29));
    }
    if (selectedCurrency) {
      sp.set("currency", selectedCurrency);
    }
    const qs = sp.toString();
    fetch(`/api/insights${qs ? `?${qs}` : ""}`, { signal: controller.signal, cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const json = (await r.json()) as InsightsPayload;
        const nextCurrency =
          selectedCurrency && json.kpis.some((k) => k.currency === selectedCurrency)
            ? selectedCurrency
            : (json.kpis[0]?.currency ?? "");
        if (nextCurrency && nextCurrency !== selectedCurrency) {
          setSelectedCurrency(nextCurrency);
          if (selectedCurrency !== "" || json.kpis.length > 1) return;
        }
        setData(json);
        setError(null);
      })
      .catch((err) => {
        if (err.name !== "AbortError") setError(err.message);
      });
    return () => controller.abort();
  }, [rangeKey, selectedCurrency]);

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="size-4" aria-hidden="true" />
        <AlertTitle>Couldn&apos;t load spending insights</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }

  if (!data) {
    return <DashboardSkeleton />;
  }

  const activeCurrency = selectedCurrency || data.kpis[0]?.currency || "IDR";
  const kpi = data.kpis.find((k) => k.currency === activeCurrency);
  const leakage = data.fee_leakage_by_currency.find((f) => f.currency === activeCurrency);
  const daily = data.daily_series.filter((d) => d.currency === activeCurrency).slice(-14);
  const cats = data.categories.filter((c) => c.currency === activeCurrency);
  const totalCat = Math.max(1, cats.reduce((acc, c) => acc + c.amount, 0));
  const merchants = data.top_merchants.filter((m) => m.currency === activeCurrency);
  const maxMerchant = Math.max(1, ...merchants.map((m) => m.total_spent));
  const totalMeals = Math.max(1, data.meal_periods.reduce((acc, m) => acc + m.count, 0));
  const avgOrder = kpi && kpi.receipt_count > 0 ? kpi.grand_total / kpi.receipt_count : 0;
  const anomalies = data.anomalies.filter((a) => a.currency === activeCurrency);
  const verifiedCount = data.kpis.length > 0 ? (kpi?.receipt_count ?? data.sample_size) : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Insights</h1>
          <p className="text-sm text-muted-foreground tabular-nums">
            {verifiedCount} verified {data.kpis.length > 0 ? `${activeCurrency} ` : ""}receipt{verifiedCount === 1 ? "" : "s"}
            {" · "}
            {rangeKey === "all" ? "All time" : `${data.range.from} to ${data.range.to}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Tabs value={rangeKey} onValueChange={(v) => setRangeKey(v as RangeKey)}>
            <TabsList aria-label="Date range">
              {(Object.keys(RANGE_LABELS) as RangeKey[]).map((key) => (
                <TabsTrigger key={key} value={key} className="px-2.5 text-xs">
                  {RANGE_LABELS[key]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {data.kpis.length > 1 && (
            <Tabs value={activeCurrency} onValueChange={(v) => setSelectedCurrency(String(v))}>
              <TabsList aria-label="Currency">
                {data.kpis.map((k) => (
                  <TabsTrigger key={k.currency} value={k.currency} className="px-2.5 font-mono text-xs">
                    {k.currency}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}

          <Link href="/upload" className={buttonVariants({ size: "default" })}>
            Upload <ArrowRight className="size-3.5" aria-hidden="true" />
          </Link>
        </div>
      </div>

      {data.pending_review_count > 0 && (
        <Link
          href="/receipts?status=needs_review"
          className="group flex items-center justify-between gap-3 rounded-xl border border-amber-200/90 bg-amber-50/70 px-4 py-3 text-sm text-amber-950 transition-colors hover:bg-amber-100/70 dark:border-amber-500/30 dark:bg-amber-950/35 dark:text-amber-100 dark:hover:bg-amber-950/55"
        >
          <span className="flex items-center gap-2.5 font-medium">
            <AlertTriangle className="size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
            <span className="tabular-nums">
              {data.pending_review_count} receipt{data.pending_review_count === 1 ? " needs" : "s need"} review before counting toward totals.
            </span>
          </span>
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-900 dark:text-amber-300">
            Review queue <ArrowUpRight className="size-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" aria-hidden="true" />
          </span>
        </Link>
      )}

      {data.kpis.length === 0 ? (
        <Card className="border-dashed py-12 text-center shadow-none ring-0 border">
          <CardContent className="flex flex-col items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-lg border border-border bg-muted/50">
              <Receipt className="size-5 text-muted-foreground" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">No verified receipts yet</h2>
              <p className="text-sm text-muted-foreground">
                Upload an IDR or USD receipt to start tracking your food ledger.
              </p>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <Link href="/upload" className={buttonVariants({ size: "default" })}>
                Upload receipt
              </Link>
              <Link href="/chat" className={buttonVariants({ variant: "outline", size: "default" })}>
                Ask AI
              </Link>
            </div>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* 4-column Mercury/Ramp KPI Strip */}
          <section aria-label="Key spending metrics" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Card size="sm" className="ring-border/90">
              <CardHeader className="pb-1">
                <CardDescription className="text-xs font-medium">Total spent</CardDescription>
                <CardTitle className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                  <span className="mr-1 text-sm font-medium text-muted-foreground">{activeCurrency}</span>
                  {formatMoney(activeCurrency, kpi?.grand_total ?? 0).replace(`${activeCurrency} `, "")}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground tabular-nums">
                Food subtotal {formatMoney(activeCurrency, kpi?.food_subtotal ?? 0)}
              </CardContent>
            </Card>

            <Card size="sm" className="ring-border/90">
              <CardHeader className="pb-1">
                <CardDescription className="text-xs font-medium">Verified receipts</CardDescription>
                <CardTitle className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                  {kpi?.receipt_count ?? 0}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-emerald-700 dark:text-emerald-400">
                Included in totals
              </CardContent>
            </Card>

            <Card size="sm" className="ring-border/90">
              <CardHeader className="pb-1">
                <CardDescription className="text-xs font-medium">Average order</CardDescription>
                <CardTitle className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                  <span className="mr-1 text-sm font-medium text-muted-foreground">{activeCurrency}</span>
                  {formatMoney(activeCurrency, avgOrder).replace(`${activeCurrency} `, "")}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground tabular-nums">
                Discounts saved {formatMoney(activeCurrency, kpi?.discounts ?? 0)}
              </CardContent>
            </Card>

            <Card size="sm" className="ring-border/90">
              <CardHeader className="pb-1">
                <CardDescription className="text-xs font-medium">Fees &amp; tax share</CardDescription>
                <CardTitle className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                  {leakage?.fee_leakage_pct ?? 0}%
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground tabular-nums">
                Total extras {formatMoney(activeCurrency, leakage?.total_fees ?? 0)}
              </CardContent>
            </Card>
          </section>

          {/* Daily chart + Category BarList */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Card className="ring-border/90 lg:col-span-2">
              <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
                <div>
                  <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                    <TrendingUp className="size-4 text-primary" aria-hidden="true" />
                    Daily spending ({activeCurrency})
                  </CardTitle>
                  <CardDescription className="text-xs">Last 14 active days</CardDescription>
                </div>
              </CardHeader>
              <CardContent>
                <InteractiveSpendChart data={daily} currency={activeCurrency} />
              </CardContent>
            </Card>

            <Card className="ring-border/90">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">By category</CardTitle>
                <CardDescription className="text-xs">Share of item spend ({activeCurrency})</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {cats.length === 0 && <p className="text-xs text-muted-foreground">No items yet.</p>}
                {cats.map((c) => {
                  const pct = Math.round((c.amount / totalCat) * 100);
                  return (
                    <div key={c.category} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium capitalize text-foreground">{c.category}</span>
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {formatMoney(activeCurrency, c.amount)}
                          <span className="ml-1.5 text-[11px] opacity-75">{pct}%</span>
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary transition-[width] duration-300"
                          style={{ width: `${Math.max(3, pct)}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          </div>

          {/* Top Merchants BarList + Meal Periods */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card className="ring-border/90">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">Top merchants</CardTitle>
                <CardDescription className="text-xs">Click any merchant to filter the ledger</CardDescription>
              </CardHeader>
              <CardContent className="space-y-1.5">
                {merchants.length === 0 && <p className="text-xs text-muted-foreground">No merchants yet.</p>}
                {merchants.map((m) => {
                  const widthPct = Math.max(8, Math.round((m.total_spent / maxMerchant) * 100));
                  return (
                    <Link
                      key={m.merchant_name}
                      href={`/receipts?merchant=${encodeURIComponent(m.merchant_name)}&currency=${encodeURIComponent(activeCurrency)}`}
                      className="group relative flex items-center justify-between gap-3 overflow-hidden rounded-md px-2.5 py-2 text-sm transition-colors hover:bg-muted/50"
                    >
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 left-0 rounded-md bg-primary/8 transition-colors group-hover:bg-primary/14"
                        style={{ width: `${widthPct}%` }}
                      />
                      <span className="relative flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-foreground">{m.merchant_name}</span>
                        <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px] tabular-nums">
                          {m.visits}x
                        </Badge>
                      </span>
                      <span className="relative shrink-0 font-mono text-xs font-semibold text-foreground tabular-nums">
                        {formatMoney(activeCurrency, m.total_spent)}
                      </span>
                    </Link>
                  );
                })}
              </CardContent>
            </Card>

            <Card className="ring-border/90">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">By meal time</CardTitle>
                <CardDescription className="text-xs">Distribution across verified {activeCurrency} receipts</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" role="presentation">
                  {data.meal_periods.map((mp) => (
                    <div
                      key={mp.meal_period}
                      title={`${mp.meal_period.replaceAll("_", " ")}: ${mp.count}`}
                      className={cn("h-full transition-[width] duration-300", MEAL_COLORS[mp.meal_period] ?? "bg-muted-foreground/40")}
                      style={{ width: `${Math.max(2, (mp.count / totalMeals) * 100)}%` }}
                    />
                  ))}
                </div>
                <ul className="space-y-2">
                  {data.meal_periods.map((mp) => {
                    const pct = Math.round((mp.count / totalMeals) * 100);
                    return (
                      <li key={mp.meal_period} className="flex items-center justify-between text-xs">
                        <span className="flex items-center gap-2 font-medium capitalize text-foreground">
                          <span
                            className={cn("size-2 rounded-full", MEAL_COLORS[mp.meal_period] ?? "bg-muted-foreground/40")}
                            aria-hidden="true"
                          />
                          {mp.meal_period.replaceAll("_", " ")}
                        </span>
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {mp.count} receipt{mp.count === 1 ? "" : "s"} ({pct}%)
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </CardContent>
            </Card>
          </div>

          {anomalies.length > 0 && (
            <Alert className="border-amber-200/90 bg-amber-50/60 text-amber-950 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-100">
              <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
              <AlertTitle className="text-sm font-semibold">Unusual spend</AlertTitle>
              <AlertDescription className="mt-1">
                <ul className="space-y-1 text-xs">
                  {anomalies.map((a) => (
                    <li key={a.receipt_id}>
                      <Link href={`/receipts/${a.receipt_id}`} className="font-semibold underline underline-offset-2">
                        {formatMerchantLabel(a.merchant_name, "Unknown merchant")} ({a.purchase_local_date})
                      </Link>
                      : {a.summary_text}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
        </>
      )}
    </div>
  );
}
