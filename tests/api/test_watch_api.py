"""`/api/watch/*` and the `[watch]` part of `/api/settings`."""

from __future__ import annotations

import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from personal_finance_analyzer.config import load_file_settings, load_settings
from personal_finance_analyzer.core.paths import documents_dir
from personal_finance_analyzer.db.models import User, WatchedFile
from personal_finance_analyzer.watch.scanner import FolderScanner
from personal_finance_analyzer.watch.service import WatchService
from tests.watch.support import add_bank, add_person, put_pdf_bytes, put_statement, put_tax

STATEMENT = "Alex/Statements/Fixture Bank/jan.pdf"


def _watch(app: FastAPI) -> WatchService:
    service: WatchService = app.state.watch
    return service


def _no_wait(app: FastAPI) -> None:
    """Scans in these tests treat new files as settled at once (no real pause)."""
    scanner: FolderScanner = _watch(app).scanner
    scanner._sleep = lambda _s: None


def _scan(client: TestClient, app: FastAPI) -> dict[str, object]:
    response = client.post("/api/watch/scan")
    assert response.status_code == 202
    assert _watch(app).wait_idle(30)
    status: dict[str, object] = client.get("/api/watch/status").json()
    return status


@pytest.fixture
def alex(session: Session) -> User:
    add_bank(session)
    return add_person(session, "Alex", default=True)


def test_status_when_nothing_has_run(client: TestClient) -> None:
    body = client.get("/api/watch/status").json()
    assert body["enabled"] is False
    assert body["interval_seconds"] == 60
    assert body["documents_dir"] == str(documents_dir())
    assert body["running"] is False and body["last_scan"] is None and body["next_scan_at"] is None


def test_problem_summary_detects_replacements_at_the_same_count(
    client: TestClient, session: Session, alex: User
) -> None:
    blair = add_person(session, "Blair")
    own = WatchedFile(
        path="private.pdf", size_bytes=1, mtime_ns=1, outcome="failed", user_id=alex.id
    )
    other = WatchedFile(
        path="other.pdf", size_bytes=1, mtime_ns=1, outcome="ignored", user_id=blair.id
    )
    session.add_all([own, other])
    session.commit()

    def summary(user_id: int) -> dict[str, object]:
        return client.get("/api/watch/problems", params={"user_id": user_id}).json()

    before = summary(alex.id)
    assert before["total"] == summary(blair.id)["total"] == 1
    assert set(before) == {"total", "version"}
    own.last_seen = "2026-03-01T00:00:00+00:00"
    other.mtime_ns = 2
    session.commit()
    assert summary(alex.id) == before

    own.mtime_ns = 2
    session.commit()
    updated = summary(alex.id)
    assert updated["total"] == before["total"]
    assert updated["version"] != before["version"]

    own.dismissed_at = "2026-03-02T00:00:00+00:00"
    session.add(
        WatchedFile(
            path="replacement.pdf", size_bytes=1, mtime_ns=2, outcome="failed", user_id=alex.id
        )
    )
    session.commit()
    replacement = summary(alex.id)
    assert replacement["total"] == updated["total"]
    assert replacement["version"] != updated["version"]


def test_scan_now_imports_and_the_status_and_lists_report_it(
    client: TestClient, app_instance: FastAPI, alex: User, session: Session
) -> None:
    _no_wait(app_instance)
    put_statement(STATEMENT)
    put_tax("Alex/Tax/2024/W-2.pdf")
    put_statement("Taylor/Statements/jan.pdf", "fx")
    started = client.post("/api/watch/scan").json()
    assert started["started"] is True
    assert _watch(app_instance).wait_idle(30)
    status = client.get("/api/watch/status").json()
    last = status["last_scan"]
    assert (last["imported"], last["failed"], last["scanned"]) == (2, 1, 3)
    assert status["running"] is False and status["problem"] is None

    recent = client.get("/api/watch/files").json()
    assert recent["total"] == 2
    kinds = {f["path"]: f["kind"] for f in recent["items"]}
    assert kinds == {STATEMENT: "statement", "Alex/Tax/2024/W-2.pdf": "tax"}
    statement_row = next(f for f in recent["items"] if f["kind"] == "statement")
    assert statement_row["statement_id"] is not None and statement_row["outcome"] == "imported"
    tax_row = next(f for f in recent["items"] if f["kind"] == "tax")
    assert tax_row["tax_document_id"] is not None

    problems = client.get("/api/watch/files", params={"view": "problems"}).json()
    assert problems["total"] == 1
    (problem,) = problems["items"]
    assert problem["path"] == "Taylor/Statements/jan.pdf"
    assert problem["code"] == "unknown_person" and problem["folder_person"] == "Taylor"
    assert "Taylor" in problem["hint"]


