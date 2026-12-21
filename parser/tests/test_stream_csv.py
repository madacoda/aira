"""Tests for Rust O(1) RFC 4180 CSV & BZip2-ZIP streamer and HyperLogLog accuracy."""

from __future__ import annotations

import zipfile
from pathlib import Path

from aira import _aira_core as core
from aira.config import WorkspacePaths


def test_stream_bzip2_zip_with_quoted_commas_and_escaped_quotes(tmp_path: Path) -> None:
    csv_body = (
        "Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website\r\n"
        '1,abc123456789012,Alice,"O""Brien","Kirby, Vaughn and Sanders",Paris,France,123x4,567,alice@example.com,2021-06-15,https://www.example.com/\r\n'
        '2,def123456789012,Bob,Smith,"Acme, Inc.",Tokyo,Japan,123,567x9,bob@other.org,2022-01-10,http://site.org/\r\n'
    )
    zip_path = tmp_path / "synthetic_bzip2.zip"
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_BZIP2) as zf:
        zf.writestr("inner.csv", csv_body.encode("utf-8"))

    res = core.stream_analyze_csv(str(zip_path))
    assert res["source_mode"] == "zip_bzip2"
    assert res["rows"] == 2
    assert sum(res["null_counts"]) == 0
    assert res["embedded_comma_fields"] == 2
    assert res["phone1_ext"] == 1
    assert res["phone2_ext"] == 1
    assert res["email_matches_website"] == 1
    assert res["by_country"] == {"France": 1, "Japan": 1}
    assert res["by_scheme"] == {"https": 1, "http": 1}
    assert res["by_tld"] == {"com": 1, "org": 1}
    assert res["min_date"] == "2021-06-15"
    assert res["max_date"] == "2022-01-10"


def test_real_customers_100k_exact_and_hll_accuracy() -> None:
    csv_path = WorkspacePaths.discover().csv_100k
    res = core.stream_analyze_csv(str(csv_path))

    assert res["rows"] == 100_000
    assert sum(res["null_counts"]) == 0
    assert res["embedded_comma_fields"] == 33_083
    assert res["by_country"]["Congo"] == 835
    assert res["by_country"]["Korea"] == 820
    assert res["email_matches_website"] == 19
    assert res["min_date"] == "2020-01-01"
    assert res["max_date"] == "2022-05-29"
    assert res["phone1_ext"] == 59_954
    assert res["phone2_ext"] == 60_090

    # HLL (p=14) error must stay well below 2.5% against verified exact cardinalities.
    exact_pairs = [
        ("approx_distinct_customer_id", 100_000),
        ("approx_distinct_email", 99_995),
        ("approx_distinct_city", 49_154),
        ("approx_distinct_company", 71_994),
        ("approx_distinct_email_domain", 38_322),
    ]
    for key, exact in exact_pairs:
        rel_err = abs(res[key] - exact) / exact
        assert rel_err < 0.025, f"{key} HLL error {rel_err:.4f} >= 0.025 (est={res[key]}, exact={exact})"
