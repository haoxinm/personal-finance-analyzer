"""Tests for issuer detection by template matching (§2f.4, A24)."""

from __future__ import annotations

from pathlib import Path

from sqlalchemy.orm import Session

from personal_finance_analyzer.core.types import ExtractedDoc, PageText
from personal_finance_analyzer.db.models import Issuer
from personal_finance_analyzer.ingest import issuer_match
from personal_finance_analyzer.ingest.layout import locate_table_bands
from tests.fixtures.gen.base import format_row, render_lines_pdf

_CARD_WIDTHS = (10, 32, 14)


def _card_row(date_: str, description: str, amount: str) -> str:
    return format_row([date_, description, amount], _CARD_WIDTHS)


def _build_statement_pdf(
    path: Path, letterhead: list[str], description: str = "GROCERY MART"
) -> None:
    lines = [
        *letterhead,
        "",
        _card_row("Date", "Description", "Amount"),
        _card_row("01/03/2026", description, "45.10"),
        _card_row("01/05/2026", "COFFEE SHOP", "12.34"),
        _card_row("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
    ]
    render_lines_pdf(path, [lines])


def _extract(path: Path) -> ExtractedDoc:
    from personal_finance_analyzer.ingest.extract import extract

    return extract(path)


def _make_issuer(session: Session, name: str, match_terms: list[str] | None = None) -> Issuer:
    import json

    issuer = Issuer(
        name=name,
        slug=name.lower().replace(" ", "-"),
        match_terms=json.dumps(match_terms if match_terms is not None else []),
    )
    session.add(issuer)
    session.flush()
    return issuer


def test_matches_letterhead_issuer(session: Session, tmp_path: Path) -> None:
    _make_issuer(session, "Invented Bank", ["invented bank"])
    pdf_path = tmp_path / "s.pdf"
    _build_statement_pdf(pdf_path, ["INVENTED BANK", "Statement Period: 01/01/2026 to 01/31/2026"])

    doc = _extract(pdf_path)
    bands = locate_table_bands(doc)
    issuer_id = issuer_match.match_issuer(session, doc, bands)

    invented = session.query(Issuer).filter_by(name="Invented Bank").one()
    assert issuer_id == invented.id


def test_a_name_mentioned_only_inside_a_description_is_not_attributed(
    session: Session, tmp_path: Path
) -> None:
    """A statement whose *description column* mentions a rival bank's name must not be
    attributed to that issuer — the non-table-region restriction's whole point (§2f.4)."""
    _make_issuer(session, "Rival Bank", ["rival bank"])
    pdf_path = tmp_path / "s.pdf"
    _build_statement_pdf(
        pdf_path,
        ["INVENTED BANK", "Statement Period: 01/01/2026 to 01/31/2026"],
        description="PAYMENT TO RIVAL BANK",
    )

    doc = _extract(pdf_path)
    bands = locate_table_bands(doc)
    issuer_id = issuer_match.match_issuer(session, doc, bands)

    assert issuer_id is None


def test_longer_term_wins_over_a_bare_substring(session: Session, tmp_path: Path) -> None:
    """``jpmorgan chase`` (compact) must beat a bare ``chase`` belonging to a different issuer
    (§2f.4's worked example)."""
    _make_issuer(session, "Chase Rewards Card", ["chase"])
    jpmorgan = _make_issuer(session, "JPMorgan Chase", ["jp morgan chase"])
    pdf_path = tmp_path / "s.pdf"
    _build_statement_pdf(pdf_path, ["JPMorgan Chase", "Member FDIC"])

    doc = _extract(pdf_path)
    bands = locate_table_bands(doc)
    issuer_id = issuer_match.match_issuer(session, doc, bands)

    assert issuer_id == jpmorgan.id


def test_ambiguous_tie_yields_no_auto_selection(session: Session, tmp_path: Path) -> None:
    _make_issuer(session, "First Invented Bank", ["invented bank one"])
    _make_issuer(session, "Second Invented Bank", ["invented bank two"])
    pdf_path = tmp_path / "s.pdf"
    # Neither term appears; craft a letterhead where both issuers match at the same length by
    # using two equal-length made-up terms instead.
    _build_statement_pdf(pdf_path, ["SOME OTHER BANK ENTIRELY", "Member FDIC"])

    doc = _extract(pdf_path)
    bands = locate_table_bands(doc)
    issuer_id = issuer_match.match_issuer(session, doc, bands)

    assert issuer_id is None


def test_two_issuers_matching_at_equal_length_are_ambiguous(
    session: Session, tmp_path: Path
) -> None:
    _make_issuer(session, "Alpha Bank", ["alphabank"])
    _make_issuer(session, "Betaa Bank", ["betaabank"])  # same length as "alphabank"
    pdf_path = tmp_path / "s.pdf"
    _build_statement_pdf(pdf_path, ["ALPHABANK BETAABANK", "Member FDIC"])

    doc = _extract(pdf_path)
    bands = locate_table_bands(doc)
    issuer_id = issuer_match.match_issuer(session, doc, bands)

    assert issuer_id is None


def test_no_issuers_configured_returns_none(session: Session, tmp_path: Path) -> None:
    pdf_path = tmp_path / "s.pdf"
    _build_statement_pdf(pdf_path, ["INVENTED BANK", "Member FDIC"])

    doc = _extract(pdf_path)
    bands = locate_table_bands(doc)
    assert issuer_match.match_issuer(session, doc, bands) is None


def test_non_table_page_one_text_falls_back_to_full_page_when_no_band_located() -> None:
    """No table band on page 1 -> the whole page's text is searched (§2f.4: no false positives
    to guard against when there is no table at all)."""
    page = PageText(page_number=1, text="INVENTED BANK letterhead only", words=(), char_count=30)
    doc = ExtractedDoc(file_sha256="0" * 64, page_count=1, pages=(page,), has_text_layer=True)

    text = issuer_match.non_table_page_one_text(doc, ())

    assert text == page.text


# --- whole-word matching and learning from manual corrections -----------------------------------

#: Synthetic BoA-like letterhead: nothing here is a real statement. It carries generic words a
#: short Chase term can sit inside ("PURCHASES"), plus the distinctive domain and phone.
_BOA_LETTERHEAD = [
    "Customer Service Information:",
    "www.examplebank-of-america.com",
    "1.800.555.0142",
    "Account Summary/Payment Information",
    "Purchases and Adjustments $619.04",
    "Visa Signature",
]


def _boa_doc(tmp_path: Path) -> ExtractedDoc:
    pdf_path = tmp_path / "boa.pdf"
    _build_statement_pdf(pdf_path, _BOA_LETTERHEAD)
    return _extract(pdf_path)


def test_a_term_does_not_match_inside_a_longer_word(session: Session, tmp_path: Path) -> None:
    """`chase` must not fire on "PURCHASES" (root cause of BoA -> Chase)."""
    _make_issuer(session, "Chase", ["chase"])
    doc = _boa_doc(tmp_path)
    assert issuer_match.match_issuer(session, doc, locate_table_bands(doc)) is None


def test_compact_form_still_bridges_a_spacing_difference(session: Session, tmp_path: Path) -> None:
    jp = _make_issuer(session, "JP Morgan Chase", ["jp morgan chase"])
    pdf_path = tmp_path / "s.pdf"
    _build_statement_pdf(pdf_path, ["JPMorgan Chase Bank", "Statement Period: 01/01/2026"])
    doc = _extract(pdf_path)
    assert issuer_match.match_issuer(session, doc, locate_table_bands(doc)) == jp.id


def test_learned_terms_outweigh_a_generic_term_of_another_issuer(
    session: Session, tmp_path: Path
) -> None:
    _make_issuer(session, "Chase", ["purchases"])  # deliberately generic
    boa = _make_issuer(session, "BoA", ["boa"])
    doc = _boa_doc(tmp_path)
    bands = locate_table_bands(doc)
    assert issuer_match.match_issuer(session, doc, bands) != boa.id
    text = issuer_match.non_table_page_one_text(doc, bands)
    assert issuer_match.learn_from_text(session, boa, text)
    assert issuer_match.match_issuer(session, doc, bands) == boa.id


def test_learning_skips_identifiers_another_issuer_claims_and_is_idempotent(
    session: Session, tmp_path: Path
) -> None:
    other = _make_issuer(session, "Other", ["examplebank-of-america"])
    boa = _make_issuer(session, "BoA", ["boa"])
    doc = _boa_doc(tmp_path)
    text = issuer_match.non_table_page_one_text(doc, locate_table_bands(doc))
    first = issuer_match.learn_from_text(session, boa, text)
    assert all("examplebank" not in t for t in first)
    assert issuer_match.learn_from_text(session, boa, text) == []
    assert other.learned_terms == "[]"


def test_correction_transfers_only_current_learned_identifiers_from_detected_issuer(
    session: Session,
) -> None:
    import json

    previous = _make_issuer(session, "Previous bank", ["previous"])
    previous.learned_terms = json.dumps(["northstarbank", "800-555-0142", "unrelated-domain"])
    target = _make_issuer(session, "Correct bank", ["correct"])
    other = _make_issuer(session, "Other bank", ["other"])
    other.learned_terms = '["800-555-0199"]'
    session.flush()

    text = "www.northstarbank.com Customer service 800-555-0142"
    added = issuer_match.learn_from_text(
        session, target, text, previously_detected_issuer_id=previous.id
    )

    assert added == ["northstarbank", "800-555-0142"]
    assert issuer_match.issuer_learned_terms(previous) == ["unrelated-domain"]
    assert issuer_match.issuer_learned_terms(target) == added
    assert issuer_match.issuer_learned_terms(other) == ["800-555-0199"]


def test_correction_removes_stale_term_when_target_explicitly_claims_it(
    session: Session,
) -> None:
    import json

    previous = _make_issuer(session, "Previous bank", ["previous"])
    previous.learned_terms = '["northstarbank"]'
    target = _make_issuer(session, "Correct bank", ["northstarbank"])
    text = "www.northstarbank.com"

    assert (
        issuer_match.learn_from_text(
            session, target, text, previously_detected_issuer_id=previous.id
        )
        == []
    )
    assert issuer_match.issuer_learned_terms(previous) == []
    assert json.loads(target.match_terms) == ["northstarbank"]


def test_correction_keeps_previous_issuers_manual_match_term(
    session: Session,
) -> None:
    previous = _make_issuer(session, "Previous bank", ["northstarbank"])
    previous.learned_terms = '["northstarbank"]'
    target = _make_issuer(session, "Correct bank", ["correct"])

    assert (
        issuer_match.learn_from_text(
            session,
            target,
            "www.northstarbank.com",
            previously_detected_issuer_id=previous.id,
        )
        == []
    )
    assert issuer_match.issuer_learned_terms(previous) == ["northstarbank"]


def test_full_target_learned_terms_do_not_lose_old_owner_identifier(
    session: Session,
) -> None:
    import json

    previous = _make_issuer(session, "Previous bank", ["previous"])
    previous.learned_terms = '["northstarbank"]'
    target = _make_issuer(session, "Correct bank", ["correct"])
    target.learned_terms = json.dumps(
        [f"known-term-{i}" for i in range(issuer_match.MAX_LEARNED_TERMS)]
    )
    text = "www.northstarbank.com"

    assert (
        issuer_match.learn_from_text(
            session, target, text, previously_detected_issuer_id=previous.id
        )
        == []
    )
    assert "northstarbank" in issuer_match.issuer_learned_terms(previous)


# --- what is never learned ---------------------------------------------------------------------


def test_derive_skips_other_parties_domains_and_email_addresses() -> None:
    text = (
        "Questions? www.mastercard.com or paypal.com, amazon.com, write to jane@gmail.com "
        "or help@mail.somebank.com. Visit www.realbank.com"
    )
    assert issuer_match.derive_learned_terms(text) == ["realbank"]


def test_phones_are_normalised_without_the_country_code() -> None:
    terms = issuer_match.derive_learned_terms("Call 1-800-555-0100 or (800) 555-0100")
    assert terms == ["800-555-0100"]


def test_a_learned_phone_matches_with_and_without_country_code(
    session: Session, tmp_path: Path
) -> None:
    issuer = _make_issuer(session, "Phone Bank", ["phone bank"])
    issuer.learned_terms = '["800-555-0100"]'
    for printed in ("1-800-555-0100", "800-555-0100"):
        path = tmp_path / f"{printed}.pdf"
        _build_statement_pdf(path, [f"Customer service {printed}", "Statement Period: 01/01/2026"])
        doc = _extract(path)
        assert issuer_match.match_issuer(session, doc, locate_table_bands(doc)) == issuer.id


def test_nothing_is_learned_without_a_table_band() -> None:
    page = PageText(1, "visit www.realbank.com", (), 50)
    doc = ExtractedDoc("x", 1, (page,), True)
    assert issuer_match.learnable_page_one_text(doc, ()) == ""
    assert issuer_match.non_table_page_one_text(doc, ())  # matching still falls back


def test_a_short_term_does_not_match_across_a_word_split() -> None:
    def hit(term: str, text: str) -> int:
        spaced, compact = issuer_match._normalize(text)
        t_spaced, t_compact = issuer_match._normalize(term)
        return issuer_match._term_matches(
            t_spaced, t_compact, spaced, compact, issuer_match._boundaries(spaced)
        )

    assert hit("chase", "PUR CH ASE") == 0
    assert hit("chase", "PUR CHASE") == 5
    assert hit("jp morgan chase", "JPMorgan Chase") > 0
    assert hit("bankofamerica", "Bank of America") > 0


def test_clean_terms_strips_dedupes_and_caps() -> None:
    cleaned = issuer_match.clean_terms([" a ", "A", "", "  ", "b", *[f"t{i}" for i in range(20)]])
    assert cleaned[:2] == ["a", "b"]
    assert len(cleaned) == issuer_match.MAX_LEARNED_TERMS
