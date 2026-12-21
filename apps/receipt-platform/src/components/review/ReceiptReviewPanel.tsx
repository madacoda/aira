"use client";

import { AlertTriangle, CheckCircle2, Sparkles, Wrench, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatMoney } from "@/lib/format";
import type { ReceiptReviewReport, ReviewGrade, ReviewStatus } from "@/lib/cv/reviewer";
import { cn } from "cn";

const GRADE_STYLES: Record<ReviewGrade, string> = {
  A: "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-500/40 dark:bg-emerald-950/60 dark:text-emerald-300",
  B: "border-teal-300 bg-teal-50 text-teal-900 dark:border-teal-500/40 dark:bg-teal-950/60 dark:text-teal-300",
  C: "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300",
  D: "border-orange-300 bg-orange-50 text-orange-900 dark:border-orange-500/40 dark:bg-orange-950/60 dark:text-orange-300",
  F: "border-red-300 bg-red-50 text-red-900 dark:border-red-500/40 dark:bg-red-950/60 dark:text-red-300",
};

const CHECK_STYLES: Record<ReviewStatus, string> = {
  pass: "border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-500/25 dark:bg-emerald-950/25",
  warn: "border-amber-200/90 bg-amber-50/50 dark:border-amber-500/30 dark:bg-amber-950/25",
  fail: "border-red-200/90 bg-red-50/50 dark:border-red-500/30 dark:bg-red-950/25",
};

function CheckIcon({ status }: { status: ReviewStatus }) {
  if (status === "pass") {
    return <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />;
  }
  if (status === "warn") {
    return <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />;
  }
  return <XCircle className="mt-0.5 size-4 shrink-0 text-red-700 dark:text-red-400" aria-hidden="true" />;
}

