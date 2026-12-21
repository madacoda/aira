# ADR 0006: Focus Live Ingestion, Verification & Benchmarks on `IDR` + `USD`

- **Status:** Accepted
- **Date:** 2026-12-20

## Context
The collected corpus (`432` images) spans 7+ currencies (`IDR`, `USD`, `MYR`, `CAD`, `SGD`, `INR`, `EUR`, `CHF`), including non-food anomalies and inconsistent parent-company legal names in third-party datasets (e.g., SROIE `GERBANG ALAF` vs `McDonald's`, WildReceipt dropped decimals). Spreading parser tuning across every country diluted focus from the two core target formats: **Indonesian (`IDR`)** and **US (`USD`)** receipts.

## Decision
1. Scope `bun run db:sync-receipts`, `bun run verify:real-receipts`, `bun run benchmark:gt`, and `bun run review:corpus` strictly to **`IDR` + `USD`** by default.
2. Delete synthetic `seed` demo rows, non-focus `CAD`/`MYR` rows, and the duplicate `SABILAL GRUP` photo from the live PostgreSQL database so the dashboard accurately reflects only real `IDR` and `USD` food receipts.
3. Preserve all archived international images untouched in `strategies/files/receipts/` and gate them behind an explicit `--include-intl` CLI flag for future expansion.

## Consequences
- **Positive:** Sharper engineering signal on IDR/USD thermal + delivery formats, cleaner dashboard KPIs (only `IDR` and `USD`), faster default benchmarks (`n=47` vs `n=67`), and zero data loss on disk.
- **Negative / Trade-off:** Multi-currency support (`MYR`, `SGD`, `CAD`, `EUR`, `GBP`, `INR`, `CHF`) remains functional in `local-ocr.ts` and `reconcile.ts` unit tests, but live regression verification focuses on `IDR` + `USD` until accuracy exceeds target thresholds.