def test_retry_clears_a_problem_and_the_next_scan_tries_again(
    client: TestClient, app_instance: FastAPI, alex: User, session: Session
) -> None:
    _no_wait(app_instance)
    put_pdf_bytes("Alex/Statements/Bank/broken.pdf", b"%PDF-1.4\nnot a pdf\n%%EOF\n")
    _scan(client, app_instance)
    (problem,) = client.get("/api/watch/files", params={"view": "problems"}).json()["items"]
    first_seen = problem["last_seen"]
    assert client.post(f"/api/watch/files/{problem['id']}/retry").status_code == 204
    assert client.get("/api/watch/files", params={"view": "problems"}).json()["total"] == 0
    time.sleep(0.01)
    _scan(client, app_instance)
    (again,) = client.get("/api/watch/files", params={"view": "problems"}).json()["items"]
    assert again["path"] == problem["path"] and again["last_seen"] > first_seen


def test_retry_of_something_that_is_not_a_problem_is_404(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    _no_wait(app_instance)
    put_statement(STATEMENT)
    _scan(client, app_instance)
    (done,) = client.get("/api/watch/files").json()["items"]
    assert client.post(f"/api/watch/files/{done['id']}/retry").status_code == 404
    assert client.post("/api/watch/files/9999/retry").status_code == 404


def test_deleting_a_folder_imported_statement_keeps_the_pdf_unless_asked(
    client: TestClient, app_instance: FastAPI, alex: User, session: Session
) -> None:
    _no_wait(app_instance)
    pdf = put_statement(STATEMENT)
    _scan(client, app_instance)
    (statement,) = client.get("/api/statements").json()

    assert client.delete(f"/api/statements/{statement['id']}").status_code == 204
    assert pdf.is_file()  # the user's file stays by default
    (ignored,) = client.get("/api/watch/files", params={"view": "problems"}).json()["items"]
    assert ignored["outcome"] == "ignored" and ignored["code"] == "deleted_in_app"
    _scan(client, app_instance)
    assert client.get("/api/statements").json() == []  # and is not imported again at once

    # "Import again" (the Retry call) brings it back; this time the PDF goes with the row.
    assert client.post(f"/api/watch/files/{ignored['id']}/retry").status_code == 204
    _scan(client, app_instance)
    (again,) = client.get("/api/statements").json()
    response = client.delete(f"/api/statements/{again['id']}", params={"delete_pdf": True})
    assert response.status_code == 204
    assert not pdf.exists()


def test_deleting_a_folder_imported_tax_document_keeps_the_pdf_unless_asked(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    _no_wait(app_instance)
    pdf = put_tax("Alex/Tax/2024/W-2.pdf")
    _scan(client, app_instance)
    (doc,) = client.get("/api/tax/documents").json()
    assert doc["pdf_in_place"] is True and doc["has_pdf"] is True

    assert client.delete(f"/api/tax/documents/{doc['id']}").status_code == 204
    assert pdf.is_file()
    _scan(client, app_instance)
    assert client.get("/api/tax/documents").json() == []

    (ignored,) = client.get("/api/watch/files", params={"view": "problems"}).json()["items"]
    client.post(f"/api/watch/files/{ignored['id']}/retry")
    _scan(client, app_instance)
    (again,) = client.get("/api/tax/documents").json()
    response = client.delete(f"/api/tax/documents/{again['id']}", params={"delete_pdf": True})
    assert response.status_code == 204 and not pdf.exists()


def test_the_file_list_is_limited_and_validated(client: TestClient) -> None:
    assert client.get("/api/watch/files", params={"limit": 0}).status_code == 422
    assert client.get("/api/watch/files", params={"view": "nope"}).status_code == 422
    assert client.get("/api/watch/files", params={"user_id": "unknown"}).status_code == 422
    assert client.get("/api/watch/files", params={"limit": 1}).json() == {"items": [], "total": 0}


@pytest.mark.parametrize(
    ("view", "outcomes", "dismissed"),
    [
        ("recent", ("imported", "known"), False),
        ("problems", ("failed", "ignored"), False),
        ("dismissed", ("failed", "ignored"), True),
    ],
)
def test_watch_lists_scope_items_and_totals_before_the_limit(
    client: TestClient,
    session: Session,
    alex: User,
    view: str,
    outcomes: tuple[str, str],
    dismissed: bool,
) -> None:
    blair = add_person(session, "Blair")
    for index, user_id in enumerate((alex.id, alex.id, blair.id, None), start=1):
        seen = f"2026-03-0{index}T00:00:00+00:00"
        session.add(
            WatchedFile(
                path=f"synthetic-{index}.pdf",
                size_bytes=1,
                mtime_ns=1,
                outcome=outcomes[index % 2],
                user_id=user_id,
                last_seen=seen,
                dismissed_at=seen if dismissed else None,
            )
        )
    session.commit()

    params = {"view": view, "limit": 1}
    own = client.get("/api/watch/files", params={**params, "user_id": alex.id}).json()
    assert own["total"] == 2
    assert [item["path"] for item in own["items"]] == ["synthetic-2.pdf"]

    other = client.get("/api/watch/files", params={**params, "user_id": blair.id}).json()
    assert other["total"] == 1
    assert [item["path"] for item in other["items"]] == ["synthetic-3.pdf"]

    everyone = client.get("/api/watch/files", params=params).json()
    assert everyone["total"] == 4
    assert [(item["path"], item["user_id"]) for item in everyone["items"]] == [
        ("synthetic-4.pdf", None)
    ]


def test_a_second_scan_request_while_one_runs_does_not_start_another(
    client: TestClient, app_instance: FastAPI
) -> None:
    service = _watch(app_instance)
    with service._lock:
        service._running = True
    try:
        body = client.post("/api/watch/scan").json()
        assert body["started"] is False and body["status"]["running"] is True
    finally:
        with service._lock:
            service._running = False


def test_the_watch_endpoints_need_the_api_token(app_instance: FastAPI) -> None:
    with TestClient(
        app_instance, base_url="http://127.0.0.1", headers={"Host": "127.0.0.1"}
    ) as bare:
        assert bare.get("/api/watch/status").status_code in (401, 403)
        assert bare.post("/api/watch/scan").status_code in (401, 403)


# ----------------------------------------------------------------------------- settings


def test_settings_carry_the_watch_section_and_the_folder(client: TestClient) -> None:
    body = client.get("/api/settings").json()
    assert body["watch"] == {
        "enabled": False,
        "interval_seconds": 60,
        "watched_folder": str(documents_dir()),
    }


def test_the_watch_settings_round_trip(client: TestClient, app_instance: FastAPI) -> None:
    body = client.get("/api/settings").json()
    body["watch"] = {"enabled": True, "interval_seconds": 300}
    saved = client.put("/api/settings", json=body).json()
    assert saved["watch"]["enabled"] is True and saved["watch"]["interval_seconds"] == 300
    watch = load_file_settings().watch
    assert (watch.enabled, watch.interval_seconds) == (True, 300)
    assert client.get("/api/watch/status").json()["enabled"] is True


def test_the_interval_is_clamped_by_the_api(client: TestClient) -> None:
    body = client.get("/api/settings").json()
    body["watch"] = {"enabled": False, "interval_seconds": 2}
    assert client.put("/api/settings", json=body).json()["watch"]["interval_seconds"] == 10


def test_an_older_client_that_omits_watch_keeps_the_saved_value(client: TestClient) -> None:
    body = client.get("/api/settings").json()
    body["watch"] = {"enabled": True, "interval_seconds": 120}
    client.put("/api/settings", json=body)
    older = client.get("/api/settings").json()
    del older["watch"]
    assert client.put("/api/settings", json=older).status_code == 200
    assert load_settings().watch.enabled is True and load_settings().watch.interval_seconds == 120


def test_an_environment_override_is_reported_and_never_written_to_the_file(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PFA_WATCH_ENABLED", "true")
    body = client.get("/api/settings").json()
    assert body["watch"]["enabled"] is True and "watch.enabled" in body["env_overrides"]
    body["watch"]["enabled"] = False  # the UI cannot change it...
    saved = client.put("/api/settings", json=body).json()
    assert saved["watch"]["enabled"] is True  # ...the environment still decides,
    monkeypatch.delenv("PFA_WATCH_ENABLED")
    assert load_file_settings().watch.enabled is False  # ...and the file kept its own value


def test_the_service_starts_and_stops_with_the_app(app_instance: FastAPI) -> None:
    service = _watch(app_instance)
    assert service._thread is None  # create_app alone starts nothing
    with TestClient(app_instance, base_url="http://127.0.0.1"):
        assert service._thread is not None
    assert service._thread is None


# ----------------------------------------------------------------------------- dismiss

BROKEN = "Alex/Statements/Bank/broken.pdf"


def _problems(client: TestClient, view: str = "problems") -> list[dict[str, object]]:
    items: list[dict[str, object]] = client.get("/api/watch/files", params={"view": view}).json()[
        "items"
    ]
    return items


def _one_broken(client: TestClient, app: FastAPI) -> int:
    _no_wait(app)
    put_pdf_bytes(BROKEN, b"%PDF-1.4\nnot a pdf\n%%EOF\n")
    _scan(client, app)
    (problem,) = _problems(client)
    assert problem["dismissed_at"] is None
    return int(str(problem["id"]))


def test_dismissing_a_problem_moves_it_to_the_dismissed_view(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    file_id = _one_broken(client, app_instance)
    assert client.post(f"/api/watch/files/{file_id}/dismiss").status_code == 204
    assert _problems(client) == []
    assert client.get("/api/watch/files", params={"view": "problems"}).json()["total"] == 0
    (dismissed,) = _problems(client, "dismissed")
    assert dismissed["id"] == file_id and dismissed["dismissed_at"] is not None
    assert client.get("/api/watch/files", params={"view": "dismissed"}).json()["total"] == 1

    assert client.post(f"/api/watch/files/{file_id}/undismiss").status_code == 204
    assert len(_problems(client)) == 1 and _problems(client, "dismissed") == []


def test_an_unchanged_dismissed_file_stays_dismissed_across_scans(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    file_id = _one_broken(client, app_instance)
    client.post(f"/api/watch/files/{file_id}/dismiss")
    time.sleep(0.01)
    _scan(client, app_instance)
    _scan(client, app_instance)
    assert _problems(client) == []
    assert len(_problems(client, "dismissed")) == 1


def test_a_changed_dismissed_file_shows_again(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    file_id = _one_broken(client, app_instance)
    client.post(f"/api/watch/files/{file_id}/dismiss")
    put_pdf_bytes(BROKEN, b"%PDF-1.4\nstill not a pdf, but different\n%%EOF\n")
    _scan(client, app_instance)
    (again,) = _problems(client)
    assert again["path"] == BROKEN and again["dismissed_at"] is None
    assert _problems(client, "dismissed") == []


def test_retry_of_a_dismissed_problem_shows_it_again_after_the_next_scan(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    file_id = _one_broken(client, app_instance)
    client.post(f"/api/watch/files/{file_id}/dismiss")
    assert client.post(f"/api/watch/files/{file_id}/retry").status_code == 204
    assert _problems(client, "dismissed") == []
    _scan(client, app_instance)
    (again,) = _problems(client)
    assert again["dismissed_at"] is None


def test_dismissing_something_that_is_not_a_problem_is_404(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    _no_wait(app_instance)
    put_statement(STATEMENT)
    _scan(client, app_instance)
    (done,) = client.get("/api/watch/files").json()["items"]
    assert client.post(f"/api/watch/files/{done['id']}/dismiss").status_code == 404
    assert client.post(f"/api/watch/files/{done['id']}/undismiss").status_code == 404
    assert client.post("/api/watch/files/9999/dismiss").status_code == 404
    assert client.post("/api/watch/files/9999/undismiss").status_code == 404


def test_dismiss_all_counts_what_it_dismissed(
    client: TestClient, app_instance: FastAPI, alex: User
) -> None:
    _no_wait(app_instance)
    put_pdf_bytes(BROKEN, b"%PDF-1.4\nnot a pdf\n%%EOF\n")
    put_pdf_bytes("Alex/Statements/Bank/broken2.pdf", b"%PDF-1.4\nnor this\n%%EOF\n")
    _scan(client, app_instance)
    assert len(_problems(client)) == 2
    assert client.post("/api/watch/files/dismiss-all").json() == {"dismissed": 2}
    assert _problems(client) == [] and len(_problems(client, "dismissed")) == 2
    assert client.post("/api/watch/files/dismiss-all").json() == {"dismissed": 0}


def test_scoped_dismiss_all_leaves_other_people_and_unassigned_problems_active(
    client: TestClient, session: Session, alex: User
) -> None:
    blair = add_person(session, "Blair")
    for index, (outcome, user_id) in enumerate(
        (("failed", alex.id), ("ignored", alex.id), ("failed", blair.id), ("ignored", None)),
        start=1,
    ):
        session.add(
            WatchedFile(
                path=f"synthetic-{index}.pdf",
                size_bytes=1,
                mtime_ns=1,
                outcome=outcome,
                user_id=user_id,
            )
        )
    session.commit()

    url = "/api/watch/files/dismiss-all"
    assert client.post(url, params={"user_id": alex.id}).json() == {"dismissed": 2}
    assert client.post(url, params={"user_id": alex.id}).json() == {"dismissed": 0}
    assert {item["user_id"] for item in _problems(client)} == {blair.id, None}
    assert {item["user_id"] for item in _problems(client, "dismissed")} == {alex.id}

    assert client.post(url).json() == {"dismissed": 2}
    assert _problems(client) == []


def test_the_dismiss_endpoints_need_the_api_token(app_instance: FastAPI) -> None:
    with TestClient(
        app_instance, base_url="http://127.0.0.1", headers={"Host": "127.0.0.1"}
    ) as bare:
        for path in ("1/dismiss", "1/undismiss", "dismiss-all"):
            assert bare.post(f"/api/watch/files/{path}").status_code in (401, 403)
