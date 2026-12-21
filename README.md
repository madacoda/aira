<div align="center">
  <img src="apps/receipt-platform/public/brand/aira-icon.svg" alt="AIRA icon" width="96" height="96" />
  <h1>AIRA</h1>
  <p>Local food receipt AI, plus a fast CSV parser with vector search.</p>
  <p>
    <a href="https://youtu.be/CyPELKgOsI4">Demo video</a> ·
    <a href="https://aira.madacoda.dev">Live app</a> ·
    <a href="answer.txt">Engineering answers</a>
  </p>
</div>

Two standalone projects live in this repo and share sample datasets and docs under `strategies/`:

- **[`parser/`](parser/README.md)** (Python 3.11, Rust, DuckDB, Qdrant): Parses small (`100k` rows) and large (`2M` rows, BZip2 ZIP) CSV files while keeping memory flat. Compares how file-splitting strategies trade off speed and disk I/O on small vs. large files, and runs a self-hosted Qdrant vector store with from-scratch cosine similarity (no high-level math libraries) to add semantic search and near-duplicate detection on top of tabular insights. Also builds the standalone `aira-csv-inspect` binary used by the web app.
- **[`apps/receipt-platform/`](apps/receipt-platform/README.md)** (Bun `1.3.8`, Next.js `16`, Python `3.12`, PostgreSQL 17 + `pgvector`): A local food receipt app with no cloud API keys required. Upload receipt photos or PDFs, extract line items with OpenCV and RapidOCR (Tesseract fallback), check receipt math (including Indonesian `PB1`/`PPN` rules), store spending insights in PostgreSQL, ask questions in English or Indonesian through a read-only 7-tool assistant, and inspect CSV or ZIP files in the browser. Supports optional local Ollama or Docker Model Runner.

## Run the Food Receipt App

```powershell
cd apps/receipt-platform
Copy-Item .env.example .env
docker compose up --build -d
curl.exe -fsS http://127.0.0.1:3000/api/health
```

Open `http://127.0.0.1:3000`. See [`apps/receipt-platform/README.md`](apps/receipt-platform/README.md) for demo seeding, optional local Ollama or Docker Model Runner setup, local Bun development (including the Next.js dev lock), and tests.

## Run the CSV Parser & Vector Pipeline

```powershell
cd parser
docker compose -f infra/docker-compose.yml up -d qdrant
uv sync --python 3.11 --group dev
uv run maturin develop --release
uv run aira all
uv run pytest -q
```

To enable native Rust ZIP/BZip2 streaming in the web app's `/tools/parser-insight` page, build the standalone binary (no Python DLL required):

```powershell
cargo build --manifest-path parser/Cargo.toml --release --no-default-features --bin aira-csv-inspect
```

See [`parser/README.md`](parser/README.md) for all CLI commands and Docker usage.

## Datasets & Privacy

Large CSV/ZIP fixtures (`customers-2000000.zip` and `customers-2000000.csv`, both over 100 MiB) and third-party receipt photos under `strategies/files/receipts/` (mixed licenses and potential PII) are gitignored. Check [`strategies/files/receipts/SOURCES.md`](strategies/files/receipts/SOURCES.md) for dataset origins, or run `bun run db:seed` inside `apps/receipt-platform/` to create 7 synthetic demo receipts.

## CI/CD & Docs

- CI pipelines: [Parser CI](.github/workflows/parser-ci.yml), [Receipt Platform CI](.github/workflows/receipt-platform-ci.yml), [GitLab CI](.gitlab-ci.yml)
- Architecture: [Architecture & Ops Docs](strategies/documentations/README.md)
