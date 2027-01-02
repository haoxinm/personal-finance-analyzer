"""Tests for the ingest pipeline (§3.12a, P2-A): the two-phase import, dedupe (§3.5),
reconciliation (A25), drift (A18), account resolution (D4), and transfer pairing (I11, A26).

Every PDF this file needs is built at test time with `tests.fixtures.gen.base`'s shared
`reportlab` helpers, into `tmp_path` — never written into the repository tree.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy.orm import Session

from personal_finance_analyzer.api.services import crud
from personal_finance_analyzer.core.errors import UnsupportedLayoutError
from personal_finance_analyzer.db.models import Account, Issuer, Statement, Transaction, User
from personal_finance_analyzer.ingest import pipeline
from tests.fixtures.gen.base import format_row, render_lines_pdf

_CARD_WIDTHS = (10, 32, 14)
_BANK_WIDTHS = (10, 26, 10, 10, 12)


def _card_row(date_: str, description: str, amount: str) -> str:
    return format_row([date_, description, amount], _CARD_WIDTHS)


def _bank_row(date_: str, description: str, debit: str, credit: str, balance: str) -> str:
    return format_row([date_, description, debit, credit, balance], _BANK_WIDTHS)


def _build_card_pdf(
    path: Path,
    rows: list[tuple[str, str, str]],
    *,
    opening: str = "0.00",
    closing: str,
    period: str = "Statement Period: 01/01/2026 to 01/31/2026",
) -> None:
    lines = [
        f"Previous Balance: ${opening}",
        f"New Balance: ${closing}",
        period,
        "",
        _card_row("Date", "Description", "Amount"),
        *(_card_row(d, desc, amt) for d, desc, amt in rows),
    ]
    render_lines_pdf(path, [lines])


def _build_bank_pdf(
    path: Path,
    rows: list[tuple[str, str, str, str, str]],
    *,
    opening: str,
    closing: str,
    period: str = "Statement Period: 01/01/2026 through 01/31/2026",
) -> None:
    lines = [
        f"Beginning Balance: ${opening}",
        f"Ending Balance: ${closing}",
        period,
        "",
        _bank_row("Date", "Description", "Withdrawals", "Deposits", "Balance"),
        *(_bank_row(d, desc, debit, credit, bal) for d, desc, debit, credit, bal in rows),
    ]
    render_lines_pdf(path, [lines])


def _build_no_text_layer_pdf(path: Path) -> None:
    from reportlab.pdfgen import canvas

    path.parent.mkdir(parents=True, exist_ok=True)
    c = canvas.Canvas(str(path), invariant=1)
    c.setFillGray(0.6)
    c.rect(50, 500, 400, 200, fill=1, stroke=0)
    c.showPage()
    c.save()


def _make_user(session: Session, name: str = "alice") -> User:
    user = User(name=name)
    session.add(user)
    session.flush()
    return user


def _make_issuer(session: Session, name: str) -> Issuer:
    issuer = Issuer(name=name, slug=name.lower().replace(" ", "-"))
    session.add(issuer)
    session.flush()
    return issuer


def _propose_and_confirm(
    session: Session, pdf_path: Path, *, user_id: int, issuer_id: int, original_name: str = "s.pdf"
) -> tuple[pipeline.ImportProposal, pipeline.ImportResult]:
    proposal = pipeline.propose_import(
        session, pdf_path, user_id=user_id, original_name=original_name
    )
    result = pipeline.confirm_import(
        session,
        proposal.statement_id,
        issuer_id=issuer_id,
        parser_id=proposal.parser_id,
        layout_spec_id=proposal.layout_spec_id,
        remember=True,
    )
    return proposal, result


# --------------------------------------------------------------------------------------------
# Phase 1: no text layer, idempotency
# --------------------------------------------------------------------------------------------


def test_no_text_layer_produces_one_statement_and_zero_transactions(
    session: Session, tmp_path: Path
) -> None:
    pdf_path = tmp_path / "scan.pdf"
    _build_no_text_layer_pdf(pdf_path)
    user = _make_user(session)

    proposal = pipeline.propose_import(session, pdf_path, user_id=user.id, original_name="scan.pdf")

    assert proposal.status == "no_text_layer"
    assert proposal.confident is False
    from personal_finance_analyzer.db.models import Statement

    statements = session.query(Statement).all()
    assert len(statements) == 1
    assert statements[0].status == "no_text_layer"
    assert statements[0].error_detail == pipeline.NO_TEXT_LAYER_MESSAGE
    assert session.query(Transaction).count() == 0


@pytest.mark.parametrize("selected_pages", [None, [2]])
@pytest.mark.parametrize("parser_id", ["auto", "layout_i_credit"])
@pytest.mark.parametrize("stacked", [False, True])
def test_import_section_headers_with_different_table_widths(
    session: Session,
    tmp_path: Path,
    parser_id: str,
    selected_pages: list[int] | None,
    stacked: bool,
) -> None:
    pdf_path = tmp_path / "card.pdf"
    period = "Statement Period: 02/01/2031 through 02/28/2031"
    header_start = ["TRANS."] if stacked else []
    date_label = "DATE" if stacked else "TRANS. DATE"
    render_lines_pdf(
        pdf_path,
        [
            ["Account overview", period, "Previous Balance: $40.00", "New Balance: $38.75"],
            [
                period,
                "Account ending in 9642",
                "",
                *header_start,
                format_row([date_label, "PAYMENTS AND CREDITS", "AMOUNT"], (14, 30, 10)),
                format_row(["02/03", "SAMPLE PAYMENT", "-20.00"], (14, 30, 10)),
                format_row(["02/04", "PAYMENT REVERSAL", "5.00"], (14, 30, 10)),
                "",
                *header_start,
                format_row(
                    [date_label, "PURCHASES", "MERCHANTCATEGORY", "AMOUNT"], (14, 30, 22, 10)
                ),
                format_row(["02/05", "COMMUNITY THEATER", "Tickets", "13.75"], (14, 30, 32, 10)),
                format_row(["", "MATINEE RESERVATION", ""], (14, 30, 22)),
                format_row(["", "FX 12.50 EUR RATE 1.1000", ""], (14, 30, 22)),
            ],
        ],
        font_size=8,
        line_height=11,
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Sample Card")
    proposal = pipeline.propose_import(session, pdf_path, user_id=user.id, original_name="card.pdf")
    assert proposal.parser_id == "layout_c_credit"

    result = pipeline.confirm_import(
        session,
        proposal.statement_id,
        issuer_id=issuer.id,
        parser_id=parser_id,
        layout_spec_id=None,
        remember=False,
        pages=selected_pages,
    )
    assert result.inserted == result.parsed_count == 3
    statement = session.get(Statement, proposal.statement_id)
    assert statement is not None
    assert statement.parser_id == ("layout_c_credit" if parser_id == "auto" else parser_id)
    transactions = session.query(Transaction).order_by(Transaction.posted_date).all()
    assert [(t.description_clean, t.amount_minor, t.issuer_category) for t in transactions] == [
        ("SAMPLE PAYMENT", -2000, None),
        ("PAYMENT REVERSAL", 500, None),
        ("COMMUNITY THEATER MATINEE RESERVATION", 1375, "Tickets"),
    ]
    purchase = transactions[-1]
    assert purchase.fx_amount_minor == 1250
    assert purchase.fx_currency == "EUR"
    assert purchase.fx_rate == pytest.approx(1.1)


def test_importing_same_file_twice_is_a_noop(session: Session, tmp_path: Path) -> None:
    pdf_path = tmp_path / "statement.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Invented Card Co")

    _proposal1, result1 = _propose_and_confirm(
        session, pdf_path, user_id=user.id, issuer_id=issuer.id
    )
    assert result1.inserted == 3

    proposal2 = pipeline.propose_import(
        session, pdf_path, user_id=user.id, original_name="statement.pdf"
    )
    assert proposal2.status == "duplicate"
    assert proposal2.statement_id == _proposal1.statement_id

    result2 = pipeline.confirm_import(
        session,
        proposal2.statement_id,
        issuer_id=issuer.id,
        parser_id=proposal2.parser_id,
        layout_spec_id=proposal2.layout_spec_id,
        remember=True,
    )
    assert result2.inserted == 0
    assert result2.transaction_ids == ()

    from personal_finance_analyzer.db.models import Statement

    assert session.query(Statement).count() == 1
    assert session.query(Transaction).count() == 3


def test_confirm_import_works_from_a_fresh_process(home: Path, tmp_path: Path) -> None:
    """`propose_import` and `confirm_import` must not depend on anything only the process that
    called `propose_import` remembers: the CLI's non-interactive `import` (A33) can print a
    confirm command that runs later, in a different process invocation, and the server can
    restart in between either way. This uses two independent engines/sessions bound to the same
    on-disk database — as close to "a different process" as an in-process test can get — with no
    Python object shared between the two calls beyond the statement id and the data directory.
    """
    from personal_finance_analyzer.classify.taxonomy import sync_taxonomy
    from personal_finance_analyzer.db.migrate import upgrade_head
    from personal_finance_analyzer.db.models import Statement
    from personal_finance_analyzer.db.session import make_engine_for_path, make_session_factory

    db_path = home / "finance.db"
    upgrade_head(f"sqlite:///{db_path}")

    pdf_path = tmp_path / "statement.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )

    engine1 = make_engine_for_path(db_path)
    try:
        with make_session_factory(engine1)() as session1:
            sync_taxonomy(session1)
            session1.commit()
            user = _make_user(session1)
            issuer = _make_issuer(session1, "Fresh Process Bank")
            user_id, issuer_id = user.id, issuer.id
            proposal = pipeline.propose_import(
                session1, pdf_path, user_id=user_id, original_name="statement.pdf"
            )
            statement_id = proposal.statement_id
            parser_id, layout_spec_id = proposal.parser_id, proposal.layout_spec_id
    finally:
        engine1.dispose()  # every connection this "process" held is now gone

    # A brand-new engine and session, sharing nothing with the above but the file on disk.
    engine2 = make_engine_for_path(db_path)
    try:
        with make_session_factory(engine2)() as session2:
            result = pipeline.confirm_import(
                session2,
                statement_id,
                issuer_id=issuer_id,
                parser_id=parser_id,
                layout_spec_id=layout_spec_id,
                remember=True,
            )
            assert result.inserted == 3
            statement = session2.get(Statement, statement_id)
            assert statement is not None
            assert statement.status == "parsed"
            assert statement.user_id == user_id
    finally:
        engine2.dispose()


# --------------------------------------------------------------------------------------------
# Dedupe (§3.5): overlapping statements, and the "two identical coffees" fixture
# --------------------------------------------------------------------------------------------


def test_overlapping_statements_yield_union_with_no_duplicates(
    session: Session, tmp_path: Path
) -> None:
    user = _make_user(session)
    issuer = _make_issuer(session, "Overlap Bank")

    first_pdf = tmp_path / "first.pdf"
    _build_card_pdf(
        first_pdf,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )
    _proposal1, result1 = _propose_and_confirm(
        session, first_pdf, user_id=user.id, issuer_id=issuer.id, original_name="first.pdf"
    )
    assert result1.inserted == 3

    # A second, different file (different bytes -> different sha256) that repeats two of the
    # first statement's rows and adds one new one — the overlapping-period case §3.5 requires a
    # *different* file for, since a byte-identical reimport short-circuits on file_sha256 instead.
    second_pdf = tmp_path / "second.pdf"
    _build_card_pdf(
        second_pdf,
        [
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
            ("01/15/2026", "HARDWARE STORE", "59.95"),
        ],
        closing="147.38",  # a different (and, for this test, irrelevant) statement total
    )
    _proposal2, result2 = _propose_and_confirm(
        session, second_pdf, user_id=user.id, issuer_id=issuer.id, original_name="second.pdf"
    )

    assert result2.inserted == 1  # only HARDWARE STORE is new
    assert result2.skipped_duplicates == 2

    descriptions = {t.description_raw for t in session.query(Transaction).all()}
    assert descriptions == {"GROCERY MART", "COFFEE SHOP", "ONLINE BOOKSTORE", "HARDWARE STORE"}
    assert session.query(Transaction).count() == 4


def test_two_identical_coffees_then_overlap_then_a_third(session: Session, tmp_path: Path) -> None:
    user = _make_user(session)
    issuer = _make_issuer(session, "Coffee Bank")

    pdf1 = tmp_path / "coffees1.pdf"
    _build_card_pdf(
        pdf1,
        [
            ("01/05/2026", "COFFEE SHOP", "5.00"),
            ("01/05/2026", "COFFEE SHOP", "5.00"),
            ("01/06/2026", "GROCERY MART", "20.00"),
        ],
        closing="30.00",
    )
    _p1, r1 = _propose_and_confirm(
        session, pdf1, user_id=user.id, issuer_id=issuer.id, original_name="coffees1.pdf"
    )
    assert r1.inserted == 3
    assert session.query(Transaction).filter_by(description_raw="COFFEE SHOP").count() == 2

    # Same two coffees plus nothing new: every row collides, nothing new is inserted.
    pdf2 = tmp_path / "coffees2.pdf"
    _build_card_pdf(
        pdf2,
        [
            ("01/05/2026", "COFFEE SHOP", "5.00"),
            ("01/05/2026", "COFFEE SHOP", "5.00"),
            ("01/06/2026", "GROCERY MART", "20.00"),
        ],
        closing="30.00",
    )
    _p2, r2 = _propose_and_confirm(
        session, pdf2, user_id=user.id, issuer_id=issuer.id, original_name="coffees2.pdf"
    )
    assert r2.inserted == 0
    assert session.query(Transaction).filter_by(description_raw="COFFEE SHOP").count() == 2

    # A statement with a *third* identical coffee: only the new one is inserted.
    pdf3 = tmp_path / "coffees3.pdf"
    _build_card_pdf(
        pdf3,
        [
            ("01/05/2026", "COFFEE SHOP", "5.00"),
            ("01/05/2026", "COFFEE SHOP", "5.00"),
            ("01/05/2026", "COFFEE SHOP", "5.00"),
            ("01/06/2026", "GROCERY MART", "20.00"),
        ],
        closing="35.00",
    )
    _p3, r3 = _propose_and_confirm(
        session, pdf3, user_id=user.id, issuer_id=issuer.id, original_name="coffees3.pdf"
    )
    assert r3.inserted == 1
    assert session.query(Transaction).filter_by(description_raw="COFFEE SHOP").count() == 3


# --------------------------------------------------------------------------------------------
# Reconciliation (A25) and drift (A18)
# --------------------------------------------------------------------------------------------


def test_layout_a_fixture_reconciles_clean(session: Session) -> None:
    fixture = (
        Path(__file__).resolve().parent.parent
        / "fixtures"
        / "generated"
        / "layout_a_credit"
        / "layout_a_credit_normal.pdf"
    )
    assert fixture.exists()
    user = _make_user(session)
    issuer = _make_issuer(session, "Layout A Bank")

    _proposal, result = _propose_and_confirm(
        session, fixture, user_id=user.id, issuer_id=issuer.id, original_name=fixture.name
    )

    assert result.reconciliation_delta_minor == 0
    assert result.layout_drift is False
    assert result.inserted > 0


def test_reconciliation_mismatch_is_flagged_without_failing(
    session: Session, tmp_path: Path
) -> None:
    pdf_path = tmp_path / "mismatch.pdf"
    # The printed "New Balance" does not match the sum of the rows below it.
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="999.99",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Mismatch Bank")

    _proposal, result = _propose_and_confirm(
        session, pdf_path, user_id=user.id, issuer_id=issuer.id
    )

    assert result.inserted == 3  # the import still completes (A25: never blocks)
    assert result.reconciliation_delta_minor is not None
    assert result.reconciliation_delta_minor != 0
    assert result.layout_drift is True


# --------------------------------------------------------------------------------------------
# Transfer pairing (I11, A26)
# --------------------------------------------------------------------------------------------


def test_card_payment_from_checking_is_linked_and_excluded_from_spend(
    session: Session, tmp_path: Path
) -> None:
    user = _make_user(session)
    credit_issuer = _make_issuer(session, "Visa Bank")
    checking_issuer = _make_issuer(session, "Checking Bank")

    # Confirm the credit-card side first: a payment of $200.00 (printed as a credit).
    credit_pdf = tmp_path / "credit.pdf"
    _build_card_pdf(
        credit_pdf,
        [
            ("01/10/2026", "GROCERY MART", "50.00"),
            ("01/20/2026", "PAYMENT THANK YOU", "200.00 CR"),
            ("01/22/2026", "RESTAURANT", "30.00"),
        ],
        closing="-120.00",
    )
    _cp, credit_result = _propose_and_confirm(
        session, credit_pdf, user_id=user.id, issuer_id=credit_issuer.id, original_name="credit.pdf"
    )
    assert credit_result.inserted == 3

    payment_txn = session.query(Transaction).filter_by(description_raw="PAYMENT THANK YOU").one()
    assert payment_txn.kind == "payment"
    assert payment_txn.amount_minor == -20000
    assert payment_txn.is_spend is False
    assert payment_txn.notes is None

    # Now the checking side: a debit of the same $200.00, described as a card payment, within
    # +/-5 days of the credit-side payment.
    checking_pdf = tmp_path / "checking.pdf"
    _build_bank_pdf(
        checking_pdf,
        [
            # A credit-side row is included so the debit/credit columns both carry at least one
            # value somewhere in the fixture — `infer_column_bands` needs visible content on
            # both sides of a column gap to place it; an entirely blank credit column (every row
            # here would otherwise be a debit) gives it nothing to infer from.
            ("01/02/2026", "PAYCHECK DEPOSIT", "", "300.00", "1,300.00"),
            ("01/03/2026", "ATM WITHDRAWAL", "40.00", "", "1,260.00"),
            ("01/21/2026", "CRD PMT VISA", "200.00", "", "1,060.00"),
            ("01/25/2026", "ONLINE SHOPPING", "60.00", "", "1,000.00"),
        ],
        opening="1,000.00",
        closing="1,000.00",
    )
    # Forced to the generic parser explicitly: this fixture's header row (Withdrawals/Deposits/
    # Balance) alone is enough to also score `layout_d_bank` highly, but that layout further
    # requires its own named section headings (absent here on purpose, since it is the generic
    # parser's debit/credit mode — not layout_d_bank — that this test, and A26, exercise).
    checking_proposal = pipeline.propose_import(
        session, checking_pdf, user_id=user.id, original_name="checking.pdf"
    )
    checking_result = pipeline.confirm_import(
        session,
        checking_proposal.statement_id,
        issuer_id=checking_issuer.id,
        parser_id="generic_table",
        layout_spec_id=None,
        remember=True,
    )
    assert checking_result.inserted == 4

    transfer_txn = session.query(Transaction).filter_by(description_raw="CRD PMT VISA").one()
    assert transfer_txn.kind == "transfer"
    assert transfer_txn.amount_minor == 20000
    assert transfer_txn.is_spend is False

    session.refresh(payment_txn)
    assert transfer_txn.notes is not None
    assert payment_txn.notes is not None
    import json

    assert json.loads(transfer_txn.notes) == {"transfer_pair_id": payment_txn.id}
    assert json.loads(payment_txn.notes) == {"transfer_pair_id": transfer_txn.id}


def test_excluded_rows_are_not_paired_as_transfers(session: Session, tmp_path: Path) -> None:
    user = _make_user(session)
    credit_issuer = _make_issuer(session, "Visa Bank")
    checking_issuer = _make_issuer(session, "Checking Bank")
    credit_pdf = tmp_path / "credit.pdf"
    _build_card_pdf(
        credit_pdf,
        [
            ("01/10/2026", "GROCERY MART", "50.00"),
            ("01/20/2026", "PAYMENT THANK YOU", "200.00 CR"),
            ("01/22/2026", "RESTAURANT", "30.00"),
        ],
        closing="-120.00",
    )
    _propose_and_confirm(
        session, credit_pdf, user_id=user.id, issuer_id=credit_issuer.id, original_name="c.pdf"
    )
    payment_txn = session.query(Transaction).filter_by(description_raw="PAYMENT THANK YOU").one()
    payment_txn.excluded = True
    session.commit()

    checking_pdf = tmp_path / "checking.pdf"
    _build_bank_pdf(
        checking_pdf,
        [
            ("01/02/2026", "PAYCHECK DEPOSIT", "", "300.00", "1,300.00"),
            ("01/03/2026", "ATM WITHDRAWAL", "40.00", "", "1,260.00"),
            ("01/21/2026", "CRD PMT VISA", "200.00", "", "1,060.00"),
            ("01/25/2026", "ONLINE SHOPPING", "60.00", "", "1,000.00"),
        ],
        opening="1,000.00",
        closing="1,000.00",
    )
    proposal = pipeline.propose_import(
        session, checking_pdf, user_id=user.id, original_name="checking.pdf"
    )
    pipeline.confirm_import(
        session,
        proposal.statement_id,
        issuer_id=checking_issuer.id,
        parser_id="generic_table",
        layout_spec_id=None,
        remember=False,
    )
    transfer_txn = session.query(Transaction).filter_by(description_raw="CRD PMT VISA").one()
    assert transfer_txn.kind == "transfer"
    assert transfer_txn.notes is None
    session.refresh(payment_txn)
    assert payment_txn.notes is None


# --------------------------------------------------------------------------------------------
# Unsupported layout
# --------------------------------------------------------------------------------------------


def test_unsupported_layout_sets_status_and_reraises(session: Session, tmp_path: Path) -> None:
    pdf_path = tmp_path / "malformed.pdf"
    lines = [
        _card_row("Date", "Description", "Amount"),
        _card_row("01/03/2026", "GROCERY MART", "45.10"),
        _card_row("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
    ]
    render_lines_pdf(pdf_path, [lines])
    user = _make_user(session)
    issuer = _make_issuer(session, "Malformed Bank")

    proposal = pipeline.propose_import(
        session, pdf_path, user_id=user.id, original_name="malformed.pdf"
    )
    assert proposal.parser_id == "generic_table"

    from personal_finance_analyzer.db.models import Statement

    statement = session.get(Statement, proposal.statement_id)
    assert statement is not None
    statement.parser_id = "layout_a_credit"  # an earlier proposal, not the parser being tried
    session.flush()
    with pytest.raises(UnsupportedLayoutError):
        pipeline.confirm_import(
            session,
            proposal.statement_id,
            issuer_id=issuer.id,
            parser_id=proposal.parser_id,
            layout_spec_id=proposal.layout_spec_id,
            remember=True,
        )

    statement = session.get(Statement, proposal.statement_id)
    assert statement is not None
    assert statement.status == "unsupported_layout"
    assert statement.parser_id == "generic_table"
    assert statement.detect_score is None
    assert statement.parser_version is not None
    assert statement.layout_spec_id is None
    assert session.query(Transaction).count() == 0


# --------------------------------------------------------------------------------------------
# reparse and reassign
# --------------------------------------------------------------------------------------------


def test_reparse_rebuilds_rows_without_duplicating(session: Session, tmp_path: Path) -> None:
    pdf_path = tmp_path / "statement.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Reparse Bank")

    proposal, result = _propose_and_confirm(session, pdf_path, user_id=user.id, issuer_id=issuer.id)
    assert result.inserted == 3

    result2 = pipeline.reparse(
        session, proposal.statement_id, parser_id="generic_table", layout_spec_id=None
    )
    session.commit()

    assert result2.inserted == 3
    assert session.query(Transaction).filter_by(statement_id=proposal.statement_id).count() == 3


def test_reparse_without_stored_copy_raises(session: Session, tmp_path: Path) -> None:
    from personal_finance_analyzer.core.errors import PfaError
    from personal_finance_analyzer.db.models import Statement

    statement = Statement(
        file_sha256="0" * 64,
        original_name="x.pdf",
        stored_path=None,
        status="pending",
        ingested_at="now",
    )
    session.add(statement)
    session.flush()

    with pytest.raises(PfaError):
        pipeline.reparse(session, statement.id, parser_id="generic_table", layout_spec_id=None)


def test_reassign_moves_rows_and_deletes_true_duplicates(session: Session, tmp_path: Path) -> None:
    pdf_path = tmp_path / "statement.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Reassign Bank")

    proposal, result = _propose_and_confirm(session, pdf_path, user_id=user.id, issuer_id=issuer.id)
    assert result.inserted == 3

    other_user = _make_user(session, "bob")
    other_account = Account(
        user_id=other_user.id,
        issuer_id=issuer.id,
        account_type="credit",
        display_name="Bob's card",
        mask="9999",
    )
    session.add(other_account)
    session.flush()

    rows_moved, duplicates_deleted = pipeline.reassign(
        session, proposal.statement_id, user_id=other_user.id, account_id=other_account.id
    )
    session.commit()

    assert rows_moved == 3
    assert duplicates_deleted == 0
    moved = session.query(Transaction).filter_by(statement_id=proposal.statement_id).all()
    assert {t.account_id for t in moved} == {other_account.id}
    assert {t.user_id for t in moved} == {other_user.id}


# --------------------------------------------------------------------------------------------
# One-time user edits survive re-import, reparse and reassign
# --------------------------------------------------------------------------------------------


def _edit_by_hand(session: Session, txn: Transaction, category: str, subcategory: str) -> None:
    from personal_finance_analyzer.classify import cascade

    cascade.apply_user_correction(
        session,
        txn.id,
        category_key=category,
        subcategory_key=subcategory,
        kind=None,
        create_rule=False,
    )
    session.commit()


def _rows(session: Session, statement_id: int) -> dict[str, Transaction]:
    session.expire_all()
    return {
        t.description_raw: t
        for t in session.query(Transaction).filter_by(statement_id=statement_id).all()
    }


def test_overlapping_reimport_leaves_a_hand_edited_row_exactly_as_it_was(
    session: Session, tmp_path: Path
) -> None:
    user = _make_user(session)
    issuer = _make_issuer(session, "Edit Bank")
    pdf1 = tmp_path / "edit1.pdf"
    _build_card_pdf(
        pdf1,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/06/2026", "HARDWARE STORE", "8.00"),
        ],
        closing="65.44",
    )
    p1, _r1 = _propose_and_confirm(session, pdf1, user_id=user.id, issuer_id=issuer.id)
    coffee = _rows(session, p1.statement_id)["COFFEE SHOP"]
    _edit_by_hand(session, coffee, "travel", "hotels")
    before = (coffee.id, coffee.category_id, coffee.subcategory_id, coffee.classified_by)

    # A later statement overlaps the first: the edited row collides and is skipped, untouched.
    pdf2 = tmp_path / "edit2.pdf"
    _build_card_pdf(
        pdf2,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/06/2026", "HARDWARE STORE", "8.00"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="95.43",
    )
    _p2, r2 = _propose_and_confirm(
        session, pdf2, user_id=user.id, issuer_id=issuer.id, original_name="edit2.pdf"
    )
    assert r2.inserted == 1

    session.expire_all()
    after = session.get(Transaction, coffee.id)
    assert after is not None
    assert (after.id, after.category_id, after.subcategory_id, after.classified_by) == before
    assert coffee.id not in r2.transaction_ids  # so the follow-up classify never sees it


def test_reparse_restores_hand_edits_onto_the_rebuilt_rows(
    session: Session, tmp_path: Path
) -> None:
    pdf_path = tmp_path / "statement.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Reparse Edit Bank")
    proposal, _result = _propose_and_confirm(
        session, pdf_path, user_id=user.id, issuer_id=issuer.id
    )
    rows = _rows(session, proposal.statement_id)
    _edit_by_hand(session, rows["COFFEE SHOP"], "travel", "hotels")
    expected = (rows["COFFEE SHOP"].category_id, rows["COFFEE SHOP"].subcategory_id)

    pipeline.reparse(session, proposal.statement_id, parser_id="generic_table", layout_spec_id=None)
    session.commit()

    rebuilt = _rows(session, proposal.statement_id)
    assert len(rebuilt) == 3
    coffee = rebuilt["COFFEE SHOP"]
    assert (coffee.category_id, coffee.subcategory_id) == expected
    assert coffee.classified_by == "user" and coffee.needs_review is False
    assert coffee.confidence == 1.0
    # Rows nobody edited come back blank, ready to classify.
    assert rebuilt["GROCERY MART"].classified_by is None
    assert rebuilt["GROCERY MART"].category_id is None


def _import_three_rows(session: Session, tmp_path: Path, name: str) -> tuple[int, User]:
    pdf_path = tmp_path / f"{name}.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, f"{name} Bank")
    proposal, _result = _propose_and_confirm(
        session, pdf_path, user_id=user.id, issuer_id=issuer.id
    )
    return proposal.statement_id, user


def test_reparse_reports_how_many_edits_were_restored(session: Session, tmp_path: Path) -> None:
    statement_id, _user = _import_three_rows(session, tmp_path, "report")
    _edit_by_hand(session, _rows(session, statement_id)["COFFEE SHOP"], "travel", "hotels")

    result = pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    assert (result.restored_edits, result.unmatched_edits) == (1, 0)


def test_reparse_matches_an_edit_by_date_amount_and_merchant_when_the_hash_changed(
    session: Session, tmp_path: Path
) -> None:
    """A parser change (here: different whitespace in the description) changes `dedupe_hash`; the
    edit must still find its row rather than vanish silently."""
    statement_id, _user = _import_three_rows(session, tmp_path, "fallback")
    coffee = _rows(session, statement_id)["COFFEE SHOP"]
    _edit_by_hand(session, coffee, "travel", "hotels")
    expected = (coffee.category_id, coffee.subcategory_id)
    coffee.dedupe_hash = "an-older-parsers-hash"
    coffee.description_raw = "COFFEE  SHOP"
    session.commit()

    result = pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    assert (result.restored_edits, result.unmatched_edits) == (1, 0)
    rebuilt = _rows(session, statement_id)["COFFEE SHOP"]
    assert (rebuilt.category_id, rebuilt.subcategory_id) == expected
    assert rebuilt.classified_by == "user"


def test_reparse_does_not_guess_between_same_day_twins_and_reports_the_loss(
    session: Session, tmp_path: Path
) -> None:
    """Two identical same-day rows are told apart only by position. If the rebuilt statement has
    twins the old one did not, the edit cannot be attached to the right one: drop it and say so."""
    pdf_path = tmp_path / "twins.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/05/2026", "COFFEE SHOP", "4.00"),
            ("01/05/2026", "COFFEE SHOP", "4.00"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="37.99",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Twin Bank")
    proposal, result = _propose_and_confirm(session, pdf_path, user_id=user.id, issuer_id=issuer.id)
    assert result.inserted == 3
    coffees = (
        session.query(Transaction)
        .filter_by(statement_id=proposal.statement_id, description_raw="COFFEE SHOP")
        .order_by(Transaction.id)
        .all()
    )
    # Equal twin counts before and after (2 and 2): the hash still pins the edited twin.
    _edit_by_hand(session, coffees[1], "travel", "hotels")
    edited_hash = coffees[1].dedupe_hash
    ok = pipeline.reparse(
        session, proposal.statement_id, parser_id="generic_table", layout_spec_id=None
    )
    assert (ok.restored_edits, ok.unmatched_edits) == (1, 0)
    session.expire_all()
    pinned = session.query(Transaction).filter_by(dedupe_hash=edited_hash).one()
    assert pinned.classified_by == "user"

    # Now pretend the earlier import had only one coffee (the other twin is "new"): the edited
    # row could be either rebuilt twin.
    session.query(Transaction).filter(
        Transaction.statement_id == proposal.statement_id,
        Transaction.classified_by.is_(None),
        Transaction.description_raw == "COFFEE SHOP",
    ).delete()
    session.commit()
    result2 = pipeline.reparse(
        session, proposal.statement_id, parser_id="generic_table", layout_spec_id=None
    )
    assert (result2.restored_edits, result2.unmatched_edits) == (0, 1)
    rebuilt = (
        session.query(Transaction)
        .filter_by(statement_id=proposal.statement_id, description_raw="COFFEE SHOP")
        .all()
    )
    assert len(rebuilt) == 2 and all(t.classified_by is None for t in rebuilt)


def test_reparse_fallback_refuses_an_ambiguous_identity(session: Session, tmp_path: Path) -> None:
    """Hash changed *and* two rebuilt rows share the edit's date, amount and merchant: no guess."""
    pdf_path = tmp_path / "ambiguous.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/05/2026", "COFFEE SHOP", "4.00"),
            ("01/05/2026", "COFFEE SHOP", "4.00"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="37.99",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Ambiguous Bank")
    proposal, _result = _propose_and_confirm(
        session, pdf_path, user_id=user.id, issuer_id=issuer.id
    )
    first = (
        session.query(Transaction)
        .filter_by(statement_id=proposal.statement_id)
        .order_by(Transaction.id)
        .first()
    )
    assert first is not None
    _edit_by_hand(session, first, "travel", "hotels")
    first.dedupe_hash = "an-older-parsers-hash"
    session.commit()

    result = pipeline.reparse(
        session, proposal.statement_id, parser_id="generic_table", layout_spec_id=None
    )
    assert (result.restored_edits, result.unmatched_edits) == (0, 1)


def test_reparse_keeps_notes_typed_on_otherwise_automatic_rows(
    session: Session, tmp_path: Path
) -> None:
    statement_id, _user = _import_three_rows(session, tmp_path, "notes")
    grocery = _rows(session, statement_id)["GROCERY MART"]
    grocery.notes = "weekly shop"
    session.commit()

    result = pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    assert (result.restored_edits, result.unmatched_edits) == (1, 0)
    rebuilt = _rows(session, statement_id)["GROCERY MART"]
    assert rebuilt.notes == "weekly shop"
    assert rebuilt.classified_by is None  # a note is not a classification lock


def test_reparse_does_not_commit_so_the_caller_can_roll_it_back(
    session: Session, tmp_path: Path
) -> None:
    statement_id, _user = _import_three_rows(session, tmp_path, "nocommit")
    coffee = _rows(session, statement_id)["COFFEE SHOP"]
    _edit_by_hand(session, coffee, "travel", "hotels")
    original_id = coffee.id

    pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    session.rollback()

    session.expire_all()
    still = session.get(Transaction, original_id)
    assert still is not None and still.classified_by == "user"
    assert session.query(Transaction).filter_by(statement_id=statement_id).count() == 3


def test_reassign_hands_a_deleted_duplicates_edit_to_the_surviving_twin(
    session: Session, tmp_path: Path
) -> None:
    from personal_finance_analyzer.db.models import Statement
    from personal_finance_analyzer.ingest.dedupe import DedupeKey, compute_dedupe_hash

    pdf_path = tmp_path / "statement.pdf"
    _build_card_pdf(
        pdf_path,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="87.43",
    )
    user = _make_user(session)
    issuer = _make_issuer(session, "Dup Bank")
    proposal, _result = _propose_and_confirm(
        session, pdf_path, user_id=user.id, issuer_id=issuer.id
    )
    edited = _rows(session, proposal.statement_id)["COFFEE SHOP"]
    _edit_by_hand(session, edited, "travel", "hotels")

    other_user = _make_user(session, "bob")
    target = Account(
        user_id=other_user.id,
        issuer_id=issuer.id,
        account_type="credit",
        display_name="Bob's card",
        mask="9999",
    )
    session.add(target)
    session.flush()
    # Bob's account already holds the very same transaction, unedited (a true duplicate).
    twin_hash = compute_dedupe_hash(
        DedupeKey(
            account_id=target.id,
            posted_date=edited.posted_date,
            amount_minor=edited.amount_minor,
            description_raw=edited.description_raw,
        ),
        0,
    )
    twin_statement = Statement(
        file_sha256="1" * 64, original_name="bob.pdf", status="parsed", ingested_at="now"
    )
    session.add(twin_statement)
    session.flush()
    twin = Transaction(
        statement_id=twin_statement.id,
        account_id=target.id,
        user_id=other_user.id,
        posted_date=edited.posted_date,
        description_raw=edited.description_raw,
        description_clean=edited.description_clean,
        merchant_key=edited.merchant_key,
        amount_minor=edited.amount_minor,
        currency=edited.currency,
        kind=edited.kind,
        is_spend=edited.is_spend,
        dedupe_hash=twin_hash,
    )
    session.add(twin)
    session.commit()
    twin_id, edited_category = twin.id, (edited.category_id, edited.subcategory_id)

    moved, deleted = pipeline.reassign(
        session, proposal.statement_id, user_id=other_user.id, account_id=target.id
    )
    session.commit()

    assert (moved, deleted) == (2, 1)
    session.expire_all()
    survivor = session.get(Transaction, twin_id)
    assert survivor is not None
    assert (survivor.category_id, survivor.subcategory_id) == edited_category
    assert survivor.classified_by == "user"


# --------------------------------------------------------------------------------------------
# Field corrections (date / amount / description) survive reparse and never touch the hash
# --------------------------------------------------------------------------------------------


def _correct(
    session: Session,
    txn: Transaction,
    *,
    posted_date: str | None = None,
    amount_minor: int | None = None,
    description_clean: str | None = None,
) -> None:
    crud.apply_field_corrections(
        session,
        txn,
        posted_date=posted_date,
        amount_minor=amount_minor,
        description_clean=description_clean,
    )
    session.commit()


def _live_total(session: Session, statement: Statement) -> int:
    """The statement's rows as they are now: the parsed total plus the live adjustment."""
    assert statement.parsed_total_minor is not None
    return statement.parsed_total_minor + crud.statement_adjustments(session, [statement.id]).get(
        statement.id, 0
    )


def test_a_correction_survives_reparse_and_keeps_the_newly_parsed_value_as_imported(
    session: Session, tmp_path: Path
) -> None:
    statement_id, _user = _import_three_rows(session, tmp_path, "fix")
    coffee = _rows(session, statement_id)["COFFEE SHOP"]
    original_hash = coffee.dedupe_hash
    statement = coffee.statement
    total_before = _live_total(session, statement)
    _correct(
        session, coffee, posted_date="2026-01-06", amount_minor=1500, description_clean="Latte"
    )
    session.refresh(statement)
    assert _live_total(session, statement) == total_before + (1500 - 1234)
    assert coffee.dedupe_hash == original_hash  # never recomputed
    assert coffee.classified_by is None  # a correction is not a category decision

    result = pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    session.commit()

    assert (result.restored_edits, result.unmatched_edits) == (1, 0)
    rebuilt = _rows(session, statement_id)["COFFEE SHOP"]
    assert (rebuilt.posted_date, rebuilt.amount_minor, rebuilt.description_clean) == (
        "2026-01-06",
        1500,
        "Latte",
    )
    assert (rebuilt.orig_posted_date, rebuilt.orig_amount_minor) == ("2026-01-05", 1234)
    assert rebuilt.orig_description_clean is not None
    assert rebuilt.classified_by is None
    assert rebuilt.dedupe_hash == original_hash
    session.refresh(statement)
    assert _live_total(session, statement) == total_before + (1500 - 1234)


def test_a_correction_the_new_parse_already_satisfies_is_dropped(
    session: Session, tmp_path: Path
) -> None:
    statement_id, _user = _import_three_rows(session, tmp_path, "same")
    coffee = _rows(session, statement_id)["COFFEE SHOP"]
    coffee.orig_amount_minor = 999  # "imported as 9.99, corrected to what the parser now reads"
    session.commit()
    assert coffee.amount_minor == 1234

    pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    session.commit()

    rebuilt = _rows(session, statement_id)["COFFEE SHOP"]
    assert rebuilt.amount_minor == 1234 and rebuilt.orig_amount_minor is None


def test_discard_edits_drops_corrections_and_one_time_edits_and_counts_them(
    session: Session, tmp_path: Path
) -> None:
    statement_id, _user = _import_three_rows(session, tmp_path, "discard")
    rows = _rows(session, statement_id)
    _correct(session, rows["COFFEE SHOP"], amount_minor=1500)
    _edit_by_hand(session, rows["GROCERY MART"], "travel", "hotels")

    result = pipeline.reparse(
        session, statement_id, parser_id="generic_table", layout_spec_id=None, discard_edits=True
    )
    session.commit()

    assert (result.restored_edits, result.discarded_edits) == (0, 2)
    rebuilt = _rows(session, statement_id)
    assert rebuilt["COFFEE SHOP"].amount_minor == 1234
    assert rebuilt["COFFEE SHOP"].orig_amount_minor is None
    assert rebuilt["GROCERY MART"].classified_by is None
    statement = rebuilt["GROCERY MART"].statement
    assert statement.parsed_total_minor == 4510 + 1234 + 2999


def test_an_overlapping_import_still_skips_a_corrected_row(
    session: Session, tmp_path: Path
) -> None:
    user = _make_user(session)
    issuer = _make_issuer(session, "Fix Overlap Bank")
    pdf1 = tmp_path / "o1.pdf"
    _build_card_pdf(
        pdf1,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/06/2026", "HARDWARE STORE", "8.00"),
        ],
        closing="65.44",
    )
    p1, _r1 = _propose_and_confirm(session, pdf1, user_id=user.id, issuer_id=issuer.id)
    coffee = _rows(session, p1.statement_id)["COFFEE SHOP"]
    _correct(session, coffee, amount_minor=9999, posted_date="2026-01-07")

    pdf2 = tmp_path / "o2.pdf"
    _build_card_pdf(
        pdf2,
        [
            ("01/03/2026", "GROCERY MART", "45.10"),
            ("01/05/2026", "COFFEE SHOP", "12.34"),
            ("01/06/2026", "HARDWARE STORE", "8.00"),
            ("01/09/2026", "ONLINE BOOKSTORE", "29.99"),
        ],
        closing="95.43",
    )
    _p2, r2 = _propose_and_confirm(
        session, pdf2, user_id=user.id, issuer_id=issuer.id, original_name="o2.pdf"
    )
    assert r2.inserted == 1 and r2.skipped_duplicates == 3
    session.expire_all()
    assert session.query(Transaction).filter_by(description_raw="COFFEE SHOP").count() == 1


