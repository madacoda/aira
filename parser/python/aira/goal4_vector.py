"""Goal 4: DIP-clean vector ingestion, parity audit, Recall@K, and cosine speed benchmark."""

from __future__ import annotations

import random
import time
from pathlib import Path

from aira import _aira_core as core
from aira import cosine_py
from aira.config import CustomerCol, QdrantConfig, WorkspacePaths
from aira.csv_io import customer_payload, format_customer_profile, iter_customer_rows
from aira.embedder import build_embedder
from aira.ports import CosineFn, TextEmbedder, VectorPoint, VectorStore
from aira.qdrant_deploy import ensure_qdrant_running, get_version_info
from aira.qdrant_store import QdrantVectorStore
from aira.reporting import write_goal4_report
from aira.telemetry import MemorySampler


def _ingest_stream(
    source_path: Path,
    collection: str,
    embedder: TextEmbedder,
    store: VectorStore,
    *,
    label: str,
    limit: int | None = None,
    batch_size: int = 2000,
    retain_matrix: bool = False,
    finalize: bool = True,
    compact_payload: bool = False,
) -> tuple[core.VectorMatrix | None, dict[str, object]]:
    """Unified streaming ingest for both plain `.csv` and BZip2 `.zip` sources."""
    store.recreate_collection(collection, embedder.dim)
    matrix = core.VectorMatrix(embedder.dim) if retain_matrix else None
    t0 = time.perf_counter()
    embed_s = upsert_s = optimize_s = 0.0
    count = 0

    with MemorySampler(label, interval_sec=0.1) as mem:
        batch_rows: list[list[str]] = []
        batch_texts: list[str] = []

        def _flush() -> None:
            nonlocal embed_s, upsert_s, count
            if not batch_rows:
                return
            te = time.perf_counter()
            vecs = embedder.encode(batch_texts)
            embed_s += time.perf_counter() - te

            if matrix is not None:
                matrix.extend_rows(vecs)
            points = [
                VectorPoint(
                    id=int(row[CustomerCol.INDEX]),  # Integer Index — NEVER Email!
                    vector=vec,
                    payload=customer_payload(row, compact=compact_payload),
                )
                for row, vec in zip(batch_rows, vecs)
            ]
            tu = time.perf_counter()
            store.upsert_batch(collection, points)
            upsert_s += time.perf_counter() - tu
            count += len(points)
            batch_rows.clear()
            batch_texts.clear()

        for row in iter_customer_rows(source_path, limit=limit):
            batch_rows.append(row)
            batch_texts.append(format_customer_profile(row))
            if len(batch_rows) >= batch_size:
                _flush()
        _flush()

        col_final: dict[str, object] = {}
        if finalize:
            t_opt = time.perf_counter()
            col_final = store.finalize_collection(collection, expected_points=count)
            optimize_s = time.perf_counter() - t_opt

    total_s = time.perf_counter() - t0
    stats: dict[str, object] = {
        "collection": collection,
        "points_ingested": count,
        "indexed_vectors_count": int(col_final.get("indexed_vectors_count") or 0),
        "segments_count": int(col_final.get("segments_count") or 0),
        "dim": embedder.dim,
        "embedder": embedder.name,
        "total_s": round(total_s, 2),
        "embed_s": round(embed_s, 2),
        "upsert_s": round(upsert_s, 2),
        "optimize_hnsw_s": round(optimize_s, 2),
        "rows_per_sec_end_to_end": round(count / total_s, 1) if total_s > 0 else 0.0,
        "memory": mem.report.to_dict() if mem.report else {},
    }
    return matrix, stats


