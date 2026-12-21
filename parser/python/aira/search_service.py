"""Live search reranking and near-duplicate mining over deployed Qdrant using zero-lib cosine."""

from __future__ import annotations

from typing import Any

from aira import _aira_core as core
from aira import cosine_py
from aira.config import QdrantConfig
from aira.embedder import build_embedder
from aira.ports import CosineFn, TextEmbedder, VectorReader, VectorStore
from aira.qdrant_store import QdrantVectorStore


def _build_filter(country: str | None, year: int | None) -> dict[str, Any] | None:
    must: list[dict[str, Any]] = []
    if country:
        must.append({"key": "country", "match": {"value": country}})
    if year is not None:
        must.append({"key": "subscription_year", "match": {"value": year}})
    return {"must": must} if must else None


def search_customers(
    query_text: str,
    *,
    store: VectorStore | None = None,
    embedder: TextEmbedder | None = None,
    collection: str = "customers_100k",
    top_k: int = 5,
    fetch_k: int = 50,
    country: str | None = None,
    year: int | None = None,
    rust_cosine: CosineFn = core.cosine_similarity,
    python_cosine: CosineFn = cosine_py.cosine_similarity,
) -> list[dict[str, object]]:
    """Query deployed Qdrant, then rerank candidates client-side using zero-lib cosine math."""
    owns_store = store is None
    active_store: VectorStore = QdrantVectorStore(QdrantConfig()) if owns_store else store
    active_embedder = embedder or build_embedder(prefer_model2vec=True)

    try:
        q_vec = active_embedder.encode([query_text])[0]
        hits = active_store.query(
            collection,
            q_vec,
            max(top_k, fetch_k),
            with_vector=True,
            filter_spec=_build_filter(country, year),
            rescore=True,
        )
        reranked: list[dict[str, object]] = []
        for h in hits:
            assert h.vector is not None, f"Expected vector payload for point {h.id}"
            r_score = rust_cosine(q_vec, h.vector)
            py_score = python_cosine(q_vec, h.vector)
            assert abs(r_score - py_score) < 1e-12, f"Rust vs Python cosine diverged on id={h.id}"
            reranked.append(
                {
                    "id": h.id,
                    "name": h.payload.get("name"),
                    "company": h.payload.get("company"),
                    "city": h.payload.get("city"),
                    "country": h.payload.get("country"),
                    "year": h.payload.get("subscription_year"),
                    "qdrant_score": round(h.score, 7),
                    "custom_cosine": round(r_score, 7),
                    "abs_delta": abs(r_score - h.score),
                }
            )
        reranked.sort(key=lambda r: (-float(r["custom_cosine"]), int(r["id"])))
        return reranked[:top_k]
    finally:
        if owns_store:
            active_store.close()


def find_near_duplicates(
    *,
    store: VectorReader | None = None,
    collection: str = "customers_100k",
    sample_size: int = 100,
    min_score: float = 0.85,
    limit_pairs: int = 10,
    cosine_fn: CosineFn = core.cosine_similarity,
) -> list[dict[str, object]]:
    """Scroll sample vectors from live Qdrant and verify near-duplicate pairs with exact cosine."""
    owns_store = store is None
    active_store: VectorReader = QdrantVectorStore(QdrantConfig()) if owns_store else store

    try:
        seeds = active_store.scroll_vectors(collection, sample_size)
        seen_pairs: set[tuple[int, int]] = set()
        found: list[dict[str, object]] = []

        for src in seeds:
            assert src.vector is not None
            neighbors = active_store.query(collection, src.vector, 5, with_vector=True, rescore=True)
            for nb in neighbors:
                if nb.id == src.id or nb.vector is None:
                    continue
                pair_key = (min(src.id, nb.id), max(src.id, nb.id))
                if pair_key in seen_pairs:
                    continue
                seen_pairs.add(pair_key)

                exact = cosine_fn(src.vector, nb.vector)
                if exact >= min_score:
                    found.append(
                        {
                            "id_a": src.id,
                            "id_b": nb.id,
                            "custom_cosine": round(exact, 6),
                            "qdrant_score": round(nb.score, 6),
                            "profile_a": f"{src.payload.get('name')} | {src.payload.get('company')} | {src.payload.get('city')}, {src.payload.get('country')}",
                            "profile_b": f"{nb.payload.get('name')} | {nb.payload.get('company')} | {nb.payload.get('city')}, {nb.payload.get('country')}",
                        }
                    )

        found.sort(key=lambda p: (-float(p["custom_cosine"]), int(p["id_a"]), int(p["id_b"])))
        return found[:limit_pairs]
    finally:
        if owns_store:
            active_store.close()
