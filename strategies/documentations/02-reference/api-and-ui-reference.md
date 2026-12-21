# API, UI, Environment & CLI Reference

## 1. REST API Reference

Base URL (local Docker): `http://127.0.0.1:3000`. All receipt UUID parameters are validated against RFC-4122 regex (`400` on invalid UUID, `404` when absent).

| Method & Path | Query / Body | Success | Error Codes | Purpose |
| --- | --- | --- | --- | --- |
| `GET /api/health` | — | `200` `{ status: "ok", db: "up", version }` | `503` if DB down | Container healthcheck & readiness probe |
| `POST /api/receipts/upload` | `multipart/form-data`: `file` (JPEG/PNG/WebP/HEIC/PDF `<=10MB`), optional `timezone` | `202` `{ receipt_id, status: "pending" }` | `400`, `409` (`existing_receipt_id`), `413`, `415` | Magic-byte validate, SHA-256 dedup, enqueue async OCR job |
| `GET /api/receipts` | `?from&to&merchant&platform&currency&status&sort=(created_at\|purchase_date)&page&limit` | `200` `{ items, total, page, limit }` | `400` | Paginated ledger; default upload UI sorts by `created_at DESC` |
| `GET /api/receipts/[id]` | Path UUID `id` | `200` `{ receipt, items, insight, job, review, file_url, thumb_url }` | `400`, `404` | Full receipt detail + live Deep Review report (`review`) |
| `PATCH /api/receipts/[id]` | JSON matching `VerificationPatchSchema` (incl. optional `tax_inclusive`, `approve`, `strict_math`) | `200` `{ receipt, insight, review, status }` | `400`, `404`, `422` (`strict_math`) | Atomic HITL update; sets `edited_by_user=true`, preserves immutable `raw_extraction_json`, recomputes insights & embeddings |
| `DELETE /api/receipts/[id]` | Path UUID `id` | `200` `{ deleted: true }` | `400`, `404` | Deletes DB row (CASCADE) + original & thumbnail files |
| `GET /api/receipts/[id]/file` | `?variant=thumb` (optional) | `200` binary stream with MIME type | `400`, `404` | Streams stored receipt image/PDF or WebP thumbnail |
| `POST /api/receipts/[id]/retry` | Path UUID `id` | `202` `{ job }` | `400`, `404`, `409` | Re-queues a failed receipt for extraction |
| `GET /api/insights` | `?from=YYYY-MM-DD&to=YYYY-MM-DD&currency=IDR\|USD` | `200` `{ kpis, sample_size, pending_review_count, daily_series, categories, meal_periods, top_merchants, fee_leakage_by_currency, anomalies, range }` | `400` | Currency-grouped SQL aggregations (default `from = today - 364d`; dashboard passes `from=2005-01-01` for `All time`) |
| `POST /api/receipts/[id]/dispute` | Path UUID `id` | `200` `{ disputed: true }` | `400`, `404` | Marks a rejected receipt's masked sample as disputed (*"This is actually food"*), owner-only and idempotent |
| `GET /api/insights/food-gate` | `?days=30` | `200` `{ rows }` | `400` | Food gate health stats per `classifier_version` (counts only: graded, food, unsure counted, held for review, rejected, disputed, reviewed wrong/correct rejects) |
| `GET /api/tools/parser-insight` | — | `200` `{ maxFileBytes, maxStorageBytes, maxDecompressedBytes, chunkSizeBytes, chunkedThresholdBytes, maxChunkConcurrency, resumableUploadSupported, supportedExtensions, nativeEngineAvailable, samples }` | `401` | Reports parser limits (`200 MiB` max file, `8 MiB` chunks, `4` concurrent streams) and sample availability |
| `POST /api/tools/parser-insight/uploads/sessions` | JSON `{ fileName, fileSize, chunkSize?, fingerprint? }` | `201` (new) / `200` (resumed) `{ sessionId, fileName, fileSize, chunkSize, totalChunks, receivedChunks, resumed, status, expiresAt, quota }` | `400`, `413`, `415`, `429`, `503`, `507` | Initializes or resumes a `24h` chunked upload session with atomic `2 GiB` quota reservation |
| `GET /api/tools/parser-insight/uploads/sessions/[id]` | Path UUID `id` | `200` `{ sessionId, ..., receivedChunks, status, upload?, quota }` | `400`, `403`, `404` | Owner-only session status & on-disk verified chunk manifest for resumability |
| `PUT /api/tools/parser-insight/uploads/sessions/[id]/chunks/[index]` | Raw `application/octet-stream` chunk + optional `X-Chunk-Sha256` | `200` `{ index, bytesWritten, sha256, receivedCount, totalChunks }` | `400`, `403`, `404`, `409`, `410`, `413`, `415`, `422` | Streams chunk straight to `.staging/`, verifies SHA-256 & chunk-0 magic bytes, marks chunk idempotently |
| `POST /api/tools/parser-insight/uploads/sessions/[id]/complete` | Path UUID `id` | `201` (or `200` idempotent) `{ upload, quota }` | `400`, `403`, `404`, `409`, `410`, `415`, `507` | Atomically assembles parts in O(1) RAM, verifies full-file SHA-256 & magic bytes, commits `parser_uploads`, clears staging |
| `DELETE /api/tools/parser-insight/uploads/sessions/[id]` | Path UUID `id` | `200` `{ aborted: true, sessionId, quota }` | `400`, `403`, `404` | Owner/admin abort; removes staging files and releases reserved quota immediately |
| `POST /api/tools/parser-insight` | `?uploadId=<uuid>` or `?sample=...` or raw stream (`<=4 MiB` fast path) | `200` NDJSON telemetry stream (`intake`, `detected`, `progress`, `parse_complete`, `stage`, `complete`, `error`) | `400`, `404`, `413`, `415`, `429`, `503`, `507` | Parses CSV/TSV/GZIP/ZIP via TS stream or Rust `aira-csv-inspect` (`>25 MB` & all ZIPs) |
| `POST /api/chat` | `{ messages, timezone? }` | `200` `{ text, ... }` | `400` | 7-tool read-only AI assistant (`local-agent.ts` offline default or Vercel AI SDK v7 opt-in) |

