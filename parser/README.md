# AIRA Parser & Vector Core (`parser/`)

Rust and Python 3.11 (`PyO3`/`maturin`) workspace for small and large CSV profiling, low-memory BZip2-ZIP streaming, small-vs-large file splitting benchmarks, and self-hosted Qdrant vector search with from-scratch cosine similarity (no high-level math libraries). Also builds the standalone `aira-csv-inspect` binary used by [`apps/receipt-platform/`](../apps/receipt-platform/README.md).

## Quick Start (Python + Rust + Qdrant)

```powershell
cd parser
docker compose -f infra/docker-compose.yml up -d qdrant
uv sync --python 3.11 --group dev
uv run maturin develop --release
uv run aira all
uv run pytest -q
```

Key CLI subcommands (`uv run aira <cmd>`): `info`, `goal1`–`goal4`, `insights`, `verify`, `search`, `near-dupes`, `qdrant status|up|down|snapshot`.

## Standalone Native CSV Engine (`aira-csv-inspect`)

Builds with zero Python DLL for cross-workspace streaming NDJSON inspection (`.csv`, `.tsv`, `.csv.gz`, Deflate/BZip2 `.zip`):

```powershell
cargo test --manifest-path parser/Cargo.toml --lib --no-default-features
cargo build --manifest-path parser/Cargo.toml --release --no-default-features --bin aira-csv-inspect
```

## Docker

```powershell
docker build -t aira-parser:local parser
docker run --rm aira-parser:local info
docker compose -f parser/infra/docker-compose.yml --profile app run --rm aira insights
```

Shared datasets (`customers-100000.csv`, `customers-2000000.zip`) live in `../strategies/files/sheets/` and generated Markdown insights write to `../strategies/results/insights.md` (with JSON reports under `parser/reports/`).
