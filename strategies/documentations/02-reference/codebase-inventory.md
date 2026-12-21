# Codebase Inventory & Test Coverage Map

Complete file-level coverage of `apps\receipt-platform\`.

## 1. Source Code (`src/`)

| Path | Runtime Scope | Responsibility |
| --- | --- | --- |
| `src/instrumentation.ts` | Server | Starts in-process durable job worker when `ENABLE_IN_PROCESS_WORKER=true` |
| `src/app/layout.tsx` | Server | Root layout with `Navbar` |
| `src/app/globals.css` | Client | Tailwind v4 styles, native `<dialog>`, `:user-invalid` validation, `@container` table, `.review-disclosure` accordion |
| `src/app/page.tsx` | Client | Spending Insights Dashboard (`All time`/`365d`/`90d`/`30d` range, currency switcher, SVG charts) |
| `src/app/upload/page.tsx` | Client | Drag-and-drop upload, live 3-step extraction tracker, `created_at DESC` queue |
| `src/app/receipts/page.tsx` | Client | Filterable, sortable responsive Receipt Explorer |
| `src/app/receipts/[id]/page.tsx` | Client | Receipt detail, Deep Review scorecard, raw audit JSON, HITL trigger |
| `src/app/chat/page.tsx` | Client | Bilingual AI chat interface |
| `src/app/api/health/route.ts` | Server | DB ping & readiness check |
| `src/app/api/receipts/route.ts` | Server | `GET` paginated list |
| `src/app/api/receipts/upload/route.ts` | Server | `POST` multipart intake |
| `src/app/api/receipts/[id]/route.ts` | Server | `GET` (+ live `review`), `PATCH` (+ live `review`, immutable raw JSON), `DELETE` |
| `src/app/api/receipts/[id]/file/route.ts` | Server | Binary stream for original receipt or WebP thumbnail |
| `src/app/api/receipts/[id]/retry/route.ts` | Server | `POST` re-queue failed job |
| `src/app/api/receipts/[id]/dispute/route.ts` | Server | `POST` flag a rejected receipt's masked sample as disputed (owner-only, idempotent) |
| `src/app/api/insights/food-gate/route.ts` | Server | `GET` food-gate metrics per `classifier_version` |
| `src/components/activity/FoodGatePanel.tsx` | Client | Activity page panel showing Food Gate outcomes, disputes, and review labels per version |
| `src/app/api/insights/route.ts` | Server | Currency-grouped SQL insights & KPIs |
| `src/app/api/chat/route.ts` | Server | AI chat endpoint |
| `src/components/Navbar.tsx` | Client | Top navigation bar |
| `src/components/StatusBadge.tsx` | Shared | Accessible pill badge with status icons |
| `src/components/review/ReceiptReviewPanel.tsx` | Client | Deep Review Grade `A`–`F`, 6-check grid, orphaned lines panel, collapsible Raw OCR Text |
| `src/components/upload/HitlDialog.tsx` | Client | Native `<dialog>` HITL editor, live `reviewReceiptExtraction`, 1-click fix chips, `tax_inclusive` toggle, `:user-invalid` ARIA sync |
| `src/lib/ports.ts` | Browser-safe | SOLID port interfaces & domain DTOs (`ReceiptQueryPort`, `ReceiptMutationPort`, `JobQueuePort`, `VisionExtractorPort`, `EmbeddingPort`, `StoragePort`, `ClockPort`) |
| `src/lib/env.ts` | Server | Zod-validated environment configuration |
| `src/lib/container.ts` | Server | Composition root wiring ports -> adapters |
| `src/lib/format.ts` | Browser-safe | Locale money, relative time, timestamp formatters |
| `src/lib/logger.ts` | Server | Zero-dependency structured JSON logger |
| `src/lib/dates/resolve.ts` | Browser-safe | Timezone-safe date math & NL expression resolver |
| `src/lib/insights/rules.ts` | Shared | Open/Closed pluggable rule engine (meal period, fee leakage, discount savings, anomaly detection) |
| `src/lib/storage/local.ts` | Server | `LocalStorageAdapter` for `/data/uploads` |
| `src/lib/jobs/worker.ts` | Server | Background worker polling `receipt_jobs` (`SKIP LOCKED`) |
| `src/lib/receipts/service.ts` | Server | Orchestrates intake, contrast-retry merge, reconciliation, Deep Review persistence, HITL PATCH, delete |
| `src/lib/db/index.ts` | Server | `pg` connection pool singleton |
| `src/lib/db/schema.ts` | Server | Drizzle ORM schema definitions |
| `src/lib/db/repository.ts` | Server | `PgReceiptRepository` (implements query, mutation, and job-queue ports) |
| `src/lib/db/seed.ts` | Server | Idempotent 7-receipt demo fixture seeder |
| `src/lib/db/migrations/0001_init.sql` | SQL | Initial schema (6 tables, pgvector 0.8 HNSW, GIN tsvector/trgm) |
| `src/lib/ai/chat-service.ts` | Server | Routes chat to `local-agent.ts` or Vercel AI SDK v7 |
| `src/lib/ai/local-agent.ts` | Server | Zero-API-key deterministic 7-tool orchestrator |
| `src/lib/ai/system-prompt.ts` | Server | Temporal anchor & read-only prompt contract |
| `src/lib/ai/tools.ts` | Server | 7 Zod-validated tools bound to read-only `ReceiptQueryPort` |
| `src/lib/cv/schema.ts` | Browser-safe | Zod schemas, `parseLocaleMoney`, shared `extractAmount`, `buildItemSearchText`, `normalizeMerchantName` |
| `src/lib/cv/food-taxonomy.ts` | Browser-safe | 32 bilingual EN+ID food concepts & 768d embedding slot definitions (non-food check runs first) |
| `src/lib/cv/non-food-terms.ts` | Browser-safe | 16 rejectable ID+EN non-food trade-word lexicons, strong single-term phrases, and unambiguous non-food merchant matchers |
| `src/lib/cv/food-evidence.ts` | Browser-safe | Three-way Food Gate `v3` (`food \| unsure \| not_food`), context-line sanitizer, mixed-basket `nonFoodAmount`, VLM parity |
| `src/lib/cv/redact.ts` | Shared | Fail-closed PII masker for `rejection_samples` (names, signatures, phones, emails, addresses, vehicle IDs, long numeric IDs) |
| `src/lib/cv/id-receipt-bank.ts` | Browser-safe | Merchant fuzzy matcher, accounting label bank, geo/boilerplate filter, shorthand expander, plausibility verifier |
| `src/lib/cv/reconcile.ts` | Browser-safe | 6-equation currency-aware accounting reconciler |
| `src/lib/cv/reviewer.ts` | Browser-safe | Calibrated 6-check scorecard, 4-pass orphan detector, simulation-verified auto-fix chips, `reviewStoredReceipt` |
| `src/lib/cv/spatial-layout.ts` | Shared | 2D polygon column clustering, low-conf filtering, `headerCandidates` & hero total detection |
| `src/lib/cv/embeddings.ts` | Server | `LocalSemanticEmbedder` (768d ontology) + optional Gemini/OpenAI embedders |
| `src/lib/cv/extractor.ts` | Server | Provider factory (`auto -> rapid_ocr -> local_ocr`; opt-in `gemini`/`openai`/`ollama`) |
| `src/lib/cv/rapid-ocr.ts` | Server | HTTP client to Python OpenCV/RapidOCR sidecar |
| `src/lib/cv/local-ocr.ts` | Server | 3-zone structural parser (`parseReceiptOcrText`) + Tesseract `eng+ind` fallback |
| `src/lib/cv/magic-bytes.ts` | Server | Magic-byte MIME validator (JPEG, PNG, WebP, HEIC, PDF) |
| `src/lib/cv/pdf-rasterize.ts` | Server | `pdftoppm` wrapper for PDF pages |
| `src/lib/cv/preprocess.ts` | Server | `sharp` thumbnail fast path, EXIF strip, contrast retry enhancement |

## 2. OCR Sidecar (`ocr-service/`), Scripts & Config

| Area | Files |
| --- | --- |
| **`ocr-service/`** | `Dockerfile` (`python:3.12-slim`, `ocruser`), `requirements.txt`, `warmup.py` (build-time ONNX prefetch), `engine_loader.py`, `cleanse.py` (digital vs physical cleansing), `server.py` (`POST /ocr`, `GET /health`, 90°/270°/180° orientation recovery) |
| **`scripts/`** | `migrate.ts`, `worker.ts`, `reindex-embeddings.ts`, `collect-receipts.ts`, `benchmark-corpus.ts`, `benchmark-gt.ts`, `review-corpus.ts`, `sync-real-receipts.ts`, `verify-real-receipts.ts`, `e2e-docker-verify.ts`, `backfill-food-evidence.ts`, `rejection-review.ts`, `gemini-food-gate-harness.ts` |
| **Containers & CI** | `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.env.example`, `../../.github/workflows/receipt-platform-ci.yml`, `../../.gitlab-ci.yml` |

## 3. Automated Test Coverage (`tests/`)

| Test File | Kind | Count | What It Guarantees |
| --- | --- | --- | --- |
| `tests/unit/ai-sdk-tools.test.ts` | Unit | 2 | Temporal `Asia/Jakarta` prompt anchors; Vercel AI SDK v7 multi-step tool loop (`MockLanguageModelV4`) |
| `tests/unit/cv-and-edge-cases.test.ts` | Unit | 9 | Magic-byte hardening, locale money, 6-equation reconciliation, prompt-injection defense, bilingual EN+ID parsing, cross-lingual embeddings |
| `tests/unit/dates-and-insights.test.ts` | Unit | 4 | UTC+7 midnight boundary, inclusive 7-day window, `"20 June"` & leap-year handling, anomaly `n < 5` guard |
| `tests/unit/deep-reviewer.test.ts` | Unit | 10 | Grade calibration & hard caps, ID/EN orphan detection, `matches_math_delta`, false-positive guards (incl. `Tendered:`, decorated summary lines), `tax_inclusive`, subtotal sync, `Surcharge 3.75% SC*`, legacy null JSON |
| `tests/unit/id-bank-and-spatial.test.ts` | Unit | 17 | Indonesian domain bank, fuzzy merchants, geo filter, shorthand expansion, 2D spatial layout, zero-API-key default, 2-line POS grammar, promoted reviewer patterns (`Service`, `Carry Out`, `Surcharge`, Domino's footer, `TAX %`, Indomaret `TOTAL BELANJA`) |
| `tests/unit/solid-architecture.test.ts` | Unit | 3+ | Full offline DIP pipeline, LSP embedder geometry, Ponytail dependency hygiene gate, service-level food gate tests |
| `tests/unit/food-gate.test.ts` | Unit | 28 | Upload matrix U01–U20, R5 Pasta Gigi guard, L02 masking, L07/L08 scripts, P1.4/P1.5, dev corpus CI gate |
| `tests/unit/food-gate-critical.test.ts` | Unit | 18 | Frozen `dev` + `test_holdout` corpus (`n=286`, all 18 doc types), real `manifest.json` GT gate, adversarial collisions, auditor food/non-food/redact regressions, VLM parity, L05/L09/L10/U17/U19 |
| `tests/unit/chat-food-scope.test.ts` | Unit | 14 | Chat food-scope matrix C01–C13 (EN + ID), exact-number evals, mixed-basket spend, non-food queries, override C12, LLM path C13 (`MockLanguageModelV4`) |
| `tests/integration/food-gate-pg.test.ts` | Integration | 12 | Real PG17 upload -> reject/delete -> masked sample -> dispute/purge -> SQL totals -> chat -> backfill -> food gate stats |
| `tests/integration/pg17-goals.test.ts` | Integration | 9 | Checksum drift guard, all 3 mandatory Goal 5d queries, 0-burger cutoff, `lexical_fallback`, SHA-256 dedup, `SKIP LOCKED` + stale lock recovery, immutable `raw_extraction_json` on HITL PATCH, `sort=created_at` |
| **Live Verification Scripts** | E2E | 2 | `verify:real-receipts` (12 real IDR+USD receipts + HITL + 10 bilingual chat queries), `verify:e2e` (Docker HTTP, 415/413, PNG/PDF OCR, HITL, Retry, 3 mandatory queries) |
