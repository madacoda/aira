# Receipt Corpus Sources

## Repository Policy

Third-party and local receipt photos in this directory are gitignored due to mixed research dataset licenses, repository size (~125 MB), and potential PII printed on receipts (names, phone numbers, and card digits). Only this file is tracked.

To test the receipt platform locally without these files:
- Run `bun run db:seed` inside `apps/receipt-platform/` for 7 self-generated synthetic receipts.
- Upload your own receipts at `http://localhost:3000/upload`.
- Or collect the linked open benchmark datasets locally with `bun run receipts:collect`.

Generated: 2026-12-19T19:19:02.138Z
Total images: **432** (98 original preserved + **334 newly collected**).

## Collected Sources

| Source | License | Prefix | Filtering Rule | Scanned | Collected | Deduped | Filtered | Quality Reject | Failed |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| [HF mousserlane/id_receipt_dataset](https://huggingface.co/datasets/mousserlane/id_receipt_dataset) | Public HF dataset | `id-full-` | All unique F&B receipts (exclude non-food INFORMA/ACE), >=400x600 | 18 | **11** | 4 | 3 | 0 | 0 |
| [GitHub Ibnu/Nota-Dataset (Thermal 2026)](https://github.com/Ibnuuuuuuuuuuuuuuuuuuuuuuuuuuuu/Nota-Dataset) | Public academic GitHub repo | `id-thermal2026-` | Nota Thermal (Struk Modern)/ only; OCR >= 6 boxes; Indonesian F&B positive + non-food reject | 63 | **17** | 0 | 42 | 4 | 0 |
| [HF mychen76/receipt_cord_ocr_v2 (CORD v2)](https://huggingface.co/datasets/mychen76/receipt_cord_ocr_v2) | CC-BY-4.0 (CORD v2) | `id-cord-gt-` | width>=800, height>=1000, >=2 valid line items, diversified round-robin cap 60 | 1000 | **60** | 0 | 313 | 330 | 0 |
| [HF docjay131/receipts-ocr-dataset (SRD)](https://huggingface.co/datasets/docjay131/receipts-ocr-dataset) | MIT (ExpressExpense SRD derivative) | `en-srd-` | width>=500, height>=650, positive food/restaurant match, exclude non-food retail | 230 | **136** | 0 | 31 | 63 | 0 |
| [HF jsdnrs/ICDAR2019-SROIE](https://huggingface.co/datasets/jsdnrs/ICDAR2019-SROIE) | ICDAR 2019 public benchmark | `sea-sroie-` | width>=400, height>=700, SE Asian F&B company match, exclude non-food, cap 3/company, max 60 | 987 | **60** | 0 | 907 | 1 | 0 |
| [HF podbilabs/wildreceipt-donut](https://huggingface.co/datasets/podbilabs/wildreceipt-donut) | WildReceipt research dataset | `en-wild-` | width>=700, height>=900, Store+Date+Total+Prod_item non-empty, F&B match, cap 2/store, max 50 | 1739 | **50** | 0 | 364 | 1250 | 0 |

## Language Breakdown

- `en`: 247
- `id`: 185

## Category Breakdown

- `existing`: 98
- `chicken_duck`: 71
- `other_food`: 67
- `coffee_tea_boba`: 55
- `burger`: 25
- `seafood_sate`: 22
- `rice_padang`: 22
- `noodle_bakso`: 21
- `bakery_dessert`: 19
- `pizza_pasta`: 17
- `other_id_food`: 8
- `japanese_korean`: 7

## Re-run Collection

```powershell
cd apps\receipt-platform
$env:OCR_SERVICE_URL="http://127.0.0.1:8001"
bun run receipts:collect
```

> Deduplication is enforced by SHA-256 across both existing and newly downloaded images. Existing receipts are never overwritten, renamed, or deleted.
