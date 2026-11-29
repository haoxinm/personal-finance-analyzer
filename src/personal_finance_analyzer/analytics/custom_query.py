"""Evaluate a user-defined dashboard query (the Overview's custom panels).

A `CustomQuery` is a small, already-parsed expression tree: aggregates over the transaction
analytics (`sum(spend)`, `count(txns)`, `avg(spend)`, ...) combined with `+ - * /`, optionally
grouped (`by category`, `by month`), filtered (`where category in (Dining) and merchant ~ "costco"`)
and ranked (`top 10`, `rollup`). The frontend parses the text a person types into this tree; this
module re-validates it (it is untrusted input) and runs it.

**No SQL is written here.** Every aggregate leaf becomes a `SpendQuery` (`analytics/query.py`, the
one place that builds spending SQL); this module only resolves names to ids, combines the leaf
results per group in Python, and enforces the limits below. User-supplied text reaches SQL only as
bound parameters inside `query.py`.

**Semantics (same as the existing analytics, A7):**

- `spend` is purchases, fees and interest, with refunds netted off (`sum`). `avg` and `count`
  look at the spend transactions only (refunds are not rows of their own there), so
  `avg(spend) * count(txns)` is gross spend, not `sum(spend)`.
- `refunds` is `kind = refund`, reported as a positive amount (I5 stores them negative).
- Statement-excluded rows are in no total; amounts are signed minor units (positive = outflow).
- Amounts written in a filter or a literal are major units, taken to have two decimals.

**Limits** (each raises `CustomQueryLimitError`): expression size and depth, filters per scope,
values per filter, aggregate leaves, groups per leaf, result rows, and a wall-clock deadline on
every statement.
"""

from __future__ import annotations

import difflib
import math
import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from typing import Literal

from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from personal_finance_analyzer.analytics.query import (
    FieldFilter,
    FilterField,
    FilterOp,
    Granularity,
    GroupKey,
    SpendQuery,
    TooManyRowsError,
    run_query,
)
from personal_finance_analyzer.db.models import Account, Category, Subcategory, User

# --- Limits ----------------------------------------------------------------------------------

MAX_NODES = 64
#: Largest accepted `POST /api/analytics/query` body; a real expression is a few KB at most.
QUERY_MAX_BODY_BYTES = 64 * 1024
MAX_DEPTH = 8
MAX_FILTERS_PER_SCOPE = 16
MAX_VALUES_PER_FILTER = 50
MAX_TEXT_LENGTH = 100
MAX_LEAVES = 8
MAX_GROUPS_PER_LEAF = 5000
MAX_TOP = 100
#: Rows a `partition_by` result may hold in all (top N per user, summed over users).
MAX_PARTITIONED_ROWS = 1000
#: Rows kept when a single non-time grouping has no `top`.
DEFAULT_TOP_ONE_KEY = 50
#: Series kept when a time grouping is split by one more key and has no `top`.
DEFAULT_TOP_SERIES = 12
QUERY_TIMEOUT_SECONDS = 5.0
#: SQLite VM instructions between deadline checks.
_PROGRESS_OPS = 50_000

# --- AST -------------------------------------------------------------------------------------

Fn = Literal["sum", "avg", "count"]
Metric = Literal["spend", "refunds", "txns"]
CondOp = Literal["eq", "ne", "in", "not_in", "contains", "not_contains", "gt", "gte", "lt", "lte"]
CondField = Literal["category", "subcategory", "merchant", "user", "account", "amount"]
TimeBucket = Literal["day", "week", "month", "quarter", "year"]
GroupName = Literal[
    "category",
    "subcategory",
    "merchant",
    "user",
    "account",
    "day",
    "week",
    "month",
    "quarter",
    "year",
]
BinOp = Literal["+", "-", "*", "/"]

_TIME_BUCKETS: frozenset[str] = frozenset({"day", "week", "month", "quarter", "year"})


