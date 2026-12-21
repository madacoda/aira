# Architecture Decision Records (MADR Index)

Immutable short records capturing **why** key engineering choices were made across `apps/receipt-platform/`.

| ADR | Title | Status | Date |
| --- | --- | --- | --- |
| [0001](./0001-zero-api-key-local-ocr-base.md) | Zero-API-Key Local OCR Base Stack (`OpenCV + RapidOCR PP-OCRv5`) | Accepted | 2026-12-20 |
| [0002](./0002-postgresql-17-unified-store.md) | PostgreSQL 17 + `pgvector 0.8` as Unified Store (No Redis / No Separate Vector DB) | Accepted | 2026-12-19 |
| [0003](./0003-dual-temporal-and-numeric-money.md) | Dual Temporal Model & Exact `NUMERIC(14,2)` Per-Currency Accounting | Accepted | 2026-12-19 |
| [0004](./0004-compile-time-readonly-ai-ports.md) | Compile-Time Read-Only `ReceiptQueryPort` for AI Tool Safety | Accepted | 2026-12-19 |
| [0005](./0005-zero-migration-deep-reviewer.md) | Zero-Migration Deterministic Deep Result Reviewer in JSONB `_audit.review` | Accepted | 2026-12-20 |
| [0006](./0006-idr-usd-focused-ocr-scope.md) | Focus Live Ingestion, Verification & Default Benchmarks on `IDR` + `USD` | Accepted | 2026-12-20 |
| [0007](./0007-symmetric-monorepo-workspace-layout.md) | Symmetric Monorepo Workspace Layout (`parser/` + `apps/receipt-platform/`) | Accepted | 2026-12-21 |
| [0008](./0008-three-way-food-gate-and-offline-learning-loop.md) | Three-Way Food Gate (`v3`) and Offline Reviewed Learning Loop | Accepted | 2026-12-21 |
