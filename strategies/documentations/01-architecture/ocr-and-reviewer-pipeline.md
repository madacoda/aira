# OCR, Structural Parser, Reconciliation & Deep Reviewer Pipeline

> **Design Principle:** Deterministic core, probabilistic edge. In default `CV_PROVIDER=auto` mode, extraction runs 100% locally with zero cloud API keys using a multi-stage computer-vision, 2D spatial, Indonesian/US receipt bank, 3-zone grammar, 6-equation reconciliation, and deep-review pipeline.

## 1. End-to-End Runtime Sequence

```mermaid
sequenceDiagram
    actor User
    participant API as POST /api/receipts/upload
    participant Svc as ReceiptDomainService
    participant DB as PostgreSQL 17
    participant Wkr as Worker (SKIP LOCKED)
    participant OCR as aira-receipt-ocr (:8001)
    participant Parser as local-ocr.ts + id-receipt-bank.ts
    participant Rec as reconcile.ts
    participant Rev as reviewer.ts

    User->>API: Multipart file + timezone
    API->>Svc: intakeUpload()
    Svc->>Svc: magic-bytes sniff + 10MB guard + SHA-256
    Svc->>DB: Check UNIQUE(user_id, file_sha256)
    alt Duplicate
        DB-->>User: HTTP 409 + existing_receipt_id
    else New file
        Svc->>DB: INSERT receipts(pending) + receipt_jobs(queued)
        Svc-->>User: HTTP 202 + receipt_id
    end

    Wkr->>DB: Claim job (FOR UPDATE SKIP LOCKED)
    Wkr->>Svc: processReceiptJob(receipt_id)
    Svc->>OCR: POST /ocr (raw bytes fast path for images)
    OCR->>OCR: OpenCV cleanse.py + 90/270/180 orientation recovery
    OCR->>OCR: RapidOCR PP-OCRv5 Latin ONNX
    OCR-->>Svc: Text boxes + confidences + cleansing metadata
    Svc->>Parser: spatial-layout.ts + 3-zone structural parser
    Parser-->>Svc: ReceiptExtraction (raw items + totals + tax_inclusive)
    Svc->>Rec: reconcileReceipt() (6 accounting equations)
    opt Pass 1 rejected / conf < 0.75 / unbalanced
        Svc->>OCR: Retry with contrastEnhance=true
        Svc->>Svc: Score & merge winner preserving date/time/currency/tax_inclusive
    end
    Svc->>Rev: reviewReceiptExtraction() (6 checks, orphans, fixes, grade A-F)
    Svc->>DB: Save extraction + _audit.review + insights + 768d embeddings
```

## 2. Image Cleansing & OCR Sidecar (`ocr-service/`)

- **`engine_loader.py` & `warmup.py`:** Downloads RapidOCR PP-OCRv5 Latin ONNX weights at **Docker image build time** so runtime requires zero internet access. Runs as non-root `ocruser` (`UID 1001`) with `OMP_NUM_THREADS=2`, `OPENBLAS_NUM_THREADS=1`, and `MALLOC_ARENA_MAX=2`.
- **`cleanse.py`:** Classifies each input as `digital` (clean app screenshots/e-receipts — preserves crisp glyphs) vs `physical` (thermal camera photos — applies adaptive illumination/shadow flattening, mild denoise, deskew, and optional contrast retry).
- **`server.py`:** Adds **physical orientation recovery** (90°/270° vertical-box aspect-ratio check + 180° footer-keyword check) on physical photos only, adding zero latency on upright receipts or digital screenshots.
- **Raw-bytes fast path (`src/lib/receipts/service.ts`):** For `rapid_ocr` image jobs, `generateReceiptThumbnail()` emits only the small WebP preview thumbnail while sending the original buffer straight to the sidecar, eliminating 2 redundant full-resolution PNG encodes.
- **Automatic fallback (`src/lib/cv/extractor.ts`):** If `aira-receipt-ocr` is unreachable or returns an error, `auto` mode degrades automatically to `LocalOcrVisionExtractor` (in-container Tesseract `eng+ind`). PDFs are rasterized via `pdftoppm` (`src/lib/cv/pdf-rasterize.ts`).

