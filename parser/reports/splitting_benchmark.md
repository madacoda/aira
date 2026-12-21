# Goal 3 Report — Small vs. Large File Splitting Empirical Benchmark

All strategies passed **100% exact row, embedded-comma, phone-extension, and country-count parity** on both `customers-100000.csv` (`17.32 MB`) and `customers-2000000.csv` (`349.42 MB`).

## `customers-100000.csv` (17.32 MB — Small File)
| Strategy | Wall Time | Disk I/O Amp | RSS Delta | Verified Rows |
| :--- | ---: | ---: | ---: | ---: |
| `1_no_split_python_single_pass` | **182.44 ms** | `1.0×` | `+0.05 MB` | `100,000` |
| `2_bounded_ring_buffer_rust` | **77.70 ms** | `1.0×` | `+3.36 MB` | `100,000` |
| `3_virtual_byte_ranges_rust_8c` | **9.62 ms** | `1.0×` | `+1.23 MB` | `100,000` |
| `4_physical_file_sharding_8s` | **55.28 ms** | `3.0×` | `+1.25 MB` | `100,000` |

## `customers-2000000.csv` (349.42 MB — Large File)
| Strategy | Wall Time | Disk I/O Amp | RSS Delta | Verified Rows |
| :--- | ---: | ---: | ---: | ---: |
| `1_no_split_python_single_pass` | **3,824.38 ms** | `1.0×` | `+0.02 MB` | `2,000,000` |
| `2_bounded_ring_buffer_rust` | **1,354.94 ms** | `1.0×` | `+4.01 MB` | `2,000,000` |
| `3_virtual_byte_ranges_rust_8c` | **117.33 ms** | `1.0×` | `+0.35 MB` | `2,000,000` |
| `4_physical_file_sharding_8s` | **1,011.91 ms** | `3.0×` | `+0.49 MB` | `2,000,000` |

## Engineering Takeaways (Measured, Not Assumed)
1. **Small vs. Large Overhead Inversion:** On `17.32 MB`, physical sharding wastes time writing and re-reading shards for zero benefit. Virtual byte-range partitioning in Rust (`1×` I/O, Rayon multi-core) dominates on large uncompressed CSVs without ever creating temp files.
2. **Disk I/O Amplification:** Physical sharding pays **`~3.0×` total I/O** (`1×` master read + `1×` shard write + `1×` shard re-read) vs **`1.0×`** for virtual byte ranges and ring-buffer streaming. Use physical sharding only when distributing across separate machines or checkpointing restartable batch jobs.
3. **RFC 4180 Safety Guard:** `bench_virtual_byte_ranges` checks CRLF alignment, full-line quote parity on boundary lines, and strict 12-column record validation inside every chunk — rejecting multiline quoted records rather than silently corrupting rows.
4. **Compression & Seekability:** `customers-2000000.zip` uses **BZip2 Method 12**, which cannot be trivially byte-range seeked via standard zip APIs; stream it sequentially (Goal 2 Tier A) or convert once to **Parquet row groups / Seekable Zstd / BGZF** for repeated parallel reads.
