# Database Schema, Temporal Model & Hybrid Search

> **Core Decision:** PostgreSQL `17` (`pgvector/pgvector:pg17`) serves as the single unified store for relational accounting, immutable audit JSONB, durable async job queueing, full-text + trigram search, and 768-dimensional HNSW vector search — zero Redis and zero separate vector DB.

## 1. Entity-Relationship Diagram (`0001_init.sql`)

```mermaid
erDiagram
    RECEIPTS ||--o{ RECEIPT_ITEMS : "has (CASCADE)"
    RECEIPTS ||--o| RECEIPT_INSIGHTS : "summarizes (CASCADE)"
    RECEIPTS ||--o{ RECEIPT_JOBS : "queued via (CASCADE)"
    CHAT_SESSIONS ||--o{ CHAT_MESSAGES : "contains (CASCADE)"

    RECEIPTS {
        uuid id PK
        text user_id "default-user"
        text merchant_name
        text merchant_normalized "GIN pg_trgm"
        text platform "CHECK 8 platforms"
        date purchase_local_date
        time purchase_local_time "nullable"
        timestamptz purchased_at "nullable UTC"
        text receipt_timezone "default Asia/Jakarta"
        char_3 currency "ISO-4217"
        numeric_14_2 subtotal
        numeric_14_2 discount_amount
        numeric_14_2 delivery_fee
        numeric_14_2 service_fee
        numeric_14_2 tax_amount
        numeric_14_2 tip_amount
        numeric_14_2 total_amount
        char_64 file_sha256 "UNIQUE(user_id, file_sha256)"
        text status "pending|processing|needs_review|verified|failed"
        boolean arithmetic_verified
        boolean edited_by_user
        jsonb raw_extraction_json "immutable + _audit.review"
    }

    RECEIPT_ITEMS {
        uuid id PK
        uuid receipt_id FK
        text user_id
        date purchase_local_date
        text raw_name "verbatim printed text"
        text canonical_name
        text category "CHECK 9 categories"
        text_arr food_tags "bilingual EN+ID"
        numeric_10_3 quantity
        numeric_14_2 unit_price
        numeric_14_2 line_total
        text search_text "item-only, no merchant bleed"
        tsvector search_tsv "GENERATED simple || english"
        vector_768 embedding "HNSW vector_cosine_ops"
        text embedding_model
    }

    RECEIPT_INSIGHTS {
        uuid id PK
        uuid receipt_id FK "UNIQUE"
        text meal_period
        numeric_6_4 fee_to_food_ratio
        numeric_6_4 discount_savings_pct
        jsonb category_breakdown
        boolean is_spend_anomaly
        real anomaly_score
        text summary_text
    }

    RECEIPT_JOBS {
        uuid id PK
        uuid receipt_id FK
        text status "queued|running|succeeded|failed"
        int attempts
        int max_attempts "3"
        timestamptz next_run_at
        timestamptz locked_at
        text last_error
    }

    CHAT_SESSIONS {
        uuid id PK
        text user_id
        text title
    }

    CHAT_MESSAGES {
        uuid id PK
        uuid session_id FK
        text role "user|assistant|system|tool"
        text content
        jsonb tool_calls
    }
```

## 2. Financial & Provenance Invariants

- **Exact decimal money:** All amounts use `NUMERIC(14,2)` with `CHECK (>= 0)` — never IEEE-754 floating point in SQL.
- **Currency isolation:** Every spending query and dashboard KPI groups strictly by `currency` (`IDR` and `USD` are never summed together).
- **Idempotent duplicate protection:** `UNIQUE (user_id, file_sha256)` rejects exact duplicate uploads with HTTP `409` + `existing_receipt_id`.
- **Immutable AI audit trail:** `receipts.raw_extraction_json` preserves the original CV extraction and `_audit` metadata (`raw_ocr_text`, `mean_ocr_confidence`, `cleansing`, `reconciliation_issues`, `review`) verbatim even after human `PATCH` edits (`edited_by_user = true`).

## 3. Dual Temporal Model

Storing only UTC `TIMESTAMPTZ` breaks local receipt dates — e.g., an Indonesian purchase at `2026-12-19 00:30 WIB` (`Asia/Jakarta`, UTC+7) is `2026-12-18 17:30Z`.

- `purchase_local_date DATE NOT NULL` — canonical calendar date for `"yesterday"`, `"20 June"`, and `"last 7 days"` (`[TODAY - 6d .. TODAY]` inclusive).
- `purchase_local_time TIME` — nullable for receipts without printed timestamps.
- `purchased_at TIMESTAMPTZ` — computed UTC instant when time is present.
- `receipt_timezone TEXT` — defaults to `Asia/Jakarta`, sanitized via `Intl.DateTimeFormat`.

## 4. `pgvector 0.8` 3-Signal Hybrid RRF Search

Each item's `search_text` is built **strictly from item text** (`raw_name`, `canonical_name`, `food_tags`, `modifiers`) via `buildItemSearchText()` — **merchant names are excluded** so `"Fore Coffee"` or `"Burger King"` cannot bleed coffee/burger semantics onto `"Classic Milo"` or `"Mineral Water"`.

