# Challenges, Difficulties & Blockers Post-Mortem

Real technical hurdles encountered while building and hardening the platform, along with root causes, fixes, and lasting guardrails.

---

## 1. Computer Vision & OCR Challenges

| Challenge | Symptom | Root Cause | Fix & Guardrail |
| --- | --- | --- | --- |
| **Bare Tesseract accuracy** | Poor word recall on tilted, shadowed, and dark-mode GoFood/GrabFood/email receipts | Tesseract lacked adaptive illumination flattening and multi-column awareness | Built `aira-receipt-ocr` sidecar with OpenCV `cleanse.py` + RapidOCR PP-OCRv5 Latin ONNX (Tesseract kept as offline fallback) |
| **Rotated physical photos** | Sideways or upside-down camera shots yielded gibberish | RapidOCR text detection expects upright horizontal lines | Added 90°/270° aspect-ratio rotation + 180° footer-keyword check in `ocr-service/server.py` (physical photos only) |
| **Redundant full-res PNG memory spikes** | Slow extraction & high memory inside `512m` container | Pipeline encoded full-res PNG buffers twice before sending to sidecar | Added `generateReceiptThumbnail()` (WebP only) + raw-bytes fast path in `service.ts` |
| **Dark-mode & glare screenshots** | Digital screenshots degraded if aggressively binarized | Adaptive thresholding destroys crisp anti-aliased UI glyphs | `cleanse.py` branches `digital` vs `physical` cleansing automatically |

## 2. Structural Parser & Accounting Edge Cases

| Challenge | Symptom | Root Cause | Fix & Guardrail |
| --- | --- | --- | --- |
| **Indonesian `PB1` / `PPN` tax-inclusive math** | False yellow warnings in HITL and `needs_review` status on valid receipts | `subtotal = items_sum = total` while `tax > 0`; `HitlDialog` used naive exclusive sum | Added 6 accounting equations in `reconcile.ts` and made `HitlDialog` reuse `reviewReceiptExtraction()` live |
| **`extractAmount` colon adjacency bug** | `"Sub Total: 31.80"`, `"TOTAL: 39.18"`, `"Total Due: 44.35"` returned `null` | `/^\d/.test(rawToken.trim()) && norm[tokenStart - 1] === ":"` rejected colon-adjacent numbers | Removed `.trim()` before `/^\d/` check; moved `extractAmount` to browser-safe `schema.ts` |
| **`TAX 10.00 % 4.964 AFUNG A FUNG`** | Extracted tax as `10` instead of `4,964` | Trailing brand text blocked `extractAmount`; `extractInlineTaxAmount` matched `10.00` before `%` | Strip `\b\d+(?:[.,]\d+)?\s*%` before regex match; parse explicit `PPN=` key-value first |
| **Indomaret dotless geo & post-total `HARGA JUAL`** | `"KEC PARINGIN SELATAN KAB BALANGAN, 71618"` itemized as food; `HARGA JUAL 71,261` overwrote subtotal | Geo filter required literal `.` (`kec\.`); `HARGA JUAL` appeared after `TOTAL BELANJA` | Made `kec\.?|kab\.?|kel\.?` dot-optional; promoted `TOTAL BELANJA`; guarded post-total `HARGA JUAL` when items minus vouchers equal total |
| **Domino's survey footer phantom discount** | Post-total `"receive a 30% off side item e-coupon"` + `"1 - 3 0 0..."` added bogus discount | Deferred `expectNextDiscountAmount` stayed armed after grand total | Expanded survey skip regex and guarded `expectNextDiscountAmount` with `!sawExplicitTotal` |
| **2-line POS item collapse** | `Dapur Cianjur` / `Kasir Pintar` dishes merged as continuations | Lines without trailing prices looked like wrapped item names | Added `extractStandalonePricingLine()` 1-line lookahead in Zone 2 |
| **Food adjectives matching payment words** | `"1 Tender Branch Hibiscus 8.00"` skipped as payment tender | Bare `tender` regex matched food names | Narrowed parser rule to `tender\s*:` while keeping `tendered` in `SUMMARY_LABEL_BANK` |
| **Premature Zone 3 entry** | Header `"GST 3"` guest counts, `"GST N0."`, and interleaved `Disc.` halted item parsing | Unscoped keyword triggers set `inSummaryZone = true` too early | Added header/table/US-guest-count exclusions and ordered Tax before Total |
| **Cross-lingual brand bleed in embeddings** | Searching `"coffee"` matched `"Classic Milo"` at Fore Coffee | `search_text` originally included `merchant_name` | Isolated `buildItemSearchText()` strictly to item tokens |
| **OCR label typo `taxes?`** | Failed to match `"tax"` | Regex typo | Fixed to `tax(?:es)?` |

