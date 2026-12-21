# Stack Research & Architecture Blueprint — CSV Parsing, Low-Memory Streaming, File Splitting, Vector Search & Automated Insights

> **Document Path:** `C:\laragon\www\aira\strategies\tasks\todo-research-stack-parser.md`  
> **Status:** Implemented, Refactored (SOLID × Ponytail), Verified & Audited (Goals 1–4 + Modular Zero-LLM `aira insights` Service; Windows Host & Docker Linux Parity Verified)  
> **Updated:** 2026-12-19  
> **Source Integrity:** `customers-100000.csv` (`17,317,579` bytes) and `customers-2000000.zip` (`109,965,875` bytes) preserved untouched; `.tmp/customers-2000000.csv` removed after runs.  
> **Companion Blueprint:** [todo-research-stack-app.md](todo-research-stack-app.md) covers Goal 5 (isolated under `apps/receipt-platform/`).

---

## 1. Executive Summary & Final Hybrid Stack

This workspace implements Goals 1–4 plus the modular zero-LLM `aira insights` service using the Python + Rust hybrid model: **Python 3.11 (`uv`) + DuckDB `2.0.1` + Model2Vec** for fast iteration and SQL analytics, backed by a **zero-math-crate Rust extension (`aira._aira_core`, `PyO3 0.23` + `maturin 1.16`, `-O3`, thin LTO)** and **self-hosted Docker Qdrant `1.20.4`**.

| Scope | Implemented Stack & Primary Modules | Latest Verified Result |
| :--- | :--- | :--- |
| **Core Runtime** | Python `3.11.9` (`uv 0.10.8`) + Rust `1.93.1` (`PyO3 0.23` / `maturin 1.16`) | Release wheel (`14` Rayon threads host / `4` Docker, `math_crates: []`); `uv` `cache-keys` rebuild on `src/**/*.rs`; `0` direct `httpx` deps/imports |
| **Goal 1 — `customers-100000.csv`** | DuckDB `2.0.1` (`TEMP TABLE`, `threads=4`) — [goal1_insights.py](../../python/aira/goal1_insights.py) delegating to [tabular.py](../../python/aira/analysis/tabular.py) | `550.85 ms` (`554.29 ms` baseline), `0` nulls, `33,083` quoted-comma fields, `5` dup emails, `Congo=835`, `Korea=820`, `2022` normalized `113.36/day` |
| **Goal 2 — `customers-2000000.zip`** | Tier A: Rust [stream_csv.rs](../../src/stream_csv.rs) (`zip` BZip2 + `ByteRecord` + `16 KB` HLL + Space-Saving)<br>Tier B: DuckDB `2.0.1` (`192MB` cap, `threads=2`, spillable `GROUP BY`) — [goal2_streaming.py](../../python/aira/goal2_streaming.py) | Tier A: `25.72 MB` standalone (`+4.11 MB` delta, `-3.47 MB` drift, `0 MB` extra disk), exact parity `True`, HLL err `0.134%–0.389%`<br>Tier B: `4.04 s`, `255.07 MB` peak RSS, `1,249` dup email groups |
| **Goal 3 — Small vs. Large Splitting** | OCP `SplitStrategy` harness — [goal3_splitting.py](../../python/aira/goal3_splitting.py) + [split_bench.rs](../../src/split_bench.rs) | 100k (`17.32 MB`): Virtual Rust `9.62 ms` (`1x` I/O) vs Phys `55.28 ms` (`3x` I/O) vs Py `182.44 ms`<br>2M (`349.42 MB`): Virtual Rust `117.33 ms` (`2.98 GB/s`, `1x` I/O, `+0.35 MB` RSS) vs Phys `1,011.91 ms` (`3x` I/O) vs Py `3,824.38 ms` |
| **Goal 4 — Self-Hosted Qdrant & Zero-Lib Cosine** | Docker Compose `aira-qdrant` (`1.20.4`, named volume `infra_qdrant_storage`, `1536m` cap, API key, `/dashboard` `200`) + [qdrant_store.py](../../python/aira/qdrant_store.py) + [cosine.rs](../../src/cosine.rs) (`VectorMatrix`) + [cosine_py.py](../../python/aira/cosine_py.py) | `100,000` HNSW-indexed `256d` vectors (`on_disk: true`, `int8` SQ `always_ram: true`); `|Rust - Python| = 0.000e+00`; `|Custom - Qdrant| = 1.249e-07`; Recall@10 `94.80%`, Recall@50 `88.48%`; Rust Rayon `3.03 ms` (`1,212.4x` vs pure Python) |
| **Automated Insights Service (`aira insights`)** | Modular zero-LLM [python/aira/analysis/](../../python/aira/analysis/) (`tabular`, `cross_scale`, `vector_space`, `AnalysisService`, `renderer.py`) | Host `48.99 s` / Docker Linux `46.93 s`; `CRITICAL:1, WARN:8, INFO:8`; exact parity on tabular/cross-scale/HLL/findings; `max |custom - qdrant| = 1.226e-07`; auto-writes [insights.json](../../reports/insights.json) and [insights.md](../results/insights.md) |

