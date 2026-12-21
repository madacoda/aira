"""SOLID architecture proofs (DIP, OCP, LSP) and Ponytail dependency hygiene tests."""

from __future__ import annotations

import math
import zipfile
from pathlib import Path
from typing import Any, Sequence

import pytest

from aira import _aira_core as core
from aira.config import WorkspacePaths
from aira.embedder import DeterministicCharNgramEmbedder
from aira.goal3_splitting import NoSplitPythonStrategy, benchmark_strategies
from aira.goal4_vector import run_goal4
from aira.ports import SearchHit, SplitResult, VectorPoint

PARSER_ROOT = Path(__file__).resolve().parents[1]


class _InMemoryVectorStore:
    """Offline fake implementing `ports.VectorStore` to prove Goal 4 DIP."""

    def __init__(self) -> None:
        self._cols: dict[str, dict[int, VectorPoint]] = {}
        self._dims: dict[str, int] = {}

    def recreate_collection(self, name: str, dim: int) -> None:
        self._cols[name] = {}
        self._dims[name] = dim

    def upsert_batch(self, name: str, points: Sequence[VectorPoint]) -> None:
        bucket = self._cols[name]
        for p in points:
            bucket[p.id] = p

    def finalize_collection(self, name: str, expected_points: int) -> dict[str, Any]:
        return {
            "status": "green",
            "points_count": len(self._cols[name]),
            "indexed_vectors_count": expected_points,
            "segments_count": 1,
        }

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
        must = (filter_spec or {}).get("must", [])
        scored: list[SearchHit] = []
        for p in self._cols[name].values():
            if any(p.payload.get(cond["key"]) != cond["match"]["value"] for cond in must):
                continue
            score = core.cosine_similarity(vector, p.vector)
            scored.append(
                SearchHit(
                    id=p.id,
                    score=score,
                    vector=list(p.vector) if with_vector else None,
                    payload=dict(p.payload),
                )
            )
        scored.sort(key=lambda h: (-h.score, h.id))
        return scored[:limit]

    def scroll_vectors(self, name: str, limit: int) -> list[SearchHit]:
        pts = list(self._cols[name].values())[:limit]
        return [
            SearchHit(id=p.id, score=1.0, vector=list(p.vector), payload=dict(p.payload))
            for p in pts
        ]

    def collection_info(self, name: str) -> dict[str, Any]:
        return {
            "points_count": len(self._cols[name]),
            "config": {"params": {"vectors": {"size": self._dims[name], "distance": "Cosine"}}},
        }

    def close(self) -> None:
        pass


def _write_synthetic_dataset(root: Path, n_rows: int = 30) -> WorkspacePaths:
    header = (
        "Index,Customer Id,First Name,Last Name,Company,City,Country,"
        "Phone 1,Phone 2,Email,Subscription Date,Website\r\n"
    )
    rows = [header]
    for i in range(1, n_rows + 1):
        country = "Japan" if i % 3 == 0 else "Congo"
        year = 2021 if i % 2 == 0 else 2020
        rows.append(
            f'{i},cid{i:012},First{i},Last{i},"Acme, Co {i}",Tokyo,{country},'
            f"123x{i},456,user{i}@example.com,{year}-05-10,https://example.com/\r\n"
        )
    content = "".join(rows).encode("utf-8")
    wp = WorkspacePaths.discover(root)
    wp.csv_100k.write_bytes(content)
    with zipfile.ZipFile(wp.zip_2m, "w", compression=zipfile.ZIP_BZIP2) as zf:
        zf.writestr("customers-2000000.csv", content)
    return wp


