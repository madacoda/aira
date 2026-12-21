# AI optimization: food vs. non-food, upload to chat

> Goal: only **food spending** reaches the numbers and answers. Anything not clearly food is **rejected, held for review, or marked as unsure**. It must never be silently counted as a meal.
> Method: test first (red, then green, then refactor) on every case below, measured on a held-out real corpus, rolled out behind a flag, and watched after launch.
> Last updated: 2026-12-21

---

## 0. Why this exists (the incident)

A car workshop invoice (`BENGKEL SUMBER LANCAR`: bumper, radiator, panel work) was uploaded and stored as a food receipt. Then *"terakhir kali aku makan apa"* answered with car parts.

Root causes found in the code:

| # | Root cause | Where |
|---|---|---|
| R1 | The upload check passed when **any** word from a list was present, and that list includes `total`, `qty`, `pajak` and `tunai`, which are on every bill | `ocr-text-parser.ts` `FOOD_KEYWORDS` |
| R2 | `is_food_receipt = items.length > 0`: any extracted line counts as "food" | `ocr-text-parser.ts` (end of parse) |
| R3 | The chat trusts every `verified` receipt. Totals, rankings and lists never ask "is this food?" | `ai/tools.ts`, `db/repository.ts` (`SUM(total_amount)`) |
| R4 | Wrong total: the parser stored **IDR 5,700,000** (the services subtotal). The parts add up to IDR 4,005,000 and the grand total is **IDR 9,705,000**. | total-candidate selection |
| R5 | The food dictionary is matched by single words, so **"Pasta Gigi"** (toothpaste) becomes `entree` | `food-taxonomy.ts` |

### Already shipped (2026-12-21, not committed)
- [x] `cv/food-evidence.ts`: one shared classifier `classifyFoodEvidence()` returning `food | unsure | not_food`, plus `looksLikeNonFoodBill()`.
- [x] Upload: the local OCR path rejects when there are at least 2 non-food trade words and no food sign (fixes the workshop case).
- [x] Cloud vision prompt names workshop, pharmacy, phone credit, laundry and fuel as non-food.
- [x] Chat "last meal" uses tiers: it skips `not_food` and says so, hedges on `unsure` and still shows the last confirmed meal, and says plainly when nothing is food.
- [x] Every receipt from `get_food_purchases_by_date_range` carries `food_evidence`. System prompt rule 15 applies it to the LLM path.
- [x] Tests: 235/235 pass.

### Implementation status (2026-12-21, second pass, not committed)

The red baseline in §1 is now green. Every ❌ in §1a and §1b is fixed and covered by a test. Verification:

| Check | Result |
|---|---|
| Unit tests | 271/271 pass (`bun test tests/unit`) |
| Food gate on real PostgreSQL (`tests/integration/food-gate-pg.test.ts`) | 11/11 pass |
| Existing `pg17-goals` integration suite | 18/18 pass |
| `tsc --noEmit`, ESLint | clean |
| Real end to end: the workshop screenshot → RapidOCR container → gate → Postgres → chat | rejected as `automotive`; image deleted; retry refused; chat never calls it a meal; masked sample has no name, phone, address or chassis number |
| `pg17-hardening.test.ts` | Bun segfaults before the first test, **also on untouched `HEAD`**. An existing runtime crash, not caused by this work; not investigated further. |

**Design refinements made while implementing** (they replace the plan text where they differ):

1. **"Only food can reach `verified`" instead of a food filter in every SQL query.** Every total already filters on `status = 'verified'`, so the gate guards that one door:
   - clear non-food is rejected;
   - ambiguous documents (hotel, transfer proof) go to `needs_review` with block reason `food_not_confirmed`;
   - unknown dishes stay `unsure`, are counted, and get a footnote (decision §6.1).

   SQL changed only where money is added up: food spend = `total_amount - non_food_amount`, and items in the `non_food` category are left out of item, category and search queries.
2. **No override columns.** Approving a receipt in review *is* the "this is food" override; the review edit re-grades it, and only the known non-food lines stay excluded. Deleting a receipt *is* "not food". This saves three columns and a separate code path.
3. **Mixed baskets use the item category, not a new flag.** Non-food lines get category `non_food` (new enum value plus a CHECK-constraint migration), so every item query excludes them in one place.
4. **Duplicate check ignores failed rows** (a partial unique index). Without this, re-uploading after a rule fix would be blocked as a duplicate.
5. **Unreadable ≠ non-food.**
   - A parser "no receipt found" is rejected **with the image kept**, so retry still works.
   - Only a content reject (clear non-food) deletes the image and blocks retry.
6. **Dispute is per receipt, owner only, idempotent.** Each rejected receipt can be flagged once, and uploads are already rate-limited, so the planned 10-per-day dispute limit was dropped as redundant.
7. **The sample links to its receipt** (`receipt_id`, `ON DELETE SET NULL`) instead of a hashed user key. The failed receipt row already belongs to the user, and the sample expires in 7 days.
8. **Masking also covers unlabelled signature names.** The real OCR run showed "Dummy Fulan Samaran" in the signature block with no label. Names found after a label are now masked everywhere, and short letters-only lines after "Hormat kami / Tanda tangan / Signature" are masked.

**Where each plan item landed**

