"""Goal 3: OCP-extensible file-splitting benchmark across 100k (17 MB) vs 2M (349 MB) CSVs."""

from __future__ import annotations

import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Sequence

from aira import _aira_core as core
from aira.config import CustomerCol, WorkspacePaths
from aira.csv_io import iter_customer_rows
from aira.ports import SplitResult, SplitStrategy
from aira.reporting import write_goal3_report
from aira.telemetry import MemorySampler


class NoSplitPythonStrategy:
    """Single-pass no-split Python stdlib csv.reader baseline (1x read, 0x write)."""

    name = "1_no_split_python_single_pass"

    def run(self, csv_path: Path) -> SplitResult:
        t0 = time.perf_counter()
        rows = commas = phone1_ext = 0
        by_country: dict[str, int] = {}
        with MemorySampler(f"s1_{csv_path.name}", interval_sec=0.02) as mem:
            for rec in iter_customer_rows(csv_path):
                rows += 1
                for fld in rec:
                    if "," in fld:
                        commas += 1
                if "x" in rec[CustomerCol.PHONE_1]:
                    phone1_ext += 1
                country = rec[CustomerCol.COUNTRY]
                by_country[country] = by_country.get(country, 0) + 1
        file_bytes = csv_path.stat().st_size
        return SplitResult(
            strategy=self.name,
            rows=rows,
            embedded_comma_fields=commas,
            phone1_ext=phone1_ext,
            countries=len(by_country),
            congo=by_country.get("Congo", 0),
            elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            bytes_read=file_bytes,
            bytes_written=0,
            io_amplification=1.0,
            peak_rss_mb=round(mem.report.peak_rss_mb, 2) if mem.report else 0.0,
            delta_rss_mb=round(mem.report.delta_rss_mb, 2) if mem.report else 0.0,
        )


def _rust_split_result(name: str, csv_path: Path, res: dict[str, object], mem: MemorySampler) -> SplitResult:
    file_bytes = csv_path.stat().st_size
    by_country: dict[str, int] = res["by_country"]  # type: ignore[assignment]
    return SplitResult(
        strategy=name,
        rows=int(res["rows"]),
        embedded_comma_fields=int(res["embedded_comma_fields"]),
        phone1_ext=int(res["phone1_ext"]),
        countries=len(by_country),
        congo=int(by_country.get("Congo", 0)),
        elapsed_ms=round(float(res["elapsed_ms"]), 2),
        bytes_read=file_bytes,
        bytes_written=0,
        io_amplification=1.0,
        peak_rss_mb=round(mem.report.peak_rss_mb, 2) if mem.report else 0.0,
        delta_rss_mb=round(mem.report.delta_rss_mb, 2) if mem.report else 0.0,
        extra={"chunks_used": int(res["chunks_used"])},
    )


class RingBufferRustStrategy:
    """Bounded producer-consumer ring-buffer streaming in Rust (1x read, 0x write)."""

    def __init__(self, batch_rows: int = 4096, channel_cap: int = 8) -> None:
        self.batch_rows = batch_rows
        self.channel_cap = channel_cap
        self.name = "2_bounded_ring_buffer_rust"

    def run(self, csv_path: Path) -> SplitResult:
        with MemorySampler(f"s2_{csv_path.name}", interval_sec=0.02) as mem:
            res = core.bench_ring_buffer(
                str(csv_path),
                batch_rows=self.batch_rows,
                channel_cap=self.channel_cap,
            )
        return _rust_split_result(self.name, csv_path, res, mem)


class VirtualByteRangeRustStrategy:
    """GIL-free Rayon virtual byte-range partitioning in Rust (1x read, 0x write)."""

    def __init__(self, num_chunks: int = 8) -> None:
        self.num_chunks = num_chunks
        self.name = f"3_virtual_byte_ranges_rust_{num_chunks}c"

    def run(self, csv_path: Path) -> SplitResult:
        with MemorySampler(f"s3_{csv_path.name}", interval_sec=0.02) as mem:
            res = core.bench_virtual_byte_ranges(str(csv_path), self.num_chunks)
        return _rust_split_result(self.name, csv_path, res, mem)