class CustomQueryError(ValueError):
    """The query is malformed or names something that does not exist (a 400)."""


class CustomQueryLimitError(CustomQueryError):
    """The query is well formed but exceeds a limit (too many groups, too slow)."""


@dataclass(frozen=True, slots=True)
class Cond:
    field: CondField
    op: CondOp
    values: tuple[str | float, ...]


@dataclass(frozen=True, slots=True)
class Num:
    value: float


@dataclass(frozen=True, slots=True)
class Agg:
    fn: Fn
    metric: Metric
    where: tuple[Cond, ...] = ()


@dataclass(frozen=True, slots=True)
class Bin:
    op: BinOp
    left: Node
    right: Node


Node = Num | Agg | Bin


@dataclass(frozen=True, slots=True)
class CustomQuery:
    expr: Node
    group_by: tuple[GroupName, ...] = ()
    where: tuple[Cond, ...] = ()
    top: int | None = None
    rollup: bool = False
    #: `"user"`: the query groups by one non-time group plus `user`, and `top` / `rollup` rank that
    #: group within each user instead of across all of them (the Overview's By user mode).
    partition_by: Literal["user"] | None = None


@dataclass(frozen=True, slots=True)
class Scope:
    """What the dashboard's own filters impose on every aggregate."""

    currency: str = "USD"
    user_ids: Sequence[int] | None = None
    account_ids: Sequence[int] | None = None
    date_from: date | None = None
    date_to: date | None = None


Unit = Literal["money", "count", "ratio", "percent", "number"]


@dataclass(frozen=True, slots=True)
class ResultRow:
    #: One entry per group-by key, in order: the raw key (a category key, a user id as text, a
    #: period such as `2026-01`), `None` for "no category", `"__other__"` for a rolled-up rest.
    keys: tuple[str | None, ...]
    labels: tuple[str, ...]
    #: Money in signed minor units, counts as numbers, a ratio as a fraction, a percent as 0-100.
    #: `None`: undefined for this group (division by zero, an average of nothing).
    value: float | None


@dataclass(frozen=True, slots=True)
class QueryResult:
    group_by: tuple[GroupName, ...]
    unit: Unit
    currency: str
    rows: list[ResultRow] = field(default_factory=list)
    #: Groups were dropped by `top` or the default cap (not by `rollup`, which keeps their sum).
    truncated: bool = False


OTHER_KEY = "__other__"
_UNCATEGORIZED = "uncategorized"

# --- Validation ------------------------------------------------------------------------------

_FIELD_OPS: dict[str, frozenset[str]] = {
    "category": frozenset({"eq", "ne", "in", "not_in"}),
    "subcategory": frozenset({"eq", "ne", "in", "not_in"}),
    "user": frozenset({"eq", "ne", "in", "not_in"}),
    "account": frozenset({"eq", "ne", "in", "not_in"}),
    "merchant": frozenset({"eq", "ne", "in", "not_in", "contains", "not_contains"}),
    "amount": frozenset({"eq", "ne", "gt", "gte", "lt", "lte"}),
}
_METRIC_FNS: dict[str, frozenset[str]] = {
    "spend": frozenset({"sum", "avg", "count"}),
    "refunds": frozenset({"sum", "avg", "count"}),
    "txns": frozenset({"count"}),
}


def _walk(node: Node, depth: int = 1) -> Iterator[tuple[Node, int]]:
    yield node, depth
    if isinstance(node, Bin):
        yield from _walk(node.left, depth + 1)
        yield from _walk(node.right, depth + 1)


