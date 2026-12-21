"""Live end-to-end integration tests against hardened self-hosted Qdrant via stdlib HTTP store."""

from __future__ import annotations

import urllib.error
import urllib.request

import pytest

from aira import _aira_core as core
from aira import cosine_py
from aira.config import QdrantConfig
from aira.qdrant_deploy import dashboard_check, health_check
from aira.qdrant_store import QdrantVectorStore
from aira.search_service import search_customers

CFG = QdrantConfig()


def _collection_ready() -> bool:
    if not health_check(CFG, timeout_s=1.0):
        return False
    store = QdrantVectorStore(CFG, timeout_s=5.0)
    try:
        info = store.collection_info(CFG.collection_100k)
        return int(info.get("points_count") or 0) == 100_000
    except Exception:
        return False
    finally:
        store.close()


@pytest.mark.skipif(not _collection_ready(), reason="Run `uv run aira goal4` first to populate Qdrant")
def test_qdrant_collection_schema_and_live_cosine_parity() -> None:
    store = QdrantVectorStore(CFG, timeout_s=10.0)
    try:
        info = store.collection_info(CFG.collection_100k)
        assert info["points_count"] == 100_000
        assert (info.get("indexed_vectors_count") or 0) >= 90_000, (
            f"Expected real HNSW+SQ indexing, got indexed_vectors_count={info.get('indexed_vectors_count')}"
        )
        cfg = info["config"]
        assert cfg["params"]["vectors"]["on_disk"] is True
        assert cfg["quantization_config"]["scalar"]["type"] == "int8"
        assert cfg["quantization_config"]["scalar"]["always_ram"] is True

        q_vec = store.get_point_vector(CFG.collection_100k, 1)
        hits = store.query(CFG.collection_100k, q_vec, 10, with_vector=True, rescore=True)
        assert len(hits) == 10
        assert hits[0].id == 1

        for h in hits:
            assert h.vector is not None
            r_score = core.cosine_similarity(q_vec, h.vector)
            p_score = cosine_py.cosine_similarity(q_vec, h.vector)
            assert abs(r_score - p_score) < 1e-12
            assert abs(r_score - h.score) < 1e-6

        f_hits = store.query(
            CFG.collection_100k,
            q_vec,
            5,
            with_vector=False,
            filter_spec={"must": [{"key": "country", "match": {"value": "Japan"}}]},
            rescore=True,
        )
        assert f_hits
        assert all(p.payload.get("country") == "Japan" for p in f_hits)
    finally:
        store.close()


@pytest.mark.skipif(not _collection_ready(), reason="Run `uv run aira goal4` first to populate Qdrant")
def test_qdrant_api_key_enforced_and_dashboard_live() -> None:
    if CFG.api_key:
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            urllib.request.urlopen(f"{CFG.http_url}/collections", timeout=5.0)
        assert exc_info.value.code in (401, 403)
    assert dashboard_check(CFG), "Expected Qdrant /dashboard to return HTTP 200"


@pytest.mark.skipif(not _collection_ready(), reason="Run `uv run aira goal4` first to populate Qdrant")
def test_live_search_rerank_and_snapshot() -> None:
    hits = search_customers("Garza Ltd Japan", top_k=5, country="Japan", year=2021)
    assert hits
    assert all(h["country"] == "Japan" and h["year"] == 2021 for h in hits)
    assert all(float(h["abs_delta"]) < 1e-6 for h in hits)
    scores = [float(h["custom_cosine"]) for h in hits]
    assert scores == sorted(scores, reverse=True)

    store = QdrantVectorStore(CFG, timeout_s=30.0)
    try:
        snap = store.create_snapshot(CFG.collection_100k)
        assert snap.get("name"), f"Expected snapshot name in response: {snap}"
    finally:
        store.close()


@pytest.mark.skipif(not _collection_ready(), reason="Run `uv run aira goal4` first to populate Qdrant")
def test_verify_audit_passes_end_to_end() -> None:
    from aira.verify import run_verification

    report = run_verification()
    assert report["all_passed"] is True
    assert report["checks"]["live_qdrant"]["indexed_vectors_count"] >= 90_000