### Implemented Pipeline Flow

```mermaid
flowchart LR
    subgraph Sources["Immutable Local Sources"]
        S1["customers-100000.csv (17.32 MB)"]
        S2["customers-2000000.zip (104.87 MiB, BZip2 Method 12)"]
    end

    subgraph Core["Native Rust Extension (aira._aira_core)"]
        RS["stream_csv.rs (O(1) ByteRecord + HLL + Space-Saving)"]
        SB["split_bench.rs (Rayon Virtual Ranges + Ring Buffer)"]
        RC["cosine.rs (Zero-Crate f64 Cosine + VectorMatrix)"]
    end

    subgraph Services["Python 3.11 + DuckDB + Model2Vec"]
        G1["goal1_insights.py"]
        G2["goal2_streaming.py (Tier A + Tier B 192MB Spill)"]
        G3["goal3_splitting.py (4 OCP Strategies)"]
        G4["goal4_vector.py + search_service.py"]
        AN["analysis/ (tabular + cross_scale + vector_space)"]
        CP["cosine_py.py (stdlib math only)"]
    end

    subgraph VectorDB["Docker Compose (infra/docker-compose.yml)"]
        QD["aira-qdrant 1.20.4 (named volume qdrant_storage, 1536m)"]
    end

    subgraph Outputs["Generated Reports"]
        REP["reports/ (JSON, JSONL, MD)"]
        RES["strategies/results/insights.md"]
    end

    S1 --> G1 --> REP
    S1 --> G3 --> REP
    S1 --> AN
    S2 --> RS --> G2 --> REP
    S2 --> SB --> G3
    S2 --> AN
    S1 --> G4 --> QD
    S2 --> G4
    QD -->|"stdlib http.client + with_vector"| RC
    QD -->|"parity audit"| CP
    AN --> QD
    AN --> REP
    AN --> RES
```

---

## 2. Stack Selection Rationale & Environment Baseline

### Hardware, Host Runtime & Docker Constraints
- **Workstation:** Intel Core Ultra 5 245K (`14` cores / `14` threads), `31.71 GB` RAM, Windows PowerShell 5.1 (`C:\laragon\www\aira`).
- **Python Environment:** CPython `3.11.9` isolated in `.venv` via `uv 0.10.8` (secondary Miniconda `3.13.12` ignored). Compiled extensions (`aira._aira_core`, `model2vec-rs`, `pydantic-core`, `tokenizers`, C++ `duckdb 2.0.1`) bypass CPython bytecode loops and release the GIL.
- **Docker Engine (`29.10.1`, Compose `v5.8.1`):** Runs inside a `3.825 GiB` WSL2 VM shared with 19 other containers on this host. Container caps are pinned at `1536m` for `aira-qdrant` and `1024m` for the `aira` Linux runner (`535 MB` image compiling Linux `_aira_core.so` natively). Full 2M-row HNSW indexing inside Docker requires raising `.wslconfig` memory to `>= 8 GB` first.

### Why Python + Rust (`PyO3`) Hybrid Beat Single-Language Options

| Toolchain | CSV / OLAP (20%) | Low-Memory RSS (25%) | BZip2-ZIP (10%) | Local Embeddings (20%) | Zero-Lib Cosine (15%) | Velocity (10%) | Score (/ 5.00) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Python 3.11 (`uv`) + DuckDB** | 5/5 | 4/5 | 5/5 | 5/5 | 4/5 | 5/5 | **4.60** |
| **Rust 1.93 (`cargo`)** | 4/5 | 5/5 | 4/5 | 3/5 | 5/5 | 3/5 | **4.15** |
| **Go 1.25** | 3/5 | 4/5 | 5/5 | 2/5 | 4/5 | 4/5 | 3.55 |
| **Node.js 24 / Bun 1.3** | 2/5 | 2/5 | 2/5 | 3/5 | 3/5 | 4/5 | 2.55 |
| **PHP 8.3 (Laragon)** | 1/5 | 2/5 | 2/5 | 1/5 | 2/5 | 3/5 | 1.70 |

