"""OCP + DIP orchestrator composing pluggable AIRA analyzers."""

from __future__ import annotations

import datetime as dt
import platform
import time
from pathlib import Path
from typing import Sequence

from aira.analysis.cross_scale import CrossScaleAnalyzer
from aira.analysis.models import (
    SEVERITY_RANK,
    AnalysisContext,
    AnalysisReport,
    Analyzer,
    AnalyzerOutput,
    Finding,
)
from aira.analysis.renderer import write_insights_outputs
from aira.analysis.tabular import TabularIntegrityAnalyzer
from aira.analysis.vector_space import VectorSpaceAnalyzer
from aira.config import QdrantConfig, WorkspacePaths
from aira.ports import TextEmbedder, VectorReader


def default_analyzers(*, include_vector: bool = True) -> tuple[Analyzer, ...]:
    analyzers: list[Analyzer] = [TabularIntegrityAnalyzer(), CrossScaleAnalyzer()]
    if include_vector:
        analyzers.append(VectorSpaceAnalyzer())
    return tuple(analyzers)


class AnalysisService:
    """Runs any sequence of `Analyzer` plugins and aggregates severity-sorted findings."""

    def __init__(self, analyzers: Sequence[Analyzer]) -> None:
        by_name: dict[str, Analyzer] = {}
        for analyzer in analyzers:
            if analyzer.name in by_name:
                raise ValueError(f"Duplicate analyzer name: {analyzer.name!r}")
            by_name[analyzer.name] = analyzer
        self._analyzers = by_name

    @property
    def analyzer_names(self) -> tuple[str, ...]:
        return tuple(self._analyzers.keys())

    def run(
        self,
        ctx: AnalysisContext,
        *,
        only: Sequence[str] | None = None,
    ) -> AnalysisReport:
        if only is not None:
            requested = list(dict.fromkeys(only))
            unknown = [name for name in requested if name not in self._analyzers]
            if unknown:
                valid = ", ".join(self.analyzer_names)
                raise ValueError(f"Unknown analyzer(s): {', '.join(unknown)}. Valid: {valid}")
            selected = [self._analyzers[name] for name in requested]
        else:
            selected = list(self._analyzers.values())

        t0 = time.perf_counter()
        outputs: dict[str, AnalyzerOutput] = {}
        collected: list[tuple[int, int, Finding]] = []
        seq = 0
        for analyzer in selected:
            out = analyzer.run(ctx)
            outputs[analyzer.name] = out
            for f in out.findings:
                collected.append((SEVERITY_RANK[f.severity], seq, f))
                seq += 1

        collected.sort(key=lambda item: (item[0], item[1]))
        total_ms = (time.perf_counter() - t0) * 1000.0
        return AnalysisReport(
            generated_at_utc=dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            platform=f"{platform.system()} {platform.release()} ({platform.machine()})",
            analyzers_run=tuple(outputs.keys()),
            total_elapsed_ms=total_ms,
            outputs=outputs,
            findings=tuple(item[2] for item in collected),
        )


def run_insights(
    paths: WorkspacePaths | None = None,
    *,
    qdrant_cfg: QdrantConfig | None = None,
    only: Sequence[str] | None = None,
    include_vector: bool = True,
    json_out: Path | None = None,
    md_out: Path | None = None,
    write_outputs: bool = True,
    store: VectorReader | None = None,
    embedder: TextEmbedder | None = None,
    duckdb_memory_limit: str = "256MB",
    duckdb_threads: int = 2,
) -> AnalysisReport:
    wp = paths or WorkspacePaths.discover()
    ctx = AnalysisContext(
        paths=wp,
        qdrant_cfg=qdrant_cfg or QdrantConfig(),
        duckdb_memory_limit=duckdb_memory_limit,
        duckdb_threads=duckdb_threads,
        store=store,
        embedder=embedder,
    )
    service = AnalysisService(default_analyzers(include_vector=include_vector))
    report = service.run(ctx, only=only)
    if write_outputs:
        write_insights_outputs(
            report,
            json_path=json_out or (wp.reports_dir / "insights.json"),
            md_path=md_out or (wp.strategies_results_dir / "insights.md"),
        )
    return report
