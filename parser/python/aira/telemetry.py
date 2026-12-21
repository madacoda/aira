"""OS-level memory telemetry that captures native Rust/C++ allocations even GIL-free."""

from __future__ import annotations

import json
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

import psutil

MIB = 1024 * 1024


@dataclass
class MemorySample:
    elapsed_s: float
    rss_mb: float
    peak_wset_mb: float


@dataclass
class MemoryReport:
    label: str
    elapsed_s: float
    start_rss_mb: float
    end_rss_mb: float
    peak_rss_mb: float
    delta_rss_mb: float
    steady_state_drift_mb: float
    peak_wset_mb: float
    samples: list[MemorySample] = field(default_factory=list)

    def to_dict(self, include_samples: bool = False) -> dict[str, object]:
        out: dict[str, object] = {
            "label": self.label,
            "elapsed_s": round(self.elapsed_s, 4),
            "start_rss_mb": round(self.start_rss_mb, 2),
            "end_rss_mb": round(self.end_rss_mb, 2),
            "peak_rss_mb": round(self.peak_rss_mb, 2),
            "delta_rss_mb": round(self.delta_rss_mb, 2),
            "steady_state_drift_mb": round(self.steady_state_drift_mb, 2),
            "peak_wset_mb": round(self.peak_wset_mb, 2),
            "sample_count": len(self.samples),
        }
        if include_samples:
            out["samples"] = [
                {
                    "elapsed_s": round(s.elapsed_s, 4),
                    "rss_mb": round(s.rss_mb, 2),
                    "peak_wset_mb": round(s.peak_wset_mb, 2),
                }
                for s in self.samples
            ]
        return out


class MemorySampler:
    """Background daemon sampler tracking process RSS and Windows peak working set."""

    def __init__(self, label: str, interval_sec: float = 0.05) -> None:
        self.label = label
        self.interval_sec = interval_sec
        self._proc = psutil.Process()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._t0 = 0.0
        self._samples: list[MemorySample] = []
        self.report: MemoryReport | None = None

    def _capture(self) -> MemorySample:
        mi = self._proc.memory_info()
        rss_mb = mi.rss / MIB
        peak_wset = getattr(mi, "peak_wset", mi.rss) / MIB
        return MemorySample(
            elapsed_s=time.perf_counter() - self._t0,
            rss_mb=rss_mb,
            peak_wset_mb=peak_wset,
        )

    def _loop(self) -> None:
        while not self._stop.wait(self.interval_sec):
            self._samples.append(self._capture())

    def __enter__(self) -> "MemorySampler":
        self._t0 = time.perf_counter()
        self._samples.append(self._capture())
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        self._samples.append(self._capture())
        elapsed = time.perf_counter() - self._t0

        start_rss = self._samples[0].rss_mb
        end_rss = self._samples[-1].rss_mb
        peak_rss = max(s.rss_mb for s in self._samples)
        peak_wset = max(s.peak_wset_mb for s in self._samples)

        # Steady-state drift ignores initial warmup sample (compares 20% mark -> end).
        steady_idx = min(len(self._samples) - 1, max(1, len(self._samples) // 5))
        steady_drift = end_rss - self._samples[steady_idx].rss_mb

        self.report = MemoryReport(
            label=self.label,
            elapsed_s=elapsed,
            start_rss_mb=start_rss,
            end_rss_mb=end_rss,
            peak_rss_mb=peak_rss,
            delta_rss_mb=peak_rss - start_rss,
            steady_state_drift_mb=steady_drift,
            peak_wset_mb=peak_wset,
            samples=self._samples,
        )


def write_samples_jsonl(path: Path, reports: list[MemoryReport]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for rep in reports:
            for s in rep.samples:
                fh.write(
                    json.dumps(
                        {
                            "label": rep.label,
                            "elapsed_s": round(s.elapsed_s, 4),
                            "rss_mb": round(s.rss_mb, 2),
                            "peak_wset_mb": round(s.peak_wset_mb, 2),
                        }
                    )
                    + "\n"
                )