Pairing Python orchestration (`duckdb`, `model2vec`, `pytest`) with a small Rust extension (`src/`) delivers Rust-level streaming RSS, parallel splitting, and millisecond cosine scans without sacrificing fast analytical SQL or embedding iteration.

### Critical Environment Gotchas Resolved
1. **Filename discrepancy & PKZIP Method `12` (BZip2, Version 46):** The prompt mentions `customer-100000.csv`, while disk holds `customers-100000.csv` (`17,317,579` B). `customers-2000000.zip` (`109,965,875` B -> `349,416,788` B CSV) uses BZip2 Method `12`, which breaks PowerShell `Expand-Archive` and .NET `ZipFile`. Handled natively by Rust `zip` (`bzip2` feature) and Python stdlib `zipfile`.
2. **RFC 4180 embedded commas:** `33,083` fields in 100k (`33.08%`) and `665,839` fields in 2M contain commas inside quotes (`A, B and C` company template). Naive `split(',')` corrupts roughly a third of all records; every parser and splitter enforces RFC 4180 state validation.
3. **Windows Docker / WSL2 NTFS bind-mount trap:** Binding `C:\...` into `/qdrant/storage` risks mmap and file-lock failures. [docker-compose.yml](../../infra/docker-compose.yml) enforces the Linux ext4 named volume `qdrant_storage:/qdrant/storage`.
4. **Windows idle HTTP keep-alive closes:** Qdrant closes idle REST sockets during multi-second gRPC upserts (`WinError 10053`). `_KeepAliveJsonHttp` in [qdrant_store.py](../../python/aira/qdrant_store.py) reconnects once on `(RemoteDisconnected, CannotSendRequest, ConnectionError)`.
5. **DuckDB `2.0.1` memory cap on 2M CSV:** Concurrent multi-column `COUNT(DISTINCT)` OOMed at `128MB`. Switched Tier B to `192MB` (`threads=2`, sequential spillable radix-partitioned `GROUP BY 1`) and `256MB` for the 100k-vs-2M cross-dataset join inside `cross_scale.py`.

---

## 3. Implemented Technical Specifications & Measured Results

### Goal 1 — `customers-100000.csv` Profiling (`duckdb 2.0.1`)
- **Geometry & Integrity:** `17,317,579` B, UTF-8 without BOM, CRLF, `100,000` rows x `12` columns, `0` nulls, contiguous `Index` `1..100,000`, `880/880` calendar days (`2020-01-01` to `2022-05-29`), row length p50/p95/p99/max captured in [insights_100k.json](../../reports/insights_100k.json).
- **Keys:** `Customer Id` `100,000` unique (`0` duplicates, fixed 15 chars). `Email` `99,995` unique (`5` duplicate groups).
- **Synthetic Forensics:** `Email == Website` domain matches `19 / 100,000` (`0.019%`). Name inside email local-part: `331 / 100,000` (`0.331%` — `181` first name, `150` last name). Company grammar splits into uniform thirds (`33,466` hyphenated, `33,083` three-name quoted-comma, `33,451` across 6 suffixes: `Group` `5,641`, `Ltd` `5,616`, `LLC` `5,580`, `and Sons` `5,551`, `PLC` `5,548`, `Inc` `5,515`). Phone 1 shapes: `(XXX)...` `20,202` (`20.2%`), `XXX.XXX.XXXX` `20,035` (`20.0%`), `XXX-XXX-XXXX` `19,999` (`20.0%`), `+1-XXX-...` `15,951` (`16.0%`), `001-XXX-...` `15,920` (`15.9%`), `digits_or_other` `7,893` (`7.9%`); extensions: Phone 1 `59,954` (`59.95%`), Phone 2 `60,090` (`60.09%`).
- **Skew & Right-Censoring:** `243` countries (mean `411.52`, std `42.6`), outliers Z > 3: `Congo` `835` (`+9.94σ`), `Korea` `820` (`+9.59σ`). Raw `2022` (`16,891`) ends May 29 (`149` days); normalized rate is flat (`114.48/day` 2020, `112.91/day` 2021, `113.36/day` 2022).

