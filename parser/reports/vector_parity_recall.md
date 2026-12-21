# Goal 4 Report — Self-Hosted Qdrant & Zero-Library Cosine Similarity

- **Self-Hosted Qdrant:** v`1.20.4` (`already_running`) on `127.0.0.1:6333` / `6334`
- **Storage Config:** `on_disk: true` (raw `float32`), `scalar int8` quantization (`always_ram: true`, `quantile: 0.99`), `rescore: true` (`oversampling: 2.0`)
- **HTTP Transport:** Stdlib `http.client` keep-alive (zero `httpx` dependency in `aira`)
- **Corpus Matrix:** Zero-boxing Rust `VectorMatrix` (contiguous `Vec<f32>`, no Python `list[float]` float boxing)
- **Embedder:** `model2vec:minishlab/potion-base-8M` (`256d`, L2 unit-normalized)

## 1. Ingestion Performance (`customers_100k`)
- **Points Indexed:** `100,000` (HNSW **`indexed_vectors_count = 100,000`** across `2` segments; point ID = integer `Index`, never `Email`)
- **End-to-End Time:** `12.13 s` (`8,241.6` rows/s) — Embed `0.94 s`, gRPC Upsert `4.35 s`, HNSW + Quantization + Payload Index Build `6.05 s`
- **Client Peak RSS:** `297.05 MB`

## 2. Live Parity & Recall Audit (50 Queries, Raw Stdlib HTTP + Zero-Lib Math)
- **Max `|Rust - Pure Python|`:** **`0.000e+00`** (gate `< 1e-12`)
- **Max `|Custom - Qdrant|`:** **`1.249e-07`** (target `< 1e-6`: `True`)
- **Recall@10 vs Exact Brute-Force:** **`94.80%`**
- **Recall@50 vs Exact Brute-Force:** **`88.48%`**
- **Qdrant Query Latency (w/ `with_vector=True` + rescore):** p50 `8.61 ms`, p95 `13.13 ms`

## 3. Zero-Library Cosine Similarity Benchmark (`256d` Real Customer Vectors)
| Implementation | Time (100k Vectors) | Per Pair | Speedup vs Pure Python |
| :--- | ---: | ---: | ---: |
| **Pure Python** (stdlib only, measured on `5,000`) | `3.68 s` *(proj.)* | `36788.0 ns` | `1.0×` |
| **Zero-Crate Rust `VectorMatrix` (Single-Thread)** | **`36.55 ms`** | `365.5 ns` | **`100.7×`** |
| **Zero-Crate Rust `VectorMatrix` (Rayon Parallel)** | **`3.03 ms`** | `30.3 ns` | **`1212.4×`** |

## 4. Filtered Vector Search Demo (`country == "Japan" AND subscription_year == 2021`)
| ID | Filter Match | Company | Qdrant Score | Rust Cosine | Python Cosine |
| :--- | :--- | :--- | ---: | ---: | ---: |
| `89673` | Japan (2021) | Garza Ltd | `0.6942409` | `0.6942409` | `0.6942409` |
| `36507` | Japan (2021) | Mcintyre, Cohen and Fletcher | `0.6837318` | `0.6837318` | `0.6837318` |
| `50298` | Japan (2021) | Martinez Group | `0.6808986` | `0.6808986` | `0.6808986` |
| `13458` | Japan (2021) | Williams LLC | `0.6745458` | `0.6745457` | `0.6745457` |
| `21573` | Japan (2021) | Kline-Hubbard | `0.6703514` | `0.6703514` | `0.6703514` |

## 5. Streaming `customers-2000000.zip` Ingestion Probe
- **Rows Streamed Directly from BZip2 ZIP:** `10,000` into `customers_2m_stream` in `0.59 s` (**`17,092.1` rows/s**)
- **Projected Full 2M Ingestion:** **`~1.95 min`** (client peak RSS `300.09 MB`)
