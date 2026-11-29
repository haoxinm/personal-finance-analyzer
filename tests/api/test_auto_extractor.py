"""The "auto" pseudo-extractor and explicit template choice through the API: extract, re-import,
extractor candidates, issuer defaults and the template listing."""

from __future__ import annotations

import time
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from personal_finance_analyzer.db.models import Issuer, Statement
from tests.watch.support import add_layout_b_bank, add_layout_b_spec

_PDF = (
    Path(__file__).resolve().parent.parent
    / "fixtures"
    / "generated"
    / "layout_b_credit"
    / "layout_b_credit_normal.pdf"
)


def _wait(client: TestClient, job_id: str) -> dict[str, object]:
    job: dict[str, object] = {}
    for _ in range(200):
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in ("done", "error"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job did not finish: {job}")


def _upload(client: TestClient, issuer: Issuer) -> int:
    user = client.post("/api/users", json={"name": "Alex"}).json()
    with _PDF.open("rb") as fh:
        upload = client.post(
            "/api/statements",
            files={"file": (_PDF.name, fh, "application/pdf")},
            data={"user_id": str(user["id"])},
        )
    assert upload.status_code == 201, upload.text
    assert upload.json()["statement"]["issuer_id"] == issuer.id
    return int(upload.json()["statement"]["id"])


def test_upload_proposes_the_template_over_a_higher_scoring_spec(
    client: TestClient, session: Session
) -> None:
    issuer = add_layout_b_bank(session)
    add_layout_b_spec(session, issuer, score=0.99)
    statement_id = _upload(client, issuer)
    row = client.get(f"/api/statements/{statement_id}").json()
    assert row["parser_id"] == "layout_b_credit"
    assert row["layout_spec_id"] is None


def test_candidates_lead_with_auto_naming_its_pick(client: TestClient, session: Session) -> None:
    issuer = add_layout_b_bank(session)
    add_layout_b_spec(session, issuer, score=0.99)
    statement_id = _upload(client, issuer)
    rows = client.get(f"/api/statements/{statement_id}/extractors").json()
    first = rows[0]
    assert (first["kind"], first["parser_id"], first["layout_spec_id"]) == ("auto", "auto", None)
    assert first["label"].startswith("Auto-detect (best template): ")
    assert first["score"] is not None and first["score"] >= 0.8
    assert sum(1 for r in rows if r["kind"] == "auto") == 1


def test_extract_with_auto_records_the_real_parser(client: TestClient, session: Session) -> None:
    issuer = add_layout_b_bank(session)
    add_layout_b_spec(session, issuer, score=0.99)
    statement_id = _upload(client, issuer)
    response = client.post(
        f"/api/statements/{statement_id}/extract",
        json={"issuer_id": issuer.id, "parser_id": "auto", "remember": True},
    )
    assert response.status_code == 202, response.text
    assert _wait(client, response.json()["job_id"])["status"] == "done"
    session.expire_all()
    statement = session.get(Statement, statement_id)
    assert statement is not None and statement.status == "parsed"
    assert statement.parser_id == "layout_b_credit" and statement.layout_spec_id is None
    session.refresh(issuer)
    assert issuer.default_parser_id == "auto"  # the user's explicit choice is remembered


def test_extract_with_an_explicit_template_and_unknown_id(
    client: TestClient, session: Session
) -> None:
    issuer = add_layout_b_bank(session)
    statement_id = _upload(client, issuer)
    bad = client.post(
        f"/api/statements/{statement_id}/extract",
        json={"issuer_id": issuer.id, "parser_id": "nope"},
    )
    assert bad.status_code == 400
    ok = client.post(
        f"/api/statements/{statement_id}/extract",
        json={"issuer_id": issuer.id, "parser_id": "layout_b_credit"},
    )
    assert ok.status_code == 202


def test_reparse_with_auto_records_the_real_parser(client: TestClient, session: Session) -> None:
    issuer = add_layout_b_bank(session)
    spec = add_layout_b_spec(session, issuer, score=0.99)
    statement_id = _upload(client, issuer)
    # Import with the spec first, then re-import with "auto": the template wins.
    first = client.post(
        f"/api/statements/{statement_id}/extract",
        json={"issuer_id": issuer.id, "layout_spec_id": spec.id},
    )
    assert _wait(client, first.json()["job_id"])["status"] == "done"
    session.expire_all()
    statement = session.get(Statement, statement_id)
    assert statement is not None and statement.layout_spec_id == spec.id

    response = client.post(f"/api/statements/{statement_id}/reparse", json={"parser_id": "auto"})
    assert response.status_code == 202, response.text
    assert _wait(client, response.json()["job_id"])["status"] == "done"
    session.expire_all()
    statement = session.get(Statement, statement_id)
    assert statement is not None
    assert (statement.parser_id, statement.layout_spec_id) == ("layout_b_credit", None)


def test_issuer_default_parser_id(client: TestClient, session: Session) -> None:
    issuer = add_layout_b_bank(session)
    spec = add_layout_b_spec(session, issuer)
    url = f"/api/issuers/{issuer.id}"

    for value in ("layout_b_credit", "generic_table", "auto", "llm"):
        response = client.patch(url, json={"default_parser_id": value})
        assert response.status_code == 200, response.text
        body = response.json()
        assert (body["default_parser_id"], body["default_spec_id"]) == (value, None)

    # Setting a spec clears the parser, and the other way round.
    body = client.patch(url, json={"default_spec_id": spec.id}).json()
    assert (body["default_spec_id"], body["default_parser_id"]) == (spec.id, None)
    body = client.patch(url, json={"default_parser_id": "auto"}).json()
    assert (body["default_spec_id"], body["default_parser_id"]) == (None, "auto")

    assert client.patch(url, json={"default_parser_id": "nope"}).status_code == 400
    both = client.patch(url, json={"default_parser_id": "auto", "default_spec_id": spec.id})
    assert both.status_code == 400
    assert client.get("/api/issuers").json()[0]["default_parser_id"] == "auto"


def test_parsers_listing_includes_generic_flagged_as_fallback(client: TestClient) -> None:
    rows = {r["id"]: r for r in client.get("/api/parsers").json()}
    assert rows["generic_table"]["is_fallback"] is True
    assert rows["layout_b_credit"]["is_fallback"] is False
    assert "auto" not in rows
    renamed = client.put(
        "/api/parsers/generic_table/display-name", json={"display_name": "Plain table"}
    )
    assert renamed.status_code == 200 and renamed.json()["is_fallback"] is True
