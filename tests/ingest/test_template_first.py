"""Template-first auto-detect: a user spec's hand-set score never outvotes a confident template."""

from __future__ import annotations

from typing import Any

import pytest
from sqlalchemy.orm import Session

from personal_finance_analyzer.db.models import User
from personal_finance_analyzer.ingest import pipeline
from personal_finance_analyzer.ingest.extract import extract
from personal_finance_analyzer.ingest.layout_spec import build_parser_for_row
from personal_finance_analyzer.ingest.registry import select_template_first
from tests.ingest.tax_support import generated_pdf
from tests.watch.support import add_layout_b_bank, add_layout_b_spec


class _Fake:
    version = "1"
    account_type = "credit"

    def __init__(self, id: str, score: float) -> None:
        self.id, self.score = id, score

    def detect(self, _doc: object) -> float:
        return self.score


@pytest.fixture
def user(session: Session) -> User:
    row = User(name="alice")
    session.add(row)
    session.flush()
    return row


def test_a_confident_template_beats_a_higher_scoring_spec(session: Session, user: User) -> None:
    issuer = add_layout_b_bank(session)
    add_layout_b_spec(session, issuer, score=0.99)
    proposal = pipeline.propose_import(
        session, generated_pdf("layout_b_credit", "normal"), user_id=user.id, original_name="a.pdf"
    )
    session.commit()
    assert (proposal.parser_id, proposal.layout_spec_id) == ("layout_b_credit", None)


def test_the_spec_is_consulted_only_when_no_template_is_confident(session: Session) -> None:
    issuer = add_layout_b_bank(session)
    spec_parser: Any = build_parser_for_row(add_layout_b_spec(session, issuer, score=0.9))
    doc = extract(generated_pdf("layout_b_credit", "normal"))
    calls: list[str] = []

    def specs() -> list[Any]:
        calls.append("called")
        return [spec_parser]

    weak: Any = _Fake("weak", 0.6)
    assert select_template_first(doc, [weak], specs).id == spec_parser.id
    assert calls == ["called"]

    calls.clear()
    strong: Any = _Fake("strong", 0.8)
    assert select_template_first(doc, [strong], specs).id == "strong"
    assert calls == []


def test_a_template_wins_a_tie_and_nothing_above_threshold_is_generic() -> None:
    doc = extract(generated_pdf("layout_b_credit", "normal"))
    a: Any = _Fake("t", 0.7)
    b: Any = _Fake("s", 0.7)
    assert select_template_first(doc, [a], lambda: [b]).id == "t"
    c: Any = _Fake("t", 0.4)
    d: Any = _Fake("s", 0.5)
    assert select_template_first(doc, [c], lambda: [d]).id == "generic_table"
