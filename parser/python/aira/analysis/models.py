"""Typed contracts and context for the modular, zero-LLM AIRA analysis service."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from aira.config import QdrantConfig, WorkspacePaths
from aira.ports import CosineFn, TextEmbedder, VectorReader


def _default_cosine_fn() -> CosineFn:
    from aira import _aira_core as core

    return core.cosine_similarity

Severity = Literal["CRITICAL", "WARN", "INFO"]

SEVERITY_RANK: dict[Severity, int] = {
    "CRITICAL": 0,
    "WARN": 1,
    "INFO": 2,
}


@dataclass(frozen=True)
class Finding:
    severity: Severity
    code: str
    analyzer: str
    title: str
    detail: str
    evidence: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "severity": self.severity,
            "code": self.code,
            "analyzer": self.analyzer,
            "title": self.title,
            "detail": self.detail,
            "evidence": self.evidence,
        }


@dataclass(frozen=True)
class AnalyzerOutput:
    name: str
    elapsed_ms: float
    metrics: dict[str, Any]
    findings: tuple[Finding, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "elapsed_ms": round(self.elapsed_ms, 2),
            "metrics": self.metrics,
            "findings": [f.to_dict() for f in self.findings],
        }


@dataclass(frozen=True)
class AnalysisContext:
    paths: WorkspacePaths
    qdrant_cfg: QdrantConfig = field(default_factory=QdrantConfig)
    duckdb_memory_limit: str = "256MB"
    duckdb_threads: int = 2
    anisotropy_pairs: int = 500
    nn_sample_size: int = 150
    near_dupe_threshold: float = 0.80
    seed: int = 42
    store: VectorReader | None = None
    embedder: TextEmbedder | None = None
    cosine_fn: CosineFn = field(default_factory=_default_cosine_fn)


@dataclass(frozen=True)
class AnalysisReport:
    generated_at_utc: str
    platform: str
    analyzers_run: tuple[str, ...]
    total_elapsed_ms: float
    outputs: dict[str, AnalyzerOutput]
    findings: tuple[Finding, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "generated_at_utc": self.generated_at_utc,
            "platform": self.platform,
            "analyzers_run": list(self.analyzers_run),
            "total_elapsed_ms": round(self.total_elapsed_ms, 2),
            "findings": [f.to_dict() for f in self.findings],
            "outputs": {k: v.to_dict() for k, v in self.outputs.items()},
        }


class Analyzer(Protocol):
    name: str

    def run(self, ctx: AnalysisContext) -> AnalyzerOutput: ...
