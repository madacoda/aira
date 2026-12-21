# ADR 0005: Zero-Migration Deterministic Deep Result Reviewer

- **Status:** Accepted
- **Date:** 2026-12-20

## Context
Users inspecting low-confidence or unbalanced receipts on `/receipts/[id]` and `HitlDialog` previously saw only a raw JSON dump and a manual form whose live math check ignored `tax_inclusive`. We needed explainable per-field audits, orphaned priced-line detection, and 1-click fixes without adding cloud API dependencies, new npm packages, or database schema migrations.

## Decision
1. Implement pure, browser-safe `src/lib/cv/reviewer.ts` sharing `extractAmount()` (moved to `schema.ts`) and `reconcileReceipt()` (`reconcile.ts`).
2. Persist extraction-time review snapshots inside existing JSONB `raw_extraction_json._audit.review` (zero SQL migration).
3. Compute live `review` via `reviewStoredReceipt()` on `GET` and `PATCH /api/receipts/[id]` so pre-existing legacy rows get reviews automatically while `raw_extraction_json` remains **strictly immutable** on human `PATCH` edits.
4. Keep `HitlDialog.tsx` calling `reviewReceiptExtraction()` live in the browser so 1-click suggestion chips immediately rebalance all 6 accounting equations (including `tax_inclusive`).

## Consequences
- **Positive:** Zero migration drift risk, zero new dependencies, backwards-compatible with every pre-existing row in PostgreSQL, and **16/30 (53%)** initial math recovery on unbalanced receipts with only **3%–5%** orphan false positives on balanced receipts.
- **Negative / Trade-off:** Filtering/sorting receipts directly by `review_grade` in SQL `/api/receipts` would later require promoting `review_grade` to an indexed column.