### Deep Review Payload (`review` on `GET` / `PATCH /api/receipts/[id]`)

```json
{
  "grade": "A | B | C | D | F",
  "trust_score": 0.95,
  "needs_attention": false,
  "human_verified": false,
  "summary": "All 6 audit checks passed with no unmatched priced lines.",
  "checks": [{ "key": "merchant | date | currency | items | math | ocr_quality", "label": "...", "status": "pass | warn | fail", "detail": "..." }],
  "math_summary": {
    "items_sum": 45000, "computed_total": 45000, "total_amount": 45000,
    "subtotal_delta": 0, "total_delta": 0, "tolerance": 100,
    "tax_inclusive": false, "balanced": true
  },
  "orphaned_priced_lines": [{
    "line_index": 5, "raw_line": "Biaya Layanan 3.000", "label": "Biaya Layanan",
    "amount": 3000, "is_negative": false, "suggested_role": "service_fee", "matches_math_delta": true
  }],
  "suggestions": [{
    "id": "set_field:service_fee:3000", "label": "Set service fee to IDR 3,000",
    "reason": "...", "confidence": "high", "resolves_math": true,
    "action": { "kind": "set_field", "field": "service_fee", "value": 3000 }
  }],
  "root_cause_tags": []
}
```

## 2. UI Routes & Accessibility

| Route | Component | Features |
| --- | --- | --- |
| `/` | `src/app/page.tsx` | KPI cards, **Range selector** (`All time` default, `Last 365 days`, `Last 90 days`, `Last 30 days`), Currency switcher (`IDR` / `USD`), zero-dep SVG daily bar chart, category split, top merchants, meal periods, anomaly banner |
| `/upload` | `src/app/upload/page.tsx` | Drag-and-drop upload, adaptive polling (`1.5s` active / `5s` idle), live 3-step extraction tracker with elapsed timer, `created_at DESC` queue, duplicate review link, Retry/Delete, HITL modal trigger |
| `/receipts` | `src/app/receipts/page.tsx` | Filter by merchant, status, date range, sort (`Newest Uploaded` / `Receipt Date`); container-query responsive table (`@container (width < 600px)`) |
| `/receipts/[id]` | `src/app/receipts/[id]/page.tsx` | Insight banner, **Deep Extraction Review Scorecard (`ReceiptReviewPanel`)**, original receipt image/PDF, line items & totals, collapsible Raw OCR Text & Raw JSON audit disclosures, Edit/Verify (`HitlDialog`) & Delete |
| `/chat` | `src/app/chat/page.tsx` | Natural-language Q&A powered by 7 read-only AI tools (`local-agent` offline default or opt-in cloud LLM) |
| `/activity` | `src/app/activity/page.tsx` | Audit trail plus **Food gate, last 30 days** panel (`FoodGatePanel.tsx`) grouped by `classifier_version` |

## 3. Environment Variables (`.env.example`)

