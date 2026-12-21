"""Offline unit tests for the modular zero-LLM AIRA analysis service and rule engines."""

from __future__ import annotations

import json
import zipfile
from pathlib import Path
from typing import Any, Sequence

import pytest

from aira.analysis import (
    AnalysisContext,
    AnalysisService,
    AnalyzerOutput,
    Finding,
    evaluate_cross_scale_rules,
    evaluate_tabular_rules,
    evaluate_vector_rules,
    run_insights,
)
from aira.config import QdrantConfig, WorkspacePaths
from aira.csv_io import customer_payload, format_customer_profile, iter_customer_rows
from aira.embedder import DeterministicCharNgramEmbedder
from aira.goal1_insights import run_goal1
from aira.ports import SearchHit, VectorPoint


class _OfflineVectorStore:
    """Minimal in-memory VectorReader for testing VectorSpaceAnalyzer offline."""

    def __init__(self) -> None:
        self._cols: dict[str, dict[int, VectorPoint]] = {}
        self._dim = 0

    def load(self, name: str, dim: int, points: Sequence[VectorPoint]) -> None:
        self._dim = dim
        self._cols[name] = {p.id: p for p in points}

    def query(
        self,
        name: str,
        vector: Sequence[float],
        limit: int,
        *,
        with_vector: bool = True,
        filter_spec: dict[str, Any] | None = None,
        rescore: bool = True,
    ) -> list[SearchHit]:
        from aira import _aira_core as core

        scored = [
            SearchHit(
                id=p.id,
                score=core.cosine_similarity(vector, p.vector),
                vector=list(p.vector) if with_vector else None,
                payload=dict(p.payload),
            )
            for p in self._cols[name].values()
        ]
        scored.sort(key=lambda h: (-h.score, h.id))
        return scored[:limit]

    def scroll_vectors(self, name: str, limit: int) -> list[SearchHit]:
        return [
            SearchHit(id=p.id, score=1.0, vector=list(p.vector), payload=dict(p.payload))
            for p in list(self._cols[name].values())[:limit]
        ]

    def collection_info(self, name: str) -> dict[str, Any]:
        n = len(self._cols[name])
        return {
            "status": "green",
            "points_count": n,
            "indexed_vectors_count": n,
            "segments_count": 1,
            "config": {
                "params": {"vectors": {"size": self._dim, "on_disk": True}},
                "quantization_config": {"scalar": {"type": "int8", "always_ram": True}},
            },
        }

    def close(self) -> None:
        pass


def _write_synthetic_workspace(root: Path, n_rows: int = 30) -> WorkspacePaths:
    header = (
        "Index,Customer Id,First Name,Last Name,Company,City,Country,"
        "Phone 1,Phone 2,Email,Subscription Date,Website\r\n"
    )
    countries = ("Congo", "Korea", "Japan", "Brazil")
    rows_100k = [header]
    rows_2m = [header]
    for i in range(1, n_rows + 1):
        country = countries[i % len(countries)]
        day = f"{(i % 28) + 1:02d}"
        year = 2020 if i % 2 == 0 else 2021
        email = "dup@example.org" if i <= 2 else f"user{i}@alpha{i}.org"
        rows_100k.append(
            f'{i},cid{i:012},Fn{i},Ln{i},"Acme, Beta {i}",City{i % 5},{country},'
            f"(555) 123-{i:04d}x{i},555-000-{i:04d},{email},{year}-05-{day},https://site{i}.com/\r\n"
        )
        email_2m = "triple@example.net" if i <= 3 else f"m{i}@beta{i}.net"
        rows_2m.append(
            f'{i},mid{i:012},Mf{i},Ml{i},"Beta-Gamma {i}",City{i % 3},{country},'
            f"555.123.{i:04d},001-555-000-{i:04d},{email_2m},{year}-06-{day},http://m{i}.org/\r\n"
        )

    wp = WorkspacePaths.discover(root)
    wp.csv_100k.write_bytes("".join(rows_100k).encode("utf-8"))
    with zipfile.ZipFile(wp.zip_2m, "w", compression=zipfile.ZIP_BZIP2) as zf:
        zf.writestr("customers-2000000.csv", "".join(rows_2m).encode("utf-8"))
    return wp


