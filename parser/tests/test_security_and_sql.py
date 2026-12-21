"""Security and SQL quoting regression tests for AIRA parser helpers."""

from __future__ import annotations

import hashlib
import zipfile
from pathlib import Path

import pytest

from aira.analysis.tabular import profile_customers_csv
from aira.config import sql_quote_ident, sql_quote_literal, validate_duckdb_memory_limit
from aira.qdrant_deploy import _extract_qdrant_binary, _verify_file_sha256


def test_sql_quoting_and_memory_limit_validation() -> None:
    assert sql_quote_literal("C:/Users/O'Brien/aira/c.csv") == "'C:/Users/O''Brien/aira/c.csv'"
    assert sql_quote_ident('Col"Name') == '"Col""Name"'

    assert validate_duckdb_memory_limit("192MB") == "192MB"
    assert validate_duckdb_memory_limit("  2 GiB ") == "2GiB"

    with pytest.raises(ValueError):
        validate_duckdb_memory_limit("192MB'; DROP TABLE customers; --")
    with pytest.raises(ValueError):
        validate_duckdb_memory_limit("unlimited")


def test_duckdb_profiler_handles_apostrophe_directory_paths(tmp_path: Path) -> None:
    spaced = tmp_path / "O'Brien's Data"
    spaced.mkdir(parents=True)
    csv_path = spaced / "customers.csv"
    csv_path.write_text(
        "Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website\n"
        '1,cid-001,Ada,Lovelace,"Analytical, Engine",London,UK,(555) 123-0001x10,555-000-0001,ada@engine.org,2021-05-01,https://engine.org/\n'
        "2,cid-002,Grace,Hopper,Compiler Co,New York,USA,555.123.0002,001-555-000-0002,grace@navy.mil,2021-05-02,http://navy.mil/\n",
        encoding="utf-8",
    )

    profile = profile_customers_csv(csv_path, threads=1)
    assert profile["rows"] == 2
    assert profile["customer_id"]["unique"] == 2


def test_qdrant_archive_extraction_blocks_zip_slip_and_verifies_sha256(tmp_path: Path) -> None:
    bin_dir = tmp_path / "qdrant_bin"
    payload = b"MZ-synthetic-qdrant-binary"
    good_zip = tmp_path / "good.zip"
    with zipfile.ZipFile(good_zip, "w") as zf:
        zf.writestr("nested/qdrant.exe", payload)
        zf.writestr("README.txt", b"ignored")

    expected_sha = hashlib.sha256(good_zip.read_bytes()).hexdigest()
    _verify_file_sha256(good_zip, expected_sha)
    with pytest.raises(RuntimeError, match="SHA-256 mismatch"):
        _verify_file_sha256(good_zip, "0" * 64)

    out_exe = _extract_qdrant_binary(good_zip, bin_dir)
    assert out_exe == bin_dir / "qdrant.exe"
    assert out_exe.read_bytes() == payload
    assert not (bin_dir / "README.txt").exists()

    slip_zip = tmp_path / "slip.zip"
    with zipfile.ZipFile(slip_zip, "w") as zf:
        zf.writestr("../../evil.exe", b"pwned")
        zf.writestr("qdrant.exe", payload)

    with pytest.raises(RuntimeError, match="unsafe archive entry"):
        _extract_qdrant_binary(slip_zip, bin_dir)
    assert not (tmp_path / "evil.exe").exists()

    missing_zip = tmp_path / "missing.zip"
    with zipfile.ZipFile(missing_zip, "w") as zf:
        zf.writestr("other.txt", b"nope")

    with pytest.raises(RuntimeError, match="qdrant.exe"):
        _extract_qdrant_binary(missing_zip, bin_dir)
