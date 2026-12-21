"""AIRA — Python + Rust (PyO3/maturin) hybrid stack for analytics, streaming & vector search."""

from __future__ import annotations

import importlib
from typing import Any

__all__ = ["core", "cosine_py"]


def __getattr__(name: str) -> Any:
    if name == "core":
        mod = importlib.import_module("aira._aira_core")
        globals()[name] = mod
        return mod
    if name == "cosine_py":
        mod = importlib.import_module("aira.cosine_py")
        globals()[name] = mod
        return mod
    raise AttributeError(f"module 'aira' has no attribute {name!r}")
