# Container Builds, Security Scanning & CI/CD

## 1. Multi-Stage Dockerfiles

### `apps/receipt-platform/Dockerfile` (`oven/bun:1.3-slim`, Debian glibc)
1. **`deps`:** `bun install --frozen-lockfile` with BuildKit cache mount (`/root/.bun/install/cache`).
2. **`migrator`:** Starts from `base` (`oven/bun:1.3-slim` + `apt-get upgrade`, refreshed on every CI run; `runner` uses it too). Copies `scripts/migrate.ts` + `src/lib/db/migrations/` for one-shot advisory-locked init container.
3. **`builder`:** Runs `bun run build` (`NEXT_TELEMETRY_DISABLED=1`) producing Next.js standalone bundle.
4. **`runner`:** Installs `ca-certificates`, `curl`, `poppler-utils`, `tesseract-ocr`, `tesseract-ocr-eng`, `tesseract-ocr-ind`; creates non-root `nextjs` (`UID 1001`); copies `public/`, `.next/standalone/`, `.next/static/`; runs `CMD ["bun", "server.js"]` with `HEALTHCHECK` on `/api/health`.
   - *Escape hatch:* Swap base to `node:24-slim` + `CMD ["node", "server.js"]` if Bun standalone memory spikes occur under heavy load.

### `apps/receipt-platform/ocr-service/Dockerfile` (`python:3.12-slim`)
- Installs `libgomp1`, `libglib2.0-0`, `curl`, and `requirements.txt`.
- Runs `python /app/warmup.py` at **build time** to bake PP-OCRv5 Latin ONNX weights into the image (zero network downloads at runtime).
- Runs as non-root `ocruser` (`UID 1001`) with `OMP_NUM_THREADS=2`, `OPENBLAS_NUM_THREADS=1`, `MALLOC_ARENA_MAX=2`, and `HEALTHCHECK` on `:8001/health`.

## 2. GitHub Actions (`.github/workflows/receipt-platform-ci.yml`)

Path-scoped to `apps/receipt-platform/**` and the workflow file itself. Cancels superseded PR runs via `concurrency`.

1. **`verify` job (PG17 service container):**
   - `bun install --frozen-lockfile` (cached by `bun.lock` hash)
   - `bun run lint` + `bun run typecheck`
   - `bun run db:migrate` + `bun test` (unit + live PG17 integration tests)
2. **`docker-build-scan-push` job (`needs: verify`):**
   - Builds `migrator`, `runner`, and `ocr` images via Buildx (`type=gha` scoped caches).
   - Starts `ocr-smoke` -> waits for `/health` -> asserts `whoami == ocruser`.
   - Runs `ci-migrator` -> starts `app-smoke` -> waits for `/api/health` -> asserts `whoami == nextjs`.
   - Runs **Trivy** vulnerability scan on the `runner`, `ocr` and `migrator` images (**fails on `CRITICAL,HIGH`** with `ignore-unfixed: true`, `exit-code: "1"`).
   - Generates **CycloneDX SBOM** (`sbom.cdx.json`) and uploads as workflow artifact.
   - On non-PR pushes (`main` or `receipt-v*.*.*`), pushes `receipt-platform`, `receipt-platform-migrator` and `receipt-platform-ocr` to **GHCR** under the same tags (`sha-<short>`, `latest`, or the release version) with Buildx `provenance: mode=max` and `sbom: true`.

## 3. GitLab CI (`.gitlab-ci.yml`)

Mirror pipeline with 4 stages (`test`, `build`, `scan`, `release`), path-scoped via `.receipt_changes`:
- `test:receipt-verify`: `oven/bun:1.3-slim` + `pgvector/pgvector:pg17` service (`lint`, `typecheck`, `db:migrate`, `bun test`).
- `docker:receipt-build`: BuildKit registry cache push to `$CI_REGISTRY_IMAGE/receipt-platform:ci-$CI_COMMIT_SHORT_SHA`.
- `security:receipt-trivy`: Trivy `CRITICAL,HIGH` gate + CycloneDX SBOM artifact.
- `docker:receipt-promote`: Promotes verified image to `latest` / commit SHA tag on default branch or `receipt-v*` tags.

## 4. Production Hardening Reminder

Workflow comments note: before deploying to a regulated production repo, replace mutable action tags (`@v4`, `@v6`, `@0.36.0`) with pinned **40-character commit SHAs** and optionally enable `security-events: write` for Trivy SARIF Code Scanning upload.
