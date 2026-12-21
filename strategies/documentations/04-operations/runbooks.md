# SRE Operational Runbooks

Designed for fast incident response (Symptoms -> Impact -> Triage -> Remediation -> Rollback).

---

## Runbook 1 — Receipt Stuck in `pending` or `processing`

- **Symptoms:** Upload UI card stays on `Queued` or `Processing` past 30s; `receipt_jobs.status` remains `running` or `queued`.
- **Impact:** New uploads delay extraction; previously verified receipts and `/api/chat` stay healthy.
- **Triage:**
  ```powershell
  docker compose ps
  docker compose logs --tail=80 app ocr
  docker compose exec db psql -U postgres -d receipt_ai -c "SELECT id, status, attempts, locked_at, last_error FROM receipt_jobs WHERE status IN ('queued','running') ORDER BY updated_at DESC LIMIT 10;"
  ```
- **Remediation:**
  1. Verify `ENABLE_IN_PROCESS_WORKER=true` in `.env` (or confirm `bun run worker:standalone` is running).
  2. If `ocr` is unhealthy, run `docker compose restart ocr` (app automatically falls back to Tesseract `eng+ind` on OCR timeout/failure).
  3. Clear stale lock manually if older than 5 min: `docker compose exec db psql -U postgres -d receipt_ai -c "UPDATE receipt_jobs SET status='queued', locked_at=NULL WHERE status='running' AND locked_at < now() - interval '5 minutes';"`
  4. For a `failed` receipt, trigger 1-click Retry from `/upload` or `POST /api/receipts/<id>/retry`.
- **Rollback:** Restart `app` (`docker compose restart app`).

---

## Runbook 2 — `EACCES` Write Permission Error on `/data/uploads`

- **Symptoms:** `POST /api/receipts/upload` returns HTTP `500` with `EACCES: permission denied, open '/data/uploads/...'`.
- **Impact:** All new receipt uploads fail.
- **Root Cause:** An ad-hoc command (e.g., `db:seed` via `docker compose run`) ran as `root` and wrote root-owned files into `/data/uploads`.
- **Triage:** `docker compose exec app ls -la /data/uploads | head`
- **Remediation:**
  ```powershell
  docker compose exec -u root app chown -R 1001:1001 /data/uploads
  ```
  Always pass `-u 1001:1001` on manual container commands touching `/data/uploads`.

---

## Runbook 3 — OCR Sidecar OOM or Slow Latency

- **Symptoms:** `aira-receipt-ocr` restarts (`OOMKilled`), or `/ocr` latency exceeds 10s/image.
- **Impact:** Jobs fall back to slower/less accurate Tesseract `eng+ind` or retry up to 3 times.
- **Triage:**
  ```powershell
  docker stats --no-stream aira-receipt-app aira-receipt-ocr aira-receipt-db
  docker inspect aira-receipt-ocr --format '{{.State.OOMKilled}} {{.RestartCount}}'
  ```
- **Remediation:**
  1. Keep `MAX_CONCURRENT_CV_JOBS=2` (or lower to `1` temporarily) and `OMP_NUM_THREADS=2`, `OPENBLAS_NUM_THREADS=1`, `MALLOC_ARENA_MAX=2`.
  2. Confirm other running containers aren't exhausting Docker VM memory (`docker ps`).
  3. Restart `ocr` cleanly: `docker compose restart ocr`.

---

## Runbook 4 — Migration Checksum Drift Failure

- **Symptoms:** `aira-receipt-migrate` exits non-zero with `checksum drift` error; `app` refuses to start.
- **Impact:** Stack startup blocked (intentional safety protection against silent schema divergence).
- **Remediation:**
  1. **Never edit an already-applied migration (`0001_init.sql`).** Revert the unintended edit and place schema changes in a new numbered file (`0002_<name>.sql`).
  2. Re-run `docker compose up -d migrate app`.

---

## Runbook 5 — Embedding Model / Dimension Mismatch

- **Symptoms:** Semantic search suddenly degrades or returns 0 semantic matches after switching `EMBEDDING_PROVIDER`.
- **Impact:** Search falls back to `lexical` / `pg_trgm` until vectors share the new model space.
- **Remediation:**
  ```powershell
  cd apps\receipt-platform
  $env:DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/receipt_ai"
  bun run db:reindex-embeddings
  ```

---

## Runbook 6 — Host Port Collision (`5432` or `9100`)

