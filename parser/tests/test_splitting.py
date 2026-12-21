"""Tests for GIL-free Rust virtual byte-range partitioning & ring-buffer streaming."""

from __future__ import annotations

from pathlib import Path

import pytest

from aira import _aira_core as core
from aira.config import WorkspacePaths


def test_real_100k_splitting_exact_parity() -> None:
    csv_path = str(WorkspacePaths.discover().csv_100k)
    ring = core.bench_ring_buffer(csv_path, batch_rows=4096, channel_cap=8)
    assert ring["rows"] == 100_000
    assert ring["embedded_comma_fields"] == 33_083
    assert ring["phone1_ext"] == 59_954
    assert ring["by_country"]["Congo"] == 835
    assert ring["by_country"]["Korea"] == 820

    for num_chunks in (1, 2, 4, 8):
        vr = core.bench_virtual_byte_ranges(csv_path, num_chunks)
        assert vr["rows"] == ring["rows"]
        assert vr["embedded_comma_fields"] == ring["embedded_comma_fields"]
        assert vr["phone1_ext"] == ring["phone1_ext"]
        assert vr["by_country"] == ring["by_country"]


def test_virtual_byte_ranges_rejects_quoted_multiline_csv(tmp_path: Path) -> None:
    p = tmp_path / "multiline.csv"
    lines = [
        "Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website\r\n"
    ]
    for i in range(1, 61):
        lines.append(
            f'{i},id{i:013},First,Last,"Line1\nLine2",City,Japan,123,456,u{i}@ex.com,2021-01-01,https://ex.com/\r\n'
        )
    p.write_bytes("".join(lines).encode("utf-8"))

    with pytest.raises(ValueError, match="Unsafe byte-range split"):
        core.bench_virtual_byte_ranges(str(p), 4)
