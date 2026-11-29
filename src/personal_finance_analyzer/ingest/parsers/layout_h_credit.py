"""Layout H — ``layout_h_credit``: activity page without a summary block, single date, caps
sub-sections, OCR-spaced numbers.

An ``ACCOUNT ACTIVITY`` table with one ``Date of Transaction`` column, ``Merchant Name or
Transaction Description`` and ``$ Amount``, in ``PAYMENTS AND OTHER CREDITS`` / ``PURCHASE``
sub-sections; no per-section totals. The page prints no period, only a ``Statement Date`` footer
and ``N Days in Billing Period`` (the period is derived from them). Numbers and dates may carry
OCR spacing (``15 .00``, ``07/1 6``). Layout B has the same table but needs a printed period
block; this layout claims the page only when that block is missing and a ``Statement Date``
footer is present."""

from __future__ import annotations

from personal_finance_analyzer.core.types import ExtractedDoc
from personal_finance_analyzer.ingest.parsers._seed import SeedLayoutParser
from personal_finance_analyzer.ingest.table_engine import TableScan, statement_date_only_period


def _fingerprint(scan: TableScan, doc: ExtractedDoc) -> float:
    for header in scan.headers:
        first = header.columns[0].label.lower()
        if header.roles == ("date", "description", "amount") and "date of transaction" in first:
            return 0.9 if statement_date_only_period(doc) else 0.3
    return 0.0


parser = SeedLayoutParser("layout_h_credit", _fingerprint)

__all__ = ["parser"]
