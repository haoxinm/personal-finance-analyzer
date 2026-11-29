"""`POST /api/analytics/query`: parsed custom-panel expressions (analytics/custom_query.py)."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from personal_finance_analyzer.analytics import custom_query as cq
from personal_finance_analyzer.db.models import Account, Issuer, Statement, User, utcnow_iso
from tests.api.seed import add_txn

# --- AST builders ------------------------------------------------------------------------------


def agg(fn: str, metric: str, *where: dict[str, Any]) -> dict[str, Any]:
    return {"type": "agg", "fn": fn, "metric": metric, "where": list(where)}


def cond(field: str, op: str, *values: Any) -> dict[str, Any]:
    return {"field": field, "op": op, "values": list(values)}


def binop(op: str, left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    return {"type": "bin", "op": op, "left": left, "right": right}


def num(value: float) -> dict[str, Any]:
    return {"type": "num", "value": value}


SUM_SPEND = agg("sum", "spend")


def run(
    client: TestClient,
    expr: dict[str, Any],
    *,
    group_by: list[str] | None = None,
    where: list[dict[str, Any]] | None = None,
    top: int | None = None,
    rollup: bool = False,
    partition_by: str | None = None,
    scope: dict[str, Any] | None = None,
) -> Any:
    return client.post(
        "/api/analytics/query",
        json={
            "query": {
                "expr": expr,
                "group_by": group_by or [],
                "where": where or [],
                "top": top,
                "rollup": rollup,
                "partition_by": partition_by,
            },
            "scope": scope or {},
        },
    )


def by_label(body: dict[str, Any]) -> dict[tuple[str, ...], float | None]:
    return {tuple(r["labels"]): r["value"] for r in body["rows"]}


@pytest.fixture
def seeded(session: Session) -> dict[str, int]:
    """Alex (card A, card B) and Sam (card C): January and February spend, a refund, an excluded
    row and a EUR row, plus an uncategorised purchase."""
    alex = User(name="Alex", is_default=True)
    sam = User(name="Sam")
    issuer = Issuer(name="Examplebank", slug="examplebank", match_terms="[]")
    session.add_all([alex, sam, issuer])
    session.flush()
    accounts = [
        Account(
            user_id=u.id, issuer_id=issuer.id, account_type="credit", display_name=n, mask=n[-1]
        )
        for u, n in ((alex, "Card A"), (alex, "Card B"), (sam, "Card C"))
    ]
    session.add_all(accounts)
    session.flush()
    statement = Statement(
        account_id=accounts[0].id,
        file_sha256="f" * 64,
        original_name="s.pdf",
        status="parsed",
        ingested_at=utcnow_iso(),
    )
    session.add(statement)
    session.flush()
    base = (alex, accounts, statement)

    def row(
        amount: int, category: tuple[str, str] | None, merchant: str, **extra: Any
    ) -> dict[str, Any]:
        return {"amount_minor": amount, "category": category, "merchant_key": merchant, **extra}

    rows: list[dict[str, Any]] = [
        row(5000, ("restaurant", "dine_in"), "chipotle"),
        row(2500, ("restaurant", "delivery"), "doordash"),
        row(12000, ("grocery", "wholesale_clubs"), "costco whse"),
        row(4000, ("grocery", "grocery_stores"), "trader joes"),
        row(8000, ("grocery", "wholesale_clubs"), "costco whse", posted_date="2026-02-10"),
        row(3000, ("restaurant", "dine_in"), "chipotle", posted_date="2026-02-03", account=1),
        row(
            -1500,
            ("grocery", "grocery_stores"),
            "trader joes",
            kind="refund",
            posted_date="2026-02-12",
        ),
        row(700, None, "mystery shop", posted_date="2026-02-14"),
        row(99999, ("restaurant", "dine_in"), "ghost"),
    ]
    for i, kw in enumerate(rows):
        txn = add_txn(session, base, i, **kw)
        if kw["merchant_key"] == "ghost":
            txn.excluded = True
    # Sam's spend.
    sam_base = (sam, [accounts[2]], statement)
    sam_txn = add_txn(
        session,
        sam_base,
        100,
        amount_minor=6000,
        category=("restaurant", "dine_in"),
        merchant_key="chipotle",
        posted_date="2026-01-20",
    )
    sam_txn.account_id = accounts[2].id
    eur = add_txn(
        session,
        base,
        101,
        amount_minor=777,
        category=("grocery", "grocery_stores"),
        merchant_key="euro market",
    )
    eur.currency = "EUR"
    session.commit()
    return {"alex": alex.id, "sam": sam.id, "card_a": accounts[0].id, "card_c": accounts[2].id}


# Alex + Sam USD spend: restaurant 5000+2500+3000+6000 = 16500, grocery 12000+4000+8000-1500 = 22500,
# uncategorised 700. Total 39700. (The excluded row and the EUR row are in no total.)
TOTAL = 39700


def test_total_matches_existing_summary(client: TestClient, seeded: dict[str, int]) -> None:
    summary = client.get(
        "/api/analytics/summary", params={"granularity": "all", "group_by": ["period"]}
    )
    expected = sum(r["total_minor"] for r in summary.json())
    assert expected == TOTAL
    body = run(client, SUM_SPEND).json()
    assert body["unit"] == "money"
    assert body["rows"] == [{"keys": [], "labels": [], "value": float(TOTAL)}]


def test_group_by_category_matches_summary_and_uses_labels(
    client: TestClient, seeded: dict[str, int]
) -> None:
    summary = client.get(
        "/api/analytics/summary", params={"granularity": "all", "group_by": ["category"]}
    ).json()
    expected = {r["category"]: r["total_minor"] for r in summary}
    body = run(client, SUM_SPEND, group_by=["category"]).json()
    got = {r["keys"][0]: r["value"] for r in body["rows"]}
    assert got == {k: float(v) for k, v in expected.items()}
    labels = by_label(body)
    assert labels[("Restaurant",)] == 16500
    assert labels[("Uncategorized",)] == 700
    # Ranked by value, biggest first.
    values = [r["value"] for r in body["rows"]]
    assert values == sorted(values, reverse=True)
    assert body["truncated"] is False


def test_filters_category_merchant_and_amount(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(
        client,
        SUM_SPEND,
        where=[
            cond("category", "in", "Grocery", "restaurant"),
            cond("merchant", "contains", "COSTCO"),
        ],
    ).json()
    assert body["rows"][0]["value"] == 20000  # both costco rows, matched case-insensitively
    body = run(client, SUM_SPEND, where=[cond("amount", "gt", 50)]).json()
    assert body["rows"][0]["value"] == 12000 + 8000 + 6000  # strictly over $50
    body = run(client, SUM_SPEND, where=[cond("category", "ne", "grocery")]).json()
    assert body["rows"][0]["value"] == 16500 + 700  # uncategorised stays in a "not" filter
    body = run(client, SUM_SPEND, where=[cond("category", "eq", "uncategorized")]).json()
    assert body["rows"][0]["value"] == 700
    body = run(client, SUM_SPEND, where=[cond("merchant", "not_contains", "costco")]).json()
    assert body["rows"][0]["value"] == TOTAL - 20000
    body = run(client, SUM_SPEND, where=[cond("subcategory", "eq", "wholesale_clubs")]).json()
    assert body["rows"][0]["value"] == 20000


def test_merchant_wildcard_and_literal_percent(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(client, SUM_SPEND, where=[cond("merchant", "contains", "cost*whse")]).json()
    assert body["rows"][0]["value"] == 20000
    # `%` and `_` are literal text, not LIKE wildcards.
    body = run(client, SUM_SPEND, where=[cond("merchant", "contains", "%")]).json()
    assert body["rows"][0]["value"] == 0


def test_user_filter_and_scope_intersection(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(client, SUM_SPEND, where=[cond("user", "eq", "sam")]).json()
    assert body["rows"][0]["value"] == 6000
    # The dashboard's own user scope still applies: Alex's view cannot see Sam's spend.
    scope = {"user_ids": [seeded["alex"]]}
    body = run(client, SUM_SPEND, where=[cond("user", "eq", "Sam")], scope=scope).json()
    assert body["rows"][0]["value"] == 0
    body = run(client, SUM_SPEND, scope=scope).json()
    assert body["rows"][0]["value"] == TOTAL - 6000
    body = run(client, SUM_SPEND, group_by=["user"]).json()
    assert by_label(body) == {("Alex",): TOTAL - 6000, ("Sam",): 6000}


def test_account_filter_and_group(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(client, SUM_SPEND, where=[cond("account", "eq", "Card C")]).json()
    assert body["rows"][0]["value"] == 6000
    body = run(client, SUM_SPEND, group_by=["account"]).json()
    assert by_label(body)[("Card C",)] == 6000


def test_date_range_and_currency_scope(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(client, SUM_SPEND, scope={"date_from": "2026-02-01", "date_to": "2026-02-28"}).json()
    assert body["rows"][0]["value"] == 3000 + 8000 - 1500 + 700
    body = run(client, SUM_SPEND, scope={"currency": "EUR"}).json()
    assert body["rows"][0]["value"] == 777


def test_time_buckets(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(client, SUM_SPEND, group_by=["month"]).json()
    assert [r["labels"][0] for r in body["rows"]] == ["2026-01", "2026-02"]
    assert [r["value"] for r in body["rows"]] == [
        5000 + 2500 + 12000 + 4000 + 6000,
        3000 + 8000 - 1500 + 700,
    ]
    body = run(client, SUM_SPEND, group_by=["week"]).json()
    assert all("-W" in r["labels"][0] for r in body["rows"])
    assert sum(r["value"] for r in body["rows"]) == TOTAL
    for bucket in ("day", "quarter", "year"):
        assert (
            sum(r["value"] for r in run(client, SUM_SPEND, group_by=[bucket]).json()["rows"])
            == TOTAL
        )


def test_avg_and_count_semantics(client: TestClient, seeded: dict[str, int]) -> None:
    # count/avg look at spend transactions only: the refund is not a row of its own.
    count = run(client, agg("count", "txns")).json()["rows"][0]["value"]
    assert count == 8  # 7 of Alex's (not the excluded row or the refund) + Sam's 1
    avg = run(client, agg("avg", "spend")).json()
    assert avg["unit"] == "money"
    assert avg["rows"][0]["value"] == pytest.approx((TOTAL + 1500) / count)
    refunds = run(client, agg("sum", "refunds")).json()["rows"][0]["value"]
    assert refunds == 1500  # reported positive
    assert run(client, agg("count", "refunds")).json()["rows"][0]["value"] == 1


def test_ratio_and_percent_units(client: TestClient, seeded: dict[str, int]) -> None:
    share = binop("/", agg("sum", "spend", cond("category", "eq", "restaurant")), SUM_SPEND)
    body = run(client, share).json()
    assert body["unit"] == "ratio"
    assert body["rows"][0]["value"] == pytest.approx(16500 / TOTAL)
    body = run(client, binop("*", share, num(100))).json()
    assert body["unit"] == "percent"
    assert body["rows"][0]["value"] == pytest.approx(16500 / TOTAL * 100)
    # Per group: the same ratio per month.
    body = run(client, binop("*", share, num(100)), group_by=["month"]).json()
    jan = (5000 + 2500 + 6000) / (5000 + 2500 + 12000 + 4000 + 6000) * 100
    assert body["rows"][0]["value"] == pytest.approx(jan)


def test_arithmetic_units_and_division_by_zero(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(client, binop("-", num(1000), SUM_SPEND)).json()
    assert body["unit"] == "money"
    assert body["rows"][0]["value"] == 100000 - TOTAL  # a bare number next to money is major units
    body = run(client, binop("/", SUM_SPEND, agg("count", "txns"))).json()
    assert body["unit"] == "money"
    body = run(
        client, binop("/", SUM_SPEND, agg("sum", "spend", cond("merchant", "eq", "nobody")))
    ).json()
    assert body["rows"][0]["value"] is None
    bad = run(client, binop("+", SUM_SPEND, agg("count", "txns")))
    assert bad.status_code == 400 and "cannot add" in bad.json()["detail"]
    assert run(client, binop("*", SUM_SPEND, SUM_SPEND)).status_code == 400
    assert run(client, num(5)).status_code == 400


def test_top_and_rollup(client: TestClient, seeded: dict[str, int]) -> None:
    body = run(client, SUM_SPEND, group_by=["merchant"], top=2).json()
    assert len(body["rows"]) == 2 and body["truncated"] is True
    assert body["rows"][0]["labels"] == ["Costco Whse"] or body["rows"][0]["keys"] == [
        "costco whse"
    ]
    rolled = run(client, SUM_SPEND, group_by=["merchant"], top=2, rollup=True).json()
    assert rolled["truncated"] is False
    assert rolled["rows"][-1]["keys"] == [cq.OTHER_KEY]
    assert rolled["rows"][-1]["labels"] == ["Other"]
    assert sum(r["value"] for r in rolled["rows"]) == TOTAL
    # Two groups: top applies to the non-time series, with the "Other" series per month.
    two = run(client, SUM_SPEND, group_by=["month", "category"], top=1, rollup=True).json()
    months = {r["keys"][0] for r in two["rows"]}
    assert months == {"2026-01", "2026-02"}
    assert sum(r["value"] for r in two["rows"]) == TOTAL
    assert {r["keys"][1] for r in two["rows"]} == {"grocery", cq.OTHER_KEY}


def test_rollup_is_a_ratio_of_sums(client: TestClient, seeded: dict[str, int]) -> None:
    share = binop(
        "*", binop("/", agg("sum", "spend", cond("amount", "gt", 40)), SUM_SPEND), num(100)
    )
    body = run(client, share, group_by=["category"], top=1, rollup=True).json()
    other = next(r for r in body["rows"] if r["keys"] == [cq.OTHER_KEY])
    # Restaurant (16500) + uncategorised (700): amounts over $40 are 5000 + 6000.
    assert other["value"] == pytest.approx(11000 / (16500 + 700) * 100)


# --- Ranking within each user (partition_by) ----------------------------------------------------


def _per_user(body: dict[str, Any]) -> dict[str, list[tuple[Any, float | None]]]:
    """rows of a `[group, user]` result keyed by user id, in the order returned."""
    out: dict[str, list[tuple[Any, float | None]]] = {}
    for r in body["rows"]:
        out.setdefault(r["keys"][1], []).append((r["keys"][0], r["value"]))
    return out


@pytest.mark.parametrize("group", ["merchant", "category"])
@pytest.mark.parametrize("rollup", [False, True])
def test_partitioned_top_matches_per_user_queries(
    client: TestClient, seeded: dict[str, int], group: str, rollup: bool
) -> None:
    body = run(
        client, SUM_SPEND, group_by=[group, "user"], top=2, rollup=rollup, partition_by="user"
    )
    assert body.status_code == 200, body.text
    result = body.json()
    assert result["group_by"] == [group, "user"]
    got = _per_user(result)
    assert set(got) == {str(seeded["alex"]), str(seeded["sam"])}
    for user_id in ("alex", "sam"):
        single = run(
            client,
            SUM_SPEND,
            group_by=[group],
            top=2,
            rollup=rollup,
            scope={"user_ids": [seeded[user_id]]},
        ).json()
        expected = [(r["keys"][0], r["value"]) for r in single["rows"]]
        assert got[str(seeded[user_id])] == expected
    # Each user keeps at most 2 groups (+ Other); Alex has more than 2 merchants/categories, so
    # without a rollup the result says it dropped some.
    assert result["truncated"] is (not rollup)
    if rollup:
        assert sum(r["value"] for r in result["rows"]) == TOTAL


def test_partitioned_ranking_differs_from_global_ranking(
    client: TestClient, seeded: dict[str, int]
) -> None:
    # Across everyone Alex dominates, so a global `top 2 by merchant, user` would drop Sam's
    # only merchant; ranked per user, Sam keeps hers.
    result = run(
        client, SUM_SPEND, group_by=["merchant", "user"], top=1, partition_by="user"
    ).json()
    got = _per_user(result)
    assert got[str(seeded["sam"])] == [("chipotle", 6000)]
    assert len(got[str(seeded["alex"])]) == 1


def test_partitioned_user_first_group_order(client: TestClient, seeded: dict[str, int]) -> None:
    result = run(
        client, SUM_SPEND, group_by=["user", "category"], top=1, rollup=True, partition_by="user"
    ).json()
    assert result["group_by"] == ["user", "category"]
    sam = [r for r in result["rows"] if r["keys"][0] == str(seeded["sam"])]
    assert [r["keys"][1] for r in sam] == ["restaurant"]


@pytest.mark.parametrize(
    "group_by",
    [["user"], ["category"], ["month", "user"], ["category", "merchant"]],
)
def test_partition_by_needs_one_group_plus_user(
    client: TestClient, seeded: dict[str, int], group_by: list[str]
) -> None:
    response = run(client, SUM_SPEND, group_by=group_by, top=1, partition_by="user")
    assert response.status_code == 400


def test_partitioned_default_cap_and_row_limits(
    client: TestClient, seeded: dict[str, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cq, "DEFAULT_TOP_ONE_KEY", 1)
    body = run(client, SUM_SPEND, group_by=["merchant", "user"], partition_by="user").json()
    assert all(len(v) == 1 for v in _per_user(body).values()) and body["truncated"] is True
    monkeypatch.setattr(cq, "MAX_PARTITIONED_ROWS", 3)
    response = run(client, SUM_SPEND, group_by=["merchant", "user"], top=5, partition_by="user")
    assert response.status_code == 422 and "rows" in response.json()["detail"]


def test_partition_top_is_still_capped(client: TestClient, seeded: dict[str, int]) -> None:
    response = run(client, SUM_SPEND, group_by=["merchant", "user"], top=101, partition_by="user")
    assert response.status_code == 422


# --- Validation and limits ---------------------------------------------------------------------


def test_unknown_names_are_400_with_suggestions(client: TestClient, seeded: dict[str, int]) -> None:
    response = run(client, SUM_SPEND, where=[cond("category", "eq", "Restarant")])
    assert response.status_code == 400
    assert "Restaurant" in response.json()["detail"]
    assert run(client, SUM_SPEND, where=[cond("user", "eq", "Nobody")]).status_code == 400
    assert run(client, SUM_SPEND, where=[cond("account", "eq", "Nope")]).status_code == 400


@pytest.mark.parametrize(
    "kwargs",
    [
        {"group_by": ["month", "week"]},
        {"group_by": ["category", "merchant", "user"]},
        {"group_by": ["category", "category"]},
        {"group_by": ["month"], "top": 3},
        {"group_by": ["category"], "rollup": True},
        {"group_by": ["category", "merchant"], "top": 3, "rollup": True},
        {"group_by": ["category"], "top": 0},
        {"group_by": ["category"], "top": 101},
        {"where": [cond("amount", "contains", 5)]},
        {"where": [cond("category", "gt", "x")]},
        {"where": [cond("amount", "gt", "ten")]},
        {"where": [cond("category", "eq", 3)]},
        {"where": [cond("merchant", "contains", "a", "b")]},
        {"where": [cond("merchant", "eq", "x" * 101)]},
    ],
)
def test_malformed_queries_are_rejected(
    client: TestClient, seeded: dict[str, int], kwargs: dict[str, Any]
) -> None:
    assert run(client, SUM_SPEND, **kwargs).status_code in (400, 422)


def test_schema_rejects_unknown_fields_and_functions(client: TestClient) -> None:
    assert run(client, {"type": "agg", "fn": "median", "metric": "spend"}).status_code == 422
    assert run(client, {"type": "agg", "fn": "sum", "metric": "salary"}).status_code == 422
    assert run(client, agg("sum", "txns")).status_code == 400  # txns can only be counted
    response = client.post(
        "/api/analytics/query",
        json={"query": {"expr": SUM_SPEND, "sql": "DROP TABLE transactions"}, "scope": {}},
    )
    assert response.status_code == 422
    assert run(client, SUM_SPEND, scope={"currency": "US'; --"}).status_code == 422


def test_injection_text_is_only_ever_a_bound_value(
    client: TestClient, seeded: dict[str, int]
) -> None:
    payload = "x'); DROP TABLE transactions; --"
    body = run(client, SUM_SPEND, where=[cond("merchant", "contains", payload)]).json()
    assert body["rows"][0]["value"] == 0
    body = run(client, SUM_SPEND, where=[cond("merchant", "eq", payload)]).json()
    assert body["rows"][0]["value"] == 0
    assert run(client, SUM_SPEND).json()["rows"][0]["value"] == TOTAL


def test_expression_size_limits(client: TestClient, seeded: dict[str, int]) -> None:
    expr: dict[str, Any] = SUM_SPEND
    for _ in range(cq.MAX_DEPTH):
        expr = binop("+", expr, SUM_SPEND)
    response = run(client, expr)
    assert response.status_code == 422 and "deeply" in response.json()["detail"]
    wide = SUM_SPEND
    for i in range(cq.MAX_LEAVES + 1):
        wide = binop("+", wide, agg("sum", "spend", cond("amount", "gt", i)))
    assert run(client, wide).status_code == 422
    many = [cond("merchant", "contains", f"m{i}") for i in range(17)]
    assert run(client, SUM_SPEND, where=many).status_code == 422
    # Absurd nesting is a validation error, not a crash.
    deep: dict[str, Any] = SUM_SPEND
    for _ in range(2000):
        deep = binop("+", deep, SUM_SPEND)
    assert run(client, deep).status_code in (413, 422)


def test_group_limit(
    client: TestClient, seeded: dict[str, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cq, "MAX_GROUPS_PER_LEAF", 3)
    response = run(client, SUM_SPEND, group_by=["merchant"])
    assert response.status_code == 422 and "groups" in response.json()["detail"]


def test_default_cap_on_one_non_time_group(
    client: TestClient, seeded: dict[str, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cq, "DEFAULT_TOP_ONE_KEY", 3)
    body = run(client, SUM_SPEND, group_by=["merchant"]).json()
    assert len(body["rows"]) == 3 and body["truncated"] is True


def test_query_timeout(
    client: TestClient, seeded: dict[str, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cq, "QUERY_TIMEOUT_SECONDS", -1.0)
    monkeypatch.setattr(cq, "_PROGRESS_OPS", 1)  # check the deadline after every instruction
    response = run(client, SUM_SPEND, group_by=["category", "merchant"])
    assert response.status_code == 422 and "too long" in response.json()["detail"]


def test_requires_the_api_token(app_instance: Any) -> None:
    with TestClient(
        app_instance, base_url="http://127.0.0.1", headers={"Host": "127.0.0.1"}
    ) as bare:
        response = bare.post(
            "/api/analytics/query",
            json={"query": {"expr": SUM_SPEND}, "scope": {}},
        )
    assert response.status_code in (401, 403)


# --- Review fixes -------------------------------------------------------------------------------

MAJOR_100 = TOTAL - 10000  # `sum(spend) - 100` in major units


@pytest.mark.parametrize(
    ("op", "literal", "expected"),
    [
        ("-", num(100), TOTAL - 10000),
        ("-", binop("+", num(50), num(50)), TOTAL - 10000),
        ("-", binop("*", num(2), num(50)), TOTAL - 10000),
        ("-", binop("/", num(200), num(2)), TOTAL - 10000),
        ("-", binop("-", num(150), num(50)), TOTAL - 10000),
        ("-", binop("*", binop("+", num(1), num(1)), binop("+", num(25), num(25))), TOTAL - 10000),
        ("+", binop("+", num(50), num(50)), TOTAL + 10000),
        ("+", binop("*", num(2), num(50)), TOTAL + 10000),
    ],
)
def test_all_literal_subtrees_next_to_money_are_major_units(
    client: TestClient, seeded: dict[str, int], op: str, literal: dict[str, Any], expected: int
) -> None:
    assert run(client, binop(op, SUM_SPEND, literal)).json()["rows"][0]["value"] == expected
    if op == "+":  # literal on the left too
        assert run(client, binop(op, literal, SUM_SPEND)).json()["rows"][0]["value"] == expected
    else:
        flipped = run(client, binop("-", literal, SUM_SPEND)).json()["rows"][0]["value"]
        assert flipped == 10000 - TOTAL


def test_literal_scaling_leaves_ratios_and_multiplication_alone(
    client: TestClient, seeded: dict[str, int]
) -> None:
    dining = agg("sum", "spend", cond("category", "eq", "restaurant"))
    percent = run(client, binop("*", binop("/", dining, SUM_SPEND), num(100))).json()
    assert percent["unit"] == "percent"
    assert percent["rows"][0]["value"] == pytest.approx(16500 / TOTAL * 100)
    double = run(client, binop("*", SUM_SPEND, binop("+", num(1), num(1)))).json()
    assert double["rows"][0]["value"] == TOTAL * 2
    half = run(client, binop("/", SUM_SPEND, binop("*", num(2), num(1)))).json()
    assert half["rows"][0]["value"] == TOTAL / 2


def test_one_group_plus_user_is_ranked_per_user_without_partition_by(
    client: TestClient, session: Session
) -> None:
    alex, sam = User(name="A1"), User(name="S1")
    issuer = Issuer(name="Examplebank", slug="examplebank", match_terms="[]")
    session.add_all([alex, sam, issuer])
    session.flush()
    accounts = [
        Account(user_id=u.id, issuer_id=issuer.id, account_type="credit", display_name=n, mask=n)
        for u, n in ((alex, "1"), (sam, "2"))
    ]
    session.add_all(accounts)
    session.flush()
    statement = Statement(
        account_id=accounts[0].id,
        file_sha256="e" * 64,
        original_name="s.pdf",
        status="parsed",
        ingested_at=utcnow_iso(),
    )
    session.add(statement)
    session.flush()
    i = 0
    for user, account, scale in ((alex, accounts[0], 1000), (sam, accounts[1], 1)):
        for m in range(30):
            txn = add_txn(
                session,
                (user, [account], statement),
                i,
                amount_minor=scale * (m + 1),
                category=("restaurant", "dine_in"),
                merchant_key=f"m{m:02d}",
            )
            txn.account_id = account.id
            i += 1
    session.commit()
    for group_by in (["merchant", "user"], ["user", "merchant"]):
        body = run(client, SUM_SPEND, group_by=group_by).json()
        user_pos = group_by.index("user")
        per_user: dict[str, int] = {}
        for r in body["rows"]:
            per_user[r["keys"][user_pos]] = per_user.get(r["keys"][user_pos], 0) + 1
        assert len(body["rows"]) == 60 and set(per_user.values()) == {30}
        assert body["truncated"] is False
    # An explicit top still applies per user.
    body = run(client, SUM_SPEND, group_by=["merchant", "user"], top=5).json()
    assert len(body["rows"]) == 10 and body["truncated"] is True


def test_oversized_body_is_413(client: TestClient) -> None:
    body = b'{"query": {"expr": ' + b" " * (cq.QUERY_MAX_BODY_BYTES + 10) + b"{}}}"
    response = client.post(
        "/api/analytics/query", content=body, headers={"content-type": "application/json"}
    )
    assert response.status_code == 413
    # Without a Content-Length header (chunked) the streamed size is checked too.
    response = client.post(
        "/api/analytics/query",
        content=iter([body[:50_000], body[50_000:]]),
        headers={"content-type": "application/json"},
    )
    assert response.status_code == 413


def test_node_count_is_checked_before_model_validation(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from personal_finance_analyzer.api import schemas

    built = 0
    original = schemas.QueryNum.model_validate

    def counting(*args: Any, **kwargs: Any) -> Any:
        nonlocal built
        built += 1
        return original(*args, **kwargs)

    monkeypatch.setattr(schemas.QueryNum, "model_validate", counting)
    expr: dict[str, Any] = num(1)
    for _ in range(64):  # well past MAX_NODES, under the body cap, shallow enough to parse
        expr = binop("+", expr, num(1))
    response = run(client, expr)
    assert response.status_code == 422
    assert "too large" in str(response.json()["detail"])
    assert built == 0
