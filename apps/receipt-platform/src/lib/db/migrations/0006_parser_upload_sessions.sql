CREATE TABLE IF NOT EXISTS parser_upload_sessions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    uploaded_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    uploaded_by_email   TEXT NOT NULL,
    uploaded_by_name    TEXT,
    original_filename   TEXT NOT NULL,
    file_ext            TEXT NOT NULL,
    file_size_bytes     BIGINT NOT NULL CHECK (file_size_bytes > 0),
    chunk_size_bytes    INTEGER NOT NULL CHECK (chunk_size_bytes > 0),
    total_chunks        INTEGER NOT NULL CHECK (total_chunks > 0),
    received_chunks     INTEGER[] NOT NULL DEFAULT '{}',
    file_fingerprint    TEXT,
    status              TEXT NOT NULL DEFAULT 'uploading'
                        CHECK (status IN ('uploading', 'completing', 'completed', 'aborted', 'expired')),
    result_upload_id    UUID REFERENCES parser_uploads(id) ON DELETE SET NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at          TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '24 hours')
);

CREATE INDEX IF NOT EXISTS idx_parser_upload_sessions_expires
    ON parser_upload_sessions (expires_at)
    WHERE status IN ('uploading', 'completing');

CREATE INDEX IF NOT EXISTS idx_parser_upload_sessions_resume
    ON parser_upload_sessions (uploaded_by_user_id, file_fingerprint, status)
    WHERE status = 'uploading' AND file_fingerprint IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_parser_upload_sessions_email_resume
    ON parser_upload_sessions (uploaded_by_email, file_fingerprint, status)
    WHERE status = 'uploading' AND uploaded_by_user_id IS NULL AND file_fingerprint IS NOT NULL;
