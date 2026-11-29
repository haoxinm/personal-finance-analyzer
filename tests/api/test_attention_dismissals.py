"""Dismissing (and restoring) a statement's "needs attention" flags."""

from __future__ import annotations

import json

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from personal_finance_analyzer.db.models import Statement
from tests.api.seed import base


def _flagged(session: Session, warnings: list[str]) -> int:
    _user, _accounts, statement = base(session)
    statement.parsed_row_count = 0
    statement.txn_count = 0
    statement.shape_warnings = json.dumps(warnings)
    session.commit()
    return statement.id


def _url(statement_id: int) -> str:
    return f"/api/statements/{statement_id}/attention-dismissals"


def test_dismiss_one_flag_then_restore(client: TestClient, session: Session) -> None:
    sid = _flagged(session, ["drift a"])
    got = client.get(f"/api/statements/{sid}").json()
    assert set(got["attention"]) == {"no_transactions", "layout_drift"}

    res = client.post(_url(sid), json={"code": "layout_drift"})
    assert res.status_code == 200
    assert res.json()["attention"] == ["no_transactions"]
    assert res.json()["attention_dismissed"] == ["layout_drift"]
    assert client.get("/api/statements").json()[0]["attention"] == ["no_transactions"]

    res = client.delete(_url(sid), params={"code": "layout_drift"})
    assert set(res.json()["attention"]) == {"no_transactions", "layout_drift"}
    assert res.json()["attention_dismissed"] == []


def test_dismiss_all_and_restore_all(client: TestClient, session: Session) -> None:
    sid = _flagged(session, ["drift a"])
    res = client.post(_url(sid), json={}).json()
    assert res["attention"] == []
    assert set(res["attention_dismissed"]) == {"no_transactions", "layout_drift"}
    res = client.delete(_url(sid)).json()
    assert set(res["attention"]) == {"no_transactions", "layout_drift"}
    assert res["attention_dismissed"] == []


def test_a_changed_value_shows_the_flag_again(client: TestClient, session: Session) -> None:
    sid = _flagged(session, ["drift a"])
    client.post(_url(sid), json={"code": "layout_drift"})
    statement = session.get(Statement, sid)
    assert statement is not None
    statement.shape_warnings = json.dumps(["drift b"])
    session.commit()
    got = client.get(f"/api/statements/{sid}").json()
    assert "layout_drift" in got["attention"]
    assert got["attention_dismissed"] == []


def test_errors(client: TestClient, session: Session) -> None:
    sid = _flagged(session, [])
    assert client.post(_url(sid), json={"code": "pdf_missing"}).status_code == 400
    assert client.post(_url(9999), json={}).status_code == 404
    assert client.delete(_url(9999)).status_code == 404
    statement = session.get(Statement, sid)
    assert statement is not None
    statement.status = "pending"
    session.commit()
    assert client.post(_url(sid), json={}).status_code == 409


def test_dismiss_all_statements(client: TestClient, session: Session) -> None:
    sid = _flagged(session, ["drift a"])
    res = client.post("/api/statements/attention-dismissals")
    assert res.status_code == 200
    assert res.json() == {"dismissed": 1}
    got = client.get(f"/api/statements/{sid}").json()
    assert got["attention"] == []
    assert set(got["attention_dismissed"]) == {"no_transactions", "layout_drift"}
    # Nothing left to dismiss; a changed value shows the flag again.
    assert client.post("/api/statements/attention-dismissals").json() == {"dismissed": 0}
    statement = session.get(Statement, sid)
    assert statement is not None
    statement.shape_warnings = json.dumps(["drift b"])
    session.commit()
    assert client.get(f"/api/statements/{sid}").json()["attention"] == ["layout_drift"]


def test_dismiss_all_filters_by_user(client: TestClient, session: Session) -> None:
    sid = _flagged(session, ["drift a"])
    res = client.post("/api/statements/attention-dismissals", params={"user_id": 99999})
    assert res.json() == {"dismissed": 0}
    assert client.get(f"/api/statements/{sid}").json()["attention"]


def test_stuck_statement_dismissal(client: TestClient, session: Session) -> None:
    sid = _flagged(session, [])
    statement = session.get(Statement, sid)
    assert statement is not None
    statement.status = "error"
    statement.error_detail = "boom"
    session.commit()
    assert client.get(f"/api/statements/{sid}").json()["stuck_dismissed"] is False
    assert client.post(_url(sid), json={"code": "layout_drift"}).status_code == 400
    assert client.post(_url(sid), json={}).json()["stuck_dismissed"] is True
    # A different failure shows again; so does a restore.
    session.refresh(statement)
    statement.error_detail = "other"
    session.commit()
    assert client.get(f"/api/statements/{sid}").json()["stuck_dismissed"] is False
    client.post(_url(sid), json={})
    assert client.delete(_url(sid)).json()["stuck_dismissed"] is False
    client.post(_url(sid), json={})
    assert client.post("/api/statements/attention-dismissals").json() == {"dismissed": 0}
