"""Modular, deterministic, zero-LLM customer CSV and vector-space analysis service."""

from __future__ import annotations

from typing import Any

_EXPORTS: dict[str, tuple[str, str]] = {
    "CrossScaleAnalyzer": ("aira.analysis.cross_scale", "CrossScaleAnalyzer"),
    "evaluate_cross_scale_rules": ("aira.analysis.cross_scale", "evaluate_cross_scale_rules"),
    "AnalysisContext": ("aira.analysis.models", "AnalysisContext"),
    "AnalysisReport": ("aira.analysis.models", "AnalysisReport"),
    "Analyzer": ("aira.analysis.models", "Analyzer"),
    "AnalyzerOutput": ("aira.analysis.models", "AnalyzerOutput"),
    "Finding": ("aira.analysis.models", "Finding"),
    "render_insights_markdown": ("aira.analysis.renderer", "render_insights_markdown"),
    "write_insights_outputs": ("aira.analysis.renderer", "write_insights_outputs"),
    "AnalysisService": ("aira.analysis.service", "AnalysisService"),
    "default_analyzers": ("aira.analysis.service", "default_analyzers"),
    "run_insights": ("aira.analysis.service", "run_insights"),
    "TabularIntegrityAnalyzer": ("aira.analysis.tabular", "TabularIntegrityAnalyzer"),
    "evaluate_tabular_rules": ("aira.analysis.tabular", "evaluate_tabular_rules"),
    "profile_customers_csv": ("aira.analysis.tabular", "profile_customers_csv"),
    "VectorSpaceAnalyzer": ("aira.analysis.vector_space", "VectorSpaceAnalyzer"),
    "evaluate_vector_rules": ("aira.analysis.vector_space", "evaluate_vector_rules"),
}

__all__ = sorted(_EXPORTS.keys())


def __getattr__(name: str) -> Any:
    target = _EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module 'aira.analysis' has no attribute {name!r}")
    mod_name, attr = target
    mod = __import__(mod_name, fromlist=[attr])
    return getattr(mod, attr)
