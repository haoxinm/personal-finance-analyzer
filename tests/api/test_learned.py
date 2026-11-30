"""Learning from corrections, end to end through the API: the edit paths record evidence, the
`/learned` router lists, forgets and promotes it, and `[classify]` settings gate it all."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify import cascade
from personal_finance_analyzer.config import load_settings, save_settings
from personal_finance_analyzer.db.models import CategoryCorrection, Rule, Transaction
from tests.api.seed import add_txn, base, category_ids
from tests.llm_fakes import FakeLLM
from tests.llm_fakes import install as install_fake_llm

DINING = ("restaurant", "dine_in")
GAS = ("fuel", "gasoline")
UNCATEGORIZED = ("others", "uncategorized")


@pytest.fixture(autouse=True)
def fake_llm(monkeypatch: pytest.MonkeyPatch) -> FakeLLM:
    return install_fake_llm(monkeypatch)


def _patch(
    client: TestClient, txn_id: int, category: tuple[str, str] = DINING, **extra: object
) -> None:
    response = client.patch(
        f"/api/transactions/{txn_id}",
        json={"category_key": category[0], "subcategory_key": category[1], **extra},
    )
    assert response.status_code == 200, response.text


def _events(session: Session) -> int:
    session.expire_all()
    return session.execute(select(func.count()).select_from(CategoryCorrection)).scalar_one()


def _age(session: Session, txn_id: int, days: int) -> None:
    """Pretend the correction of `txn_id` was made `days` ago (the recorder stamps now)."""
    event = session.execute(
        select(CategoryCorrection).where(CategoryCorrection.transaction_id == txn_id)
    ).scalar_one()
    event.created_at = (datetime.now(UTC) - timedelta(days=days)).isoformat()
    session.commit()


def _taught_merchant(client: TestClient, session: Session, key: str = "blue bottle") -> list[int]:
    """Two corrections of `key` on separate days: enough for the categorizer to apply it."""
    seed = base(session)
    rows = [add_txn(session, seed, i, merchant_key=key) for i in range(1, 4)]
    session.commit()
    ids = [r.id for r in rows]
    _patch(client, ids[0])
    _patch(client, ids[1])
    _age(session, ids[0], 3)
    return ids


def test_edits_record_evidence_and_the_list_shows_it(client: TestClient, session: Session) -> None:
    _taught_merchant(client, session)
    assert _events(session) == 2

    rows = client.get("/api/learned").json()
    assert len(rows) == 1
    row = rows[0]
    assert row["merchant_key"] == "blue bottle"
    assert (row["category_key"], row["subcategory_key"]) == DINING
    assert (row["votes"], row["transactions"], row["active"]) == (2, 2, True)
    assert row["confidence"] == pytest.approx(0.74, abs=0.001)
    assert row["merchant_name"]


def test_one_day_of_evidence_is_listed_only_as_pending(
    client: TestClient, session: Session
) -> None:
    seed = base(session)
    row = add_txn(session, seed, 1, merchant_key="once only")
    session.commit()
    _patch(client, row.id)
    assert client.get("/api/learned").json() == []
    pending = client.get("/api/learned", params={"include_pending": "true"}).json()
    assert [(p["merchant_key"], p["active"]) for p in pending] == [("once only", False)]


def test_bulk_update_is_one_vote(client: TestClient, session: Session) -> None:
    seed = base(session)
    rows = [add_txn(session, seed, i, merchant_key="bulk shop") for i in range(1, 5)]
    session.commit()
    response = client.post(
        "/api/transactions/bulk-update",
        json={
            "transaction_ids": [r.id for r in rows],
            "category_key": DINING[0],
            "subcategory_key": DINING[1],
        },
    )
    assert response.status_code == 200
    assert _events(session) == 4
    assert client.get("/api/learned").json() == []
    (pending,) = client.get("/api/learned", params={"include_pending": "true"}).json()
    assert (pending["votes"], pending["transactions"]) == (1, 4)


def test_create_rule_records_no_evidence(client: TestClient, session: Session) -> None:
    seed = base(session)
    row = add_txn(session, seed, 1, merchant_key="ruled shop")
    session.commit()
    _patch(client, row.id, create_rule=True)
    assert _events(session) == 0


def test_review_accept_and_undo(client: TestClient, session: Session) -> None:
    seed = base(session)
    rows = [add_txn(session, seed, i, merchant_key="same shop", needs_review=True) for i in (1, 2)]
    session.commit()
    response = client.post(
        "/api/review/accept",
        json={
            "transaction_id": rows[0].id,
            "category_key": DINING[0],
            "subcategory_key": DINING[1],
            "create_rule": False,
            "similar_ids": [rows[1].id],
        },
    )
    assert response.status_code == 200, response.text
    assert _events(session) == 2

    undo = client.post("/api/review/undo", json=response.json()["undo"])
    assert undo.status_code == 200
    assert _events(session) == 0


def test_revert_to_automatic_forgets_the_evidence(client: TestClient, session: Session) -> None:
    ids = _taught_merchant(client, session)
    response = client.post(f"/api/transactions/{ids[1]}/revert-to-automatic")
    assert response.status_code == 200, response.text
    assert _events(session) == 1
    # What the reverted row gets back is not "learned from itself": one day of evidence is left.
    session.expire_all()
    reverted = session.get(Transaction, ids[1])
    assert reverted is not None and reverted.classified_by != "learned"


def test_delete_forgets_a_merchant(client: TestClient, session: Session) -> None:
    _taught_merchant(client, session)
    assert client.delete("/api/learned/blue%20bottle").status_code == 204
    assert _events(session) == 0
    assert client.get("/api/learned").json() == []
    assert client.delete("/api/learned/blue%20bottle").status_code == 404


def test_promote_makes_an_exact_rule_and_forgets(client: TestClient, session: Session) -> None:
    _taught_merchant(client, session)
    response = client.post("/api/learned/blue%20bottle/promote")
    assert response.status_code == 200, response.text
    rule = response.json()["rule"]
    assert (rule["pattern"], rule["match_type"], rule["source"], rule["priority"]) == (
        "blue bottle",
        "exact",
        "user",
        50,
    )
    assert (rule["category_key"], rule["subcategory_key"]) == DINING
    assert rule["existing_matches"] == 1  # the third, untouched row
    assert _events(session) == 0
    assert client.get("/api/learned").json() == []
    stored = session.execute(select(Rule).where(Rule.id == rule["id"])).scalar_one()
    assert stored.enabled is True
    assert client.post("/api/learned/blue%20bottle/promote").status_code == 404


def test_the_off_switch_stops_recording_and_applying(client: TestClient, session: Session) -> None:
    saved = load_settings()
    save_settings(
        saved.model_copy(
            update={"classify": saved.classify.model_copy(update={"learn_from_corrections": False})}
        )
    )
    seed = base(session)
    row = add_txn(session, seed, 1, merchant_key="quiet shop")
    session.commit()
    _patch(client, row.id)
    assert _events(session) == 0


def test_a_stricter_min_support_hides_the_merchant(client: TestClient, session: Session) -> None:
    _taught_merchant(client, session)
    saved = load_settings()
    save_settings(
        saved.model_copy(
            update={"classify": saved.classify.model_copy(update={"learn_min_support": 3})}
        )
    )
    assert client.get("/api/learned").json() == []
    (pending,) = client.get("/api/learned", params={"include_pending": "true"}).json()
    assert pending["active"] is False


def test_candidates_endpoint_lists_the_learned_layer(client: TestClient, session: Session) -> None:
    ids = _taught_merchant(client, session)
    body = client.get(f"/api/transactions/{ids[2]}/candidates").json()
    assert [c["source"] for c in body["candidates"]] == ["learned"]
    assert body["candidates"][0]["label"] == "learned from your corrections"
    assert body["conflict"] is False


def test_classify_deterministic_files_the_learned_row(
    client: TestClient, session: Session, fake_llm: FakeLLM
) -> None:
    ids = _taught_merchant(client, session)
    cascade.classify_deterministic(session, [ids[2]], confidence_threshold=0.7)
    session.commit()
    third = session.get(Transaction, ids[2])
    assert third is not None
    assert third.classified_by == "learned"
    assert (third.category_id, third.subcategory_id) == category_ids(session, *DINING)
    assert fake_llm.requests == []
