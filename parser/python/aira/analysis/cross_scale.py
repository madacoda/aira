"""Cross-scale analyzer comparing 100k CSV against 2M BZip2-ZIP with bounded memory."""

from __future__ import annotations

import datetime as dt
import math
import time
from typing import Any

from aira import _aira_core as core
from aira.analysis.models import AnalysisContext, AnalyzerOutput, Finding
from aira.analysis.tabular import days_in_range, detect_right_censored_cohorts
from aira.config import sql_quote_literal, validate_duckdb_memory_limit
from aira.telemetry import MemorySampler


def _rel_err_pct(est: int, exact: int) -> float:
    return 0.0 if exact == 0 else abs(est - exact) / exact * 100.0


def evaluate_cross_scale_rules(metrics: dict[str, Any]) -> list[Finding]:
    """Emit deterministic findings from 100k-vs-2M cross-scale comparisons."""
    findings: list[Finding] = []
    ov = metrics["overlap_100k_vs_2m"]
    if int(ov["customer_id_overlap"]) == 0:
        findings.append(
            Finding(
                severity="INFO",
                code="INDEPENDENT_DATASETS",
                analyzer="cross_scale",
                title="100k and 2M datasets share zero Customer Ids",
                detail=(
                    f"Customer Id overlap is 0; Email overlap is {ov['email_overlap']:,}; "
                    f"max date delta is {ov['date_span_delta_days']} day(s)."
                ),
                evidence=dict(ov),
            )
        )
    else:
        findings.append(
            Finding(
                severity="INFO",
                code="DATASET_OVERLAP_DETECTED",
                analyzer="cross_scale",
                title="100k and 2M share Customer Ids",
                detail=(
                    f"Customer Id overlap is {ov['customer_id_overlap']:,}; "
                    f"Email overlap is {ov['email_overlap']:,}."
                ),
                evidence=dict(ov),
            )
        )

    dup_cids = int(metrics["exact_duplicate_customer_ids"])
    if dup_cids > 0:
        findings.append(
            Finding(
                severity="CRITICAL",
                code="PRIMARY_KEY_DUPLICATES_2M",
                analyzer="cross_scale",
                title="Duplicate Customer Ids at 2M scale",
                detail=f"{dup_cids:,} duplicate Customer Id rows found in large archive.",
                evidence={"duplicates": dup_cids},
            )
        )
    else:
        findings.append(
            Finding(
                severity="INFO",
                code="PRIMARY_KEY_SAFE_AT_SCALE",
                analyzer="cross_scale",
                title="Customer Id remains unique at scale",
                detail=f"{metrics['exact_unique_customer_ids']:,} unique Customer Ids with 0 duplicates.",
                evidence={"unique": metrics["exact_unique_customer_ids"]},
            )
        )

    dup_groups = int(metrics["email_collisions"]["duplicate_groups"])
    max_mult = int(metrics["email_collisions"]["max_multiplicity"])
    if dup_groups > 0:
        hist = metrics["email_collisions"]["histogram"]
        top_examples = metrics["email_collisions"]["top_examples"]
        top_note = (
            f" Top example: {top_examples[0]['email']} ({top_examples[0]['count']}x)."
            if top_examples
            else ""
        )
        hist_text = ", ".join(f"{k}x: {v:,}" for k, v in hist.items())
        sev = "CRITICAL" if (dup_groups >= 100 or max_mult >= 3) else "WARN"
        findings.append(
            Finding(
                severity=sev,
                code="UNSAFE_EMAIL_KEY_AT_SCALE",
                analyzer="cross_scale",
                title="Email collisions escalate at scale",
                detail=(
                    f"{dup_groups:,} duplicate email groups (max multiplicity {max_mult}x; "
                    f"{hist_text}).{top_note}"
                ),
                evidence={"duplicate_groups": dup_groups, "max_multiplicity": max_mult, "histogram": hist},
            )
        )

    scale_factor = float(metrics["scale_factor"])
    for col, info in metrics["cardinality_saturation"].items():
        if col not in ("cities", "companies", "email_domains"):
            continue
        u100 = int(info["unique_100k"])
        growth = float(info["growth_ratio"])
        if scale_factor >= 5.0 and u100 >= 100 and growth < 0.25 * scale_factor:
            findings.append(
                Finding(
                    severity="WARN",
                    code="VOCABULARY_SATURATION",
                    analyzer="cross_scale",
                    title=f"Column '{col}' saturates early under scaling",
                    detail=(
                        f"Over {scale_factor:.1f}x more rows, unique '{col}' grew only "
                        f"{growth:.2f}x ({u100:,} to {info['unique_2m']:,}, "
                        f"elasticity {info['elasticity']:.3f})."
                    ),
                    evidence={"column": col, **info},
                )
            )

    hll_audit = metrics["hll_accuracy_audit"]
    max_hll_err = max((float(v["rel_error_pct"]) for v in hll_audit.values()), default=0.0)
    if max_hll_err < 2.0:
        findings.append(
            Finding(
                severity="INFO",
                code="HLL_SKETCH_VERIFIED",
                analyzer="cross_scale",
                title="Rust 16 KB HyperLogLog accuracy verified",
                detail=f"Max relative error vs DuckDB exact is {max_hll_err:.3f}%.",
                evidence={"max_rel_error_pct": max_hll_err},
            )
        )
    else:
        findings.append(
            Finding(
                severity="WARN",
                code="HLL_ERROR_ELEVATED",
                analyzer="cross_scale",
                title="HyperLogLog error exceeded 2% threshold",
                detail=f"Max relative error vs DuckDB exact is {max_hll_err:.3f}%.",
                evidence={"max_rel_error_pct": max_hll_err},
            )
        )

    for c in detect_right_censored_cohorts(metrics["temporal_2m"]["yearly_cohorts"]):
        findings.append(
            Finding(
                severity="WARN",
                code="RIGHT_CENSORED_PERIOD_2M",
                analyzer="cross_scale",
                title=f"2M year {c['year']} is right-censored",
                detail=(
                    f"Raw {c['year']} count ({c['count']:,}) is {c['raw_drop_pct']}% below full-year "
                    f"average ({c['full_year_avg_count']:,.1f}), ending {c['active_end']} "
                    f"({c['active_days']} days); rate is {c['rows_per_day']}/day."
                ),
                evidence=c,
            )
        )

    return findings


