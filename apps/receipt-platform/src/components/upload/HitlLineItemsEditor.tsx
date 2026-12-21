"use client";

import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ItemReviewResult } from "@/lib/cv/reviewer";
import type { FoodCategory, ReceiptItemExtraction } from "@/lib/ports";
import { cn } from "cn";

const CATEGORIES: FoodCategory[] = [
  "entree",
  "side",
  "beverage",
  "dessert",
  "snack",
  "combo",
  "grocery",
  "condiment",
  "other",
  "non_food",
];

interface HitlLineItemsEditorProps {
  items: ReceiptItemExtraction[];
  itemReviews?: ItemReviewResult[];
  onChange: (next: ReceiptItemExtraction[]) => void;
}

export function HitlLineItemsEditor({
  items,
  itemReviews,
  onChange,
}: HitlLineItemsEditorProps) {
  function handleAdd() {
    onChange([
      ...items,
      {
        raw_name: "",
        canonical_name: "",
        category: "entree",
        food_tags: [],
        quantity: 1,
        unit_price: 0,
        line_total: 0,
        modifiers: [],
        confidence: 1,
      },
    ]);
  }

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-xs font-semibold text-foreground">Line items ({items.length})</span>
        <Button type="button" variant="outline" size="xs" onClick={handleAdd}>
          <Plus className="size-3.5" aria-hidden="true" /> Add item
        </Button>
      </div>

      {items.length > 0 && (
        <div
          aria-hidden="true"
          className="mb-1 grid grid-cols-[3.5rem_minmax(0,1fr)_6.5rem_5.75rem_1.75rem] gap-1.5 px-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
        >
          <span>Qty</span>
          <span>Item</span>
          <span>Category</span>
          <span className="text-right">Total</span>
          <span />
        </div>
      )}

      <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
        {items.map((item, idx) => {
          const itemReview = itemReviews?.[idx];
          const rowClass =
            itemReview?.status === "fail"
              ? "border-red-300 bg-red-50/40 dark:border-red-500/40 dark:bg-red-950/25"
              : itemReview?.status === "warn"
                ? "border-amber-300 bg-amber-50/40 dark:border-amber-500/40 dark:bg-amber-950/25"
                : "border-border bg-card";
          return (
            <div
              key={idx}
              className={cn(
                "grid grid-cols-[3.5rem_minmax(0,1fr)_6.5rem_5.75rem_1.75rem] gap-1.5 rounded-lg border p-2",
                rowClass,
              )}
            >
              <Input
                aria-label={`Item ${idx + 1} quantity`}
                type="number"
                min={0.01}
                step="any"
                required
                value={item.quantity}
                onChange={(e) => {
                  const qty = Number(e.target.value);
                  const next = [...items];
                  next[idx] = {
                    ...item,
                    quantity: qty,
                    unit_price: qty > 0 ? Math.round((item.line_total / qty) * 100) / 100 : item.line_total,
                  };
                  onChange(next);
                }}
                className="h-7 px-1.5 font-mono text-xs tabular-nums"
              />
              <Input
                aria-label={`Item ${idx + 1} name`}
                placeholder="Item name"
                required
                value={item.raw_name}
                onChange={(e) => {
                  const next = [...items];
                  next[idx] = {
                    ...item,
                    raw_name: e.target.value,
                    canonical_name: item.canonical_name || e.target.value.toLowerCase(),
                  };
                  onChange(next);
                }}
                className="h-7 px-2 text-xs"
              />
              <select
                aria-label={`Item ${idx + 1} category`}
                value={item.category}
                onChange={(e) => {
                  const next = [...items];
                  next[idx] = { ...item, category: e.target.value as FoodCategory };
                  onChange(next);
                }}
                className="h-7 rounded-md border border-input bg-background px-1 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <Input
                aria-label={`Item ${idx + 1} total`}
                type="number"
                min={0}
                step="any"
                required
                value={item.line_total}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  const next = [...items];
                  next[idx] = {
                    ...item,
                    line_total: val,
                    unit_price: item.quantity > 0 ? Math.round((val / item.quantity) * 100) / 100 : val,
                  };
                  onChange(next);
                }}
                className="h-7 px-2 text-right font-mono text-xs tabular-nums"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove item ${idx + 1}`}
                onClick={() => onChange(items.filter((_, i) => i !== idx))}
                className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
              {item.modifiers.length > 0 && (
                <p className="col-span-full px-1 text-[11px] text-muted-foreground">
                  Includes: {item.modifiers.join(", ")}
                </p>
              )}
              {itemReview && itemReview.issues.length > 0 && (
                <p
                  className={cn(
                    "col-span-full px-1 text-[11px] font-medium",
                    itemReview.status === "fail"
                      ? "text-red-700 dark:text-red-400"
                      : "text-amber-700 dark:text-amber-400",
                  )}
                >
                  {itemReview.issues.join(" ")}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
