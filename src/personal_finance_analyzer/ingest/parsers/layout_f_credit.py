"""Layout F — ``layout_f_credit``: sale/post date header stacked over two lines, per-holder and
promo sub-headings, rewards sidebar.

``Sale Date`` / ``Post Date`` (printed ``Sale Post`` over ``Date Date``), a description and an
amount, in a column that stops short of a rewards sidebar printed to its right (the sidebar shares
the table's rows and carries its own money-looking tokens; it is cut off at the table's right
edge). Sections are ``Payments, Credits and Adjustments`` (a payment may print only a post date),
then a cardholder heading and purchase sub-headings, ``Fees Charged`` and ``Interest Charged``;
fees and interest close with ``TOTAL ... FOR THIS PERIOD``. Amounts carry ``$`` and ``-$``.
The page may print no statement period; the year then comes from the ``<year> totals
year-to-date`` heading."""

from __future__ import annotations

from personal_finance_analyzer.core.types import ExtractedDoc
from personal_finance_analyzer.ingest.parsers._seed import SeedLayoutParser
from personal_finance_analyzer.ingest.table_engine import TableScan

_WANT = ("trans_date", "post_date", "description", "amount")


def _fingerprint(scan: TableScan, doc: ExtractedDoc) -> float:
    for header in scan.headers:
        first = header.columns[0].label.lower()
        if header.stack_height < 2 or header.roles != _WANT:
            continue
        if "sale" in first:
            return 0.9 if scan.total_line_count or scan.section_headings else 0.6
        # Some continuation pages replace “Sale” with “Trans.”. Their purchase subsections
        # and period totals distinguish them from other dual-date tables.
        if scan.total_line_count and any(
            label.lower().startswith(("standard purch", "promo")) for label in scan.section_headings
        ):
            return 0.9
    return 0.0


parser = SeedLayoutParser("layout_f_credit", _fingerprint)

__all__ = ["parser"]