def _validate_conds(conds: Sequence[Cond], where: str) -> None:
    if len(conds) > MAX_FILTERS_PER_SCOPE:
        raise CustomQueryLimitError(f"too many filters in {where} (max {MAX_FILTERS_PER_SCOPE})")
    for cond in conds:
        allowed = _FIELD_OPS.get(cond.field)
        if allowed is None:
            raise CustomQueryError(f"unknown filter field {cond.field!r}")
        if cond.op not in allowed:
            raise CustomQueryError(f"{cond.field} does not support the {cond.op!r} operator")
        if not cond.values:
            raise CustomQueryError(f"the {cond.field} filter needs a value")
        if len(cond.values) > MAX_VALUES_PER_FILTER:
            raise CustomQueryLimitError(
                f"too many values in the {cond.field} filter (max {MAX_VALUES_PER_FILTER})"
            )
        if (
            cond.op in ("gt", "gte", "lt", "lte", "contains", "not_contains")
            and len(cond.values) != 1
        ):
            raise CustomQueryError(f"the {cond.field} {cond.op!r} filter takes exactly one value")
        for value in cond.values:
            if cond.field == "amount":
                if isinstance(value, str) or not math.isfinite(value):
                    raise CustomQueryError("an amount must be a number")
            elif not isinstance(value, str):
                raise CustomQueryError(f"the {cond.field} filter takes names, not numbers")
            elif not value.strip() or len(value) > MAX_TEXT_LENGTH:
                raise CustomQueryError(
                    f"a {cond.field} value must be 1 to {MAX_TEXT_LENGTH} characters"
                )


def validate(query: CustomQuery) -> None:
    """Structural checks that need no database.

    Raises:
        CustomQueryError: malformed (bad operator for a field, `top` without a non-time group...).
        CustomQueryLimitError: over a size limit.
    """
    nodes = list(_walk(query.expr))
    if len(nodes) > MAX_NODES:
        raise CustomQueryLimitError(f"expression too large (max {MAX_NODES} terms)")
    if max(depth for _, depth in nodes) > MAX_DEPTH:
        raise CustomQueryLimitError(f"expression nested too deeply (max {MAX_DEPTH} levels)")
    leaves = {n for n, _ in nodes if isinstance(n, Agg)}
    if not leaves:
        raise CustomQueryError("the expression needs at least one aggregate such as sum(spend)")
    if len(leaves) > MAX_LEAVES:
        raise CustomQueryLimitError(f"too many different aggregates (max {MAX_LEAVES})")
    for node, _ in nodes:
        if isinstance(node, Num):
            if not math.isfinite(node.value):
                raise CustomQueryError("numbers must be finite")
        elif isinstance(node, Agg):
            if node.fn not in _METRIC_FNS.get(node.metric, frozenset()):
                hint = (
                    "; transactions can only be counted: count(txns)"
                    if node.metric == "txns"
                    else ""
                )
                raise CustomQueryError(f"{node.fn}({node.metric}) is not available{hint}")
            _validate_conds(node.where, f"{node.fn}({node.metric} where ...)")
        elif node.op not in ("+", "-", "*", "/"):
            raise CustomQueryError(f"unknown operator {node.op!r}")
    _validate_conds(query.where, "the where clause")

    if len(query.group_by) > 2:
        raise CustomQueryError("group by at most two things")
    if len(set(query.group_by)) != len(query.group_by):
        raise CustomQueryError("the same group appears twice")
    if sum(1 for g in query.group_by if g in _TIME_BUCKETS) > 1:
        raise CustomQueryError("group by only one time bucket (day, week, month, quarter or year)")
    non_time = [g for g in query.group_by if g not in _TIME_BUCKETS]
    if query.partition_by is not None:
        if "user" not in query.group_by or len(query.group_by) != 2:
            raise CustomQueryError("partition_by user needs exactly one group plus `by user`")
        if query.group_by[0] in _TIME_BUCKETS or query.group_by[1] in _TIME_BUCKETS:
            raise CustomQueryError("partition_by user ranks a non-time group, not a time bucket")
    if query.top is not None:
        if not 1 <= query.top <= MAX_TOP:
            raise CustomQueryError(f"top must be between 1 and {MAX_TOP}")
        if not non_time:
            raise CustomQueryError("top needs a group to rank, such as by category or by merchant")
    if query.rollup:
        if query.top is None:
            raise CustomQueryError("rollup needs top, e.g. top 5 rollup")
        if len(non_time) == 2 and query.partition_by is None:
            raise CustomQueryError("rollup works with one non-time group")


