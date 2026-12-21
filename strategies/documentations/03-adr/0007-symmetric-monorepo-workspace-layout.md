# ADR 0007: Symmetric Monorepo Workspace Layout (`parser/` + `apps/receipt-platform/`)

- **Status:** Accepted
- **Date:** 2026-12-21

## Context
Goals 1–4 (Rust `aira-core`, Python 3.11 `uv`, `reports/`, `infra/`, and root `Dockerfile`) lived directly at repository root alongside `apps/receipt-platform/` and `strategies/`. That asymmetry mixed Rust/Python/Node tooling at root, made root `Dockerfile` look like the main app image, complicated path-scoped CI triggers, and coupled `apps/receipt-platform/` to `../../target/release`.

## Decision
1. Move the Goals 1–4 workspace into `parser/` (`Cargo.toml`, `pyproject.toml`, `src/`, `python/`, `tests/`, `reports/`, `infra/`, `Dockerfile`, `.dockerignore`).
2. Keep `apps/receipt-platform/` at its existing slug so GHCR image paths, CI tags (`receipt-v*.*.*`), and migration/app tooling incur zero churn, and keep `strategies/` at repo root as shared data, results, ADRs, and principles.
3. Resolve `WorkspacePaths.discover()` in `parser/python/aira/config.py` so `parser/` owns its `reports/`, `infra/`, `.tmp/`, and `.qdrant_*` state while resolving shared `strategies/` cleanly on host (`parser_root.parent`), Docker (`/app`), or synthetic test directories (`tmp_path`).
4. Update `native-bridge.ts` to probe `../../parser/target/release` and enforce `parser/**` CI parity via `.github/workflows/parser-ci.yml` and `.gitlab-ci.yml`.

## Consequences
- **Positive:** Clean root directory, isolated Docker build contexts and IDE language servers per workspace, symmetric path-scoped CI/CD, and explicit cross-workspace contract testing (`REQUIRE_RUST_PARSER_BIN=1`).
- **Negative / Trade-off:** Host commands for Goals 1–4 run from `parser/` (or with `--manifest-path parser/Cargo.toml`) instead of repo root.
