"""Layout I — ``layout_i_credit``: single header with a category column, two-digit years, wrapped
reference lines.

``Trans. Date`` / ``Post Date`` / ``Description`` / ``Amount`` / ``Category``, no section
headings, dates ``MM/DD/YY``, amounts printed ``$ 200.00`` (the ``$`` separated from the number).
A reference number may wrap onto a second line under the description. The category is captured
into `issuer_category`. The period is printed as ``Activity Period: Mon D - Mon D, YYYY``."""

from __future__ import annotations

from personal_finance_analyzer.core.types import ExtractedDoc
from personal_finance_analyzer.ingest.parsers._seed import SeedLayoutParser
from personal_finance_analyzer.ingest.table_engine import TableScan

_WANT = ("trans_date", "post_date", "description", "amount", "category")


def _fingerprint(scan: TableScan, doc: ExtractedDoc) -> float:
    return 0.9 if any(h.roles == _WANT for h in scan.headers) else 0.0


parser = SeedLayoutParser("layout_i_credit", _fingerprint)

__all__ = ["parser"]
