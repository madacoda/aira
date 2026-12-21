import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "cn";
import type { ReceiptStatus } from "@/lib/ports";

const STYLES: Record<ReceiptStatus, string> = {
  pending: "border-border bg-muted/60 text-muted-foreground",
  processing:
    "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-500/35 dark:bg-sky-950/60 dark:text-sky-300",
  needs_review:
    "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/60 dark:text-amber-300",
  verified:
    "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-500/35 dark:bg-emerald-950/60 dark:text-emerald-300",
  failed:
    "border-red-200 bg-red-50 text-red-900 dark:border-red-500/35 dark:bg-red-950/60 dark:text-red-300",
};

const DOTS: Record<Exclude<ReceiptStatus, "processing">, string> = {
  pending: "bg-muted-foreground/60 animate-pulse",
  needs_review: "bg-amber-500 dark:bg-amber-400",
  verified: "bg-emerald-600 dark:bg-emerald-400",
  failed: "bg-red-600 dark:bg-red-400",
};

const LABELS: Record<ReceiptStatus, string> = {
  pending: "Pending",
  processing: "Processing",
  needs_review: "Needs review",
  verified: "Verified",
  failed: "Failed",
};

export function StatusBadge({ status, className }: { status: ReceiptStatus; className?: string }) {
  return (
    <Badge variant="outline" className={cn("h-5 gap-1.5 px-2 text-[11px] font-medium", STYLES[status], className)}>
      {status === "processing" ? (
        <Loader2 className="size-3 animate-spin" aria-hidden="true" />
      ) : (
        <span className={cn("size-1.5 rounded-full", DOTS[status])} aria-hidden="true" />
      )}
      {LABELS[status]}
    </Badge>
  );
}
