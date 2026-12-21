# Receipt OCR & Structural Parser Benchmark (Zero-API-Key Local Stack)

Date: `2026-12-20`
Stack: `OpenCV Adaptive Cleansing + 90°/180° Orientation Recovery + RapidOCR PP-OCRv5 Latin ONNX + 2D Spatial Layout + id-receipt-bank v3 + 3-Zone Structural Parser + 6-Equation Reconciliation`
Constraint: **Zero cloud API keys** in default `auto` mode (`rapid_ocr -> local_ocr` fallback only; cloud VLMs strictly explicit opt-in).
Dataset: `strategies\files\receipts` (**432** unique images; **98** original + **334** collected across 6 open sources; `n=67` stratified ground-truth panel via `bun run benchmark:gt`).

## Before vs Pass 1 vs Final (`n=67` Stratified GT Panel)

| Metric | Baseline (Before) | Pass 1 | Final (Pass 2) | Total Lift |
| :--- | :---: | :---: | :---: | :---: |
| **Merchant** | 30/44 (68%) | 33/44 (75%) | **33/44 (75%)** | **+7%** *(mousserlane 10/10 = 100%; 2× SROIE `McDonald's` are consumer brand vs legal `GERBANG ALAF`)* |
| **Total** | 37/55 (67%) | 44/55 (80%) | **46/55 (84%)** | **+17%** |
| **Date** | 36/46 (78%) | 42/46 (91%) | **42/46 (91%)** | **+13%** |
| **Currency** | 33/47 (70%) | 44/47 (94%) | **44/47 (94%)** | **+24%** *(SROIE MYR 0/10 → 10/10)* |
| **Items > 0** | 59/67 (88%) | 55/67 (82%) | **62/67 (93%)** | **+5%** |
| **Arith Verified** | 18/67 (27%) | 25/67 (37%) | **37/67 (55%)** | **+28%** (>2× baseline) |
| **Auto-Verified** | 9/67 (13%) | 18/67 (27%) | **27/67 (40%)** | **+27%** (3× baseline) |
| **Total Misses** | 44/67 | 28/67 | **21/67** | **−52%** |
| **Errors / Crashes** | 0/67 | 0/67 | **0/67** | — |
| **Benchmark Wall Time** | 1m29s | 1m36s | **1m33s** | +4s (+4.5% incl. orientation recovery) |

### Final Per-Source Breakdown

| Source | n | Merchant | Total | Date | Currency | Items > 0 | Arith | Verified | Err |
| :--- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: |
| `mousserlane/id_receipt_dataset` | 11 | **10/10 (100%)** | **10/11 (91%)** | 10/11 (91%) | **11/11 (100%)** | 11/11 | 7/11 | 6/11 | 0 |
| `github:Ibnu/Nota-Dataset` | 10 | n/a | n/a | n/a | n/a | 9/10 | 7/10 | 7/10 | 0 |
| `mychen76/receipt_cord_ocr_v2` | 10 | n/a | 7/9 (78%) | n/a | 8/10 (80%) | 8/10 | 6/10 | 0/10 | 0 |
| `docjay131/receipts-ocr-dataset` | 16 | 12/14 (86%) | 13/16 (81%) | 13/15 (87%) | 15/16 (94%) | **16/16** | 9/16 | 7/16 | 0 |
| `jsdnrs/ICDAR2019-SROIE` | 10 | 5/10 (50%) | **9/10 (90%)** | **10/10 (100%)** | **10/10 (100%)** | 8/10 | 3/10 | 3/10 | 0 |
| `podbilabs/wildreceipt-donut` | 10 | 6/10 (60%) | 7/9 (78%) | 9/10 (90%) | n/a | **10/10** | 5/10 | 4/10 | 0 |

## VLM Vision Oracle Success Factors Distilled into Deterministic Local Code

