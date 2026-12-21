"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { FoodGatePanel } from "@/components/activity/FoodGatePanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { formatRelativeTime, formatTimestamp } from "@/lib/format";
import type { AuditListResult, AuditLogRecord } from "@/lib/ports";
import { cn } from "cn";

export default function ActivityLogPage() {
  const [resourceType, setResourceType] = useState("");
  const [actorEmail, setActorEmail] = useState("");
  const [action, setAction] = useState("");
  const [page, setPage] = useState(1);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [data, setData] = useState<AuditListResult>({ items: [], total: 0, page: 1, limit: 25 });
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const sp = new URLSearchParams();
      sp.set("page", String(page));
      sp.set("limit", "25");
      if (resourceType) sp.set("resource_type", resourceType);
      if (actorEmail.trim()) sp.set("actor_email", actorEmail.trim());
      if (action.trim()) sp.set("action", action.trim());
      const res = await fetch(`/api/activity?${sp.toString()}`, { signal, cache: "no-store" });
      if (res.ok) {
        const json = (await res.json()) as AuditListResult;
        setData(json);
      }
    } catch {
      // Ignore abort errors
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [page, resourceType, actorEmail, action]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void load(controller.signal);
    }, 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  const totalPages = Math.max(1, Math.ceil(data.total / data.limit));

  function resourceHref(ev: AuditLogRecord): string | null {
    if (!ev.resource_id) return null;
    if (ev.resource_type === "receipt" && ev.action !== "receipt.deleted") {
      return `/receipts/${ev.resource_id}`;
    }
    if (ev.resource_type === "parser_upload") {
      return "/tools/parser-insight";
    }
    return null;
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Activity Log</h1>
          <p className="text-sm text-muted-foreground">
            Append-only audit trail across uploads, edits, parser runs, chat queries, and authentication.
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" /> Refresh
        </Button>
      </div>

      <FoodGatePanel />

      <Card className="ring-border/80">
        <CardContent className="flex flex-wrap items-center gap-3 py-3">
          <select
            aria-label="Filter by resource type"
            value={resourceType}
            onChange={(e) => {
              setResourceType(e.target.value);
              setPage(1);
            }}
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
          >
            <option value="">All resources</option>
            <option value="receipt">Receipts</option>
            <option value="parser_upload">Parser uploads</option>
            <option value="chat_session">Chat</option>
            <option value="auth">Auth</option>
            <option value="user">Users</option>
          </select>

          <Input
            value={actorEmail}
            onChange={(e) => {
              setActorEmail(e.target.value);
              setPage(1);
            }}
            placeholder="Filter by actor email..."
            className="h-8 w-56 text-xs"
          />

          <Input
            value={action}
            onChange={(e) => {
              setAction(e.target.value);
              setPage(1);
            }}
            placeholder="Exact action (e.g. receipt.updated)"
            className="h-8 w-56 text-xs"
          />

          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            {data.total} event{data.total === 1 ? "" : "s"}
          </span>
        </CardContent>
      </Card>

      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-border bg-muted/40 text-muted-foreground">
              <th className="px-3 py-2 font-medium">When</th>
              <th className="px-3 py-2 font-medium">Actor</th>
              <th className="px-3 py-2 font-medium">Action</th>
              <th className="px-3 py-2 font-medium">Resource</th>
              <th className="px-3 py-2 font-medium">Details</th>
              <th className="w-10 px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {data.items.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                  {loading ? "Loading activity..." : "No audit events match the active filters."}
                </td>
              </tr>
            ) : (
              data.items.map((ev) => {
                const expanded = expandedId === ev.id;
                const href = resourceHref(ev);
                return (
                  <Fragment key={ev.id}>
                    <tr
                      onClick={() => setExpandedId(expanded ? null : ev.id)}
                      className="cursor-pointer transition-colors hover:bg-muted/35"
                    >
                      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground tabular-nums">
                        <div title={formatTimestamp(ev.occurred_at)}>{formatRelativeTime(ev.occurred_at)}</div>
                        <div className="text-[10px]">{formatTimestamp(ev.occurred_at)}</div>
                      </td>
                      <td className="px-3 py-2">
                        <div className="font-medium text-foreground">{ev.actor_name || ev.actor_email}</div>
                        <div className="text-[10px] text-muted-foreground">{ev.actor_email}</div>
                      </td>
                      <td className="px-3 py-2">
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {ev.action}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px]">
                        <span>{ev.resource_type}</span>
                        {ev.resource_id && (
                          <>
                            {" · "}
                            {href ? (
                              <Link
                                href={href}
                                onClick={(e) => e.stopPropagation()}
                                className="text-primary hover:underline"
                              >
                                {ev.resource_id.slice(0, 8)}
                              </Link>
                            ) : (
                              <span className="text-muted-foreground">{ev.resource_id.slice(0, 8)}</span>
                            )}
                          </>
                        )}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">
                        {ev.diff_summary && ev.diff_summary.length > 0
                          ? `${ev.diff_summary.length} field change${ev.diff_summary.length === 1 ? "" : "s"}`
                          : ev.http_method && ev.http_path
                            ? `${ev.http_method} ${ev.http_path}`
                            : "—"}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <ChevronDown
                          className={cn(
                            "size-3.5 text-muted-foreground transition-transform",
                            expanded && "rotate-180",
                          )}
                          aria-hidden="true"
                        />
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="bg-muted/25">
                        <td colSpan={6} className="px-4 py-3">
                          <div className="space-y-2 text-[11px]">
                            <div className="flex flex-wrap gap-4 font-mono text-muted-foreground">
                              <span>request_id: {ev.request_id}</span>
                              {ev.client_ip && <span>ip: {ev.client_ip}</span>}
                              {ev.status_code !== null && <span>status: {ev.status_code}</span>}
                            </div>
                            {ev.diff_summary && ev.diff_summary.length > 0 && (
                              <div className="flex flex-wrap gap-1.5">
                                {ev.diff_summary.map((d, idx) => (
                                  <span
                                    key={`${ev.id}-${d.field}-${idx}`}
                                    className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px]"
                                  >
                                    {d.field}: {String(d.from ?? "—")} → {String(d.to ?? "—")}
                                  </span>
                                ))}
                              </div>
                            )}
                            {(ev.before_json !== null || ev.after_json !== null) && (
                              <pre className="max-h-56 overflow-auto rounded border border-border bg-background p-2 font-mono text-[10px] text-muted-foreground">
                                {JSON.stringify({ before: ev.before_json, after: ev.after_json }, null, 2)}
                              </pre>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          Page {data.page} of {totalPages}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            <ChevronLeft className="size-3.5" aria-hidden="true" /> Prev
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
          >
            Next <ChevronRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  );
}
