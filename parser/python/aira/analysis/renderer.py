"""Deterministic JSON + plain Markdown renderer for AIRA insights reports (zero LLM)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from aira.analysis.models import AnalysisReport
from aira.reporting import write_json


def _md_cell(value: object) -> str:
    return str(value).replace(" | ", "; ").replace("|", "\\|")


def _render_findings_table(report: AnalysisReport) -> str:
    if not report.findings:
        return "No automated findings emitted."
    rows = "\n".join(
        f"| `{f.severity}` | `{f.code}` | `{f.analyzer}` | {_md_cell(f.detail)} |"
        for f in report.findings
    )
    return (
        "| Severity | Code | Module | Detail |\n"
        "| :--- | :--- | :--- | :--- |\n"
        f"{rows}"
    )


def _render_tabular(m: dict[str, Any]) -> str:
    rows = int(m["rows"])
    idx = m["index_integrity"]
    cid = m["customer_id"]
    em = m["email"]
    syn = m["synthetic_forensics"]
    nie = syn["name_in_email_local_part"]
    cg = m["company_grammar"]
    ph = m["phones"]
    web = m["website"]
    cs = m["country_stats"]
    tmp = m["temporal"]

    suffix_text = ", ".join(f"`{k}` ({v:,})" for k, v in cg["suffixes"].items())
    shape_text = ", ".join(f"`{k}` {v:,} ({v / rows * 100:.1f}%)" for k, v in ph["phone1_shapes"].items())
    scheme_text = ", ".join(f"`{k}` {v:,}" for k, v in web["schemes"].items())
    tld_text = ", ".join(f"`.{k}` {v:,} ({v / rows * 100:.2f}%)" for k, v in web["tlds"].items())
    outlier_text = (
        ", ".join(f"`{o['country']}` {o['count']:,} (+{o['z_score']}σ)" for o in cs["outliers_z_gt_3"])
        or "none"
    )
    cohort_rows = "\n".join(
        f"| {y['year']} | {y['count']:,} | {y['active_start']} to {y['active_end']} | {y['active_days']} | {y['rows_per_day']}/day |"
        for y in tmp["yearly_cohorts"]
    )
    return f"""## 1. Tabular Integrity and Synthetic Forensics (`{m['file']}`)

Engine: `{m['engine']}` | Size: `{m['file_bytes']:,}` bytes | Rows: `{rows:,}` x `{len(m['schema_columns'])}` columns

### Completeness and Key Integrity
- Null or blank cells: `{m['total_nulls']:,}` across all columns.
- `Index` sequence: `{idx['min_index']}..{idx['max_index']}` (`{idx['distinct_indices']:,}` distinct, contiguous `{idx['contiguous']}`).
- Calendar continuity: `{tmp['calendar_days_present']}/{tmp['calendar_days_expected']}` days present (`{tmp['missing_days']}` missing, `{tmp['min_date']}` to `{tmp['max_date']}`).
- Quoted comma fields (RFC 4180): `{m['embedded_comma_fields']:,}` (`{m['embedded_comma_fields'] / rows * 100:.2f}%` of rows).
- `Customer Id`: `{cid['unique']:,}` unique, `{cid['duplicates']:,}` duplicates, length `{cid['min_len']}..{cid['max_len']}` chars.
- `Email`: `{em['unique']:,}` unique, `{em['duplicate_groups']:,}` duplicate groups (projected 2M pairs: `~{em['birthday_paradox_2m_projected_pairs']:,}`).

### Reverse-Engineered Generator Rules
- Email vs website domain match: `{syn['email_domain_matches_website_domain']:,}` / `{rows:,}` (`{syn['match_rate_pct']}%`).
- Name inside email local-part: `{nie['either']:,}` / `{rows:,}` (`{nie['either_rate_pct']}%`) — first name `{nie['first_name']:,}`, last name `{nie['last_name']:,}`.
- Company grammar: `{cg['counts'].get('hyphenated', 0):,}` hyphenated, `{cg['counts'].get('three_name_comma', 0):,}` three-name quoted-comma, `{cg['counts'].get('suffixed', 0):,}` suffixed. Suffix counts: {suffix_text}.
- Phone 1 shapes: {shape_text}. Extensions (`x`): Phone 1 `{ph['phone1_with_ext']:,}` (`{ph['phone1_ext_pct']}%`), Phone 2 `{ph['phone2_with_ext']:,}` (`{ph['phone2_ext_pct']}%`).
- Website schemes: {scheme_text}. TLDs: {tld_text}.

### Country Skew and Temporal Cohorts
- Countries: `{m['cardinalities']['countries']}` unique, mean `{cs['mean']}`, std `{cs['std']}`, Z > 3 outliers: {outlier_text}.

