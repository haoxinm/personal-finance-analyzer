from __future__ import annotations

from fastapi.testclient import TestClient


def test_create_rule_validates_taxonomy_keys(client: TestClient) -> None:
    response = client.post(
        "/api/rules",
        json={"pattern": "TRADER JOES", "category_key": "nope", "subcategory_key": "nope"},
    )
    assert response.status_code == 400


def test_create_update_delete_rule(client: TestClient) -> None:
    created = client.post(
        "/api/rules",
        json={
            "pattern": "TRADER JOES",
            "category_key": "grocery",
            "subcategory_key": "grocery_stores",
        },
    )
    assert created.status_code == 201
    rule = created.json()
    assert rule["category_key"] == "grocery"

    updated = client.patch(f"/api/rules/{rule['id']}", json={"pattern": "TRADER JOE'S"})
    assert updated.status_code == 200
    assert updated.json()["pattern"] == "TRADER JOE'S"

    listing = client.get("/api/rules")
    assert any(r["id"] == rule["id"] for r in listing.json())

    deleted = client.delete(f"/api/rules/{rule['id']}")
    assert deleted.status_code == 204


def test_update_missing_rule_is_404(client) -> None:  # type: ignore[no-untyped-def]
    response = client.patch("/api/rules/999999", json={"pattern": "x"})
    assert response.status_code == 404


def test_delete_missing_rule_is_404(client) -> None:  # type: ignore[no-untyped-def]
    response = client.delete("/api/rules/999999")
    assert response.status_code == 404


def test_kind_update_can_be_cleared_without_affecting_omitted_kind(client: TestClient) -> None:
    created = client.post(
        "/api/rules",
        json={
            "pattern": "EXAMPLE SHOP",
            "category_key": "grocery",
            "subcategory_key": "grocery_stores",
            "kind": "fee",
        },
    )
    rule_id = created.json()["id"]
    assert (
        client.patch(f"/api/rules/{rule_id}", json={"pattern": "EXAMPLE"}).json()["kind"] == "fee"
    )
    assert client.patch(f"/api/rules/{rule_id}", json={"kind": None}).json()["kind"] is None


def test_rule_created_for_transaction_owner_is_scoped(client: TestClient) -> None:
    user = client.post("/api/users", json={"name": "Rule owner"}).json()
    body = {
        "pattern": "EXAMPLE SHOP",
        "category_key": "grocery",
        "subcategory_key": "grocery_stores",
        "user_id": user["id"],
    }
    rule = client.post("/api/rules", json=body).json()
    assert rule["user_id"] == user["id"]
    assert not client.get(f"/api/rules/{rule['id']}/apply-preview").json()["all_users"]
    invalid = client.post("/api/rules", json={**body, "user_id": -1})
    assert invalid.status_code == 400