# --- Units -----------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class _Typed:
    unit: Unit
    #: A bare number from the expression (adopts the other operand's unit in `+`/`-`).
    literal: float | None = None


def _unit_of(node: Node) -> _Typed:
    if isinstance(node, Num):
        return _Typed("number", node.value)
    if isinstance(node, Agg):
        return _Typed("count" if node.fn == "count" else "money")
    left, right = _unit_of(node.left), _unit_of(node.right)
    if node.op in ("+", "-"):
        if left.literal is not None and right.literal is not None:
            return _Typed("number", 0.0)
        if left.literal is not None:
            return _Typed(right.unit)
        if right.literal is not None:
            return _Typed(left.unit)
        if left.unit != right.unit:
            raise CustomQueryError(
                f"cannot {'add' if node.op == '+' else 'subtract'} {left.unit} and {right.unit}"
            )
        return _Typed(left.unit)
    if node.op == "*":
        if left.literal is not None and right.literal is not None:
            return _Typed("number", 0.0)
        if "money" in (left.unit, right.unit):
            if left.unit == right.unit:
                raise CustomQueryError("cannot multiply two money amounts")
            return _Typed("money")
        if left.literal is not None or right.literal is not None:
            factor, other = (left, right) if left.literal is not None else (right, left)
            if other.unit == "ratio" and factor.literal == 100:
                return _Typed("percent")
            return _Typed(other.unit)
        return _Typed("ratio" if left.unit == right.unit == "ratio" else "number")
    # division
    if right.literal is not None:
        if left.literal is not None:
            return _Typed("number", 0.0)
        if left.unit == "percent" and right.literal == 100:
            return _Typed("ratio")
        return _Typed(left.unit)
    if left.literal is not None:
        if right.unit == "money":
            raise CustomQueryError("cannot divide a number by a money amount")
        return _Typed("number")
    if left.unit == right.unit and left.unit in ("money", "count"):
        return _Typed("ratio")
    if left.unit == "money" and right.unit in ("count", "ratio", "number", "percent"):
        return _Typed("money")
    if right.unit == "money":
        raise CustomQueryError("cannot divide by a money amount unless the top is money too")
    return _Typed("number")


# --- Name resolution -------------------------------------------------------------------------


def _suggest(name: str, known: Sequence[str]) -> str:
    close = difflib.get_close_matches(name.lower(), [k.lower() for k in known], n=3, cutoff=0.5)
    originals = {k.lower(): k for k in known}
    if close:
        return " Did you mean " + " or ".join(originals[c] for c in close) + "?"
    if known:
        return " Known: " + ", ".join(sorted(known)[:8]) + (", ..." if len(known) > 8 else "") + "."
    return ""


class _Names:
    """Category / subcategory / user / account names, loaded once per evaluation."""

    def __init__(self, session: Session) -> None:
        self._session = session
        self._loaded: dict[str, dict[str, tuple[str | int, str]]] = {}

    def _table(self, kind: str) -> dict[str, tuple[str | int, str]]:
        """lower-cased key and label -> (value, label)."""
        if kind in self._loaded:
            return self._loaded[kind]
        table: dict[str, tuple[str | int, str]] = {}
        if kind == "category":
            for key, label in self._session.execute(select(Category.key, Category.label)):
                table[key.lower()] = (key, label)
                table.setdefault(label.lower(), (key, label))
        elif kind == "subcategory":
            for key, label in self._session.execute(select(Subcategory.key, Subcategory.label)):
                table.setdefault(key.lower(), (key, label))
                table.setdefault(label.lower(), (key, label))
        elif kind == "user":
            for uid, name in self._session.execute(select(User.id, User.name)):
                table[name.lower()] = (uid, name)
        else:
            for aid, name in self._session.execute(select(Account.id, Account.display_name)):
                table.setdefault(name.lower(), (aid, name))
                table.setdefault(str(aid), (aid, name))
        self._loaded[kind] = table
        return table

    def resolve(self, kind: str, name: str) -> str | int:
        table = self._table(kind)
        hit = table.get(name.strip().lower())
        if hit is None:
            labels = sorted({label for _, label in table.values()})
            raise CustomQueryError(f"unknown {kind} {name!r}." + _suggest(name, labels))
        return hit[0]

    def label(self, kind: str, key: str | int) -> str:
        for value, label in self._table(kind).values():
            if value == key:
                return label
        return str(key)


