# ADR 0003: Dual Temporal Model & Exact `NUMERIC(14,2)` Accounting

- **Status:** Accepted
- **Date:** 2026-12-19

## Context
Receipts frequently omit clock times or originate around midnight in UTC+7 (`Asia/Jakarta`). Storing only UTC `TIMESTAMPTZ` shifts a `2026-12-19 00:30 WIB` purchase to `2026-12-18 17:30Z`, breaking `"What food did i buy yesterday"`. Likewise, IEEE-754 floats introduce rounding errors and cross-currency sums produce nonsensical totals (`IDR + USD`).

## Decision
1. Store **both** calendar-local fields (`purchase_local_date DATE NOT NULL`, nullable `purchase_local_time TIME`, `receipt_timezone TEXT`) and UTC instant (`purchased_at TIMESTAMPTZ`).
2. Store all financial values as `NUMERIC(14,2)` with `CHECK (>= 0)` and quantities as `NUMERIC(10,3)`.
3. Enforce currency grouping (`GROUP BY currency`) across all SQL spending aggregations, dashboard KPIs, and AI tools.

## Consequences
- **Positive:** Zero UTC day-boundary bugs, exact SQL `SUM()` totals, safe timeless receipt handling, and accurate Indonesian/US multi-currency separation.
- **Negative / Trade-off:** Currency conversion (FX rates) is intentionally omitted until a reliable FX feed is required; users toggle currencies explicitly on `/`.
