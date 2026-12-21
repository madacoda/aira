"""Executable 4-pillar verification audit (runs identically on Windows host and Docker Linux)."""

from __future__ import annotations

import math
import platform
import subprocess
import sys
import urllib.error
import urllib.request

from aira import _aira_core as core
from aira import cosine_py
from aira.config import QdrantConfig, WorkspacePaths, sql_quote_literal
from aira.qdrant_deploy import dashboard_check, health_check
from aira.qdrant_store import QdrantVectorStore
from aira.search_service import search_customers

EXPECTED_CSV_100K_BYTES = 17_317_579
EXPECTED_ZIP_2M_BYTES = 109_965_875


def _check_sources(wp: WorkspacePaths) -> dict[str, object]:
    csv_bytes = wp.csv_100k.stat().st_size
    zip_bytes = wp.zip_2m.stat().st_size
    assert csv_bytes == EXPECTED_CSV_100K_BYTES, f"csv_100k size drift: {csv_bytes}"
    assert zip_bytes == EXPECTED_ZIP_2M_BYTES, f"zip_2m size drift: {zip_bytes}"
    return {"csv_100k_bytes": csv_bytes, "zip_2m_bytes": zip_bytes, "passed": True}


def _check_parser_parity(wp: WorkspacePaths) -> dict[str, object]:
    import duckdb

    stream_res = core.stream_analyze_csv(str(wp.csv_100k))
    vr_res = core.bench_virtual_byte_ranges(str(wp.csv_100k), 4)

    con = duckdb.connect(":memory:")
    try:
        con.execute("SET threads = 2;")
        con.execute(
            f"CREATE TEMP TABLE c AS SELECT * FROM read_csv_auto({sql_quote_literal(wp.csv_100k.as_posix())}, header=true);"
        )
        rows, congo, korea, domain_matches = con.execute(
            """
            SELECT
                COUNT(*),
                SUM(CASE WHEN "Country" = 'Congo' THEN 1 ELSE 0 END),
                SUM(CASE WHEN "Country" = 'Korea' THEN 1 ELSE 0 END),
                SUM(CASE WHEN lower(split_part("Email", '@', 2)) =
                    lower(regexp_replace(rtrim(split_part("Website", '://', 2), '/'), '^www\\.', ''))
                    THEN 1 ELSE 0 END)
            FROM c
            """
        ).fetchone()
        dup_emails = int(
            con.execute('SELECT COUNT(*) FROM (SELECT "Email" FROM c GROUP BY 1 HAVING COUNT(*) > 1)').fetchone()[0]
        )
    finally:
        con.close()

    assert int(rows) == int(stream_res["rows"]) == int(vr_res["rows"]) == 100_000
    assert sum(int(x) for x in stream_res["null_counts"]) == 0
    assert int(stream_res["embedded_comma_fields"]) == int(vr_res["embedded_comma_fields"]) == 33_083
    assert int(congo) == int(stream_res["by_country"]["Congo"]) == int(vr_res["by_country"]["Congo"]) == 835
    assert int(korea) == int(stream_res["by_country"]["Korea"]) == int(vr_res["by_country"]["Korea"]) == 820
    assert dup_emails == 5
    assert int(domain_matches) == int(stream_res["email_matches_website"]) == 19
    return {
        "rows": 100_000,
        "embedded_comma_fields": 33_083,
        "congo": 835,
        "korea": 820,
        "dup_emails": dup_emails,
        "domain_matches": int(domain_matches),
        "passed": True,
    }


