"""Goal 1: Deep analytical profiling of customers-100000.csv using DuckDB vectorized SQL."""

from __future__ import annotations

import time

import duckdb

from aira.analysis.tabular import profile_customers_csv
from aira.config import WorkspacePaths
from aira.reporting import write_goal1_report
from aira.telemetry import MemorySampler


def run_goal1(paths: WorkspacePaths | None = None) -> dict[str, object]:
    wp = paths or WorkspacePaths.discover()
    if not wp.csv_100k.exists():
        raise FileNotFoundError(f"Missing dataset: {wp.csv_100k}")
    wp.reports_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    with MemorySampler("goal1_duckdb_100k", interval_sec=0.02) as mem:
        profile = profile_customers_csv(wp.csv_100k, threads=4)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    result: dict[str, object] = {
        "file": wp.csv_100k.name,
        "file_bytes": wp.csv_100k.stat().st_size,
        "engine": f"duckdb {duckdb.__version__}",
        "elapsed_ms": round(elapsed_ms, 2),
        "memory": mem.report.to_dict() if mem.report else {},
        **profile,
    }
    write_goal1_report(wp.reports_dir, result)
    return result