## 3. 2D Spatial Reconstruction & Indonesian Domain Bank

1. **`src/lib/cv/spatial-layout.ts`:** Reconstructs reading-order rows from RapidOCR polygons by clustering split 2D left/right columns, filters ultra-low-confidence noise boxes, detects giant hero totals, and emits tall-font `headerCandidates` for merchant scoring.
2. **`src/lib/cv/id-receipt-bank.ts` (Single Source of Truth):**
   - **Merchant matching:** Fuzzy Levenshtein matcher recovering OCR typos on Indonesian and international chains (`Kopi Kenangan`, `Fore Coffee`, `Sederhana`, `Yakiniku Like`, `Penang Bistro`, `Djournal Coffee`, `Indomaret`, `Alfamart`, `McDonald's`, `Burger King`, `In-N-Out Burger`, etc.). Duplicate `KNOWN_MERCHANT_PATTERNS` in `local-ocr.ts` was deleted.
   - **Summary label bank (`SUMMARY_LABEL_BANK`):** Maps Indonesian & English OCR-mangled labels (`sudtotal`, `harga jual`, `total belanja`, `piscoun`, `surcharge`, `pb1`, `p rest`, `ppn`, `tendered`, `kemball`) to `subtotal | total | discount | delivery_fee | service_fee | tax | tip | tender | info`.
   - **Geo/boilerplate filter (`isNonFoodGeoOrBoilerplate`):** Rejects Indonesian cities, dot-optional administrative prefixes (`kec\.?|kab\.?|kel\.?`), POS footers, and postal-code address lines (preventing `"KEC PARINGIN SELATAN KAB BALANGAN, 71618"` from itemizing).
   - **Shorthand expansion (`expandIndonesianFoodShorthand`):** Expands abbreviations (`nsg`, `aym`, `gprk`, `sfd`, `tlr`, `ampla`, `mcckn`, `paket*`) strictly for canonical/tag search lookup — **`raw_name` stays verbatim**.
   - **Plausibility verifier (`verifyExtractionPlausibility`):** Blocks OCR soup, price-bearing merchant headers, absurd IDR totals (`< 1,000` or item `> 5M`), absurd non-IDR totals (`> 10,000`), missing/inferred dates, and low mean OCR confidence (`< 0.72`) from auto-verifying.

## 4. 3-Zone Structural Parser (`src/lib/cv/local-ocr.ts`)

| Zone | Responsibility | Key Guards |
| --- | --- | --- |
| **Zone 1 (Header)** | Merchant, platform (`grabfood`, `gofood`, `shopeefood`, `ubereats`, `doordash`, `pos_thermal`, `email_pdf`), currency, date/time | Tall-font `headerCandidates` scoring; venue noun boost; bare-integer guard preserving IDR dot-thousands (`6.818`); skips `No.Antri`, `GST ID`, `Table #`, blog URLs |
| **Zone 2 (Line Items)** | Single-line, 3-col, 4-col (Indomaret/Alfagift), Pawoon `x 1`, and 2-line POS pricing (`extractStandalonePricingLine` + 1-line lookahead) | Keeps wrapped continuations (`Frozen`, `Barendo`), merges unpriced bundle modifiers, avoids collapsing adjacent 2-line dishes |
| **Zone 3 (Summary & Footer)** | Strict accounting precedence: **Tax -> Subtotal -> Total -> Total Diskon -> Itemized Discounts/Vouchers -> Delivery/Service/Surcharge/Carry Out/Tip -> Tender** | `extractInlineTaxAmount` parses `PPN=` and strips `%` rates first (`TAX 10.00 % 4.964`); guards post-total Indomaret `HARGA JUAL` and post-total survey e-coupon footers; `tender\s*:` guard prevents `"Chicken Tenders"` / `"Tender Branch"` from skipping |