| Year | Raw Rows | Active Span | Active Days | Normalized Rate |
| :--- | ---: | :--- | ---: | ---: |
{cohort_rows}"""


def _render_cross_scale(m: dict[str, Any]) -> str:
    ov = m["overlap_100k_vs_2m"]
    ec = m["email_collisions"]
    cs = m["country_stats_2m"]
    idx = m["index_integrity_2m"]
    tmp = m["temporal_2m"]
    hist_text = ", ".join(f"{k}x: {v:,}" for k, v in ec["histogram"].items()) or "none"
    top_dup = (
        ", ".join(f"`{e['email']}` ({e['count']}x)" for e in ec["top_examples"][:3])
        or "none"
    )
    cohort_rows = "\n".join(
        f"| {y['year']} | {y['count']:,} | {y['active_start']} to {y['active_end']} | {y['active_days']} | {y['rows_per_day']}/day |"
        for y in tmp["yearly_cohorts"]
    )
    sat_rows = "\n".join(
        f"| `{col}` | {info['unique_100k']:,} | {info['unique_2m']:,} | {info['growth_ratio']:.2f}x | {info['elasticity']:.3f} |"
        for col, info in m["cardinality_saturation"].items()
    )
    hll_rows = "\n".join(
        f"| `{col}` | {info['exact']:,} | {info['hll_estimate']:,} | {info['rel_error_pct']:.3f}% |"
        for col, info in m["hll_accuracy_audit"].items()
    )
    scheme_2m = ", ".join(
        f"`{k}` {int(v):,}" for k, v in sorted(m["rust_by_scheme"].items(), key=lambda kv: (-int(kv[1]), kv[0]))
    )
    tld_2m = ", ".join(
        f"`.{k}` {int(v):,}" for k, v in sorted(m["rust_by_tld"].items(), key=lambda kv: (-int(kv[1]), kv[0]))
    )
    rm = m["rust_stream_memory"]
    return f"""## 2. Cross-Scale and Low-Memory Streaming (`{m['source_zip']}`)

Archive: `{m['zip_bytes']:,}` bytes -> `{m['uncompressed_csv_bytes']:,}` bytes CSV (`{m['exact_rows']:,}` rows, `{m['scale_factor']}x` vs `{m['rows_100k']:,}`)
DuckDB cap: `{m['duckdb_memory_limit']}`, `{m['duckdb_threads']}` threads | Rust stream: `{m['rust_stream_elapsed_ms']:,.1f} ms`, peak RSS `{rm.get('peak_rss_mb', 'n/a')} MB`, drift `{rm.get('steady_state_drift_mb', 'n/a')} MB`, parity `{m['exact_parity_verified']}`

### Dataset Relationship and 2M Key Integrity
- Overlap (100k vs 2M): `Customer Id` `{ov['customer_id_overlap']:,}`, `Email` `{ov['email_overlap']:,}`, max-date delta `{ov['date_span_delta_days']}` day(s).
- `Index` sequence: `{idx['min_index']}..{idx['max_index']}` (`{idx['distinct_indices']:,}` distinct, contiguous `{idx['contiguous']}`).
- Calendar continuity: `{tmp['calendar_days_present']}/{tmp['calendar_days_expected']}` days (`{tmp['missing_days']}` missing, `{tmp['min_date']}` to `{tmp['max_date']}`).
- Nulls (Rust stream): `{m['rust_total_nulls']:,}` | Quoted commas: `{m['rust_embedded_comma_fields']:,}` | Email==Website domain matches: `{m['rust_email_matches_website']:,}`.
- `Customer Id`: `{m['exact_unique_customer_ids']:,}` unique, `{m['exact_duplicate_customer_ids']:,}` duplicates.
- `Email` collisions: `{m['exact_unique_emails']:,}` unique, `{ec['duplicate_groups']:,}` duplicate groups ({hist_text}). Top examples: {top_dup}.
- Countries: `{cs['count']}` unique, `Congo` `{cs['congo']:,}`, `Korea` `{cs['korea']:,}`.
- Website schemes: {scheme_2m}. TLDs: {tld_2m}.

### 2M Temporal Cohorts
| Year | Raw Rows | Active Span | Active Days | Normalized Rate |
| :--- | ---: | :--- | ---: | ---: |
{cohort_rows}

### Cardinality Saturation (100k to 2M)
| Column | 100k Unique | 2M Unique | Growth | Elasticity |
| :--- | ---: | ---: | ---: | ---: |
{sat_rows}

### Rust 16 KB HyperLogLog vs DuckDB Exact
| Column | Exact | HLL Estimate | Rel Error |
| :--- | ---: | ---: | ---: |
{hll_rows}"""


def _render_vector_space(m: dict[str, Any]) -> str:
    col = m["collection"]
    aniso = m["anisotropy"]
    lbl = aniso["with_static_labels"]
    raw = aniso["raw_values_only"]
    attr = m["nn1_attribution"]
    dupes = m["near_duplicates"]
    dupe_lines = "\n".join(
        f"| {d['custom_cosine']:.4f} | `{d['id_a']}` / `{d['id_b']}` | {_md_cell(d['profile_a'])} | {_md_cell(d['profile_b'])} |"
        for d in dupes[:5]
    ) or "| - | - | No pairs above threshold | - |"
    return f"""## 3. Vector-Space Diagnostics (`{col['name']}`)

