"""Thin lazy-import composition root CLI for all 4 AIRA goals and Qdrant lifecycle."""

from __future__ import annotations

import argparse
import json

from aira import _aira_core as core


def _run_goal1_cmd() -> None:
    from aira.goal1_insights import run_goal1

    r = run_goal1()
    print(f"[goal1] OK rows={r['rows']:,} elapsed={r['elapsed_ms']}ms peak_rss={r['memory']['peak_rss_mb']}MB")


def _run_goal2_cmd(keep_temp_csv: bool) -> None:
    from aira.goal2_streaming import run_goal2

    r = run_goal2(keep_temp_csv=keep_temp_csv)
    ta = r["tier_a_rust"]
    print(
        f"[goal2] OK rows={ta['rows']:,} rust_ms={ta['elapsed_ms']}ms "
        f"peak_rss={ta['memory']['peak_rss_mb']}MB drift={ta['memory']['steady_state_drift_mb']}MB "
        f"parity={r['exact_parity_verified']}"
    )


def _run_goal3_cmd() -> None:
    from aira.goal3_splitting import run_goal3

    r = run_goal3()
    print(f"[goal3] OK parity={r['all_parity_checks_passed']}")


def _run_goal4_cmd(queries: int, hash_embedder: bool) -> None:
    from aira.goal4_vector import run_goal4

    r = run_goal4(num_queries=queries, force_hash_embedder=hash_embedder)
    pr = r["parity_and_recall"]
    print(
        f"[goal4] OK mode={r['qdrant_deployment_mode']} "
        f"max_rust_py={pr['max_abs_rust_minus_python']:.2e} "
        f"max_custom_qdrant={pr['max_abs_custom_minus_qdrant']:.2e} "
        f"recall@10={pr['recall_at_10']:.4f}"
    )


