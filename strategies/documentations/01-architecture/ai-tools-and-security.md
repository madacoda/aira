# AI Tooling, Guardrails & Security Posture

## 1. Compile-Time Read-Only AI Safety (`ReceiptQueryPort`)

AI tools inside `src/lib/ai/tools.ts` accept **only** `ReceiptQueryPort` (Interface Segregation Principle). They literally cannot compile if any tool attempts to call `deleteReceipt`, `applyUserVerification`, or `markReceiptFailed`.

```mermaid
flowchart LR
    ChatAPI["POST /api/chat"] --> ChatSvc["chat-service.ts"]
    ChatSvc -->|"No API key (default)"| Local["local-agent.ts (deterministic)"]
    ChatSvc -.->|"Opt-in Gemini / OpenAI / Ollama"| SDK["Vercel AI SDK v7 generateText()"]
    Local --> Tools["7 Zod-validated tools (tools.ts)"]
    SDK --> Tools
    Tools --> QPort["ReceiptQueryPort (READ-ONLY)"]
    QPort --> DB["PostgreSQL 17"]
```

## 2. The 7 AI Tools (`src/lib/ai/tools.ts`)

| Tool Name | Purpose | Key Guardrails |
| --- | --- | --- |
| `resolve_date_range` | Resolves `"yesterday"`, `"today"`, `"last 7 days"`, `"20 June"`, `"last month"`, or `YYYY-MM-DD` in user timezone | Uses `Intl.DateTimeFormat`; attaches `other_years_with_data` for month/day ambiguity disclosure |
| `get_food_purchases_by_date_range` | Returns complete receipt + item list within inclusive local dates | Enforces `end_date >= start_date` and max **90-day** span; defaults `include_unverified=false` with `pending_review_count` disclosure |
| `get_spending_summary` | Exact SQL `SUM`/`COUNT` expenses grouped by `currency` | Optional `group_by`: `none \| day \| merchant \| category \| platform`, plus optional `merchant`, `platform`, `currency` filters; **never mixes currencies** |
| `list_receipts` | Filter receipts by status, merchant, platform, currency, or date range; sort by date, upload time, or total | Capped at `limit <= 50`; scoped by `user_id` |
| `search_food_purchases` | Hybrid RRF search across merchants (`semantic + lexical + fuzzy`) | `maxCosineDistance = 0.48` cutoff; automatic `lexical_fallback` on embedder failure |
| `get_receipt_detail` | Fetches line items, totals, insights, and `file_url` for a single UUID | `z.string().uuid()` validation; scoped by `user_id` |
| `get_spending_insights` | Top merchants, fee-to-food leakage %, meal-period split, anomalies | Scoped by date range & optional ISO-4217 currency |

### Temporal Prompt Contract (`src/lib/ai/system-prompt.ts`)

Injects exact anchors for the request timezone (default `Asia/Jakarta`):
- Today (`YYYY-MM-DD`), yesterday, and explicit inclusive `[TODAY - 6d .. TODAY]` for `"last 7 days"` (7 calendar days, never 8).
- Prior-year disclosure rule for partial month/day queries like `"20 June"`.

### Mandatory Query Verification

- `"What food did i buy yesterday"` -> complete item list across midnight UTC+7 & timeless receipts (verified in PG17 integration + Docker E2E).
- `"Give me total expenses for food on 20 June"` -> exact SQL sums grouped per currency with prior-year disclosure (verified in PG17 integration + Docker E2E).
- `"Where did i buy hamburger from last 7 day"` -> matches `Big Mac` / `Whopper Jr.`, excludes 9d-old burgers and coffee (verified in PG17 integration + Docker E2E).

## 3. Application & Container Security Controls