Embedder: `{m['embedder']}` (`{col['dim']}d`) | Points: `{col['points_count']:,}` (`indexed_vectors_count = {col['indexed_vectors_count']:,}`, segments `{col['segments_count']}`) | Storage: `on_disk={col['on_disk']}`, quantization `{col['quantization_type']}` (`always_ram={col['quantization_always_ram']}`)
Exact rerank max `|custom - qdrant|`: `{m['max_abs_custom_minus_qdrant']:.3e}`

### Anisotropy A/B Test (`n={aniso['pairs_sampled']}` random pairs)
| Representation | Mean Cosine | Median | p95 |
| :--- | ---: | ---: | ---: |
| With static field labels | {lbl['mean']:.4f} | {lbl['median']:.4f} | {lbl['p95']:.4f} |
| Raw field values only | {raw['mean']:.4f} | {raw['median']:.4f} | {raw['p95']:.4f} |

Reduction factor (labeled / raw mean): `{aniso['reduction_factor']}`

### Top-1 Nearest-Neighbor Attribution (`n={attr['sample_count']}`)
Scores: mean `{attr['scores']['mean']:.4f}`, median `{attr['scores']['median']:.4f}`, max `{attr['scores']['max']:.4f}`

| Field | Matches | Rate | Random Baseline | Lift |
| :--- | ---: | ---: | ---: | ---: |
| `Country` | {attr['same_country']} / {attr['sample_count']} | {attr['same_country_pct']:.1f}% | {attr['country_random_baseline_pct']:.2f}% | {attr['country_lift']}x |
| `Company` | {attr['same_company']} / {attr['sample_count']} | {attr['same_company_pct']:.1f}% | - | - |
| `City` | {attr['same_city']} / {attr['sample_count']} | {attr['same_city_pct']:.1f}% | - | - |
| `Subscription Year` | {attr['same_year']} / {attr['sample_count']} | {attr['same_year_pct']:.1f}% | - | - |

### Top Near-Duplicate Pairs (`>= {m['near_dupe_threshold']:.2f}`)
| Cosine | IDs | Profile A | Profile B |
| ---: | :--- | :--- | :--- |
{dupe_lines}

Note: because rows are independently sampled synthetic text, vector neighbors reflect Faker token overlap rather than real CRM segments. On real customer records, the same pipeline surfaces typos, duplicate accounts, and fuzzy matches missed by SQL `=`."""


def _render_verification_footer() -> str:
    return """## 4. How to Reproduce and Verify

1. Regenerate this report deterministically (host and Docker Linux):
   - Host: `uv run aira insights`
   - Single module: `uv run aira insights --only tabular` (or `--no-vector` offline)
   - Docker: `docker compose -f parser/infra/docker-compose.yml --profile app run --rm aira insights`
2. Automated 4-pillar audit:
   - Host: `uv run aira verify`
   - Docker: `docker compose -f parser/infra/docker-compose.yml --profile app run --rm aira verify`
3. Tests and static checks:
   - `uv run pytest -v`
   - `cargo clippy --all-targets -- -D warnings; cargo test --lib`
4. Live vector DB inspection:
   - `docker ps --filter name=aira-qdrant`
   - `docker logs aira-qdrant 2>&1 | Select-String -Pattern "WARN|ERROR"`
   - Open `http://127.0.0.1:6333/dashboard` with API key `aira-local-dev-key` (or `QDRANT_API_KEY`)."""


def render_insights_markdown(report: AnalysisReport) -> str:
    """Render a plain, concise Markdown report directly from deterministic analysis metrics."""
    sections = [
        f"""# Data Insights Report (Deterministic, Zero-LLM)

Generated by `aira insights` at `{report.generated_at_utc}` on `{report.platform}` in `{report.total_elapsed_ms:,.1f} ms`.
Modules executed: `{', '.join(report.analyzers_run)}`.

## Automated Findings

{_render_findings_table(report)}"""
    ]
    if "tabular" in report.outputs:
        sections.append(_render_tabular(report.outputs["tabular"].metrics))
    if "cross_scale" in report.outputs:
        sections.append(_render_cross_scale(report.outputs["cross_scale"].metrics))
    if "vector_space" in report.outputs:
        sections.append(_render_vector_space(report.outputs["vector_space"].metrics))
    sections.append(_render_verification_footer())
    return "\n\n---\n\n".join(sections) + "\n"


def write_insights_outputs(report: AnalysisReport, *, json_path: Path, md_path: Path) -> None:
    write_json(json_path, report.to_dict())
    md_path.parent.mkdir(parents=True, exist_ok=True)
    md_path.write_text(render_insights_markdown(report), encoding="utf-8")
