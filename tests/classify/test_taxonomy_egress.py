"""Taxonomy keys and labels egress in the system prompt (I1): they are screened, hashed and
previewable, and a label that looks like personal data can never reach the wire."""

from __future__ import annotations

import json

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify import taxonomy_admin as admin
from personal_finance_analyzer.classify.llm import egress
from personal_finance_analyzer.classify.taxonomy import load_snapshot, seed_snapshot
from personal_finance_analyzer.db.models import Category
from tests.llm_fakes import FakeLLM, install, remote_cfg

BAD_LABELS = [
    "Card 4111111111111111",
    "me@example.com",
    "555-123-4567",
    "Under $5",
    "Since 2024-01-31",
]


@pytest.fixture(autouse=True)
def _fake_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PFA_LLM_API_KEY", "sk-test-key-not-real")


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeLLM:
    return install(monkeypatch)


@pytest.mark.parametrize("label", BAD_LABELS)
def test_clean_label_rejects_forbidden_patterns(session: Session, label: str) -> None:
    with pytest.raises(admin.TaxonomyInvalid, match="sent to your LLM provider"):
        admin.create_category(session, label, ["General"])


def test_clean_label_rejects_lookalike_and_hidden_characters(session: Session) -> None:
    # Fullwidth digits fold to a long digit run under NFKC.
    with pytest.raises(admin.TaxonomyInvalid):
        admin.create_category(
            session, "".join(chr(0xFF10 + int(d)) for d in "12345678"), ["General"]
        )
    # A zero-width space cannot split a digit run to dodge the scan.
    with pytest.raises(admin.TaxonomyInvalid):
        admin.create_category(session, "123​456​789", ["General"])


def test_clean_label_strips_format_and_bidi_characters(session: Session) -> None:
    cat = admin.create_category(session, "Pe‮ts​", ["Vet⁦"])
    assert cat.label == "Pets"


def _poison(session: Session, label: str) -> None:
    category = session.execute(select(Category).where(Category.key == "grocery")).scalar_one()
    category.label = label  # bypasses `_clean_label`, as an old row or a direct write would
    session.commit()


@pytest.mark.parametrize("label", BAD_LABELS)
def test_forbidden_label_never_in_outbound_request(
    session: Session, fake: FakeLLM, label: str
) -> None:
    _poison(session, label)
    fake.default = json.dumps({"items": []})
    egress.classify_batch(["TRADER JOES"], remote_cfg(), load_snapshot(session))
    assert len(fake.requests) == 1
    body = json.dumps(fake.requests[0])
    assert label not in body
    assert "- grocery:" in fake.requests[0]["messages"][0]["content"]


def test_omitted_label_is_logged_without_its_text(
    session: Session, fake: FakeLLM, caplog: pytest.LogCaptureFixture
) -> None:
    _poison(session, "me@example.com")
    fake.default = json.dumps({"items": []})
    with caplog.at_level("WARNING"):
        egress.classify_batch(["X"], remote_cfg(), load_snapshot(session))
    assert "omitted 1 taxonomy label" in caplog.text
    assert "me@example.com" not in caplog.text


def test_request_sha256_changes_with_the_taxonomy(session: Session, fake: FakeLLM) -> None:
    fake.default = json.dumps({"items": []})
    before = egress.classify_batch(["X"], remote_cfg(), load_snapshot(session))
    same = egress.classify_batch(["X"], remote_cfg(), load_snapshot(session))
    assert before.request_sha256 == same.request_sha256
    admin.create_category(session, "Pets", ["Vet"])
    session.commit()
    after = egress.classify_batch(["X"], remote_cfg(), load_snapshot(session))
    assert after.request_sha256 != before.request_sha256


def test_system_prompt_for_matches_what_is_sent(session: Session, fake: FakeLLM) -> None:
    admin.create_category(session, "Pets", ["Vet"])
    session.commit()
    snap = load_snapshot(session)
    fake.default = json.dumps({"items": []})
    egress.classify_batch(["X"], remote_cfg(), snap)
    assert fake.requests[0]["messages"][0]["content"] == egress.system_prompt_for(snap)
    assert egress.system_prompt_for(seed_snapshot())  # seed labels are all clean