def _benchmark_cosine(
    matrix: core.VectorMatrix,
    python_cosine: CosineFn,
) -> dict[str, object]:
    """Compare pure Python vs zero-crate Rust `VectorMatrix` (zero float-list boxing)."""
    n_total = len(matrix)
    query = matrix.row(0)
    py_n = min(5_000, n_total)
    sample_rows = [matrix.row(i) for i in range(py_n)]

    t0 = time.perf_counter()
    for row in sample_rows:
        python_cosine(query, row)
    py_ms = (time.perf_counter() - t0) * 1000.0
    py_ns_per_pair = (py_ms * 1e6) / py_n

    k = min(10, n_total)
    t1 = time.perf_counter()
    seq_hits = matrix.top_k(query, k, parallel=False)
    rust_seq_ms = (time.perf_counter() - t1) * 1000.0

    t2 = time.perf_counter()
    par_hits = matrix.top_k(query, k, parallel=True)
    rust_par_ms = (time.perf_counter() - t2) * 1000.0
    assert seq_hits == par_hits

    rust_seq_ns = (rust_seq_ms * 1e6) / n_total
    rust_par_ns = (rust_par_ms * 1e6) / n_total
    return {
        "dim": matrix.dim,
        "pure_python_sample_rows": py_n,
        "pure_python_sample_ms": round(py_ms, 2),
        "pure_python_ns_per_pair": round(py_ns_per_pair, 1),
        "pure_python_projected_100k_s": round((py_ns_per_pair * n_total) / 1e9, 2),
        "rust_seq_100k_ms": round(rust_seq_ms, 2),
        "rust_seq_ns_per_pair": round(rust_seq_ns, 1),
        "rust_par_100k_ms": round(rust_par_ms, 2),
        "rust_par_ns_per_pair": round(rust_par_ns, 1),
        "speedup_rust_seq_vs_python": round(py_ns_per_pair / rust_seq_ns, 1) if rust_seq_ns > 0 else 0.0,
        "speedup_rust_par_vs_python": round(py_ns_per_pair / rust_par_ns, 1) if rust_par_ns > 0 else 0.0,
    }


