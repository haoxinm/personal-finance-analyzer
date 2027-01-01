"""Layout H — ``layout_h_credit``: activity page with a single date and capitalized
sub-sections, OCR-spaced numbers.

An ``ACCOUNT ACTIVITY`` table with one ``Date of Transaction`` column, ``Merchant Name or
Transaction Description`` and ``$ Amount``, in ``PAYMENTS AND OTHER CREDITS`` / ``PURCHASE``
sub-sections; no per-section totals. A ``Statement Date`` footer and ``N Days in Billing Period``
provide the period when the summary page is absent. Numbers and dates may carry OCR spacing
(``15 .00``, ``07/1 6``). Layout B handles the same columns when its row reader can read the
activity and the period is printed."""

from __future__ import annotations

from personal_finance_analyzer.core.types import ExtractedDoc
from personal_finance_analyzer.ingest.parsers._seed import SeedLayoutParser
from personal_finance_analyzer.ingest.parsers.layout_b_credit import parser as _layout_b_parser
from personal_finance_analyzer.ingest.table_engine import (
    TableScan,
    resolve_period,
    statement_date_only_period,
)


def _fingerprint(scan: TableScan, doc: ExtractedDoc) -> float:
    for header in scan.headers:
        first = header.columns[0].label.lower()
        if header.roles == ("date", "description", "amount") and "date of transaction" in first:
            if statement_date_only_period(doc):
                return 0.9
            if scan.rows and not _layout_b_parser.can_read_activity(doc, scan):
                period = resolve_period(doc, scan.date_formats)
                if period.end is not None or period.year_hint is not None:
                    return 0.9
            return 0.3
    return 0.0


parser = SeedLayoutParser("layout_h_credit", _fingerprint)

__all__ = ["parser"]
