"use client";

import { Fragment, useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Download,
  Info,
  Search,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type {
  ColumnProfile,
  ColumnSemanticType,
  FindingSeverity,
  ParserInsightReport,
} from "@/lib/parser/types";
import { cn } from "cn";
import { parseStageLabel, startStageLabels, type RunSource } from "./LiveTelemetryStrip";

interface InsightWorkspaceProps {
  report: ParserInsightReport;
  source: RunSource;
  clientTransferMs: number;
  clientElapsedMs: number;
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function fmtNum(n: number): string {
  if (Math.abs(n) >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(2);
}

function severityLabel(severity: FindingSeverity): string {
  if (severity === "CRITICAL") return "Critical";
  if (severity === "WARN") return "Warning";
  return "Note";
}

function SeverityIcon({ severity }: { severity: FindingSeverity }) {
  if (severity === "CRITICAL") {
    return <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />;
  }
  if (severity === "WARN") {
    return <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />;
  }
  return <Info className="mt-0.5 size-4 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />;
}

function summarizeColumnRange(col: ColumnProfile): string {
  if (col.numeric) {
    return `${fmtNum(col.numeric.min)} .. ${fmtNum(col.numeric.max)} (avg ${fmtNum(col.numeric.mean)})`;
  }
  if (col.dates) {
    return `${col.dates.minDate} to ${col.dates.maxDate}`;
  }
  if (col.nonNullCount === 0) return "All empty";
  return `${col.minLength}..${col.maxLength} chars (avg ${col.avgLength})`;
}

function buildHeadlineSummary(report: ParserInsightReport): string {
  const { rowCount, columnCount, nullCells } = report.summary;
  const rowWord = rowCount === 1 ? "row" : "rows";
  const colWord = columnCount === 1 ? "column" : "columns";
  const base =
    nullCells === 0
      ? `${fmtInt(rowCount)} ${rowWord} across ${fmtInt(columnCount)} ${colWord} with no missing values.`
      : `${fmtInt(rowCount)} ${rowWord} across ${fmtInt(columnCount)} ${colWord} (${report.summary.completenessPct.toFixed(1)}% filled, ${fmtInt(nullCells)} blank).`;

  const actionItems = report.findings
    .filter((f) => f.severity === "CRITICAL" || f.severity === "WARN")
    .slice(0, 3)
    .map((f) => f.title.charAt(0).toLowerCase() + f.title.slice(1));

  if (actionItems.length === 0) {
    return `${base} Everything looks clean and ready to use.`;
  }
  if (actionItems.length === 1) {
    return `${base} Worth checking: ${actionItems[0]}.`;
  }
  if (actionItems.length === 2) {
    return `${base} Worth checking: ${actionItems[0]} and ${actionItems[1]}.`;
  }
  return `${base} Worth checking: ${actionItems[0]}, ${actionItems[1]}, and ${actionItems[2]}.`;
}

function renderUniqueLabel(col: ColumnProfile): string {
  if (col.nonNullCount === 0) return "Empty";
  if (col.distinctMode === "exact" && col.distinctCount === col.nonNullCount) return "All unique";
  return "Mostly unique";
}

export function InsightWorkspace({
  report,
  source,
  clientTransferMs,
  clientElapsedMs,
}: InsightWorkspaceProps) {
  const [colSearch, setColSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [expandedCol, setExpandedCol] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  const availableTypes = useMemo(() => {
    const set = new Set<ColumnSemanticType>();
    for (const c of report.columns) set.add(c.inferredType);
    return [...set].sort();
  }, [report.columns]);

  const filteredColumns = useMemo(() => {
    const q = colSearch.trim().toLowerCase();
    return report.columns.filter((c) => {
      if (typeFilter !== "all" && c.inferredType !== typeFilter) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.inferredType.toLowerCase().includes(q) ||
        c.sampleValues.some((s) => s.toLowerCase().includes(q))
      );
    });
  }, [report.columns, colSearch, typeFilter]);

  const summaryLine = useMemo(() => buildHeadlineSummary(report), [report]);
  const issueCount = useMemo(
    () => report.findings.filter((f) => f.severity === "CRITICAL" || f.severity === "WARN").length,
    [report.findings],
  );

  async function handleCopyJson() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }

  function handleDownloadJson() {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeStem = report.summary.fileName.replace(/[^a-zA-Z0-9._-]+/g, "-");
    a.href = url;
    a.download = `${safeStem}-parser-insight.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const timingRows = [
    {
      stage: startStageLabels(source, report.dialect.engine ?? null).part,
      ms: clientTransferMs,
      detail:
        source === "sample"
          ? "Request and engine start. The sample is read on the server, nothing is uploaded"
          : report.dialect.engine === "rust-native"
            ? "Request, file upload and engine start, before format detection"
            : "Request and the first bytes of the upload. The rest arrives during parsing",
    },
    {
      stage: "Detect format",
      ms: report.timings.detectMs,
      detail: `${report.dialect.delimiterLabel}, ${report.dialect.encoding.toUpperCase()}, ${report.dialect.lineEnding}`,
    },
    {
      stage: parseStageLabel(report.dialect.compressed),
      ms: report.timings.parseMs,
      detail:
        report.dialect.compressed && report.dialect.compressed !== "none"
          ? `${fmtInt(report.timings.rowsPerSecParse)} rows/s, including decompression`
          : `${fmtInt(report.timings.rowsPerSecParse)} rows/s`,
    },
    {
      stage: "Profile columns",
      ms: report.timings.profileMs,
      detail: "Types, blanks, uniqueness, ranges, top values, and format stats",
    },
    {
      stage: "Run checks",
      ms: report.timings.rulesMs,
      detail: "Skew, partial years, key checks, formula safety, and score",
    },
  ];
  const sumMs = Math.max(0.01, timingRows.reduce((acc, r) => acc + r.ms, 0));

  return (
    <Tabs defaultValue="overview" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 pb-1">
        <TabsList
          variant="line"
          className="h-auto w-full justify-start overflow-x-auto pb-0 sm:w-auto"
          aria-label="Parser insight views"
        >
          <TabsTrigger value="overview" className="flex-none px-3 py-2 text-xs sm:text-sm">
            Overview
            {issueCount > 0 && (
              <Badge variant="secondary" className="ml-1 h-4 px-1.5 font-mono text-[10px] tabular-nums">
                {issueCount}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="columns" className="flex-none px-3 py-2 text-xs sm:text-sm">
            Columns
            <Badge variant="secondary" className="ml-1 h-4 px-1.5 font-mono text-[10px] tabular-nums">
              {report.columns.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="preview" className="flex-none px-3 py-2 text-xs sm:text-sm">
            Preview
            {report.summary.malformedRowCount > 0 && (
              <Badge
                variant="outline"
                className="ml-1 h-4 border-amber-300 bg-amber-50 px-1.5 font-mono text-[10px] text-amber-800 tabular-nums dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300"
              >
                {report.summary.malformedRowCount} ragged
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="timing" className="flex-none px-3 py-2 text-xs sm:text-sm">
            Timing
          </TabsTrigger>
        </TabsList>

        <div className="flex items-center gap-1.5 pb-1">
          <Button type="button" variant="outline" size="xs" onClick={() => void handleCopyJson()}>
            {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
            {copied ? "Copied" : "Copy JSON"}
          </Button>
          <Button type="button" variant="outline" size="xs" onClick={handleDownloadJson}>
            <Download className="size-3" aria-hidden="true" />
            Export JSON
          </Button>
        </div>
      </div>

      {/* Tab 1: Overview */}
      <TabsContent value="overview" className="space-y-4">
        <div className="rounded-lg border border-border/80 bg-muted/35 px-4 py-3 text-sm leading-relaxed text-foreground">
          {summaryLine}
        </div>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Card className="ring-border/80">
            <CardContent className="p-4">
              <p className="text-xs font-medium text-muted-foreground">Rows</p>
              <p className="mt-1 font-mono text-xl font-semibold text-foreground tabular-nums">
                {fmtInt(report.summary.rowCount)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {fmtInt(report.summary.columnCount)} columns · {fmtBytes(report.summary.decompressedBytes)}
              </p>
            </CardContent>
          </Card>

          <Card className="ring-border/80">
            <CardContent className="p-4">
              <p className="text-xs font-medium text-muted-foreground">Completeness</p>
              <p className="mt-1 font-mono text-xl font-semibold text-foreground tabular-nums">
                {report.summary.completenessPct.toFixed(1)}%
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {report.summary.nullCells === 0
                  ? "No blank cells"
                  : `${fmtInt(report.summary.nullCells)} blank of ${fmtInt(report.summary.totalCells)}`}
              </p>
            </CardContent>
          </Card>

          <Card className="ring-border/80">
            <CardContent className="p-4">
              <p className="text-xs font-medium text-muted-foreground">Health score</p>
              <p className="mt-1 font-mono text-xl font-semibold text-foreground tabular-nums">
                {report.quality.overall.toFixed(1)}
                <span className="text-sm font-normal text-muted-foreground"> / 100</span>
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                Rows {report.quality.rowIntegrity}% · Types {report.quality.typeConsistency}%
              </p>
            </CardContent>
          </Card>

          <Card className="ring-border/80">
            <CardContent className="p-4">
              <p className="text-xs font-medium text-muted-foreground">Quoted &amp; special cells</p>
              <p className="mt-1 font-mono text-xl font-semibold text-foreground tabular-nums">
                {fmtInt(report.summary.embeddedDelimiterFields)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {report.summary.multilineFields} multiline · {report.summary.malformedRowCount} ragged
              </p>
            </CardContent>
          </Card>
        </div>

        <div className="grid gap-4 lg:grid-cols-3">
          <Card className="lg:col-span-2 ring-border/80">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-semibold">Findings</CardTitle>
              <CardDescription className="text-xs">
                What stands out in formatting, completeness, keys, and trends.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {report.findings.length === 0 ? (
                <p className="py-4 text-sm text-muted-foreground">Nothing flagged for this file.</p>
              ) : (
                <ul className="divide-y divide-border/70">
                  {report.findings.map((f, idx) => (
                    <li key={`${f.code}-${f.column ?? idx}`} className="flex gap-3 py-3 first:pt-0 last:pb-0">
                      <SeverityIcon severity={f.severity} />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{f.title}</span>
                          <Badge
                            variant="outline"
                            className={cn(
                              "h-4 px-1.5 text-[10px] font-medium",
                              f.severity === "CRITICAL" &&
                                "border-red-300 bg-red-50 text-red-800 dark:border-red-500/40 dark:bg-red-950/60 dark:text-red-300",
                              f.severity === "WARN" &&
                                "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300",
                              f.severity === "INFO" &&
                                "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/40 dark:bg-sky-950/60 dark:text-sky-300",
                            )}
                          >
                            {severityLabel(f.severity)}
                          </Badge>
                          {f.column && (
                            <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px] font-normal">
                              {f.column}
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">{f.detail}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card className="ring-border/80">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-semibold">Health score</CardTitle>
              <CardDescription className="text-xs">Score across 5 health checks.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {[
                { label: "Completeness (30%)", value: report.quality.completeness },
                { label: "Row integrity (30%)", value: report.quality.rowIntegrity },
                { label: "Type consistency (15%)", value: report.quality.typeConsistency },
                { label: "Formula safety (15%)", value: report.quality.formulaSafety },
                { label: "Header hygiene (10%)", value: report.quality.headerHygiene },
              ].map((item) => (
                <div key={item.label} className="space-y-1">
                  <div className="flex items-center justify-between text-xs tabular-nums">
                    <span className="text-muted-foreground">{item.label}</span>
                    <span className="font-mono font-medium text-foreground">{item.value.toFixed(1)}%</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width]",
                        item.value >= 90
                          ? "bg-emerald-600 dark:bg-emerald-400"
                          : item.value >= 70
                            ? "bg-amber-500 dark:bg-amber-400"
                            : "bg-destructive",
                      )}
                      style={{ width: `${Math.min(100, Math.max(0, item.value))}%` }}
                    />
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>
      </TabsContent>

      {/* Tab 2: Columns */}
      <TabsContent value="columns" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
            <Input
              value={colSearch}
              onChange={(e) => setColSearch(e.target.value)}
              placeholder="Filter columns or samples..."
              className="h-8 pl-8 text-xs"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={typeFilter === "all" ? "default" : "outline"}
              onClick={() => setTypeFilter("all")}
            >
              All ({report.columns.length})
            </Button>
            {availableTypes.map((t) => (
              <Button
                key={t}
                type="button"
                size="xs"
                variant={typeFilter === t ? "default" : "outline"}
                onClick={() => setTypeFilter(t)}
              >
                {t}
              </Button>
            ))}
          </div>
        </div>

        <Card className="overflow-hidden ring-border/80">
          <h2 id="parser-columns-heading" className="visually-hidden">
            Column profiles
          </h2>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="parser-columns-heading"
            className="parser-table-scroller"
          >
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-border bg-muted/95 text-[11px] font-medium text-muted-foreground backdrop-blur">
                <tr>
                  <th className="px-3 py-2.5">Column</th>
                  <th className="px-3 py-2.5">Type</th>
                  <th className="px-3 py-2.5 text-right">Blank %</th>
                  <th className="px-3 py-2.5 text-right">Unique</th>
                  <th className="px-3 py-2.5">Range / Stats</th>
                  <th className="px-3 py-2.5">Most common</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {filteredColumns.map((col) => {
                  const open = expandedCol === col.index;
                  const top = col.topValues[0];
                  return (
                    <Fragment key={col.index}>
                      <tr
                        onClick={() => setExpandedCol(open ? null : col.index)}
                        className="cursor-pointer transition-colors hover:bg-muted/45"
                      >
                        <td className="max-w-[220px] px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <ChevronDown
                              className={cn(
                                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                                open ? "rotate-0" : "-rotate-90",
                              )}
                              aria-hidden="true"
                            />
                            <span className="truncate font-medium text-foreground">{col.name}</span>
                            {col.isPrimaryKeyCandidate && (
                              <Badge variant="outline" className="h-4 px-1 font-mono text-[9px] text-primary">
                                Key
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <Badge variant="secondary" className="font-mono text-[10px]">
                            {col.inferredType}
                          </Badge>
                          <span className="ml-1.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                            {Math.round(col.typeConfidence * 100)}%
                          </span>
                        </td>
                        <td
                          className={cn(
                            "px-3 py-2.5 text-right font-mono tabular-nums",
                            col.nullPct >= 20
                              ? "font-semibold text-amber-700 dark:text-amber-400"
                              : "text-foreground",
                          )}
                        >
                          {col.nullPct.toFixed(1)}%
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono whitespace-nowrap tabular-nums">
                          {col.distinctMode === "hll" ? "~" : ""}
                          {fmtInt(col.distinctCount)}
                        </td>
                        <td className="max-w-[260px] truncate px-3 py-2.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                          {summarizeColumnRange(col)}
                        </td>
                        <td className="max-w-[220px] px-3 py-2.5">
                          {col.topValuesMode === "mostly_unique" || !top ? (
                            <span className="text-muted-foreground">{renderUniqueLabel(col)}</span>
                          ) : (
                            <div className="flex items-center gap-2">
                              <span className="truncate text-foreground" title={top.value}>
                                {top.value}
                              </span>
                              <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                                {col.topValuesMode === "heavy_hitters" ? "≥" : ""}
                                {top.sharePct.toFixed(1)}%
                              </span>
                            </div>
                          )}
                        </td>
                      </tr>
                      {open && (
                        <tr className="bg-muted/25">
                          <td colSpan={6} className="px-6 py-4">
                            <div className="grid gap-4 md:grid-cols-2">
                              <div className="space-y-2">
                                <div className="flex items-center gap-2">
                                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                                    Most common values
                                  </p>
                                  <Badge variant="outline" className="h-4 px-1.5 text-[9px] font-normal">
                                    {col.topValuesMode === "exact"
                                      ? "Exact"
                                      : col.topValuesMode === "heavy_hitters"
                                        ? "Lower bound"
                                        : "Unique"}
                                  </Badge>
                                </div>
                                {col.topValuesMode === "mostly_unique" || col.topValues.length === 0 ? (
                                  <p className="text-xs text-muted-foreground">
                                    No repeated values stand out in this column ({renderUniqueLabel(col).toLowerCase()}).
                                  </p>
                                ) : (
                                  <div className="space-y-1.5">
                                    {col.topValues.map((item) => (
                                      <div key={item.value} className="space-y-0.5">
                                        <div className="flex items-center justify-between gap-2 text-[11px]">
                                          <span className="truncate font-mono text-foreground">{item.value}</span>
                                          <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                                            {col.topValuesMode === "heavy_hitters" ? "≥" : ""}
                                            {fmtInt(item.count)} ({item.sharePct.toFixed(1)}%)
                                          </span>
                                        </div>
                                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                          <div
                                            className="h-full rounded-full bg-primary"
                                            style={{ width: `${Math.min(100, Math.max(2, item.sharePct))}%` }}
                                          />
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>

                              <div className="space-y-3 text-xs">
                                <div>
                                  <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                                    Details
                                  </p>
                                  <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                                    <Badge variant="outline">Filled: {fmtInt(col.nonNullCount)}</Badge>
                                    <Badge variant="outline">Blank: {fmtInt(col.nullCount)}</Badge>
                                    <Badge variant="outline">
                                      Unique: {col.distinctMode === "hll" ? "Estimated (~0.8% margin)" : "Exact"}
                                    </Badge>
                                    <Badge variant="outline">{col.uniquenessPct}% unique</Badge>
                                    {col.embeddedDelimiterCount > 0 && (
                                      <Badge variant="outline" className="border-amber-300 text-amber-800 dark:border-amber-500/40 dark:text-amber-300">
                                        Quoted delimiters: {fmtInt(col.embeddedDelimiterCount)}
                                      </Badge>
                                    )}
                                    {col.multilineCount > 0 && (
                                      <Badge variant="outline" className="border-amber-300 text-amber-800 dark:border-amber-500/40 dark:text-amber-300">
                                        Multiline: {fmtInt(col.multilineCount)}
                                      </Badge>
                                    )}
                                    {col.whitespacePaddedCount > 0 && (
                                      <Badge variant="outline">
                                        Extra spaces: {fmtInt(col.whitespacePaddedCount)}
                                      </Badge>
                                    )}
                                    {col.formulaRiskCount > 0 && (
                                      <Badge variant="outline" className="border-red-300 text-red-800 dark:border-red-500/40 dark:text-red-300">
                                        Formula triggers: {fmtInt(col.formulaRiskCount)}
                                      </Badge>
                                    )}
                                  </div>
                                </div>

                                {col.urlStats && (
                                  <div className="space-y-1.5 rounded-md border border-border/70 bg-background/80 p-2.5 text-[11px]">
                                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                                      <span>HTTPS: {fmtInt(col.urlStats.httpsCount)}</span>
                                      <span>HTTP: {fmtInt(col.urlStats.httpCount)}</span>
                                      {col.urlStats.otherCount > 0 && (
                                        <span>Other: {fmtInt(col.urlStats.otherCount)}</span>
                                      )}
                                    </div>
                                    {col.urlStats.topTlds.length > 0 && (
                                      <div className="flex flex-wrap gap-1">
                                        {col.urlStats.topTlds.map((t) => (
                                          <Badge key={t.tld} variant="secondary" className="font-mono text-[10px] tabular-nums">
                                            .{t.tld} {t.sharePct.toFixed(1)}%
                                          </Badge>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                )}

                                {col.phoneStats && (
                                  <div className="rounded-md border border-border/70 bg-background/80 px-2.5 py-2 font-mono text-[11px] tabular-nums">
                                    {col.phoneStats.extensionPct.toFixed(1)}% include extensions ({fmtInt(col.phoneStats.withExtensionCount)})
                                  </div>
                                )}

                                {col.numeric && (
                                  <div className="grid grid-cols-3 gap-2 rounded-md border border-border/70 bg-background/80 p-2.5 font-mono text-[11px] tabular-nums">
                                    <div>
                                      <span className="block text-[10px] text-muted-foreground">Average</span>
                                      {fmtNum(col.numeric.mean)}
                                    </div>
                                    <div>
                                      <span className="block text-[10px] text-muted-foreground">Spread</span>
                                      {fmtNum(col.numeric.stddev)}
                                    </div>
                                    <div>
                                      <span className="block text-[10px] text-muted-foreground">Sum</span>
                                      {fmtNum(col.numeric.sum)}
                                    </div>
                                  </div>
                                )}

                                {col.dates && col.dates.yearlyCohorts.length > 0 && (
                                  <div className="space-y-1">
                                    <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                                      By year
                                    </p>
                                    <div className="overflow-hidden rounded-md border border-border/70 bg-background/80">
                                      <table className="w-full text-[11px] tabular-nums">
                                        <thead className="border-b border-border/70 bg-muted/60 text-muted-foreground">
                                          <tr>
                                            <th className="px-2 py-1 text-left">Year</th>
                                            <th className="px-2 py-1 text-right">Rows</th>
                                            <th className="px-2 py-1 text-right">Days</th>
                                            <th className="px-2 py-1 text-right">Rows/day</th>
                                          </tr>
                                        </thead>
                                        <tbody className="divide-y divide-border/50 font-mono">
                                          {col.dates.yearlyCohorts.map((y) => (
                                            <tr key={y.year}>
                                              <td className="px-2 py-1">{y.year}</td>
                                              <td className="px-2 py-1 text-right">{fmtInt(y.count)}</td>
                                              <td className="px-2 py-1 text-right">{fmtInt(y.activeDays)}</td>
                                              <td className="px-2 py-1 text-right">{y.rowsPerDay.toFixed(2)}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  </div>
                                )}

                                {col.sampleValues.length > 0 && (
                                  <div>
                                    <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                                      Sample values
                                    </p>
                                    <div className="flex flex-wrap gap-1">
                                      {col.sampleValues.map((s) => (
                                        <code
                                          key={s}
                                          className="max-w-[260px] truncate rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground"
                                        >
                                          {s}
                                        </code>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {filteredColumns.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                      No columns match your filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </TabsContent>

      {/* Tab 3: Preview */}
      <TabsContent value="preview" className="space-y-4">
        {report.malformedRows.length > 0 && (
          <Card className="overflow-hidden border-amber-300/80 ring-amber-200/60 dark:border-amber-500/40">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold text-amber-900 dark:text-amber-300">
                Ragged rows ({fmtInt(report.summary.malformedRowCount)}
                {report.summary.malformedRowsTruncated ? ", showing first 50" : ""})
              </CardTitle>
              <CardDescription className="text-xs">
                These rows were padded or trimmed so the rest of the file stayed readable.
              </CardDescription>
            </CardHeader>
            <div className="parser-table-scroller max-h-[240px]">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-border bg-muted/95 text-[11px] text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-right">Row</th>
                    <th className="px-3 py-2">Issue</th>
                    <th className="px-3 py-2 text-right">Columns</th>
                    <th className="px-3 py-2">Snippet</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70 font-mono text-[11px]">
                  {report.malformedRows.map((m) => (
                    <tr key={`${m.rowNumber}-${m.reason}`}>
                      <td className="px-3 py-1.5 text-right tabular-nums">#{m.rowNumber}</td>
                      <td className="px-3 py-1.5">{m.reason.replace(/_/g, " ")}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {m.actualColumns} / {m.expectedColumns}
                      </td>
                      <td className="max-w-[420px] truncate px-3 py-1.5 text-muted-foreground">{m.snippet}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        <Card className="overflow-hidden ring-border/80">
          <CardHeader className="pb-2">
            <CardTitle id="parser-preview-heading" className="text-sm font-semibold">
              First {fmtInt(report.previewRows.length)} of {fmtInt(report.summary.rowCount)} rows
            </CardTitle>
            <CardDescription className="text-xs">
              Amber dot marks quoted commas or line breaks. Red dot marks spreadsheet formula triggers.
            </CardDescription>
          </CardHeader>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="parser-preview-heading"
            className="parser-table-scroller"
          >
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-border bg-muted/95 text-[11px] font-medium text-muted-foreground backdrop-blur">
                <tr>
                  <th className="px-3 py-2 text-right">#</th>
                  {report.headers.map((h) => (
                    <th key={h} className="max-w-[200px] truncate px-3 py-2 whitespace-nowrap">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {report.previewRows.map((row) => (
                  <tr key={row.rowNumber} className="hover:bg-muted/35">
                    <td className="px-3 py-1.5 text-right font-mono text-[11px] text-muted-foreground tabular-nums">
                      {row.rowNumber}
                    </td>
                    {row.values.map((val, colIdx) => {
                      const hasSpecial =
                        row.embeddedDelimiterIndices.includes(colIdx) ||
                        row.multilineIndices.includes(colIdx);
                      const isFormula = row.formulaRiskIndices.includes(colIdx);
                      return (
                        <td
                          key={colIdx}
                          className="max-w-[240px] truncate px-3 py-1.5 font-mono text-[11px] whitespace-nowrap"
                          title={val}
                        >
                          {val.length === 0 ? (
                            <span className="rounded bg-muted px-1 py-0.5 text-[10px] italic text-muted-foreground">
                              empty
                            </span>
                          ) : (
                            <span className="inline-flex max-w-full items-center gap-1.5">
                              {isFormula && (
                                <span
                                  className="size-1.5 shrink-0 rounded-full bg-destructive"
                                  title="Spreadsheet formula trigger"
                                  aria-label="Formula risk"
                                />
                              )}
                              {!isFormula && hasSpecial && (
                                <span
                                  className="size-1.5 shrink-0 rounded-full bg-amber-500"
                                  title="Quoted delimiter or line break"
                                  aria-label="Quoted special character"
                                />
                              )}
                              <span className="truncate">{val.replace(/\r?\n/g, " ↵ ")}</span>
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </TabsContent>

      {/* Tab 4: Timing */}
      <TabsContent value="timing" className="space-y-4">
        <Card className="overflow-hidden ring-border/80">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">Timing breakdown</CardTitle>
            <CardDescription className="text-xs">
              Measured in a single streaming pass over the input.
            </CardDescription>
          </CardHeader>
          <div className="parser-table-scroller">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-border bg-muted/80 text-[11px] font-medium text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5">Stage</th>
                  <th className="px-4 py-2.5 text-right">Duration</th>
                  <th className="px-4 py-2.5 text-right">Share</th>
                  <th className="px-4 py-2.5">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {timingRows.map((row) => (
                  <tr key={row.stage}>
                    <td className="px-4 py-2.5 font-medium text-foreground">{row.stage}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{fmtMs(row.ms)}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-muted-foreground tabular-nums">
                      {((row.ms / sumMs) * 100).toFixed(1)}%
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">{row.detail}</td>
                  </tr>
                ))}
                <tr className="bg-muted/35 font-semibold">
                  <td className="px-4 py-2.5">Profile &amp; checks subtotal</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {fmtMs(report.timings.insightMs)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {(((report.timings.profileMs + report.timings.rulesMs) / sumMs) * 100).toFixed(1)}%
                  </td>
                  <td className="px-4 py-2.5 text-xs font-normal text-muted-foreground">
                    Column stats plus quality checks
                  </td>
                </tr>
                <tr className="bg-muted/50 font-semibold">
                  <td className="px-4 py-2.5">Server total</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {fmtMs(report.timings.totalMs)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">100.0%</td>
                  <td className="px-4 py-2.5 text-xs font-normal text-muted-foreground tabular-nums">
                    {fmtInt(report.timings.rowsPerSecTotal)} rows/s · {report.timings.mbPerSecTotal.toFixed(2)} MB/s
                  </td>
                </tr>
                <tr className="bg-muted/25">
                  <td className="px-4 py-2.5 font-medium">Total time</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {fmtMs(clientElapsedMs)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono text-muted-foreground">-</td>
                  <td className="px-4 py-2.5 text-muted-foreground">
                    End to end from upload start until results rendered
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </Card>

        <Card className="ring-border/80">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">File details</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <span className="text-muted-foreground">Delimiter</span>
              <p className="font-mono font-medium">
                {report.dialect.delimiterLabel} ({report.dialect.delimiterAutoDetected ? "auto" : "manual"})
              </p>
            </div>
            <div>
              <span className="text-muted-foreground">Encoding / BOM</span>
              <p className="font-mono font-medium">
                {report.dialect.encoding.toUpperCase()} / {report.dialect.bom}
              </p>
            </div>
            <div>
              <span className="text-muted-foreground">Line ending</span>
              <p className="font-mono font-medium">{report.dialect.lineEnding}</p>
            </div>
            <div>
              <span className="text-muted-foreground">Engine</span>
              <p className="font-mono font-medium">
                {report.dialect.engine === "rust-native" ? "Native (Rust)" : "Stream (TypeScript)"}
              </p>
            </div>
            <div>
              <span className="text-muted-foreground">Compression</span>
              <p className="font-mono font-medium">
                {report.dialect.compressed}
                {report.dialect.zipEntryName ? ` (${report.dialect.zipEntryName})` : ""}
              </p>
            </div>
            <div>
              <span className="text-muted-foreground">Header row</span>
              <p className="font-mono font-medium">
                {report.dialect.hasHeader ? "Header found" : "Generated names"} (
                {Math.round(report.dialect.headerConfidence * 100)}%)
              </p>
            </div>
            <div>
              <span className="text-muted-foreground">Largest row</span>
              <p className="font-mono font-medium tabular-nums">{fmtBytes(report.summary.maxRowBytes)}</p>
            </div>
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
  );
}
