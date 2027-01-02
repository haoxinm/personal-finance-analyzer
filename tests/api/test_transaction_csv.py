"""Transaction CSV uploads through the real statement persistence and classification pipeline."""

from __future__ import annotations

from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from personal_finance_analyzer.db.models import Account, Issuer, Statement, Transaction, User

_HEADER = b"Trans. Date,Post Date,Description,Amount,Category\n"
_PURCHASE = b'03/19/2024,03/20/2024,"Synthetic Market, North",24.56,Groceries\n'
_PAYMENT = b"03/20/2024,03/21/2024,Card auto pay,-13.45,Payments\n"


def _upload(client: TestClient, body: bytes, user_id: int, **form: str) -> Response:
    return client.post(
        "/api/statements/csv",
        data={"user_id": str(user_id), **form},
        files={"file": ("test-transactions.csv", body, "text/csv")},
    )


def test_discover_overlapping_exports_preserve_real_duplicate_rows(
    client: TestClient, session: Session
) -> None:
    owner = User(name="Test Owner")
    session.add(owner)
    session.commit()
    source = _HEADER + _PURCHASE + _PURCHASE + _PAYMENT
    first = _upload(client, b"\xef\xbb\xbf" + source, owner.id)
    assert first.status_code == 201, first.text
    first_result = first.json()
    assert first_result["inserted"] == first_result["parsed_count"] == 3
    duplicate = _upload(client, b"\xef\xbb\xbf" + source, owner.id)
    assert duplicate.json() == {
        **first_result,
        "duplicate": True,
        "inserted": 0,
        "skipped_duplicates": 3,
    }

    overlaps = _upload(client, source + _PURCHASE, owner.id)
    assert overlaps.status_code == 201, overlaps.text
    assert overlaps.json()["inserted"] == 1
    assert overlaps.json()["skipped_duplicates"] == 3
    assert overlaps.json()["account_id"] == first_result["account_id"]

    statement = client.get(f"/api/statements/{first_result['statement_id']}").json()
    assert statement["status"] == "parsed"
    assert statement["period_start"] == "2024-03-20"
    assert statement["period_end"] == "2024-03-21"
    assert not statement["has_pdf"]
    assert not statement["pdf_missing"]
    rows = list(session.scalars(select(Transaction).order_by(Transaction.id)))
    assert [row.amount_minor for row in rows] == [2456, 2456, -1345, 2456]
    assert rows[0].transaction_date == "2024-03-19"
    assert rows[0].posted_date == "2024-03-20"
    assert rows[0].issuer_category == "Groceries"
    assert rows[0].category_id is not None
    assert rows[2].kind == "payment"
    assert not rows[2].is_spend


def test_generic_csv_sign_convention_and_owner_validation(
    client: TestClient, session: Session
) -> None:
    owner = User(name="Owner A")
    other = User(name="Owner B")
    issuer = Issuer(name="Sample Institution", slug="test-institution")
    session.add_all([owner, other, issuer])
    session.flush()
    account_a = Account(
        user_id=owner.id, issuer_id=issuer.id, account_type="checking", display_name="Account A"
    )
    account_b = Account(
        user_id=other.id, issuer_id=issuer.id, account_type="checking", display_name="Account B"
    )
    session.add_all([account_a, account_b])
    session.commit()

    generic = (
        b"Date;Payee;Amount\n2025-03-11;Synthetic Example;($42.17)\n2025-03-12;Tiny Charge;-.50\n"
    )
    assert _upload(client, generic, owner.id, account_id=str(account_a.id)).status_code == 400
    direction = {"amount_direction": "positive_income"}
    bad_owner = _upload(client, generic, owner.id, account_id=str(account_b.id), **direction)
    assert bad_owner.status_code == 400
    assert not list(session.scalars(select(Statement)))
    first = _upload(client, generic, owner.id, account_id=str(account_a.id), **direction)
    second = _upload(client, generic, other.id, account_id=str(account_b.id), **direction)
    assert first.status_code == second.status_code == 201
    assert not second.json()["duplicate"]
    assert second.json()["inserted"] == 2
    assert list(session.scalars(select(Transaction.amount_minor).order_by(Transaction.id))) == [
        4217,
        50,
        4217,
        50,
    ]

    bank_export = (
        b"Date,Payee,Debit,Credit\n2025-03-13,Transit,1.20,\n"
        b"2025-03-14,Transfer,,80\n2025-03-15,Empty,0.00,\n"
    )
    split = _upload(client, bank_export, owner.id, account_id=str(account_a.id))
    assert split.status_code == 201, split.text
    assert split.json()["inserted"] == 2
    assert list(session.scalars(select(Transaction.amount_minor).order_by(Transaction.id)))[
        -2:
    ] == [120, -8000]


def test_invalid_row_does_not_import_other_rows(client: TestClient, session: Session) -> None:
    owner = User(name="Test Owner")
    session.add(owner)
    session.commit()
    source = _HEADER + _PURCHASE + b"03/20/2024,03/21/2024,Synthetic Merchant,invalid,Food\n"
    response = _upload(client, source, owner.id)
    assert response.status_code == 400
    assert response.json() == {"detail": "CSV row 3 has an invalid amount."}
    assert not list(session.scalars(select(Account)))
    assert not list(session.scalars(select(Transaction)))


def test_csv_file_fingerprint_follows_a_statement_move(
    client: TestClient, session: Session
) -> None:
    first_owner = User(name="First Owner")
    next_owner = User(name="Next Owner")
    session.add_all([first_owner, next_owner])
    session.commit()
    source = _HEADER + _PURCHASE
    first = _upload(client, source, first_owner.id)
    assert first.status_code == 201, first.text
    first_statement = first.json()["statement_id"]
    moved = client.patch(f"/api/statements/{first_statement}", json={"user_id": next_owner.id})
    assert moved.status_code == 200, moved.text

    duplicate = _upload(client, source, next_owner.id)
    assert duplicate.json()["duplicate"]
    assert duplicate.json()["statement_id"] == first_statement
    reimported = _upload(client, source, first_owner.id)
    assert reimported.status_code == 201, reimported.text
    assert reimported.json()["inserted"] == 1
    assert reimported.json()["statement_id"] != first_statement