- **Symptoms:** `Bind for 127.0.0.1:<port> failed: port is already allocated`.
- **Remediation:** Override `APP_PORT`, `OCR_HOST_PORT`, or `PG_HOST_PORT` in `.env`, then run `docker compose up -d`. MinIO profile uses `9100/9101` to avoid common `9000/9001` conflicts.

---

## Runbook 7 — Resyncing Live DB to Clean Real `IDR` + `USD` Receipts

- **When to use:** After running `verify:e2e` (which expects seeded rows) or after changing parser heuristics.
- **Remediation:**
  ```powershell
  cd apps\receipt-platform
  bun run db:sync-receipts
  # Optional: add --clean-failed to purge old failed uploads
  ```
- **Verification:** Check `GET http://127.0.0.1:3000/api/insights?from=2005-01-01` confirms only `IDR` and `USD` currencies appear and `SEED_COUNT === 0`.

---

## Runbook 8 — Food Gate Rollout, Backfill & Weekly Offline Review Loop

- **Symptoms / Trigger:** Deploying Food Gate changes (`FOOD_CLASSIFIER_VERSION` bump), observing disputed rejections `> 5%` on `/activity` (`Food gate, last 30 days`), or rolling back an overly strict rule.
- **Safety Rollback:** Set `FOOD_GATE_MODE=shadow` (log only) or `FOOD_GATE_MODE=review` (route non-food to `needs_review`, keep images) and restart `app`. Set `REJECTION_SAMPLES=off` to stop storing masked samples immediately.
- **Backfill Legacy Receipts (never deletes images):**
  ```powershell
  cd apps\receipt-platform
  bun run db:migrate
  bun run scripts/backfill-food-evidence.ts           # dry run: review planned changes
  bun run scripts/backfill-food-evidence.ts --apply   # apply once reviewed; re-run is a no-op
  ```
- **Weekly Offline Review Loop (P3.5):**
  ```powershell
  cd apps\receipt-platform
  bun run scripts/rejection-review.ts export
  # Review exported data/rejection-review/YYYY-MM-DD.jsonl (optionally via Gemini CLI):
  bun run scripts/gemini-food-gate-harness.ts --gemini-review data/rejection-review/YYYY-MM-DD.jsonl
  bun run scripts/rejection-review.ts import data/rejection-review/YYYY-MM-DD.reviewed.jsonl
  ```
- **Release Gate:** Before merging any rule change, add a masked regression case to `tests/fixtures/food-gate-corpus.ts` (`dev` split only — never pollute `test_holdout`), bump `FOOD_CLASSIFIER_VERSION`, and confirm:
  ```powershell
  bun run benchmark:food-gate
  bun run test:unit
  ```

---

## Runbook 9 — Production Rollout for 200 MiB Resumable Parser Uploads

- **Context:** Large CSV/ZIP uploads (`customers-2000000.zip`, `104.87 MiB`) previously hit `MAX_PARSER_FILE_BYTES=104857600`, Cloudflare's `100 MiB` single-request body limit / `100 s` read timeout, and Caddy's `105MB` cap.
- **Zero proxy change required:** Files `> 4 MiB` now upload in `8 MiB` chunks (`256 KiB` aligned, 4 concurrent HTTP/2 streams), staying well below Cloudflare (`100 MiB`) and Caddy (`105MB`) request caps.
- **Production `.env` update on `madacoda`:**
  1. Set `MAX_PARSER_FILE_BYTES=209715200` (`200 MiB`) in production `.env` (already the new default in `docker-compose.prod.yml` and `src/lib/env.ts`).
  2. Deploy the new `migrator` and `app` images so `0006_parser_upload_sessions.sql` creates `parser_upload_sessions`.
  3. Verify `GET https://aira.madacoda.dev/api/tools/parser-insight` returns `"maxFileBytes":209715200,"chunkSizeBytes":8388608,"resumableUploadSupported":true`.
- **Operational cleanup:** Expired/abandoned sessions are purged hourly by `worker.ts` (24h TTL for `'uploading'`, 15m stale recovery for `'completing'`). Manual check:
  ```powershell
  docker compose exec db psql -U postgres -d receipt_ai -c "SELECT status, COUNT(*), COALESCE(SUM(file_size_bytes),0) AS bytes FROM parser_upload_sessions GROUP BY status;"
  ```
- **Operator showcase seeding (preserve `uid 1001` ownership per Runbook 2):**
  ```bash
  docker exec -u 1001:1001 aira-app bun /app/scripts/seed-prod-showcase.js \
    --actor-email <admin-email> \
    --receipts-dir /tmp/aira-seed-staging/receipts \
    --parser-file /tmp/aira-seed-staging/customers-2000000.zip
  ```
