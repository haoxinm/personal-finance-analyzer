"""Tests for the header-anchored engine (`ingest/table_engine.py`) and the generic parser's
use of it. Fixtures are the synthetic seed-layout PDFs."""

from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

from personal_finance_analyzer.core.types import Word
from personal_finance_analyzer.ingest.parsers.generic_table import generic_table
from personal_finance_analyzer.ingest.table_engine import (
    build_statement,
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
        ([("$", 0, 4), ("-12.12", 7, 40)], ["-$12.12"]),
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


# --- Currency and date-format hints, date-column order -----------------------------------------


def _with_ingest_settings(monkeypatch: pytest.MonkeyPatch, **update: object) -> None:
    import personal_finance_analyzer.ingest.parsers.generic_table as module

    real = module.load_settings

    def patched() -> object:
        settings = real()
        return settings.model_copy(update={"ingest": settings.ingest.model_copy(update=update)})

    monkeypatch.setattr(module, "load_settings", patched)


def _day_first_doc(tmp_path: Path) -> object:
    widths = [12, 12, 40, 12]
    lines = [
        "Activity   Period: Mar 1 - Mar 31, 2026",
        fmt(["Trans Date", "Post Date", "Description", "Amount"], widths, "lllr"),
        "Purchases",
        fmt(["13/03/2026", "14/03/2026", "SAMPLE SHOP ONE", "12.34"], widths, "lllr"),
        fmt(["05/03/2026", "06/03/2026", "SAMPLE SHOP TWO", "45.00"], widths, "lllr"),
        fmt(["25/03/2026", "26/03/2026", "SAMPLE SHOP THREE", "7.50"], widths, "lllr"),
    ]
    render_lines_pdf(tmp_path / "dd.pdf", [lines], font_size=7.0, line_height=11.0)
    return _extract(tmp_path / "dd.pdf")


def test_generic_parser_uses_the_configured_currency_on_the_header_pass(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _with_ingest_settings(monkeypatch, default_currency="EUR")
    parsed = generic_table.parse(_doc("layout_e_credit", "normal"))
    assert parsed.transactions and {t.currency for t in parsed.transactions} == {"EUR"}
    assert parsed.account_hint.currency == "EUR"


def test_engine_reads_day_first_dates_and_currency_from_hints(tmp_path: Path) -> None:
    doc = _day_first_doc(tmp_path)
    scan = scan_document(doc, date_formats=("%d/%m/%Y", "%d/%m"))  # type: ignore[arg-type]
    parsed = build_statement(doc, scan, parser_id="t", currency="EUR")  # type: ignore[arg-type]
    assert {t.currency for t in parsed.transactions} == {"EUR"}
    assert [(t.transaction_date, t.posted_date) for t in parsed.transactions] == [
        (date(2026, 3, 13), date(2026, 3, 14)),
        (date(2026, 3, 5), date(2026, 3, 6)),
        (date(2026, 3, 25), date(2026, 3, 26)),
    ]
    # The seed layouts' defaults stay US-order USD.
    assert (
        build_statement(
            _doc("layout_e_credit", "normal"),
            scan_document(_doc("layout_e_credit", "normal")),
            parser_id="t",
        ).account_hint.currency
        == "USD"
    )


def test_generic_parser_reads_a_day_first_eur_statement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _with_ingest_settings(
        monkeypatch, default_currency="EUR", date_format_hints=("%d/%m/%Y", "%d/%m")
    )
    parsed = generic_table.parse(_day_first_doc(tmp_path))  # type: ignore[arg-type]
    assert {t.currency for t in parsed.transactions} == {"EUR"}
    assert sorted(t.posted_date for t in parsed.transactions) == [
        date(2026, 3, 6),
        date(2026, 3, 14),
        date(2026, 3, 26),
    ]


def test_post_date_column_before_trans_date_column(tmp_path: Path) -> None:
    widths = [12, 12, 40, 12]
    lines = [
        "Activity   Period: Mar 1 - Mar 31, 2026",
        fmt(["Post Date", "Trans Date", "Description", "Amount"], widths, "lllr"),
        "Purchases",
        fmt(["03/14", "03/13", "SAMPLE SHOP ONE", "12.34"], widths, "lllr"),
        fmt(["03/06", "03/05", "SAMPLE SHOP TWO", "45.00"], widths, "lllr"),
        fmt(["03/26", "03/25", "SAMPLE SHOP THREE", "7.50"], widths, "lllr"),
    ]
    render_lines_pdf(tmp_path / "rev.pdf", [lines], font_size=7.0, line_height=11.0)
    doc = _extract(tmp_path / "rev.pdf")
    parsed = build_statement(doc, scan_document(doc), parser_id="t")
    assert [(t.posted_date, t.transaction_date) for t in parsed.transactions] == [
        (date(2026, 3, 14), date(2026, 3, 13)),
        (date(2026, 3, 6), date(2026, 3, 5)),
        (date(2026, 3, 26), date(2026, 3, 25)),
    ]


# --- Category-last tables, sidebars, header stacking ---------------------------------------------


def _row_words(top: float, h: float, cells: list[tuple[str, float]]) -> list[Word]:
    return [Word(text=t, x0=x, x1=x + 5.0 * len(t), top=top, bottom=top + h) for t, x in cells]


def _category_last_doc(rows: list[tuple[str, str, str, str]], sidebar: list[str] | None) -> object:
    from personal_finance_analyzer.core.types import ExtractedDoc, PageText

    words = _row_words(
        100, 9, [("Date", 40), ("Description", 100), ("Amount", 330), ("Category", 420)]
    )
    for i, (d, desc, amount, cat) in enumerate(rows):
        top = 115.0 + i * 12
        cells = [
            (d, 40.0),
            (desc, 100.0),
            (amount, 330.0),
            *[(c, x) for c, x in _split(cat, 420.0)],
        ]
        words += _row_words(top, 9, cells)
        if sidebar:
            words += _row_words(top, 9, [(sidebar[i], 560.0)])
    page = PageText(1, "x", tuple(words), 50)
    return ExtractedDoc("x", 1, (page,), True)


def _split(text: str, x: float) -> list[tuple[str, float]]:
    out = []
    for part in text.split():
        out.append((part, x))
        x += 5.0 * len(part) + 4.0
    return out


def test_category_last_table_drops_a_separate_sidebar() -> None:
    rows = [
        ("01/05", "COFFEE SHOP", "4.50", "Dining"),
        ("01/06", "GROCERY MART", "20.00", "Groceries"),
    ]
    scan = scan_document(_category_last_doc(rows, ["Call 800", "Hours 24x7"]))  # type: ignore[arg-type]
    assert [(r.description, r.category) for r in scan.rows] == [
        ("COFFEE SHOP", "Dining"),
        ("GROCERY MART", "Groceries"),
    ]


def test_category_last_table_keeps_long_category_text_past_its_label() -> None:
    rows = [("01/05", "ACME PAYMENT", "-50.00", "Payments and Credits Received Today")]
    scan = scan_document(_category_last_doc(rows, None))  # type: ignore[arg-type]
    assert [r.category for r in scan.rows] == ["Payments and Credits Received Today"]


def test_a_larger_font_header_is_not_stacked_with_the_data_row_below() -> None:
    from personal_finance_analyzer.core.types import ExtractedDoc, PageText

    words = _row_words(100, 12, [("Date", 40), ("Description", 100), ("Amount", 330)]) + _row_words(
        114, 12, [("01/05", 40), ("COFFEE SHOP", 100), ("4.50", 330)]
    )
    page = PageText(1, "x", tuple(words), 50)
    scan = scan_document(ExtractedDoc("x", 1, (page,), True))
    assert scan.headers
    assert scan.headers[0].stack_height == 1
    assert [r.description for r in scan.rows] == ["COFFEE SHOP"]


def test_a_wrapped_description_starting_see_details_is_kept() -> None:
    from personal_finance_analyzer.core.types import ExtractedDoc, PageText

    words = _row_words(100, 9, [("Date", 40), ("Description", 100), ("Amount", 330)])
    words += _row_words(115, 9, [("01/05", 40), ("ACME", 100), ("4.50", 330)])
    words += _row_words(124, 9, [("see", 100), ("details", 120), ("online", 150)])
    page = PageText(1, "x", tuple(words), 50)
    scan = scan_document(ExtractedDoc("x", 1, (page,), True))
    assert [r.description for r in scan.rows] == ["ACME see details online"]