| Variable | Default | Notes |
| --- | --- | --- |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `receipt_ai` / `postgres` / `postgres` | Compose Postgres credentials |
| `PG_HOST_PORT` | `5432` | Override if `5432` is already in use |
| `DATABASE_URL` | `postgresql://postgres:postgres@127.0.0.1:5432/receipt_ai` | Inside Compose overridden to `@db:5432` |
| `APP_PORT` | `3000` | Next.js standalone port |
| `OCR_SERVICE_URL` / `OCR_HOST_PORT` | `http://ocr:8001` / `8001` | OpenCV + RapidOCR sidecar |
| `DEFAULT_TIMEZONE` | `Asia/Jakarta` | Temporal anchor timezone |
| `ENABLE_IN_PROCESS_WORKER` | `true` | Set `false` when running `bun run worker:standalone` |
| `MAX_CONCURRENT_CV_JOBS` | `2` | Memory-safe concurrency cap |
| `STORAGE_DRIVER` / `UPLOAD_DIR` | `local` / `/data/uploads` | Shared `./data/uploads` bind-mount in dev compose (named volume in `docker-compose.ghcr.yml`) |
| `CV_PROVIDER` / `EMBEDDING_PROVIDER` / `CHAT_PROVIDER` | `auto` | Zero-API-key local stack; explicit opt-in: `gemini`, `openai`, `ollama` |
| `HYBRID_MAX_COSINE_DIST` | `0.48` | Cosine false-positive cutoff for `pgvector 0.8` |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | empty | Optional runtime-only secrets |
| `OLLAMA_BASE_URL` | `http://host.docker.internal:11434/v1` | Points to native host Ollama |
| `FOOD_GATE_MODE` | `enforce` | Food gate rollout switch: `shadow` (log only), `review` (route non-food to `needs_review`), `enforce` (reject + delete image) |
| `REJECTION_SAMPLES` | `on` | `on` keeps PII-masked OCR text of rejected uploads for 7 days (`rejection_samples`); `off` stores nothing |
| `MAX_PARSER_FILE_BYTES` | `209715200` | Max `/tools/parser-insight` upload size (`200 MiB`); files `> 4 MiB` use `8 MiB` resumable parallel chunks |
| `MAX_PARSER_STORAGE_BYTES` | `2147483648` | Shared `2 GiB` quota across committed `parser_uploads` + active `parser_upload_sessions` |

## 4. Bun CLI Scripts (`package.json`)

| Command | Action |
| --- | --- |
| `bun run dev` | Next.js Turbopack dev server with HMR (reuses Docker `db` + `ocr`) |
| `bun run build` / `bun run start` | Production standalone build / run (`bun .next/standalone/server.js`) |
| `bun run worker:standalone` | Run background job worker outside Next.js process |
| `bun run lint` / `bun run typecheck` | ESLint 9 / `tsc --noEmit` |
| `bun run test:unit` | All unit test suites (offline, zero DB/network) |
| `bun run test:integration` | Live PG17 + `pgvector 0.8` tests (requires `TEST_DATABASE_URL`) |
| `bun run db:migrate` | Advisory-locked SQL migrations with SHA-256 checksum drift guard |
| `bun run db:seed` | Seeds 7 demo receipts (for integration tests or demo) |
| `bun run db:sync-receipts` | Deletes `seed`, non-IDR/USD rows, and duplicate Sabilal photo; ingests curated **35 real IDR+USD receipts** (`--all`, `--include-intl`, `--clean-failed`) |
| `bun run db:reindex-embeddings` | Recomputes `receipt_items.embedding` after switching embedding model |
| `bun run benchmark:gt` | Stratified GT accuracy benchmark (**IDR+USD `n=47` default**; `--all`, `--include-intl`); prints food false-reject rate |
| `bun run benchmark:food-gate` | Offline Food Gate `v3` CI gate over frozen `dev` + `test_holdout` corpus and `manifest.json` (`--write-report`, `--gemini-review`) |
| `bun run scripts/backfill-food-evidence.ts` | Re-grades legacy receipts without a current `classifier_version` (dry run by default; `--apply` writes, never deletes images) |
| `bun run scripts/rejection-review.ts export\|import` | Exports unreviewed, unexpired masked rejection samples (disputed first) and imports weekly review labels |
| `bun run review:corpus` | Offline Slice Error Analysis -> `strategies/results/deep-review-report.md` (**IDR+USD `n=47` default**; `--all`, `--full`, `--include-intl`) |
| `bun run verify:real-receipts` | Uploads & asserts **12 real IDR+USD receipts** + HITL + 10 bilingual chat queries |
| `bun run verify:e2e` | Full Docker E2E suite (health, upload hardening, PNG/PDF OCR, HITL, retry, 3 mandatory queries; expects seeded demo rows) |
| `bun run receipts:collect` | Collects open-source food receipt corpora into `strategies/files/receipts/` |