| Plan item | Status | Code | Tests |
|---|---|---|---|
| P0.1 store decision; backfill | ✅ | `db/migrations/0005_food_gate.sql`, `db/repository.ts`, `scripts/backfill-food-evidence.ts` (dry run by default, `--apply`) | `food-gate-pg` backfill test |
| P0.2 three-way gate, reject + delete, review | ✅ | `cv/food-evidence.ts` (`classifyReceipt`, v2), `receipts/service.ts` (`rejectNonFood`) | `food-gate.test.ts` U01–U20, `solid-architecture` food-gate block |
| P0.3 chat reads food only; unsure footnote; flags; domain message | ✅ | `repository.ts` SQL, `ai/tools.ts`, `local/presenter.ts`, `local/handlers-*.ts`, `local-agent.ts` | `food-gate-pg` C01, C04–C07, C09–C11 |
| P1.1 document-type lexicon | ✅ | `cv/non-food-terms.ts` (automotive, pharmacy, transport, fuel, fashion, electronics, telco, utility, household and laundry), plus hotel and transfer types | dev corpus |
| P1.2 line-level classification, `non_food_amount`, R5 | ✅ | `classifyReceipt().itemIsFood`, `food-taxonomy.ts` (non-food checked first) | U08, U20, Pasta Gigi test |
| P1.3 vision-model parity | ✅ | the gate runs in the service after **any** extractor | U18, service tests |
| P1.4 grand total on multi-section invoices | ✅ | `ocr-text-parser.ts` ("Grand Jumlah", "Total keseluruhan" are top priority) | U15 |
| P1.5 merchant labels | ✅ | the payee on a transfer proof; "Warung Sederhana" is no longer merged into the RM Padang chain | P1.5 tests |
| P2 explain, copy, LLM grounding | ✅ | explain topic `food_gate`, system prompt rules 15–16, `eval-chat.ts` food-scope cases | C11 |
| P2 override from chat | ✅ (refined) | "This is food" button on rejected rows (receipts page) → `POST /api/receipts/[id]/dispute` | `food-gate-pg` dispute test |
| P3.1 metrics + CI gate | ✅ dev set / ⏳ held-out | `computeFoodGateMetrics()`; dev corpus `tests/fixtures/food-gate-dev-corpus.ts` (36 labelled docs) gated in CI; `benchmark:gt` prints the food false-reject rate on the real corpus | dev corpus gate |
| P3.3 observability | ✅ logs / ⏳ dashboard | `food_gate.decision` and `food_gate.rejected` log events (reason codes, version, provider; never text) | — |
| P3.4 rollout flag | ✅ | `FOOD_GATE_MODE=shadow\|review\|enforce` (default `enforce`), `REJECTION_SAMPLES=on\|off`, both in `.env.example` and `docker-compose.prod.yml` | shadow and review mode tests |
| P3.5 learning loop | ✅ | `cv/redact.ts`, the `rejection_samples` table, hourly purge in the worker, `scripts/rejection-review.ts export\|import` | L01–L08 |

### Third pass (2026-12-21): closing the Definition-of-Done gaps

- [x] **Known gaps closed.**
  - Overview fee share now scales mixed baskets by their food part (`FOOD_SHARE_SQL`).
  - Compare and top-day answers carry the unsure footnote, and amount-filter rows carry the food tag.
  - The upload page has the "This is actually food" button.
  - Tests: `chat-tdd-scenarios` "Unsure footnote…", `food-gate-pg` "overview fee share…".
- [x] **Dashboard.** A "Food gate, last 30 days" panel on the **Activity** page, with one row per rules version. It counts graded receipts, food, unsure counted, held for review, rejected, disputed, and reviewed wrong rejects, with rates.
  - Data: `GET /api/insights/food-gate?days=30`, backed by `PgReceiptRepository.getFoodGateStats()`; counts only, no receipt content.
  - Test: `food-gate-pg` "P3.3 food gate stats…".