def test_analysis_service_ocp_and_only_filter(tmp_path: Path) -> None:
    class _CustomAnalyzer:
        def __init__(self, name: str, sev: str, code: str) -> None:
            self.name = name
            self._sev = sev
            self._code = code

        def run(self, ctx: AnalysisContext) -> AnalyzerOutput:
            return AnalyzerOutput(
                name=self.name,
                elapsed_ms=1.0,
                metrics={"ok": True},
                findings=(Finding(self._sev, self._code, self.name, self._code, f"from {self.name}"),),  # type: ignore[arg-type]
            )

    svc = AnalysisService(
        [
            _CustomAnalyzer("alpha", "INFO", "A_INFO"),
            _CustomAnalyzer("beta", "CRITICAL", "B_CRIT"),
            _CustomAnalyzer("gamma", "WARN", "G_WARN"),
        ]
    )
    ctx = AnalysisContext(paths=WorkspacePaths.discover(tmp_path))
    report = svc.run(ctx)
    assert [f.severity for f in report.findings] == ["CRITICAL", "WARN", "INFO"]
    assert [f.code for f in report.findings] == ["B_CRIT", "G_WARN", "A_INFO"]

    subset = svc.run(ctx, only=["gamma", "alpha"])
    assert subset.analyzers_run == ("gamma", "alpha")
    assert [f.code for f in subset.findings] == ["G_WARN", "A_INFO"]

    with pytest.raises(ValueError, match="Unknown analyzer"):
        svc.run(ctx, only=["missing"])

    with pytest.raises(ValueError, match="Duplicate analyzer"):
        AnalysisService([_CustomAnalyzer("dup", "INFO", "X"), _CustomAnalyzer("dup", "INFO", "Y")])


def test_tabular_rules_trigger_expected_findings() -> None:
    profile = {
        "schema_columns": ["a"] * 12,
        "rows": 100_000,
        "total_nulls": 0,
        "embedded_comma_fields": 33_083,
        "index_integrity": {"min_index": 1, "max_index": 100_001, "distinct_indices": 100_000, "contiguous": False},
        "customer_id": {"unique": 100_000, "duplicates": 0, "min_len": 15, "max_len": 15},
        "email": {"unique": 99_995, "duplicate_groups": 5, "birthday_paradox_2m_projected_pairs": 2_000},
        "synthetic_forensics": {
            "email_domain_matches_website_domain": 19,
            "match_rate_pct": 0.019,
            "name_in_email_local_part": {"first_name": 181, "last_name": 150, "either": 331, "either_rate_pct": 0.331},
        },
        "country_stats": {
            "mean": 411.5,
            "std": 42.6,
            "outliers_z_gt_3": [{"country": "Congo", "count": 835, "z_score": 9.94}],
        },
        "temporal": {
            "min_date": "2020-01-01",
            "max_date": "2022-05-29",
            "missing_days": 0,
            "yearly_cohorts": [
                {"year": "2020", "count": 41898, "active_days": 366, "active_end": "2020-12-31", "rows_per_day": 114.48},
                {"year": "2021", "count": 41211, "active_days": 365, "active_end": "2021-12-31", "rows_per_day": 112.91},
                {"year": "2022", "count": 16891, "active_days": 149, "active_end": "2022-05-29", "rows_per_day": 113.36},
            ],
        },
    }
    codes = {f.code for f in evaluate_tabular_rules(profile)}
    assert {
        "COMPLETENESS_CLEAN",
        "INDEX_GAP_DETECTED",
        "QUOTED_COMMAS_PRESENT",
        "PRIMARY_KEY_SAFE",
        "UNSAFE_EMAIL_KEY",
        "SYNTHETIC_INDEPENDENCE",
        "CATEGORICAL_OUTLIER",
        "RIGHT_CENSORED_PERIOD",
    }.issubset(codes)


def test_cross_scale_rules_trigger_saturation_and_unsafe_email() -> None:
    metrics = {
        "scale_factor": 20.0,
        "overlap_100k_vs_2m": {"customer_id_overlap": 0, "email_overlap": 113, "date_span_delta_days": 1},
        "exact_unique_customer_ids": 2_000_000,
        "exact_duplicate_customer_ids": 0,
        "email_collisions": {
            "duplicate_groups": 1_249,
            "max_multiplicity": 3,
            "histogram": {"2": 1248, "3": 1},
            "top_examples": [{"email": "meagan67@graham.com", "count": 3}],
        },
        "cardinality_saturation": {
            "cities": {"unique_100k": 49_154, "unique_2m": 119_928, "growth_ratio": 2.44, "elasticity": 0.122},
            "companies": {"unique_100k": 71_994, "unique_2m": 1_158_713, "growth_ratio": 16.09, "elasticity": 0.805},
        },
        "hll_accuracy_audit": {"email": {"exact": 1_998_750, "hll_estimate": 1_993_000, "rel_error_pct": 0.288}},
        "temporal_2m": {"yearly_cohorts": []},
    }
    by_code = {f.code: f for f in evaluate_cross_scale_rules(metrics)}
    assert by_code["INDEPENDENT_DATASETS"].severity == "INFO"
    assert by_code["UNSAFE_EMAIL_KEY_AT_SCALE"].severity == "CRITICAL"
    assert by_code["VOCABULARY_SATURATION"].severity == "WARN"
    assert by_code["HLL_SKETCH_VERIFIED"].severity == "INFO"