def main() -> None:
    parser = argparse.ArgumentParser(prog="aira", description="AIRA Python+Rust hybrid pipeline CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("info", help="Print compiled Rust engine info")
    sub.add_parser("goal1", help="Run Goal 1: DuckDB insights on customers-100000.csv")

    p2 = sub.add_parser("goal2", help="Run Goal 2: O(1) Rust BZip2-ZIP stream + DuckDB 192MB cross-check")
    p2.add_argument("--keep-temp-csv", action="store_true", help="Keep extracted .tmp/customers-2000000.csv")

    sub.add_parser("goal3", help="Run Goal 3: 4-strategy splitting benchmark (100k vs 2M)")

    p4 = sub.add_parser("goal4", help="Run Goal 4: Self-hosted Qdrant + zero-lib cosine parity & Recall@K")
    p4.add_argument("--queries", type=int, default=50)
    p4.add_argument("--hash-embedder", action="store_true", help="Use offline CRC32 char n-gram embedder")

    p_all = sub.add_parser("all", help="Execute Goals 1 -> 2 -> 3 -> 4 sequentially")
    p_all.add_argument("--hash-embedder", action="store_true")

    pq = sub.add_parser("qdrant", help="Manage self-hosted Qdrant")
    pq.add_argument("action", choices=["status", "up", "down", "snapshot"])
    pq.add_argument("--collection", default="customers_100k", help="Collection name for snapshot")

    ps = sub.add_parser("search", help="Search live Qdrant and rerank with zero-lib cosine")
    ps.add_argument("query", help="Free-text customer search query")
    ps.add_argument("--top-k", type=int, default=5)
    ps.add_argument("--country", default=None)
    ps.add_argument("--year", type=int, default=None)

    pn = sub.add_parser("near-dupes", help="Find near-duplicate customer profiles in live Qdrant")
    pn.add_argument("--sample", type=int, default=100)
    pn.add_argument("--threshold", type=float, default=0.85)
    pn.add_argument("--limit", type=int, default=10)

    sub.add_parser("verify", help="Run 4-pillar end-to-end verification audit")

    pi = sub.add_parser(
        "insights",
        help="Run modular zero-LLM analysis service and render insights.json + insights.md",
    )
    pi.add_argument(
        "--only",
        default=None,
        help="Comma-separated analyzers to run (e.g. tabular,cross_scale,vector_space)",
    )
    pi.add_argument(
        "--no-vector",
        action="store_true",
        help="Skip vector_space analyzer (offline runs without Qdrant)",
    )
    pi.add_argument("--out", default=None, help="Output Markdown path (default: strategies/results/insights.md)")
    pi.add_argument("--json-out", default=None, help="Output JSON path (default: parser/reports/insights.json)")
    pi.add_argument("--memory-limit", default="256MB", help="DuckDB memory cap for cross_scale")
    pi.add_argument("--threads", type=int, default=2, help="DuckDB thread count")

    args = parser.parse_args()

    if args.cmd == "info":
        print(json.dumps(core.rust_engine_info(), indent=2))
    elif args.cmd == "qdrant":
        from aira.qdrant_deploy import (
            dashboard_check,
            ensure_qdrant_running,
            get_version_info,
            health_check,
            stop_qdrant,
        )

        if args.action == "status":
            ok = health_check()
            print(
                json.dumps(
                    {
                        "healthy": ok,
                        "dashboard_200": dashboard_check() if ok else False,
                        "info": get_version_info() if ok else None,
                    },
                    indent=2,
                )
            )
        elif args.action == "up":
            print(ensure_qdrant_running())
        elif args.action == "snapshot":
            from aira.config import QdrantConfig
            from aira.qdrant_store import QdrantVectorStore

            store = QdrantVectorStore(QdrantConfig())
            try:
                snap = store.create_snapshot(args.collection)
            finally:
                store.close()
            print(json.dumps(snap, indent=2))
        else:
            print(stop_qdrant())
    elif args.cmd == "search":
        from aira.search_service import search_customers

        hits = search_customers(
            args.query,
            top_k=args.top_k,
            country=args.country,
            year=args.year,
        )
        print(json.dumps(hits, indent=2))
    elif args.cmd == "near-dupes":
        from aira.search_service import find_near_duplicates

        pairs = find_near_duplicates(
            sample_size=args.sample,
            min_score=args.threshold,
            limit_pairs=args.limit,
        )
        print(json.dumps(pairs, indent=2))
    elif args.cmd == "verify":
        from aira.verify import run_verification

        print(json.dumps(run_verification(), indent=2))
    elif args.cmd == "insights":
        from pathlib import Path

        from aira.analysis.service import run_insights
        from aira.config import WorkspacePaths

        wp = WorkspacePaths.discover()
        only = [s.strip() for s in args.only.split(",") if s.strip()] if args.only else None
        include_vector = not args.no_vector
        if only is not None and "vector_space" in only:
            include_vector = True
        json_path = Path(args.json_out) if args.json_out else wp.reports_dir / "insights.json"
        md_path = Path(args.out) if args.out else wp.strategies_results_dir / "insights.md"
        report = run_insights(
            wp,
            only=only,
            include_vector=include_vector,
            json_out=json_path,
            md_out=md_path,
            duckdb_memory_limit=args.memory_limit,
            duckdb_threads=args.threads,
        )
        counts = {sev: sum(1 for f in report.findings if f.severity == sev) for sev in ("CRITICAL", "WARN", "INFO")}
        print(
            f"[insights] OK modules={','.join(report.analyzers_run)} "
            f"elapsed={report.total_elapsed_ms:.1f}ms "
            f"findings=CRITICAL:{counts['CRITICAL']},WARN:{counts['WARN']},INFO:{counts['INFO']} "
            f"json={json_path} md={md_path}"
        )
    elif args.cmd == "goal1":
        _run_goal1_cmd()
    elif args.cmd == "goal2":
        _run_goal2_cmd(args.keep_temp_csv)
    elif args.cmd == "goal3":
        _run_goal3_cmd()
    elif args.cmd == "goal4":
        _run_goal4_cmd(args.queries, args.hash_embedder)
    elif args.cmd == "all":
        _run_goal1_cmd()
        _run_goal2_cmd(False)
        _run_goal3_cmd()
        _run_goal4_cmd(50, args.hash_embedder)


if __name__ == "__main__":
    main()