## 5. Six-Equation Reconciliation Engine (`src/lib/cv/reconcile.ts`)

Tolerance: **`IDR / JPY / KRW / VND` = `100`**, decimal currencies (`USD`, etc.) = **`0.02`**. Date floor: **`2005-01-01`** through `today + 1`.

| # | Accounting Convention | Condition |
| --- | --- | --- |
| **1** | Standard exclusive tax, pre-discount subtotal | `items_sum ≈ subtotal` and `subtotal - discount + fees + tax ≈ total` |
| **2** | Tax-inclusive subtotal & total (ID PB1/PPN) | `(tax > 0 \|\| tax_inclusive)`, `items_sum ≈ subtotal`, `subtotal - discount + fees ≈ total` |
| **3** | Post-discount subtotal, exclusive tax | `discount > 0`, `items_sum - discount ≈ subtotal`, `subtotal + fees + tax ≈ total` |
| **4** | Post-discount subtotal, inclusive tax | `discount > 0`, `(tax > 0 \|\| tax_inclusive)`, `items_sum - discount ≈ subtotal`, `subtotal + fees ≈ total` |
| **5** | Zero-priced promo bundle items | `items.length > 0`, `items_sum === 0`, `subtotal > 0`, total matches Eq. 1 or 2 |
| **6** | Post-discount tax-included subtotal before tip | `discount > 0`, `tax > 0`, `items_sum - discount + tax ≈ subtotal`, `subtotal + fees ≈ total` |

Auto-status becomes `verified` **only** when `arithmetic_verified === true`, `overall_confidence >= 0.85`, no blocking issues, and `plausibility.plausible === true`. Otherwise it routes to `needs_review`.

## 6. Deep Result Reviewer (`src/lib/cv/reviewer.ts`)

- **Zero DB migrations:** Stored inside immutable JSONB `raw_extraction_json._audit.review` on ingestion; `GET`/`PATCH /api/receipts/[id]` compute live `review` via `reviewStoredReceipt()` without mutating `raw_extraction_json` on `PATCH`.
- **6 Scorecard Checks (`pass | warn | fail`):** `merchant`, `date`, `currency`, `items`, `math`, `ocr_quality`.
- **Calibrated Trust Score & Grade (`A`–`F`):**
  - Human-verified balanced receipt (`edited_by_user === true` and math/items not failed) -> `trust_score = 1.0`, Grade `A`, `needs_attention = false`.
  - Otherwise: `clamp01((meanOcrConfidence ?? overall_confidence) - 0.24 * failCount - 0.10 * warnCount)`.
  - **Hard caps:** `math === fail` -> `<= 0.64` (never `A`/`B`); `items === fail` -> `<= 0.44` (`F`).
  - Thresholds: `A >= 0.90` (0 fail, 0 warn), `B >= 0.80` (0 fail), `C >= 0.65`, `D >= 0.45`, `F < 0.45`.
- **4-Pass Orphaned Priced-Line Detector (`detectOrphanedPricedLines`):**
  1. Strict pre-filter rejects dates, times (incl. `9:53pTOTAL`), `>=7`-digit codes, order/table headers, addresses, promo banners, tax-inclusive info lines, and tender/change lines (`cash`, `tunai`, `kembalian`, `qris`, `gopay`, `tendered`, `master`, `payment`, `rendu`, `other`).
  2. `normalizeSummaryProbe()` strips `10%`, `(10%)`, `@6%`, `Rp`/`RM`, and item counts (`ITEMS: 12`, `6 items SC`) before matching `classifySummaryLabel()`.
  3. **Pass A:** Consumes item slots by fuzzy name overlap + amount within `tol`.
  4. **Pass B:** Matches summary roles against extracted totals (incl. post-tax/pre-discount `Sub Total`).
  5. **Pass C:** Consumes standalone/unit-price item slots by amount within `tol`.
  6. **Pass D:** Suppresses repeated hero totals/subtotals with short/currency-only prefixes.