### Goal 2 — Low-Memory `customers-2000000.zip` Parsing
- **Tier A (Rust O(1) Direct BZip2-ZIP Stream):** Reuses one `csv::ByteRecord` buffer with `0 MB` extra disk, exact low-cardinality maps, `16 KB` HyperLogLog (`p=14`, `16,384` registers), and Space-Saving (`k=512`). Measured `25.72 MB` peak RSS standalone (`53.82 MB` inside `aira all` after DuckDB loaded), `+4.11 MB` delta, `-3.47 MB` steady-state drift (`20% -> 100%`), `18.7–21.9 s` (single-threaded BZip2 decode bound).
- **Tier B (DuckDB Bounded Out-of-Core Exact OLAP):** `memory_limit='192MB'`, `preserve_insertion_order=false`, `threads=2`, sequential spillable `GROUP BY 1`. Completed in `4.04 s` at `255.07 MB` peak RSS.
- **Exact Parity & HLL Accuracy:** `2,000,000` rows, `0` nulls, `665,839` quoted-comma fields, `Congo=16,208`, `Korea=16,240`, `881/881` days (`2020-01-01` to `2022-05-30`), `Customer Id` `0` duplicates, `Email` `1,998,750` unique (`1,249` duplicate groups: `1,248` pairs + `1` triple `meagan67@graham.com`). HLL relative error stayed `0.134%–0.389%` (theoretical `p=14` std error `~0.81%`). Full telemetry in [memory_profile_2m.jsonl](../../reports/memory_profile_2m.jsonl).

### Goal 3 — Small vs. Large File Splitting Benchmark

| Strategy | 100k (`17.32 MB`) | 2M (`349.42 MB`) | Disk I/O Amp | 2M RSS Delta |
| :--- | ---: | ---: | ---: | ---: |
| Single-pass Python (`csv.reader`) | `182.44 ms` | `3,824.38 ms` | `1.0x` | `+0.02 MB` |
| Rust ring-buffer stream | `77.70 ms` | `1,354.94 ms` | `1.0x` | `+4.01 MB` |
| Rust virtual byte-ranges (8 threads) | `9.62 ms` | `117.33 ms` (`2.98 GB/s`) | `1.0x` | `+0.35 MB` |
| Physical file sharding (8 shards) | `55.28 ms` | `1,011.91 ms` | `3.0x` | `+0.49 MB` |

- Small files fit in RAM and OS page cache, so splitting adds coordination and disk overhead with zero payoff.
- Physical sharding triples disk I/O (`read -> write -> re-read`) and was `8.6x` slower than virtual byte-ranges on `349.42 MB`. Use physical shards only for multi-machine fan-out or restartable checkpoints.
- `split_bench.rs` guards against CRLF splits, validates full-line quote parity by scanning back to the preceding `\n`, and enforces strict 12-column records per chunk (failing fast on quoted multiline records). BZip2 `.zip` entries are not byte-range seekable in standard readers; stream sequentially or transcode once to Parquet / seekable Zstd.

### Goal 4 — Self-Hosted Qdrant & Zero-Library Cosine Similarity
- **Deployment:** `aira-qdrant` (`qdrant/qdrant:latest` `v1.20.4`, `healthy`, `127.0.0.1:6333/6334`, named volume `infra_qdrant_storage`, `mem_limit: 1536m`, API key enabled returning `401` unauthenticated, CORS disabled, `/dashboard` HTTP `200`). Idle RAM `106.5 MiB / 1.5 GiB` (`209.9 MiB` indexing peak), `0` WARN/ERROR logs. Persistence verified across `docker compose restart qdrant`. Native `qdrant.exe` fallback remains in [qdrant_deploy.py](../../python/aira/qdrant_deploy.py) for environments without Docker.
- **Storage & Capacity Math (`256d` `minishlab/potion-base-8M`):**
  - `100,000` vectors (`customers_100k`): `97.66 MiB` raw `float32` (`on_disk: true`), `24.41 MiB` `int8` SQ (`always_ram: true`, `quantile: 0.99`), `rescore: true` (`oversampling: 2.0`), `default_segment_number: 2`, `indexed_vectors_count = 100,000`, integer `Index` as point ID (never `Email`). Snapshot verified (`226.4 MB`).
  - `2,000,000` vectors projection: `1.91 GiB` raw `float32`, `488.28 MiB` `int8` SQ (`~1.5–2.5 GiB` working RAM with HNSW + payload). BZip2-ZIP 10k-row streaming probe ran at `17,092.1 rows/s` (`~1.95 min` projected for full 2M, `300.09 MB` client RSS).
