"""Tests for the header-anchored engine (`ingest/table_engine.py`) and the generic parser's
use of it. Fixtures are the synthetic seed-layout PDFs."""

from __future__ import annotations

from pathlib import Path

import pytest

from personal_finance_analyzer.core.types import Word
from personal_finance_analyzer.ingest.parsers.generic_table import generic_table
from personal_finance_analyzer.ingest.table_engine import (
    classify_label,
    classify_section,
    is_money_token,
    repair_words,
    scan_document,
)
from tests.fixtures.gen._seed_common import fmt
from tests.fixtures.gen.base import render_lines_pdf
from tests.ingest.test_seed_layouts import _LAYOUTS, _doc, _extract


def _w(text: str, x0: float, x1: float, top: float = 10.0) -> Word:
    return Word(text=text, x0=x0, x1=x1, top=top, bottom=top + 7.0)


@pytest.mark.parametrize(
    ("parts", "merged"),
    [
        ([("15", 0, 8), (".00", 10, 20)], ["15.00"]),
        ([("29", 0, 8), (".", 10, 12), ("85", 14, 22)], ["29.85"]),
        ([("07/1", 0, 16), ("6", 18, 22)], ["07/16"]),
        ([("08", 0, 8), ("/11", 10, 20)], ["08/11"]),
        ([("$", 0, 4), ("200.00", 7, 40)], ["$200.00"]),
        ([("-$", 0, 6), ("5.00", 9, 30)], ["-$5.00"]),
        ([("1", 0, 4), (",234.56", 6, 40)], ["1,234.56"]),
    ],
)
def test_repair_words_merges_ocr_split_tokens(
    parts: list[tuple[str, float, float]], merged: list[str]
) -> None:
    assert [w.text for w in repair_words([_w(t, a, b) for t, a, b in parts])] == merged


def test_repair_words_leaves_ordinary_words_alone() -> None:
    words = [_w("STORE", 0, 30), _w("12", 34, 44), _w("MAIN", 48, 70), _w("ST", 74, 84)]
    assert [w.text for w in repair_words(words)] == ["STORE", "12", "MAIN", "ST"]
    far = [_w("15", 0, 8), _w(".00", 40, 50)]  # a wide gap is a column break, not OCR spacing
    assert [w.text for w in repair_words(far)] == ["15", ".00"]


def test_is_money_token_needs_cents() -> None:
    assert is_money_token("-$150.42") and is_money_token("1,234.56") and is_money_token("(5.00)")
    assert not is_money_token("5172") and not is_money_token("916873930")


@pytest.mark.parametrize(
    ("label", "role"),
    [
        ("Trans. Date", "trans_date"),
        ("Sale Date", "trans_date"),
        ("Post Date", "post_date"),
        ("Date of Transaction", "date"),
        ("Merchant Name or Transaction Description", "description"),
        ("$ Amount", "amount"),
        ("Reference Number", "reference"),
        ("Category", "category"),
        ("Withdrawals", "debit"),
        ("Deposits", "credit"),
        ("Total Rewards", None),
    ],
)
def test_classify_label(label: str, role: str | None) -> None:
    assert classify_label(label) == role


def test_classify_section_strips_holder_prefix_and_ignores_rate_tables() -> None:
    assert classify_section("FIXTURE HOLDER #0605: Transactions") == (
        "Transactions",
        "purchase",
        True,
    )
    assert classify_section("Transactions") is None  # a bare page title
    assert classify_section("Fees Charged") == ("Fees Charged", "fee", False)
    assert classify_section("INTEREST CHARGES") is None  # the rate table, not transactions


def test_unsigned_amount_in_a_credit_section_is_a_credit(tmp_path: Path) -> None:
    """Section-based sign inference: a payments section that prints amounts without a minus."""
    widths = [12, 40, 12]
    lines = [
        "Activity   Period: Mar 1 - Mar 31, 2026",
        fmt(["Date", "Description", "Amount"], widths, "llr"),
        "Payments and Other Credits",
        fmt(["03/04", "THANK YOU PAYMENT", "50.00"], widths, "llr"),
        "Purchases",
        fmt(["03/05", "SAMPLE SHOP", "12.34"], widths, "llr"),
    ]
    render_lines_pdf(tmp_path / "x.pdf", [lines], font_size=7.0, line_height=11.0)
    parsed = generic_table.parse(_extract(tmp_path / "x.pdf"))
    assert [t.amount_minor for t in parsed.transactions] == [-5000, 1234]
    assert any("sign inferred" in w for w in parsed.warnings)


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_generic_parser_reads_every_seed_shape(layout_id: str) -> None:
    doc = _doc(layout_id, "normal")
    seed = _LAYOUTS[layout_id][0].parse(doc)
    generic = generic_table.parse(doc)
    assert [(t.posted_date, t.amount_minor) for t in generic.transactions] == [
        (t.posted_date, t.amount_minor) for t in seed.transactions
    ]
    assert generic_table.detect(doc) == 0.3


def test_scan_finds_stacked_header_roles() -> None:
    scan = scan_document(_doc("layout_e_credit", "normal"))
    header = scan.headers[0]
    assert header.stack_height == 2
    assert header.roles[:3] == ("trans_date", "post_date", "description")
