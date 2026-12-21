"""Single-dataset DuckDB tabular integrity profiler and synthetic-data rule engine."""

from __future__ import annotations

import datetime as dt
import math
import time
from pathlib import Path
from typing import Any

import duckdb

from aira.analysis.models import AnalysisContext, AnalyzerOutput, Finding
from aira.config import sql_quote_ident, sql_quote_literal


def days_in_range(start_iso: str, end_iso: str) -> int:
    return (dt.date.fromisoformat(end_iso) - dt.date.fromisoformat(start_iso)).days + 1


def detect_right_censored_cohorts(yearly_cohorts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Flag partial-year cohorts whose raw count drops solely due to cutoff date."""
    full_years = [y for y in yearly_cohorts if int(y["active_days"]) >= 365]
    if not full_years:
        return []
    avg_count = sum(int(y["count"]) for y in full_years) / len(full_years)
    avg_rate = sum(float(y["rows_per_day"]) for y in full_years) / len(full_years)
    if avg_count <= 0 or avg_rate <= 0:
        return []

    flagged: list[dict[str, Any]] = []
    for y in yearly_cohorts:
        active_days = int(y["active_days"])
        count = int(y["count"])
        rate = float(y["rows_per_day"])
        if (
            active_days < 365
            and count < 0.80 * avg_count
            and abs(rate - avg_rate) / avg_rate <= 0.10
        ):
            flagged.append(
                {
                    "year": y["year"],
                    "count": count,
                    "active_days": active_days,
                    "active_end": y["active_end"],
                    "rows_per_day": rate,
                    "full_year_avg_count": round(avg_count, 1),
                    "full_year_avg_rate": round(avg_rate, 2),
                    "raw_drop_pct": round((1.0 - count / avg_count) * 100.0, 1),
                }
            )
    return flagged


def profile_customers_csv(csv_path: Path, *, threads: int = 4) -> dict[str, Any]:
    """Run vectorized DuckDB integrity, skew, temporal, and synthetic-forensics queries."""
    csv_sql_path = csv_path.as_posix()
    con = duckdb.connect(":memory:")
    try:
        con.execute(f"SET threads = {int(threads)};")
        con.execute(
            f"CREATE TEMP TABLE customers AS SELECT * FROM read_csv_auto({sql_quote_literal(csv_sql_path)}, header=true, all_varchar=false);"
        )

        overview = con.execute(
            """
            SELECT
                COUNT(*), COUNT(DISTINCT "Customer Id"),
                MIN(length("Customer Id")), MAX(length("Customer Id")),
                COUNT(DISTINCT "Email"), COUNT(DISTINCT "City"),
                COUNT(DISTINCT "Company"), COUNT(DISTINCT "Country"),
                COUNT(DISTINCT lower(split_part("Email", '@', 2))),
                MIN("Subscription Date")::VARCHAR, MAX("Subscription Date")::VARCHAR,
                MIN("Index"), MAX("Index"), COUNT(DISTINCT "Index"),
                COUNT(DISTINCT "Subscription Date")
            FROM customers
            """
        ).fetchone()

        cols = [r[0] for r in con.execute("DESCRIBE customers").fetchall()]
        null_exprs = ", ".join(
            f"SUM(CASE WHEN {sql_quote_ident(c)} IS NULL OR trim({sql_quote_ident(c)}::VARCHAR) = '' THEN 1 ELSE 0 END)"
            for c in cols
        )
        null_vals = con.execute(f"SELECT {null_exprs} FROM customers").fetchone()
        null_counts = {cols[i]: int(null_vals[i]) for i in range(len(cols))}

        comma_exprs = " + ".join(
            f"SUM(CASE WHEN strpos({sql_quote_ident(c)}::VARCHAR, ',') > 0 THEN 1 ELSE 0 END)"
            for c in cols
        )
        embedded_comma_fields = int(con.execute(f"SELECT {comma_exprs} FROM customers").fetchone()[0])

        dup_email_rows = con.execute(
            """
            WITH dupes AS (SELECT "Email" FROM customers GROUP BY "Email" HAVING COUNT(*) > 1)
            SELECT c."Email", c."Index", c."Customer Id", c."First Name", c."Last Name", c."Country"
            FROM customers c JOIN dupes d ON c."Email" = d."Email"
            ORDER BY c."Email", c."Index"
            """
        ).fetchall()
        dup_emails_grouped: dict[str, list[dict[str, object]]] = {}
        for em, idx, cid, fn, ln, country in dup_email_rows:
            dup_emails_grouped.setdefault(em, []).append(
                {"index": int(idx), "customer_id": cid, "name": f"{fn} {ln}", "country": country}
            )

        forensics = con.execute(
            """
            SELECT
                SUM(CASE WHEN lower(split_part("Email", '@', 2)) =
                    lower(regexp_replace(rtrim(split_part("Website", '://', 2), '/'), '^www\\.', ''))
                    THEN 1 ELSE 0 END),
                SUM(CASE WHEN strpos(lower(split_part("Email", '@', 1)), lower("First Name")) > 0 THEN 1 ELSE 0 END),
                SUM(CASE WHEN strpos(lower(split_part("Email", '@', 1)), lower("Last Name")) > 0 THEN 1 ELSE 0 END),
                SUM(CASE WHEN strpos(lower(split_part("Email", '@', 1)), lower("First Name")) > 0
                           OR strpos(lower(split_part("Email", '@', 1)), lower("Last Name")) > 0 THEN 1 ELSE 0 END)
            FROM customers
            """
        ).fetchone()
        domain_match_count = int(forensics[0] or 0)
        name_fn = int(forensics[1] or 0)
        name_ln = int(forensics[2] or 0)
        name_either = int(forensics[3] or 0)

        company_grammar_rows = con.execute(
            """
            SELECT
                CASE
                    WHEN strpos("Company", ',') > 0 THEN 'three_name_comma'
                    WHEN strpos("Company", '-') > 0 THEN 'hyphenated'
                    ELSE 'suffixed'
                END AS kind, COUNT(*)
            FROM customers GROUP BY 1 ORDER BY 2 DESC, 1 ASC
            """
        ).fetchall()
        company_suffix_rows = con.execute(
            """
            SELECT
                CASE
                    WHEN "Company" LIKE '% and Sons' THEN 'and Sons'
                    ELSE regexp_extract("Company", ' ([^ ]+)$', 1)
                END AS suf, COUNT(*)
            FROM customers
            WHERE strpos("Company", ',') = 0 AND strpos("Company", '-') = 0
            GROUP BY 1 ORDER BY 2 DESC, 1 ASC
            """
        ).fetchall()

        country_rows = con.execute(
            'SELECT "Country", COUNT(*) AS cnt FROM customers GROUP BY "Country" ORDER BY cnt DESC, "Country" ASC'
        ).fetchall()
        counts = [int(r[1]) for r in country_rows]
        mean_c = sum(counts) / len(counts)
        std_c = math.sqrt(sum((x - mean_c) ** 2 for x in counts) / len(counts))
        country_outliers = [
            {"country": name, "count": int(cnt), "z_score": round((cnt - mean_c) / std_c, 2)}
            for name, cnt in country_rows
            if std_c > 0 and (cnt - mean_c) / std_c > 3.0
        ]

        year_rows = con.execute(
            """
            SELECT strftime("Subscription Date", '%Y') AS yr, COUNT(*),
                   MIN("Subscription Date")::VARCHAR, MAX("Subscription Date")::VARCHAR
            FROM customers GROUP BY yr ORDER BY yr
            """
        ).fetchall()
        yearly_cohorts = [
            {
                "year": yr,
                "count": int(cnt),
                "active_start": yr_min,
                "active_end": yr_max,
                "active_days": days_in_range(yr_min, yr_max),
                "rows_per_day": round(int(cnt) / days_in_range(yr_min, yr_max), 2),
            }
            for yr, cnt, yr_min, yr_max in year_rows
        ]

        month_rows = con.execute(
            """SELECT strftime("Subscription Date", '%Y-%m') AS ym, COUNT(*) FROM customers GROUP BY ym ORDER BY ym"""
        ).fetchall()
        scheme_rows = con.execute(
            """SELECT split_part("Website", '://', 1) AS s, COUNT(*) AS cnt FROM customers GROUP BY s ORDER BY cnt DESC, s ASC"""
        ).fetchall()
        tld_rows = con.execute(
            """SELECT lower(regexp_extract("Website", '\\.([a-zA-Z]+)/?$', 1)) AS t, COUNT(*) AS cnt FROM customers GROUP BY t ORDER BY cnt DESC, t ASC"""
        ).fetchall()
        phone_ext = con.execute(
            """SELECT SUM(CASE WHEN strpos("Phone 1", 'x') > 0 THEN 1 ELSE 0 END), SUM(CASE WHEN strpos("Phone 2", 'x') > 0 THEN 1 ELSE 0 END) FROM customers"""
        ).fetchone()
        phone_shape_rows = con.execute(
            """
            SELECT
                CASE
                    WHEN "Phone 1" LIKE '+1-%' THEN '+1-XXX-...'
                    WHEN "Phone 1" LIKE '001-%' THEN '001-XXX-...'
                    WHEN "Phone 1" LIKE '(%' THEN '(XXX)...'
                    WHEN regexp_matches("Phone 1", '^[0-9]{3}\\.[0-9]{3}\\.[0-9]{4}') THEN 'XXX.XXX.XXXX'
                    WHEN regexp_matches("Phone 1", '^[0-9]{3}-[0-9]{3}-[0-9]{4}') THEN 'XXX-XXX-XXXX'
                    ELSE 'digits_or_other'
                END AS shape, COUNT(*)
            FROM customers GROUP BY 1 ORDER BY 2 DESC, 1 ASC
            """
        ).fetchall()
        top_email_domains = con.execute(
            """SELECT lower(split_part("Email", '@', 2)) AS dom, COUNT(*) AS cnt FROM customers GROUP BY dom ORDER BY cnt DESC, dom ASC LIMIT 10"""
        ).fetchall()
        top_cities = con.execute(
            'SELECT "City", COUNT(*) AS cnt FROM customers GROUP BY "City" ORDER BY cnt DESC, "City" ASC LIMIT 10'
        ).fetchall()
        top_companies = con.execute(
            'SELECT "Company", COUNT(*) AS cnt FROM customers GROUP BY "Company" ORDER BY cnt DESC, "Company" ASC LIMIT 10'
        ).fetchall()
        row_len_pcts = con.execute(
            """
            WITH lens AS (
                SELECT length("Index"::VARCHAR) + length("Customer Id") + length("First Name") +
                       length("Last Name") + length("Company") + length("City") + length("Country") +
                       length("Phone 1") + length("Phone 2") + length("Email") +
                       length("Subscription Date"::VARCHAR) + length("Website") AS total_len
                FROM customers
            )
            SELECT quantile_cont(total_len, 0.50), quantile_cont(total_len, 0.95),
                   quantile_cont(total_len, 0.99), MAX(total_len)
            FROM lens
            """
        ).fetchone()
    finally:
        con.close()

    total_rows = int(overview[0])
    min_index = int(overview[11])
    max_index = int(overview[12])
    distinct_indices = int(overview[13])
    min_date = str(overview[9])
    max_date = str(overview[10])
    calendar_expected = days_in_range(min_date, max_date)
    calendar_present = int(overview[14])
    dup_email_count = len(dup_emails_grouped)
    p1_ext = int(phone_ext[0] or 0)
    p2_ext = int(phone_ext[1] or 0)

    return {
        "schema_columns": cols,
        "rows": total_rows,
        "null_counts": null_counts,
        "total_nulls": sum(null_counts.values()),
        "embedded_comma_fields": embedded_comma_fields,
        "index_integrity": {
            "min_index": min_index,
            "max_index": max_index,
            "distinct_indices": distinct_indices,
            "contiguous": min_index == 1 and max_index == total_rows and distinct_indices == total_rows,
        },
        "customer_id": {
            "unique": int(overview[1]),
            "duplicates": total_rows - int(overview[1]),
            "min_len": int(overview[2]),
            "max_len": int(overview[3]),
        },
        "email": {
            "unique": int(overview[4]),
            "duplicate_groups": dup_email_count,
            "birthday_paradox_2m_projected_pairs": dup_email_count * (20**2),
            "examples": dup_emails_grouped,
        },
        "synthetic_forensics": {
            "email_domain_matches_website_domain": domain_match_count,
            "match_rate_pct": round(domain_match_count / total_rows * 100.0, 4),
            "name_in_email_local_part": {
                "first_name": name_fn,
                "last_name": name_ln,
                "either": name_either,
                "either_rate_pct": round(name_either / total_rows * 100.0, 4),
            },
        },
        "company_grammar": {
            "counts": {str(k): int(v) for k, v in company_grammar_rows},
            "suffixes": {str(k): int(v) for k, v in company_suffix_rows},
        },
        "cardinalities": {
            "cities": int(overview[5]),
            "companies": int(overview[6]),
            "countries": int(overview[7]),
            "email_domains": int(overview[8]),
        },
        "country_stats": {
            "mean": round(mean_c, 2),
            "std": round(std_c, 2),
            "top_5": [{"country": c, "count": int(n)} for c, n in country_rows[:5]],
            "outliers_z_gt_3": country_outliers,
        },
        "temporal": {
            "min_date": min_date,
            "max_date": max_date,
            "calendar_days_expected": calendar_expected,
            "calendar_days_present": calendar_present,
            "missing_days": calendar_expected - calendar_present,
            "months": len(month_rows),
            "min_month": {"month": min(month_rows, key=lambda x: x[1])[0], "count": int(min(month_rows, key=lambda x: x[1])[1])},
            "max_month": {"month": max(month_rows, key=lambda x: x[1])[0], "count": int(max(month_rows, key=lambda x: x[1])[1])},
            "yearly_cohorts": yearly_cohorts,
        },
        "website": {"schemes": {s: int(c) for s, c in scheme_rows}, "tlds": {t: int(c) for t, c in tld_rows}},
        "phones": {
            "phone1_with_ext": p1_ext,
            "phone2_with_ext": p2_ext,
            "phone1_ext_pct": round(p1_ext / total_rows * 100.0, 2),
            "phone2_ext_pct": round(p2_ext / total_rows * 100.0, 2),
            "phone1_shapes": {str(k): int(v) for k, v in phone_shape_rows},
        },
        "top_10": {
            "email_domains": [{"value": v, "count": int(c)} for v, c in top_email_domains],
            "cities": [{"value": v, "count": int(c)} for v, c in top_cities],
            "companies": [{"value": v, "count": int(c)} for v, c in top_companies],
        },
        "row_char_length_percentiles": {
            "p50": round(float(row_len_pcts[0]), 1),
            "p95": round(float(row_len_pcts[1]), 1),
            "p99": round(float(row_len_pcts[2]), 1),
            "max": int(row_len_pcts[3]),
        },
    }


def evaluate_tabular_rules(profile: dict[str, Any]) -> list[Finding]:
    """Emit deterministic rule-based findings from a tabular CSV profile."""
    findings: list[Finding] = []
    rows = int(profile["rows"])
    total_nulls = int(profile["total_nulls"])
    if total_nulls > 0:
        findings.append(
            Finding(
                severity="WARN",
                code="NULL_VALUES_DETECTED",
                analyzer="tabular",
                title="Null or blank cells present",
                detail=f"{total_nulls:,} null or blank cells found across {rows:,} rows.",
                evidence={"total_nulls": total_nulls},
            )
        )
    else:
        findings.append(
            Finding(
                severity="INFO",
                code="COMPLETENESS_CLEAN",
                analyzer="tabular",
                title="Zero null or blank cells",
                detail=f"All {len(profile['schema_columns'])} columns are populated across {rows:,} rows.",
                evidence={"rows": rows},
            )
        )

    idx = profile["index_integrity"]
    if not idx["contiguous"]:
        findings.append(
            Finding(
                severity="CRITICAL",
                code="INDEX_GAP_DETECTED",
                analyzer="tabular",
                title="Non-contiguous Index sequence",
                detail=(
                    f"Index spans {idx['min_index']}..{idx['max_index']} with "
                    f"{idx['distinct_indices']:,} distinct values for {rows:,} rows."
                ),
                evidence=dict(idx),
            )
        )

    missing_days = int(profile["temporal"]["missing_days"])
    if missing_days > 0:
        findings.append(
            Finding(
                severity="WARN",
                code="MISSING_CALENDAR_DAYS",
                analyzer="tabular",
                title="Calendar date gaps detected",
                detail=f"{missing_days} missing days within {profile['temporal']['min_date']} to {profile['temporal']['max_date']}.",
                evidence={"missing_days": missing_days},
            )
        )

    comma_fields = int(profile["embedded_comma_fields"])
    if comma_fields > 0:
        findings.append(
            Finding(
                severity="WARN",
                code="QUOTED_COMMAS_PRESENT",
                analyzer="tabular",
                title="Embedded RFC 4180 commas require proper CSV parsing",
                detail=(
                    f"{comma_fields:,} quoted fields contain commas "
                    f"({comma_fields / rows * 100:.2f}% of rows); naive split(',') will corrupt columns."
                ),
                evidence={"embedded_comma_fields": comma_fields},
            )
        )

    cid_dups = int(profile["customer_id"]["duplicates"])
    if cid_dups > 0:
        findings.append(
            Finding(
                severity="CRITICAL",
                code="PRIMARY_KEY_DUPLICATES",
                analyzer="tabular",
                title="Duplicate Customer Id values found",
                detail=f"{cid_dups:,} duplicate Customer Id rows detected.",
                evidence={"duplicates": cid_dups},
            )
        )
    else:
        findings.append(
            Finding(
                severity="INFO",
                code="PRIMARY_KEY_SAFE",
                analyzer="tabular",
                title="Customer Id is unique",
                detail=(
                    f"{profile['customer_id']['unique']:,} unique Customer Id values "
                    f"({profile['customer_id']['min_len']} chars)."
                ),
                evidence={"unique": profile["customer_id"]["unique"]},
            )
        )

    dup_email_groups = int(profile["email"]["duplicate_groups"])
    if dup_email_groups > 0:
        proj = int(profile["email"]["birthday_paradox_2m_projected_pairs"])
        findings.append(
            Finding(
                severity="WARN",
                code="UNSAFE_EMAIL_KEY",
                analyzer="tabular",
                title="Email is not unique",
                detail=(
                    f"{dup_email_groups:,} duplicate email groups found; Birthday Paradox "
                    f"projects ~{proj:,} pairs at 2M rows."
                ),
                evidence={"duplicate_groups": dup_email_groups, "projected_2m_pairs": proj},
            )
        )

    syn = profile["synthetic_forensics"]
    domain_matches = int(syn["email_domain_matches_website_domain"])
    name_either = int(syn["name_in_email_local_part"]["either"])
    if rows > 0 and (domain_matches / rows < 0.01) and (name_either / rows < 0.05):
        findings.append(
            Finding(
                severity="WARN",
                code="SYNTHETIC_INDEPENDENCE",
                analyzer="tabular",
                title="Columns appear independently sampled",
                detail=(
                    f"Email==Website domain matches: {domain_matches:,}/{rows:,} "
                    f"({syn['match_rate_pct']}%); name in email local-part: "
                    f"{name_either:,}/{rows:,} ({syn['name_in_email_local_part']['either_rate_pct']}%)."
                ),
                evidence={
                    "domain_matches": domain_matches,
                    "name_in_email_either": name_either,
                },
            )
        )

    outliers = profile["country_stats"]["outliers_z_gt_3"]
    if outliers:
        summary = ", ".join(f"{o['country']} ({o['count']:,}, +{o['z_score']}σ)" for o in outliers)
        findings.append(
            Finding(
                severity="WARN",
                code="CATEGORICAL_OUTLIER",
                analyzer="tabular",
                title="Country frequency outliers above 3 sigma",
                detail=f"Outliers over mean {profile['country_stats']['mean']}: {summary}.",
                evidence={"outliers": outliers},
            )
        )

    censored = detect_right_censored_cohorts(profile["temporal"]["yearly_cohorts"])
    for c in censored:
        findings.append(
            Finding(
                severity="WARN",
                code="RIGHT_CENSORED_PERIOD",
                analyzer="tabular",
                title=f"Year {c['year']} is right-censored",
                detail=(
                    f"Raw {c['year']} count ({c['count']:,}) is {c['raw_drop_pct']}% below full-year "
                    f"average ({c['full_year_avg_count']:,.1f}), but ends on {c['active_end']} "
                    f"({c['active_days']} days); rate is {c['rows_per_day']}/day vs "
                    f"{c['full_year_avg_rate']}/day full-year average."
                ),
                evidence=c,
            )
        )

    return findings


class TabularIntegrityAnalyzer:
    """Modular analyzer for single-file CSV quality, skew, temporal, and generator rules."""

    name = "tabular"

    def run(self, ctx: AnalysisContext) -> AnalyzerOutput:
        csv_path = ctx.paths.csv_100k
        if not csv_path.exists():
            raise FileNotFoundError(f"Missing dataset: {csv_path}")

        t0 = time.perf_counter()
        profile = profile_customers_csv(csv_path, threads=max(1, ctx.duckdb_threads))
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        findings = tuple(evaluate_tabular_rules(profile))

        metrics: dict[str, Any] = {
            "file": csv_path.name,
            "file_bytes": csv_path.stat().st_size,
            "engine": f"duckdb {duckdb.__version__}",
            **profile,
        }
        return AnalyzerOutput(
            name=self.name,
            elapsed_ms=elapsed_ms,
            metrics=metrics,
            findings=findings,
        )
