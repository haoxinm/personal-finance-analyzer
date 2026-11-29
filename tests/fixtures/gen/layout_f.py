"""`LayoutBuilder` for `layout_f_credit`: sale/post date header stacked over lines, a payment that
prints only a post date, per-holder and promo sub-headings, fees/interest totals, and a rewards
sidebar sharing the table's rows (with money-looking tokens of its own). The page prints no
period; the year comes from the year-to-date heading. All data invented."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from tests.fixtures.gen._seed_common import fmt, golden, money, txn_golden, write_pdf

_W = [6, 6, 36, 12]
_A = "llll"
_TABLE_WIDTH = 70
_SIDEBAR = [
    "Rewards Summary",
    "Rewards balance as of last statement ........ +$14.41",
    "Annual reward certificate amount ............. -$14.41",
    "Earned this period ........................... +$1.22",
    "Total Rewards Balance",
    "Year to Date: $1.22",
]


class LayoutFBuilder:
    layout_id = "layout_f_credit"
    variants = (
        "normal",
        "multiline",
        "fx",
        "refund_and_payment",
        "malformed",
        "no_summary",
        "centered_header",
    )

    def build(self, out_dir: Path, *, variant: str, seed: int) -> dict[str, Any]:
        payments: list[tuple[date | None, date, str, int]] = [
            (None, date(2026, 1, 10), "AUTOPAY AUTO-PMT", -15042)
        ]
        purchases: list[tuple[date, date, str, int]] = [
            (date(2025, 12, 19), date(2025, 12, 19), "FIXTURE GAS 1097 SPRINGFIELD", 2435),
            (date(2025, 12, 28), date(2025, 12, 30), "SAMPLE OUTLET 55 SHELBYVILLE", 8790),
        ]
        extra: dict[str, str] = {}
        fx: dict[str, tuple[int, str, float]] = {}
        if variant == "multiline":
            extra["SAMPLE OUTLET 55 SHELBYVILLE"] = "ORDER 9920 SECOND LINE"
        if variant == "fx":
            purchases[1] = (date(2025, 12, 28), date(2025, 12, 30), "PARIS CAFE 7 PARIS FR", 4500)
            fx["PARIS CAFE 7 PARIS FR"] = (4000, "EUR", 1.125)
        if variant == "refund_and_payment":
            payments.append((date(2026, 1, 8), date(2026, 1, 9), "MERCHANT REFUND SAMPLE", -1200))
        malformed = variant == "malformed"
        totals = variant != "no_summary"

        body: list[str] = []
        txns: list[dict[str, Any]] = []
        section_totals: list[tuple[str, int]] = []

        def amt(v: int) -> str:
            return "N/A" if malformed else money(v, dollar=True)

        # "centered_header": the label is centred over a wide column, so the row text starts
        # well left of the label's own x position.
        desc_label = (
            "Description".center(_W[2] - 2) if variant == "centered_header" else "Description"
        )
        body += ["CARDHOLDER SUMMARY", "Card ending in 4321", "New Charges   $112.25", ""]
        body += ["ACCOUNT SUMMARY"]
        body += [
            fmt(["Sale", "Post", "", ""], _W, _A),
            fmt(["Date", "Date", desc_label, "Amount"], _W, "lllr"),
        ]
        body.append("Payments, Credits and Adjustments")
        for sale, post, desc, v in payments:
            body.append(fmt([_md(sale) if sale else "", _md(post), desc, amt(v)], _W, "lllr"))
            txns.append(
                txn_golden(
                    posted=post,
                    trans=sale,
                    description=desc,
                    amount_minor=v,
                    section="Payments, Credits and Adjustments",
                    section_kind="credit",
                )
            )
        body += ["", "FIXTURE HOLDER", "Promo Purchase-Offer 4 (9.990%)"]
        for sale, post, desc, v in purchases:
            body.append(fmt([_md(sale), _md(post), desc, amt(v)], _W, "lllr"))
            full = desc
            if desc in extra:
                body.append(" " * 14 + extra[desc])
                full = f"{desc} {extra[desc]}"
            if desc in fx:
                f = fx[desc]
                body.append(" " * 14 + f"{f[0] / 100:,.2f} {f[1]} X {f[2]}")
            txns.append(
                txn_golden(
                    posted=post,
                    trans=sale,
                    description=full,
                    amount_minor=v,
                    section="Promo Purchase-Offer 4 (9.990%)",
                    section_kind="purchase",
                    fx=fx.get(desc),
                )
            )
        body += ["", "Fees Charged"]
        if totals:
            body.append(f"TOTAL FEES FOR THIS PERIOD   {money(0, dollar=True)}")
            section_totals.append(("Fees Charged", 0))
        body += ["", "Interest Charged"]
        if totals:
            body.append(f"TOTAL INTEREST FOR THIS PERIOD   {money(0, dollar=True)}")
            section_totals.append(("Interest Charged", 0))
        body += ["", "2026 totals year-to-date", "Total fees charged in 2026   $0.00"]

        # Sidebar: printed to the right of the table, on the same rows.
        lines = ["Fixture Card Services   Page 3 of 4", ""]
        for i, text in enumerate(body):
            side = _SIDEBAR[i - 4] if 0 <= i - 4 < len(_SIDEBAR) else ""
            lines.append(text.ljust(_TABLE_WIDTH + 12) + side if side else text)
        write_pdf(out_dir, f"{self.layout_id}_{variant}", lines)
        if malformed:
            return {"malformed": True}
        return golden(transactions=txns, section_totals=section_totals, period=None, mask="4321")


def _md(d: date) -> str:
    return d.strftime("%m/%d")


builder = LayoutFBuilder()
