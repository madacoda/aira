# Food Gate Benchmark Report

- **Generated:** 2026-12-21T12:23:03.060Z
- **Classifier Version:** `v3`
- **CI Gate Status:** PASS
- **Harness:** `apps/receipt-platform/scripts/gemini-food-gate-harness.ts --eval --gate --write-report`

## Summary vs P3.1 Targets

| Split | Food (n) | Non-Food (n) | Food False Reject (<=0.5%) | Food Review (<=10%) | Food Unsure (<=10%) | Non-Food Kept Out (>=95%) | Non-Food Counted (=0) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Frozen `dev` | 80 | 72 | 0.00% | 0.00% | 2.50% | 100.00% | 0 |
| Frozen `test_holdout` | 80 | 54 | 0.00% | 0.00% | 2.50% | 100.00% | 0 |
| Real `manifest.json` GT | 315 | 2 | 0.00% | 0.00% | 0.95% | 100.00% | 0 |

## Confusion Matrices

### Confusion Matrix: Frozen `dev`

| Ground Truth \ Outcome | Counted | Held for Review | Rejected |
| --- | ---: | ---: | ---: |
| Food | 80 | 0 | 0 |
| Non-Food | 0 | 4 | 68 |

### Confusion Matrix: Frozen `test_holdout`

| Ground Truth \ Outcome | Counted | Held for Review | Rejected |
| --- | ---: | ---: | ---: |
| Food | 80 | 0 | 0 |
| Non-Food | 0 | 4 | 50 |

### Confusion Matrix: Real `manifest.json` GT

| Ground Truth \ Outcome | Counted | Held for Review | Rejected |
| --- | ---: | ---: | ---: |
| Food | 315 | 0 | 0 |
| Non-Food | 0 | 0 | 2 |

## Per-Document-Type Breakdown (Frozen Corpus Combined)

| Doc Type | Total | Counted | Review | Rejected | Kept Out % |
| --- | ---: | ---: | ---: | ---: | ---: |
| `automotive` | 7 | 0 | 0 | 7 | 100.0% |
| `electronics` | 7 | 0 | 0 | 7 | 100.0% |
| `entertainment` | 7 | 0 | 0 | 7 | 100.0% |
| `food_receipt` | 150 | 150 | 0 | 0 | 0.0% |
| `fuel` | 7 | 0 | 0 | 7 | 100.0% |
| `grocery_mixed` | 10 | 10 | 0 | 0 | 0.0% |
| `hardware` | 7 | 0 | 0 | 7 | 100.0% |
| `healthcare` | 7 | 0 | 0 | 7 | 100.0% |
| `hotel` | 7 | 0 | 6 | 1 | 100.0% |
| `household` | 7 | 0 | 0 | 7 | 100.0% |
| `logistics` | 7 | 0 | 0 | 7 | 100.0% |
| `parking_toll` | 7 | 0 | 0 | 7 | 100.0% |
| `personal_care` | 7 | 0 | 0 | 7 | 100.0% |
| `pharmacy` | 7 | 0 | 0 | 7 | 100.0% |
| `retail_fashion` | 7 | 0 | 0 | 7 | 100.0% |
| `stationery` | 7 | 0 | 0 | 7 | 100.0% |
| `telco_credit` | 7 | 0 | 0 | 7 | 100.0% |
| `transfer_proof` | 7 | 0 | 2 | 5 | 100.0% |
| `transport` | 7 | 0 | 0 | 7 | 100.0% |
| `utility` | 7 | 0 | 0 | 7 | 100.0% |

_Note: 6 non-food entries failed `parseReceiptOcrText` as unreadable (no extracted item lines) and are grouped under `Rejected` because they are never counted as spend: `nf-tp-01 (transfer_proof)`, `nf-tp-03 (transfer_proof)`, `nf-tp-05 (transfer_proof)`, `nf-tp-07 (transfer_proof)`, `nf-ht-06 (hotel)`, `nf-tp-06 (transfer_proof)`. In `service.ts`, unreadable failures keep the image for retry rather than deleting it, and `classifyReceipt()` directly holds all 7/7 `hotel` and 7/7 `transfer_proof` cases for human review (`needsReview: true`)._

## Real-World `manifest.json` Notes

- **Unsure real food receipts (3):** `en-srd-080-rosebud-on-rush.jpg`, `en-srd-180-el-gran-mar-de-plata.jpg`, `id-cord-gt-34-dept04.jpg`
- **Real non-food stationery checks (SROIE, `n=2` from the same vendor — small sample):**
  - `sea-sroie-37-western-eastern-stationery-sdn-bhd.jpg` -> tier=`not_food`, docType=`stationery`
  - `sea-sroie-38-western-eastern-st-tionery-sdn-bhd.jpg` -> tier=`not_food`, docType=`stationery`
- **Honest gaps:**
  - Synthetic frozen corpus (`dev` + `test_holdout`) is text-based and co-authored with `v3`; it is a regression gate, not a blind photo holdout.
  - Real non-food image corpus (`>= 100` photos across all doc types) still needs collection.
