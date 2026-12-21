"""Local CPU embedding adapters conforming to `ports.TextEmbedder`."""

from __future__ import annotations

import zlib
from typing import Sequence

from aira import _aira_core as core
from aira.csv_io import extract_email_domain, extract_tld, format_customer_profile
from aira.ports import TextEmbedder

DEFAULT_MODEL2VEC_MODEL = "minishlab/potion-base-8M"

__all__ = [
    "DEFAULT_MODEL2VEC_MODEL",
    "DeterministicCharNgramEmbedder",
    "Model2VecEmbedder",
    "build_embedder",
    "extract_email_domain",
    "extract_tld",
    "format_customer_profile",
]


class Model2VecEmbedder:
    """Static token-table CPU embeddings (fits in L3 cache; ~15k-25k rows/s)."""

    def __init__(self, model_name: str = DEFAULT_MODEL2VEC_MODEL) -> None:
        from model2vec import StaticModel

        self.name = f"model2vec:{model_name}"
        self._model = StaticModel.from_pretrained(model_name)
        self.dim = int(self._model.encode(["probe"]).shape[1])

    def encode(self, texts: Sequence[str]) -> list[list[float]]:
        if not texts:
            return []
        arr = self._model.encode(list(texts))
        return [core.l2_normalize([float(x) for x in row.tolist()]) for row in arr]


class DeterministicCharNgramEmbedder:
    """Zero-ML fallback embedder using signed CRC32 character 3-gram hashing."""

    def __init__(self, dim: int = 256) -> None:
        self.name = f"char-ngram-hash:{dim}d"
        self.dim = dim

    def encode(self, texts: Sequence[str]) -> list[list[float]]:
        if not texts:
            return []
        out: list[list[float]] = []
        dim = self.dim
        for text in texts:
            vec = [0.0] * dim
            norm = text.lower()
            tokens = [norm] if len(norm) < 3 else [norm[i : i + 3] for i in range(len(norm) - 2)]
            for tok in tokens:
                h = zlib.crc32(tok.encode("utf-8")) & 0xFFFFFFFF
                vec[h % dim] += 1.0 if ((h >> 31) & 1) == 0 else -1.0
            out.append(core.l2_normalize(vec))
        return out


def build_embedder(
    prefer_model2vec: bool = True,
    model_name: str = DEFAULT_MODEL2VEC_MODEL,
) -> TextEmbedder:
    """Load Model2Vec if requested and reachable; otherwise fall back cleanly."""
    if prefer_model2vec:
        try:
            return Model2VecEmbedder(model_name=model_name)
        except Exception as exc:  # pragma: no cover - network/model-cache dependent
            print(
                f"[embedder] Model2Vec unavailable ({exc}); "
                "falling back to deterministic char n-gram hash."
            )
    return DeterministicCharNgramEmbedder(dim=256)
