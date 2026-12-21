<p>
  <img src="public/brand/aira-icon.svg" alt="AIRA icon" width="56" height="56" />
</p>

# Food Receipt Vision & AI Insight Platform

Upload food receipts as images or PDFs, pull out line items with local OCR, save totals in PostgreSQL 17 + `pgvector`, and ask questions through a 7-tool AI chat. Built with Bun `1.3.8`, Next.js `16`, and Docker.

## Prerequisites

- **Docker Desktop** (recommended): bundles `aira-receipt-ocr` (OpenCV + RapidOCR PP-OCRv5 ONNX), `poppler-utils`, and `tesseract-ocr` (`eng+ind`) fallback.
- **Bun `1.3.8`** (optional): for host development and running tests.
- **No cloud API keys needed** to run locally.

## Quick Start (Docker, Recommended)

```powershell
cd apps/receipt-platform
Copy-Item .env.example .env
docker compose up --build -d
curl.exe -fsS http://127.0.0.1:3000/api/health
```

Open `http://127.0.0.1:3000`:

| Route | Purpose |
| --- | --- |
| `/` | Spending dashboard |
| `/upload` | Upload receipts and review extracted items |
| `/chat` | Ask spending questions in English or Indonesian |
| `/receipts` | Searchable receipt list and detail pages (`/receipts/[id]`) |
| `/tools/parser-insight` | Real-time CSV/ZIP streaming parser and data profiler |

### Optional: Seed 7 Demo Receipts

Idempotent. Pass `-u 1001:1001` so created files match the `nextjs` user inside `aira-receipt-app` and future uploads don't hit `EACCES`:

```powershell
docker compose run --rm --no-deps -u 1001:1001 -e UPLOAD_DIR=/data/uploads -v "${PWD}/src:/app/src:ro" -v "${PWD}/data/uploads:/data/uploads" migrate bun run src/lib/db/seed.ts
```

## AI & Vision Providers (`auto` mode, 100% Local)

Update `.env`, then apply with `docker compose up -d app`.

| Mode | `.env` Configuration | Behavior |
| --- | --- | --- |
| Local default (zero LLM) | `CV_PROVIDER=auto`, `OCR_SERVICE_URL=http://ocr:8001` | OpenCV cleansing + RapidOCR PP-OCRv5 Latin ONNX + 2D layout parser + Indonesian receipt checks (falls back to Tesseract `eng+ind`) + `local-food-ontology-768-v3` embedder + local 7-tool router |
| Local LLM / VLM (optional) | `CV_PROVIDER=ollama`, `CHAT_PROVIDER=ollama`, `EMBEDDING_PROVIDER=ollama`, `OLLAMA_BASE_URL=http://host.docker.internal:11434/v1` | Works with native Ollama (`--profile local-ai` only if WSL2 RAM >= 12 GB), Docker Model Runner (`http://model-runner.docker.internal/engines/llama.cpp/v1`), or any OpenAI-compatible `/v1` server |

> Switching embedding providers on an existing database? Run `bun run db:reindex-embeddings`.  
> Runtime uploads use `LocalStorageAdapter` on `/data/uploads`. Compose `--profile s3` MinIO (`127.0.0.1:9100`/`9101`) is optional scaffolding and isn't wired into `src/lib/container.ts` yet.

## Run the Published GHCR Images

CI publishes three images with matching tags: `receipt-platform`, `receipt-platform-migrator`, and `receipt-platform-ocr`. This stack uses its own project name, volumes, and port (`3100`), so it runs beside the dev stack:

```powershell
$env:GHCR_IMAGE="ghcr.io/<owner>/<repo>/receipt-platform"   # lowercase
$env:GHCR_TAG="latest"                                      # or sha-xxxxxxx, or x.y.z
docker login ghcr.io -u <github-user>                       # private packages only; classic token with read:packages
docker compose -f docker-compose.yml -f docker-compose.ghcr.yml pull
docker compose -f docker-compose.yml -f docker-compose.ghcr.yml up -d --no-build
curl.exe -fsS http://127.0.0.1:3100/api/health
```

To release a version, push a tag such as `receipt-v1.0.0`.

## Local Development (Bun `1.3.8`)

Stop the Docker `app` container first if it is already using port `3000`, then keep `db`, `migrate`, and `ocr` running in Docker:

```powershell
cd apps/receipt-platform
bun install
docker compose stop app
docker compose up -d db migrate ocr
$env:UPLOAD_DIR="./data/uploads"; bun run db:seed   # optional
$env:UPLOAD_DIR="./data/uploads"; bun run dev
```

`pdftoppm` (PDF rasterization) and `tesseract` (offline OCR fallback) live inside the Docker `runner` image. On a Windows host without them, use Docker for PDF/Tesseract fallback or opt into `CV_PROVIDER=ollama`.

### "Another next dev server is already running"

Next.js 16 locks `.next\dev\lock` so only one `next dev` process can run in this folder at a time, even if port `3000` falls back to `3001`.

- **Keep using it:** open `http://localhost:3000`.
- **Restart cleanly:** stop the PID shown in the error, then start dev again:
  ```powershell
  taskkill /PID <pid> /T /F
  $env:UPLOAD_DIR="./data/uploads"; bun run dev
  ```
- **Stale lock after a crash:** if that PID is already gone, delete `.next\dev\lock` and run `bun run dev` again.

## Verification & Tests

```powershell
bun run typecheck
bun run lint
bun run test:unit
$env:TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/receipt_ai"; bun run test:integration
bun run verify:e2e
```

## API & AI Tools

**API routes:**
`GET /api/health` · `POST /api/receipts/upload` · `GET /api/receipts` · `GET|PATCH|DELETE /api/receipts/[id]` · `POST /api/receipts/[id]/retry` · `GET /api/receipts/[id]/file` · `GET /api/insights` · `POST /api/chat` · `GET|POST /api/tools/parser-insight`

**7 read-only AI tools (`ReceiptQueryPort`):**
`resolve_date_range` · `get_food_purchases_by_date_range` · `get_spending_summary` · `list_receipts` · `search_food_purchases` · `get_receipt_detail` · `get_spending_insights`

## Operations & Troubleshooting

- **Logs:** `docker compose logs -f app`
- **Port overrides (`.env`):** `APP_PORT` (default `3000`), `OCR_HOST_PORT` (default `8001`), `PG_HOST_PORT` (default `5432`, override if occupied).
- **Stop / wipe:** `docker compose down` keeps DB + uploads; `docker compose down -v` deletes volumes.
- **Standalone worker:** set `ENABLE_IN_PROCESS_WORKER=false` and run `bun run worker:standalone`.

## CI/CD & Docs

- [Production Documentation Suite](../../strategies/documentations/README.md)
- [GitHub Actions CI](../../.github/workflows/receipt-platform-ci.yml) · [GitLab CI](../../.gitlab-ci.yml)
