"""`LayoutBuilder` for `layout_e_credit`: sectioned, dual-date, reference/account columns, header
stacked over two lines, per-section ``TOTAL ... FOR THIS PERIOD`` lines. All data invented."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from tests.fixtures.gen._seed_common import fmt, golden, money, txn_golden, write_pdf

_W = [12, 12, 30, 10, 10, 10, 8]
_A = "lllllrr"
_INDENT = " " * 24
_PERIOD = (date(2026, 3, 1), date(2026, 3, 31))

# (section, kind, rows[(trans, post, description, amount)])
_BASE: list[tuple[str, str, list[tuple[date, date, str, int]]]] = [
    (
        "Payments and Other Credits",
        "credit",
        [(date(2026, 3, 24), date(2026, 3, 24), "ONLINE PAYMENT FROM CHK", -19930)],
    ),
    (
        "Purchases and Adjustments",
        "purchase",
        [
            (date(2026, 3, 2), date(2026, 3, 3), "FIXTURE FUEL STOP 12 SPRINGFIELD", 4494),
            (date(2026, 3, 5), date(2026, 3, 6), "SAMPLE GROCER 88 SHELBYVILLE", 12376),
            (date(2026, 3, 9), date(2026, 3, 10), "DEMO HARDWARE RETURN", -1500),
        ],
    ),
    (
        "Interest Charged",
        "interest",
        [(date(2026, 3, 31), date(2026, 3, 31), "INTEREST CHARGED ON PURCHASES", 0)],
    ),
]


def _md(d: date) -> str:
    return d.strftime("%m/%d")


class LayoutEBuilder:
    layout_id = "layout_e_credit"
    variants = ("normal", "multiline", "fx", "refund_and_payment", "malformed", "no_summary")

    def build(self, out_dir: Path, *, variant: str, seed: int) -> dict[str, Any]:
        sections = [(n, k, list(r)) for n, k, r in _BASE]
        extra: dict[str, str] = {}
        fx: dict[str, tuple[int, str, float]] = {}
        if variant == "multiline":
            extra["DEMO HARDWARE RETURN"] = "ORDER 4411-22 SECOND LINE"
        if variant == "fx":
            sections[1][2][0] = (date(2026, 3, 2), date(2026, 3, 3), "PARIS CAFE 7 PARIS FR", 4500)
            fx["PARIS CAFE 7 PARIS FR"] = (4000, "EUR", 1.125)
        if variant == "refund_and_payment":
            sections[0][2].append(
                (date(2026, 3, 11), date(2026, 3, 12), "MERCHANT REFUND SAMPLE SHOP", -2500)
            )
        malformed = variant == "malformed"
        totals = variant != "no_summary"

        lines = [
            "Fixture Card   Account # 000-0001   March 1 - March 31, 2026",
            "",
            "Transactions",
            fmt(["Transaction", "Posting", "", "Reference", "Account", "", ""], _W, _A),
            fmt(["Date", "Date", "Description", "Number", "Number", "Amount", "Total"], _W, _A),
        ]
        txns: list[dict[str, Any]] = []
        section_totals: list[tuple[str, int]] = []
        for si, (name, kind, rows) in enumerate(sections):
            lines.append("            " + name)
            for ri, (tx, post, desc, amount) in enumerate(rows):
                shown = "N/A" if malformed else money(amount)
                ref = f"{5100 + si * 10 + ri}"
                lines.append(fmt([_md(tx), _md(post), desc, ref, "2642", shown, ""], _W, _A))
                full = desc
                fxv = fx.get(desc)
                if desc in extra:
                    lines.append(_INDENT + extra[desc])
                    full = f"{desc} {extra[desc]}"
                if fxv:
                    lines.append(_INDENT + f"{fxv[0] / 100:,.2f} {fxv[1]} X {fxv[2]}")
                if amount == 0:
                    continue
                txns.append(
                    txn_golden(
                        posted=post,
                        trans=tx,
                        description=full,
                        amount_minor=amount,
                        section=name,
                        section_kind=kind,
                        fx=fxv,
                    )
                )
            total = sum(r[3] for r in rows)
            if totals:
                lines.append(
                    f"            TOTAL {name.upper()} FOR THIS PERIOD   {money(total, dollar=True)}"
                )
                section_totals.append((name, total))
            lines.append("")
        lines += ["2026 Totals Year-to-Date", "Total fees charged in 2026   $0.00", ""]
        lines += ["Interest Charge Calculation", "Purchases   19.74%V   $0.00   $0.00"]
        write_pdf(out_dir, f"{self.layout_id}_{variant}", lines)
        if malformed:
            return {"malformed": True}
        return golden(transactions=txns, section_totals=section_totals, period=_PERIOD, mask="2642")


builder = LayoutEBuilder()
