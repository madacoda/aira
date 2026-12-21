"use client";

import { useRef, useState } from "react";
import { Database, FileArchive, FileSpreadsheet, FlaskConical, UploadCloud } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import type { DelimiterOption, SampleDatasetInfo } from "@/lib/parser/types";
import { cn } from "cn";

export interface ParserRunOptions {
  delimiter: DelimiterOption;
  hasHeader: "auto" | "true" | "false";
}

interface UploadAndControlsProps {
  options: ParserRunOptions;
  onOptionsChange: (next: ParserRunOptions) => void;
  samples: SampleDatasetInfo[];
  nativeEngineAvailable: boolean;
  maxFileBytes?: number;
  disabled: boolean;
  onSelectFile: (file: File) => void;
  onRunSample: (sampleId: SampleDatasetInfo["id"]) => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function UploadAndControls({
  options,
  onOptionsChange,
  samples,
  nativeEngineAvailable,
  maxFileBytes = 200 * 1024 * 1024,
  disabled,
  onSelectFile,
  onRunSample,
}: UploadAndControlsProps) {
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const maxMb = Math.max(1, Math.round(maxFileBytes / 1_048_576));

  return (
    <div className="space-y-4">
      <label
        htmlFor="parser-csv-input"
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (disabled) return;
          const file = e.dataTransfer.files?.[0];
          if (file) onSelectFile(file);
        }}
        className={cn(
          "flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed bg-card px-6 py-8 text-center transition-colors",
          disabled && "pointer-events-none opacity-60",
          dragging
            ? "border-primary bg-accent/60"
            : "border-border hover:border-primary/60 hover:bg-muted/35",
        )}
      >
        <div className="mb-3 flex size-10 items-center justify-center rounded-lg border border-border bg-muted/50">
          <UploadCloud
            className={cn("size-5", dragging ? "text-primary" : "text-muted-foreground")}
            aria-hidden="true"
          />
        </div>
        <span className="text-sm font-semibold text-foreground">
          {nativeEngineAvailable
            ? "Drop a CSV or ZIP file here or click to browse"
            : "Drop a CSV, TSV, or GZIP file here or click to browse"}
        </span>
        <span className="mt-1 text-xs text-muted-foreground">
          {nativeEngineAvailable
            ? `CSV, TSV, GZIP, or ZIP (Deflate & BZip2) up to ${maxMb} MB · Resumable parallel upload`
            : `CSV, TSV, or GZIP up to ${maxMb} MB · Resumable parallel upload (ZIP disabled: native binary unavailable)`}
        </span>
        <input
          ref={inputRef}
          id="parser-csv-input"
          type="file"
          accept={
            nativeEngineAvailable
              ? ".csv,.tsv,.txt,.gz,.zip,text/csv,text/tab-separated-values,application/gzip,application/zip,application/x-zip-compressed"
              : ".csv,.tsv,.txt,.gz,text/csv,text/tab-separated-values,application/gzip"
          }
          className="sr-only"
          disabled={disabled}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onSelectFile(file);
            e.target.value = "";
          }}
        />
      </label>

      <Card className="ring-border/80">
        <CardContent className="flex flex-wrap items-end justify-between gap-4 py-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="parser-delimiter-select" className="text-xs text-muted-foreground">
                Delimiter
              </Label>
              <select
                id="parser-delimiter-select"
                value={options.delimiter}
                disabled={disabled}
                onChange={(e) =>
                  onOptionsChange({
                    ...options,
                    delimiter: e.target.value as DelimiterOption,
                  })
                }
                className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
              >
                <option value="auto">Auto-detect</option>
                <option value=",">Comma (,)</option>
                <option value=";">Semicolon (;)</option>
                <option value={"\t"}>Tab (\t)</option>
                <option value="|">Pipe (|)</option>
              </select>
            </div>

            <div className="space-y-1">
              <Label htmlFor="parser-header-select" className="text-xs text-muted-foreground">
                Header row
              </Label>
              <select
                id="parser-header-select"
                value={options.hasHeader}
                disabled={disabled}
                onChange={(e) =>
                  onOptionsChange({
                    ...options,
                    hasHeader: e.target.value as ParserRunOptions["hasHeader"],
                  })
                }
                className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
              >
                <option value="auto">Auto-detect</option>
                <option value="true">First row is header</option>
                <option value="false">No header row</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <FileSpreadsheet className="size-3.5" aria-hidden="true" />
              Try sample:
            </span>
            {samples.map((sample) => (
              <Button
                key={sample.id}
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || !sample.available}
                onClick={() => onRunSample(sample.id)}
                title={sample.description}
                className="h-8 text-xs"
              >
                {sample.id === "customers-100k" ? (
                  <Database className="size-3.5 text-primary" aria-hidden="true" />
                ) : sample.id === "customers-2m-zip" ? (
                  <FileArchive className="size-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />
                ) : (
                  <FlaskConical className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                )}
                <span>{sample.label}</span>
                {sample.available && sample.sizeBytes > 0 && (
                  <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                    {formatBytes(sample.sizeBytes)}
                  </span>
                )}
              </Button>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