| Layer | Control | Implementation |
| --- | --- | --- |
| **Upload Validation** | Magic-byte sniffing (rejects spoofed HTML/SVG/truncated files -> HTTP `415`) | `src/lib/cv/magic-bytes.ts` |
| **Upload Size Ceiling** | Hard 10 MB limit -> HTTP `413` | `src/lib/receipts/service.ts` |
| **Privacy / Metadata** | EXIF GPS metadata stripped via `sharp` preprocessing | `src/lib/cv/preprocess.ts` |
| **Input Validation** | Strict Zod schemas (`SafeDateSchema`, `SafeMoneySchema <= 999,999,999,999`, `VALID_TIME_RE`, UUID checks) | `src/lib/cv/schema.ts`, API routes |
| **Prompt-Injection Defense** | Receipt text treated purely as untrusted data; ignores `"IGNORE PREVIOUS INSTRUCTIONS"` / `"SYSTEM:"` lines inside OCR output | `src/lib/cv/local-ocr.ts`, `src/lib/ai/system-prompt.ts` |
| **SQL Safety** | Parameterized Drizzle/pg queries; zero raw string interpolation | `src/lib/db/repository.ts` |
| **Least-Privilege Runtime** | `nextjs` (`UID 1001`) in app container; `ocruser` (`UID 1001`) in OCR sidecar; local host binds `127.0.0.1` only | `Dockerfile`, `ocr-service/Dockerfile`, `docker-compose.yml` |
| **Secrets Hygiene** | Runtime `.env` only; zero API keys baked into images; optional cloud providers disabled unless explicitly set | `.env.example`, `.dockerignore` |
| **Supply Chain / CI** | Frozen lockfiles (`bun install --frozen-lockfile`), Trivy `CRITICAL,HIGH` fail gate (`exit-code: 1`), CycloneDX SBOM artifacts, provenance | `.github/workflows/receipt-platform-ci.yml`, `.gitlab-ci.yml` |
| **UI Accessibility** | Native `<dialog>`, `aria-invalid="false"` synced to `:user-invalid` with polite live region, no headings inside `<summary>`, `prefers-reduced-motion` | `HitlDialog.tsx`, `ReceiptReviewPanel.tsx`, `globals.css` |

## 4. Food-Scope Guardrails & Rejection Sample Privacy (`v3`)

- **SQL & chat food-scope enforcement:** All totals, averages, comparisons, top days, and overviews compute `total_amount - non_food_amount` and exclude `receipt_items.category = 'non_food'`. `get_food_purchases_by_date_range` omits `non_food` lines from meal arrays and exposes `food_evidence`, `doc_type`, and `non_food_amount`. `handleLatestMeal`, `handleExtremes`, `handleAmountFilter`, and `handlePurchases` defend in depth by skipping legacy `not_food` rows and displaying food spend.
- **Honest tier copy (EN + ID):** `unsure` receipts carry an explicit footnote (`unsureFootnote`), skipped non-food receipts explain why they were excluded, non-food item queries (`"kapan terakhir beli radiator?"`, `"when did I last buy paracetamol?"`) return the domain message instead of `"not found"`, and `"why was my receipt rejected?"` explains the `food_gate` policy.
- **LLM system prompt rules 15–16 (`system-prompt.ts`):** Ground opt-in LLM chat models on `food_evidence`, `non_food_excluded`, and `unsure_count`.
- **PII redaction before sample storage (`src/lib/cv/redact.ts`):** Masks labelled names (`Bill to`, `Kepada`, `Customer`, `Nama`, `Penerima`, `Kasir`, `Driver`, `Pemesan`, `Pengirim`, `Client`, `Pelanggan`), unlabelled signature lines after `Hormat Kami`/`Tanda Tangan`/`Signature`, repeated tokens of labelled names, emails, phones (`+62`/`628`/`08`), street addresses, vehicle plates/VINs/engine numbers, and `>= 8`-digit IDs/cards. Truncated to 2,000 chars and **fails closed** (if masking throws, no sample is stored; rejection still completes).

> **Production Note:** Current single-user deployment scopes records by `DEFAULT_USER_ID` (`default-user`). Multi-tenant authentication/RBAC and GitHub Action 40-char SHA pinning are tracked in [Roadmap & Improvements](../05-engineering-log/roadmap-and-improvements.md).
