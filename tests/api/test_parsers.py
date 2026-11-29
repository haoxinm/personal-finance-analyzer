"""`/api/parsers`: descriptive default labels and local display names for templates."""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from personal_finance_analyzer.db.models import TemplateName
from personal_finance_analyzer.ingest.registry import DEFAULT_LABELS, default_label


def _by_id(client: TestClient) -> dict[str, dict[str, object]]:
    response = client.get("/api/parsers")
    assert response.status_code == 200, response.text
    return {row["id"]: row for row in response.json()}


def test_every_builtin_template_has_a_descriptive_default_label(client: TestClient) -> None:
    rows = _by_id(client)
    for layout_id in (
        "layout_a_credit",
        "layout_b_credit",
        "layout_c_credit",
        "layout_d_bank",
        "layout_e_credit",
        "layout_f_credit",
        "layout_g_credit",
        "layout_h_credit",
        "layout_i_credit",
        "generic_table",
    ):
        assert layout_id in rows
        assert rows[layout_id]["default_label"] == DEFAULT_LABELS[layout_id]
        assert rows[layout_id]["default_label"] != layout_id
        assert rows[layout_id]["display_name"] is None


def test_default_label_never_names_an_issuer() -> None:
    banned = ("chase", "citi", "capital", "discover", "bank of america", "boa")
    for label in DEFAULT_LABELS.values():
        assert not any(b in label.lower() for b in banned)
    assert default_label("some_third_party") == "Some third party"


def test_set_trim_and_reset_display_name(client: TestClient, session: Session) -> None:
    put = client.put(
        "/api/parsers/layout_e_credit/display-name", json={"display_name": "  My card  "}
    )
    assert put.status_code == 200, put.text
    assert put.json()["display_name"] == "My card"
    assert _by_id(client)["layout_e_credit"]["display_name"] == "My card"
    assert session.get(TemplateName, "layout_e_credit") is not None

    renamed = client.put(
        "/api/parsers/layout_e_credit/display-name", json={"display_name": "Travel"}
    )
    assert renamed.json()["display_name"] == "Travel"

    assert client.delete("/api/parsers/layout_e_credit/display-name").status_code == 204
    assert _by_id(client)["layout_e_credit"]["display_name"] is None
    # Idempotent.
    assert client.delete("/api/parsers/layout_e_credit/display-name").status_code == 204


def test_builtin_a_to_d_and_generic_can_be_renamed(client: TestClient) -> None:
    for parser_id in ("layout_a_credit", "layout_d_bank", "generic_table"):
        response = client.put(
            f"/api/parsers/{parser_id}/display-name", json={"display_name": f"Mine {parser_id}"}
        )
        assert response.status_code == 200, response.text


def test_blank_or_overlong_names_are_rejected(client: TestClient) -> None:
    for bad in ("", "   ", "x" * 81):
        response = client.put(
            "/api/parsers/layout_e_credit/display-name", json={"display_name": bad}
        )
        assert response.status_code == 422


def test_unknown_template_is_404(client: TestClient) -> None:
    assert (
        client.put("/api/parsers/nope/display-name", json={"display_name": "x"}).status_code == 404
    )
    assert client.delete("/api/parsers/nope/display-name").status_code == 404


def test_requires_the_token(client: TestClient) -> None:
    response = client.get("/api/parsers", headers={"X-PFA-Token": "wrong"})
    assert response.status_code in (401, 403)