def _minor(amount: float | str) -> int:
    return int((Decimal(str(amount)) * 100).to_integral_value())


def _to_filter(cond: Cond, names: _Names) -> FieldFilter:
    op_map: dict[str, FilterOp] = {
        "eq": "in",
        "in": "in",
        "ne": "not_in",
        "not_in": "not_in",
        "contains": "contains",
        "not_contains": "not_contains",
        "gt": "gt",
        "gte": "gte",
        "lt": "lt",
        "lte": "lte",
    }
    op = op_map[cond.op]
    fld: FilterField = cond.field
    if fld == "amount":
        return FieldFilter(fld, op, tuple(_minor(v) for v in cond.values))
    if fld in ("category", "subcategory"):
        out: list[str | int | None] = []
        for v in cond.values:
            text = str(v)
            out.append(None if text.strip().lower() == _UNCATEGORIZED else names.resolve(fld, text))
        return FieldFilter(fld, op, tuple(out))
    if fld in ("user", "account"):
        return FieldFilter(fld, op, tuple(names.resolve(fld, str(v)) for v in cond.values))
    return FieldFilter(fld, op, tuple(str(v) for v in cond.values))


# --- Evaluation ------------------------------------------------------------------------------

_Key = tuple[str | None, ...]


@dataclass(slots=True)
class _Totals:
    total: int = 0
    count: int = 0


@contextmanager
def _deadline(session: Session, seconds: float) -> Iterator[None]:
    """Abort any statement on this connection that runs past `seconds` (SQLite progress handler)."""
    raw = session.connection().connection.driver_connection
    setter = getattr(raw, "set_progress_handler", None)
    if setter is None:
        yield
        return
    limit = time.monotonic() + seconds
    setter(lambda: 1 if time.monotonic() > limit else 0, _PROGRESS_OPS)
    try:
        yield
    finally:
        setter(None, 0)


def _leaf_value(agg: Agg, totals: _Totals) -> float | None:
    sign = -1 if agg.metric == "refunds" else 1
    if agg.fn == "count":
        return float(totals.count)
    if agg.fn == "sum":
        return float(sign * totals.total)
    return sign * totals.total / totals.count if totals.count else None


def _group_spec(group_by: Sequence[GroupName]) -> tuple[list[GroupKey], Granularity]:
    keys: list[GroupKey] = []
    granularity: Granularity = "all"
    for name in group_by:
        if name in _TIME_BUCKETS:
            keys.append("period")
            granularity = name  # type: ignore[assignment]
        else:
            keys.append(name)  # type: ignore[arg-type]
    return keys or ["period"], granularity


