"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { detectFoodGateDrift } from "@/lib/cv/eval-metrics";
import type { FoodGateStatsRow } from "@/lib/ports";

const pct = (num: number, den: number) => (den > 0 ? `${((num / den) * 100).toFixed(1)}%` : "–");

/**
 * Food gate health per classifier version, last 30 days (todo-ai-optimization.md P3.3).
 * Watch: a rising dispute or wrong-reject share means the rules drifted; a rising review share floods the queue.
 */
export function FoodGatePanel() {
  const [rows, setRows] = useState<FoodGateStatsRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const driftAlerts = useMemo(() => (rows ? detectFoodGateDrift(rows) : []), [rows]);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/insights/food-gate?days=30", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        const json = (await res.json()) as { rows?: FoodGateStatsRow[]; error?: string };
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        setRows(json.rows ?? []);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load food gate stats.");
      });
    return () => controller.abort();
  }, []);

  return (
    <Card className="ring-border/80">
      <CardContent className="space-y-2 py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Food gate, last 30 days</h2>
          <p className="text-xs text-muted-foreground">
            Targets: wrongly rejected food ≤ 0.5%, held for review ≤ 10%, disputes trending down per version.
          </p>
        </div>
        {driftAlerts.length > 0 && (
          <Alert className="border-amber-300 bg-amber-50/70 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/35 dark:text-amber-100">
            <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
            <AlertTitle className="text-xs font-semibold">Food gate drift detected</AlertTitle>
            <AlertDescription className="text-xs text-amber-900 dark:text-amber-200">
              <ul className="list-disc space-y-0.5 pl-4">
                {driftAlerts.map((a) => (
                  <li key={`${a.kind}-${a.version}`}>{a.message}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
        {!error && rows === null && <p className="text-xs text-muted-foreground">Loading…</p>}
        {rows && rows.length === 0 && <p className="text-xs text-muted-foreground">No uploads in the last 30 days.</p>}
        {rows && rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <caption className="sr-only">Food gate decisions per classifier version</caption>
              <thead className="text-muted-foreground">
                <tr className="text-left">
                  <th scope="col" className="py-1 pr-3 font-medium">Rules version</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Graded</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Food</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Unsure, counted</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Held for review</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Rejected</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Disputed</th>
                  <th scope="col" className="py-1 text-right font-medium">Wrong rejects (reviewed)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={String(r.classifier_version)} className="border-t border-border">
                    <td className="py-1 pr-3">{r.classifier_version === null ? "Not graded yet" : `v${r.classifier_version}`}</td>
                    <td className="py-1 pr-3 text-right">{r.graded}</td>
                    <td className="py-1 pr-3 text-right">{r.food}</td>
                    <td className="py-1 pr-3 text-right">
                      {r.unsure_counted} <span className="text-muted-foreground">({pct(r.unsure_counted, r.graded)})</span>
                    </td>
                    <td className="py-1 pr-3 text-right">
                      {r.held_for_review} <span className="text-muted-foreground">({pct(r.held_for_review, r.graded)})</span>
                    </td>
                    <td className="py-1 pr-3 text-right">
                      {r.rejected} <span className="text-muted-foreground">({pct(r.rejected, r.graded)})</span>
                    </td>
                    <td className="py-1 pr-3 text-right">
                      {r.disputed} <span className="text-muted-foreground">({pct(r.disputed, r.rejected)})</span>
                    </td>
                    <td className="py-1 text-right">
                      {r.reviewed_wrong_reject} / {r.reviewed_wrong_reject + r.reviewed_correct_reject}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
