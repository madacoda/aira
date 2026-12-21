"""Goal 2: Low-memory parsing of customers-2000000.zip (BZip2 Method 12 -> 349.42 MB CSV).

Tier A: Zero-copy Rust O(1) direct BZip2-ZIP streamer with fixed 16 KB HyperLogLog + Space-Saving.
Tier B: DuckDB bounded out-of-core exact OLAP (`memory_limit='192MB'`, spillable GROUP BY).
"""

from __future__ import annotations

import time
from pathlib import Path

from aira import _aira_core as core
from aira.config import WorkspacePaths, sql_quote_literal, validate_duckdb_memory_limit
from aira.reporting import write_goal2_report
from aira.telemetry import MemoryReport, MemorySampler, write_samples_jsonl

DUCKDB_MEMORY_LIMIT = "192MB"


def _rel_err_pct(est: int, exact: int) -> float:
    return 0.0 if exact == 0 else abs(est - exact) / exact * 100.0


def _run_tier_a_rust(zip_path: Path) -> tuple[dict[str, object], MemoryReport | None]:
    with MemorySampler("tier_a_rust_zip_bzip2_o1", interval_sec=0.05) as mem:
        summary = core.stream_analyze_csv(str(zip_path))
    return summary, mem.report


# ponytail: DuckDB Tier B uses 192MB cap with sequential spillable GROUP BY; upgrade to Parquet sink for repeated analytical passes.
def _run_tier_b_duckdb(
    csv_path: Path,
    spill_dir: Path,
) -> tuple[dict[str, object], MemoryReport | None]:
    with MemorySampler("tier_b_duckdb_192mb_spill", interval_sec=0.05) as mem:
        # Lazy import keeps Tier A Rust streaming free of DuckDB's runtime RAM baseline.
        import duckdb

        t0 = time.perf_counter()
        con = duckdb.connect(":memory:")
        try:
            safe_mem = validate_duckdb_memory_limit(DUCKDB_MEMORY_LIMIT)
            con.execute(f"SET memory_limit = {sql_quote_literal(safe_mem)};")
            con.execute(f"SET temp_directory = {sql_quote_literal(spill_dir.as_posix())};")
            con.execute("SET preserve_insertion_order = false;")
            con.execute("SET threads = 2;")
            con.execute(
                f"CREATE VIEW c2m AS SELECT * FROM read_csv_auto({sql_quote_literal(csv_path.as_posix())}, header=true);"
            )
            base_row = con.execute(
                """SELECT COUNT(*), COUNT(DISTINCT "Country"), MIN("Subscription Date")::VARCHAR, MAX("Subscription Date")::VARCHAR FROM c2m"""
            ).fetchone()
            # Radix-partitioned GROUP BY spills cleanly under tight caps where COUNT(DISTINCT) can OOM.
            distinct_queries = {
                "customer_id": 'SELECT COUNT(*) FROM (SELECT "Customer Id" FROM c2m GROUP BY 1)',
                "email": 'SELECT COUNT(*) FROM (SELECT "Email" FROM c2m GROUP BY 1)',
                "city": 'SELECT COUNT(*) FROM (SELECT "City" FROM c2m GROUP BY 1)',
                "company": 'SELECT COUNT(*) FROM (SELECT "Company" FROM c2m GROUP BY 1)',
                "email_domain": """SELECT COUNT(*) FROM (SELECT lower(split_part("Email", '@', 2)) FROM c2m GROUP BY 1)""",
            }
            exact_distincts = {k: int(con.execute(sql).fetchone()[0]) for k, sql in distinct_queries.items()}
            exact_dup_emails = int(
                con.execute(
                    """SELECT COUNT(*) FROM (SELECT "Email" FROM c2m GROUP BY "Email" HAVING COUNT(*) > 1)"""
                ).fetchone()[0]
            )
            exact_congo = int(
                con.execute("""SELECT COUNT(*) FROM c2m WHERE "Country" = 'Congo'""").fetchone()[0]
            )
            exact_korea = int(
                con.execute("""SELECT COUNT(*) FROM c2m WHERE "Country" = 'Korea'""").fetchone()[0]
            )
        finally:
            con.close()
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

    return (
        {
            "duckdb_elapsed_ms": round(elapsed_ms, 2),
            "memory_limit": DUCKDB_MEMORY_LIMIT,
            "exact_rows": int(base_row[0]),
            "exact_countries": int(base_row[1]),
            "min_date": base_row[2],
            "max_date": base_row[3],
            "exact_distincts": exact_distincts,
            "exact_dup_emails": exact_dup_emails,
            "exact_congo": exact_congo,
            "exact_korea": exact_korea,
        },
        mem.report,
    )