def _run_leaf(
    session: Session,
    agg: Agg,
    query: CustomQuery,
    scope: Scope,
    names: _Names,
) -> dict[_Key, _Totals]:
    keys, granularity = _group_spec(query.group_by)
    filters = [_to_filter(c, names) for c in (*query.where, *agg.where)]
    spend_query = SpendQuery(
        user_ids=list(scope.user_ids) if scope.user_ids is not None else None,
        account_ids=list(scope.account_ids) if scope.account_ids is not None else None,
        date_from=scope.date_from,
        date_to=scope.date_to,
        granularity=granularity,
        group_by=keys,
        kinds=["refund"] if agg.metric == "refunds" else None,
        net_refunds=agg.metric == "spend" and agg.fn == "sum",
        currency=scope.currency,
        filters=filters,
    )
    try:
        rows = run_query(session, spend_query, max_rows=MAX_GROUPS_PER_LEAF)
    except TooManyRowsError:
        raise CustomQueryLimitError(
            f"more than {MAX_GROUPS_PER_LEAF} groups; add a filter, a shorter date range or a coarser group"
        ) from None
    except OperationalError as exc:
        if "interrupt" in str(exc).lower():
            raise CustomQueryLimitError(
                "the query took too long; narrow the date range or filters"
            ) from None
        raise
    result: dict[_Key, _Totals] = {}
    for row in rows:
        key: _Key = tuple(
            None if row[k] is None else str(row[k]) for k in (keys if query.group_by else [])
        )
        slot = result.setdefault(key, _Totals())
        slot.total += int(row["total_minor"])  # type: ignore[call-overload]
        slot.count += int(row["txn_count"])  # type: ignore[call-overload]
    return result


def _eval(
    node: Node,
    leaves: dict[Agg, dict[_Key, _Totals]],
    key: _Key,
    override: dict[Agg, _Totals] | None = None,
) -> float | None:
    if isinstance(node, Num):
        return node.value
    if isinstance(node, Agg):
        totals = override[node] if override is not None else leaves[node].get(key, _Totals())
        return _leaf_value(node, totals)
    left = _eval(node.left, leaves, key, override)
    right = _eval(node.right, leaves, key, override)
    if left is None or right is None:
        return None
    if node.op in ("+", "-"):
        # A bare number (or an all-literal subtree such as `50 + 50`) next to money is major units.
        left_t, right_t = _unit_of(node.left), _unit_of(node.right)
        if left_t.literal is not None and right_t.unit == "money":
            left *= 100
        if right_t.literal is not None and left_t.unit == "money":
            right *= 100
        return left + right if node.op == "+" else left - right
    if node.op == "*":
        return left * right
    return None if right == 0 else left / right