def test_goal4_dip_runs_completely_offline_with_fake_store(tmp_path: Path) -> None:
    wp = _write_synthetic_dataset(tmp_path, n_rows=24)
    store = _InMemoryVectorStore()
    embedder = DeterministicCharNgramEmbedder(dim=32)

    result = run_goal4(
        wp,
        store=store,
        embedder=embedder,
        num_queries=5,
        probe_rows=10,
        write_reports=False,
    )
    assert result["qdrant_deployment_mode"] == "injected_store"
    assert result["ingest_100k"]["points_ingested"] == 24
    assert result["stream_2m_zip_probe"]["rows_ingested"] == 10
    assert result["parity_and_recall"]["max_abs_rust_minus_python"] < 1e-12
    assert result["parity_and_recall"]["max_abs_custom_minus_qdrant"] < 1e-12
    assert result["parity_and_recall"]["recall_at_10"] == 1.0
    assert result["filtered_search_demo"]
    assert all(
        h["country"] == "Japan" and h["year"] == 2021
        for h in result["filtered_search_demo"]
    )


def test_goal3_ocp_accepts_custom_split_strategy(tmp_path: Path) -> None:
    wp = _write_synthetic_dataset(tmp_path, n_rows=12)

    class _CustomRustStreamStrategy:
        name = "custom_rust_stream"

        def run(self, csv_path: Path) -> SplitResult:
            res = core.stream_analyze_csv(str(csv_path))
            size = csv_path.stat().st_size
            return SplitResult(
                strategy=self.name,
                rows=int(res["rows"]),
                embedded_comma_fields=int(res["embedded_comma_fields"]),
                phone1_ext=int(res["phone1_ext"]),
                countries=len(res["by_country"]),
                congo=int(res["by_country"].get("Congo", 0)),
                elapsed_ms=float(res["elapsed_ms"]),
                bytes_read=size,
                bytes_written=0,
                io_amplification=1.0,
                peak_rss_mb=0.0,
                delta_rss_mb=0.0,
            )

    results = benchmark_strategies(
        wp.csv_100k,
        [NoSplitPythonStrategy(), _CustomRustStreamStrategy()],
    )
    assert [r.strategy for r in results] == ["1_no_split_python_single_pass", "custom_rust_stream"]
    assert results[0].rows == results[1].rows == 12


def test_text_embedder_lsp_contract() -> None:
    emb = DeterministicCharNgramEmbedder(dim=64)
    assert emb.encode([]) == []
    vecs = emb.encode(["Alice Smith | Acme | Tokyo, Japan", "Bob Jones"])
    assert len(vecs) == 2
    for v in vecs:
        assert len(v) == 64
        norm = math.sqrt(sum(x * x for x in v))
        assert abs(norm - 1.0) < 1e-5


def test_no_direct_httpx_imports_in_package() -> None:
    pkg_dir = PARSER_ROOT / "python" / "aira"
    offenders = [
        str(p.relative_to(PARSER_ROOT))
        for p in pkg_dir.rglob("*.py")
        if "import httpx" in p.read_text(encoding="utf-8")
        or "from httpx" in p.read_text(encoding="utf-8")
    ]
    assert not offenders, f"Unexpected direct httpx imports found: {offenders}"


def test_workspace_paths_monorepo_and_tmp_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    isolated = WorkspacePaths.discover(tmp_path)
    assert isolated.root == tmp_path
    assert isolated.repo_root == tmp_path
    assert isolated.csv_100k == tmp_path / "customers-100000.csv"
    assert isolated.reports_dir == tmp_path / "reports"
    assert isolated.strategies_results_dir == tmp_path / "strategies" / "results"

    sheets_dir = tmp_path / "strategies" / "files" / "sheets"
    sheets_dir.mkdir(parents=True)
    csv_file = sheets_dir / "customers-100000.csv"
    csv_file.write_text("Index\n", encoding="utf-8")
    parser_dir = tmp_path / "parser"
    parser_dir.mkdir()

    monkeypatch.setenv("AIRA_WORKSPACE_ROOT", str(parser_dir))
    monorepo = WorkspacePaths.discover()
    assert monorepo.root == parser_dir
    assert monorepo.repo_root == tmp_path
    assert monorepo.reports_dir == parser_dir / "reports"
    assert monorepo.infra_dir == parser_dir / "infra"
    assert monorepo.csv_100k == csv_file
    assert monorepo.strategies_results_dir == tmp_path / "strategies" / "results"