# ponytail: extracts 2M BZip2 ZIP to .tmp for bounded DuckDB cross-join and deletes in finally; upgrade to Parquet sink for repeated analytical passes.
class CrossScaleAnalyzer:
    """Pairs Tier A Rust O(1) BZip2-ZIP streaming with bounded DuckDB 100k-vs-2M checks."""

    name = "cross_scale"

    def run(self, ctx: AnalysisContext) -> AnalyzerOutput:
        wp = ctx.paths
        if not wp.csv_100k.exists():
            raise FileNotFoundError(f"Missing dataset: {wp.csv_100k}")
        if not wp.zip_2m.exists():
            raise FileNotFoundError(f"Missing dataset: {wp.zip_2m}")

        t0 = time.perf_counter()
        wp.duckdb_spill_dir.mkdir(parents=True, exist_ok=True)
        extracted_csv = wp.tmp_dir / "customers-2000000.csv"

        with MemorySampler("insights_tier_a_rust_2m", interval_sec=0.05) as mem_rust:
            rust_2m = core.stream_analyze_csv(str(wp.zip_2m))

        try:
            extracted_bytes = core.extract_zip_csv(str(wp.zip_2m), str(extracted_csv))
            # Lazy import keeps Rust streaming free of DuckDB's runtime RAM baseline.
            import duckdb

            con = duckdb.connect(":memory:")
            try:
                safe_mem = validate_duckdb_memory_limit(ctx.duckdb_memory_limit)
                con.execute(f"SET memory_limit = {sql_quote_literal(safe_mem)};")
                con.execute(f"SET temp_directory = {sql_quote_literal(wp.duckdb_spill_dir.as_posix())};")
                con.execute("SET preserve_insertion_order = false;")
                con.execute(f"SET threads = {int(ctx.duckdb_threads)};")
                con.execute(
                    f"CREATE VIEW c100k AS SELECT * FROM read_csv_auto({sql_quote_literal(wp.csv_100k.as_posix())}, header=true);"
                )
                con.execute(
                    f"CREATE VIEW c2m AS SELECT * FROM read_csv_auto({sql_quote_literal(extracted_csv.as_posix())}, header=true);"
                )

                s100 = con.execute(
                    """
                    SELECT
                        COUNT(*), MAX("Subscription Date")::VARCHAR,
                        COUNT(DISTINCT "City"), COUNT(DISTINCT "Company"),
                        COUNT(DISTINCT lower(split_part("Email", '@', 2))),
                        COUNT(DISTINCT "Country")
                    FROM c100k
                    """
                ).fetchone()
                con.execute('CREATE TEMP TABLE c100k_ids AS SELECT "Customer Id" FROM c100k GROUP BY 1')
                con.execute('CREATE TEMP TABLE c100k_emails AS SELECT "Email" FROM c100k GROUP BY 1')

                base_2m = con.execute(
                    """
                    SELECT COUNT(*), MIN("Index"), MAX("Index"),
                           MIN("Subscription Date")::VARCHAR, MAX("Subscription Date")::VARCHAR
                    FROM c2m
                    """
                ).fetchone()
                distinct_indices_2m = int(
                    con.execute('SELECT COUNT(*) FROM (SELECT "Index" FROM c2m GROUP BY 1)').fetchone()[0]
                )
                calendar_present_2m = int(
                    con.execute('SELECT COUNT(*) FROM (SELECT "Subscription Date" FROM c2m GROUP BY 1)').fetchone()[0]
                )

                # Sequential radix-partitioned GROUP BY spills cleanly under tight RAM caps.
                distinct_queries = {
                    "customer_id": 'SELECT COUNT(*) FROM (SELECT "Customer Id" FROM c2m GROUP BY 1)',
                    "email": 'SELECT COUNT(*) FROM (SELECT "Email" FROM c2m GROUP BY 1)',
                    "city": 'SELECT COUNT(*) FROM (SELECT "City" FROM c2m GROUP BY 1)',
                    "company": 'SELECT COUNT(*) FROM (SELECT "Company" FROM c2m GROUP BY 1)',
                    "email_domain": """SELECT COUNT(*) FROM (SELECT lower(split_part("Email", '@', 2)) FROM c2m GROUP BY 1)""",
                    "country": 'SELECT COUNT(*) FROM (SELECT "Country" FROM c2m GROUP BY 1)',
                }
                exact_distincts = {k: int(con.execute(sql).fetchone()[0]) for k, sql in distinct_queries.items()}

                con.execute(
                    """
                    CREATE TEMP TABLE c2m_dup_emails AS
                    SELECT "Email", COUNT(*) AS cnt FROM c2m GROUP BY "Email" HAVING COUNT(*) > 1
                    """
                )
                dup_hist_rows = con.execute(
                    "SELECT cnt, COUNT(*) FROM c2m_dup_emails GROUP BY cnt ORDER BY cnt ASC"
                ).fetchall()
                top_dup_rows = con.execute(
                    'SELECT "Email", cnt FROM c2m_dup_emails ORDER BY cnt DESC, "Email" ASC LIMIT 5'
                ).fetchall()

                country_rows = con.execute(
                    'SELECT "Country", COUNT(*) AS cnt FROM c2m GROUP BY "Country" ORDER BY cnt DESC, "Country" ASC'
                ).fetchall()
                year_rows = con.execute(
                    """
                    SELECT strftime("Subscription Date", '%Y') AS yr, COUNT(*),
                           MIN("Subscription Date")::VARCHAR, MAX("Subscription Date")::VARCHAR
                    FROM c2m GROUP BY yr ORDER BY yr
                    """
                ).fetchall()

                cid_overlap = int(
                    con.execute(
                        """
                        SELECT COUNT(*) FROM (
                            SELECT m."Customer Id"
                            FROM c2m m INNER JOIN c100k_ids s ON m."Customer Id" = s."Customer Id"
                            GROUP BY 1
                        )
                        """
                    ).fetchone()[0]
                )
                email_overlap = int(
                    con.execute(
                        """
                        SELECT COUNT(*) FROM (
                            SELECT m."Email"
                            FROM c2m m INNER JOIN c100k_emails s ON m."Email" = s."Email"
                            GROUP BY 1
                        )
                        """
                    ).fetchone()[0]
                )
            finally:
                con.close()
        finally:
            extracted_csv.unlink(missing_ok=True)

        rows_100k = int(s100[0])
        max_date_100k = str(s100[1])
        cards_100k = {
            "cities": int(s100[2]),
            "companies": int(s100[3]),
            "email_domains": int(s100[4]),
            "countries": int(s100[5]),
        }

        exact_rows = int(base_2m[0])
        min_idx_2m = int(base_2m[1])
        max_idx_2m = int(base_2m[2])
        min_date_2m = str(base_2m[3])
        max_date_2m = str(base_2m[4])
        cal_expected_2m = days_in_range(min_date_2m, max_date_2m)
        date_delta_days = (dt.date.fromisoformat(max_date_2m) - dt.date.fromisoformat(max_date_100k)).days

        rust_by_country: dict[str, int] = rust_2m["by_country"]  # type: ignore[assignment]
        assert int(rust_2m["rows"]) == exact_rows, f"Row mismatch: {rust_2m['rows']} vs {exact_rows}"
        assert len(rust_by_country) == exact_distincts["country"], "Country count mismatch"
        assert rust_2m["min_date"] == min_date_2m and rust_2m["max_date"] == max_date_2m, "Date span mismatch"

        c_map = {str(c): int(n) for c, n in country_rows}
        for key in ("Congo", "Korea"):
            if key in c_map:
                assert int(rust_by_country.get(key, -1)) == c_map[key], f"{key} mismatch"

        counts = list(c_map.values())
        mean_c = sum(counts) / len(counts)
        std_c = math.sqrt(sum((x - mean_c) ** 2 for x in counts) / len(counts))
        country_outliers = [
            {"country": name, "count": cnt, "z_score": round((cnt - mean_c) / std_c, 2)}
            for name, cnt in country_rows
            if std_c > 0 and (cnt - mean_c) / std_c > 3.0
        ]

        yearly_cohorts = [
            {
                "year": str(yr),
                "count": int(cnt),
                "active_start": str(yr_min),
                "active_end": str(yr_max),
                "active_days": days_in_range(str(yr_min), str(yr_max)),
                "rows_per_day": round(int(cnt) / days_in_range(str(yr_min), str(yr_max)), 2),
            }
            for yr, cnt, yr_min, yr_max in year_rows
        ]

        dup_hist = {str(int(k)): int(v) for k, v in dup_hist_rows}
        dup_groups = sum(int(v) for _, v in dup_hist_rows)
        max_mult = max((int(k) for k, _ in dup_hist_rows), default=1)
        scale_factor = exact_rows / rows_100k if rows_100k > 0 else 0.0
        col_pairs = (
            ("cities", "city"),
            ("companies", "company"),
            ("email_domains", "email_domain"),
            ("countries", "country"),
        )
        cardinality_saturation = {}
        for label, dkey in col_pairs:
            u100 = cards_100k[label]
            u2m = exact_distincts[dkey]
            growth = (u2m / u100) if u100 > 0 else 0.0
            cardinality_saturation[label] = {
                "unique_100k": u100,
                "unique_2m": u2m,
                "growth_ratio": round(growth, 2),
                "elasticity": round(growth / scale_factor, 3) if scale_factor > 0 else 0.0,
            }

        hll_audit = {
            col: {
                "exact": exact_distincts[col],
                "hll_estimate": int(rust_2m[f"approx_distinct_{col}"]),
                "rel_error_pct": round(_rel_err_pct(int(rust_2m[f"approx_distinct_{col}"]), exact_distincts[col]), 3),
            }
            for col in ("customer_id", "email", "city", "company", "email_domain")
        }

        metrics: dict[str, Any] = {
            "source_zip": wp.zip_2m.name,
            "zip_bytes": wp.zip_2m.stat().st_size,
            "uncompressed_csv_bytes": extracted_bytes,
            "rows_100k": rows_100k,
            "exact_rows": exact_rows,
            "scale_factor": round(scale_factor, 2),
            "duckdb_memory_limit": ctx.duckdb_memory_limit,
            "duckdb_threads": ctx.duckdb_threads,
            "rust_stream_elapsed_ms": round(float(rust_2m["elapsed_ms"]), 2),
            "rust_stream_memory": mem_rust.report.to_dict() if mem_rust.report else {},
            "rust_total_nulls": sum(int(x) for x in rust_2m["null_counts"]),  # type: ignore[attr-defined]
            "rust_embedded_comma_fields": int(rust_2m["embedded_comma_fields"]),
            "rust_email_matches_website": int(rust_2m["email_matches_website"]),
            "rust_by_scheme": rust_2m["by_scheme"],
            "rust_by_tld": rust_2m["by_tld"],
            "rust_phone1_ext": int(rust_2m["phone1_ext"]),
            "rust_phone2_ext": int(rust_2m["phone2_ext"]),
            "exact_parity_verified": True,
            "index_integrity_2m": {
                "min_index": min_idx_2m,
                "max_index": max_idx_2m,
                "distinct_indices": distinct_indices_2m,
                "contiguous": min_idx_2m == 1 and max_idx_2m == exact_rows and distinct_indices_2m == exact_rows,
            },
            "exact_unique_customer_ids": exact_distincts["customer_id"],
            "exact_duplicate_customer_ids": exact_rows - exact_distincts["customer_id"],
            "exact_unique_emails": exact_distincts["email"],
            "email_collisions": {
                "duplicate_groups": dup_groups,
                "max_multiplicity": max_mult,
                "histogram": dup_hist,
                "top_examples": [{"email": str(e), "count": int(n)} for e, n in top_dup_rows],
            },
            "overlap_100k_vs_2m": {
                "customer_id_overlap": cid_overlap,
                "email_overlap": email_overlap,
                "date_span_delta_days": date_delta_days,
            },
            "country_stats_2m": {
                "count": exact_distincts["country"],
                "mean": round(mean_c, 2),
                "std": round(std_c, 2),
                "congo": c_map.get("Congo", 0),
                "korea": c_map.get("Korea", 0),
                "outliers_z_gt_3": country_outliers,
            },
            "temporal_2m": {
                "min_date": min_date_2m,
                "max_date": max_date_2m,
                "calendar_days_expected": cal_expected_2m,
                "calendar_days_present": calendar_present_2m,
                "missing_days": cal_expected_2m - calendar_present_2m,
                "yearly_cohorts": yearly_cohorts,
            },
            "cardinality_saturation": cardinality_saturation,
            "hll_accuracy_audit": hll_audit,
        }
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        findings = tuple(evaluate_cross_scale_rules(metrics))
        return AnalyzerOutput(
            name=self.name,
            elapsed_ms=elapsed_ms,
            metrics=metrics,
            findings=findings,
        )