- **Reconciliation-Verified 1-Click Suggestions (`buildSuggestions`):** Returns `[]` immediately when already balanced. When unbalanced, simulates `add_item`, `set_field` (`service_fee`, `tax_amount`, `delivery_fee`, `discount_amount`, `tip_amount`, `subtotal`, `total_amount`), and `toggle_tax_inclusive` through `reconcileReceipt()`, emitting up to 4 verified chips sorted by `resolves_math` and `confidence`.

## 7. Three-Way Food Gate (`v3`: `food-evidence.ts` + `non-food-terms.ts`)

Runs inside `receipts/service.ts` after **any** extractor (local RapidOCR, Tesseract fallback, or opt-in vision model), so neither rules nor a VLM alone can mark non-food as `verified`.

- **18 non-food document types:** `automotive`, `pharmacy`, `transport`, `fuel`, `retail_fashion`, `electronics`, `telco_credit`, `utility`, `household`, `stationery`, `hardware`, `healthcare`, `entertainment`, `logistics`, `personal_care`, `parking_toll`, plus ambiguous `hotel` and `transfer_proof`.
- **Field-aware context sanitization (`stripNonFoodContextLines`):** Before scanning raw OCR text for positive food evidence, lines containing addresses (`Jl.`, `alamat`, `kec.`, `kab.`), ride routing (`Penjemputan:`, `Tujuan:`, `Drop-off:`), recipient headers (`Bill to:`, `Penerima:`), known non-food items (`Kaos Polos Coklat`, `Sabun Sunlight Jeruk Nipis`, `Obat Batuk Rasa Jeruk`), and homonyms (`Foto Kopi`, `Tea Tree Oil`, `Pasta Thermal`, `Rontgen Dada`, `Poli Paru`, `Minyak Ikan`, `Menu Service`) are removed.
- **Line-level mixed-basket split:** `isNonFoodItemName()` runs before `FOOD_CONCEPTS` so `"Pasta Gigi"` is never `entree`. Non-food lines receive category `non_food`; fees and discounts scale proportionally into `non_food_amount` (`food spend = total_amount - non_food_amount`).
- **Three outcomes (controlled by `FOOD_GATE_MODE=shadow|review|enforce`, default `enforce`):**
  - `food` / `grocery_mixed`: proceeds through reconciliation and STP.
  - `unsure`: `hotel` and `transfer_proof` route to `needs_review` with block reason `food_not_confirmed`; unknown dishes (e.g., `Gudeg Komplit`) are never rejected and carry an explicit footnote in chat.
  - `not_food` (certain reject): status `failed`, original image and thumbnail deleted immediately, retry refused, audit entry records reason codes only (no OCR text/PII), and a masked sample is saved to `rejection_samples` (when `REJECTION_SAMPLES=on`). Unreadable uploads (no parser receipt found, no non-food signal) keep their image for retry.
- **VLM parity (P1.3):** Optional `doc_type` and item-level `is_food` fields on `ReceiptExtractionSchema` can tighten the local gate but never bypass it.
- **Merchant hygiene (P1.5):** `Detail Perjalanan`, `Nominal`, and `Transfer Berhasil` are skipped; `Penerima:` is extracted as merchant only on transfer proofs; `"Warung Sederhana"` stays distinct from `"RM Padang Sederhana"`; leading `"MBER "`/`"UMBER "` OCR logo fragments before `BENGKEL` are stripped.

## 8. Related Documents

- [Database & Hybrid Search](./database-and-search.md)
- [ADR 0001: Zero-API-Key Local OCR Base](../03-adr/0001-zero-api-key-local-ocr-base.md)
- [ADR 0005: Zero-Migration Deep Reviewer](../03-adr/0005-zero-migration-deep-reviewer.md)
- [ADR 0008: Three-Way Food Gate & Offline Learning Loop](../03-adr/0008-three-way-food-gate-and-offline-learning-loop.md)
- [Food Gate v3 Benchmark Report](../../files/benchmarks/food-gate-benchmark.md)
- [Progress & Benchmarks](../05-engineering-log/progress-and-benchmarks.md)
