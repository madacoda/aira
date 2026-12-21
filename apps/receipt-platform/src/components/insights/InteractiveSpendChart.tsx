"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatMoney } from "@/lib/format";

interface DailyPoint {
  date: string;
  currency: string;
  grand_total: number;
  receipt_count: number;
}

// ponytail: zero-dep interactive SVG bar chart avoids pulling Recharts (kept forbidden by solid-architecture.test.ts).
// ceiling: 14-day bar comparison with hover/focus readout + click-to-drill-down. upgrade: add Recharts/Visx if multi-series zoom or forecasting is requested.

export function InteractiveSpendChart({
  data,
  currency,
}: {
  data: DailyPoint[];
  currency: string;
}) {
  const router = useRouter();
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  if (data.length === 0) {
    return (
      <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-border text-xs text-muted-foreground">
        No daily spending recorded in this range.
      </div>
    );
  }

  const maxVal = Math.max(1, ...data.map((d) => d.grand_total));
  const chartW = Math.max(460, data.length * 48);
  const padLeft = 10;
  const padRight = 10;
  const padTop = 18;
  const plotH = 152;
  const slotW = (chartW - padLeft - padRight) / data.length;
  const barW = Math.min(30, Math.max(14, slotW - 14));
  const activePoint = activeIdx !== null ? data[activeIdx] : null;

  return (
    <div className="space-y-2">
      <div className="flex min-h-[20px] items-center justify-between gap-2 text-xs">
        {activePoint ? (
          <span className="font-medium text-foreground tabular-nums">
            {activePoint.date}:{" "}
            <span className="font-mono font-semibold text-primary">
              {formatMoney(currency, activePoint.grand_total)}
            </span>{" "}
            <span className="text-muted-foreground">
              ({activePoint.receipt_count} receipt{activePoint.receipt_count === 1 ? "" : "s"})
            </span>
          </span>
        ) : (
          <span className="text-muted-foreground">Hover or click any day to filter receipts</span>
        )}
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
          Peak {formatMoney(currency, maxVal)}
        </span>
      </div>

      <div className="overflow-x-auto">
        <svg
          role="img"
          aria-label={`Interactive bar chart showing daily food spending in ${currency}`}
          viewBox={`0 0 ${chartW} ${padTop + plotH + 28}`}
          className="h-52 w-full min-w-[380px] select-none"
          onMouseLeave={() => setActiveIdx(null)}
        >
          {[0, 0.5, 1].map((tick) => {
            const y = padTop + plotH * (1 - tick);
            return (
              <line
                key={tick}
                x1={padLeft}
                x2={chartW - padRight}
                y1={y}
                y2={y}
                stroke="currentColor"
                strokeDasharray={tick === 0 ? undefined : "3 4"}
                className={tick === 0 ? "text-border" : "text-border/70"}
              />
            );
          })}

          {data.map((d, idx) => {
            const h = Math.max(4, Math.round((d.grand_total / maxVal) * plotH));
            const x = padLeft + idx * slotW + (slotW - barW) / 2;
            const y = padTop + plotH - h;
            const isActive = activeIdx === idx;
            const dimOthers = activeIdx !== null && !isActive;

            return (
              <g
                key={d.date}
                role="button"
                tabIndex={0}
                aria-label={`${d.date}: ${formatMoney(currency, d.grand_total)} (${d.receipt_count} receipt${d.receipt_count === 1 ? "" : "s"})`}
                className="cursor-pointer outline-none focus-visible:opacity-100"
                onMouseEnter={() => setActiveIdx(idx)}
                onFocus={() => setActiveIdx(idx)}
                onBlur={() => setActiveIdx(null)}
                onClick={() => router.push(`/receipts?from=${d.date}&to=${d.date}`)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    router.push(`/receipts?from=${d.date}&to=${d.date}`);
                  }
                }}
              >
                <rect
                  x={padLeft + idx * slotW}
                  y={padTop}
                  width={slotW}
                  height={plotH}
                  fill="transparent"
                />
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={h}
                  rx={4}
                  fill="var(--primary)"
                  opacity={dimOthers ? 0.35 : isActive ? 1 : 0.82}
                  className="transition-opacity duration-150"
                />
                <text
                  x={x + barW / 2}
                  y={padTop + plotH + 18}
                  textAnchor="middle"
                  fontSize="10"
                  className={
                    isActive
                      ? "fill-foreground font-mono font-semibold"
                      : "fill-muted-foreground font-mono"
                  }
                >
                  {d.date.slice(5)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