## 3. Deep Reviewer False-Positive Tuning

- **Symptom:** Initial `bun run review:corpus` flagged **17/37 (46%)** arithmetically verified receipts as having orphaned priced lines (tripping our `>20%` re-plan gate).
- **Root Causes:**
  1. Decorators (`10%`, `(10%)`, `@6%`, `Rp`, `RM`, `ITEMS: 12`, `6 items `) prevented `classifySummaryLabel()` from recognizing tax/subtotal/service lines.
  2. `ORPHAN_TIME_RE` trailing `\b` missed Aloha `"03/22 9:53pTOTAL : 193.35"`.
  3. Info/tender lines (`Price inclusive of Tax`, `TOTALINCLUDES6%GST`, `MASTER`, `Tendered:`, `Other`, `Rendu`) lacked filters.
  4. `buildSuggestions()` simulated orphan additions even on already-balanced receipts, occasionally matching tax-inclusive Eq. 2 by accident.
- **Fix:** Added `normalizeSummaryProbe()`, expanded `ORPHAN_INFO_RE` / `ORPHAN_TENDER_RE`, dropped trailing `\b` from `ORPHAN_TIME_RE`, checked Aloha post-tax/pre-discount `Sub Total` in Pass B, and short-circuited `if (reconciliation.arithmetic_verified) return [];`.
- **Result:** Arith-verified orphan rate dropped **46% -> 3%–6%** (and **`0` `orphaned_explains_delta`** across the `IDR` + `USD` panel).

## 4. Platform, Bundling, Infrastructure & Tooling Blockers

