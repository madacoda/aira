# ADR 0002: PostgreSQL 17 + `pgvector 0.8` as Unified Store

- **Status:** Accepted
- **Date:** 2026-12-19

## Context
The platform needs ACID receipt accounting, durable async OCR job queueing, exact lexical matching for Indonesian dish names, typo tolerance for OCR errors, and semantic search (`"hamburger"` -> `"Big Mac"`, `"Whopper Jr."`). Running separate Redis, Elasticsearch, and Qdrant containers would blow past the dev host's `3.825 GiB` WSL2 Docker VM budget shared with sibling services.

## Decision
Consolidate all persistence into a single `pgvector/pgvector:pg17` container (`mem_limit: 512m`) using:
- Relational tables + `JSONB` audit columns (`receipts`, `receipt_items`, `receipt_insights`, `chat_sessions`, `chat_messages`).
- Durable job queue (`receipt_jobs`) using `FOR UPDATE SKIP LOCKED` + partial poll index + stale-lock recovery.
- 3-signal Hybrid RRF search combining `tsvector('simple' || 'english')` GIN, `pg_trgm` GIN, and `VECTOR(768)` HNSW cosine (`hnsw.iterative_scan`, `maxCosineDistance=0.48`).

## Consequences
- **Positive:** Single backup/migration target, transactional atomicity across receipt + items + insight + job state, and tiny memory footprint.
- **Negative / Trade-off:** Very high ingestion throughput (`>100 jobs/sec`) would eventually warrant a dedicated queue or connection pooler (PgBouncer), documented in the Ponytail debt ledger.
