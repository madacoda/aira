CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Receipts (one row per uploaded food receipt)
CREATE TABLE receipts (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             TEXT NOT NULL DEFAULT 'default-user',
    merchant_name       TEXT NOT NULL,
    merchant_normalized TEXT NOT NULL,
    platform            TEXT NOT NULL DEFAULT 'other'
                        CHECK (platform IN ('grabfood','gofood','shopeefood','ubereats','doordash','pos_thermal','email_pdf','other')),
    order_reference     TEXT,
    -- Dual temporal model prevents UTC day-boundary bugs (e.g. Asia/Jakarta 00:30)
    purchase_local_date DATE NOT NULL,
    purchase_local_time TIME,
    purchased_at        TIMESTAMPTZ,
    receipt_timezone    TEXT NOT NULL DEFAULT 'Asia/Jakarta',
    -- Exact financial columns (never FLOAT)
    currency            CHAR(3) NOT NULL,
    subtotal            NUMERIC(14,2) NOT NULL CHECK (subtotal >= 0),
    discount_amount     NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    delivery_fee        NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
    service_fee         NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (service_fee >= 0),
    tax_amount          NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
    tip_amount          NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tip_amount >= 0),
    total_amount        NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
    payment_method      TEXT,
    -- File, CV & HITL provenance
    file_object_key     TEXT NOT NULL,
    thumbnail_key       TEXT,
    file_mime_type      TEXT NOT NULL,
    file_size_bytes     INTEGER NOT NULL,
    file_sha256         CHAR(64) NOT NULL,
    cv_provider         TEXT,
    cv_model            TEXT,
    confidence_score    REAL CHECK (confidence_score >= 0 AND confidence_score <= 1),
    arithmetic_verified BOOLEAN NOT NULL DEFAULT FALSE,
    edited_by_user      BOOLEAN NOT NULL DEFAULT FALSE,
    verified_at         TIMESTAMPTZ,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','processing','needs_review','verified','failed')),
    failure_reason      TEXT,
    raw_extraction_json JSONB,
    extraction_notes    TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, file_sha256)
);

CREATE INDEX idx_receipts_user_date ON receipts (user_id, purchase_local_date DESC);
CREATE INDEX idx_receipts_user_status ON receipts (user_id, status);
CREATE INDEX idx_receipts_merchant_trgm ON receipts USING gin (merchant_normalized gin_trgm_ops);

-- 2. Receipt Line Items (multilingual hybrid search: tsvector + pg_trgm + pgvector 0.8)
CREATE TABLE receipt_items (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id          UUID NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    user_id             TEXT NOT NULL DEFAULT 'default-user',
    purchase_local_date DATE NOT NULL,
    raw_name            TEXT NOT NULL,
    canonical_name      TEXT NOT NULL,
    category            TEXT NOT NULL CHECK (category IN ('entree','side','beverage','dessert','snack','combo','grocery','condiment','other')),
    food_tags           TEXT[] NOT NULL DEFAULT '{}',
    quantity            NUMERIC(10,3) NOT NULL CHECK (quantity > 0),
    unit_price          NUMERIC(14,2) NOT NULL CHECK (unit_price >= 0),
    line_total          NUMERIC(14,2) NOT NULL CHECK (line_total >= 0),
    modifiers           JSONB NOT NULL DEFAULT '[]'::jsonb,
    confidence          REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    search_text         TEXT NOT NULL,
    -- Multilingual: 'simple' preserves exact Indonesian/SEA tokens; 'english' adds stemming
    search_tsv          TSVECTOR GENERATED ALWAYS AS (
        to_tsvector('simple', search_text) || to_tsvector('english', search_text)
    ) STORED,
    embedding_model     TEXT,
    embedding           VECTOR(768),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_items_receipt_id ON receipt_items (receipt_id);
CREATE INDEX idx_items_user_date ON receipt_items (user_id, purchase_local_date DESC);
CREATE INDEX idx_items_tsv_gin ON receipt_items USING gin (search_tsv);
CREATE INDEX idx_items_search_trgm ON receipt_items USING gin (search_text gin_trgm_ops);
CREATE INDEX idx_items_embedding_hnsw ON receipt_items USING hnsw (embedding vector_cosine_ops);

-- 3. Automated Per-Receipt Insights
CREATE TABLE receipt_insights (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id           UUID NOT NULL UNIQUE REFERENCES receipts(id) ON DELETE CASCADE,
    meal_period          TEXT CHECK (meal_period IN ('breakfast','lunch','dinner','late_night_snack','unknown')),
    fee_to_food_ratio    NUMERIC(6,4),
    discount_savings_pct NUMERIC(6,4),
    category_breakdown   JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_spend_anomaly     BOOLEAN NOT NULL DEFAULT FALSE,
    anomaly_score        REAL,
    summary_text         TEXT NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Durable Async CV Job Queue (zero Redis needed)
CREATE TABLE receipt_jobs (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id   UUID NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    status       TEXT NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued','running','succeeded','failed')),
    attempts     INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    next_run_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_at    TIMESTAMPTZ,
    last_error   TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_jobs_poll ON receipt_jobs (status, next_run_at) WHERE status = 'queued';

-- 5. AI Chat Persistence
CREATE TABLE chat_sessions (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    TEXT NOT NULL DEFAULT 'default-user',
    title      TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE chat_messages (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('user','assistant','system','tool')),
    content    TEXT NOT NULL,
    tool_calls JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_chat_messages_session ON chat_messages (session_id, created_at ASC);
