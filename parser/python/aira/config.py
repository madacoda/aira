"""Single source of truth for Customer CSV schema, workspace paths, and Qdrant defaults."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import IntEnum
import os
from pathlib import Path
import re


class CustomerCol(IntEnum):
    """Zero-based column indices for the 12-column Customer CSV schema."""

    INDEX = 0
    CUSTOMER_ID = 1
    FIRST_NAME = 2
    LAST_NAME = 3
    COMPANY = 4
    CITY = 5
    COUNTRY = 6
    PHONE_1 = 7
    PHONE_2 = 8
    EMAIL = 9
    SUBSCRIPTION_DATE = 10
    WEBSITE = 11


def _resolve_repo_root(parser_root: Path, explicit_root: bool) -> Path:
    if explicit_root:
        return parser_root
    if (parser_root / "strategies").exists():
        return parser_root
    if (parser_root.parent / "strategies").exists():
        return parser_root.parent
    return parser_root


def _resolve_dataset(parser_root: Path, repo_root: Path, filename: str) -> Path:
    direct_parser = parser_root / filename
    if direct_parser.exists():
        return direct_parser
    direct_repo = repo_root / filename
    if direct_repo.exists():
        return direct_repo
    sheets_dir = repo_root / "strategies" / "files" / "sheets"
    nested = sheets_dir / filename
    if nested.exists() or sheets_dir.exists():
        return nested
    return direct_parser


_DUCKDB_MEMORY_RE = re.compile(r"^(\d+)\s*(KB|MB|GB|TB|KiB|MiB|GiB|TiB)$", re.IGNORECASE)


def sql_quote_literal(value: str) -> str:
    """Safely quote a string literal for DuckDB SQL statements."""
    return "'" + value.replace("'", "''") + "'"


def sql_quote_ident(ident: str) -> str:
    """Safely quote an identifier for DuckDB SQL statements."""
    return '"' + ident.replace('"', '""') + '"'


def validate_duckdb_memory_limit(raw: str) -> str:
    """Validate and normalize a DuckDB memory_limit string such as '192MB' or '2 GiB'."""
    match = _DUCKDB_MEMORY_RE.fullmatch(raw.strip())
    if not match:
        raise ValueError(
            f"Invalid DuckDB memory_limit {raw!r}; expected an integer followed by KB/MB/GB/TB/KiB/MiB/GiB/TiB."
        )
    qty, unit = match.group(1), match.group(2)
    return f"{qty}{unit}"


@dataclass(frozen=True)
class WorkspacePaths:
    """Resolved workspace layout separating parser/ artifacts from shared repo strategies/."""

    root: Path
    repo_root: Path
    csv_100k: Path
    zip_2m: Path
    reports_dir: Path
    tmp_dir: Path
    duckdb_spill_dir: Path
    qdrant_bin_dir: Path
    qdrant_data_dir: Path
    infra_dir: Path
    strategies_results_dir: Path

    @classmethod
    def discover(cls, root: Path | None = None) -> "WorkspacePaths":
        env_root = os.environ.get("AIRA_WORKSPACE_ROOT")
        parser_root = root or (Path(env_root) if env_root else Path(__file__).resolve().parents[2])
        repo_root = _resolve_repo_root(parser_root, explicit_root=root is not None)
        tmp = parser_root / ".tmp"
        return cls(
            root=parser_root,
            repo_root=repo_root,
            csv_100k=_resolve_dataset(parser_root, repo_root, "customers-100000.csv"),
            zip_2m=_resolve_dataset(parser_root, repo_root, "customers-2000000.zip"),
            reports_dir=parser_root / "reports",
            tmp_dir=tmp,
            duckdb_spill_dir=tmp / "duckdb_spill",
            qdrant_bin_dir=parser_root / ".qdrant_bin",
            qdrant_data_dir=parser_root / ".qdrant_data",
            infra_dir=parser_root / "infra",
            strategies_results_dir=repo_root / "strategies" / "results",
        )


_DUCKDB_MEMORY_RE = re.compile(r"^(\d+)\s*(KB|MB|GB|TB|KiB|MiB|GiB|TiB)$", re.IGNORECASE)


def sql_quote_literal(value: str) -> str:
    """Safely quote a string literal for DuckDB SQL statements."""
    return "'" + value.replace("'", "''") + "'"


def sql_quote_ident(ident: str) -> str:
    """Safely quote an identifier for DuckDB SQL statements."""
    return '"' + ident.replace('"', '""') + '"'


def validate_duckdb_memory_limit(raw: str) -> str:
    """Validate and normalize a DuckDB memory_limit string such as '192MB' or '2 GiB'."""
    match = _DUCKDB_MEMORY_RE.fullmatch(raw.strip())
    if not match:
        raise ValueError(
            f"Invalid DuckDB memory_limit {raw!r}; expected an integer followed by KB/MB/GB/TB/KiB/MiB/GiB/TiB."
        )
    qty, unit = match.group(1), match.group(2)
    return f"{qty}{unit}"


@dataclass(frozen=True)
class QdrantConfig:
    """Connection and collection defaults for self-hosted Qdrant."""

    host: str = field(default_factory=lambda: os.environ.get("QDRANT_HOST", "127.0.0.1"))
    http_port: int = field(default_factory=lambda: int(os.environ.get("QDRANT_HTTP_PORT", "6333")))
    grpc_port: int = field(default_factory=lambda: int(os.environ.get("QDRANT_GRPC_PORT", "6334")))
    collection_100k: str = "customers_100k"
    collection_2m_probe: str = "customers_2m_stream"
    api_key: str | None = field(
        default_factory=lambda: os.environ.get("QDRANT_API_KEY", "aira-local-dev-key") or None
    )

    @property
    def http_url(self) -> str:
        return f"http://{self.host}:{self.http_port}"
