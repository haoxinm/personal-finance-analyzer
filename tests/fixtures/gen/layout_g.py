"""`LayoutBuilder` for `layout_g_credit`: per-holder section headings, the column header repeated
under every section (some sections empty), month-name dates with no year, fee/interest totals.
All data invented."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from tests.fixtures.gen._seed_common import fmt, golden, money, txn_golden, write_pdf

_W = [12, 12, 40, 12]
_PERIOD = (date(2025, 12, 16), date(2026, 1, 15))
_HEADER = ["Trans Date", "Post Date", "Description", "Amount"]
_HOLDER = "FIXTURE HOLDER #0605"


def _md(d: date) -> str:
    return d.strftime("%b %d")


class LayoutGBuilder:
    layout_id = "layout_g_credit"
    variants = ("normal", "multiline", "fx", "refund_and_payment", "malformed", "no_summary")

    def build(self, out_dir: Path, *, variant: str, seed: int) -> dict[str, Any]:
        payments: list[tuple[date, date, str, int]] = []
        purchases: list[tuple[date, date, str, int]] = [
            (date(2025, 12, 20), date(2025, 12, 21), "FIXTURE MARKET 31 SPRINGFIELD", 3150),
            (date(2025, 12, 29), date(2025, 12, 30), "SAMPLE TRAVEL BOOKING", 21900),
        ]
        fees = [(date(2026, 1, 15), date(2026, 1, 15), "ANNUAL MEMBER FEE", 9500)]
        extra: dict[str, str] = {}
        fx: dict[str, tuple[int, str, float]] = {}
        if variant == "multiline":
            extra["SAMPLE TRAVEL BOOKING"] = "CONFIRMATION 7781 SECOND LINE"
        if variant == "fx":
            purchases[1] = (date(2025, 12, 29), date(2025, 12, 30), "PARIS CAFE 7 PARIS FR", 4500)
            fx["PARIS CAFE 7 PARIS FR"] = (4000, "EUR", 1.125)
        if variant == "refund_and_payment":
            payments = [
                (date(2026, 1, 5), date(2026, 1, 6), "ONLINE PAYMENT THANK YOU", -30000),
                (date(2026, 1, 8), date(2026, 1, 9), "MERCHANT REFUND SAMPLE", -1200),
            ]
        malformed = variant == "malformed"
        totals = variant != "no_summary"

        lines = [
            "Fixture Card   Page 2 of 3",
            "Dec 16, 2025 - Jan 15, 2026   31 days in Billing Cycle",
            "",
            "Transactions",
            "",
        ]
        txns: list[dict[str, Any]] = []
        section_totals: list[tuple[str, int]] = []

        def block(
            heading: str,
            kind: str,
            label: str,
            rows: list[tuple[date, date, str, int]],
            total_label: str | None = None,
        ) -> None:
            lines.append(heading)
            lines.append(fmt(_HEADER, _W, "lllr"))
            for tx, post, desc, v in rows:
                shown = "N/A" if malformed else money(v, dollar=True)
                lines.append(fmt([_md(tx), _md(post), desc, shown], _W, "lllr"))
                full = desc
                if desc in extra:
                    lines.append(" " * 20 + extra[desc])
                    full = f"{desc} {extra[desc]}"
                if desc in fx:
                    f = fx[desc]
                    lines.append(" " * 20 + f"{f[0] / 100:,.2f} {f[1]} X {f[2]}")
                txns.append(
                    txn_golden(
                        posted=post,
                        trans=tx,
                        description=full,
                        amount_minor=v,
                        section=label,
                        section_kind=kind,
                        fx=fx.get(desc),
                    )
                )
            if total_label and totals:
                total = sum(r[3] for r in rows)
                lines.append(f"Total {total_label} for This Period   {money(total, dollar=True)}")
                section_totals.append((label, total))
            lines.append("")

        block(
            f"{_HOLDER}: Payments, Credits and Adjustments",
            "credit",
            "Payments, Credits and Adjustments",
            payments,
        )
        block(f"{_HOLDER}: Transactions", "purchase", "Transactions", purchases)
        block("Fees", "fee", "Fees", fees, "Fees")
        lines.append("Interest Charged")
        lines += [
            "Interest Charge on Purchases   $0.00",
            "Interest Charge on Cash Advances   $0.00",
        ]
        if totals:
            lines.append("Total Interest for This Period   $0.00")
            section_totals.append(("Interest Charged", 0))
        lines += ["", "Totals Year-to-Date", "Total Fees charged   $95.00"]
        write_pdf(out_dir, f"{self.layout_id}_{variant}", lines)
        if malformed:
            return {"malformed": True}
        return golden(transactions=txns, section_totals=section_totals, period=_PERIOD, mask="0605")


builder = LayoutGBuilder()
