"""Helpers shared by the seed-layout fixture builders (`layout_e` ... `layout_i`).

Everything rendered here is invented: "Fixture Card" is the only issuer-like name, and every
description, amount, holder and account number is made up. Amounts are right-aligned under their
header (as printed statements do), dates and descriptions left-aligned.
"""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from tests.fixtures.gen.base import render_lines_pdf

FONT_SIZE = 7.0
LINE_HEIGHT = 11.0

KIND_BY_SECTION_KIND = {"credit": "payment_or_refund", "fee": "fee", "interest": "interest"}


def money(cents: int, *, dollar: bool = False, space: bool = False) -> str:
    """``1,234.56`` / ``-$1,234.56`` / ``$ 200.00`` (``space``) — integer arithmetic only."""
    whole, frac = divmod(abs(cents), 100)
    body = f"{whole:,}.{frac:02d}"
    if dollar:
        body = f"${' ' if space else ''}{body}"
    return f"-{body}" if cents < 0 else body


def fmt(cells: list[str], widths: list[int], aligns: str, gap: int = 2) -> str:
    """Pad ``cells`` to ``widths``; ``aligns`` has one of ``l``/``r`` per cell."""
    parts = [
        c.rjust(w) if a == "r" else c.ljust(w)
        for c, w, a in zip(cells, widths, aligns, strict=True)
    ]
    return (" " * gap).join(parts).rstrip()


def kind_hint(section_kind: str | None, amount_minor: int) -> str | None:
    if section_kind == "purchase":
        return "adjustment" if amount_minor < 0 else "purchase"
    return KIND_BY_SECTION_KIND.get(section_kind or "")


def txn_golden(
    *,
    posted: date,
    trans: date | None,
    description: str,
    amount_minor: int,
    section: str | None,
    section_kind: str | None,
    category: str | None = None,
    fx: tuple[int, str, float] | None = None,
) -> dict[str, Any]:
    return {
        "posted_date": posted.isoformat(),
        "transaction_date": trans.isoformat() if trans else None,
        "description": description,
        "amount_minor": amount_minor,
        "currency": "USD",
        "kind_hint": kind_hint(section_kind, amount_minor),
        "section": section,
        "fx_amount_minor": fx[0] if fx else None,
        "fx_currency": fx[1] if fx else None,
        "fx_rate": fx[2] if fx else None,
        "issuer_category": category,
    }


def write_pdf(out_dir: Path, name: str, lines: list[str]) -> None:
    render_lines_pdf(out_dir / f"{name}.pdf", [lines], font_size=FONT_SIZE, line_height=LINE_HEIGHT)


def golden(
    *,
    transactions: list[dict[str, Any]],
    section_totals: list[tuple[str, int]],
    period: tuple[date, date] | None,
    mask: str | None,
) -> dict[str, Any]:
    return {
        "period_start": period[0].isoformat() if period else None,
        "period_end": period[1].isoformat() if period else None,
        "section_totals": [list(t) for t in section_totals],
        "transactions": transactions,
        "mask": mask,
    }
