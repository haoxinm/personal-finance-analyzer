"""Layout G — ``layout_g_credit``: per-holder sections, a header row repeated under each, month-name
dates.

Every section (``<holder> #1234: Payments, Credits and Adjustments``, ``<holder> #1234:
Transactions``, ``Fees``, ``Interest Charged``) repeats the same ``Trans Date`` / ``Post Date`` /
``Description`` / ``Amount`` header, so a section may legitimately have no rows. Dates are month
names (``Jan 15``) with no year; the year comes from the printed ``Mon D, YYYY - Mon D, YYYY``
period. Fee and interest sections close with ``Total ... for This Period``; interest rows
without a date are summary lines, not transactions."""

from __future__ import annotations

from personal_finance_analyzer.core.types import ExtractedDoc
from personal_finance_analyzer.ingest.parsers._seed import SeedLayoutParser
from personal_finance_analyzer.ingest.table_engine import TableScan

_WANT = ("trans_date", "post_date", "description", "amount")


def _fingerprint(scan: TableScan, doc: ExtractedDoc) -> float:
    repeated = [h for h in scan.headers if h.stack_height == 1 and h.roles == _WANT]
    if len(repeated) >= 2 and (scan.holder_heading_count or scan.month_name_dates):
        return 0.9
    return 0.0


parser = SeedLayoutParser("layout_g_credit", _fingerprint)

__all__ = ["parser"]
