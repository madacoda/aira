# System Overview (arc42 & C4 Model)

> **Scope:** `apps/receipt-platform` — Food Receipt Vision, Deep Extraction Review & AI Insight Platform.  
> **Primary Currency & Corpus Focus:** Indonesian (`IDR`) and US (`USD`) food receipts (non-focus international files remain archived on disk behind `--include-intl`).

## 1. Introduction & Quality Goals

| Quality Attribute | Target / Implementation |
| --- | --- |
| **Cost & Privacy (Zero-API-Key Base)** | `CV_PROVIDER=auto` runs 100% locally via OpenCV + RapidOCR PP-OCRv5 Latin ONNX + Tesseract `eng+ind` fallback + `local-food-ontology-768-v3` embedder. Zero cloud API keys required. |
| **Financial Accuracy** | Exact PostgreSQL `NUMERIC(14,2)` storage, 6-equation reconciliation (`reconcile.ts`), currency-grouped SQL `SUM()` aggregation, never float arithmetic or cross-currency mixing. |
| **Temporal Correctness** | Dual temporal model (`purchase_local_date`, `purchase_local_time`, `purchased_at`, `receipt_timezone`) preventing UTC midnight day-boundary bugs (e.g., `Asia/Jakarta` `00:30` stays on local date). |
| **Explainability & HITL Speed** | Zero-migration Deep Result Reviewer (`reviewer.ts`) produces calibrated `A`–`F` grades, 6-check scorecards, orphaned priced-line detection, and reconciliation-verified 1-click fix chips. |
| **AI Safety** | Compile-time read-only `ReceiptQueryPort` injected into all 7 AI tools — mutations literally cannot compile inside agent code. |
| **Operational Footprint** | Fits comfortably inside a `3.825 GiB` WSL2 Docker VM (`db 512m` + `ocr 768m` + `app 512m` = `1.75 GiB` capped). Zero Redis, zero external vector DB. |
| **Minimalism (Ponytail)** | Zero bloated deps (`pino`, `pdf-to-img`, `file-type`, `recharts` intentionally excluded and guarded by unit test). |

## 2. Constraints

