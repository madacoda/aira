# ADR 0008: Three-Way Food Gate (`v3`) and Offline Reviewed Learning Loop

- **Status:** Accepted
- **Date:** 2026-12-21

## Context
A car workshop invoice (`BENGKEL SUMBER LANCAR`: bumper, radiator, panel work) was uploaded and accepted as a food receipt, causing *"terakhir kali aku makan apa"* to answer with car parts. Root-cause analysis (`strategies/tasks/todo-ai-optimization.md`) found:
1. Upload acceptance checked generic receipt words (`total`, `qty`, `pajak`, `tunai`).
2. `is_food_receipt = items.length > 0` treated any extracted line as food.
3. Chat aggregates summed every `verified` receipt without checking food status.
4. Multi-section invoices selected a section subtotal instead of the grand total.
5. Single-word food taxonomy matching turned `"Pasta Gigi"` (toothpaste) into `entree`.

A second-pass audit (`v2 -> v3`) also uncovered flat-text bypasses where food-like words inside street addresses (`Jl. Raya Kebon Jeruk`), ride pickup/dropoff lines (`Penjemputan: Cafe Kopi Kenangan`), retail colors/scents (`Kaos Polos Coklat`, `Sabun Sunlight Jeruk Nipis`), medical/office homonyms (`Foto Kopi A4`, `Rontgen Dada`, `Poli Paru`, `Pasta Thermal`, `Tea Tree Oil`), and bare `"menu"` (`Menu Service Berkala`) flipped non-food bills to `food`, plus an 18.9% `unsure` rate across real `manifest.json` food receipts.

## Decision
1. **Guard the one door to `verified` with a three-way field-aware classifier (`src/lib/cv/food-evidence.ts`, `v3`)**:
   - `food` (including `grocery_mixed`): positive food evidence from items, merchant/platform, or sanitized non-context lines. Known non-food lines get category `non_food` and are excluded via `non_food_amount` (fees/discounts split proportionally).
   - `unsure`:
     - Ambiguous document types (`hotel`, `transfer_proof`) hold for human review (`needsReview: true`, block reason `food_not_confirmed`) inside `classifyReceipt()`. Note: on `parseReceiptOcrText()`, bills without extractable item lines (1/7 synthetic `hotel` and 5/7 synthetic `transfer_proof`) fail as unreadable instead (keeping their image for retry, never counted as spend).
     - Unknown dishes (e.g., `Gudeg Komplit`) are never rejected; they stay `unsure` with `needsReview: false`, are counted, and carry an explicit footnote in chat totals and lists.
   - `not_food`: rejected only with high certainty (all items non-food, explicit VLM non-food `doc_type` without lexical food items or food merchant, `>= 2` distinct trade words, strong single unambiguous phrase, or unambiguous non-food merchant with empty items or non-food line evidence — avoiding café tropes like `"Bengkel Perut" + "Gudeg Komplit"`). Original image and thumbnail are deleted immediately; retry is refused. Unreadable receipts (no parser receipt found, no non-food signal) keep their image so retry still works.
2. **Preserve zero-API-key local operation via an offline teacher learning loop (P3.5)**:
   - On content reject, store only PII-masked OCR text (`src/lib/cv/redact.ts`, fail-closed, max 2,000 chars) in `rejection_samples` with a 7-day TTL. Never store rejected images.
   - Users can flag *"This is actually food"* (`POST /api/receipts/[id]/dispute`).
   - Weekly review runs offline (`scripts/rejection-review.ts export|import` + optional `scripts/gemini-food-gate-harness.ts --gemini-review`). Every rule edit requires a regression fixture, a `FOOD_CLASSIFIER_VERSION` bump, human approval, and passing CI gates (`food_false_reject <= 0.5%`, `non_food_counted = 0`, `non_food_kept_out >= 95%`, `food_review_rate <= 10%`).
3. **Rollout & observability**:
   - Guarded by `FOOD_GATE_MODE=shadow|review|enforce` (default `enforce`) and `REJECTION_SAMPLES=on|off` (default `on`).
   - Structured `food_gate.decision` and `food_gate.rejected` logs carry reason codes only (never OCR text or PII).
   - Dashboard counters per `classifier_version` live on `/activity` (`GET /api/insights/food-gate`).

## Consequences
- **Positive:** Non-food bills cannot silently contaminate totals, rankings, or chat answers; real food false-reject rate stays at `0.00%` on both the synthetic frozen corpus (`n=160` food / `n=126` non-food) and real `manifest.json` GT (`n=315` food / `n=2` stationery from the same vendor); real food `unsure` rate dropped from `18.9%` (inline `v2` audit) to `1.27%`; zero runtime cloud API keys are added.
- **Negative / Trade-off:** A wrong content reject deletes the image and requires re-upload after a rule fix, which is why reject precision is strictly gated and disputes/wrong rejects are tracked per classifier version.
- **Honest gaps:** The frozen corpus is synthetic text (not a blind photo holdout), and real `manifest.json` non-food coverage is `n=2` (same stationery vendor). Collecting `>= 100` real-world non-food photos for a held-out non-food image benchmark remains open.
