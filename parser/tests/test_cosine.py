"""Comprehensive unit & adversarial tests for zero-library cosine similarity (Rust + pure Python)."""

from __future__ import annotations

import math
import random
import subprocess
import sys
from pathlib import Path

import pytest

from aira import _aira_core as core
from aira import cosine_py

IMPLS = [
    pytest.param(core.cosine_similarity, id="rust"),
    pytest.param(cosine_py.cosine_similarity, id="python"),
]


@pytest.mark.parametrize("fn", IMPLS)
def test_basic_angles(fn) -> None:
    assert abs(fn([1.0, 2.0, 3.0], [2.0, 4.0, 6.0]) - 1.0) < 1e-12
    assert abs(fn([1.0, 0.0], [0.0, 1.0])) < 1e-12
    assert abs(fn([1.0, -2.0], [-3.0, 6.0]) + 1.0) < 1e-12
    assert abs(fn([3.0, 4.0], [1.0, 0.0]) - 0.6) < 1e-12


@pytest.mark.parametrize("fn", IMPLS)
def test_extreme_scale_invariance_no_overflow_or_underflow(fn) -> None:
    huge_a = [1e200, 2e200, 3e200]
    huge_b = [2e200, 4e200, 6e200]
    tiny_a = [1e-200, 2e-200, 3e-200]
    tiny_b = [3e-200, 6e-200, 9e-200]
    assert abs(fn(huge_a, huge_b) - 1.0) < 1e-12
    assert abs(fn(tiny_a, tiny_b) - 1.0) < 1e-12
    assert abs(fn(huge_a, tiny_b) - 1.0) < 1e-12
    assert abs(fn(huge_a, [-x for x in tiny_b]) + 1.0) < 1e-12


@pytest.mark.parametrize("fn", IMPLS)
def test_zero_norm_policy(fn) -> None:
    assert fn([0.0, 0.0], [1.0, 2.0]) == 0.0
    assert fn([1.0, 2.0], [0.0, 0.0], zero_norm_value=-1.0) == -1.0
    with pytest.raises(ValueError):
        fn([0.0, 0.0], [1.0, 2.0], strict_zero_norm=True)


@pytest.mark.parametrize("fn", IMPLS)
@pytest.mark.parametrize(
    "a,b",
    [
        ([], []),
        ([1.0], [1.0, 2.0]),
        ([math.nan, 1.0], [1.0, 1.0]),
        ([math.inf, 1.0], [1.0, 1.0]),
        ([1.0, 1.0], [-math.inf, 1.0]),
    ],
)
def test_invalid_inputs_rejected(fn, a, b) -> None:
    with pytest.raises(ValueError):
        fn(a, b)


@pytest.mark.parametrize("fn", IMPLS)
def test_clamping_stays_within_unit_interval(fn) -> None:
    v = [0.3, 0.7, 0.11, 0.29, 0.53] * 10
    score = fn(v, v)
    assert -1.0 <= score <= 1.0
    assert abs(score - 1.0) < 1e-12


def test_rust_vs_python_parity_and_unit_fast_path() -> None:
    rng = random.Random(1337)
    for _ in range(100):
        dim = 64
        a = [rng.uniform(-10.0, 10.0) for _ in range(dim)]
        b = [rng.uniform(-10.0, 10.0) for _ in range(dim)]
        rs = core.cosine_similarity(a, b)
        py = cosine_py.cosine_similarity(a, b)
        assert abs(rs - py) < 1e-12

        ua_py = cosine_py.l2_normalize(a)
        ub_py = cosine_py.l2_normalize(b)
        assert abs(cosine_py.dot_unit_vectors(ua_py, ub_py) - py) < 1e-12

        ua_rs = core.l2_normalize(a)
        ub_rs = core.l2_normalize(b)
        assert abs(core.dot_unit_vectors(ua_rs, ub_rs) - rs) < 1e-5  # f32 storage precision


def test_rust_top_k_scan_matches_python_brute_force() -> None:
    rng = random.Random(7)
    dim = 32
    n_rows = 500
    corpus = [rng.uniform(-1.0, 1.0) for _ in range(n_rows * dim)]
    query = [rng.uniform(-1.0, 1.0) for _ in range(dim)]

    py_scores = sorted(
        (
            (i, cosine_py.cosine_similarity(query, corpus[i * dim : (i + 1) * dim]))
            for i in range(n_rows)
        ),
        key=lambda x: (-x[1], x[0]),
    )[:15]
    rs_seq = core.cosine_top_k_scan(query, corpus, dim, 15, parallel=False)
    rs_par = core.cosine_top_k_scan(query, corpus, dim, 15, parallel=True)

    assert rs_seq == rs_par
    for (pi, ps), (ri, rs) in zip(py_scores, rs_par):
        assert pi == ri
        assert abs(ps - rs) < 1e-6

    # Verify zero-boxing VectorMatrix matches both flat scan and pure Python
    mat = core.VectorMatrix(dim)
    mat.extend_rows([corpus[i * dim : (i + 1) * dim] for i in range(n_rows)])
    assert len(mat) == n_rows
    assert mat.dim == dim
    assert mat.top_k(query, 15, parallel=True) == rs_par
    assert mat.top_k(query, 15, parallel=False) == rs_seq
    with pytest.raises(ValueError):
        mat.row(n_rows)
    with pytest.raises(ValueError):
        mat.extend_rows([[1.0]])


def test_cosine_py_zero_third_party_imports_isolated_subprocess() -> None:
    python_dir = Path(__file__).resolve().parents[1] / "python"
    code = (
        "import sys; "
        f"sys.path.insert(0, {str(python_dir)!r}); "
        "import aira.cosine_py as c; "
        "assert abs(c.cosine_similarity([1.0, 0.0], [1.0, 0.0]) - 1.0) < 1e-12; "
        "banned = {'numpy', 'scipy', 'sklearn', 'torch', 'faiss', 'polars', 'duckdb', 'qdrant_client'}; "
        "leaked = sorted(banned.intersection(sys.modules.keys())); "
        "assert not leaked, f'Forbidden imports leaked: {leaked}'"
    )
    # Note: importing `aira.cosine_py` directly triggers `aira/__init__.py` which loads `_aira_core`,
    # NOT numpy/scipy/sklearn/torch/faiss. Verify none of the banned libraries loaded.
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Isolation test failed:\nstdout={proc.stdout}\nstderr={proc.stderr}"
