"""Pure-stdlib domain types and narrow Protocol ports (ISP + DIP)."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Protocol, Sequence

CosineFn = Callable[[Sequence[float], Sequence[float]], float]


@dataclass(frozen=True)
class VectorPoint:
    id: int
    vector: list[float]
    payload: dict[str, object]


@dataclass(frozen=True)
class SearchHit:
    id: int
    score: float
    vector: list[float] | None
    payload: dict[str, object]


@dataclass(frozen=True)
class SplitResult:
    strategy: str
    rows: int
    embedded_comma_fields: int
    phone1_ext: int
    countries: int
    congo: int
    elapsed_ms: float
    bytes_read: int
    bytes_written: int
    io_amplification: float
    peak_rss_mb: float
    delta_rss_mb: float
    extra: dict[str, object] = field(default_factory=dict)

    def to_dict(self) -> dict[str, object]:
        out: dict[str, object] = {
            "strategy": self.strategy,
            "rows": self.rows,
            "embedded_comma_fields": self.embedded_comma_fields,
            "phone1_ext": self.phone1_ext,
            "countries": self.countries,
            "congo": self.congo,
            "elapsed_ms": self.elapsed_ms,
            "bytes_read": self.bytes_read,
            "bytes_written": self.bytes_written,
            "io_amplification": self.io_amplification,
            "peak_rss_mb": self.peak_rss_mb,
            "delta_rss_mb": self.delta_rss_mb,
        }
        out.update(self.extra)
        return out


class TextEmbedder(Protocol):
    name: str
    dim: int

    def encode(self, texts: Sequence[str]) -> list[list[float]]: ...


class SplitStrategy(Protocol):
    name: str

    def run(self, csv_path: Path) -> SplitResult: ...


class VectorReader(Protocol):
    def query(
        self,
        name: str,
        vector: Sequence[float],
        limit: int,
        *,
        with_vector: bool = True,
        filter_spec: dict[str, Any] | None = None,
        rescore: bool = True,
    ) -> list[SearchHit]: ...

    def scroll_vectors(self, name: str, limit: int) -> list[SearchHit]: ...

    def collection_info(self, name: str) -> dict[str, Any]: ...

    def close(self) -> None: ...


class VectorStore(Protocol):
    def recreate_collection(self, name: str, dim: int) -> None: ...

    def upsert_batch(self, name: str, points: Sequence[VectorPoint]) -> None: ...

    def finalize_collection(self, name: str, expected_points: int) -> dict[str, Any]: ...

    def query(
        self,
        name: str,
        vector: Sequence[float],
        limit: int,
        *,
        with_vector: bool = True,
        filter_spec: dict[str, Any] | None = None,
        rescore: bool = True,
    ) -> list[SearchHit]: ...

    def collection_info(self, name: str) -> dict[str, Any]: ...

    def close(self) -> None: ...