def _audit_parity_and_recall(
    store: VectorStore,
    collection: str,
    matrix: core.VectorMatrix,
    rust_cosine: CosineFn,
    python_cosine: CosineFn,
    num_queries: int,
) -> dict[str, object]:
    n_rows = len(matrix)
    actual_q = min(num_queries, n_rows)
    top_k = min(50, n_rows)
    top_10 = min(10, n_rows)
    rng = random.Random(42)
    query_indices = rng.sample(range(n_rows), actual_q)

    max_rust_py_delta = 0.0
    max_custom_store_delta = 0.0
    recall_10_hits = recall_50_hits = 0
    latencies_ms: list[float] = []

    for q_idx in query_indices:
        q_vec = matrix.row(q_idx)
        tq = time.perf_counter()
        hits = store.query(collection, q_vec, top_k, with_vector=True, rescore=True)
        latencies_ms.append((time.perf_counter() - tq) * 1000.0)

        store_ids = [h.id for h in hits]
        for h in hits:
            assert h.vector is not None, f"Expected vector payload for point {h.id}"
            r_score = rust_cosine(q_vec, h.vector)
            py_score = python_cosine(q_vec, h.vector)
            max_rust_py_delta = max(max_rust_py_delta, abs(r_score - py_score))
            max_custom_store_delta = max(max_custom_store_delta, abs(r_score - h.score))

        gt = matrix.top_k(q_vec, top_k, parallel=True)
        gt_ids = [row_idx + 1 for row_idx, _ in gt]  # CSV Index starts at 1
        recall_10_hits += len(set(store_ids[:top_10]) & set(gt_ids[:top_10]))
        recall_50_hits += len(set(store_ids[:top_k]) & set(gt_ids[:top_k]))

    latencies_ms.sort()
    assert max_rust_py_delta < 1e-12, f"Rust vs Python cosine diverged: {max_rust_py_delta}"
    assert max_custom_store_delta < 1e-5, f"Custom vs Store diverged: {max_custom_store_delta}"
    return {
        "num_queries": actual_q,
        "max_abs_rust_minus_python": max_rust_py_delta,
        "max_abs_custom_minus_qdrant": max_custom_store_delta,
        "parity_pass_1e6": max_custom_store_delta < 1e-6,
        "recall_at_10": round(recall_10_hits / (actual_q * top_10), 4),
        "recall_at_50": round(recall_50_hits / (actual_q * top_k), 4),
        "qdrant_query_p50_ms": round(latencies_ms[len(latencies_ms) // 2], 2),
        "qdrant_query_p95_ms": round(latencies_ms[min(len(latencies_ms) - 1, int(len(latencies_ms) * 0.95))], 2),
    }


def run_goal4(
    paths: WorkspacePaths | None = None,
    *,
    store: VectorStore | None = None,
    embedder: TextEmbedder | None = None,
    rust_cosine: CosineFn = core.cosine_similarity,
    python_cosine: CosineFn = cosine_py.cosine_similarity,
    num_queries: int = 50,
    probe_rows: int = 10_000,
    force_hash_embedder: bool = False,
    write_reports: bool = True,
) -> dict[str, object]:
    """Run Goal 4 with full Dependency Inversion (injectable store, embedder, cosine fns)."""
    wp = paths or WorkspacePaths.discover()
    cfg = QdrantConfig()
    owns_store = store is None

    if owns_store:
        deploy_mode = ensure_qdrant_running(wp, cfg)
        qdrant_version: object = get_version_info(cfg).get("version")
        active_store: VectorStore = QdrantVectorStore(cfg)
    else:
        deploy_mode = "injected_store"
        qdrant_version = "injected"
        active_store = store

    active_embedder = embedder or build_embedder(prefer_model2vec=not force_hash_embedder)

    try:
        matrix, ingest_stats = _ingest_stream(
            wp.csv_100k,
            cfg.collection_100k,
            active_embedder,
            active_store,
            label="goal4_ingest_100k",
            retain_matrix=True,
            finalize=True,
            compact_payload=False,
        )
        assert matrix is not None

        _, probe_stats = _ingest_stream(
            wp.zip_2m,
            cfg.collection_2m_probe,
            active_embedder,
            active_store,
            label="goal4_stream_2m_probe",
            limit=probe_rows,
            finalize=False,
            compact_payload=True,
        )
        probe_rate = float(probe_stats["rows_per_sec_end_to_end"])
        probe_2m = {
            "collection": cfg.collection_2m_probe,
            "streamed_directly_from_bzip2_zip": True,
            "rows_ingested": probe_stats["points_ingested"],
            "elapsed_s": probe_stats["total_s"],
            "rows_per_sec": probe_rate,
            "projected_full_2m_minutes": round((2_000_000 / probe_rate) / 60.0, 2) if probe_rate > 0 else 0.0,
            "memory": probe_stats["memory"],
        }

        parity = _audit_parity_and_recall(
            active_store,
            cfg.collection_100k,
            matrix,
            rust_cosine,
            python_cosine,
            num_queries=num_queries,
        )

        demo_q = matrix.row(0)
        filt_hits = active_store.query(
            cfg.collection_100k,
            demo_q,
            5,
            with_vector=True,
            filter_spec={
                "must": [
                    {"key": "country", "match": {"value": "Japan"}},
                    {"key": "subscription_year", "match": {"value": 2021}},
                ]
            },
            rescore=True,
        )
        filtered_demo = [
            {
                "id": h.id,
                "country": h.payload.get("country"),
                "year": h.payload.get("subscription_year"),
                "company": h.payload.get("company"),
                "qdrant_score": round(h.score, 7),
                "rust_cosine": round(rust_cosine(demo_q, h.vector or []), 7),
                "python_cosine": round(python_cosine(demo_q, h.vector or []), 7),
            }
            for h in filt_hits
        ]

        cosine_bench = _benchmark_cosine(matrix, python_cosine)
        col_info = active_store.collection_info(cfg.collection_100k)
    finally:
        if owns_store:
            active_store.close()

    result: dict[str, object] = {
        "qdrant_deployment_mode": deploy_mode,
        "qdrant_version": qdrant_version,
        "collection_100k": cfg.collection_100k,
        "collection_config": col_info.get("config", {}),
        "ingest_100k": ingest_stats,
        "parity_and_recall": parity,
        "cosine_speed_benchmark": cosine_bench,
        "filtered_search_demo": filtered_demo,
        "stream_2m_zip_probe": probe_2m,
    }
    if write_reports:
        write_goal4_report(wp.reports_dir, result)
    return result
