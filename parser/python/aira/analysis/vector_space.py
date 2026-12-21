"""Vector-space diagnostics analyzer: anisotropy A/B, NN attribution, near-dupes, and HNSW health."""

from __future__ import annotations

from collections import Counter
import random
import statistics
import time
from typing import Any

from aira.analysis.models import AnalysisContext, AnalyzerOutput, Finding
from aira.config import CustomerCol
from aira.csv_io import format_customer_profile, format_customer_raw, iter_customer_rows
from aira.embedder import build_embedder
from aira.ports import VectorReader
from aira.qdrant_store import QdrantVectorStore


def _summarize(values: list[float]) -> dict[str, float]:
    if not values:
        return {"mean": 0.0, "median": 0.0, "p95": 0.0, "max": 0.0}
    ordered = sorted(values)
    p95_idx = min(len(ordered) - 1, int(0.95 * (len(ordered) - 1)))
    return {
        "mean": round(sum(ordered) / len(ordered), 4),
        "median": round(float(statistics.median(ordered)), 4),
        "p95": round(ordered[p95_idx], 4),
        "max": round(ordered[-1], 4),
    }


def _sample_pairs(n_items: int, n_pairs: int, rng: random.Random) -> list[tuple[int, int]]:
    total_possible = n_items * (n_items - 1) // 2
    target = min(n_pairs, total_possible)
    if target <= 0:
        return []
    if target >= total_possible // 2:
        all_pairs = [(i, j) for i in range(n_items) for j in range(i + 1, n_items)]
        rng.shuffle(all_pairs)
        return all_pairs[:target]
    seen: set[tuple[int, int]] = set()
    while len(seen) < target:
        i = rng.randrange(n_items)
        j = rng.randrange(n_items)
        if i == j:
            continue
        pair = (i, j) if i < j else (j, i)
        seen.add(pair)
    return list(seen)


def evaluate_vector_rules(metrics: dict[str, Any]) -> list[Finding]:
    """Emit deterministic findings from live Qdrant and embedding diagnostics."""
    findings: list[Finding] = []
    idx = metrics["collection"]
    points = int(idx["points_count"])
    indexed = int(idx["indexed_vectors_count"])
    max_delta = float(metrics["max_abs_custom_minus_qdrant"])
    if points > 0 and (indexed < int(points * 0.90) or max_delta >= 1e-5):
        findings.append(
            Finding(
                severity="CRITICAL",
                code="VECTOR_INDEX_UNHEALTHY",
                analyzer="vector_space",
                title="Vector index coverage or cosine parity below threshold",
                detail=(
                    f"indexed_vectors_count={indexed:,}/{points:,}, "
                    f"max |custom - qdrant|={max_delta:.3e}."
                ),
                evidence={
                    "points_count": points,
                    "indexed_vectors_count": indexed,
                    "max_abs_custom_minus_qdrant": max_delta,
                },
            )
        )
    else:
        findings.append(
            Finding(
                severity="INFO",
                code="VECTOR_PARITY_VERIFIED",
                analyzer="vector_space",
                title="Vector index and cosine parity verified",
                detail=(
                    f"{indexed:,}/{points:,} indexed vectors, "
                    f"max |custom - qdrant|={max_delta:.3e}."
                ),
                evidence={
                    "points_count": points,
                    "indexed_vectors_count": indexed,
                    "max_abs_custom_minus_qdrant": max_delta,
                },
            )
        )

    aniso = metrics["anisotropy"]
    labeled_mean = float(aniso["with_static_labels"]["mean"])
    reduction = aniso["reduction_factor"]
    if labeled_mean > 0.35 and reduction is not None and float(reduction) >= 2.0:
        findings.append(
            Finding(
                severity="WARN",
                code="EMBEDDING_ANISOTROPY",
                analyzer="vector_space",
                title="Static field labels inflate baseline cosine similarity",
                detail=(
                    f"With labels mean cosine is {labeled_mean:.4f} vs raw values "
                    f"{aniso['raw_values_only']['mean']:.4f} ({reduction:.2f}x reduction)."
                ),
                evidence=dict(aniso),
            )
        )

    attr = metrics["nn1_attribution"]
    lift = attr["country_lift"]
    if lift is not None and float(lift) >= 10.0:
        findings.append(
            Finding(
                severity="INFO",
                code="DOMINANT_SIMILARITY_DRIVER",
                analyzer="vector_space",
                title="Country dominates top-1 nearest-neighbor matches",
                detail=(
                    f"{attr['same_country_pct']:.1f}% ({attr['same_country']}/{attr['sample_count']}) "
                    f"share Country vs {attr['country_random_baseline_pct']:.2f}% random "
                    f"({lift:.1f}x lift)."
                ),
                evidence=dict(attr),
            )
        )

    dupes = metrics["near_duplicates"]
    if dupes:
        findings.append(
            Finding(
                severity="INFO",
                code="NEAR_DUPLICATES_DETECTED",
                analyzer="vector_space",
                title="Near-duplicate profile pairs found",
                detail=f"{len(dupes)} pair(s) scored >= {metrics['near_dupe_threshold']:.2f} (top {dupes[0]['custom_cosine']:.4f}).",
                evidence={"count": len(dupes), "top_score": dupes[0]["custom_cosine"]},
            )
        )

    return findings