1. **Physical orientation recovery (`ocr-service/server.py`):** 90°/270° vertical-box ratio check + 180° footer-keyword check on physical photos only (zero overhead on digital screenshots or normal upright receipts).
2. **Visual + semantic merchant scoring (`src/lib/cv/local-ocr.ts`):** Consumes `headerCandidates` (tall font boxes from `spatial-layout.ts`), venue nouns, and expanded noise-header skips (`No.Antri`, `Queue No`, `YOUR GUEST NUMBER IS`, `DUPLICATE`, `FACTURE`, blog URLs).
3. **3-Zone document machine with strict accounting precedence:** Tax parsed before Total (with registration ID / US Micros `GST <N>` guest-count / table-header exclusions), interleaved per-item `Disc.` and header-level totals excluded from premature Zone 3 entry, bare-integer Zone 1 guard preserving IDR dot-thousands (`6.818`), inline `SC :`, double `Sub Total` preservation, and `tender\s*:` guard (stopping food adjectives like `"Tender Branch"` / `"Chicken Tenders"` from matching tender lines).
4. **2-line POS item grammar + 1-line lookahead:** Handles Moka (`Dapur Cianjur`), Fore Coffee (`> Iced / Regular` modifier), Kasir Pintar (`Chicken Planet`), and CORD (`53,636.00`) without collapsing adjacent dishes as continuations.
5. **Locale money & flexible international dates:** Middle-dot (`·28,000`), leading dot (`.17`, `$.83`), add-on (`+$1.99`), OCR dot-before-thousands (`.8,800`), spaced IDR thousands (`TL 96 800`), colon-space adjacency fix (`Sub Total: 31.80`, `TOTAL: 39.18`), Priority 0 labeled date parsing, `DD-Mon-YYYY` / `DDMon-YYYY` / `DD.MM.YYYY/HH:MM`, and MYR-first multi-currency detection (`MYR`, `IDR`, `CAD`, `SGD`, `INR`, `CHF`, `EUR`, `GBP`, `USD`).
6. **Arithmetic Total Candidate Selector + 6-Equation Reconciliation (`src/lib/cv/reconcile.ts`):** Evaluates positive total candidates against 6 valid accounting conventions (incl. post-discount tax-included subtotal before tip) and lowers date floor to `2005-01-01`.

## Remaining Misses (Mostly Dataset GT Noise or Extreme Cropping/Blur)

- `en-srd-187-momi-toy-s-creperie.jpg`: Actually Lippo Mall Kemang, Jakarta (`IDR 175,000`); SRD GT labeled `USD`.
- `sea-sroie-31-domino-s-pizza.jpg`: Printed Grand Total is `MYR 3.90` after coupon; SROIE GT recorded pre-coupon `25.60`.
- `en-wild-21-gastronomie-gmbh.jpg`: Printed total is `EUR 15.40`; WildReceipt GT dropped decimal (`1540`).
- `sea-sroie-01/19` (`McDonald's`) and `sea-sroie-13` (`AL MENDIS`): Consumer brand vs parent legal entity (`GERBANG ALAF` / `ZAWIAJAYA`).
- `sea-sroie-37-western-eastern-stationery-sdn-bhd.jpg`: Non-food stationery shop collected prior to the `STATIONER\w*` filter fix in `scripts/collect-receipts.ts`.
- `id-cord-gt-13-ayam-bakar.jpg` / `id-cord-gt-19-ikan-gabus-fresh.jpg`: Heavily cropped/partial receipt photos with missing context.

## Ponytail Architecture & Optimization Receipt

- **Deleted duplicate merchant table:** Removed `KNOWN_MERCHANT_PATTERNS` from `local-ocr.ts`; `id-receipt-bank.ts` is now the single source of truth.
- **Deleted unreachable dead code:** Removed duplicate `if (sawExplicitSubtotal && rawName.length <= 3)` block in `local-ocr.ts` (already handled in Zone 3 Gate).
- **Eliminated redundant full-res PNG allocations:** Added `generateReceiptThumbnail()` in `preprocess.ts` and raw-bytes fast path in `service.ts` for `rapid_ocr` image jobs (WebP thumbnail only; OpenCV sidecar reads raw bytes directly).
- **Zero new dependencies added** (`package.json` dependency hygiene verified via unit test).
- **Fixed same-day date false flag:** `service.ts` and `rapid-ocr.ts` check `!/Date missing|Year inferred/i` instead of `!== today`.

## Verification Gates (All Exit `0`)

- `bun run typecheck` — PASS (`0` errors)
- `bun run lint` — PASS (`0` errors)
- `bun run test:unit` — **34 pass, 0 fail** (`385 expect()` calls)
- `bun run test:integration` — **9 pass, 0 fail** (`28 expect()` calls, PostgreSQL 17 + pgvector 0.8)
- `bun run benchmark:gt` — **Total 84%, Date 91%, Currency 94%, Items>0 93%, Arith 55%, Verified 40%, 0 errors**
- `bun run verify:real-receipts` — **ALL 11 REAL RECEIPTS + HITL + BILINGUAL CHAT QUERIES PASSED**
- `bun run verify:e2e` — **ALL DOCKER E2E CHECKS PASSED**
