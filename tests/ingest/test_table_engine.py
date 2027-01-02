"""Tests for the header-anchored engine (`ingest/table_engine.py`) and the generic parser's
use of it. Fixtures are the synthetic seed-layout PDFs."""

from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

from personal_finance_analyzer.core.errors import ParserError
from personal_finance_analyzer.core.types import ExtractedDoc, PageText, Word
from personal_finance_analyzer.ingest import registry
from personal_finance_analyzer.ingest.parsers.generic_table import generic_table
from personal_finance_analyzer.ingest.parsers.layout_b_credit import parser as layout_b_parser
from personal_finance_analyzer.ingest.table_engine import (
    build_statement,
    classify_label,
    classify_section,
    is_activity_end,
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
        ([("$", 0, 4), (".37", 7, 20)], ["$.37"]),
        ([("$", 0, 4), (".", 7, 9), ("37", 12, 21)], ["$.37"]),
        ([("-$", 0, 6), ("5.00", 9, 30)], ["-$5.00"]),
        ([("$", 0, 4), ("-12.12", 7, 40)], ["-$12.12"]),
        ([("$", 0, 4), ("\u2212", 7, 11), ("12.12", 14, 40)], ["-$12.12"]),
        ([("1234.56", 0, 30), ("cr", 32, 39)], ["1234.56cr"]),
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
    assert is_money_token(".37") and is_money_token("-$.38")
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


@pytest.mark.parametrize(
    "heading", ["2031TotalsYTD", "2031Totals", "InterestChargedIn2031", "Account Summary"]
)
def test_summary_ends_activity(heading: str) -> None:
    assert is_activity_end(heading)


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


@pytest.mark.parametrize(
    ("continuation", "foreign_amount"),
    [
        ("12.50 EUR X 1.1000", (1250, "EUR", 1.1)),
        ("12.50 EUR x .9", (1250, "EUR", 0.9)),
        ("12.50 EUR @ 1.1000", (1250, "EUR", 1.1)),
        ("12.50 EUR", (1250, "EUR", None)),
        ("FX 12.50 EUR RATE 1.1000", (1250, "EUR", 1.1)),
        ("FX 12.50 EUR", (1250, "EUR", None)),
        ("FX 12.50 EUR RATE 1.1000 ADJUSTMENT", None),
        ("FX 12.50 EUR X 1.1000", None),
        ("12.50 EUR X 1.2.3", None),
    ],
)
def test_foreign_currency_continuations(
    tmp_path: Path, continuation: str, foreign_amount: tuple[int, str, float | None] | None
) -> None:
    widths = [12, 46, 12]
    lines = [
        "Statement Period: 03/01/2026 through 03/31/2026",
        fmt(["Date", "Description", "Amount"], widths, "llr"),
        fmt(["03/04", "SAMPLE SHOP", "13.75"], widths, "llr"),
        fmt(["", continuation, ""], widths, "llr"),
    ]
    pdf = tmp_path / "fx.pdf"
    render_lines_pdf(pdf, [lines], font_size=8, line_height=11)
    doc = _extract(pdf)
    parsed = build_statement(doc, scan_document(doc), parser_id="generic_table")
    (transaction,) = parsed.transactions
    expected_description = "SAMPLE SHOP" if foreign_amount else f"SAMPLE SHOP {continuation}"
    assert transaction.description == expected_description
    assert (transaction.fx_amount_minor, transaction.fx_currency, transaction.fx_rate) == (
        foreign_amount or (None, None, None)
    )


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


@pytest.mark.parametrize("first_label", ["Sale", "Trans."])
def test_f_reads_stacked_header_and_wrapped_lines_with_sidebar(first_label: str) -> None:
    words = _row_words(100, 0.25, [(first_label, 40), ("Post", 90)])
    words += _row_words(104, 0.25, [("SIDEBAR", 500)])
    words += _row_words(107, 0.25, [("POINTS", 500)])
    words += _row_words(109, 0.25, [("Date", 40), ("Date", 90)])
    words += _row_words(110.5, 0.25, [("Description", 144), ("Amount", 400)])
    words += _row_words(118, 8, [("Fees Charged", 40)])
    words += _row_words(128, 8, [("Total Fees Charged In This Billing Period", 40), ("0.00", 400)])
    words += _row_words(140, 8, [("Standard Purchases", 40)])
    words += _row_words(147, 0.25, [("02/03", 40), ("02/04", 90), ("SAMPLE SHOP", 140)])
    words += _row_words(159.25, 0.25, [("ORDER DETAIL", 140), ("12.34", 400)])
    words += _row_words(171.5, 0.25, [("DELIVERY DETAIL", 140)])
    words += [Word(text="MARGIN", x0=7, x1=8, top=183.75, bottom=225)]
    words += _row_words(183.75, 0.25, [("02/06", 90), ("SECOND SHOP", 140), ("2.34", 400)])
    words += _row_words(196, 0.25, [("Account Summary", 140)])
    words += _row_words(208.25, 0.25, [("02/10", 90), ("SUMMARY DETAIL", 140), ("5.12", 400)])
    text = "2032 Totals Year-to-Date"
    doc = ExtractedDoc("x", 1, (PageText(1, text, tuple(words), len(text)),), True)

    selected = registry.select(doc)
    assert selected.id == "layout_f_credit"
    for parser in (selected, generic_table):
        parsed = parser.parse(doc)
        assert [
            (t.transaction_date, t.posted_date, t.amount_minor, t.description)
            for t in parsed.transactions
        ] == [
            (date(2032, 2, 3), date(2032, 2, 4), 1234, "SAMPLE SHOP ORDER DETAIL DELIVERY DETAIL"),
            (None, date(2032, 2, 6), 234, "SECOND SHOP"),
        ]
        assert parsed.section_totals == (("Fees Charged", 0),)


def test_generic_row_shape_does_not_append_an_adjacent_summary() -> None:
    words = _row_words(100, 8, [("Date", 40), ("Description", 150), ("Amount", 360)])
    for i in range(3):
        words += _row_words(
            112 + i * 12,
            8,
            [(f"06/0{i + 1}/2032", 40), (f"SAMPLE SHOP {i + 1}", 150), ("7.50", 360)],
        )
    words += _row_words(148, 8, [("Account Summary", 150)])
    words += _row_words(160, 8, [("06/04/2032", 40), ("SAMPLE REWARDS DETAIL", 150), ("2.00", 360)])
    doc = ExtractedDoc("x", 1, (PageText(1, "", tuple(words), 100),), True)

    for parsed in (generic_table._parse_rows(doc), generic_table.parse(doc)):
        assert [t.description for t in parsed.transactions] == [
            "SAMPLE SHOP 1",
            "SAMPLE SHOP 2",
            "SAMPLE SHOP 3",
        ]


def _category_last_doc(rows: list[tuple[str, str, str, str]], sidebar: list[str] | None) -> object:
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
    words = _row_words(100, 12, [("Date", 40), ("Description", 100), ("Amount", 330)]) + _row_words(
        114, 12, [("01/05", 40), ("COFFEE SHOP", 100), ("4.50", 330)]
    )
    page = PageText(1, "x", tuple(words), 50)
    scan = scan_document(ExtractedDoc("x", 1, (page,), True))
    assert scan.headers
    assert scan.headers[0].stack_height == 1
    assert [r.description for r in scan.rows] == ["COFFEE SHOP"]


def test_a_wrapped_description_starting_see_details_is_kept() -> None:
    words = _row_words(100, 9, [("Date", 40), ("Description", 100), ("Amount", 330)])
    words += _row_words(115, 9, [("01/05", 40), ("ACME", 100), ("4.50", 330)])
    words += _row_words(124, 9, [("see", 100), ("details", 120), ("online", 150)])
    page = PageText(1, "x", tuple(words), 50)
    scan = scan_document(ExtractedDoc("x", 1, (page,), True))
    assert [r.description for r in scan.rows] == ["ACME see details online"]


def test_wrapped_description_beside_close_sidebar_stays_in_the_amount_table() -> None:
    words = _row_words(100, 9, [("Date", 40), ("Description", 100), ("Amount", 280)])
    words += _row_words(120, 9, [("01/05", 40), ("ACME", 100), ("-4.50", 314)])
    words += _row_words(132, 9, [("RESERVATION", 100), ("Rewards", 317)])
    page = PageText(1, "x", tuple(words), 50)
    scan = scan_document(ExtractedDoc("x", 1, (page,), True))
    assert [(r.description, r.amount_minor) for r in scan.rows] == [("ACME RESERVATION", -450)]


@pytest.mark.parametrize("activity_page_only", [False, True])
def test_h_routes_activity_with_or_without_summary(
    tmp_path: Path, activity_page_only: bool
) -> None:
    widths = [23, 47, 12]
    path = tmp_path / "activity.pdf"
    render_lines_pdf(
        path,
        [
            ["Opening Date: 03/01/2026", "Closing Date: 03/31/2026"],
            [
                "ACCOUNT ACTIVITY",
                fmt(
                    ["Date of Transaction", "Merchant Name or Transaction Description", "$ Amount"],
                    widths,
                    "llr",
                ),
                "PAYMENTS AND OTHER CREDITS",
                fmt(["03/02", "SAMPLE PAYMENT", "-15.00"], widths, "llr"),
                "PURCHASE",
                fmt(["03/03", "SAMPLE SHOP", ".37"], widths, "llr"),
                fmt(["", "SECOND LINE", ""], widths, "llr"),
                fmt(["", "Fees charged year-to-date", ""], widths, "llr"),
                fmt(["", "Fees Charged in 2026", "11.00"], widths, "llr"),
                fmt(["", "Interest Charged in 2026", "2.00"], widths, "llr"),
                "Page 2 of 2 Statement Date: 03/31/2026",
                "31 Days in Billing Period",
            ],
        ],
        font_size=7.0,
        line_height=9.0,
    )
    doc = _extract(path)
    if activity_page_only:
        doc = doc.select_pages([2])
    assert layout_b_parser.detect(doc) <= registry.DETECT_THRESHOLD
    selected = registry.select(doc)
    assert selected.id == "layout_h_credit"
    parsed = selected.parse(doc)
    assert (parsed.period_start, parsed.period_end) == (date(2026, 3, 1), date(2026, 3, 31))
    assert [(row.description, row.amount_minor, row.kind_hint) for row in parsed.transactions] == [
        ("SAMPLE PAYMENT", -1500, "payment_or_refund"),
        ("SAMPLE SHOP SECOND LINE", 37, "purchase"),
    ]


@pytest.mark.parametrize("statement_date_on_continuation_page", [False, True])
@pytest.mark.parametrize("layout_id", ["layout_b_credit", "layout_h_credit"])
def test_headerless_continuation_keeps_purchases(
    layout_id: str,
    statement_date_on_continuation_page: bool,
) -> None:
    footer = "Page 1 of 2 Statement Date: 01/31/2026"
    first = _row_words(83, 9, [("ACCOUNT ACTIVITY", 40)])
    first += _row_words(
        100,
        9,
        [
            ("Date of Transaction", 40),
            ("Merchant Name or Transaction Description", 160),
            ("Amount", 380),
        ],
    )
    section = "PURCHASES" if layout_id == "layout_b_credit" else "PURCHASE"
    first += _row_words(115, 9, [(section, 40)])
    first += _row_words(130, 9, [("01/05", 40), ("SAMPLE SHOP ONE", 160), ("4.50", 380)])
    first += _row_words(150, 9, [(footer, 40)])
    first += _row_words(162, 9, [("Credits may take several days to appear.", 40)])

    second = _row_words(130, 9, [("01/06", 40), ("SAMPLE SHOP TWO", 160), ("3.20", 380)])
    if statement_date_on_continuation_page:
        second += _row_words(100, 9, [("Statement Date: 01/31/2026", 40)])
    text = f"ACCOUNT ACTIVITY\nMerchant Name or Transaction Description\n{footer}\n31 Days in Billing Period"
    if layout_id == "layout_b_credit":
        text = f"Opening Date: 01/01/2026\nClosing Date: 01/31/2026\n{text}"
    pages = (
        PageText(1, text, tuple(first), len(text)),
        PageText(2, "", tuple(second), 50),
    )
    doc = ExtractedDoc("x", 2, pages, True)

    selected = registry.select(doc)
    assert selected.id == layout_id
    assert [
        (t.description, t.amount_minor, t.kind_hint) for t in selected.parse(doc).transactions
    ] == [
        ("SAMPLE SHOP ONE", 450, "purchase"),
        ("SAMPLE SHOP TWO", 320, "purchase"),
    ]


def test_i_keeps_the_complete_tight_header_and_ignores_amounts_in_categories() -> None:
    words = _row_words(
        100,
        9,
        [
            ("Trans.", 40),
            ("Post", 110),
            ("Date", 134),
            ("Description", 160),
            ("Amount", 330),
            ("Category", 420),
        ],
    )
    words += _row_words(116, 9, [("Date", 40)])
    words += _row_words(
        134,
        9,
        [
            ("01/05/26", 60),
            ("01/06/26", 110),
            ("SAMPLE REFUND", 160),
            ("$", 330),
            ("\u2212", 337),
            (".37", 344),
            ("45.00", 420),
            ("Tier", 451),
        ],
    )
    words += _row_words(143, 9, [("01/07/26", 160), ("REFERENCE", 207)])
    words += _row_words(152, 9, [("01/08/26", 60), ("UNPOSTED ITEM", 160), ("15.00", 420)])
    words += _row_words(161, 9, [("VOID DETAIL", 160)])
    page = PageText(1, "Activity Period: Jan 1 - Jan 31, 2026", tuple(words), 50)
    doc = ExtractedDoc("x", 1, (page,), True)

    selected = registry.select(doc)
    assert selected.id == "layout_i_credit"
    (txn,) = selected.parse(doc).transactions
    assert (txn.transaction_date, txn.posted_date) == (date(2026, 1, 5), date(2026, 1, 6))
    assert (txn.amount_minor, txn.description, txn.issuer_category) == (
        -37,
        "SAMPLE REFUND 01/07/26 REFERENCE",
        "45.00 Tier",
    )


def test_i_reads_a_post_date_to_the_right_of_its_left_aligned_header() -> None:
    words = _row_words(
        100,
        9,
        [
            ("Trans. Date", 40),
            ("Post Date", 110),
            ("Description", 230),
            ("Amount", 370),
            ("Category", 450),
        ],
    )
    words += _row_words(
        125,
        9,
        [("01/05/26", 40), ("01/06/26", 172), ("SAMPLE SHOP", 230), ("4.50", 370), ("Retail", 450)],
    )
    page = PageText(1, "Activity Period: Jan 1 - Jan 31, 2026", tuple(words), 50)
    doc = ExtractedDoc("x", 1, (page,), True)

    selected = registry.select(doc)
    assert selected.id == "layout_i_credit"
    (txn,) = selected.parse(doc).transactions
    assert (txn.transaction_date, txn.posted_date, txn.description) == (
        date(2026, 1, 5),
        date(2026, 1, 6),
        "SAMPLE SHOP",
    )


def test_single_date_table_keeps_a_date_shaped_reference_in_the_description() -> None:
    words = _row_words(100, 9, [("Date", 40), ("Description", 210), ("Amount", 380)])
    words += _row_words(
        125, 9, [("01/05/26", 40), ("01/06/26", 120), ("SAMPLE SHOP", 170), ("4.50", 380)]
    )
    page = PageText(1, "Activity Period: Jan 1 - Jan 31, 2026", tuple(words), 50)
    doc = ExtractedDoc("x", 1, (page,), True)

    (txn,) = build_statement(doc, scan_document(doc), parser_id="test").transactions
    assert (txn.posted_date, txn.transaction_date, txn.description) == (
        date(2026, 1, 5),
        None,
        "01/06/26 SAMPLE SHOP",
    )


def test_header_scan_accepts_zero_cells_in_debit_credit_columns() -> None:
    words = _row_words(
        100,
        9,
        [
            ("Date", 40),
            ("Description", 100),
            ("Debit", 250),
            ("Credit", 340),
        ],
    )
    words += _row_words(
        125, 9, [("01/05/26", 40), ("SAMPLE REFUND", 100), ("0.00", 250), ("12.34", 340)]
    )
    words += _row_words(
        145, 9, [("01/06/26", 40), ("NO ACTIVITY", 100), ("0.00", 250), ("0.00", 340)]
    )
    words += _row_words(
        165, 9, [("01/07/26", 40), ("SAMPLE SHOP", 100), ("3.21", 250), ("0.00", 340)]
    )
    page = PageText(1, "Activity Period: Jan 1 - Jan 31, 2026", tuple(words), 50)
    doc = ExtractedDoc("x", 1, (page,), True)
    parsed = build_statement(doc, scan_document(doc), parser_id="test")
    assert [txn.amount_minor for txn in parsed.transactions] == [-1234, 321]

    words[-1] = _w("4.32", 340, 360, top=165)
    with pytest.raises(ParserError, match="both the debit and credit"):
        scan_document(ExtractedDoc("x", 1, (PageText(1, page.text, tuple(words), 50),), True))


@pytest.mark.parametrize(
    "marker",
    [
        "Continued on next page...",
        "Continued on the next page\u2026",
        "CONTINUED FROM PREVIOUS PAGE",
    ],
)
def test_page_navigation_does_not_extend_descriptions(marker: str) -> None:
    words = _row_words(100, 9, [("Date", 40), ("Description", 100), ("Amount", 330)])
    words += _row_words(115, 9, [("01/05", 40), ("SAMPLE", 100), ("4.50", 330)])
    words += _row_words(124, 9, [(marker, 100)])
    second = _row_words(25, 9, [("01/06", 40), ("CONTINUED BOOKS", 100), ("5.50", 330)])
    pages = (PageText(1, "", tuple(words), 50), PageText(2, "", tuple(second), 50))
    scan = scan_document(ExtractedDoc("x", 2, pages, True))
    assert [r.description for r in scan.rows] == ["SAMPLE", "CONTINUED BOOKS"]
