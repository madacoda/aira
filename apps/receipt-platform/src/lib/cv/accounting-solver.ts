import type { ReceiptExtraction, ReceiptItemExtraction } from "../ports";
import {
  classifySummaryLabel,
  isFuzzyMetadataLabel,
  isNonFoodGeoOrBoilerplate,
  normalizeOcrConfusables,
  normalizedSimilarity,
} from "./id-receipt-bank";
import { currencyTolerance, reconcileReceipt } from "./reconcile";

export interface ItemSpatialMeta {
  lineIndex: number;
  leftX: number | null;
  aboveItemAnchor: boolean;
  hasColonLabel: boolean;
}

export interface PrunedOutlierRecord {
  raw_name: string;
  line_total: number;
  reason: string;
}

export interface RunningSumReclassResult {
  reclassified: boolean;
  subtotalAmount: number | null;
  remainingItems: ReceiptItemExtraction[];
  remainingMetas: ItemSpatialMeta[];
  removedLabel: string | null;
}

const SUBTOTAL_FUZZY_TARGETS = ["subtotal", "sub total", "total", "jumlah", "harga jual"] as const;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * Deterministic running-sum constraint solver:
 * If a trailing "other" row equals the exact sum of the items above it AND has
 * subtotal/total lexical or right-shifted layout evidence, reclassify it as subtotal.
 */
export function reclassifyRunningSumSubtotal(
  items: ReceiptItemExtraction[],
  itemMetas: ItemSpatialMeta[],
  currency: string,
  medianHeight?: number,
): RunningSumReclassResult {
  if (items.length < 3) {
    return {
      reclassified: false,
      subtotalAmount: null,
      remainingItems: items,
      remainingMetas: itemMetas,
      removedLabel: null,
    };
  }

  const tol = currencyTolerance(currency);
  for (let k = items.length - 1; k >= 2; k--) {
    const cand = items[k]!;
    if (cand.category !== "other" || cand.line_total <= 0) continue;

    const sumAbove = round2(items.slice(0, k).reduce((s, it) => s + it.line_total, 0));
    if (Math.abs(sumAbove - cand.line_total) > tol) continue;

    const labelKind = classifySummaryLabel(cand.raw_name);
    const confName = normalizeOcrConfusables(cand.raw_name);
    const bestFuzzy = Math.max(
      ...SUBTOTAL_FUZZY_TARGETS.map((target) => normalizedSimilarity(confName, target)),
    );

    const otherLeftXs = itemMetas
      .slice(0, k)
      .map((m) => m.leftX)
      .filter((x): x is number => x !== null);
    const medLeftX = median(otherLeftXs);
    const meta = itemMetas[k];
    const rightShifted = Boolean(
      meta?.leftX !== null &&
        meta?.leftX !== undefined &&
        medLeftX !== null &&
        medianHeight &&
        medianHeight > 0 &&
        meta.leftX >= medLeftX + medianHeight * 1.5,
    );

    if (labelKind === "subtotal" || labelKind === "total" || bestFuzzy >= 0.65 || rightShifted) {
      return {
        reclassified: true,
        subtotalAmount: cand.line_total,
        remainingItems: items.slice(0, k),
        remainingMetas: itemMetas.slice(0, k),
        removedLabel: cand.raw_name,
      };
    }
  }

  return {
    reclassified: false,
    subtotalAmount: null,
    remainingItems: items,
    remainingMetas: itemMetas,
    removedLabel: null,
  };
}

function suspectReason(item: ReceiptItemExtraction, meta: ItemSpatialMeta | undefined): { priority: number; reason: string } | null {
  if (meta?.hasColonLabel || isFuzzyMetadataLabel(item.raw_name)) {
    return { priority: 4, reason: "metadata colon label" };
  }
  if (meta?.aboveItemAnchor) {
    return { priority: 3, reason: "appeared above item section anchor" };
  }
  if (classifySummaryLabel(item.raw_name) !== null) {
    return { priority: 3, reason: "matches accounting summary label" };
  }
  if (isNonFoodGeoOrBoilerplate(item.raw_name)) {
    return { priority: 2, reason: "matches non-food address/boilerplate" };
  }
  return null;
}

/**
 * Deterministic accounting outlier pruner:
 * Only when reconciliation fails, drops strictly suspect candidate item(s) (never recognized
 * food items without metadata/anchor violation) if removing them achieves exact arithmetic balance.
 */
export function pruneAccountingOutlierItems(
  extraction: ReceiptExtraction,
  itemMetas: ItemSpatialMeta[],
  now: Date,
  timeZone: string,
): { items: ReceiptItemExtraction[]; pruned: PrunedOutlierRecord[] } {
  if (extraction.items.length < 2) {
    return { items: extraction.items, pruned: [] };
  }
  if (reconcileReceipt(extraction, now, timeZone).arithmetic_verified) {
    return { items: extraction.items, pruned: [] };
  }

  const suspects: Array<{ index: number; priority: number; reason: string }> = [];
  for (let i = 0; i < extraction.items.length; i++) {
    const res = suspectReason(extraction.items[i]!, itemMetas[i]);
    if (res) {
      suspects.push({ index: i, ...res });
    }
  }

  if (suspects.length === 0) {
    return { items: extraction.items, pruned: [] };
  }

  // Single-item drop search (highest suspect priority wins)
  let bestSingle: { index: number; priority: number; reason: string } | null = null;
  for (const s of suspects) {
    const candidateItems = extraction.items.filter((_, idx) => idx !== s.index);
    if (reconcileReceipt({ ...extraction, items: candidateItems }, now, timeZone).arithmetic_verified) {
      if (!bestSingle || s.priority > bestSingle.priority) {
        bestSingle = s;
      }
    }
  }
  if (bestSingle) {
    const dropped = extraction.items[bestSingle.index]!;
    return {
      items: extraction.items.filter((_, idx) => idx !== bestSingle!.index),
      pruned: [{ raw_name: dropped.raw_name, line_total: dropped.line_total, reason: bestSingle.reason }],
    };
  }

  // Pair drop fallback when 2..8 suspects exist and at least 1 real item remains
  if (suspects.length >= 2 && suspects.length <= 8 && extraction.items.length >= 3) {
    let bestPair: { a: (typeof suspects)[number]; b: (typeof suspects)[number]; score: number } | null = null;
    for (let x = 0; x < suspects.length; x++) {
      for (let y = x + 1; y < suspects.length; y++) {
        const a = suspects[x]!;
        const b = suspects[y]!;
        const candidateItems = extraction.items.filter((_, idx) => idx !== a.index && idx !== b.index);
        if (candidateItems.length === 0) continue;
        if (reconcileReceipt({ ...extraction, items: candidateItems }, now, timeZone).arithmetic_verified) {
          const score = a.priority + b.priority;
          if (!bestPair || score > bestPair.score) {
            bestPair = { a, b, score };
          }
        }
      }
    }
    if (bestPair) {
      const dropA = extraction.items[bestPair.a.index]!;
      const dropB = extraction.items[bestPair.b.index]!;
      return {
        items: extraction.items.filter((_, idx) => idx !== bestPair!.a.index && idx !== bestPair!.b.index),
        pruned: [
          { raw_name: dropA.raw_name, line_total: dropA.line_total, reason: bestPair.a.reason },
          { raw_name: dropB.raw_name, line_total: dropB.line_total, reason: bestPair.b.reason },
        ],
      };
    }
  }

  return { items: extraction.items, pruned: [] };
}