def evaluate(
    session: Session,
    query: CustomQuery,
    scope: Scope,
    *,
    merchant_labels: Callable[[list[str]], dict[str, str]] | None = None,
    timeout: float | None = None,
) -> QueryResult:
    """Run `query` for `scope` and return one value per group (one row with no keys when the
    query is not grouped).

    Raises:
        CustomQueryError: invalid query, or a name (category, user, account) that does not exist.
        CustomQueryLimitError: a limit was exceeded.
    """
    validate(query)
    unit = _unit_of(query.expr)
    if unit.literal is not None:
        raise CustomQueryError("the expression needs an aggregate such as sum(spend)")
    names = _Names(session)
    leaf_nodes = list(dict.fromkeys(n for n, _ in _walk(query.expr) if isinstance(n, Agg)))
    leaves: dict[Agg, dict[_Key, _Totals]] = {}
    with _deadline(session, QUERY_TIMEOUT_SECONDS if timeout is None else timeout):
        for agg in leaf_nodes:
            leaves[agg] = _run_leaf(session, agg, query, scope, names)

    all_keys: list[_Key] = list(dict.fromkeys(k for data in leaves.values() for k in data))
    if not query.group_by:
        all_keys = [()]
    values: dict[_Key, float | None] = {k: _finite(_eval(query.expr, leaves, k)) for k in all_keys}
    group_by = query.group_by
    time_idx = next((i for i, g in enumerate(group_by) if g in _TIME_BUCKETS), None)
    non_time_idx = [i for i, g in enumerate(group_by) if g not in _TIME_BUCKETS]

    truncated = False
    other: tuple[list[_Key], list[float | None]] | None = None
    keep: list[_Key]
    # One non-time group plus `user` is always ranked within each user, even without an explicit
    # `partition_by`: one user's groups must not push another's out of a shared top-N.
    per_user = query.partition_by is not None or (
        len(group_by) == 2 and "user" in group_by and time_idx is None
    )
    if per_user:
        keep, other, truncated = _rank_per_user(query, leaves, all_keys, values)
    elif not non_time_idx:
        keep = sorted(values, key=lambda k: tuple("" if x is None else x for x in k))
    else:
        limit = query.top
        if limit is None:
            limit = DEFAULT_TOP_SERIES if time_idx is not None else DEFAULT_TOP_ONE_KEY
        if len(non_time_idx) == 2:
            ordered = sorted(values, key=lambda k: _rank(values[k]), reverse=True)
            keep = ordered[:limit]
            truncated = len(ordered) > limit
        else:
            idx = non_time_idx[0]
            totals_by_series: dict[str | None, float] = {}
            for k, v in values.items():
                totals_by_series[k[idx]] = totals_by_series.get(k[idx], 0.0) + (v or 0.0)
            ranked = sorted(totals_by_series, key=lambda s: totals_by_series[s], reverse=True)
            kept_series = ranked[:limit]
            dropped = ranked[limit:]
            truncated = bool(dropped) and not query.rollup
            keep = [k for k in values if k[idx] in set(kept_series)]
            if dropped and query.rollup:
                other = _rollup(query, leaves, all_keys, set(dropped), idx)
            rank_of = {s: i for i, s in enumerate(kept_series)}
            if time_idx is None:
                keep.sort(key=lambda k: rank_of[k[idx]])
            else:
                keep.sort(key=lambda k: (k[time_idx] or "", rank_of[k[idx]]))

    rows = _label_rows(session, names, group_by, [(k, values[k]) for k in keep], merchant_labels)
    if other is not None:
        for k, v in zip(*other, strict=True):
            rows.append(
                ResultRow(
                    keys=k,
                    labels=tuple("Other" if x == OTHER_KEY else (x or "") for x in k),
                    value=v,
                )
            )
    return QueryResult(
        group_by=group_by, unit=unit.unit, currency=scope.currency, rows=rows, truncated=truncated
    )


def _finite(value: float | None) -> float | None:
    return value if value is not None and math.isfinite(value) else None


def _rank(value: float | None) -> float:
    return float("-inf") if value is None else value


def _rank_per_user(
    query: CustomQuery,
    leaves: dict[Agg, dict[_Key, _Totals]],
    all_keys: Sequence[_Key],
    values: dict[_Key, float | None],
) -> tuple[list[_Key], tuple[list[_Key], list[float | None]] | None, bool]:
    """`top` / `rollup` applied to each user's groups separately (`partition_by: "user"`).

    Returns the kept keys (users in id order, each user's groups largest first), the per-user
    "Other" rows (or `None`) and whether any group was dropped without a rollup. The total number of
    rows is bounded by `MAX_PARTITIONED_ROWS`.
    """
    user_idx = query.group_by.index("user")
    idx = 1 - user_idx
    limit = query.top if query.top is not None else DEFAULT_TOP_ONE_KEY
    per_user: dict[str | None, dict[str | None, float]] = {}
    for k, v in values.items():
        series = per_user.setdefault(k[user_idx], {})
        series[k[idx]] = series.get(k[idx], 0.0) + (v or 0.0)
    keep: list[_Key] = []
    other_keys: list[_Key] = []
    other_values: list[float | None] = []
    truncated = False
    for user in sorted(per_user, key=lambda u: (u is None, int(u) if u is not None else 0)):
        series = per_user[user]
        ranked = sorted(series, key=lambda s: (-series[s], "" if s is None else s))
        dropped = ranked[limit:]
        truncated = truncated or (bool(dropped) and not query.rollup)
        for group in ranked[:limit]:
            key_list: list[str | None] = [None, None]
            key_list[idx], key_list[user_idx] = group, user
            keep.append(tuple(key_list))
        if dropped and query.rollup:
            keys, vals = _rollup(
                query, leaves, all_keys, set(dropped), idx, partition=(user_idx, user)
            )
            other_keys += keys
            other_values += vals
    if len(keep) + len(other_keys) > MAX_PARTITIONED_ROWS:
        raise CustomQueryLimitError(
            f"more than {MAX_PARTITIONED_ROWS} rows across users; lower top or select fewer users"
        )
    return keep, (other_keys, other_values) if other_keys else None, truncated


