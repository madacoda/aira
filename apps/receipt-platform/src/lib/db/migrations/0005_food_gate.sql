-- Food gate: store the classifier decision on each receipt (classify once, read everywhere).
ALTER TABLE receipts
  ADD COLUMN IF NOT EXISTS food_evidence TEXT CHECK (food_evidence IN ('food','unsure','not_food')),
  ADD COLUMN IF NOT EXISTS doc_type TEXT,
  ADD COLUMN IF NOT EXISTS food_evidence_reasons TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS classifier_version INT,
  -- Non-food lines (plus their share of fees) inside a food receipt; food spend = total_amount - non_food_amount.
  ADD COLUMN IF NOT EXISTS non_food_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (non_food_amount >= 0);

-- Known non-food products on a food receipt (soap in a minimart basket).
ALTER TABLE receipt_items DROP CONSTRAINT IF EXISTS receipt_items_category_check;
ALTER TABLE receipt_items ADD CONSTRAINT receipt_items_category_check
  CHECK (category IN ('entree','side','beverage','dessert','snack','combo','grocery','condiment','other','non_food'));

-- A rejected (failed) upload must not block re-uploading the same file after a rule fix.
ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_user_id_file_sha256_key;
CREATE UNIQUE INDEX IF NOT EXISTS receipts_user_sha256_active_uniq
  ON receipts (user_id, file_sha256) WHERE status <> 'failed';

-- Learning loop (P3.5): masked text of rejected uploads, kept 7 days for an offline review. Never the image.
CREATE TABLE IF NOT EXISTS rejection_samples (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id         UUID REFERENCES receipts(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '7 days',
  doc_type           TEXT NOT NULL,
  reason_codes       TEXT[] NOT NULL DEFAULT '{}',
  classifier_version INT NOT NULL,
  masked_text        TEXT NOT NULL CHECK (char_length(masked_text) <= 2000),
  user_disputed      BOOLEAN NOT NULL DEFAULT FALSE,
  review_label       TEXT CHECK (review_label IN ('correct_reject','wrong_reject_food','wrong_reject_unsure')),
  reviewed_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS rejection_samples_expires_idx ON rejection_samples (expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS rejection_samples_receipt_uniq ON rejection_samples (receipt_id) WHERE receipt_id IS NOT NULL;
