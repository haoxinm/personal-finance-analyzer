"""`LayoutBuilder` for `layout_h_credit`: an ``ACCOUNT ACTIVITY`` page without its summary block
(no printed period, only a ``Statement Date`` footer and a billing-cycle length), a single date
column, capitalised sub-sections, and an ``ocr_spacing`` variant whose numbers and dates carry
OCR gaps (``15 .00``, ``07/1 6``, ``08 /11``, ``29 . 85``). All data invented."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from tests.fixtures.gen._seed_common import fmt, golden, money, txn_golden, write_pdf

_W = [12, 52, 12]
_PERIOD = (date(2026, 7, 15), date(2026, 8, 14))


def _md(d: date) -> str:
    return d.strftime("%m/%d")


def _ocr_date(text: str) -> str:
    # "07/16" -> "07/1 6"; "08/11" -> "08 /11"
    return text[:4] + " " + text[4:] if text.startswith("07") else text[:2] + " " + text[2:]


def _ocr_money(text: str) -> str:
    whole, frac = text.split(".")
    return f"{whole} . {frac}" if frac.endswith("5") else f"{whole} .{frac}"


class LayoutHBuilder:
    layout_id = "layout_h_credit"
    variants = (
        "normal",
        "multiline",
        "fx",
        "refund_and_payment",
        "malformed",
        "no_summary",
        "ocr_spacing",
        "centered_header",
    )

    def build(self, out_dir: Path, *, variant: str, seed: int) -> dict[str, Any]:
        payments: list[tuple[date, str, int]] = [
            (date(2026, 8, 11), "AUTOMATIC PAYMENT THANK YOU", -5131)
        ]
        purchases: list[tuple[date, str, int]] = [
            (date(2026, 7, 16), "FIXTURE DELIVERY STORE A 555-0100 CA", 1500),
            (date(2026, 7, 18), "FIXTURE DELIVERY STORE B 555-0100 CA", 2985),
            (date(2026, 7, 24), "FIXTURE DELIVERY STORE C 555-0100 CA", 5201),
        ]
        extra: dict[str, str] = {}
        fx: dict[str, tuple[int, str, float]] = {}
        if variant == "multiline":
            extra[purchases[2][1]] = "ORDER 2201 SECOND LINE"
        if variant == "fx":
            purchases[2] = (date(2026, 7, 24), "PARIS CAFE 7 PARIS FR", 4500)
            fx["PARIS CAFE 7 PARIS FR"] = (4000, "EUR", 1.125)
        if variant == "refund_and_payment":
            payments.append((date(2026, 8, 12), "MERCHANT REFUND SAMPLE", -1200))
        malformed = variant == "malformed"
        ocr = variant == "ocr_spacing"
        extras = variant != "no_summary"

        # "centered_header": the long label is centred over the column and row text starts well
        # left of it (right after the date column).
        desc_label = "Merchant Name or Transaction Description"
        if variant == "centered_header":
            desc_label = desc_label.center(_W[1])
        lines = [
            "Manage your account online at: example.invalid/help",
            "",
            "YOUR ACCOUNT MESSAGES (CONTINUED)",
            "Sample message text that has no date or amount.",
            "",
            "ACCOUNT ACTIVITY",
            fmt(["Date of", "", ""], _W, "lll"),
            fmt(["Transaction", desc_label, "$ Amount"], _W, "llr"),
        ]
        txns: list[dict[str, Any]] = []

        def emit(heading: str, kind: str, rows: list[tuple[date, str, int]]) -> None:
            lines.append(heading)
            for d, desc, v in rows:
                dtxt = _md(d)
                mtxt = "N/A" if malformed else money(v)
                if ocr:
                    dtxt, mtxt = _ocr_date(dtxt), _ocr_money(mtxt)
                lines.append(fmt([dtxt, desc, mtxt], _W, "llr"))
                full = desc
                if desc in extra:
                    lines.append(" " * 10 + extra[desc])
                    full = f"{desc} {extra[desc]}"
                if desc in fx:
                    f = fx[desc]
                    lines.append(" " * 10 + f"{f[0] / 100:,.2f} {f[1]} X {f[2]}")
                txns.append(
                    txn_golden(
                        posted=d,
                        trans=None,
                        description=full,
                        amount_minor=v,
                        section=heading,
                        section_kind=kind,
                        fx=fx.get(desc),
                    )
                )
            lines.append("")

        emit("PAYMENTS AND OTHER CREDITS", "credit", payments)
        emit("PURCHASE", "purchase", purchases)
        if extras:
            lines += ["2026 Totals Year-to-Date", "Total fees charged in 2026   $0.00", ""]
            lines += ["INTEREST CHARGES", "Purchases   27.24%(v)(d)   -0-   -0-", ""]
        lines += ["Page 2 of 2   Statement Date: 08/14/26", "31 Days in Billing Period"]
        write_pdf(out_dir, f"{self.layout_id}_{variant}", lines)
        if malformed:
            return {"malformed": True}
        return golden(transactions=txns, section_totals=[], period=_PERIOD, mask=None)


builder = LayoutHBuilder()