1. **Full-text lexical (`tsvector` GIN):** Stored generated column `to_tsvector('simple', search_text) || to_tsvector('english', search_text)` preserves exact Indonesian tokens while stemming English.
2. **Fuzzy typo tolerance (`pg_trgm` GIN):** Catches OCR typos like `"Nast Goreng"` matching `"nasi goreng"` and `"SATE KETUPAT"` variants.
3. **Dense semantic vector (`VECTOR(768)` HNSW cosine):**
   - Zero-API-key default embedder: `local-food-ontology-768-v3` (`src/lib/cv/embeddings.ts`) reserves dims `0..127` for 32 bilingual food concepts (`food-taxonomy.ts`) + deterministic hashed n-grams so `"hamburger"` clusters tightly with `"Big Mac"` and `"Whopper Jr."` while separating `"Iced Latte"`.
   - Distance gate: `HYBRID_MAX_COSINE_DIST=0.48` blocks unrelated dishes when a date range contains zero matching burgers.
   - Automatic degradation: If embedding generation throws (e.g., cloud 429), `searchFoodPurchases` degrades cleanly to `lexical_fallback`.
   - Switching embedding providers on an existing DB requires `bun run db:reindex-embeddings`.

## 5. Durable Async Job Queue (Zero Redis)

- `receipt_jobs` uses `FOR UPDATE SKIP LOCKED` with partial index `idx_jobs_poll ON receipt_jobs (status, next_run_at) WHERE status = 'queued'`.
- `MAX_CONCURRENT_CV_JOBS=2` bounds memory spikes inside the `512m` app container.
- Stale-lock recovery resets jobs whose `locked_at` exceeds the threshold back to `queued`.
- Failed jobs support exponential backoff up to `max_attempts = 3` and manual 1-click recovery via `POST /api/receipts/[id]/retry`.

## 6. Advisory-Locked Migrations (`scripts/migrate.ts`)

- Acquires a PostgreSQL advisory lock so concurrent container startups serialize cleanly.
- Stores SHA-256 checksums per migration file; **mutating an already-applied `.sql` file throws an explicit checksum-drift error** (verified by integration test).

## 7. Food Gate Schema (`0005_food_gate.sql`)

- **`receipts` columns:**
  - `food_evidence TEXT CHECK (food_evidence IN ('food','unsure','not_food'))`
  - `doc_type TEXT`
  - `food_evidence_reasons TEXT[] NOT NULL DEFAULT '{}'`
  - `classifier_version INT` (currently `3` in `food-evidence.ts`)
  - `non_food_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (non_food_amount >= 0)` — chat totals and rankings compute food spend as `total_amount - non_food_amount`, and overview fee shares scale by `FOOD_SHARE_SQL`.
- **`receipt_items.category`:** Expanded `CHECK` constraint adding `'non_food'` so item, category, top-dish, and hybrid search queries exclude non-food lines in one place (`AND i.category <> 'non_food'`).
- **Partial unique duplicate index:** `receipts_user_sha256_active_uniq ON receipts (user_id, file_sha256) WHERE status <> 'failed'` allows re-uploading a previously rejected file after a classifier rule fix.
- **`rejection_samples` table (P3.5 learning loop):** Stores PII-masked OCR text (`char_length(masked_text) <= 2000`), `doc_type`, `reason_codes`, `classifier_version`, `user_disputed`, `review_label`, and `expires_at` (`now() + INTERVAL '7 days'`). No images, no file keys, `receipt_id ON DELETE SET NULL`. Purged hourly by the background worker.

## 8. Resumable Chunked Parser Upload Sessions (`0006_parser_upload_sessions.sql`)

- **`parser_upload_sessions` table:** Persists resumable multi-chunk uploads (`status IN ('uploading','completing','completed','aborted','expired')`, `chunk_size_bytes`, `total_chunks`, `received_chunks INTEGER[]`, `file_fingerprint`, `result_upload_id`, `expires_at = now() + INTERVAL '24 hours'`).
- **Atomic quota reservation:** `pg_advisory_xact_lock(hashtext('aira_parser_quota'))` protects both committed `parser_uploads` and active non-expired `parser_upload_sessions` (`uploading` / `completing`) against exceeding `MAX_PARSER_STORAGE_BYTES` (`2 GiB`); finalizing a session excludes the session's own reserved bytes to prevent double-counting.
- **Same-filesystem staging:** Chunks stream directly to `UPLOAD_DIR/.staging/<sessionId>/part-XXXXXX.bin` (constant ~64 KiB buffer per concurrent stream, verified against `X-Chunk-Sha256` and chunk-0 magic bytes before atomic `rename()`). Single-chunk assembly renames zero-copy; multi-chunk assembly concatenates sequentially with incremental SHA-256 into `parser-uploads/<owner>/<uuid><ext>`.
- **Background cleanup:** `worker.ts` runs `cleanupExpiredUploadSessions` and `cleanupOrphanedParserUploads` hourly to expire past-TTL / stale `'completing'` rows and delete abandoned `.staging/` directories.
