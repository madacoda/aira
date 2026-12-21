# Local Development, Docker Compose & Resource Guide

## 1. Choose Your Workflow

| Workflow | Best For | Hot Reload (HMR) | Requirements |
| --- | --- | --- | --- |
| **Full Docker Compose** | Production-like testing, zero host setup | No (rebuild `app` on `src/` changes) | Docker Desktop only |
| **Hybrid Local Dev** | Fast UI/parser iteration | **Yes (instant Turbopack HMR)** | Docker `db` + `ocr` + host Bun `1.3.8` |

## 2. Full Docker Compose Quick Start (Windows PowerShell 5.1)

```powershell
cd apps\receipt-platform
Copy-Item .env.example .env
docker compose up --build -d
curl.exe -fsS http://127.0.0.1:3000/api/health
```

Populate live database with **35 real `IDR` + `USD` receipts** (removes any synthetic `seed` or non-focus rows):

```powershell
bun run db:sync-receipts
```

## 3. Hybrid Local Dev (`bun run dev` + Docker `db` & `ocr`)

```powershell
cd apps\receipt-platform
bun install
docker compose up -d db migrate ocr
$env:UPLOAD_DIR="./data/uploads"
$env:OCR_SERVICE_URL="http://127.0.0.1:8001"
bun run dev
```

> **Note:** On Windows hosts without `pdftoppm` or `tesseract` installed locally, keep the Docker `ocr` container running for images and use full Docker `app` when testing PDF rasterization.

## 4. Port Map & WSL2 Memory Budget (`3.825 GiB` Shared VM)

| Service / Container | Host Port | Memory Limit | Notes |
| --- | --- | --- | --- |
| `aira-receipt-app` | `127.0.0.1:3000` | `512m` | Next.js 16 standalone (`bun server.js`, UID `1001`) |
| `aira-receipt-ocr` | `127.0.0.1:8001` | `768m` | OpenCV + RapidOCR PP-OCRv5 ONNX (`ocruser`, UID `1001`) |
| `aira-receipt-db` | `127.0.0.1:5432` | `512m` (`shm 128m`) | `pgvector/pgvector:pg17` (override via `PG_HOST_PORT` if occupied) |
| `aira-receipt-migrate` | none | transient | One-shot advisory-locked init container |
| `aira-receipt-minio` *(opt-in `--profile s3`)* | `127.0.0.1:9100` / `9101` | `256m` | mapped to `9100/9101` to avoid common conflicts; adapter not yet wired in `container.ts` |
| `aira-receipt-ollama` *(opt-in `--profile local-ai`)* | `127.0.0.1:11434` | uncapped | **Warning:** 7B VLM cannot fit in `3.825 GiB` WSL2 VM — prefer native Windows Ollama via `host.docker.internal:11434` |

**Volume Rule (Mandatory on Windows):** PostgreSQL uses named Linux ext4 volume `receipt_pgdata`, while local compose bind-mounts `./data/uploads:/data/uploads` (and `docker-compose.ghcr.yml` uses named volume `receipt_uploads`). **Never** bind-mount `C:\...` into `/var/lib/postgresql/data` on WSL2.

## 5. Stop / Reset

```powershell
docker compose down      # stops containers, preserves DB + uploads
docker compose down -v   # deletes all volumes (destructive!)
```
