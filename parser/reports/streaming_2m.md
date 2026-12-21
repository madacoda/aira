# Goal 2 Report — Low-Memory Parsing of `customers-2000000.zip`

- **Archive:** `customers-2000000.zip` (`109,965,875` bytes, PKZIP **Method 12 BZip2**) → **`349,416,788` bytes** CSV (`2,000,000` rows)
- **Exact Parity (Tier A Rust == Tier B DuckDB):** `True` (rows, nulls, date span, Congo=`16,208`, Korea=`16,240`, `243` countries)
- **Memory Telemetry Time Series:** [memory_profile_2m.jsonl](memory_profile_2m.jsonl)

## 1. Memory & Speed Comparison

| Mode | Extra Disk | Wall Time | Start RSS | Peak RSS | **RSS Delta** | Steady Drift (20%→100%) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Tier A: Rust O(1) Direct BZip2-ZIP Stream** | **`0 MB`** | `27,376.2 ms` (`73,056` rows/s) | `24.44 MB` | **`28.07 MB`** | **`+3.62 MB`** | **`-3.38 MB`** |
| **Tier B Extract: Rust 64 KB buffer** | `333.23 MiB` (temp) | `14,574.0 ms` | `24.69 MB` | `27.82 MB` | `+3.12 MB` | `+0.00 MB` |
| **Tier B OLAP: DuckDB (`192MB` cap + spill)** | spill dir | `3,835.7 ms` | `27.82 MB` | **`254.16 MB`** | `+226.34 MB` | `-98.52 MB` |

## 2. Key Data Findings at 2,000,000 Rows
- **Nulls / Blanks:** `0`
- **Embedded Comma Fields (RFC 4180):** **`665,839`**
- **Customer Id Duplicates:** `0` (`2,000,000` unique)
- **Email Duplicates (Birthday Paradox Proof!):** **`1,249` duplicate email groups** (`1,998,750` unique) vs. `5` at 100k — proving quadratic collision growth ($n^2$)!
- **Email Domain == Website Domain:** `343` (`0.0171%`)
- **Date Range:** `2020-01-01` → `2022-05-30`
- **Phone Extensions (`x`):** Phone 1 `1,199,354` | Phone 2 `1,199,031`
- **By Year:** `{'2021': 830392, '2020': 831045, '2022': 338563}`

## 3. HyperLogLog (16 KB/column) Accuracy vs. DuckDB Exact
| Column | Exact (DuckDB Spill) | HLL Estimate (16 KB) | Relative Error |
| :--- | ---: | ---: | ---: |
| `customer_id` | 2,000,000 | 1,995,246 | **0.238%** |
| `email` | 1,998,750 | 2,005,487 | **0.337%** |
| `city` | 119,928 | 120,394 | **0.389%** |
| `company` | 1,158,713 | 1,157,161 | **0.134%** |
| `email_domain` | 592,802 | 591,773 | **0.174%** |

*Theoretical HLL standard error for `p=14` (`m=16,384` registers) is `1.04 / sqrt(16384) ≈ 0.81%`.*