| Blocker | Impact | Resolution |
| --- | --- | --- |
| **Next.js client/server import boundary** | Importing `extractAmount` from `local-ocr.ts` in browser components would break `next build` (`node:child_process`, `sharp`) | Moved `extractAmount` into pure browser-safe `src/lib/cv/schema.ts` |
| **Immutable `raw_extraction_json` invariant** | Mutating JSONB during `PATCH` would break `pg17-goals.test.ts` audit proof | Returned computed `review` at top level of `GET`/`PATCH` JSON without mutating `raw_extraction_json` |
| **WSL2 `3.825 GiB` RAM ceiling** | In-Docker 7B Ollama VLM OOMs on dev host shared with other local containers | Capped stack at `1.75 GiB` (`db 512m` + `ocr 768m` + `app 512m`); routed optional Ollama to native host (`host.docker.internal:11434`) |
| **Windows bind-mount corruption risk** | PostgreSQL `C:\` bind mounts suffer fsync/locking failures on WSL2 | Kept PostgreSQL on named Linux ext4 volume `receipt_pgdata` (uploads share `./data/uploads` bind mount in dev compose, named volume in GHCR overlay) |
| **UID `1001` `EACCES` on uploads** | Manual `docker compose run` as root locked `/data/uploads` against `nextjs` user | Documented `-u 1001:1001` requirement & Runbook 2 fix |
| **Occupied host ports (`5433`, `9000/9001`)** | Port bind failures against other local Docker services | Defaulted PG to `5432` (alt `5434`) and MinIO profile to `9100/9101` |
| **Dashboard confusion (`seed` + 1-year window)** | Older real receipts (`2015`–`2024`) were hidden and `4` demo seeds inflated IDR KPIs | Added `Range` selector (`All time` default) on `/` and `db:sync-receipts` removing all seeds & non-IDR/USD rows |
| **Noisy public dataset Ground Truth** | `en-srd-187-momi-toy-s-creperie.jpg` is actually Lippo Mall Kemang, Jakarta (`IDR 175,000`) labeled `USD`; SROIE `stationery` shop slipped through `\bSTATIONER\b`; duplicate `SABILAL GRUP` photo in `Nota-Dataset` | Fixed `STATIONER\w*`, documented GT noise honestly, added `--include-intl` scoping, and deduplicated `SABILAL` copy during sync |
| **PowerShell 5.1 quoting & non-git repo** | Inline `bun -e '...'` strips double quotes; no `&&` operator; `git diff` unavailable | Used PowerShell here-strings (`$q = @'...'@; $q \| bun run -`), `;` chaining, and direct file inspections |
| **Food Gate `v2` flat-text collisions** | Street addresses (`Jl. Raya Kebon Jeruk`), ride pickups (`Penjemputan: Cafe Kopi Kenangan`), colors/scents (`Kaos Polos Coklat`, `Sabun Sunlight Jeruk Nipis`, `Obat Batuk Rasa Jeruk`), homonyms (`Foto Kopi A4`, `Pasta Thermal`, `Tea Tree Oil`, `Rontgen Dada`, `Poli Paru`), and bare `"menu"` (`Menu Service Berkala`) flipped non-food bills to `food` | Upgraded to field-aware `food-evidence.ts v3` with `stripNonFoodContextLines()`, expanded 16-category `non-food-terms.ts`, removed bare `"menu"` from `FOOD_PLACE_RE` and bare `"gallons?"` from `fuel` (which collided with `"Milk Gallon"`), and added `STRONG_SINGLE_NON_FOOD_TERMS` |
| **Food Gate `v2` parser interactions** | `"Parkir Bengkel"` glued onto `"Gudeg Komplit"` rejected real food; `"Nasi Lemak Ayam $11.00"` misclassified currency as `IDR` and dropped the item | Excluded `parkir`/`parking` from `isContinuationLine()` and prioritized explicit decimal `$` before incidental Indonesian food nouns in `detectCurrency()` |
| **Mixed-basket `handleLatestMeal` total** | Latest-meal response printed gross `total_amount` (`24,500`) including soap/toothpaste instead of food spend (`7,000`) | Updated `handleLatestMeal`, `handleExtremes`, `handleAmountFilter`, `handlePurchases`, and `listReceipts` sort to use `total_amount - non_food_amount` |
| **Real `manifest.json` `unsure` rate (`18.9%`)** | 60/317 real GT food receipts landed in `unsure`, and 2 SROIE stationery shops were not rejected | Expanded `FOOD_PLACE_RE` and `GROCERY_FOOD_RE` (keeping `"Gudeg"` unknown for tests) and added `stationery` lexicon: `unsure` fell to `4/315 (1.27%)` with `0` false rejects and `2/2` stationery caught |
| **Pass 4 audit false-holds & override gaps** | Burger King delivery orders (`DELIVER TO\nYello Hotel Harmoni`) stuck as `doc_type='hotel'`; single-item POS receipts with `Ref. ID` / `No. Ref` risked `transfer_proof` holds; `allergy` prefix could strip dietary notes; Korean dishes (`BIBIMBAB`) stayed `unsure`; `verifyAndEditReceipt` allowed editing deleted `not_food` rejects and did not promote `approve: true` overrides to `food`; `/receipts` totals summed gross `total_amount` | Split `HOTEL_RE`/`TRANSFER_RE` into strong/soft rules with `DELIVERY_CONTEXT_RE` and `foodMerchant` guards; narrowed `allergy` to `allergy (panel\|test\|screen)`; added Korean staples (`unsure` fell to `3/315 = 0.95%`); returned `409` on rejected non-food `PATCH`, promoted approved overrides to `food` (`human_approved`, resetting `non_food_amount=0` only when all lines were non-food), aligned `listReceipts` `totals_by_currency` & `selectedTotalsByCurrency` to food spend, and guarded the `e`/`E` edit shortcut |
