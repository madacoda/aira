"use client";

import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, History } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatRelativeTime, formatTimestamp } from "@/lib/format";
import type { AuditLogRecord } from "@/lib/ports";

const ACTION_LABELS: Record<string, string> = {
  "receipt.created": "Uploaded",
  "receipt.processed": "OCR processed",
  "receipt.updated": "Edited",
  "receipt.verified": "Verified",
  "receipt.retried": "Retried OCR",
  "receipt.disputed": "Marked as food",
  "receipt.deleted": "Deleted",
  "receipt.delete_denied": "Delete denied",
};

function formatDiffVal(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  return String(v);
}

export function ReceiptHistoryAccordion({
  receiptId,
  refreshToken = 0,
}: {
  receiptId: string;
  refreshToken?: number;
}) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<AuditLogRecord[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/receipts/${receiptId}/history`, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as { events?: AuditLogRecord[] };
        setEvents(json.events ?? []);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [receiptId, refreshToken]);

  return (
    <Card className="ring-border/80">
      <CardHeader className="py-3">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="flex w-full items-center justify-between gap-2 text-left"
        >
          <CardTitle className="flex items-center gap-2 text-sm font-medium text-foreground">
            <History className="size-4 text-muted-foreground" aria-hidden="true" />
            <span>Activity history</span>
            <Badge variant="secondary" className="h-5 font-mono text-[11px] tabular-nums">
              {loading ? "…" : events.length}
            </Badge>
          </CardTitle>
          {open ? (
            <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
          )}
        </button>
      </CardHeader>

      {open && (
        <CardContent className="border-t border-border/70 pt-3">
          {events.length === 0 ? (
            <p className="text-xs text-muted-foreground">No recorded audit events yet for this receipt.</p>
          ) : (
            <ol className="space-y-3">
              {events.map((ev) => {
                const label = ACTION_LABELS[ev.action] ?? ev.action;
                const actorLabel = ev.actor_name?.trim() || ev.actor_email;
                return (
                  <li key={ev.id} className="border-l-2 border-border pl-3 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className="h-5 text-[11px] font-medium">
                        {label}
                      </Badge>
                      <span className="font-medium text-foreground">{actorLabel}</span>
                      <span className="text-muted-foreground">({ev.actor_email})</span>
                      <time
                        dateTime={ev.occurred_at}
                        title={formatTimestamp(ev.occurred_at)}
                        className="ml-auto text-[11px] text-muted-foreground tabular-nums"
                      >
                        {formatRelativeTime(ev.occurred_at)} · {formatTimestamp(ev.occurred_at)}
                      </time>
                    </div>
                    {ev.diff_summary && ev.diff_summary.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {ev.diff_summary.map((d, idx) => (
                          <span
                            key={`${ev.id}-${d.field}-${idx}`}
                            className="inline-flex items-center gap-1 rounded border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                          >
                            <span className="font-semibold text-foreground">{d.field}:</span>
                            <span>{formatDiffVal(d.from)}</span>
                            <span>→</span>
                            <span className="text-foreground">{formatDiffVal(d.to)}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </CardContent>
      )}
    </Card>
  );
}