def test_vector_rules_trigger_anisotropy_and_driver() -> None:
    base = {
        "collection": {"points_count": 100_000, "indexed_vectors_count": 100_000},
        "max_abs_custom_minus_qdrant": 1.2e-7,
        "near_dupe_threshold": 0.80,
        "anisotropy": {
            "with_static_labels": {"mean": 0.5754, "median": 0.5746, "p95": 0.72, "max": 0.85},
            "raw_values_only": {"mean": 0.1336, "median": 0.1314, "p95": 0.30, "max": 0.55},
            "reduction_factor": 4.31,
        },
        "nn1_attribution": {
            "sample_count": 150,
            "same_country": 61,
            "same_country_pct": 40.7,
            "country_random_baseline_pct": 0.41,
            "country_lift": 99.3,
        },
        "near_duplicates": [{"custom_cosine": 0.8562}],
    }
    by_code = {f.code: f for f in evaluate_vector_rules(base)}
    assert by_code["VECTOR_PARITY_VERIFIED"].severity == "INFO"
    assert by_code["EMBEDDING_ANISOTROPY"].severity == "WARN"
    assert by_code["DOMINANT_SIMILARITY_DRIVER"].severity == "INFO"
    assert by_code["NEAR_DUPLICATES_DETECTED"].severity == "INFO"

    degraded = {**base, "collection": {"points_count": 100_000, "indexed_vectors_count": 10_000}}
    assert any(f.code == "VECTOR_INDEX_UNHEALTHY" and f.severity == "CRITICAL" for f in evaluate_vector_rules(degraded))


def test_full_analysis_service_offline_end_to_end(tmp_path: Path) -> None:
    wp = _write_synthetic_workspace(tmp_path, n_rows=24)
    embedder = DeterministicCharNgramEmbedder(dim=32)
    rows = list(iter_customer_rows(wp.csv_100k))
    vecs = embedder.encode([format_customer_profile(r) for r in rows])
    points = [VectorPoint(id=i + 1, vector=v, payload=customer_payload(r)) for i, (r, v) in enumerate(zip(rows, vecs))]
    store = _OfflineVectorStore()
    store.load(QdrantConfig().collection_100k, embedder.dim, points)

    json_out = wp.reports_dir / "insights.json"
    md_out = wp.strategies_results_dir / "insights.md"
    report = run_insights(
        wp,
        store=store,
        embedder=embedder,
        json_out=json_out,
        md_out=md_out,
        duckdb_memory_limit="128MB",
        duckdb_threads=1,
    )
    assert report.analyzers_run == ("tabular", "cross_scale", "vector_space")
    assert not (wp.tmp_dir / "customers-2000000.csv").exists()
    assert json_out.exists() and md_out.exists()

    parsed = json.loads(json_out.read_text(encoding="utf-8"))
    assert parsed["outputs"]["cross_scale"]["metrics"]["overlap_100k_vs_2m"]["customer_id_overlap"] == 0
    assert parsed["outputs"]["cross_scale"]["metrics"]["email_collisions"]["max_multiplicity"] == 3
    md_text = md_out.read_text(encoding="utf-8")
    assert "Data Insights Report (Deterministic, Zero-LLM)" in md_text
    assert "!" not in md_text
    # Ensure unescaped pipe characters never break Markdown table column counts.
    for line in md_text.splitlines():
        if line.startswith("| `CRITICAL` |") or line.startswith("| `WARN` |") or line.startswith("| `INFO` |"):
            unescaped = line.replace("\\|", "")
            assert unescaped.count("|") == 5, f"Broken findings table row: {line}"


def test_goal1_refactor_preserves_schema(tmp_path: Path) -> None:
    wp = _write_synthetic_workspace(tmp_path, n_rows=20)
    result = run_goal1(wp)
    for key in (
        "rows",
        "customer_id",
        "email",
        "synthetic_forensics",
        "country_stats",
        "temporal",
        "website",
        "phones",
        "top_10",
        "row_char_length_percentiles",
    ):
        assert key in result
    assert (wp.reports_dir / "insights_100k.json").exists()
    assert (wp.reports_dir / "insights_100k.md").exists()