def _rollup(
    query: CustomQuery,
    leaves: dict[Agg, dict[_Key, _Totals]],
    all_keys: Sequence[_Key],
    dropped: set[str | None],
    idx: int,
    partition: tuple[int, str | None] | None = None,
) -> tuple[list[_Key], list[float | None]]:
    """The dropped series merged into one "Other" series, with the expression re-evaluated over
    the summed aggregates (a ratio of sums, not a sum of ratios)."""
    time_idx = next((i for i, g in enumerate(query.group_by) if g in _TIME_BUCKETS), None)
    buckets: Sequence[str | None] = (
        [None]
        if time_idx is None
        else sorted({str(k[time_idx]) for k in all_keys if k[time_idx] is not None})
    )
    out_keys: list[_Key] = []
    out_values: list[float | None] = []
    for bucket in buckets:
        override: dict[Agg, _Totals] = {}
        for agg, data in leaves.items():
            merged = _Totals()
            for k, t in data.items():
                if (
                    k[idx] in dropped
                    and (time_idx is None or k[time_idx] == bucket)
                    and (partition is None or k[partition[0]] == partition[1])
                ):
                    merged.total += t.total
                    merged.count += t.count
            override[agg] = merged
        if not any(t.count for t in override.values()):
            continue
        key_list: list[str | None] = [None] * len(query.group_by)
        key_list[idx] = OTHER_KEY
        if partition is not None:
            key_list[partition[0]] = partition[1]
        if time_idx is not None:
            key_list[time_idx] = bucket
        out_keys.append(tuple(key_list))
        out_values.append(_finite(_eval(query.expr, leaves, (), override)))
    return out_keys, out_values


def _label_rows(
    session: Session,
    names: _Names,
    group_by: Sequence[GroupName],
    rows: Sequence[tuple[_Key, float | None]],
    merchant_labels: Callable[[list[str]], dict[str, str]] | None,
) -> list[ResultRow]:
    merchants: dict[str, str] = {}
    if "merchant" in group_by and merchant_labels is not None:
        wanted = sorted(
            {str(k[i]) for k, _ in rows for i, g in enumerate(group_by) if g == "merchant" and k[i]}
        )
        merchants = merchant_labels(wanted)
    out: list[ResultRow] = []
    for key, value in rows:
        labels: list[str] = []
        for part, group in zip(key, group_by, strict=True):
            if part is None:
                labels.append("Uncategorized" if group in ("category", "subcategory") else "(none)")
            elif group in ("category", "subcategory"):
                labels.append(names.label(group, part))
            elif group == "user":
                labels.append(names.label("user", int(part)))
            elif group == "account":
                labels.append(names.label("account", int(part)))
            elif group == "merchant":
                labels.append(merchants.get(part, part))
            else:
                labels.append(part)
        out.append(ResultRow(keys=key, labels=tuple(labels), value=value))
    return out


__all__ = [
    "OTHER_KEY",
    "Agg",
    "Bin",
    "Cond",
    "CustomQuery",
    "CustomQueryError",
    "CustomQueryLimitError",
    "Num",
    "QueryResult",
    "ResultRow",
    "Scope",
    "evaluate",
    "validate",
]
