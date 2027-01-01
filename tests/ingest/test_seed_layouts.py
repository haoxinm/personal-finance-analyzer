"""Tests for the seed layouts `layout_e_credit` ... `layout_i_credit` (and the shared engine).

Every fixture is synthetic (`tests/fixtures/gen/layout_[e-i].py`); each is parsed and compared with
the golden written next to its PDF.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pdfplumber
import pytest

from personal_finance_analyzer.core.errors import ParserError
from personal_finance_analyzer.core.types import ExtractedDoc, PageText, RawTransaction, Word
from personal_finance_analyzer.ingest.parsers import (
    layout_e_credit,
    layout_f_credit,
    layout_g_credit,
    layout_h_credit,
    layout_i_credit,
)
from personal_finance_analyzer.ingest.parsers.generic_table import generic_table
from tests.fixtures.gen import layout_e, layout_f, layout_g, layout_h, layout_i

_FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "generated"

_LAYOUTS: dict[str, tuple[Any, Any]] = {
    "layout_e_credit": (layout_e_credit.parser, layout_e.builder),
    "layout_f_credit": (layout_f_credit.parser, layout_f.builder),
    "layout_g_credit": (layout_g_credit.parser, layout_g.builder),
    "layout_h_credit": (layout_h_credit.parser, layout_h.builder),
    "layout_i_credit": (layout_i_credit.parser, layout_i.builder),
}
_GOLDEN_VARIANTS = ("normal", "multiline", "fx", "refund_and_payment", "no_summary")
_CASES = [(lid, v) for lid in _LAYOUTS for v in _GOLDEN_VARIANTS]


def _extract(path: Path) -> ExtractedDoc:
    pages = []
    with pdfplumber.open(path) as pdf:
        for i, page in enumerate(pdf.pages, start=1):
            words = tuple(
                Word(text=w["text"], x0=w["x0"], x1=w["x1"], top=w["top"], bottom=w["bottom"])
                for w in page.extract_words()
            )
            text = page.extract_text() or ""
            pages.append(PageText(page_number=i, text=text, words=words, char_count=len(text)))
    return ExtractedDoc(
        file_sha256="test-sha", page_count=len(pages), pages=tuple(pages), has_text_layer=True
    )


def _doc(layout_id: str, variant: str) -> ExtractedDoc:
    return _extract(_FIXTURES / layout_id / f"{layout_id}_{variant}.pdf")


def _golden(layout_id: str, variant: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads(
        (_FIXTURES / layout_id / f"{layout_id}_{variant}.json").read_text()
    )
    return data


def _txn(t: RawTransaction) -> dict[str, Any]:
    return {
        "posted_date": t.posted_date.isoformat(),
        "transaction_date": t.transaction_date.isoformat() if t.transaction_date else None,
        "description": t.description,
        "amount_minor": t.amount_minor,
        "currency": t.currency,
        "kind_hint": t.kind_hint,
        "section": t.section,
        "fx_amount_minor": t.fx_amount_minor,
        "fx_currency": t.fx_currency,
        "fx_rate": t.fx_rate,
        "issuer_category": t.issuer_category,
    }


@pytest.mark.parametrize(("layout_id", "variant"), _CASES)
def test_golden_match(layout_id: str, variant: str) -> None:
    parser, _ = _LAYOUTS[layout_id]
    parsed = parser.parse(_doc(layout_id, variant))
    golden = _golden(layout_id, variant)
    assert [_txn(t) for t in parsed.transactions] == golden["transactions"]
    assert [list(t) for t in parsed.section_totals] == golden["section_totals"]
    assert (parsed.period_start.isoformat() if parsed.period_start else None) == golden[
        "period_start"
    ]
    assert (parsed.period_end.isoformat() if parsed.period_end else None) == golden["period_end"]
    assert parsed.account_hint.mask == golden["mask"]
    assert parsed.account_hint.account_type == "credit"


@pytest.mark.parametrize(("layout_id", "variant"), _CASES)
def test_reconciles_without_warnings(layout_id: str, variant: str) -> None:
    parser, _ = _LAYOUTS[layout_id]
    parsed = parser.parse(_doc(layout_id, variant))
    mismatches = [w for w in parsed.warnings if "mismatch" in w]
    assert mismatches == []


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_section_totals_equal_section_row_sums(layout_id: str) -> None:
    parser, _ = _LAYOUTS[layout_id]
    parsed = parser.parse(_doc(layout_id, "normal"))
    for section, total in parsed.section_totals:
        rows = sum(t.amount_minor for t in parsed.transactions if t.section == section)
        assert rows == total


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_sign_of_purchase_refund_payment(layout_id: str) -> None:
    """I5, per kind: a purchase is positive; a refund and a payment are negative."""
    parser, _ = _LAYOUTS[layout_id]
    txns = parser.parse(_doc(layout_id, "refund_and_payment")).transactions
    purchase = next(t for t in txns if t.amount_minor > 0)
    refund = next(t for t in txns if "REFUND" in t.description)
    assert purchase.amount_minor > 0
    assert refund.amount_minor < 0
    if layout_id != "layout_e_credit":
        payment = next(
            t
            for t in txns
            if any(w in t.description for w in ("PAYMENT", "AUTOPAY", "DIRECTPAY"))
            and "ONLINE PAYMENT SAMPLE" not in t.description
        )
        assert payment.amount_minor < 0


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_multiline_description_merges_with_single_space(layout_id: str) -> None:
    parser, _ = _LAYOUTS[layout_id]
    golden = _golden(layout_id, "multiline")
    merged = [
        t
        for t in parser.parse(_doc(layout_id, "multiline")).transactions
        if "SECOND LINE" in t.description
    ]
    assert len(merged) == 1
    assert "  " not in merged[0].description
    assert merged[0].description in [t["description"] for t in golden["transactions"]]


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_fx_line_populates_fx_fields(layout_id: str) -> None:
    parser, _ = _LAYOUTS[layout_id]
    txn = next(t for t in parser.parse(_doc(layout_id, "fx")).transactions if t.fx_currency)
    assert (txn.fx_amount_minor, txn.fx_currency, txn.fx_rate) == (4000, "EUR", 1.125)


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_malformed_raises_parser_error(layout_id: str) -> None:
    parser, _ = _LAYOUTS[layout_id]
    with pytest.raises(ParserError):
        parser.parse(_doc(layout_id, "malformed"))


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_detect_empty_doc_is_zero(layout_id: str) -> None:
    parser, _ = _LAYOUTS[layout_id]
    empty = ExtractedDoc(file_sha256="x", page_count=0, pages=(), has_text_layer=False)
    assert parser.detect(empty) == 0.0


@pytest.mark.parametrize("layout_id", list(_LAYOUTS))
def test_committed_fixtures_match_fresh_regeneration(layout_id: str, tmp_path: Path) -> None:
    _, builder = _LAYOUTS[layout_id]
    for variant in builder.variants:
        name = f"{layout_id}_{variant}"
        golden = builder.build(tmp_path, variant=variant, seed=0)
        assert (_FIXTURES / layout_id / f"{name}.pdf").read_bytes() == (
            tmp_path / f"{name}.pdf"
        ).read_bytes(), f"{name}.pdf is stale — regenerate committed fixtures"
        assert json.loads((_FIXTURES / layout_id / f"{name}.json").read_text()) == json.loads(
            json.dumps(golden, default=str)
        )


# --------------------------------------------------------------------------------------------
# Layout-specific behaviour
# --------------------------------------------------------------------------------------------


def test_f_sidebar_tokens_never_become_rows_or_amounts() -> None:
    parsed = layout_f_credit.parser.parse(_doc("layout_f_credit", "normal"))
    assert len(parsed.transactions) == 3
    assert all(abs(t.amount_minor) not in (1441, 122) for t in parsed.transactions)


def test_f_payment_with_only_a_post_date() -> None:
    parsed = layout_f_credit.parser.parse(_doc("layout_f_credit", "normal"))
    payment = parsed.transactions[0]
    assert payment.transaction_date is None
    assert payment.posted_date.isoformat() == "2026-01-10"
    # December purchases on a statement closing in January roll back a year.
    assert parsed.transactions[1].posted_date.isoformat() == "2025-12-19"
    assert any("year-to-date" in w for w in parsed.warnings)


def test_g_empty_sections_do_not_raise_and_month_names_resolve() -> None:
    parsed = layout_g_credit.parser.parse(_doc("layout_g_credit", "normal"))
    assert parsed.transactions[0].posted_date.isoformat() == "2025-12-21"
    assert parsed.transactions[-1].posted_date.isoformat() == "2026-01-15"
    assert [t.section for t in parsed.transactions].count("Payments, Credits and Adjustments") == 0


def test_h_ocr_spacing_is_repaired() -> None:
    clean = layout_h_credit.parser.parse(_doc("layout_h_credit", "normal"))
    ocr = layout_h_credit.parser.parse(_doc("layout_h_credit", "ocr_spacing"))
    assert [_txn(t) for t in ocr.transactions] == [_txn(t) for t in clean.transactions]


def test_h_period_derived_from_statement_date_and_cycle_length() -> None:
    parsed = layout_h_credit.parser.parse(_doc("layout_h_credit", "normal"))
    assert (parsed.period_start.isoformat(), parsed.period_end.isoformat()) == (  # type: ignore[union-attr]
        "2026-07-15",
        "2026-08-14",
    )


def test_i_category_captured_and_not_in_description() -> None:
    parsed = layout_i_credit.parser.parse(_doc("layout_i_credit", "normal"))
    assert {t.issuer_category for t in parsed.transactions} == {"Services"}
    assert all("Services" not in t.description for t in parsed.transactions)


def test_e_reference_and_account_never_leak_into_description() -> None:
    parsed = layout_e_credit.parser.parse(_doc("layout_e_credit", "normal"))
    for t in parsed.transactions:
        assert "2642" not in t.description
        assert not any(tok.isdigit() and len(tok) == 4 for tok in t.description.split())
    assert parsed.account_hint.mask == "2642"


def test_e_omits_the_zero_interest_row_but_keeps_the_section_total() -> None:
    parsed = layout_e_credit.parser.parse(_doc("layout_e_credit", "normal"))
    assert not any(t.kind_hint == "interest" for t in parsed.transactions)
    assert ("Interest Charged", 0) in parsed.section_totals


@pytest.mark.parametrize(
    ("layout_id", "expected"),
    [
        (
            "layout_h_credit",
            [
                "AUTOMATIC PAYMENT THANK YOU",
                "FIXTURE DELIVERY STORE A 555-0100 CA",
                "FIXTURE DELIVERY STORE B 555-0100 CA",
                "FIXTURE DELIVERY STORE C 555-0100 CA",
            ],
        ),
        (
            "layout_f_credit",
            ["AUTOPAY AUTO-PMT", "FIXTURE GAS 1097 SPRINGFIELD", "SAMPLE OUTLET 55 SHELBYVILLE"],
        ),
    ],
)
def test_centered_description_header_keeps_full_descriptions(
    layout_id: str, expected: list[str]
) -> None:
    """The description header label is centred, so row text starts left of the label's x0; the
    description band is bounded by the neighbouring columns, not by the label."""
    parser, _ = _LAYOUTS[layout_id]
    doc = _doc(layout_id, "centered_header")
    parsed = parser.parse(doc)
    assert [t.description for t in parsed.transactions] == expected
    assert [_txn(t) for t in parsed.transactions] == _golden(layout_id, "centered_header")[
        "transactions"
    ]
    generic = generic_table.parse(doc)
    assert [t.description for t in generic.transactions] == expected


# --------------------------------------------------------------------------------------------
# Layout I: geometry of a real printed statement (stacked header, tight columns, `$ -12.12`)
# --------------------------------------------------------------------------------------------


def test_i_detects_stacked_header_with_tight_columns() -> None:
    for variant in ("normal", "refund_and_payment"):
        assert layout_i_credit.parser.detect(_doc("layout_i_credit", variant)) >= 0.8


def test_i_negative_amount_with_sign_after_the_dollar_sign() -> None:
    txns = layout_i_credit.parser.parse(_doc("layout_i_credit", "refund_and_payment")).transactions
    payment = next(t for t in txns if t.description.startswith("DIRECTPAY"))
    assert payment.amount_minor == -50000
    assert payment.posted_date.isoformat() == "2026-10-12"


def test_i_category_wider_than_its_label_is_kept_whole() -> None:
    txns = layout_i_credit.parser.parse(_doc("layout_i_credit", "refund_and_payment")).transactions
    payment = next(t for t in txns if t.description.startswith("DIRECTPAY"))
    assert payment.issuer_category == "Payments and Credits"


def test_i_pointer_line_is_not_part_of_the_description() -> None:
    txns = layout_i_credit.parser.parse(_doc("layout_i_credit", "refund_and_payment")).transactions
    assert [t.description for t in txns if "SEE DETAILS" in t.description] == []


def test_i_fine_print_after_the_table_is_not_a_row() -> None:
    parsed = layout_i_credit.parser.parse(_doc("layout_i_credit", "normal"))
    assert len(parsed.transactions) == 4
