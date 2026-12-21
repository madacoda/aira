"""Shared RFC 4180 CSV & BZip2-ZIP row streaming plus customer profile/payload mapping."""

from __future__ import annotations

import csv
import io
import zipfile
from pathlib import Path
from typing import Iterator, Sequence

from aira.config import CustomerCol


def iter_customer_rows(path: Path, *, limit: int | None = None) -> Iterator[list[str]]:
    """Yield data rows (header skipped) from a `.csv` or BZip2/Deflate `.zip` archive."""
    yielded = 0
    if path.suffix.lower() == ".zip":
        with zipfile.ZipFile(path, "r") as zf:
            csv_name = next(
                (n for n in zf.namelist() if n.lower().endswith(".csv")),
                None,
            )
            if csv_name is None:
                raise ValueError(f"No .csv entry found inside archive: {path}")
            with zf.open(csv_name, "r") as raw:
                text_stream = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
                rdr = csv.reader(text_stream)
                next(rdr, None)
                for row in rdr:
                    yield row
                    yielded += 1
                    if limit is not None and yielded >= limit:
                        return
        return

    with path.open("r", encoding="utf-8-sig", newline="") as fh:
        rdr = csv.reader(fh)
        next(rdr, None)
        for row in rdr:
            yield row
            yielded += 1
            if limit is not None and yielded >= limit:
                return


def extract_email_domain(email: str) -> str:
    if "@" not in email:
        return ""
    return email.split("@", 1)[1].strip().lower()


def extract_tld(website: str) -> str:
    after = website.split("://", 1)[1] if "://" in website else website
    host = after.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0].strip().lower()
    if "." not in host:
        return ""
    return host.rsplit(".", 1)[1]


def format_customer_profile(row: Sequence[str]) -> str:
    """Build signal-rich text representation excluding random hex IDs and phone noise."""
    return (
        f"{row[CustomerCol.FIRST_NAME].strip()} {row[CustomerCol.LAST_NAME].strip()} "
        f"| Company: {row[CustomerCol.COMPANY].strip()} "
        f"| Location: {row[CustomerCol.CITY].strip()}, {row[CustomerCol.COUNTRY].strip()} "
        f"| Domain: {extract_email_domain(row[CustomerCol.EMAIL])} "
        f"| TLD: {extract_tld(row[CustomerCol.WEBSITE])} "
        f"| Subscribed: {row[CustomerCol.SUBSCRIPTION_DATE].strip()[:7]}"
    )


def format_customer_raw(row: Sequence[str]) -> str:
    """Build raw field text without static labels for anisotropy diagnostics."""
    return (
        f"{row[CustomerCol.FIRST_NAME].strip()} "
        f"{row[CustomerCol.LAST_NAME].strip()} "
        f"{row[CustomerCol.COMPANY].strip()} "
        f"{row[CustomerCol.CITY].strip()} "
        f"{row[CustomerCol.COUNTRY].strip()}"
    )


def customer_payload(row: Sequence[str], *, compact: bool = False) -> dict[str, object]:
    """Build Qdrant point payload matching full or compact streaming schemas."""
    base: dict[str, object] = {
        "customer_id": row[CustomerCol.CUSTOMER_ID],
        "country": row[CustomerCol.COUNTRY],
        "tld": extract_tld(row[CustomerCol.WEBSITE]),
        "subscription_year": int(row[CustomerCol.SUBSCRIPTION_DATE][:4]),
    }
    if compact:
        return base
    return {
        **base,
        "name": f"{row[CustomerCol.FIRST_NAME]} {row[CustomerCol.LAST_NAME]}",
        "company": row[CustomerCol.COMPANY],
        "city": row[CustomerCol.CITY],
    }
