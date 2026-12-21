import { logger } from "@/lib/logger";
import type { AuditDiffEntry, AuditLogInput, AuditLogPort, ReceiptWithItems } from "@/lib/ports";

export interface ReceiptAuditSnapshot {
  merchant_name: string;
  platform: string;
  purchase_local_date: string;
  purchase_local_time: string | null;
  currency: string;
  subtotal: number;
  discount_amount: number;
  delivery_fee: number;
  service_fee: number;
  tax_amount: number;
  tax_inclusive: boolean;
  tip_amount: number;
  total_amount: number;
  payment_method: string | null;
  status: string;
  arithmetic_verified: boolean;
  items_count: number;
  items_summary: Array<{
    raw_name: string;
    canonical_name: string;
    category: string;
    quantity: number;
    line_total: number;
  }>;
}

export function buildReceiptAuditSnapshot(r: ReceiptWithItems): ReceiptAuditSnapshot {
  return {
    merchant_name: r.merchant_name,
    platform: r.platform,
    purchase_local_date: r.purchase_local_date,
    purchase_local_time: r.purchase_local_time,
    currency: r.currency,
    subtotal: Number(r.subtotal),
    discount_amount: Number(r.discount_amount),
    delivery_fee: Number(r.delivery_fee),
    service_fee: Number(r.service_fee),
    tax_amount: Number(r.tax_amount),
    tax_inclusive: Boolean(r.tax_inclusive),
    tip_amount: Number(r.tip_amount),
    total_amount: Number(r.total_amount),
    payment_method: r.payment_method,
    status: r.status,
    arithmetic_verified: Boolean(r.arithmetic_verified),
    items_count: r.items.length,
    items_summary: r.items.slice(0, 50).map((it) => ({
      raw_name: it.raw_name,
      canonical_name: it.canonical_name,
      category: it.category,
      quantity: Number(it.quantity),
      line_total: Number(it.line_total),
    })),
  };
}

const TRACKED_FIELDS: Array<keyof Omit<ReceiptAuditSnapshot, "items_summary">> = [
  "merchant_name",
  "platform",
  "purchase_local_date",
  "purchase_local_time",
  "currency",
  "subtotal",
  "discount_amount",
  "delivery_fee",
  "service_fee",
  "tax_amount",
  "tax_inclusive",
  "tip_amount",
  "total_amount",
  "payment_method",
  "status",
  "arithmetic_verified",
  "items_count",
];

export function computeReceiptDiff(
  before: ReceiptAuditSnapshot,
  after: ReceiptAuditSnapshot,
): AuditDiffEntry[] {
  const diffs: AuditDiffEntry[] = [];
  for (const field of TRACKED_FIELDS) {
    const prev = before[field];
    const next = after[field];
    if (prev !== next) {
      diffs.push({ field, from: prev, to: next });
    }
  }
  const prevItems = JSON.stringify(before.items_summary);
  const nextItems = JSON.stringify(after.items_summary);
  if (prevItems !== nextItems && !diffs.some((d) => d.field === "items_count")) {
    diffs.push({
      field: "items",
      from: `${before.items_summary.length} items`,
      to: `${after.items_summary.length} items (modified)`,
    });
  }
  return diffs;
}

export async function safeRecordAudit(
  auditLogs: AuditLogPort | undefined,
  entry: AuditLogInput,
): Promise<void> {
  if (!auditLogs) return;
  try {
    await auditLogs.record(entry);
  } catch (err) {
    logger.warn("Failed to persist audit log entry", {
      action: entry.action,
      resource_type: entry.resource_type,
      resource_id: entry.resource_id ?? null,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
