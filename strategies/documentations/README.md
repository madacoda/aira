# AIRA Food Receipt Platform — Production Documentation Suite

> **Architecture Standard:** Structured using **Diátaxis** (Tutorials / How-To / Reference / Explanation), **arc42**, **C4 Model** (Mermaid), **MADR ADRs**, **SRE Runbooks**, and **Living Engineering Evidence**.  
> **Active Receipt Scope:** **Indonesian (`IDR`) + US (`USD`)** real food receipts (archived international files remain untouched on disk behind `--include-intl`).  
> **Zero-API-Key Default:** Runs 100% locally via Docker (`OpenCV + RapidOCR PP-OCRv5 ONNX + Tesseract eng+ind + PostgreSQL 17 + pgvector 0.8 + local-food-ontology-768-v3 + deterministic 7-tool agent`).

---

## Navigation Map (Diátaxis)

### 1. Explanation & Architecture (`arc42` + `C4`)
- [System Overview & C4 Diagrams](./01-architecture/system-overview.md) — Quality goals, WSL2 constraints, C4 Levels 1–3, SOLID ports, browser-safe module boundary.
- [OCR, Structural Parser & Deep Reviewer Pipeline](./01-architecture/ocr-and-reviewer-pipeline.md) — Runtime sequence, OpenCV cleansing, orientation recovery, 2D spatial layout, Indonesian bank, 3-zone grammar, Food Gate (`v3`), 6-equation reconciliation, Deep Result Reviewer (`A`–`F`).
- [Database Schema, Temporal Model & Hybrid Search](./01-architecture/database-and-search.md) — ER diagram, dual temporal model, `NUMERIC(14,2)`, `pgvector 0.8` 3-signal Hybrid RRF, zero-Redis `SKIP LOCKED` queue.
- [AI Tooling & Security Posture](./01-architecture/ai-tools-and-security.md) — Compile-time read-only `ReceiptQueryPort`, 7 AI tools, temporal anchors, upload hardening, prompt-injection defense, container security.

### 2. Technical Reference
- [API, UI, Environment & CLI Reference](./02-reference/api-and-ui-reference.md) — REST endpoints + `review` JSON contract, 5 UI routes, `.env` vars, Bun CLI commands.
- [Codebase Inventory & Test Coverage Map](./02-reference/codebase-inventory.md) — Every file in `apps/receipt-platform/` + unit, PG17 integration, real-receipt, and Docker E2E coverage.

### 3. Architecture Decision Records (`MADR`)
- [ADR Index](./03-adr/README.md) — Decisions `0001` through `0008` (zero-API-key OCR, unified PG17, dual temporal/NUMERIC money, read-only AI port, zero-migration Deep Reviewer, IDR+USD focus, symmetric monorepo layout, three-way Food Gate & offline learning loop).

### 4. Tutorials, How-To & Operations
- [Local Dev, Docker Compose & Memory Budget](./04-operations/local-dev-and-docker.md) — Full Docker vs Hybrid HMR dev, port map, named ext4 volume rules, clean DB sync.
- [Container Builds & CI/CD Pipelines](./04-operations/cicd-and-release.md) — Multi-stage Bun & Python Dockerfiles, GitHub Actions, GitLab CI, Trivy CVE/SBOM gates.
- [SRE Operational Runbooks](./04-operations/runbooks.md) — 7 incident runbooks (stuck jobs, `EACCES` UID `1001`, OCR OOM, migration drift, embedding mismatch, port conflict, resync).

### 5. Living Engineering Log
- [Progress & Benchmark Evidence](./05-engineering-log/progress-and-benchmarks.md) — 7-phase timeline, full Baseline → IDR+USD (`n=47`) progression, live DB snapshot.
- [Challenges, Difficulties & Blockers Post-Mortem](./05-engineering-log/challenges-and-blockers.md) — Real bugs, root causes, fixes, and lessons learned across CV, parsing, reviewer tuning, Next.js bundling, and WSL2/Windows infra.
- [Roadmap, Improvements & Debt Ledger](./05-engineering-log/roadmap-and-improvements.md) — P0/P1/P2 next steps anchored to fresh IDR+USD error clusters + `ponytail:` debt ledger.

---

## Goal Requirements Compliance Matrix (`5a`–`5f`)

| Req | Requirement | Key Implementation | Automated Verification |
| --- | --- | --- | --- |
| **5a** | UI for uploading online food receipts | `src/app/upload/page.tsx`, `src/app/api/receipts/upload/route.ts`, `magic-bytes.ts` | `verify:e2e`, `cv-and-edge-cases.test.ts` |
| **5b** | Extract with computer vision | `ocr-service/` (OpenCV + RapidOCR PP-OCRv5), `spatial-layout.ts`, `id-receipt-bank.ts`, `local-ocr.ts`, `reconcile.ts`, `reviewer.ts` | `benchmark:gt` (`n=47` IDR+USD), `review:corpus`, `verify:real-receipts` (`12` IDR+USD), `id-bank-and-spatial.test.ts`, `deep-reviewer.test.ts` |
| **5c** | Derive insight & store in DB | `src/lib/insights/rules.ts`, `src/lib/db/migrations/0001_init.sql`, `repository.ts`, `src/app/page.tsx` | `pg17-goals.test.ts`, `dates-and-insights.test.ts`, live `GET /api/insights?from=2005-01-01` |
| **5d** | AI tools for yesterday, 20 June, hamburger last 7 days | `src/lib/ai/tools.ts` (7 tools, read-only `ReceiptQueryPort`), `local-agent.ts`, `system-prompt.ts` | `ai-sdk-tools.test.ts`, `pg17-goals.test.ts`, `verify:e2e`, `verify:real-receipts` |
| **5e** | Wrap in Docker image & run locally | `Dockerfile`, `ocr-service/Dockerfile`, `docker-compose.yml` | `docker compose up -d --build`, `/api/health`, `verify:e2e` |
| **5f** | CI/CD container pipeline | `.github/workflows/receipt-platform-ci.yml`, `.gitlab-ci.yml` | Static review + Trivy/SBOM/smoke steps configured |

---

## 30-Minute New-Engineer Onboarding Checklist

1. Clone repo, enter `apps/receipt-platform/`, copy `.env.example` to `.env`.
2. Start stack: `docker compose up --build -d` and confirm `curl.exe -fsS http://127.0.0.1:3000/api/health` returns `200 OK`.
3. Sync clean real `IDR` + `USD` receipts: `bun run db:sync-receipts`.
4. Open `http://127.0.0.1:3000` (check `All time` range, `IDR` and `USD` KPIs), `/upload`, `/receipts`, and `/chat`.
5. Run local checks: `bun run typecheck`, `bun run lint`, `bun run test:unit`, and `bun run test:integration` (with `TEST_DATABASE_URL`).
6. Read [ADR 0001](./03-adr/0001-zero-api-key-local-ocr-base.md)–[ADR 0006](./03-adr/0006-idr-usd-focused-ocr-scope.md) and [Challenges & Blockers](./05-engineering-log/challenges-and-blockers.md) before modifying `local-ocr.ts` or `reviewer.ts`.

---

## Cross-Links in Monorepo

- [Latest Deep Review Report (IDR+USD)](../results/deep-review-report.md)
- [Food Gate v3 Benchmark Report](../files/benchmarks/food-gate-benchmark.md)
- [Full Multi-Currency Benchmark Archive](../results/receipt-ocr-benchmark.md)
- [App Quick Start README](../../apps/receipt-platform/README.md)