def test_reparse_re_records_the_learned_vote_of_a_restored_edit(
    session: Session, tmp_path: Path
) -> None:
    from sqlalchemy import select

    from personal_finance_analyzer.db.models import CategoryCorrection

    statement_id, _user = _import_three_rows(session, tmp_path, "vote")
    coffee = _rows(session, statement_id)["COFFEE SHOP"]
    _edit_by_hand(session, coffee, "travel", "hotels")
    old = session.execute(select(CategoryCorrection)).scalar_one()
    old.created_at = "2026-01-02T03:04:05+00:00"
    session.commit()
    old_created, old_prior = old.created_at, old.prior_classified_by

    pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    session.commit()

    rebuilt = _rows(session, statement_id)["COFFEE SHOP"]
    event = session.execute(select(CategoryCorrection)).scalar_one()
    assert event.transaction_id == rebuilt.id
    assert (event.category_id, event.subcategory_id) == (
        rebuilt.category_id,
        rebuilt.subcategory_id,
    )
    assert event.created_at == old_created  # the vote keeps its day
    assert event.prior_classified_by == old_prior


def test_reparse_does_not_invent_a_vote_for_an_edit_that_had_none(
    session: Session, tmp_path: Path
) -> None:
    from sqlalchemy import func, select

    from personal_finance_analyzer.db.models import CategoryCorrection

    statement_id, _user = _import_three_rows(session, tmp_path, "novote")
    _edit_by_hand(session, _rows(session, statement_id)["COFFEE SHOP"], "travel", "hotels")
    session.execute(CategoryCorrection.__table__.delete())
    session.commit()

    pipeline.reparse(session, statement_id, parser_id="generic_table", layout_spec_id=None)
    session.commit()
    count = session.execute(select(func.count()).select_from(CategoryCorrection)).scalar_one()
    assert count == 0