export function ReceiptReviewPanel({
  review,
  currency,
  rawOcrText,
  rawExtractionJson,
  onOpenFix,
}: {
  review: ReceiptReviewReport;
  currency: string;
  rawOcrText: string | null;
  rawExtractionJson?: unknown;
  onOpenFix: () => void;
}) {
  const trustPct = Math.round(review.trust_score * 100);
  const flaggedItems = (review.item_reviews ?? []).filter((ir) => ir.status !== "pass");
  const passedCount = review.checks.filter((c) => c.status === "pass").length;
  const issueCount = review.checks.length - passedCount;
  const showFixButton =
    review.needs_attention ||
    review.suggestions.length > 0 ||
    review.orphaned_priced_lines.length > 0 ||
    flaggedItems.length > 0;
  const hasRawJson = rawExtractionJson !== null && rawExtractionJson !== undefined;

  return (
    <details
      aria-labelledby="deep-review-heading"
      className="review-disclosure rounded-xl border border-border bg-card"
    >
      <summary className="px-4 py-3 text-sm font-medium text-foreground select-none hover:bg-muted/35">
        <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span id="deep-review-heading" className="font-semibold">
              Scan &amp; check details
            </span>
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {issueCount === 0
                ? `${passedCount}/${review.checks.length} checks passed`
                : `${issueCount} to check`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className={cn("h-5 font-mono text-[11px] font-bold", GRADE_STYLES[review.grade])}>
              Grade {review.grade}
            </Badge>
            <Badge variant="secondary" className="h-5 font-mono text-[11px] tabular-nums">
              {trustPct}%
            </Badge>
            {!review.human_verified && review.needs_attention && (
              <Badge
                variant="outline"
                className="h-5 border-amber-200 bg-amber-50 text-[11px] text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300"
              >
                Needs review
              </Badge>
            )}
          </div>
        </div>
      </summary>

      <div className="space-y-4 border-t border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">{review.summary}</p>
          {showFixButton && (
            <Button size="sm" onClick={onOpenFix}>
              <Wrench className="size-3.5" aria-hidden="true" />
              Review &amp; fix
            </Button>
          )}
        </div>

        <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {review.checks.map((check) => (
            <li key={check.key} className={cn("flex items-start gap-2 rounded-lg border p-3 text-xs", CHECK_STYLES[check.status])}>
              <CheckIcon status={check.status} />
              <div className="min-w-0 space-y-0.5">
                <div className="font-semibold text-foreground">{check.label}</div>
                <p className="break-words text-muted-foreground">{check.detail}</p>
              </div>
            </li>
          ))}
        </ul>

        {flaggedItems.length > 0 && (
          <div className="rounded-lg border border-border bg-muted/35 p-3.5">
            <div className="mb-2 text-xs font-semibold text-foreground">
              Items to check ({flaggedItems.length})
            </div>
            <ul className="space-y-1.5 text-xs">
              {flaggedItems.map((ir) => (
                <li
                  key={`${ir.index}-${ir.raw_name}`}
                  className={cn("flex flex-wrap items-start justify-between gap-2 rounded-md border px-3 py-2", CHECK_STYLES[ir.status])}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 font-semibold text-foreground">
                      <span className="font-mono text-[11px] text-muted-foreground">#{ir.index + 1}</span>
                      <span>{ir.raw_name}</span>
                    </div>
                    <p className="break-words text-[11px] text-muted-foreground">{ir.issues.join(" ")}</p>
                  </div>
                  <Badge
                    variant="outline"
                    className={cn(
                      "h-5 text-[10px] font-bold uppercase",
                      ir.status === "fail"
                        ? "border-red-300 bg-red-100 text-red-900 dark:border-red-500/40 dark:bg-red-950 dark:text-red-300"
                        : "border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-500/40 dark:bg-amber-950 dark:text-amber-300",
                    )}
                  >
                    {ir.status === "fail" ? "Issue" : "Review"}
                  </Badge>
                </li>
              ))}
            </ul>
          </div>
        )}

        {review.orphaned_priced_lines.length > 0 && (
          <div className="rounded-lg border border-amber-200/90 bg-amber-50/45 p-3.5 dark:border-amber-500/30 dark:bg-amber-950/25">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-amber-950 dark:text-amber-200">
                Unmatched lines ({review.orphaned_priced_lines.length})
              </span>
              <span className="text-[11px] text-amber-800 dark:text-amber-300/90">
                Found on the receipt but not included in items or totals.
              </span>
            </div>
            <ul className="space-y-1.5 text-xs">
              {review.orphaned_priced_lines.map((line) => (
                <li
                  key={`${line.line_index}-${line.label}-${line.amount}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-mono text-[11px] text-foreground">{line.raw_line}</span>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span>Suggested: {line.suggested_role.replace("_", " ")}</span>
                      {line.matches_math_delta && (
                        <Badge
                          variant="outline"
                          className="h-4 border-emerald-300 bg-emerald-50 px-1.5 text-[10px] font-semibold text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-950 dark:text-emerald-300"
                        >
                          Matches math delta
                        </Badge>
                      )}
                    </div>
                  </div>
                  <span className="font-mono font-semibold text-foreground tabular-nums">
                    {line.is_negative ? "-" : ""}
                    {formatMoney(currency, line.amount)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {review.suggestions.length > 0 && (
          <div className="rounded-lg border border-primary/25 bg-accent/55 p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
                Suggested fixes ({review.suggestions.length})
              </span>
              <Button variant="link" size="xs" onClick={onOpenFix}>
                Open editor
              </Button>
            </div>
            <ul className="flex flex-wrap gap-1.5">
              {review.suggestions.map((s) => (
                <li
                  key={s.id}
                  title={s.reason}
                  className="rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground"
                >
                  {s.label}
                  {s.resolves_math && (
                    <span className="ml-1.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                      Balances total
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {rawOcrText && (
          <details className="review-disclosure rounded-lg border border-border bg-muted/40 px-3.5 py-2.5">
            <summary className="text-xs font-semibold text-foreground select-none">
              <span>Raw OCR text</span>
            </summary>
            <pre className="mt-2.5 max-h-56 overflow-auto rounded-md bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-100 whitespace-pre-wrap">
              {rawOcrText}
            </pre>
          </details>
        )}

        {hasRawJson && (
          <details className="review-disclosure rounded-lg border border-border bg-muted/40 px-3.5 py-2.5">
            <summary className="text-xs font-semibold text-foreground select-none">
              <span>Raw extraction JSON</span>
            </summary>
            <pre className="mt-2.5 max-h-64 overflow-auto rounded-md bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-100">
              {JSON.stringify(rawExtractionJson, null, 2)}
            </pre>
          </details>
        )}
      </div>
    </details>
  );
}