# ponytail: live NN attribution scrolls nn_sample_size points for fast diagnostics; upgrade to full-corpus batch audit if exact global NN graph is required.
class VectorSpaceAnalyzer:
    """Audits Qdrant collection config, embedding anisotropy, NN attribution, and near-duplicates."""

    name = "vector_space"

    def run(self, ctx: AnalysisContext) -> AnalyzerOutput:
        if not ctx.paths.csv_100k.exists():
            raise FileNotFoundError(f"Missing dataset: {ctx.paths.csv_100k}")

        t0 = time.perf_counter()
        owns_store = ctx.store is None
        active_store: VectorReader = (
            QdrantVectorStore(ctx.qdrant_cfg, timeout_s=30.0) if owns_store else ctx.store
        )
        collection = ctx.qdrant_cfg.collection_100k
        embedder = ctx.embedder or build_embedder(prefer_model2vec=True)

        try:
            info = active_store.collection_info(collection)
            cfg_section = info.get("config") or {}
            vec_cfg = (cfg_section.get("params") or {}).get("vectors") or {}
            sq_cfg = (cfg_section.get("quantization_config") or {}).get("scalar") or {}
            collection_summary = {
                "name": collection,
                "status": info.get("status"),
                "points_count": int(info.get("points_count") or 0),
                "indexed_vectors_count": int(info.get("indexed_vectors_count") or 0),
                "segments_count": int(info.get("segments_count") or 0),
                "dim": int(vec_cfg.get("size") or embedder.dim),
                "on_disk": vec_cfg.get("on_disk"),
                "quantization_type": sq_cfg.get("type"),
                "quantization_always_ram": sq_cfg.get("always_ram"),
            }

            pool_limit = max(2000, ctx.anisotropy_pairs * 2)
            pool_rows: list[list[str]] = []
            country_counts: Counter[str] = Counter()
            total_rows = 0
            for row in iter_customer_rows(ctx.paths.csv_100k):
                total_rows += 1
                country_counts[row[CustomerCol.COUNTRY]] += 1
                if len(pool_rows) < pool_limit:
                    pool_rows.append(row)

            baseline = (
                sum((c / total_rows) ** 2 for c in country_counts.values())
                if total_rows > 0
                else 0.0
            )

            labeled_vecs = embedder.encode([format_customer_profile(r) for r in pool_rows])
            raw_vecs = embedder.encode([format_customer_raw(r) for r in pool_rows])
            rng = random.Random(ctx.seed)
            pairs = _sample_pairs(len(pool_rows), ctx.anisotropy_pairs, rng)
            labeled_scores = [ctx.cosine_fn(labeled_vecs[i], labeled_vecs[j]) for i, j in pairs]
            raw_scores = [ctx.cosine_fn(raw_vecs[i], raw_vecs[j]) for i, j in pairs]
            labeled_stats = _summarize(labeled_scores)
            raw_stats = _summarize(raw_scores)
            reduction = (
                round(labeled_stats["mean"] / raw_stats["mean"], 2)
                if raw_stats["mean"] > 1e-9
                else None
            )

            seeds = active_store.scroll_vectors(collection, ctx.nn_sample_size)
            nn1_scores: list[float] = []
            same_country = same_company = same_city = same_year = 0
            max_delta = 0.0
            seen_pairs: set[tuple[int, int]] = set()
            near_dupes: list[dict[str, Any]] = []

            for src in seeds:
                if src.vector is None:
                    continue
                neighbors = active_store.query(
                    collection,
                    src.vector,
                    5,
                    with_vector=True,
                    rescore=True,
                )
                top1_recorded = False
                for nb in neighbors:
                    if nb.id == src.id or nb.vector is None:
                        continue
                    exact = ctx.cosine_fn(src.vector, nb.vector)
                    max_delta = max(max_delta, abs(exact - nb.score))
                    if not top1_recorded:
                        top1_recorded = True
                        nn1_scores.append(exact)
                        if nb.payload.get("country") == src.payload.get("country"):
                            same_country += 1
                        if nb.payload.get("company") == src.payload.get("company"):
                            same_company += 1
                        if nb.payload.get("city") == src.payload.get("city"):
                            same_city += 1
                        if nb.payload.get("subscription_year") == src.payload.get("subscription_year"):
                            same_year += 1

                    pair_key = (min(src.id, nb.id), max(src.id, nb.id))
                    if pair_key in seen_pairs:
                        continue
                    seen_pairs.add(pair_key)
                    if exact >= ctx.near_dupe_threshold:
                        near_dupes.append(
                            {
                                "id_a": src.id,
                                "id_b": nb.id,
                                "custom_cosine": round(exact, 4),
                                "qdrant_score": round(nb.score, 4),
                                "profile_a": (
                                    f"{src.payload.get('name')} | {src.payload.get('company')} | "
                                    f"{src.payload.get('city')}, {src.payload.get('country')}"
                                ),
                                "profile_b": (
                                    f"{nb.payload.get('name')} | {nb.payload.get('company')} | "
                                    f"{nb.payload.get('city')}, {nb.payload.get('country')}"
                                ),
                            }
                        )

            near_dupes.sort(key=lambda p: (-float(p["custom_cosine"]), int(p["id_a"]), int(p["id_b"])))
            nn_count = len(nn1_scores)
            country_rate = (same_country / nn_count) if nn_count > 0 else 0.0
            lift = round(country_rate / baseline, 1) if baseline > 0 and nn_count > 0 else None

            metrics: dict[str, Any] = {
                "embedder": embedder.name,
                "collection": collection_summary,
                "max_abs_custom_minus_qdrant": max_delta,
                "near_dupe_threshold": ctx.near_dupe_threshold,
                "anisotropy": {
                    "pairs_sampled": len(pairs),
                    "pool_rows": len(pool_rows),
                    "with_static_labels": labeled_stats,
                    "raw_values_only": raw_stats,
                    "reduction_factor": reduction,
                },
                "nn1_attribution": {
                    "sample_count": nn_count,
                    "scores": _summarize(nn1_scores),
                    "same_country": same_country,
                    "same_country_pct": round(country_rate * 100.0, 1),
                    "same_company": same_company,
                    "same_company_pct": round((same_company / nn_count * 100.0) if nn_count else 0.0, 1),
                    "same_city": same_city,
                    "same_city_pct": round((same_city / nn_count * 100.0) if nn_count else 0.0, 1),
                    "same_year": same_year,
                    "same_year_pct": round((same_year / nn_count * 100.0) if nn_count else 0.0, 1),
                    "country_random_baseline_pct": round(baseline * 100.0, 2),
                    "country_lift": lift,
                },
                "near_duplicates": near_dupes[:10],
            }
        finally:
            if owns_store:
                active_store.close()

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        findings = tuple(evaluate_vector_rules(metrics))
        return AnalyzerOutput(
            name=self.name,
            elapsed_ms=elapsed_ms,
            metrics=metrics,
            findings=findings,
        )