- **Zero-Library Cosine Spec:**
  - [cosine_py.py](../../python/aira/cosine_py.py) uses stdlib `math` only (verified in a fresh subprocess rejecting `numpy`, `scipy`, `sklearn`, `torch`, `faiss`, `polars`, `duckdb`). [cosine.rs](../../src/cosine.rs) uses zero math crates (`std` + `f64::sqrt` only) plus contiguous `VectorMatrix`.
  - Both accumulate in `f64`, scale by `max_abs` (safe at `1e200` / `1e-200`), reject `NaN`/`Inf`/length mismatch, handle zero-norm explicitly (`0.0`), and clamp to `[-1.0, 1.0]`.
  - Live audit (50 queries over stdlib `http.client`): `max |Rust - Python| = 0.000e+00`, `max |Custom - Qdrant| = 1.249e-07`, Recall@10 `94.80%`, Recall@50 `88.48%`, Qdrant p50 `8.61 ms` / p95 `13.13 ms`. Brute-force 100k x 256d scan: Python `3.68 s` (proj.), Rust single-thread `36.55 ms` (`100.7x`), Rust Rayon parallel `3.03 ms` (`1,212.4x`).

### Automated Zero-LLM Insights Service (`aira insights`)
- **Modules ([python/aira/analysis/](../../python/aira/analysis/)):** `TabularIntegrityAnalyzer` (`tabular`), `CrossScaleAnalyzer` (`cross_scale`), `VectorSpaceAnalyzer` (`vector_space`), composed by `AnalysisService` (`--only`, `--no-vector`, severity ordering `CRITICAL -> WARN -> INFO`), rendered by `renderer.py` to [insights.json](../../reports/insights.json) and [insights.md](../results/insights.md) with zero LLM involvement.
- **Additional Automated Findings:**
  - Cross-dataset relationship: `0` `Customer Id` overlap, `113` `Email` overlap, `1` day max-date delta (independent synthetic runs).
  - Cardinality saturation (20x rows): `Cities` `49,154 -> 119,928` (`2.44x`, elasticity `0.122`), `Companies` `71,994 -> 1,158,713` (`16.09x`), `Email Domains` `38,322 -> 592,802` (`15.47x`).
  - Empirical anisotropy A/B (`n=500` pairs): with static labels mean `0.5755` vs raw values only `0.1327` (`4.34x` reduction).
  - NN-1 feature attribution (`n=150`): `61/150` (`40.7%`) share exact `Country` vs `0.42%` random baseline (`97.8x` lift), `Company` `0.7%`, `City` `0.0%`, `Subscription Year` `63.3%`. Top synthetic near-duplicate: `0.8562` (`Rowe Ltd` / `Rowe Group`, `Bouvet Island`).
- **Host vs. Docker Linux Parity:** Host `48,992.2 ms` vs Docker Linux `46,929.3 ms`; exact match on all tabular, cross-scale, HLL, and `findings` (`CRITICAL:1, WARN:8, INFO:8`); identical `max |custom - qdrant| = 1.226e-07`.

---

## 4. SOLID Principles Matrix, Ponytail Scoreboard & Debt Ledger

### SOLID Matrix

| Principle | Where Applied | Proof |
| :--- | :--- | :--- |
| **S — Single Responsibility** | Rust: `schema.rs`, `sketches.rs`, `cosine.rs`, `stream_csv.rs`, `split_bench.rs`, `lib.rs`. Python: `config.py`, `ports.py`, `csv_io.py`, `reporting.py`, `qdrant_deploy.py`, `qdrant_store.py`, `embedder.py`, `telemetry.py`, `search_service.py`, `verify.py`, `analysis/*`, `goal1..4_*.py`, `cli.py`. | Each module owns one axis of change (`renderer.py`/`reporting.py` change formatting without touching DuckDB/Qdrant). |
| **O — Open / Closed** | `goal3_splitting.benchmark_strategies()` accepts `Sequence[SplitStrategy]`; `analysis.service.AnalysisService` accepts `Sequence[Analyzer]` with `--only`. | `test_goal3_ocp_accepts_custom_split_strategy`, `test_analysis_service_ocp_and_only_filter`. |
| **L — Liskov Substitution** | `TextEmbedder`, `SplitStrategy`, and `CosineFn` implementations honor matching empty-input, error, unit-norm, and return contracts. | `test_cosine.py` (parametrized Rust + Python) and `test_text_embedder_lsp_contract`. |
| **I — Interface Segregation** | `ports.py` separates read-only `VectorReader`, read/write `VectorStore`, lifecycle (`qdrant_deploy.py`), and scalar `CosineFn` vs batch `VectorMatrix`. | `_InMemoryVectorStore` and `_OfflineVectorStore` implement only the small Protocols they need. |
| **D — Dependency Inversion** | `goal4_vector.run_goal4()` accepts `VectorStore`/`TextEmbedder`/`CosineFn`; `search_service.find_near_duplicates()` and `VectorSpaceAnalyzer` depend on `VectorReader`; `cli.py` wires concrete defaults. | `test_goal4_dip_runs_completely_offline_with_fake_store`, `test_full_analysis_service_offline_end_to_end`. |

