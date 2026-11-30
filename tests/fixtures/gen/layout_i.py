"""`LayoutBuilder` for `layout_i_credit`: one header block with a category column, no section
headings, ``MM/DD/YY`` dates, ``$ 200.00`` amounts (the dollar sign detached; a negative printed
``$ -12.12``), and a reference number wrapped onto a second line under some descriptions.

The geometry mirrors a real printed statement of this shape rather than a monospaced text dump:
a proportional font, tightly spaced columns (a word-space apart from their neighbours, not a run
of blanks), the first date label stacked over two lines (``Trans.`` / ``Date``) with ``Trans.``
printed a little lower than its neighbours, a category that runs past the right edge of its
label (``Payments and Credits``), a "see details" pointer line under a payment, and a paragraph
of fine print after the table. All names, merchants and amounts are invented."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

from tests.fixtures.gen._seed_common import golden, txn_golden

_PERIOD = (date(2026, 9, 17), date(2026, 10, 16))
_FONT = "Helvetica"
_SIZE = 9.0
_X_TRANS, _X_POST, _X_DESC, _X_AMOUNT, _X_CATEGORY = 80.0, 150.0, 202.0, 428.0, 473.0
_X_AMOUNT_RIGHT = 468.0
_POINTER = "SEE DETAILS OF YOUR NEXT DIRECTPAY BELOW"
_FINE_PRINT = (
    "Statement Balance is the total of all transactions posted to your Account during this",
    "statement period. Some transactions take 1-3 days after the transaction date to post.",
    "Your Cashback Bonus is the amount of reward accrued as of this statement.",
)


def _mdy(d: date) -> str:
    return d.strftime("%m/%d/%y")


def _amount(cents: int) -> str:
    """``200.00`` / ``-12.12`` (the ``$`` is drawn separately, a space to the left)."""
    whole, frac = divmod(abs(cents), 100)
    body = f"{whole:,}.{frac:02d}"
    return f"-{body}" if cents < 0 else body


class LayoutIBuilder:
    layout_id = "layout_i_credit"
    variants = ("normal", "multiline", "fx", "refund_and_payment", "malformed", "no_summary")

    def build(self, out_dir: Path, *, variant: str, seed: int) -> dict[str, Any]:
        # (trans, post, description, cents, category, wrapped line, pointer line under it)
        rows: list[tuple[date, date, str, int, str, str | None, bool]] = [
            (
                date(2026, 10, 9),
                date(2026, 10, 9),
                "FIXTURE POWER CO 555-0101 TX",
                20000,
                "Services",
                "REF000111222",
                False,
            ),
            (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "SAMPLE GAS UTILITY 555-0102 TX",
                10000,
                "Services",
                "REF000333444",
                False,
            ),
            (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "DEMO CITY WATER 555-0103 TX",
                11815,
                "Services",
                None,
                False,
            ),
            (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "ONLINE PAYMENT SAMPLE 555-0104 TX",
                85,
                "Services",
                None,
                False,
            ),
        ]
        fx: dict[str, tuple[int, str, float]] = {}
        if variant == "multiline":
            rows[2] = (*rows[2][:5], "ACCOUNT 7712 SECOND LINE", False)
        if variant == "fx":
            rows[3] = (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "PARIS CAFE 7 PARIS FR",
                4500,
                "Restaurants",
                None,
                False,
            )
            fx["PARIS CAFE 7 PARIS FR"] = (4000, "EUR", 1.125)
        if variant == "refund_and_payment":
            rows.insert(
                0,
                (
                    date(2026, 10, 12),
                    date(2026, 10, 12),
                    "DIRECTPAY FULL BALANCE",
                    -50000,
                    "Payments and Credits",
                    None,
                    True,
                ),
            )
            rows.append(
                (
                    date(2026, 10, 5),
                    date(2026, 10, 6),
                    "MERCHANT REFUND SAMPLE",
                    -2500,
                    "Merchandise",
                    None,
                    False,
                )
            )
        malformed = variant == "malformed"
        with_period = variant != "no_summary"

        out_dir.mkdir(parents=True, exist_ok=True)
        pdf = canvas.Canvas(
            str(out_dir / f"{self.layout_id}_{variant}.pdf"), pagesize=letter, invariant=1
        )
        top = letter[1]
        pdf.setFont(_FONT, _SIZE)

        def text(x: float, y: float, s: str) -> None:
            pdf.drawString(x, top - y, s)

        text(294, 50, "FIXTURE HOLDER | Acct Ending 6001")
        text(294, 65, "1 SAMPLE STREET")
        if with_period:
            text(38, 112, "Activity Period: Sep 17 - Oct 16, 2026")
        text(38, 162, "Transactions")
        # Header: "Trans." sits 2pt lower than its neighbours and "Date" wraps under it.
        text(40, 188.5, "Trans.")
        text(_X_POST, 186.5, "Post Date")
        text(_X_DESC, 186.5, "Description")
        text(_X_AMOUNT, 186.5, "Amount")
        text(_X_CATEGORY, 186.5, "Category")
        text(40, 203.5, "Date")

        y = 229.0
        txns: list[dict[str, Any]] = []
        for tx, post, desc, cents, cat, wrap, pointer in rows:
            text(_X_TRANS, y, _mdy(tx))
            text(_X_POST, y, _mdy(post))
            text(_X_DESC, y, desc)
            shown = "N/A" if malformed else _amount(cents)
            text(_X_AMOUNT, y, "$")
            pdf.drawRightString(_X_AMOUNT_RIGHT, top - y, shown)
            text(_X_CATEGORY, y, cat)
            full = desc
            if wrap:
                y += 13.5
                text(_X_DESC, y, wrap)
                full = f"{desc} {wrap}"
            if desc in fx:
                amount, currency, rate = fx[desc]
                y += 13.5
                text(_X_DESC, y, f"{amount / 100:,.2f} {currency} X {rate}")
            if pointer:
                y += 13.5
                text(_X_DESC, y, _POINTER)
            txns.append(
                txn_golden(
                    posted=post,
                    trans=tx,
                    description=full,
                    amount_minor=cents,
                    section=None,
                    section_kind=None,
                    category=cat,
                    fx=fx.get(desc),
                )
            )
            y += 22.5
        y += 20
        for line in _FINE_PRINT:
            text(38, y, line)
            y += 11
        pdf.showPage()
        pdf.save()
        if malformed:
            return {"malformed": True}
        return golden(
            transactions=txns,
            section_totals=[],
            period=_PERIOD if with_period else None,
            mask="6001",
        )


builder = LayoutIBuilder()