- **Monorepo isolation:** `parser/` owns AIRA Goals 1–4 (`Cargo.toml`, `pyproject.toml`), `apps/receipt-platform/` owns Goal 5, and `strategies/` is shared at repo root.
- **Runtime:** Bun `1.3.8` host / `oven/bun:1.3-slim` container (`glibc`, required by `sharp`), Next.js `16.5.3` standalone output, React `19.3.1`, TypeScript `5.9.3`.
- **Database:** PostgreSQL `17` + `pgvector 0.8` + `pg_trgm` + `pgcrypto` on named Linux ext4 volume (never a Windows `C:\` bind mount).
- **Host port constraints:** Local defaults bind `3000` (app), `5432` (db), `8001` (ocr), and optional MinIO `9100/9101` (all configurable via `.env`).
- **Hardware constraint:** Docker Desktop WSL2 VM memory is `3.825 GiB`, making in-Docker 7B Ollama VLMs infeasible without raising `.wslconfig` memory to `>= 12 GB`.

## 3. C4 Level 1 — System Context

```mermaid
flowchart LR
    User["User / Food Expense Analyst"]
    Platform["AIRA Receipt Platform (Next.js 16 + Bun)"]
    LocalOCR["Local OCR Sidecar (OpenCV + RapidOCR PP-OCRv5)"]
    CloudAI["Optional Cloud Providers (Gemini / OpenAI / Host Ollama)"]
    GHA["GitHub Actions / GitLab CI"]

    User -->|"Uploads JPEG/PNG/WebP/HEIC/PDF, reviews HITL, asks AI questions"| Platform
    Platform -->|"HTTP POST /ocr (raw image bytes)"| LocalOCR
    Platform -.->|"Explicit opt-in only (CV_PROVIDER / CHAT_PROVIDER)"| CloudAI
    GHA -->|"Lint, typecheck, PG17 tests, Trivy scan, SBOM, GHCR push"| Platform
```

## 4. C4 Level 2 — Container Diagram

```mermaid
flowchart LR
    Browser["Web Browser (/, /upload, /receipts, /receipts/[id], /chat)"]
    App["aira-receipt-app (oven/bun:1.3-slim, UID 1001, 512m, :3000)"]
    OCR["aira-receipt-ocr (python:3.12-slim, UID 1001, 768m, :8001)"]
    DB["aira-receipt-db (pgvector/pgvector:pg17, 512m, :5432)"]
    Migrate["aira-receipt-migrate (one-shot init container)"]
    VolUploads[("Shared Bind Mount: ./data/uploads (/data/uploads)")]
    VolPG[("Named Volume: receipt_pgdata")]
    MinIO["Optional: aira-receipt-minio (profile: s3, :9100/:9101)"]
    Ollama["Optional: host.docker.internal:11434 (Windows Ollama)"]

    Browser -->|"HTTP JSON / Multipart / UI"| App
    App -->|"POST /ocr (timeout 30s)"| OCR
    App -->|"SQL + pgvector + SKIP LOCKED"| DB
    Migrate -->|"Advisory-locked 0001_init.sql"| DB
    App -->|"LocalStorageAdapter"| VolUploads
    DB --> VolPG
    App -.->|"Future S3StorageAdapter"| MinIO
    App -.->|"Opt-in CV_PROVIDER=ollama"| Ollama
```

## 5. C4 Level 3 — Application Component Diagram (`aira-receipt-app`)

```mermaid
flowchart TD
    UI["Client UI Pages & Components (page.tsx, upload, receipts, HitlDialog, ReceiptReviewPanel, chat)"]
    API["Next.js App Router API (/api/health, /api/receipts/*, /api/insights, /api/chat)"]
    Container["Composition Root (src/lib/container.ts)"]
    Domain["ReceiptDomainService (src/lib/receipts/service.ts)"]
    Worker["In-Process / Standalone Worker (src/lib/jobs/worker.ts)"]
    Agent["Chat Service & 7 AI Tools (src/lib/ai/*)"]

    subgraph Ports["SOLID Port Interfaces (src/lib/ports.ts)"]
        QPort["ReceiptQueryPort (Read-Only ISP)"]
        MPort["ReceiptMutationPort"]
        JPort["JobQueuePort"]
        VPort["VisionExtractorPort"]
        EPort["EmbeddingPort"]
        SPort["StoragePort"]
        CPort["ClockPort"]
    end

    subgraph Adapters["Concrete Adapters"]
        PgRepo["PgReceiptRepository (src/lib/db/repository.ts)"]
        Rapid["RapidOcrVisionExtractor -> LocalOcrVisionExtractor"]
        Emb["LocalSemanticEmbedder / Cloud Embedder"]
        FS["LocalStorageAdapter"]
        Clk["SystemClock"]
    end

    UI --> API
    API --> Container
    Container --> Domain
    Container --> Worker
    Container --> Agent
    Worker --> Domain
    Domain --> QPort
    Domain --> MPort
    Domain --> JPort
    Domain --> VPort
    Domain --> EPort
    Domain --> SPort
    Domain --> CPort
    Agent --> QPort
    Agent --> EPort
    Agent --> CPort
    QPort -.-> PgRepo
    MPort -.-> PgRepo
    JPort -.-> PgRepo
    VPort -.-> Rapid
    EPort -.-> Emb
    SPort -.-> FS
    CPort -.-> Clk
```

## 6. Browser-Safe Domain Core vs Server-Only Modules

To keep Next.js Turbopack builds clean and allow live client-side reconciliation inside `HitlDialog.tsx` without duplicating business rules, core pure modules contain **zero `node:*`, `pg`, or `sharp` imports**:

- **Browser-safe pure modules:** `src/lib/ports.ts`, `src/lib/format.ts`, `src/lib/dates/resolve.ts`, `src/lib/cv/schema.ts`, `src/lib/cv/food-taxonomy.ts`, `src/lib/cv/id-receipt-bank.ts`, `src/lib/cv/reconcile.ts`, `src/lib/cv/reviewer.ts`.
- **Server-only modules:** `src/lib/cv/local-ocr.ts` (`child_process`, `sharp`), `src/lib/cv/rapid-ocr.ts`, `src/lib/cv/preprocess.ts` (`sharp`), `src/lib/cv/pdf-rasterize.ts` (`pdftoppm`), `src/lib/cv/magic-bytes.ts`, `src/lib/db/*`, `src/lib/storage/local.ts`, `src/lib/jobs/worker.ts`, `src/lib/receipts/service.ts`.

## 7. Related Documentation

- [OCR & Deep Reviewer Pipeline](./ocr-and-reviewer-pipeline.md)
- [Database & Hybrid Search](./database-and-search.md)
- [AI Tools & Security](./ai-tools-and-security.md)