### Ponytail Gain Scoreboard

| Change | Before | After | Measured Gain |
| :--- | :--- | :--- | :--- |
| **Zero-boxing Rust `VectorMatrix`** ([cosine.rs](../../src/cosine.rs)) | Copied `100k x 256d` Python `list[float]` per query (`82.28 ms` par / `103.68 ms` seq) | Contiguous `Vec<f32>` retained in Rust (`3.03–3.83 ms` par / `27.52 ms` seq) | `21.5x` faster parallel (`3.8x` seq), `1,212.4x` vs pure Python |
| **Direct HTTP client** ([qdrant_store.py](../../python/aira/qdrant_store.py)) | Direct `httpx>=0.28` dependency in `pyproject.toml` | Stdlib `http.client` keep-alive w/ reconnect | `-1` direct dep, `0` direct `httpx` imports across `python/aira/**/*.py` |
| **DRY `goal1_insights.py`** ([goal1_insights.py](../../python/aira/goal1_insights.py)) | `228` lines duplicating DuckDB SQL queries | `35` lines reusing `analysis.tabular.profile_customers_csv()` | `-193` duplicate lines, identical Goal 1 schema |
| **Goal 3 virtual byte-ranges (2M)** | `149.56 ms` | `117.33 ms` (`2.98 GB/s`, `1.0x` I/O, `+0.35 MB` RSS) | `32.6x` faster than Python, `8.6x` faster than physical sharding |
| **Automated test coverage** | 9 Rust tests, 26 pytest | `11` Rust tests, `39` pytest (`0` skipped) | Full DIP/OCP/LSP/rule-engine/zero-`httpx`/Docker E2E coverage |

### Harvested `ponytail:` Debt Ledger (8 Items)

