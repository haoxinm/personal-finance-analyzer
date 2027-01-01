"""Layout E — ``layout_e_credit``: sectioned, dual-date, reference/account columns, header stacked
over two lines.

Same family as layout A, but the column headers are printed over two lines (``Transaction`` /
``Date``, ``Reference`` / ``Number``), and each row carries a reference and an account number
before the amount. Sections (``Payments and Other Credits``, ``Purchases and Adjustments``,
``Interest Charged``, ...) are closed by ``TOTAL <SECTION> FOR THIS PERIOD``. Zero-amount
interest rows are omitted from transactions. Dates are ``MM/DD`` (year from the statement period, which is
printed as ``Month D - Month D, YYYY``). Detected by the stacked header with a reference and an
account column; see `docs/LAYOUTS.md`."""

from __future__ import annotations

from personal_finance_analyzer.core.types import ExtractedDoc
from personal_finance_analyzer.ingest.parsers._seed import SeedLayoutParser
from personal_finance_analyzer.ingest.table_engine import TableScan

_WANT = ("trans_date", "post_date", "description", "reference", "account", "amount")


def _fingerprint(scan: TableScan, doc: ExtractedDoc) -> float:
    for header in scan.headers:
        roles = tuple(r for r in header.roles if r != "total")
        if header.stack_height >= 2 and roles == _WANT:
            return 0.9 if scan.total_line_count >= 1 else 0.6
    return 0.0


parser = SeedLayoutParser("layout_e_credit", _fingerprint)

__all__ = ["parser"]
