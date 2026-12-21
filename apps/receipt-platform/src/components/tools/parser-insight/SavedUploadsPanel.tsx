"use client";

import { Database, Loader2, Play, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatRelativeTime, formatTimestamp } from "@/lib/format";
import type { ParserQuotaSummary, ParserUploadRecord } from "@/lib/parser/types";
import { cn } from "cn";

function fmtSize(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function SavedUploadsPanel({
  uploads,
  quota,
  loading,
  disabled,
  deletingId,
  onInspect,
  onDelete,
}: {
  uploads: ParserUploadRecord[];
  quota: ParserQuotaSummary | null;
  loading: boolean;
  disabled: boolean;
  deletingId: string | null;
  onInspect: (upload: ParserUploadRecord) => void;
  onDelete: (upload: ParserUploadRecord) => void;
}) {
  const usedBytes = quota?.used_bytes ?? 0;
  const quotaBytes = quota?.quota_bytes ?? 2 * 1024 * 1024 * 1024;
  const pct = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 1000) / 10) : 0;

  return (
    <Card className="ring-border/80">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-3">
        <div className="space-y-0.5">
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Database className="size-4 text-primary" aria-hidden="true" />
            <span>Saved Datasets</span>
            <Badge variant="secondary" className="h-5 font-mono text-[11px] tabular-nums">
              {uploads.length}
            </Badge>
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            Anyone signed in can re-inspect saved uploads. Only the uploader or an admin can delete a file to free quota.
          </p>
        </div>

        <div className="min-w-[200px] space-y-1 text-right">
          <div className="font-mono text-xs text-foreground tabular-nums">
            {fmtSize(usedBytes)} / {fmtSize(quotaBytes)} used ({pct}%)
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn(
                "h-full transition-all",
                pct >= 95 ? "bg-destructive" : pct >= 80 ? "bg-amber-500" : "bg-primary",
              )}
              style={{ width: `${Math.max(usedBytes > 0 ? 2 : 0, pct)}%` }}
            />
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-0">
        {loading && uploads.length === 0 ? (
          <p className="py-4 text-xs text-muted-foreground">Loading saved datasets...</p>
        ) : uploads.length === 0 ? (
          <p className="py-3 text-xs text-muted-foreground">
            No user-uploaded datasets stored yet. Upload a CSV, GZIP, or ZIP above to inspect and save it here.
          </p>
        ) : (
          <ul className="divide-y divide-border/70">
            {uploads.map((u) => {
              const canDelete = u.can_delete !== false;
              const isDeleting = deletingId === u.id;
              return (
                <li key={u.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-mono font-medium text-foreground" title={u.original_filename}>
                        {u.original_filename}
                      </span>
                      <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px] uppercase">
                        {u.compression}
                      </Badge>
                      {typeof u.quality_score === "number" && (
                        <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px] tabular-nums">
                          Quality {Math.round(u.quality_score)}/100
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                      <span className="font-mono">{fmtSize(u.file_size_bytes)}</span>
                      {typeof u.row_count === "number" && typeof u.column_count === "number" && (
                        <>
                          <span>·</span>
                          <span>
                            {u.row_count.toLocaleString("en-US")} rows × {u.column_count} cols
                          </span>
                        </>
                      )}
                      <span>·</span>
                      <span>Uploaded by {u.uploaded_by_name || u.uploaded_by_email}</span>
                      <span>·</span>
                      <time dateTime={u.created_at} title={formatTimestamp(u.created_at)}>
                        {formatRelativeTime(u.created_at)}
                      </time>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={disabled || isDeleting}
                      onClick={() => onInspect(u)}
                    >
                      <Play className="size-3" aria-hidden="true" /> Inspect
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={disabled || isDeleting || !canDelete}
                      title={
                        canDelete
                          ? "Delete dataset permanently"
                          : "Only the uploader or an admin can delete this dataset"
                      }
                      aria-label={`Delete ${u.original_filename}`}
                      onClick={() => onDelete(u)}
                      className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
                    >
                      {isDeleting ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