| Location | Deliberate Simplification / Ceiling | Upgrade Path |
| :--- | :--- | :--- |
| [src/cosine.rs](../../src/cosine.rs#L303) | `VectorMatrix` keeps raw `f32` corpus in RAM (`~1.91 GiB` at 2M x 256d) | Memory-mapped file-backed scan above `10M` vectors |
| [src/sketches.rs](../../src/sketches.rs#L75) | `SpaceSavingTopK` uses `O(k)` min-scan (`k=512`, `~1 µs`) | Min-heap if capacity `> 4096` |
| [python/aira/analysis/cross_scale.py](../../python/aira/analysis/cross_scale.py#L169) | Extracts 2M BZip2 ZIP to `.tmp` for bounded DuckDB cross-join and deletes in `finally` | One-time Zstd Parquet sink for repeated analytical passes |
| [python/aira/analysis/vector_space.py](../../python/aira/analysis/vector_space.py#L148) | Live NN attribution scrolls `nn_sample_size` points (`150`) for fast diagnostics | Full-corpus batch audit if exact global NN graph is required |
| [python/aira/goal2_streaming.py](../../python/aira/goal2_streaming.py#L30) | DuckDB Tier B uses `192MB` cap with sequential spillable `GROUP BY` | One-time Zstd Parquet sink for repeated analytical passes |
| [python/aira/qdrant_deploy.py](../../python/aira/qdrant_deploy.py#L86) | Native `qdrant.exe` fallback for Windows dev when Docker daemon is stopped | Linux containers / Kubernetes in production |
| [python/aira/qdrant_store.py](../../python/aira/qdrant_store.py#L17) | Sync stdlib `http.client` keep-alive keeps zero direct HTTP deps | `httpx` / `aiohttp` pool if `> 50` concurrent async clients |
| [pyproject.toml](../../pyproject.toml) | `qdrant-client` used only for gRPC bulk upsert (pulls `httpx` transitively via `[http2]`) | Replace with generated protobuf gRPC stubs to drop transitive `httpx` |

---

## 5. Actual Repository Layout & CLI Reference

```text
aira/
├── Cargo.toml / Cargo.lock              # PyO3 0.23, csv, zip (bzip2/deflate), rayon — zero math crates
├── pyproject.toml / uv.lock             # duckdb, psutil, model2vec, qdrant-client (0 direct httpx)
├── Dockerfile                           # 2-stage Linux build compiling _aira_core.so (535 MB image)
├── infra/
│   ├── docker-compose.yml               # aira-qdrant (named volume, 1536m) + aira runner (1024m)
│   └── qdrant_config.yaml               # Native Windows qdrant.exe fallback config
├── src/                                 # Rust extension aira._aira_core (6 files, 1,569 lines)
│   ├── lib.rs             (203 lines)   # Thin PyO3 FFI + VectorMatrix pyclass
│   ├── schema.rs          (111 lines)   # Single-source CSV indices, URL/email & ZIP helpers
│   ├── sketches.rs        (152 lines)   # FNV-1a+SplitMix64 HLL (16 KB) & Space-Saving Top-K
│   ├── cosine.rs          (448 lines)   # Zero-crate f64 cosine + VectorMatrix + Rayon Top-K
│   ├── stream_csv.rs      (281 lines)   # O(1) reused ByteRecord BZip2-ZIP streamer
│   └── split_bench.rs     (374 lines)   # Rayon virtual byte-range + bounded ring-buffer splitter
├── python/aira/                         # Python layer (24 .py files, 4,279 lines)
│   ├── __init__.py          (6 lines)
│   ├── _aira_core.pyi                   # Type stubs incl. VectorMatrix
│   ├── config.py           (77 lines)   # CustomerCol, WorkspacePaths, QdrantConfig
│   ├── ports.py           (114 lines)   # Pure-stdlib Protocols (VectorReader, VectorStore, etc.)
│   ├── csv_io.py           (98 lines)   # Unified .csv / BZip2 .zip row iterator & profile formatters
│   ├── cosine_py.py       (121 lines)   # Zero-dependency pure-Python cosine (stdlib math only)
│   ├── embedder.py         (78 lines)   # Model2Vec + deterministic char n-gram fallback (LSP)
│   ├── qdrant_deploy.py   (172 lines)   # Docker named-volume / native qdrant.exe lifecycle
│   ├── qdrant_store.py    (223 lines)   # Stdlib http.client keep-alive + gRPC VectorStore adapter
│   ├── reporting.py       (215 lines)   # Goal 1–4 JSON + Markdown presentation
│   ├── telemetry.py       (137 lines)   # Background psutil RSS / peak_wset sampler
│   ├── goal1_insights.py   (35 lines)   # Thin wrapper reusing analysis.tabular.profile_customers_csv
│   ├── goal2_streaming.py (188 lines)   # Tier A Rust O(1) + Tier B DuckDB 192MB spill
│   ├── goal3_splitting.py (226 lines)   # OCP SplitStrategy benchmark (4 concrete strategies)
│   ├── goal4_vector.py    (315 lines)   # DIP pipeline + VectorMatrix + parity/Recall@K audit
│   ├── search_service.py  (124 lines)   # Live reranked search + VectorReader near-dupes
│   ├── verify.py          (175 lines)   # 4-pillar end-to-end verification audit
│   ├── cli.py             (212 lines)   # Lazy-import composition root CLI
│   └── analysis/                        # Modular zero-LLM insights service (7 files, 1,763 lines)
│       ├── __init__.py     (38 lines)
│       ├── models.py       (95 lines)   # Finding, AnalyzerOutput, AnalysisContext, Analyzer Protocol
│       ├── tabular.py     (528 lines)   # DuckDB profiler + synthetic/skew/censoring rules
│       ├── cross_scale.py (440 lines)   # Rust O(1) + bounded DuckDB 100k-vs-2M overlap & saturation
│       ├── vector_space.py(314 lines)   # Anisotropy A/B, NN attribution, near-dupes, HNSW health
│       ├── service.py     (119 lines)   # AnalysisService orchestrator (--only / severity sorting)
│       └── renderer.py    (229 lines)   # Deterministic JSON + plain Markdown renderer
├── tests/                               # 39 pytest tests (0 skipped) + 11 Rust unit tests
│   ├── test_cosine.py
│   ├── test_stream_csv.py
│   ├── test_splitting.py
│   ├── test_qdrant_e2e.py
│   ├── test_analysis_service.py
│   └── test_solid_architecture.py
├── reports/                             # insights.json, insights_100k.*, streaming_2m.*,
│                                        # memory_profile_2m.jsonl, splitting_benchmark.*, vector_parity_recall.*
└── strategies/
    ├── results/
    │   ├── parser.md                    # Concise summary of Goals 1–4
    │   └── insights.md                  # Auto-generated zero-LLM insights report
    └── tasks/
        ├── todo-research-stack-parser.md # This blueprint
        └── todo-research-stack-app.md    # Goal 5 blueprint (isolated under apps/receipt-platform/)
```

### CLI Reference (Host & Docker Linux)

| Command | Purpose |
| :--- | :--- |
| `uv run aira info` | Print compiled Rust engine profile, Rayon thread count, and `math_crates: []` |
| `uv run aira goal1` / `goal2` / `goal3` / `goal4` / `all` | Run individual goal pipelines or Goals 1–4 sequentially |
| `uv run aira qdrant status\|up\|down\|snapshot` | Manage self-hosted Qdrant lifecycle and collection snapshots |
| `uv run aira search "<query>" --country Japan --year 2021` | Live filtered Qdrant query reranked with zero-lib cosine |
| `uv run aira near-dupes --sample 100 --threshold 0.70` | Mine near-duplicate profile pairs via `VectorReader` |
| `uv run aira insights [--only tabular,cross_scale,vector_space] [--no-vector]` | Run modular zero-LLM analysis service and write `reports/insights.json` + `strategies/results/insights.md` |
| `uv run aira verify` | Execute 4-pillar audit (sources, 3-way 100k parity, zero-lib cosine import ban, live Qdrant) |
| `docker compose -f infra/docker-compose.yml --profile app run --rm aira <cmd>` | Run any CLI subcommand (e.g., `insights`, `verify`) inside the Linux container against `http://qdrant:6333` |

---

## 6. Verification Checklist & Risk Register

### Completed Verification
- [x] `cargo clippy --all-targets -- -D warnings` — `0` warnings, `0` errors
- [x] `cargo test --lib` — `11 passed, 0 failed`
- [x] `uv run pytest -v` — `39 passed, 0 failed, 0 skipped` (incl. offline DIP/OCP/LSP, rule engines, recursive `rglob("*.py")` zero-`httpx` guard, live Docker Qdrant E2E)
- [x] `uv run aira all` — Goal 1 (`554.29 ms` baseline / `550.85 ms` refactored), Goal 2 (`2M` exact parity `True`, drift `-3.47 MB`), Goal 3 (`2M` virtual byte-range `117.33 ms`, parity `True`)
- [x] `uv run aira goal4` — Docker Compose `aira-qdrant` `1.20.4` (`healthy`, `100,000` HNSW-indexed vectors, API key enforced, `/dashboard` `200`, snapshot `226.4 MB` verified), `|Rust - Python| = 0.000e+00`, `|Custom - Qdrant| = 1.249e-07`, Recall@10 `94.80%`, Recall@50 `88.48%`
- [x] `uv run aira insights` (host `48.99 s`) & Docker Linux (`46.93 s`) — exact parity on tabular, cross-scale, HLL, and findings (`CRITICAL:1, WARN:8, INFO:8`), `max |custom - qdrant| = 1.226e-07`; generated [insights.json](../../reports/insights.json) and [insights.md](../results/insights.md)
- [x] `uv run aira verify` (host) & Docker Linux `aira verify` — both `all_passed: true` (`aira-qdrant` `healthy`, `106.5 MiB / 1.5 GiB`, `0` WARN/ERROR logs)
- [x] Source & workspace hygiene — `customers-100000.csv` (`17,317,579` B) and `customers-2000000.zip` (`109,965,875` B) untouched, `.tmp/customers-2000000.csv` removed, 8 `ponytail:` debt items harvested

### Risk Register (Mitigations Applied)

| Risk | Severity | Status / Mitigation |
| :--- | :---: | :--- |
| Windows NTFS bind-mount corrupts Qdrant mmap files | Critical | Mitigated — named volume `qdrant_storage:/qdrant/storage` in `infra/docker-compose.yml` |
| WSL2 Docker VM RAM ceiling (`3.825 GiB` shared) | High | Mitigated — `1536m` cap on `aira-qdrant`, `1024m` on `aira`; raise `.wslconfig` to `>= 8 GB` before full 2M Docker HNSW |
| PowerShell `Expand-Archive` fails on BZip2 Method 12 | High | Mitigated — Rust `zip` (`bzip2`) and Python stdlib `zipfile` |
| Naive comma split corrupts `~33%` of rows | High | Mitigated — strict RFC 4180 parsers + quote-parity boundary checks |
| Unbounded `set()` / `Counter()` OOMs 2M stream | High | Mitigated — fixed 16 KB HLL + Space-Saving (`k=512`) in Tier A; bounded spillable DuckDB in Tier B |
| `float64` overflow/underflow in zero-lib cosine | Medium | Mitigated — `max_abs` scaling, `isfinite`/zero-norm guards, clamping, subprocess import ban |
| Duplicate `Email` used as Qdrant point ID | High | Mitigated — integer `Index` used as point ID across ingest and verification |
| API key sent over plaintext HTTP (`UserWarning`) | Low | Accepted for localhost/Docker-internal dev; terminate TLS before exposing off-host |
