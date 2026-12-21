# Results Summary

Short answers for all four tasks, backed by runs on this machine. Full raw outputs live under `reports/`.

## 1. Parse `customers-100000.csv` and extract insights

Note: the file on disk is plural (`customers-100000.csv`, 17.32 MB, 100,000 rows, 12 columns). Parsed with DuckDB 2.0.1 in 554.29 ms at 95.38 MB peak RSS.

- Data quality: 0 nulls. 33,083 fields contain embedded commas inside quotes, so naive `split(",")` corrupts about a third of the file.
- Keys: `Customer Id` is unique across all 100,000 rows (fixed 15 chars). `Email` has 5 duplicates shared by unrelated people in different countries, so do not use email as a primary key.
- Synthetic data pattern: email domain matches website domain in only 19 rows (0.019%). Websites are split roughly 50/50 between HTTP and HTTPS, ~60% `.com` (~10% each `.net`, `.info`, `.biz`, `.org`), and ~60% of phone numbers include an `x` extension.
- Country skew: `Congo` (835) and `Korea` (820) sit near twice the ~412 country average because both Congos and both Koreas were collapsed under single names.
- Date cutoff: 2022 shows 16,891 rows vs ~41,500 in 2020 and 2021 only because the file ends on `2022-05-29` (149 days). The daily rate is flat: 114.48/day (2020), 112.91/day (2021), and 113.36/day (2022).

## 2. Parse `customers-2000000.csv` with low memory

The dataset is packed inside `customers-2000000.zip` (104.87 MiB compressed, 349.42 MB uncompressed CSV, 2,000,000 rows). It uses PKZIP Method 12 (BZip2), which fails with PowerShell `Expand-Archive` and .NET `ZipFile`.

- How we kept memory flat: streamed directly out of the `.zip` in Rust (`src/stream_csv.rs`) reusing one `csv::ByteRecord` buffer with 0 MB of temp disk. Low-cardinality fields use exact counters; high-cardinality distinct counts use 16 KB HyperLogLog (`p=14`) plus bounded Space-Saving sketches.
- Memory and speed: 25.72 MB peak RSS standalone (53.82 MB when run right after DuckDB inside `aira all`), with +4.11 MB delta and -3.47 MB steady-state drift over the 2M rows. Wall time was 18.7-21.9 s, bounded by single-threaded BZip2 decoding.
- Cross-check: matched DuckDB exactly (`memory_limit='192MB'`, `threads=2`, spillable `GROUP BY`, 4.04 s, 255.07 MB peak RSS) on 2,000,000 rows, 0 nulls, 665,839 quoted-comma fields, `Congo=16,208`, `Korea=16,240`, dates `2020-01-01` to `2022-05-30`. `Customer Id` had 0 duplicates; `Email` grew from 5 duplicate groups at 100k to 1,249 at 2M (1,998,750 unique). HLL relative error stayed between 0.134% and 0.389%.

## 3. Small vs large file splitting

Measured on `customers-100000.csv` (17.32 MB) and `customers-2000000.csv` (349.42 MB), with identical row and aggregate counts across all four runs:

| Strategy | 100k (17.32 MB) | 2M (349.42 MB) | Disk I/O | 2M RSS delta |
| :--- | ---: | ---: | ---: | ---: |
| Single-pass Python | 182.44 ms | 3,824.38 ms | 1.0x | +0.02 MB |
| Rust ring-buffer stream | 77.70 ms | 1,354.94 ms | 1.0x | +4.01 MB |
| Rust virtual byte-ranges (8 threads) | 9.62 ms | 117.33 ms (2.98 GB/s) | 1.0x | +0.35 MB |
| Physical file sharding (8 shards) | 55.28 ms | 1,011.91 ms | 3.0x | +0.49 MB |

What actually differs in practice:

