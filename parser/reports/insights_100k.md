# Goal 1 Report — `customers-100000.csv` Data Insights

- **Engine:** `duckdb 2.0.1` (vectorized SQL over CSV, zero manual loader)
- **File Size:** `17,317,579` bytes (`100,000` rows × `12` columns)
- **Elapsed Time:** **`550.85 ms`**
- **Peak RSS:** **`169.11 MB`** (peak working set `172.5 MB`)

## 1. Data Quality & Key Integrity
- **Nulls / Blanks:** `0` across all 12 columns
- **Embedded Commas (RFC 4180 quoted fields):** **`33,083`** fields (~33.1% of rows would corrupt with naive `split(',')`)
- **Primary Key (`Customer Id`):** `100,000` unique (`0` duplicates), fixed length `15` chars
- **Email Uniqueness:** `99,995` unique (**`5` duplicate email groups** across distinct people/countries) — *Email is NOT a safe primary/Qdrant ID.* By the Birthday Paradox ($n^2$), scaling 20× to 2M rows projects **`~2,000`** collision pairs under the same domain pool.
- **Row Character Length:** p50 `158.0`, p95 `183.0`, p99 `196.0`, max `234` chars

## 2. Synthetic Data Forensics
- **Email domain == Website domain:** **`19` / `100,000` (`0.019%`)** — confirms independent Faker-style synthetic generation rather than real B2B CRM linkage.

## 3. Geographic Skew Outliers (Mean `411.52`, σ `42.6`, Z > 3.0)
| Country | Rows | Z-Score |
| :--- | ---: | ---: |
| Congo | 835 | +9.94σ |
| Korea | 820 | +9.59σ |

*Classic Faker name-collapse artifact (Republic/DR Congo → `Congo`; North/South Korea → `Korea`).*

## 4. Temporal Cohorts & Right-Censoring Correction
Date range: `2020-01-01` to `2022-05-29` (`29` months; lowest `2021-02` = `3,106`, highest `2020-12` = `3,616`).

| Year | Raw Rows | Active Span | Active Days | Normalized Rate |
| :--- | ---: | :--- | ---: | ---: |
| 2020 | 41,898 | 2020-01-01 → 2020-12-31 | 366 | **114.48/day** |
| 2021 | 41,211 | 2021-01-01 → 2021-12-31 | 365 | **112.91/day** |
| 2022 | 16,891 | 2022-01-01 → 2022-05-29 | 149 | **113.36/day** |

*Raw 2022 counts look ~59% lower solely because data is right-censored on `2022-05-29` (149 days); daily acquisition is flat!*

## 5. Web & Phone Distributions
- **Schemes:** `https` `50,184` | `http` `49,816`
- **Phone Extensions (`x`):** Phone 1 `59,954` | Phone 2 `60,090`

| TLD | Rows | Share |
| :--- | ---: | ---: |
| `.com` | 59,962 | 59.96% |
| `.net` | 10,063 | 10.06% |
| `.info` | 10,050 | 10.05% |
| `.biz` | 10,019 | 10.02% |
| `.org` | 9,906 | 9.91% |

## 6. High-Cardinality Columns (Drives Goal 2 Bounded Sketches)
- **Cities:** `49,154` unique
- **Companies:** `71,994` unique
- **Email Domains:** `38,322` unique
- **Countries:** `243` unique
