from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from personal_finance_analyzer.api.services import gateway
from personal_finance_analyzer.db.models import Category, Subcategory, Transaction


def test_get_taxonomy_includes_others_uncategorized(client: TestClient) -> None:
    response = client.get("/api/taxonomy")
    assert response.status_code == 200
    categories = response.json()
    others = next(c for c in categories if c["key"] == "others")
    assert any(s["key"] == "uncategorized" for s in others["subcategories"])


def test_approve_subcategory_calls_gateway(
    client: TestClient, session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    category = session.execute(
        select(Category).where(Category.key == "online_shopping")
    ).scalar_one()
    sub = Subcategory(
        category_id=category.id,
        key="temu",
        label="Temu",
        is_dynamic=True,
        status="pending_approval",
    )
    session.add(sub)
    session.commit()

    calls: list[int] = []
    monkeypatch.setattr(
        gateway, "approve_subcategory", lambda db_session, sub_id: calls.append(sub_id)
    )

    response = client.post(f"/api/taxonomy/subcategories/{sub.id}/approve")
    assert response.status_code == 200
    assert calls == [sub.id]


def test_merge_endpoint_remaps_a_hand_edited_transaction_instead_of_resetting_it(
    client: TestClient, session: Session
) -> None:
    from tests.api.seed import add_txn, base

    category = session.execute(
        select(Category).where(Category.key == "online_shopping")
    ).scalar_one()
    source = Subcategory(
        category_id=category.id,
        key="teh_store",
        label="Teh Store",
        is_dynamic=True,
        status="pending_approval",
    )
    target = Subcategory(
        category_id=category.id,
        key="the_store",
        label="The Store",
        is_dynamic=True,
        status="active",
    )
    session.add_all([source, target])
    session.flush()
    seed = base(session)
    txn = add_txn(session, seed, 1, merchant_key="teh store")
    session.commit()

    edited = client.patch(
        f"/api/transactions/{txn.id}",
        json={"category_key": "online_shopping", "subcategory_key": "teh_store"},
    )
    assert edited.status_code == 200

    merged = client.post(
        f"/api/taxonomy/subcategories/{source.id}/merge", json={"into_id": target.id}
    )
    assert merged.status_code == 200
    assert merged.json()["archived"] is True
    assert merged.json()["merged"] is True

    session.expire_all()
    row = session.get(Transaction, txn.id)
    assert row is not None
    assert row.subcategory_id == target.id and row.category_id == category.id
    assert row.classified_by == "user" and row.needs_review is False
    shown = client.get("/api/transactions").json()["items"]
    assert [(t["category_key"], t["subcategory_key"]) for t in shown] == [
        ("online_shopping", "the_store")
    ]


# --- Editable taxonomy ----------------------------------------------------------------------------


def _taxonomy(client: TestClient, **params: object) -> list[dict[str, object]]:
    response = client.get("/api/taxonomy", params=params)  # type: ignore[arg-type]
    assert response.status_code == 200
    return response.json()  # type: ignore[no-any-return]


def test_get_taxonomy_exposes_flags_and_ids(client: TestClient) -> None:
    cats = {c["key"]: c for c in _taxonomy(client)}
    assert cats["others"]["protected"] is True and cats["others"]["origin"] == "seed"
    assert cats["online_shopping"]["dynamic"] is True
    assert cats["travel"]["archived"] is False and isinstance(cats["travel"]["id"], int)
    unc = next(s for s in cats["others"]["subcategories"] if s["key"] == "uncategorized")  # type: ignore[attr-defined]
    assert unc["protected"] is True


def test_category_crud_roundtrip(client: TestClient) -> None:
    created = client.post(
        "/api/taxonomy/categories", json={"name": "Pets", "subcategory_names": ["Vet", "Food"]}
    )
    assert created.status_code == 201
    body = created.json()
    assert (body["key"], body["origin"], body["protected"]) == ("pets", "user", False)
    assert [s["key"] for s in body["subcategories"]] == ["vet", "food"]

    assert client.post("/api/taxonomy/categories", json={"name": "pets"}).status_code == 400

    renamed = client.patch("/api/taxonomy/categories/pets", json={"name": "Pet care"})
    assert renamed.status_code == 200 and renamed.json()["name"] == "Pet care"
    assert client.patch("/api/taxonomy/categories/nope", json={"name": "X"}).status_code == 404

    keys = [c["key"] for c in _taxonomy(client)]
    reordered = client.post("/api/taxonomy/categories/reorder", json={"keys": list(reversed(keys))})
    assert reordered.status_code == 200
    assert [c["key"] for c in _taxonomy(client)] == list(reversed(keys))
    assert (
        client.post("/api/taxonomy/categories/reorder", json={"keys": keys[:2]}).status_code == 400
    )

    sub = client.post("/api/taxonomy/categories/pets/subcategories", json={"name": "Toys"})
    assert sub.status_code == 201 and sub.json()["key"] == "toys"
    moved = client.patch(
        f"/api/taxonomy/subcategories/{sub.json()['id']}", json={"category_key": "fuel"}
    )
    assert moved.status_code == 200
    assert client.get("/api/taxonomy/categories/pets/impact").json()["transactions"] == 0


def test_key_only_patch_and_move_name_collision_workflow(client: TestClient) -> None:
    created = client.post(
        "/api/taxonomy/categories", json={"name": "Key-only", "subcategory_names": ["One", "Two"]}
    )
    assert created.status_code == 201
    category = created.json()
    renamed_key = client.patch(
        f"/api/taxonomy/categories/{category['key']}", json={"key": "key_only_custom"}
    )
    assert renamed_key.status_code == 200 and renamed_key.json()["key"] == "key_only_custom"

    one, two = category["subcategories"]
    sub_key = client.patch(f"/api/taxonomy/subcategories/{one['id']}", json={"key": "first_custom"})
    assert sub_key.status_code == 200 and sub_key.json()["key"] == "first_custom"

    target = client.post(
        "/api/taxonomy/categories", json={"name": "Key target", "subcategory_names": ["Two"]}
    ).json()
    blocked = client.patch(
        f"/api/taxonomy/subcategories/{two['id']}",
        json={"category_key": target["key"], "key": "second_custom"},
    )
    assert blocked.status_code == 409
    assert "already has a subcategory named" in blocked.json()["detail"]["message"]
    moved = client.patch(
        f"/api/taxonomy/subcategories/{two['id']}",
        json={"category_key": target["key"], "key": "second_custom", "name": "Second"},
    )
    assert moved.status_code == 200
    assert moved.json()["key"] == "second_custom" and moved.json()["name"] == "Second"


def test_archive_in_use_category_returns_409_with_counts_then_reassigns(
    client: TestClient, session: Session
) -> None:
    from tests.api.seed import add_txn, base

    seed = base(session)
    txn = add_txn(session, seed, 1, category=("cash", "atm_withdrawal"))
    session.commit()

    impact = client.get("/api/taxonomy/categories/cash/impact").json()
    assert impact["transactions"] == 1

    blocked = client.delete("/api/taxonomy/categories/cash")
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["transactions"] == 1

    done = client.delete(
        "/api/taxonomy/categories/cash",
        params={"reassign_category": "others", "reassign_subcategory": "uncategorized"},
    )
    assert done.status_code == 200 and done.json()["archived"] is True
    assert done.json()["merged"] is False
    assert "cash" not in [c["key"] for c in _taxonomy(client)]
    assert "cash" in [c["key"] for c in _taxonomy(client, include_archived=True)]
    session.expire_all()
    session.refresh(txn)
    assert txn.category_id is not None

    assert client.delete("/api/taxonomy/categories/others").status_code == 409


def test_merge_category_endpoint(client: TestClient) -> None:
    merged = client.post(
        "/api/taxonomy/categories/insurance/merge", json={"into_key": "maintenance"}
    )
    assert merged.status_code == 200 and merged.json()["archived"] is True
    assert merged.json()["merged"] is True
    assert (
        client.post(
            "/api/taxonomy/categories/others/merge", json={"into_key": "travel"}
        ).status_code
        == 409
    )
    assert (
        client.post(
            "/api/taxonomy/categories/travel/merge", json={"into_key": "travel"}
        ).status_code
        == 400
    )


def test_archive_subcategory_endpoint(client: TestClient, session: Session) -> None:
    sub = session.execute(select(Subcategory).where(Subcategory.key == "sewer")).scalar_one()
    other = session.execute(select(Subcategory).where(Subcategory.key == "water")).scalar_one()
    response = client.delete(
        f"/api/taxonomy/subcategories/{sub.id}", params={"reassign_to_id": other.id}
    )
    assert response.status_code == 200 and response.json()["archived"] is True
    assert response.json()["merged"] is False
    assert response.json()["merged_into"] == str(other.id)
    assert client.delete("/api/taxonomy/subcategories/999999").status_code == 404
    unc = session.execute(
        select(Subcategory).where(Subcategory.key == "uncategorized")
    ).scalar_one()
    assert client.delete(f"/api/taxonomy/subcategories/{unc.id}").status_code == 409


def test_rules_and_transactions_reject_archived_pairs(client: TestClient, session: Session) -> None:
    from tests.api.seed import add_txn, base

    seed = base(session)
    txn = add_txn(session, seed, 1)
    session.commit()
    assert client.delete("/api/taxonomy/categories/cash").status_code == 200  # unused: no target
    rule = client.post(
        "/api/rules",
        json={
            "pattern": "atm",
            "match_type": "contains",
            "category_key": "cash",
            "subcategory_key": "atm_withdrawal",
        },
    )
    assert rule.status_code == 400
    patched = client.patch(
        f"/api/transactions/{txn.id}",
        json={"category_key": "cash", "subcategory_key": "atm_withdrawal"},
    )
    assert patched.status_code == 400

    sub = session.execute(select(Subcategory).where(Subcategory.key == "sewer")).scalar_one()
    assert client.delete(f"/api/taxonomy/subcategories/{sub.id}").status_code == 200
    again = client.post(
        "/api/rules",
        json={
            "pattern": "sewer",
            "match_type": "contains",
            "category_key": "utilities",
            "subcategory_key": "sewer",
        },
    )
    assert again.status_code == 400


def test_merge_endpoint_maps_errors_to_4xx(client: TestClient, session: Session) -> None:
    solo = gateway.create_category(session, "Solo4", None)
    only = (
        session.execute(select(Subcategory).join(Category).where(Category.key == solo.key))
        .scalars()
        .first()
    )
    assert only is not None
    target = session.execute(
        select(Subcategory)
        .join(Category)
        .where(Category.key == "fuel", Subcategory.key == "gasoline")
    ).scalar_one()
    session.commit()
    resp = client.post(f"/api/taxonomy/subcategories/{only.id}/merge", json={"into_id": target.id})
    assert resp.status_code == 409
    resp = client.post(f"/api/taxonomy/subcategories/{only.id}/merge", json={"into_id": 999_999})
    assert resp.status_code == 404
    resp = client.post(f"/api/taxonomy/subcategories/{target.id}/approve")
    assert resp.status_code == 409
    assert client.post("/api/taxonomy/subcategories/999999/approve").status_code == 404