def _check_zero_lib_cosine() -> dict[str, object]:
    for fn in (core.cosine_similarity, cosine_py.cosine_similarity):
        assert abs(fn([1e200, 2e200], [2e-200, 4e-200]) - 1.0) < 1e-12
        assert abs(fn([1.0, 0.0], [0.0, 1.0])) < 1e-12
        assert abs(fn([1.0, -2.0], [-3.0, 6.0]) + 1.0) < 1e-12
        assert fn([0.0, 0.0], [1.0, 2.0]) == 0.0
        try:
            fn([math.nan, 1.0], [1.0, 1.0])
            raise AssertionError("Expected ValueError on NaN")
        except ValueError:
            pass

    a, b = [0.3, -0.7, 1.2, 0.5], [-0.4, 0.8, 0.1, 2.3]
    delta = abs(core.cosine_similarity(a, b) - cosine_py.cosine_similarity(a, b))
    assert delta < 1e-12, f"Rust vs Python cosine delta too high: {delta}"

    # Verify pure-Python module imports zero high-level math/ML libraries in a fresh interpreter.
    probe = (
        "import sys, aira.cosine_py as c; "
        "assert abs(c.cosine_similarity([1.0, 0.0], [1.0, 0.0]) - 1.0) < 1e-12; "
        "banned = {'numpy','scipy','sklearn','torch','faiss','polars','duckdb'}; "
        "leaked = sorted(banned.intersection(sys.modules)); "
        "assert not leaked, f'leaked={leaked}'"
    )
    proc = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Isolation check failed: {proc.stderr or proc.stdout}"
    return {"rust_python_delta": delta, "isolated_import_ban": True, "passed": True}


def _check_live_qdrant(cfg: QdrantConfig) -> dict[str, object]:
    assert health_check(cfg, timeout_s=3.0), f"Qdrant /healthz failed at {cfg.http_url}"
    assert dashboard_check(cfg, timeout_s=3.0), f"Qdrant /dashboard failed at {cfg.http_url}"

    auth_code = None
    if cfg.api_key:
        try:
            urllib.request.urlopen(f"{cfg.http_url}/collections", timeout=5.0)
            raise AssertionError("Unauthenticated /collections unexpectedly succeeded")
        except urllib.error.HTTPError as exc:
            auth_code = exc.code
            assert auth_code in (401, 403), f"Expected 401/403 without api-key, got {auth_code}"

    store = QdrantVectorStore(cfg, timeout_s=15.0)
    try:
        info = store.collection_info(cfg.collection_100k)
        points = int(info.get("points_count") or 0)
        indexed = int(info.get("indexed_vectors_count") or 0)
        assert points == 100_000, f"Expected 100000 points, got {points}"
        assert indexed >= 90_000, f"Expected >=90000 indexed vectors, got {indexed}"
        vec_cfg = info["config"]["params"]["vectors"]
        sq_cfg = info["config"]["quantization_config"]["scalar"]
        assert vec_cfg["on_disk"] is True
        assert sq_cfg["type"] == "int8" and sq_cfg["always_ram"] is True

        hits = search_customers(
            "Garza Ltd Japan",
            store=store,
            collection=cfg.collection_100k,
            top_k=5,
            country="Japan",
            year=2021,
        )
        assert hits, "Expected filtered live search hits"
        max_delta = max(float(h["abs_delta"]) for h in hits)
        assert max_delta < 1e-6, f"Live rerank delta too high: {max_delta}"
    finally:
        store.close()

    return {
        "qdrant_url": cfg.http_url,
        "dashboard_200": True,
        "unauth_status_code": auth_code,
        "points_count": points,
        "indexed_vectors_count": indexed,
        "search_max_delta": max_delta,
        "passed": True,
    }


def run_verification(
    paths: WorkspacePaths | None = None,
    cfg: QdrantConfig | None = None,
) -> dict[str, object]:
    wp = paths or WorkspacePaths.discover()
    qc = cfg or QdrantConfig()
    checks = {
        "sources": _check_sources(wp),
        "parser_parity_100k": _check_parser_parity(wp),
        "zero_lib_cosine": _check_zero_lib_cosine(),
        "live_qdrant": _check_live_qdrant(qc),
    }
    return {
        "platform": f"{platform.system()} {platform.release()} ({platform.machine()})",
        "rust_engine": core.rust_engine_info(),
        "checks": checks,
        "all_passed": True,
    }