def _verify_parity_and_build_hll_audit(
    tier_a: dict[str, object],
    tier_b: dict[str, object],
) -> dict[str, dict[str, object]]:
    exact_rows = int(tier_b["exact_rows"])
    assert int(tier_a["rows"]) == exact_rows == 2_000_000, f"Row mismatch: {tier_a['rows']} vs {exact_rows}"
    assert int(tier_a["by_country"]["Congo"]) == int(tier_b["exact_congo"])  # type: ignore[index]
    assert int(tier_a["by_country"]["Korea"]) == int(tier_b["exact_korea"])  # type: ignore[index]
    assert len(tier_a["by_country"]) == int(tier_b["exact_countries"])  # type: ignore[arg-type]
    assert tier_a["min_date"] == tier_b["min_date"]
    assert tier_a["max_date"] == tier_b["max_date"]

    exact_d: dict[str, int] = tier_b["exact_distincts"]  # type: ignore[assignment]
    return {
        col: {
            "exact": exact_d[col],
            "hll_estimate": int(tier_a[f"approx_distinct_{col}"]),
            "rel_error_pct": round(_rel_err_pct(int(tier_a[f"approx_distinct_{col}"]), exact_d[col]), 3),
        }
        for col in ("customer_id", "email", "city", "company", "email_domain")
    }


def run_goal2(
    paths: WorkspacePaths | None = None,
    *,
    keep_temp_csv: bool = False,
) -> dict[str, object]:
    wp = paths or WorkspacePaths.discover()
    if not wp.zip_2m.exists():
        raise FileNotFoundError(f"Missing dataset: {wp.zip_2m}")
    wp.reports_dir.mkdir(parents=True, exist_ok=True)
    wp.duckdb_spill_dir.mkdir(parents=True, exist_ok=True)
    extracted_csv = wp.tmp_dir / "customers-2000000.csv"

    tier_a, mem_a = _run_tier_a_rust(wp.zip_2m)
    try:
        t_ext = time.perf_counter()
        with MemorySampler("tier_b_rust_extract_64kb", interval_sec=0.05) as mem_ext:
            extracted_bytes = core.extract_zip_csv(str(wp.zip_2m), str(extracted_csv))
        extract_ms = (time.perf_counter() - t_ext) * 1000.0

        tier_b, mem_b = _run_tier_b_duckdb(extracted_csv, wp.duckdb_spill_dir)
    finally:
        if not keep_temp_csv and extracted_csv.exists():
            extracted_csv.unlink(missing_ok=True)

    hll_audit = _verify_parity_and_build_hll_audit(tier_a, tier_b)
    mem_reports = [r for r in (mem_a, mem_ext.report, mem_b) if r is not None]
    write_samples_jsonl(wp.reports_dir / "memory_profile_2m.jsonl", mem_reports)

    exact_rows = int(tier_b["exact_rows"])
    exact_d: dict[str, int] = tier_b["exact_distincts"]  # type: ignore[assignment]
    result: dict[str, object] = {
        "source_zip": wp.zip_2m.name,
        "zip_bytes": wp.zip_2m.stat().st_size,
        "uncompressed_csv_bytes": extracted_bytes,
        "temp_csv_kept": keep_temp_csv,
        "tier_a_rust": {
            "elapsed_ms": round(float(tier_a["elapsed_ms"]), 2),
            "throughput_rows_per_sec": round(exact_rows / (float(tier_a["elapsed_ms"]) / 1000.0), 0),
            "rows": int(tier_a["rows"]),
            "total_nulls": sum(int(x) for x in tier_a["null_counts"]),  # type: ignore[attr-defined]
            "embedded_comma_fields": int(tier_a["embedded_comma_fields"]),
            "max_row_bytes": int(tier_a["max_row_bytes"]),
            "min_date": tier_a["min_date"],
            "max_date": tier_a["max_date"],
            "by_year": tier_a["by_year"],
            "by_scheme": tier_a["by_scheme"],
            "by_tld": tier_a["by_tld"],
            "phone1_ext": int(tier_a["phone1_ext"]),
            "phone2_ext": int(tier_a["phone2_ext"]),
            "email_matches_website": int(tier_a["email_matches_website"]),
            "top_email_domains_sketch": tier_a["top_email_domains"],
            "memory": mem_a.to_dict() if mem_a else {},
        },
        "tier_b_duckdb": {
            "extract_ms": round(extract_ms, 2),
            "duckdb_elapsed_ms": tier_b["duckdb_elapsed_ms"],
            "memory_limit": tier_b["memory_limit"],
            "exact_rows": exact_rows,
            "exact_unique_customer_ids": exact_d["customer_id"],
            "exact_duplicate_customer_ids": exact_rows - exact_d["customer_id"],
            "exact_unique_emails": exact_d["email"],
            "exact_duplicate_email_groups": tier_b["exact_dup_emails"],
            "exact_countries": tier_b["exact_countries"],
            "exact_congo": tier_b["exact_congo"],
            "exact_korea": tier_b["exact_korea"],
            "memory_extract": mem_ext.report.to_dict() if mem_ext.report else {},
            "memory_duckdb": mem_b.to_dict() if mem_b else {},
        },
        "exact_parity_verified": True,
        "hll_accuracy_audit": hll_audit,
    }
    write_goal2_report(wp.reports_dir, result)
    return result
