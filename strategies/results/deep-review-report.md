# Deep Receipt Extraction Review Report

- Generated: 2026-12-20T17:11:25.290Z
- Mode: `stratified` (n=47, runtime: 62.3s, errors: 0)
- Scope: IDR + USD focus
- Engine: local zero-API-key `RapidOcrVisionExtractor` + `reconcileReceipt` + `reviewReceiptExtraction`

## Executive Summary

| Metric | Value |
| --- | --- |
| Grade Distribution | A: 20 · B: 8 · C: 3 · D: 13 · F: 3 |
| Trust Score (Mean / Median) | 80% / 89% |
| Arithmetic Verified | 34/47 (72%) |
| Auto-Verified (No Attention Needed) | 28/47 (60%) |
| Receipts with Orphaned OCR Priced Lines | 5/47 (11%) |
| Orphaned Rate on Arith-Verified Receipts | 2/34 (6%) |
| Unbalanced Receipts w/ Math-Resolving Suggestion | 5/13 (38%) |
| Suspected Ground-Truth Noise (Grade A + Balanced) | 0 |

## Slice Error Analysis — By Source

| Slice | n | Avg Trust | Arith OK | Auto-Verified | A | B | C | D | F | Orphans | Recoverable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `docjay131/receipts-ocr-dataset` | 16 | 84% | 11/16 (69%) | 10/16 (63%) | 7 | 3 | 1 | 5 | 0 | 3 (19%) | 2/5 (40%) |
| `mousserlane/id_receipt_dataset` | 11 | 86% | 8/11 (73%) | 8/11 (73%) | 5 | 3 | 0 | 3 | 0 | 0 (0%) | 1/3 (33%) |
| `github:Ibnu/Nota-Dataset` | 10 | 89% | 8/10 (80%) | 8/10 (80%) | 8 | 0 | 0 | 1 | 1 | 2 (20%) | 1/2 (50%) |
| `mychen76/receipt_cord_ocr_v2` | 10 | 57% | 7/10 (70%) | 2/10 (20%) | 0 | 2 | 2 | 4 | 2 | 0 (0%) | 1/3 (33%) |

## Slice Error Analysis — By Detected Currency

| Slice | n | Avg Trust | Arith OK | Auto-Verified | A | B | C | D | F | Orphans | Recoverable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `IDR` | 30 | 82% | 23/30 (77%) | 18/30 (60%) | 13 | 5 | 2 | 9 | 1 | 2 (7%) | 3/7 (43%) |
| `USD` | 17 | 77% | 11/17 (65%) | 10/17 (59%) | 7 | 3 | 1 | 4 | 2 | 3 (18%) | 2/6 (33%) |

## Slice Error Analysis — By Cleansing Modality

| Slice | n | Avg Trust | Arith OK | Auto-Verified | A | B | C | D | F | Orphans | Recoverable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `physical` | 47 | 80% | 34/47 (72%) | 28/47 (60%) | 20 | 8 | 3 | 13 | 3 | 5 (11%) | 5/13 (38%) |

## Root-Cause Tag Clusters

| Root Cause Tag | Count | Share | Sample Receipts |
| --- | ---: | ---: | --- |
| `math_delta` | 13 | 28% | `id-full-little-contrast-gandaria.jpg` (IDR 232000)<br>`id-full-uji-matcha.jpg` (IDR 58300)<br>`id-full-yakiniku-like-grand-indonesia.jpg` (IDR 338767)<br>`id-thermal2026-chicken-planet-56.jpg` (IDR 18000) |
| `missing_or_inferred_date` | 12 | 26% | `id-full-penang-bistro.jpg` (IDR 631300)<br>`id-cord-gt-01-1069-roti-keju-coklat.jpg` (IDR 35000)<br>`id-cord-gt-07-zai-milk-choco-egg-avenger60gr.jpg` (IDR 117999)<br>`id-cord-gt-25-yang-yum-gui.jpg` (IDR 564425) |
| `merchant_noise` | 8 | 17% | `id-cord-gt-13-ayam-bakar.jpg` (USD 0)<br>`id-cord-gt-19-ikan-gabus-fresh.jpg` (USD 0)<br>`id-cord-gt-31-rice-organik.jpg` (IDR 25000)<br>`id-cord-gt-37-redbean-bread.jpg` (IDR 21000) |
| `item_review_warn` | 5 | 11% | `id-full-fore-coffee.jpg` (IDR 29000)<br>`id-full-susu-susi.jpg` (IDR 86500)<br>`id-cord-gt-31-rice-organik.jpg` (IDR 25000)<br>`en-srd-000-winco-foods.jpg` (USD 121.92) |
| `subtotal_mismatch` | 5 | 11% | `id-full-little-contrast-gandaria.jpg` (IDR 232000)<br>`id-full-yakiniku-like-grand-indonesia.jpg` (IDR 338767)<br>`en-srd-000-winco-foods.jpg` (USD 121.92)<br>`en-srd-094-longboards.jpg` (USD 44.31) |
| `orphaned_priced_line` | 5 | 11% | `id-thermal2026-chicken-planet-57.jpg` (IDR 18000 — Rp 2.000 1 X 2,000 [item])<br>`id-thermal2026-cv-baraiat-tiga-23.jpg` (IDR 68700 — HARGA JUAL : 71,261 [item])<br>`en-srd-072-crisfield-seafood-restaurant.jpg` (USD 42.74 — Carry Out 1.93 [item])<br>`en-srd-094-longboards.jpg` (USD 44.31 — Subtotal $42.75 16.00 [item]) |
| `zero_items` | 3 | 6% | `id-thermal2026-chicken-planet-57.jpg` (IDR 18000)<br>`id-cord-gt-13-ayam-bakar.jpg` (USD 0)<br>`id-cord-gt-19-ikan-gabus-fresh.jpg` (USD 0) |
| `low_ocr_conf` | 2 | 4% | `id-cord-gt-13-ayam-bakar.jpg` (USD 0)<br>`id-cord-gt-19-ikan-gabus-fresh.jpg` (USD 0) |

## Suspected Ground-Truth Noise (Grade A & Balanced vs GT)

None detected in this run.

## Prioritized Recommendations

1. Prioritize `subtotal_mismatch` (5 receipts): review 2-line POS item continuations or interleaved discounts inside those slices.
2. Receipts flagged `low_ocr_conf` (2) should continue routing to human review rather than lowering confidence thresholds.
