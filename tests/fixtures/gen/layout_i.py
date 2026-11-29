"""`LayoutBuilder` for `layout_i_credit`: one header row with a category column, no section
headings, ``MM/DD/YY`` dates, ``$ 200.00`` amounts (the dollar sign detached), and a reference
number wrapped onto a second line under some descriptions. All data invented."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from tests.fixtures.gen._seed_common import fmt, golden, money, txn_golden, write_pdf

_W = [12, 12, 40, 12, 12]
_PERIOD = (date(2026, 9, 17), date(2026, 10, 16))


def _mdy(d: date) -> str:
    return d.strftime("%m/%d/%y")


class LayoutIBuilder:
    layout_id = "layout_i_credit"
    variants = ("normal", "multiline", "fx", "refund_and_payment", "malformed", "no_summary")

    def build(self, out_dir: Path, *, variant: str, seed: int) -> dict[str, Any]:
        rows: list[tuple[date, date, str, int, str, str | None]] = [
            (
                date(2026, 10, 9),
                date(2026, 10, 9),
                "FIXTURE POWER CO 555-0101 TX",
                20000,
                "Services",
                "REF000111222",
            ),
            (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "SAMPLE GAS UTILITY 555-0102 TX",
                10000,
                "Services",
                "REF000333444",
            ),
            (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "DEMO CITY WATER 555-0103 TX",
                11815,
                "Services",
                None,
            ),
            (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "ONLINE PAYMENT SAMPLE 555-0104 TX",
                85,
                "Services",
                None,
            ),
        ]
        fx: dict[str, tuple[int, str, float]] = {}
        if variant == "multiline":
            rows[2] = (*rows[2][:5], "ACCOUNT 7712 SECOND LINE")
        if variant == "fx":
            rows[3] = (
                date(2026, 10, 2),
                date(2026, 10, 2),
                "PARIS CAFE 7 PARIS FR",
                4500,
                "Restaurants",
                None,
            )
            fx["PARIS CAFE 7 PARIS FR"] = (4000, "EUR", 1.125)
        if variant == "refund_and_payment":
            rows.append(
                (
                    date(2026, 10, 5),
                    date(2026, 10, 6),
                    "MERCHANT REFUND SAMPLE",
                    -2500,
                    "Merchandise",
                    None,
                )
            )
            rows.append(
                (
                    date(2026, 10, 7),
                    date(2026, 10, 8),
                    "DIRECTPAY FULL BALANCE",
                    -50000,
                    "Payments",
                    None,
                )
            )
        malformed = variant == "malformed"
        with_period = variant != "no_summary"

        lines = ["Fixture Card   Acct Ending 6001", ""]
        if with_period:
            lines.append("Activity Period: Sep 17 - Oct 16, 2026")
        lines += [
            "",
            "Transactions",
            fmt(["Trans. Date", "Post Date", "Description", "Amount", "Category"], _W, "lllrl"),
        ]
        txns: list[dict[str, Any]] = []
        for tx, post, desc, v, cat, wrap in rows:
            shown = "N/A" if malformed else money(v, dollar=True, space=True)
            lines.append(fmt([_mdy(tx), _mdy(post), desc, shown, cat], _W, "lllrl"))
            full = desc
            if wrap:
                lines.append(" " * 24 + wrap)
                full = f"{desc} {wrap}"
            if desc in fx:
                f = fx[desc]
                lines.append(" " * 24 + f"{f[0] / 100:,.2f} {f[1]} X {f[2]}")
            txns.append(
                txn_golden(
                    posted=post,
                    trans=tx,
                    description=full,
                    amount_minor=v,
                    section=None,
                    section_kind=None,
                    category=cat,
                    fx=fx.get(desc),
                )
            )
        write_pdf(out_dir, f"{self.layout_id}_{variant}", lines)
        if malformed:
            return {"malformed": True}
        return golden(
            transactions=txns,
            section_totals=[],
            period=_PERIOD if with_period else None,
            mask="6001",
        )


builder = LayoutIBuilder()
