"""Zero-dependency pure-Python cosine similarity implementation.

STRICT DEPENDENCY BOUNDARY:
Only Python standard library modules (`math`, `typing`) are permitted.
No numpy, scipy, scikit-learn, torch, faiss, or BLAS bindings.
"""

from __future__ import annotations

import math
from typing import Sequence


def _clamp_unit(score: float) -> float:
    if score > 1.0:
        return 1.0
    if score < -1.0:
        return -1.0
    return score


def cosine_similarity(
    a: Sequence[float],
    b: Sequence[float],
    *,
    zero_norm_value: float = 0.0,
    strict_zero_norm: bool = False,
) -> float:
    """Compute numerically hardened cosine similarity using only Python stdlib.

    Uses max-abs scaling in IEEE 754 float64 before squaring so values beyond
    ~1.34e154 never overflow to inf/NaN and values below ~1.49e-154 never
    underflow to zero.
    """
    n = len(a)
    if n == 0 or n != len(b):
        raise ValueError(f"Vectors must be non-empty and equal length (got {n} vs {len(b)})")

    max_a = 0.0
    max_b = 0.0
    for i in range(n):
        xa = float(a[i])
        xb = float(b[i])
        if not (math.isfinite(xa) and math.isfinite(xb)):
            raise ValueError(f"Non-finite value detected at index {i}")
        aa = abs(xa)
        ab = abs(xb)
        if aa > max_a:
            max_a = aa
        if ab > max_b:
            max_b = ab

    if max_a == 0.0 or max_b == 0.0:
        if strict_zero_norm:
            raise ValueError("Zero-norm vector encountered with strict_zero_norm=True")
        return zero_norm_value

    inv_a = 1.0 / max_a
    inv_b = 1.0 / max_b
    dot = 0.0
    norm_a_sq = 0.0
    norm_b_sq = 0.0
    for i in range(n):
        sa = float(a[i]) * inv_a
        sb = float(b[i]) * inv_b
        dot += sa * sb
        norm_a_sq += sa * sa
        norm_b_sq += sb * sb

    denom = math.sqrt(norm_a_sq) * math.sqrt(norm_b_sq)
    if denom == 0.0 or not math.isfinite(denom):
        if strict_zero_norm:
            raise ValueError("Degenerate zero denominator encountered")
        return zero_norm_value

    return _clamp_unit(dot / denom)


def dot_unit_vectors(a_unit: Sequence[float], b_unit: Sequence[float]) -> float:
    """Fast path when both vectors are already L2-normalized."""
    n = len(a_unit)
    if n == 0 or n != len(b_unit):
        raise ValueError(f"Vectors must be non-empty and equal length (got {n} vs {len(b_unit)})")

    dot = 0.0
    for i in range(n):
        xa = float(a_unit[i])
        xb = float(b_unit[i])
        if not (math.isfinite(xa) and math.isfinite(xb)):
            raise ValueError(f"Non-finite value detected at index {i}")
        dot += xa * xb

    return _clamp_unit(dot)


def l2_normalize(v: Sequence[float]) -> list[float]:
    """Numerically stable L2 normalization using only Python stdlib."""
    if len(v) == 0:
        raise ValueError("Cannot normalize an empty vector")

    max_abs = 0.0
    floats: list[float] = []
    for i, raw in enumerate(v):
        x = float(raw)
        if not math.isfinite(x):
            raise ValueError(f"Non-finite value detected at index {i}")
        floats.append(x)
        ax = abs(x)
        if ax > max_abs:
            max_abs = ax

    if max_abs == 0.0:
        return [0.0] * len(floats)

    inv_max = 1.0 / max_abs
    norm_sq = 0.0
    for x in floats:
        s = x * inv_max
        norm_sq += s * s
    scale = 1.0 / (max_abs * math.sqrt(norm_sq))
    return [x * scale for x in floats]