class PhysicalShardingStrategy:
    """Physical CSV sharding with header propagation + parallel Rust parse (3x disk I/O)."""

    def __init__(self, shard_root: Path, num_shards: int = 8) -> None:
        self.shard_root = shard_root
        self.num_shards = num_shards
        self.name = f"4_physical_file_sharding_{num_shards}s"

    def run(self, csv_path: Path) -> SplitResult:
        shard_dir = self.shard_root / f"shards_{csv_path.stem}"
        if shard_dir.exists():
            shutil.rmtree(shard_dir)
        shard_dir.mkdir(parents=True, exist_ok=True)
        file_bytes = csv_path.stat().st_size
        written_bytes = 0

        try:
            with MemorySampler(f"s4_{csv_path.name}", interval_sec=0.02) as mem:
                t0 = time.perf_counter()
                shard_paths = [shard_dir / f"shard_{i:02d}.csv" for i in range(self.num_shards)]
                with csv_path.open("rb") as src:
                    header = src.readline()
                    handles = [p.open("wb") for p in shard_paths]
                    try:
                        for h in handles:
                            h.write(header)
                            written_bytes += len(header)
                        idx = 0
                        while chunk := src.readlines(256 * 1024):
                            handles[idx % self.num_shards].writelines(chunk)
                            written_bytes += sum(len(line) for line in chunk)
                            idx += 1
                    finally:
                        for h in handles:
                            h.close()
                split_ms = (time.perf_counter() - t0) * 1000.0

                t1 = time.perf_counter()
                reread_bytes = sum(p.stat().st_size for p in shard_paths)
                with ThreadPoolExecutor(max_workers=self.num_shards) as pool:
                    parts = list(pool.map(lambda p: core.bench_virtual_byte_ranges(str(p), 1), shard_paths))
                parse_ms = (time.perf_counter() - t1) * 1000.0

                by_country: dict[str, int] = {}
                for p in parts:
                    for k, v in p["by_country"].items():
                        by_country[k] = by_country.get(k, 0) + int(v)

            total_io = file_bytes + written_bytes + reread_bytes
            return SplitResult(
                strategy=self.name,
                rows=sum(int(p["rows"]) for p in parts),
                embedded_comma_fields=sum(int(p["embedded_comma_fields"]) for p in parts),
                phone1_ext=sum(int(p["phone1_ext"]) for p in parts),
                countries=len(by_country),
                congo=by_country.get("Congo", 0),
                elapsed_ms=round(split_ms + parse_ms, 2),
                bytes_read=file_bytes + reread_bytes,
                bytes_written=written_bytes,
                io_amplification=round(total_io / file_bytes, 2),
                peak_rss_mb=round(mem.report.peak_rss_mb, 2) if mem.report else 0.0,
                delta_rss_mb=round(mem.report.delta_rss_mb, 2) if mem.report else 0.0,
                extra={"split_ms": round(split_ms, 2), "parse_ms": round(parse_ms, 2)},
            )
        finally:
            if shard_dir.exists():
                shutil.rmtree(shard_dir, ignore_errors=True)


def default_strategies(shard_root: Path, num_chunks: int = 8) -> list[SplitStrategy]:
    return [
        NoSplitPythonStrategy(),
        RingBufferRustStrategy(),
        VirtualByteRangeRustStrategy(num_chunks=num_chunks),
        PhysicalShardingStrategy(shard_root=shard_root, num_shards=num_chunks),
    ]


def benchmark_strategies(
    csv_path: Path,
    strategies: Sequence[SplitStrategy],
) -> list[SplitResult]:
    """Execute any sequence of SplitStrategy implementations and assert exact parity."""
    if not strategies:
        raise ValueError("At least one SplitStrategy is required")
    results = [s.run(csv_path) for s in strategies]
    base = results[0]
    for r in results[1:]:
        assert r.rows == base.rows, f"Row mismatch: {r} vs {base}"
        assert r.embedded_comma_fields == base.embedded_comma_fields, f"Comma mismatch: {r}"
        assert r.phone1_ext == base.phone1_ext, f"Phone ext mismatch: {r}"
        assert r.countries == base.countries, f"Country count mismatch: {r}"
        assert r.congo == base.congo, f"Congo mismatch: {r}"
    return results


def run_goal3(
    paths: WorkspacePaths | None = None,
    *,
    strategies: Sequence[SplitStrategy] | None = None,
) -> dict[str, object]:
    wp = paths or WorkspacePaths.discover()
    wp.tmp_dir.mkdir(parents=True, exist_ok=True)
    wp.reports_dir.mkdir(parents=True, exist_ok=True)
    active = list(strategies) if strategies is not None else default_strategies(wp.tmp_dir)
    csv_2m = wp.tmp_dir / "customers-2000000.csv"

    res_100k = [r.to_dict() for r in benchmark_strategies(wp.csv_100k, active)]
    try:
        core.extract_zip_csv(str(wp.zip_2m), str(csv_2m))
        res_2m = [r.to_dict() for r in benchmark_strategies(csv_2m, active)]
    finally:
        csv_2m.unlink(missing_ok=True)

    payload: dict[str, object] = {
        "customers_100k_17mb": res_100k,
        "customers_2m_349mb": res_2m,
        "all_parity_checks_passed": True,
    }
    write_goal3_report(wp.reports_dir, payload)
    return payload