- [x] **CI parity.** `food-gate-pg.test.ts` now reads `TEST_DATABASE_URL ?? DATABASE_URL` like the other suites, so CI runs it instead of silently skipping it. The full suite was run in `oven/bun:1.3.8-slim` (CI's Bun version, Linux) against Postgres: **309/309 pass, including `pg17-hardening`**.
- [x] **`pg17-hardening` crash diagnosed.** It's a Bun **1.4.2 / Windows** runtime panic in its socket layer (`us_socket_t with kind=invalid`). It fires when the "audit_logs immutability" test runs before any other test in the same process. Every test passes on its own, and the whole file passes on Linux Bun 1.3.8, which is what CI uses. The trigger is in Bun, not this code. Workaround on Windows: run that file one test at a time, or use Bun 1.3.8.
- [x] **Staging rehearsal of migration + backfill on existing data.** In a separate database with the **old schema (0001–0004) and legacy rows**: 0005 applied cleanly; the backfill dry run wrote nothing; the reviewed list was right (workshop and hotel → `needs_review`, mixed basket non-food 17,500, unknown dish counted unsure, pending row untouched); apply matched it exactly; re-run = 0 changes; chat total afterwards = food only.
- [x] **Local dev database migrated.** `receipt_ai` is now on 0005; the backfill dry run reports 0 rows (the database has no receipts).

- [x] **Held-out benchmark on real photos (food side).** I ran `scripts/collect-receipts.ts` into a scratch folder: 284 public receipt images from 5 datasets (Indonesian receipts, Nota, CORD, an English receipt set, SROIE). Then `benchmark:gt --all --include-intl` against the real RapidOCR container:

  | Metric | Result | Target |
  |---|---|---|
  | Food receipts rejected by the food gate (image deleted) | **0 / 255 = 0.0%** | ≤ 0.5% ✅ |
  | Food receipts held for review by the gate | 0 / 255 | ≤ 10% ✅ |
  | Unreadable: the parser found no receipt, image kept, retry possible | 29 / 284 = 10.2% | existing extraction issue, not the gate |

  Each of the 29 files was re-checked: the non-food rule fired on **none** of them. 13 had too little OCR text (mostly 1–9 lines on CORD crops) and 16 yielded no item lines. One is in fact non-food (SROIE "Western Eastern Stationery"). The benchmark first counted these 29 as gate rejects; `benchmark-gt.ts` now reports them on their own line, matching what the service does with them.
- [ ] **New finding (separate from the gate): 10% of real receipts are unreadable to the local parser**, mostly SROIE (Malaysian) and CORD crops. Those uploads are retryable, but users still see a failure. Worth its own task: parser recall on short or cropped receipts.

**Still open (needs you or production)**
- [ ] Production rollout: run the migration, review the backfill dry-run list, then `--apply`. Optionally start with `FOOD_GATE_MODE=shadow` for a week (the default is `enforce`). This is your deploy and your data, so I didn't do it.
- [ ] Real non-food images for a held-out non-food score (at least 100, covering the P1.1 types). The public datasets are almost all food or general retail, so this needs collecting.

### Fourth pass (2026-12-21): Food Gate `v3`, documentation suite, and critical test harness

- [x] **Documentation gap confirmed and closed.** No document outside this file addressed food vs. non-food detection. Added [ADR 0008](../documentations/03-adr/0008-three-way-food-gate-and-offline-learning-loop.md), updated [ADR README](../documentations/03-adr/README.md), [docs README](../documentations/README.md), [OCR & reviewer pipeline](../documentations/01-architecture/ocr-and-reviewer-pipeline.md), [database & search](../documentations/01-architecture/database-and-search.md), [AI tools & security](../documentations/01-architecture/ai-tools-and-security.md), [API & UI reference](../documentations/02-reference/api-and-ui-reference.md), [codebase inventory](../documentations/02-reference/codebase-inventory.md), [Runbook 8](../documentations/04-operations/runbooks.md), [progress & benchmarks](../documentations/05-engineering-log/progress-and-benchmarks.md), and [challenges & blockers](../documentations/05-engineering-log/challenges-and-blockers.md).
- [x] **Classifier upgraded to `v3` (`FOOD_CLASSIFIER_VERSION = 3`).**
  - Expanded `non-food-terms.ts` to 16 rejectable categories (`automotive`, `pharmacy`, `transport`, `fuel`, `retail_fashion`, `electronics`, `telco_credit`, `utility`, `household`, `stationery`, `hardware`, `healthcare`, `entertainment`, `logistics`, `personal_care`, `parking_toll`), unambiguous non-food merchant matching, and `STRONG_SINGLE_NON_FOOD_TERMS` (avoiding bare ambiguous words like `parkir`, `bar`, `oil`, `gas`, `gallon`).
  - Added field-aware `stripNonFoodContextLines()` in `food-evidence.ts` so addresses (`Jl. Raya Kebon Jeruk`), ride routing (`Penjemputan: Cafe Kopi Kenangan`), colors/scents (`Kaos Polos Coklat`, `Sabun Sunlight Jeruk Nipis`, `Obat Batuk Rasa Jeruk`), and homonyms (`Foto Kopi A4`, `Pasta Thermal`, `Tea Tree Oil`, `Rontgen Dada`, `Poli Paru`, `Minyak Ikan`, `Menu Service`) never bypass the gate.
  - Added VLM parity (`doc_type`, item `is_food` on `ReceiptExtractionSchema` + `ports.ts` + `extractor.ts` + `service.ts`), `ocr-text-parser.ts` fixes (`Detail Perjalanan`/`Nominal`/`Transfer Berhasil`, `MBER ` prefix strip, `parkir` excluded from `isContinuationLine`, explicit decimal `$` currency priority), and `redact.ts` extra labels/`628` phones.
  - Fixed mixed-basket food-spend consistency in `repository.ts` (`listReceipts` sort), `tools.ts` (omit `non_food` lines from `get_food_purchases_by_date_range`, expose `non_food_amount`/`doc_type`), `handlers-meals.ts` (`handleLatestMeal`, `handleExtremes`, `handlePurchases`), and `handlers-money.ts` (`handleAmountFilter`).
- [x] **Critical test suites & Gemini-capable evaluation harness added.**
  - `computeFoodGateMetrics()` extended with confusion matrix, `food_unsure_rate`, `non_food_rejected_rate`, and per-doc-type breakdown.
  - `tests/fixtures/food-gate-corpus.ts`: 286 labelled cases (160 food, 126 non-food across all 18 doc types, frozen `dev` + `test_holdout`, adversarial collisions, zero PII).
  - `tests/unit/food-gate-critical.test.ts`: frozen split CI gates, real `manifest.json` regression gate, adversarial collision & R5 suite, P1.3/P1.4/P1.5, L05/L09/L10/U17/U19.
  - `tests/unit/chat-food-scope.test.ts`: C01–C13 in EN & ID plus exact-number checks, override C12, and LLM path C13 (`MockLanguageModelV4`).
  - `scripts/gemini-food-gate-harness.ts` (`bun run benchmark:food-gate`): offline CI gate + report writer + optional local `gemini` CLI reviewer (`--gemini-review`).
  - Committed report: [food-gate-benchmark.md](../files/benchmarks/food-gate-benchmark.md) and [food-gate-benchmark.json](../files/benchmarks/food-gate-benchmark.json).
  - Note: local `gemini` CLI `v0.56.0` is wired into `--gemini-review`; its free-tier API quota returned 429/503 during smoke test, so offline evaluation ran directly and gracefully reports quota errors when `--gemini-review` is called.

  | Split (`v3`) | Food (n) | Non-Food (n) | False Reject | Food Review | Food Unsure | Non-Food Kept Out | Non-Food Counted |
  | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
  | Frozen `dev` | 80 | 72 | **0.00%** | **0.00%** | **2.50%** | **100.00%** | **0** |
  | Frozen `test_holdout` | 80 | 54 | **0.00%** | **0.00%** | **2.50%** | **100.00%** | **0** |
  | Real `manifest.json` GT | 315 | 2 | **0.00%** | **0.00%** | **0.95%** (was `18.9%`) | **100.00%** | **0** |

- [x] **Pass 4 critical audit fixes & full verification (2026-12-21).**
  - Fixed `HOTEL_RE`/`TRANSFER_RE` false-holds in `food-evidence.ts` (`DELIVER TO\nYello Hotel Harmoni` Burger King delivery orders and single-item POS `Ref. ID`/`No. Ref`), narrowed `allergy` prefix to `allergy (panel|test|screen)`, and added Korean dish staples (real `manifest.json` `unsure` fell `4/315 = 1.27%` → `3/315 = 0.95%`, `gudeg` kept unknown).
  - Hardened `verifyAndEditReceipt` (`service.ts`): returns `409` on rejected `not_food` receipts (deleted image), promotes `approve: true` overrides to `food` with `human_approved` (resets `non_food_amount = 0` when all lines were non-food; preserves `non_food` line exclusions on mixed/hotel approvals).
  - Aligned `listReceipts` `totals_by_currency` (`repository.ts`) and `selectedTotalsByCurrency` (`src/app/receipts/page.tsx`) to food spend (`total_amount - non_food_amount`), guarded the `e`/`E` shortcut against rejected `not_food` rows, and added `&& bun run benchmark:food-gate` to `.gitlab-ci.yml`.
  - Verified: `typecheck` exit 0; `lint` exit 0; `test:unit` **316 pass / 0 fail** (1 skipped: broken ZIP temp-path check); `benchmark:food-gate` PASS; `next build` exit 0; PG17 ephemeral `receipt_test` (`food-gate-pg` **13/13**, `pg17-goals` **18/18**; `pg17-hardening` 4/5 on Windows Bun `1.3.8`, `audit_logs immutability` timed out at `5000ms` + `afterAll` hang — pre-existing Windows Bun `pg` socket bug); re-graded 5 rows in local `receipt_ai` (`Burger King - Cideng`, blank-merchant BK delivery, and `BIBIMBAB` now `food`/`food_receipt`); rebuilt Docker `app` (`FOOD_GATE_MODE=enforce`, `REJECTION_SAMPLES=on`, `/api/health` 200, `/api/insights/food-gate?days=30` 200 with `v3` row: `39` food / `2` review / `0` unsure counted / `0` rejected); `eval-chat.ts` **57 turns, 0 HTTP errors, 0 food-scope failures**.

---

## 1. Red baseline: measured today (probe run on 2026-12-21)

Run through `parseReceiptOcrText` and `classifyFoodEvidence`, and through the local chat against a fixture with a workshop bill added to food receipts. **These are the failing tests to write first.**

### 1a. Upload

| Case | Expected | Today | Status |
|---|---|---|---|
| Workshop invoice (bengkel) | reject | rejected | ✅ |
| Parking ticket | reject | rejected (no items) | ✅ |
| Pharmacy (Apotek K24: Paracetamol, Vitamin C) | reject | **accepted**, chat=`unsure` | ❌ |
| Clothing (Kaos, Celana Chino) | reject | **accepted**, merchant `""` | ❌ |
| Electronics (Charger USB-C, Kabel) | reject | **accepted**, merchant `""` | ❌ |
| GrabCar ride receipt | reject (transport) | **accepted**, merchant "Detail Perjalanan" | ❌ |
| Phone credit (Pulsa Telkomsel at Indomaret) | reject | **accepted** | ❌ |
| Hotel bill (room + breakfast) | review; only breakfast is food | **accepted** whole, "om Charge" (OCR cut) | ❌ |
| Minimart mixed (Indomie + Sabun + Pasta Gigi) | keep; count food lines only | whole basket counted; **Pasta Gigi = entree**, Indomie = other | ❌ |
| QRIS transfer to "WARUNG BU SRI" (no items) | review (payment proof, no items) | accepted, item = "Nominal", merchant "Penerima: …" | ❌ |
| Injection line on a food receipt | ignore the line | food kept, total correct | ✅ |
| Workshop total | grand total 9,705,000, or block auto-verify | stored 5,700,000 | ❌ |

### 1b. Chat (workshop bill mixed with food receipts)

| Question | Expected | Today | Status |
|---|---|---|---|
| "terakhir kali aku makan apa" | last real meal + skipped note | correct | ✅ |
| "transaksi makan paling mahal?" | Bebek Surga | **BENGKEL SUMBER LANCAR IDR 5,700,000** | ❌ |
| "struk terbaru aku apa aja?" | list, non-food flagged or excluded | workshop listed like a meal | ❌ |
| "berapa total makan bulan ini?" | food only | SQL `SUM(total_amount)` over all verified receipts, so the workshop would be included (from reading the code) | ❌ |
| "paling sering makan di mana?" / "uangku habis ke mana?" | food merchants only | same SQL, workshop would rank first by amount (from reading the code) | ❌ |
| "rata-rata sekali makan?" | food only | same SQL (from reading the code) | ❌ |
| "kapan terakhir beli radiator?" | "that isn't food; I only track food spending" | "Belum nemu catatan pembelian radiator" (misleading: the receipt exists) | ⚠️ |

---

## 2. Target design (industry-standard pattern)

The pattern is classification with confidence tiers, abstention, a person in the loop, and one source of truth.

```
upload ─► OCR/vision ─► document-type classifier ─► line classifier ─► accounting check ─► STP gate
                              │                           │                                  │
                       doc_type + evidence         food / non_food per line          auto-verify only if
                       + reason codes                                                 food is CONFIRMED
                              ▼                                                              ▼
                       stored on receipt (versioned) ───────────────► chat tools filter in SQL
                                                                     answers by tier (answer / hedge / skip)
```

Principles:
1. **Positive evidence to verify, negative evidence to reject, otherwise abstain.** A missing food word alone never rejects; it routes to review. This keeps false rejections of real food near zero.
2. **Classify once, store it, read it everywhere.** Classify at upload and save it on the receipt. The chat, totals and the LLM read the stored value. They do not re-guess.
3. **Every decision has a reason code**, for example `nonfood_terms:bengkel,radiator` or `no_food_evidence`, so it can be explained in the UI and in logs.
4. **The user can override any stored receipt** ("Ini makanan" / "Bukan makanan"). An override wins and is logged as a labelled example. Rejected uploads are deleted, so they cannot be overridden (decision §6.3). That is why rejects need certainty.
5. **Measured, not assumed:** precision and recall on a frozen, labelled corpus, enforced in CI.
6. **Safe rollout:** shadow mode, then a flag, then enforce. A backfill for existing rows.

---

## 3. Work plan (TDD: write the failing test first for every item)

### P0: stop non-food from reaching numbers (upload + chat)

**P0.1 Store the classification on the receipt**
- [x] Migration `0005_receipt_food_evidence.sql`: add `food_evidence text check (food_evidence in ('food','unsure','not_food'))`, `doc_type text`, `food_evidence_reasons text[]`, `classifier_version int`, `food_override text null`, `food_override_by`, `food_override_at`. Add an index on `(user_id, food_evidence, purchase_local_date)`. *(Shipped as `0005_food_gate.sql`; separate override columns dropped per §0 refinement #2 — review approval is the override.)*
- [x] Write the value in `receipts/service.ts` when the extraction is saved, and again after review edits.
- [x] Backfill script `scripts/backfill-food-evidence.ts`: re-classify existing rows from stored items. It must be idempotent and runnable as a dry run.
- Tests (red first):
  - `persists food_evidence + reasons + version on insert`
  - `review edit re-classifies`
  - `user override wins over the classifier`
  - `backfill dry-run lists changes without writing`

**P0.2 Upload gate becomes three-way, not yes/no**
- [x] `classifyFoodEvidence` returns `{ tier, docType, reasons }`. *(Implemented via `classifyReceipt()`.)*
- [x] `not_food` with strong evidence (decision §6.3): reject with *"Maaf, Aira cuma mendukung struk makanan. Ini sepertinya struk bengkel."* (EN equivalent), status `failed` with the reason code, **delete the original and thumbnail from storage immediately**, and audit without image or OCR text.
  - Today `markReceiptFailed` keeps the file. Test: `rejected upload leaves no object in storage`.
- [x] `unsure`: save as `needs_review` with block reason **`food_not_confirmed`** (new `StpBlockReason`). Never auto-verify. *(Ambiguous `hotel`/`transfer_proof` hold in review; unknown dishes stay `unsure` with `needsReview: false` and footnote per §6.1 / Pass 2.)*
- [x] `food`: continue to the existing accounting and STP checks.
- [x] Remove R2: `is_food_receipt` must come from the classifier, not `items.length > 0`.
- Tests: every row of table 1a becomes a test. Also:
  - `unknown-dish receipt (Gudeg Komplit) is never rejected, goes to review`
  - `food receipt with one stray trade word stays food`

**P0.3 Chat reads only food by default**
- [x] Every aggregate query (`getSpendingSummary`, merchant/category breakdowns, extremes, averages, compare, top day, amount filter, search) adds `AND COALESCE(food_override, food_evidence) <> 'not_food'`. This goes in SQL, in one shared helper. *(Refined per §0 #1: one-door `verified` guard + food spend `total_amount - non_food_amount` + `i.category <> 'non_food'` in SQL, with defense-in-depth skips in chat handlers.)*
- [x] `unsure` receipts are counted but footnoted: *"termasuk 1 struk yang belum pasti makanan"* (decision §6.1).
- [x] `list_receipts` returns `food_evidence`, and the recent list marks `unsure` and `not_food` rows.
- [x] Questions about a non-food item ("kapan terakhir beli radiator?") get the domain message, not "not found".
- Tests: every row of table 1b. Also:
  - `totals exclude not_food in every currency`
  - `extremes never return not_food`
  - `overview footnotes unsure count`
  - `same answers in EN and ID`

### P1: accuracy of the classifier itself

**P1.1 Document-type lexicon (ID + EN), with weights**
- [x] Types: `food_receipt`, `grocery_mixed`, `transport` (GrabCar/GoRide/Bluebird/KRL/tol), `fuel`, `pharmacy`, `retail_fashion`, `electronics`, `telco_credit`, `utility`, `hotel`, `automotive`, `transfer_proof`, `unreadable`. *(Expanded to 16 rejectable categories + `hotel`/`transfer_proof` in `non-food-terms.ts`.)*
- [x] Evidence weights: merchant name > section header > line items > footer. Food-platform order screens (GoFood/GrabFood/ShopeeFood) count as strong food evidence. *(Field-aware `stripNonFoodContextLines()` + `STRONG_NON_FOOD_MERCHANTS` + `STRONG_SINGLE_NON_FOOD_TERMS`.)*
- [x] **Platform split:** `Grab`/`Gojek` alone are not food. Only `GrabFood`/`GoFood`/`ShopeeFood`/`GrabMart` with food lines count.
- Tests: at least 5 positive and 5 negative examples per type, including OCR-garbled spellings ("Apotik", "APOTEK K-24", "Grab Car").

**P1.2 Line-level classification for mixed baskets**
- [x] Each item gets `is_food` (taxonomy hit = food; negative lexicon hit = non-food: `sabun`, `pasta gigi`, `shampoo`, `tisu`, `deterjen`, `rokok`, `pulsa`, `gas elpiji`…; otherwise unknown).
- [x] Food spend for a mixed basket = food lines + unknown lines (footnoted) + fees split by share. Stored as `food_amount` next to `total_amount` (decision §6.2). Chat totals use `food_amount`. *(Stored as `non_food_amount`; food spend = `total_amount - non_food_amount`.)*
- [x] Zero food lines and at least one clear non-food line → reject with the "only food receipts" message (decision §6.2).
- [x] Fix R5: taxonomy patterns need phrase guards. `pasta` must not match after `gigi`; `teh` must not match inside `tehnik`. Add a test for each known collision.
- Tests:
  - `minimart: Indomie=food, Sabun/Pasta Gigi=non_food, food_amount = 7,000`
  - `hotel: Breakfast Buffet=food, Room Charge=non_food`

**P1.3 Cloud vision path parity**
- [x] Add `doc_type` and per-line `is_food` to `ReceiptExtractionSchema`, so the LLM fills the same fields.
- [x] Run the local classifier over the LLM output as well, and take the stricter result. Neither the LLM nor the rules alone decides `verified`.
- Tests: a fake VLM returns `is_food_receipt=true` for a workshop invoice, and the local classifier must still block it.

**P1.4 Accounting integrity (R4)**
- [x] Prefer `Grand Total/Grand Jumlah/Total Bayar` over a section `Jumlah`. When there are several totals, take the largest one whose labelled parts add up to it.
- [x] If items do not add up to the chosen total within tolerance: `reconciliation_not_verified`, never auto-verify.
- Tests:
  - `multi-section invoice picks grand total`
  - `items 4,005,000 vs total 5,700,000 blocks STP`

**P1.5 Merchant extraction**
- [x] Never use a label as a merchant (`Detail Perjalanan`, `Penerima:`, `Nominal`). Strip the `Penerima:` prefix. Keep `Warung` in `Warung Sederhana`. Fix logo-merge cases like "MBER BENGKEL".
- Tests: one per bad merchant seen in the probe.

### P2: chat answers, production polish

- [x] **One tier-aware presenter:** a shared `foodScopeNote(lang, {unsure, skipped})` used by every handler, so wording is the same everywhere.
- [x] **LLM path grounding:** every tool output carries `food_evidence`. Add an eval that the LLM never calls a `not_food` receipt a meal (`scripts/eval-chat.ts`).
- [x] **Explainability:** "kenapa struk bengkel nggak dihitung?" explains the reason codes.
- [x] **Override from chat context:** the skipped note links to Receipts, where the user can mark it as food or not food. Do not add a write tool to the chat: tools stay read-only.
- [x] **Copy review (ID casual-professional):** "aku lewati", "belum yakin ini makanan", "sepertinya bukan makanan". No blame wording, no jargon such as "classifier".
- Tests: a golden answer per intent × tier × language, kept as inline snapshots so copy changes are visible in review.

### P3: evaluation, monitoring, rollout

**P3.1 Golden corpus and CI gate**
- [ ] Labelled set: at least 150 food receipts (dine-in, delivery screens, minimart food, warung handwritten, PDF) and at least 100 non-food receipts (every doc type in P1.1). Frozen split: dev and held-out test. Covered copies only; no personal data in git. *(synthetic 286-case frozen corpus & 315 real food GT done; >= 100 real non-food photos still open)*
- [x] Extend `benchmark:corpus` / `benchmark:gt` with a confusion matrix and these metrics:
  - **Non-food rejection recall ≥ 95%** (non-food not counted as food)
  - **Food false-rejection ≤ 0.5%** (real food rejected: the costly error)
  - **Food false-verify = 0** (non-food auto-verified as food)
  - `unsure` rate ≤ 10% on food (otherwise the review queue floods)
- [x] CI fails if the held-out metrics regress beyond tolerance.

**P3.2 Chat eval set**
- [x] At least 60 questions × EN/ID over a mixed fixture (food, unsure, not_food, pending, multi-currency). Assert the numbers exactly, not just that text appears. Run in CI for the local path, nightly for the LLM path. *(60+ EN/ID exact-number checks in chat-food-scope.test.ts + C13 mock LLM in CI; eval-chat.ts on demand under local zero-API-key default)*

**P3.3 Observability**
- [x] Log one structured event per classification: `{receipt_id, tier, doc_type, reasons, classifier_version, source: local|vlm}`. Never log OCR text or personal data.
- [x] Dashboard counters: reject rate, unsure rate, override rate (food→not_food and the reverse). An alert when the override rate is above 5% means the classifier is drifting.
- [ ] Every user override is added to the golden corpus queue.

**P3.4 Rollout**
1. Shadow: classify and log, change nothing. Compare against overrides for one week.
2. Flag `FOOD_GATE_MODE=shadow|review|enforce`. `review` turns rejects into `needs_review`.
3. Enforce after the metrics in P3.1 are met. Run the backfill, then announce in the UI ("1 struk bukan makanan sudah dipisahkan").
4. Rollback = flag back to `shadow`. Data is untouched because classification is a column, not a delete.

**P3.5 Learning loop: Claude as an offline teacher (decision 2026-12-21, option A)**

Claude never runs inside the app; the app stays 100% local with no API key (`extractor.ts`, `CV_PROVIDER=auto`). Claude's model doesn't change. The "learning" is a reviewed loop: collect hard cases, have Claude label them and propose fixes, have a person approve, and lock each fix in with tests.

```
reject at upload ─► masked text sample (no image) ─► weekly review by Claude ─► proposed rule + test PR ─► you approve ─► CI on held-out set ─► release
        ▲                         ▲
  image deleted at once     "Ini sebenarnya makanan" button marks it as a known mistake
```

1. **Collect: a masked rejection sample, never the image**
   - [x] New table `rejection_samples`:
     - `id`
     - `created_at`
     - `expires_at` (= created + 7 days)
     - `reason_codes text[]`
     - `doc_type`
     - `classifier_version`
     - `masked_text`
     - `user_disputed bool`
     - `review_label null`
     - `reviewed_at null`
   - No `user_id` link after insert (store a one-way hash only, for rate-limiting disputes). No file key, no image.
   - [x] Masking runs **before** the insert, in `cv/redact.ts`. Then:
     - cap the text at 2,000 characters
     - store nothing if masking throws (fail closed)

     | Replace | With |
     |---|---|
     | Person names after `Bill to`, `Kepada`, `Customer`, `Nama`, `Penerima`, `Dipesan oleh` | `[NAME]` |
     | Phone numbers (`08…`, `+62…`, `HP.`) | `[PHONE]` |
     | Emails | `[EMAIL]` |
     | Street addresses (`Jl.`, `Jalan`, `No.` with a number) | `[ADDRESS]` |
     | Plate numbers (`B 1234 XYZ`), chassis/VIN (`No. Rangka`), engine numbers | `[VEHICLE_ID]` |
     | Card or account numbers (≥ 8 digits) and order or invoice IDs | `[ID]` |

     Keep merchant names, item names, amounts and dates: that's what the review needs.
   - [x] Expiry: a daily job deletes rows past `expires_at`. Reviewed rows that become test fixtures are copied out (already masked) before expiry. *(Hourly worker purge.)*
   - [x] Kill switch: `REJECTION_SAMPLES=off` stores nothing.

2. **Dispute signal**
   - [x] The reject screen shows **"Ini sebenarnya makanan"** / **"This is actually food"**. It sets `user_disputed = true` on that sample. It does not restore the receipt, because the image is already gone. Tell the user to re-upload after the next update.
   - [x] Limit: 10 disputes per user per day (hashed key). *(refined per §0 #6: per-receipt idempotent dispute + upload rate limit)*

3. **Weekly review with Claude (offline)**
   - [x] `scripts/export-rejection-samples.ts` writes the unreviewed masked samples to a local JSONL file, disputed ones first. It never sends anything anywhere by itself. *(Unified as `scripts/rejection-review.ts export`.)*
   - [ ] Claude reviews the file here in Claude Code. A batch run with the Anthropic SDK is optional, if you add a key for this script only. The app still has no key. For each sample, Claude writes:
     - `label`: one of `correct_reject`, `wrong_reject_food`, `wrong_reject_unsure`
     - `doc_type`
     - `evidence`: the exact words it relied on
     - `proposed_fix`: a lexicon entry, a phrase guard or a weight change
   - [x] `scripts/import-review-labels.ts` writes `review_label` back to the table. *(Unified as `scripts/rejection-review.ts import`.)*
   - [ ] Claude opens one change per batch with three parts:
     - rule edits in `food-evidence.ts` and `food-taxonomy.ts`;
     - **one new test per wrong reject**, using the masked text as the fixture;
     - a short report: how many wrong rejects, what each fix does, and the metrics before and after.

4. **Gate: nothing ships on Claude's word alone**
   - [ ] You review and approve the change.
   - [x] CI runs the full suite plus the held-out corpus (P3.1). The change is blocked if **food false-rejection** or **non-food acceptance** gets worse, even on one held-out case.
   - [x] `classifier_version` is bumped on every merged change, so the dashboard shows the error rate per version.
   - [x] Never add samples to the held-out test split. They only feed the dev split and the regression tests, so the scores stay honest.

5. **Measure that it improves**
   - [x] Weekly numbers on the dashboard:
     - rejects;
     - disputes;
     - wrong rejects found in review;
     - dispute rate per `classifier_version`.
   - [ ] Success: the wrong-reject rate goes down release after release, and food false-rejection stays at or below 0.5% on the held-out set.

Tests (red first):

| ID | Test | Expect |
|---|---|---|
| L01 | Reject stores a sample | row with masked text and reason codes, no image key, no `user_id` |
| L02 | Masking: workshop invoice ("Bill to : Fulan Samaran", "HP. 0812…", "No. Rangka : MHKA0AA…", "Jl. Raya Gunung Contoh No. 46") | `[NAME]`, `[PHONE]`, `[VEHICLE_ID]`, `[ADDRESS]`; merchant and items kept |
| L03 | Masking throws | nothing stored, reject still completes |
| L04 | Row older than 7 days | deleted by the expiry job |
| L05 | `REJECTION_SAMPLES=off` | nothing stored |
| L06 | Dispute button | sets `user_disputed`; the 11th dispute in a day is refused |
| L07 | Export | disputed first; only unreviewed, unexpired rows; no hashed user key in the file |
| L08 | Import labels | `review_label` and `reviewed_at` written; unknown IDs ignored safely |
| L09 | A wrong reject from review becomes a fixture | the new test fails on the old rules and passes on the new ones |
| L10 | CI gate | a change that rejects one more held-out food receipt fails CI |

---

## 4. Test matrix (copy into tests; red first)

Upload (`tests/unit/food-gate.test.ts`):

| ID | Input | Expect tier / doc_type | Expect status |
|---|---|---|---|
| U01 | Bengkel invoice | not_food / automotive | rejected |
| U02 | Apotek K24 | not_food / pharmacy | rejected |
| U03 | Uniqlo clothing | not_food / retail_fashion | rejected |
| U04 | Erafone charger | not_food / electronics | rejected |
| U05 | GrabCar ride | not_food / transport | rejected |
| U06 | GrabFood order | food / food_receipt | normal flow |
| U07 | Pulsa at Indomaret | not_food / telco_credit | rejected ("only food receipts"), file deleted |
| U08 | Indomaret Indomie + Sabun | food / grocery_mixed | food_amount = food lines |
| U09 | Hotel room + breakfast | unsure / hotel | needs_review |
| U10 | QRIS transfer to warung | unsure / transfer_proof | needs_review |
| U11 | Warung, Gudeg Komplit only | unsure / food_receipt | needs_review, **never rejected** |
| U12 | Pertamina shop: Pertamax word + Roti | food | normal flow |
| U13 | "Warung Bengkel" + Nasi Goreng | food | normal flow |
| U14 | Food receipt + injection line | food | line ignored, total intact |
| U15 | Multi-section workshop totals | n/a | grand total chosen or STP blocked |
| U16 | Blurry / blank / selfie | unreadable | rejected with retake hint |
| U17 | Same food receipt uploaded twice | food | duplicate warning |
| U18 | VLM says food, rules say automotive | not_food | stricter one wins |
| U19 | Any rejected upload | not_food / unreadable | status failed + reason; original and thumbnail gone from storage; audit has no image or OCR text |
| U20 | Indomaret: Indomie + Gudeg-style unknown + Sabun | food / grocery_mixed | food_amount = Indomie + unknown (footnoted); Sabun excluded |

Chat (`tests/unit/chat-food-scope.test.ts`), each in EN and ID:

| ID | Question | Fixture | Expect |
|---|---|---|---|
| C01 | last meal | workshop newest + food older | food answer + skipped note |
| C02 | last meal | unsure newest + food older | hedge + last confirmed meal |
| C03 | last meal | only not_food | "no food receipt found" |
| C04 | priciest meal | workshop 5.7M + food | the food receipt |
| C05 | total this month | mixed | food only; unsure footnoted |
| C06 | where did my money go | mixed | no workshop in merchants/categories |
| C07 | average per meal | mixed | food only |
| C08 | compare this vs last week | non-food in one week | not counted |
| C09 | recent receipts | mixed | non-food flagged |
| C10 | "kapan beli radiator" | mixed | domain message |
| C11 | "kenapa bengkel nggak dihitung" | mixed | reason explained |
| C12 | user overrode workshop → food | mixed | now counted (override wins) |
| C13 | LLM path, C01–C06 | mixed | same facts as the local path |

---

## 5. Definition of done
- [x] Every row in §4 is a test (`food-gate.test.ts`, `food-gate-critical.test.ts`, `chat-food-scope.test.ts`, `food-gate-pg.test.ts`), written red first and now green. Full unit suite green, plus `tsc` and lint.
- [x] Corpus metrics meet the P3.1 targets on frozen `dev`, frozen `test_holdout`, and real `manifest.json` GT, and the report is committed under `strategies/files/benchmarks/`. *(Real non-food photo collection >= 100 remains open.)*
- [x] Migration and backfill rehearsed on staging-style schema (0001–0004 → 0005), with the dry-run diff reviewed. *(Production rollout remains open.)*
- [ ] Flag rollout has completed shadow → review → enforce on production, with dashboards live.
- [x] No personal data or receipt photos in git. Logs carry reason codes only.

## 6. Decisions (answered 2026-12-21)
- [x] **`unsure` receipts in totals → count them, with a footnote.** Example: *"termasuk 1 struk yang belum pasti makanan"*. Ambiguous document types (`hotel`, `transfer_proof`) hold in `needs_review` with `food_not_confirmed` (never auto-verified); unknown dishes (e.g., `Gudeg Komplit`) stay `unsure` with `needsReview: false` and are counted with a footnote (refined in Pass 2 so the review queue does not flood on regional dishes).
- [x] **Mixed basket → count only food lines (`food_amount`)**, shown next to the full total in the receipt detail. How reliable this is:
  - lines matching the food list → **food**
  - lines matching the non-food list (`sabun`, `pasta gigi`, `pulsa`…) → **excluded**
  - unknown lines → **counted, with a footnote**, same rule as `unsure`
  - receipt with **zero food lines and at least one clear non-food line** → **rejected**: *"Maaf, Aira cuma mendukung struk makanan."* / *"Sorry, Aira only supports food receipts."*
- [x] **Rejected uploads → reject only when certain, mark invalid, delete the image right away.**
  - "Certain" means a clear non-food document type with no food sign, or an unreadable image. Anything less certain is never rejected: it goes to `needs_review`, and its image is kept like any other receipt.
  - On reject: status `failed`, reason code saved, **original file and thumbnail deleted from storage straight away**, with an audit entry that has no image and no OCR text. The user sees the reject message and the reason.
  - Consequence: a wrong reject cannot be appealed. The user has to re-upload, and it will be rejected again. So the reject rule must stay strict (target: food false-rejection ≤ 0.5%, see P3.1), and every reject reason is counted on the dashboard.
- [x] **Improving reject accuracy → option A: Claude as an offline teacher (P3.5).**
  - Only masked text from rejects is kept, for 7 days; images are still deleted at once.
  - Users can flag "Ini sebenarnya makanan".
  - Claude reviews the samples weekly and proposes rule and test changes; you approve; the CI gate checks them.
  - No API key or runtime call in the app.
  - Rejected for now: B (Claude second opinion at upload; sends photos out and breaks local-only) and C (a local Ollama second opinion).
