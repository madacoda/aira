# Engineering Roadmap, Planned Improvements & Debt Ledger

Prioritized directly from the fresh **IDR + USD** Slice Error Analysis (`n=47`: `33/47 = 70%` arith-verified, `32/47 = 68%` auto-verified, `9/47` GT misses) in [deep-review-report.md](../../results/deep-review-report.md).

---

## P0 — Highest-ROI `IDR` + `USD` OCR & Parser Improvements

1. **Resolve the remaining 7 `subtotal_mismatch` receipts**
   - Targets: `id-full-dapur-cianjur.jpg`, `id-full-little-contrast-gandaria.jpg`, `id-full-uji-matcha.jpg`, `id-full-yakiniku-like-grand-indonesia.jpg`, `en-srd-000-winco-foods.jpg`.
   - Action: Audit 2-line POS continuation/modifier merges and multi-column discount lines where `items_sum` differs from printed `subtotal`.
2. **Fix `id-thermal2026-chicken-planet-57.jpg` (`ZERO_ITEMS`)**
   - Action: Inspect why Kasir Pintar 2-line pricing dropped the dish item (while `52` and `53` already auto-verified).
3. **Improve US merchant header scoring & date recall**
   - Targets: `en-srd-094-longboards.jpg` (`"92-161 Waipahe Place"` street address won over `"Longboards"`), `en-srd-126-el-pollo-loco.jpg` (`"RESTAURANT 5451"` + missing date), `en-srd-205-mikuni-japanese.jpg` (missing `2017-07-16`), `en-srd-106-srd-106.jpg` (`"0193 Table 54 #Party 2"`).
   - Action: Reject leading street-number/range prefixes (`^\d{2,5}-\d{2,5}\s`) and `Table \d+` / `#Party` in `detectMerchantName()`.
4. **Fix `id-full-penang-bistro.jpg` total & year parsing**
   - Action: Reconcile `631,300` vs `694,430` (missing 10% PB1 tax on top of `subtotal + service`) and prevent date year defaulting to `2026` when `"01 December 2023"` is printed.
5. **Perceptual image duplicate warning (pHash / dHash)**
   - Problem: `id-thermal2026-f128-01.jpg` and `id-thermal2026-f128-58.jpg` are two photos of the same `SABILAL GRUP` receipt with different SHA-256 bytes.
   - Action: Compute a lightweight 64-bit dHash via `sharp` at intake and warn (non-blocking) when `(merchant, purchase_local_date, total_amount)` or dHash matches an existing receipt.

## P1 — Platform, UX & Production Hardening

1. **Interactive HITL Bounding-Box Overlay:** Persist RapidOCR polygon boxes inside `_audit` (optional toggle) and highlight the selected field / orphaned priced line directly on the receipt image in `HitlDialog.tsx`.
2. **Multi-User Authentication & RBAC:** Replace single-tenant `DEFAULT_USER_ID` with session auth (OIDC/JWT) and row-level isolation verification.
3. **Wire `S3StorageAdapter`:** Connect the existing optional compose `--profile s3` MinIO / S3 / R2 / GCS config inside `src/lib/container.ts` for stateless horizontal scaling.
4. **Pin CI/CD GitHub Action SHAs:** Replace mutable `@v4`/`@v6`/`@0.36.0` tags in `.github/workflows/receipt-platform-ci.yml` with pinned 40-char commit SHAs and add Trivy SARIF upload.
5. **Filter/Sort by Deep Review Grade:** Promote `review_grade` / `trust_score` to indexed columns in a new `0003_review_grade.sql` migration if `/receipts` needs server-side `"Lowest Trust First"` sorting.
6. **Observability & Metrics:** Add request/job latency histograms, OCR fallback counter (`rapid_ocr` vs `tesseract`), and structured correlation IDs across worker runs.
7. **Live Automated UI Accessibility & E2E Tests:** Add headless Playwright tests exercising `HitlDialog` 1-click suggestion chips, `:user-invalid` screen-reader sync, and `Range` selector switching.
8. **Optional FX Normalization & Export:** Allow optional CSV/XLSX export of verified spending ledgers (keeping native currencies separate by default).

## P2 — Future Expansion (Only After `IDR` + `USD` Mastery)

1. **Re-enable & sharpen international currency banks (`--include-intl`):** Dedicated country packs for `MYR`, `SGD`, `CAD`, `EUR`, `GBP`, `INR`, `CHF` (e.g., legal entity vs brand mapping for SROIE).
2. **Optional Hybrid VLM Tie-Breaker:** Only invoke opt-in `ollama` (on host RAM `>= 16 GB`) or `gemini-2.5-flash` when a receipt grades `D`/`F` after both local passes — never on Grade `A`/`B` receipts.
3. **CI Corpus Regression Gate:** Run `bun run benchmark:gt` nightly/on parser PRs against a pinned golden subset and fail if `Arith Verified` or `Total` drops by `> 2%`.
4. **Handle `en-srd-187` dataset mislabel & CORD extreme crops:** Split benchmark ground-truth overrides into a clean corrections manifest rather than mutating original third-party files.

---

## Harvested `ponytail:` Technical Debt Ledger

| File | Current Simplification | Ceiling | Upgrade Trigger |
| --- | --- | --- | --- |
| `src/app/page.tsx` | Zero-dep inline SVG bar/progress charts (avoids `recharts` bundle weight) | Static bars without interactive tooltips/zoom | Add Recharts/ECharts if drill-down zoom or forecasting charts are requested |
| `src/lib/storage/local.ts` | `LocalStorageAdapter` writing to Docker named volume `/data/uploads` | Single-node attachment storage | Implement `S3StorageAdapter` for multi-replica deployment |
| `src/lib/db/repository.ts` | PostgreSQL `FOR UPDATE SKIP LOCKED` job table | Moderate concurrency (`< ~100 jobs/sec`) | Move to dedicated queue/worker pool + PgBouncer when ingestion scales |
| `src/lib/cv/reviewer.ts` | Stored inside immutable JSONB `_audit.review` (zero migration) | Cannot filter/sort by `grade` in SQL efficiently | Add indexed columns via `0003_review_grade.sql` |
| `src/lib/cv/embeddings.ts` | `local-food-ontology-768-v3` (32 concept slots + hashed n-grams) | Finite bilingual vocabulary | Switch to `gemini-embedding-001` or local ONNX multilingual model + `db:reindex-embeddings` |