- Overhead vs payoff: small files already sit in RAM and OS page cache. Splitting them into shard files adds disk writes, thread startup, and merge overhead for no gain.
- Virtual vs physical splits: physical sharding triples disk I/O (read the source, write shards with copied headers, read shards back). On 349 MB that was 8.6x slower than virtual byte-range partitioning, which reads once and creates no temp files. Physical shards make sense when distributing work across machines or checkpointing restartable jobs.
- Boundary handling: raw byte offsets can cut through CRLF pairs, quoted fields with commas, or quoted newlines. Our splitter advances past `\n`, checks quote parity across the full boundary line, and validates all 12 columns per row (failing fast on quoted multiline records instead of silently shifting columns).
- Compression: BZip2 inside `.zip` cannot be seeked directly by byte offset in standard readers. Stream it sequentially, or convert once to Parquet or seekable Zstd if you plan to scan it in parallel more than once.

## 4. Self-hosted vector DB and cosine similarity without a high-level library

- Vector DB deployment: Qdrant 1.20.4 running live in Docker Compose (`aira-qdrant`, `healthy`, `127.0.0.1:6333/6334`, named volume `infra_qdrant_storage` to avoid Windows NTFS mmap corruption). API-key auth is enabled (`401`/`403` without `api-key`), CORS is disabled, and `/dashboard` returns HTTP `200`. Container memory is capped at `1536m` because this host's WSL2 Docker VM has `3.825 GiB` total shared with 19 other containers; live usage was `209.9 MiB / 1.5 GiB` (`13.67%`).
- Storage, indexing, and backup: `on_disk: true` for raw `float32` vectors, `int8` scalar quantization pinned in RAM (`always_ram: true`, `quantile: 0.99`), `default_segment_number: 2`, and `rescore: true` (`oversampling: 2.0`). Embedded all 100,000 customer rows into 256d unit vectors locally on CPU with `minishlab/potion-base-8M` (12.13 s end-to-end, 100,000 HNSW-indexed vectors across 2 segments, integer `Index` as point ID rather than `Email`). A streaming probe from `customers-2000000.zip` ingested 10,000 rows at 17,092 rows/s (~1.95 min projected for all 2M, 300.09 MB client peak RSS; full 2M HNSW inside Docker requires raising `.wslconfig` VM memory to >= 8 GB). Verified snapshot creation (`customers_100k-6191766301747359-2026-12-19-07-55-33-0.snapshot`, 226.4 MB).
- Custom cosine similarity: implemented from scratch in pure Python stdlib (`python/aira/cosine_py.py`, `math.sqrt` only; isolated subprocess test confirms none of `numpy`, `scipy`, `sklearn`, `torch`, or `faiss` load) and zero-math-crate Rust (`src/cosine.rs`, `std` + `f64::sqrt` only, plus contiguous `VectorMatrix`). Both accumulate in `f64`, scale by max absolute value to prevent overflow (`1e200`) and underflow (`1e-200`), guard against zero-norm/NaN/Inf inputs, and clamp outputs to `[-1.0, 1.0]`.
- Live verification (50 raw-HTTP queries via stdlib `http.client` + CLI `search` / `near-dupes` / `snapshot`):
  - `max |Rust - Pure Python|`: `0.000e+00`
  - `max |Custom - Qdrant|`: `1.249e-07` (within `float32` rounding)
  - Recall vs exact brute-force over all 100k vectors: Recall@10 `94.80%`, Recall@50 `88.48%` (Qdrant p50 latency `8.61 ms`, p95 `13.13 ms`).
  - Brute-force 100k x 256d scan: pure Python `3.68 s` (projected from 5,000 rows), Rust single-thread `36.55 ms` (100.7x faster), Rust Rayon parallel `3.03 ms` (1,212.4x faster).
  - Live CLI verified: `uv run aira search "Garza Ltd Japan" --country Japan --year 2021` returned exact reranked hits (`Reilly, Bush and Garza` `0.4555483`, `Garza Ltd` `0.3978737`, deltas `1.25e-09` to `2.63e-08`), and `uv run aira near-dupes --threshold 0.70` surfaced same-company/same-location synthetic pairs up to `0.835643` (`Wilkerson LLC`).
