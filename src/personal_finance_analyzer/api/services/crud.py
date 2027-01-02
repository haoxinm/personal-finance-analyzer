"""Plain CRUD used by the routers (§3.12a: "Plain CRUD ... is not part of these interfaces;
P2-C implements it in `api/services/` using the frozen models, so routers still contain no SQL").

Every function here takes an open `Session` and does not commit unless stated; the caller (a
route handler, inside the request's session dependency) commits.
"""

from __future__ import annotations

import json
import uuid
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any, cast

from sqlalchemy import ColumnElement, Select, and_, case, func, not_, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from personal_finance_analyzer.api.services import gateway
from personal_finance_analyzer.classify.candidates import conflict_flags
from personal_finance_analyzer.config import ClassifyConfig
from personal_finance_analyzer.core import documents as docs
from personal_finance_analyzer.core.types import USER_CLASSIFIED, Kind
from personal_finance_analyzer.db.models import (
    Account,
    Category,
    Issuer,
    LayoutSpec,
    LlmRun,
    Rule,
    Statement,
    Subcategory,
    Transaction,
    User,
    utcnow_iso,
)
from personal_finance_analyzer.ingest.issuer_match import clean_terms

# --- Users -----------------------------------------------------------------------------------------


def list_users(session: Session) -> Sequence[User]:
    return session.execute(select(User).order_by(User.id)).scalars().all()


def create_user(session: Session, *, name: str, is_default: bool) -> User:
    if is_default:
        _clear_default_user(session)
    user = User(name=name, is_default=is_default)
    session.add(user)
    session.flush()
    return user


def update_user(session: Session, user: User, *, name: str | None, is_default: bool | None) -> User:
    if name is not None:
        user.name = name
    if is_default is not None:
        if is_default:
            _clear_default_user(session)
        user.is_default = is_default
    session.flush()
    return user


#: Upper bound for a saved dashboard layout document (a few dozen panels is ~5 KB).
MAX_DASHBOARD_LAYOUT_BYTES = 64 * 1024


def get_dashboard_layout(user: User) -> dict[str, Any] | None:
    if not user.dashboard_layout:
        return None
    try:
        loaded = json.loads(user.dashboard_layout)
    except ValueError:
        return None
    return loaded if isinstance(loaded, dict) else None


def set_dashboard_layout(session: Session, user: User, layout: dict[str, Any] | None) -> None:
    """Store (or, with `None`, clear) the user's layout. Raises `ValueError` if it is too large."""
    if layout is None:
        user.dashboard_layout = None
    else:
        text = json.dumps(layout, separators=(",", ":"))
        if len(text.encode("utf-8")) > MAX_DASHBOARD_LAYOUT_BYTES:
            raise ValueError("dashboard layout is too large")
        user.dashboard_layout = text
    session.flush()


def delete_user(session: Session, user: User) -> None:
    session.delete(user)
    session.flush()


def get_user(session: Session, user_id: int) -> User | None:
    return session.get(User, user_id)


def default_user(session: Session) -> User | None:
    """The user with `is_default=True`, if one exists."""
    return session.execute(select(User).where(User.is_default.is_(True))).scalars().first()


def ensure_default_user(session: Session) -> User:
    """Idempotently ensure at least one user exists (D4): if the `users` table already has a
    default, return it unchanged; if it has users but none flagged default, promote the first
    (by id); otherwise create a neutral single-user default (`name="Me"`, `is_default=True`).

    Called from `migrate`/`serve` startup (never from a route: a route that needs a user id
    resolves it via `default_user`/`default_user_id` and reports a clean error if none exists,
    since an empty `users` table on a running server is a legitimate, if unusual, state).
    """
    existing_default = default_user(session)
    if existing_default is not None:
        return existing_default
    first_user = session.execute(select(User).order_by(User.id)).scalars().first()
    if first_user is not None:
        first_user.is_default = True
        session.flush()
        return first_user
    return create_user(session, name="Me", is_default=True)


def _clear_default_user(session: Session) -> None:
    for other in session.execute(select(User).where(User.is_default.is_(True))).scalars():
        other.is_default = False


# --- Accounts --------------------------------------------------------------------------------------


def list_accounts(session: Session) -> Sequence[Account]:
    return session.execute(select(Account).order_by(Account.id)).scalars().all()


def get_account(session: Session, account_id: int) -> Account | None:
    return session.get(Account, account_id)


def create_account(
    session: Session,
    *,
    user_id: int,
    issuer_id: int | None,
    account_type: str,
    mask: str,
    currency: str,
) -> Account:
    account = Account(
        user_id=user_id,
        issuer_id=issuer_id if issuer_id is not None else unknown_issuer_id(session),
        account_type=account_type,
        display_name=f"{account_type} ...{mask}" if mask else account_type,
        mask=mask,
        currency=currency,
    )
    session.add(account)
    session.flush()
    return account


def update_account(
    session: Session,
    account: Account,
    *,
    issuer_id: int | None,
    account_type: str | None,
    mask: str | None,
    currency: str | None,
) -> Account:
    if issuer_id is not None:
        account.issuer_id = issuer_id
    if account_type is not None:
        account.account_type = account_type
    if mask is not None:
        account.mask = mask
    if currency is not None:
        account.currency = currency
    try:
        session.flush()
    except IntegrityError:
        session.rollback()
        raise DuplicateAccountError from None
    if currency is not None:
        # Analytics and the grid filter on the row's own currency: it must follow the account.
        session.execute(
            update(Transaction)
            .where(Transaction.account_id == account.id)
            .values(currency=currency)
            .execution_options(synchronize_session=False)
        )
        session.expire_all()
    return account


class DuplicateAccountError(Exception):
    """Another account of the same person already has this issuer, type and mask."""


def unknown_issuer_id(session: Session) -> int:
    """A placeholder "Unknown" issuer, created on first use — for an `AccountCreate` that omits
    an issuer (accounts require a non-null `issuer_id`, §3.2), and for `cli.py`'s `import`
    command confirming a statement whose extractor was pinned explicitly
    (`--parser-id`/`--layout-spec-id`) but whose issuer never matched any registered `Issuer`
    (§3.12a)."""
    issuer = session.execute(select(Issuer).where(Issuer.slug == "unknown")).scalar_one_or_none()
    if issuer is None:
        issuer = Issuer(name="Unknown", slug="unknown", match_terms="[]")
        session.add(issuer)
        session.flush()
    return issuer.id


# --- Statements ------------------------------------------------------------------------------------


def get_statement(session: Session, statement_id: int) -> Statement | None:
    return session.get(Statement, statement_id)


def staged_pdf_path(statement: Statement) -> Path | None:
    """The one PDF `statement` can still be re-read from, or `None` if none is available (it was
    never kept, `[privacy] store_pdf_copies` was off, and it is already confirmed so its upload
    was deleted; or the kept copy was moved out of the documents folder or deleted).

    Checks the kept copy first (`stored_path`, relative to the documents folder, with a lookup by
    content when the user renamed or moved the file), then the content-hash upload in
    ``incoming/`` every upload writes at `propose_import` time (still present for a statement
    not yet confirmed)."""
    kept = docs.kept_pdf(statement.stored_path, statement.file_sha256)
    if kept is not None:
        return kept
    return docs.staged_pdf(statement.file_sha256)


def kept_pdf_path(statement: Statement) -> Path | None:
    """The statement's *kept* copy (recorded path, else found by content: a moved file still
    counts), not the staged upload: what a re-import reads."""
    return docs.kept_pdf(statement.stored_path, statement.file_sha256)


def statement_pdf_missing(statement: Statement, *, search: bool = True) -> bool:
    """The statement recorded a kept copy, but it is gone from the documents folder (moved out or
    deleted by hand) and no upload is left to fall back to.

    ``search=False`` is for list views: the folder is never walked or hashed (a file that was
    moved is only found when its new place is already known), see `core.documents.kept_pdf`."""
    if not statement.stored_path:
        return False
    if search:
        return staged_pdf_path(statement) is None
    kept = docs.kept_pdf(statement.stored_path, statement.file_sha256, search=False)
    return kept is None and docs.staged_pdf(statement.file_sha256) is None


def list_statements(session: Session, *, user_id: int | None) -> Sequence[Statement]:
    """A person's (or everyone's) statements, newest import first; `id` breaks ties so the order
    never depends on how the database happens to scan. The Import screen re-sorts the whole list
    as the person chooses, so the API takes no sort parameters."""
    stmt: Select[Statement] = select(Statement).order_by(
        Statement.ingested_at.desc(), Statement.id.desc()
    )
    if user_id is not None:
        # A person's statements: those imported into one of their accounts, plus those uploaded
        # for them that have no account yet (awaiting an extractor, failed, unreadable).
        stmt = stmt.join(Account, Statement.account_id == Account.id, isouter=True).where(
            or_(
                Account.user_id == user_id,
                and_(Statement.account_id.is_(None), Statement.user_id == user_id),
            )
        )
    return session.execute(stmt).scalars().all()


def statement_user_id(session: Session, statement: Statement) -> int | None:
    """Whose statement it is: the owner of its account once imported, else the user it was
    uploaded for (`statements.user_id`)."""
    if statement.account_id is not None:
        account = session.get(Account, statement.account_id)
        if account is not None:
            return account.user_id
    return statement.user_id


@dataclass(frozen=True, slots=True)
class StatementRowStats:
    """What a statement's rows add on top of what the parser extracted."""

    manual_count: int = 0
    excluded_count: int = 0
    #: Live adjustment of the parsed total: the current amounts of the rows that count (corrected
    #: amounts, hand-added rows, minus excluded ones) against the amounts as imported.
    adjustment_minor: int = 0


def statement_row_stats(
    session: Session, statement_ids: Sequence[int]
) -> dict[int, StatementRowStats]:
    """`StatementRowStats` per statement id, in one grouped query per chunk (no N+1 in lists).

    ``adj(S) = sum(t.excluded ? 0 : t.amount_minor) - sum(parsed t: coalesce(orig_amount_minor,
    amount_minor))``: with no corrections, manual rows or exclusions it is zero, so the stored
    ``parsed_total_minor`` (the sum as extracted) is the figure the balance equation is checked
    against, and every later edit moves the delta without any bookkeeping.
    """
    stats: dict[int, StatementRowStats] = {}
    ids = list(dict.fromkeys(statement_ids))
    live = case((Transaction.excluded.is_(True), 0), else_=Transaction.amount_minor)
    imported = case(
        (
            Transaction.source == "parsed",
            func.coalesce(Transaction.orig_amount_minor, Transaction.amount_minor),
        ),
        else_=0,
    )
    for start in range(0, len(ids), _IN_CHUNK):
        chunk = ids[start : start + _IN_CHUNK]
        rows = session.execute(
            select(
                Transaction.statement_id,
                func.sum(case((Transaction.source == "manual", 1), else_=0)),
                func.sum(case((Transaction.excluded.is_(True), 1), else_=0)),
                func.sum(live) - func.sum(imported),
            )
            .where(Transaction.statement_id.in_(chunk))
            .group_by(Transaction.statement_id)
        ).all()
        for statement_id, manual, excluded, adjustment in rows:
            stats[statement_id] = StatementRowStats(
                manual_count=int(manual or 0),
                excluded_count=int(excluded or 0),
                adjustment_minor=int(adjustment or 0),
            )
    return stats


def statement_adjustments(session: Session, statement_ids: Sequence[int]) -> dict[int, int]:
    """The live adjustment of each statement's parsed total (see `statement_row_stats`)."""
    return {i: s.adjustment_minor for i, s in statement_row_stats(session, statement_ids).items()}


@dataclass(frozen=True, slots=True)
class Reconciliation:
    #: ``adjusted total - expected``; 0 when the balance equation holds.
    delta_minor: int
    #: What the balances say the rows should sum to.
    expected_minor: int
    #: The parsed total with the live adjustment (what the statement's rows sum to now).
    total_minor: int


def reconciliation(
    session: Session, statement: Statement, adjustment: int = 0
) -> Reconciliation | None:
    """The balance check (§3.1, A25) on the statement's rows as they are now (``adjustment`` from
    `statement_row_stats`), or `None` when no balance was read (or no account type is known).

    Credit: ``closing - opening == sum(amount)``; checking/savings:
    ``opening - closing == sum(amount)`` (§3.1).
    """
    if (
        statement.opening_balance_minor is None
        or statement.closing_balance_minor is None
        or statement.parsed_total_minor is None
    ):
        return None
    account = session.get(Account, statement.account_id) if statement.account_id else None
    if account is None:
        return None
    opening = statement.opening_balance_minor
    closing = statement.closing_balance_minor
    expected = (closing - opening) if account.account_type == "credit" else (opening - closing)
    total = statement.parsed_total_minor + adjustment
    return Reconciliation(delta_minor=total - expected, expected_minor=expected, total_minor=total)


def reconciliation_delta_minor(
    session: Session, statement: Statement, adjustment: int | None = None
) -> int | None:
    """Signed minor units, ``actual - expected``; 0 when the balance equation reconciles exactly,
    `None` when it cannot be checked. ``adjustment`` defaults to the statement's live one."""
    if adjustment is None:
        adjustment = statement_adjustments(session, [statement.id]).get(statement.id, 0)
    found = reconciliation(session, statement, adjustment)
    return found.delta_minor if found is not None else None


def delete_statement(session: Session, statement: Statement) -> tuple[str | None, str]:
    """Delete the row (and, by cascade, its transactions). Returns ``(stored_path, sha256)`` for
    `discard_pdf_copy`, which the caller runs after committing: the PDF is removed with the row
    unless another row still refers to the same file."""
    kept = (statement.stored_path, statement.file_sha256)
    session.delete(statement)
    session.flush()
    return kept


def discard_pdf_copy(
    session: Session,
    stored_path: str | None,
    sha256: str,
    *,
    in_place: bool = False,
    delete_file: bool = False,
) -> None:
    """Remove the PDF of a deleted statement (after the delete was committed). The app's own copy
    goes; a file the user put in the documents folder (``in_place``) stays unless ``delete_file``."""
    from personal_finance_analyzer.db import documents as doc_files

    doc_files.remove_row_file(
        session, stored_path, sha256, in_place=in_place, delete_file=delete_file
    )


# --- Transactions ----------------------------------------------------------------------------------


def get_transaction(session: Session, transaction_id: int) -> Transaction | None:
    return session.get(Transaction, transaction_id)


@dataclass(frozen=True, slots=True)
class TransactionFilters:
    """The filter set `GET /transactions`, `GET /transactions/ids` and `GET /export` all share, so
    "the rows this filter shows", "select all of them" and "export them" can never disagree.

    `kinds` wins over `include_non_spend`; with neither, only spend-relevant kinds are listed.
    `uncategorized` selects rows with no category or the `others/uncategorized` fallback
    (`True`) or everything else (`False`). `currency=None` means every currency. `conflict` is
    the "Conflicting suggestions" filter.
    """

    user_ids: list[int] | None = None
    account_ids: list[int] | None = None
    statement_id: int | None = None
    date_from: date | None = None
    date_to: date | None = None
    category_keys: list[str] | None = None
    subcategory_keys: list[str] | None = None
    amount_min_minor: int | None = None
    amount_max_minor: int | None = None
    kinds: list[str] | None = None
    include_non_spend: bool = False
    needs_review: bool | None = None
    uncategorized: bool | None = None
    search: str | None = None
    currency: str | None = "USD"
    #: `True` keeps only rows whose cascade layers disagree (see `classify.candidates`); `False`
    #: keeps the rest. Evaluated in Python over the rows every other filter matched
    #: (`_matching_ids`), so it is the one filter that is not part of `_transaction_conditions`.
    conflict: bool | None = None
    #: The `[classify]` settings the `conflict` filter's suggestions are computed with.
    learning: ClassifyConfig | None = None
    #: Rows the user excluded from totals: `hide` (the default, "my real transactions"), `only`
    #: them, or `include` everything.
    excluded: str = "hide"
    #: `parsed` (read from a statement) or `manual` (added by hand); `None` = both.
    source: str | None = None


def uncategorized_clause() -> ColumnElement[bool]:
    """Rows with no category at all, or parked in the `others/uncategorized` fallback (what the
    cascade writes when nothing, including the LLM, could place a transaction)."""
    fallback_ids = (
        select(Subcategory.id)
        .join(Category, Subcategory.category_id == Category.id)
        .where(Category.key == "others", Subcategory.key == "uncategorized")
    )
    return or_(Transaction.category_id.is_(None), Transaction.subcategory_id.in_(fallback_ids))


def unclassified_clause() -> ColumnElement[bool]:
    """Rows a re-classification should reconsider: uncategorized (see `uncategorized_clause`) or
    still flagged `needs_review`, but never one the user corrected by hand (those are final)."""
    return and_(
        or_(uncategorized_clause(), Transaction.needs_review.is_(True)),
        Transaction.classified_by.is_distinct_from(USER_CLASSIFIED),
        Transaction.excluded.is_(False),
    )


def _transaction_conditions(filters: TransactionFilters) -> list[ColumnElement[bool]]:
    conditions: list[ColumnElement[bool]] = []
    if filters.currency is not None:
        conditions.append(Transaction.currency == filters.currency)
    if filters.user_ids is not None:
        conditions.append(Transaction.user_id.in_(filters.user_ids))
    if filters.account_ids is not None:
        conditions.append(Transaction.account_id.in_(filters.account_ids))
    if filters.statement_id is not None:
        conditions.append(Transaction.statement_id == filters.statement_id)
    if filters.date_from is not None:
        conditions.append(Transaction.posted_date >= filters.date_from.isoformat())
    if filters.date_to is not None:
        conditions.append(Transaction.posted_date <= filters.date_to.isoformat())
    # Subqueries rather than joins: an inner join on `categories` would silently drop every
    # uncategorized row whenever any category filter is set, and the filters compose freely.
    if filters.category_keys is not None:
        conditions.append(
            Transaction.category_id.in_(
                select(Category.id).where(Category.key.in_(filters.category_keys))
            )
        )
    if filters.subcategory_keys is not None:
        conditions.append(
            Transaction.subcategory_id.in_(
                select(Subcategory.id).where(Subcategory.key.in_(filters.subcategory_keys))
            )
        )
    if filters.amount_min_minor is not None:
        conditions.append(Transaction.amount_minor >= filters.amount_min_minor)
    if filters.amount_max_minor is not None:
        conditions.append(Transaction.amount_minor <= filters.amount_max_minor)
    if filters.kinds is not None:
        conditions.append(Transaction.kind.in_(filters.kinds))
    elif not filters.include_non_spend:
        conditions.append(Transaction.kind.in_(("purchase", "fee", "interest", "refund")))
    if filters.needs_review is not None:
        conditions.append(Transaction.needs_review.is_(filters.needs_review))
    if filters.uncategorized is not None:
        clause = uncategorized_clause()
        conditions.append(clause if filters.uncategorized else not_(clause))
    if filters.search:
        conditions.append(Transaction.description_clean.contains(filters.search, autoescape=True))
    if filters.excluded == "hide":
        conditions.append(Transaction.excluded.is_(False))
    elif filters.excluded == "only":
        conditions.append(Transaction.excluded.is_(True))
    if filters.source is not None:
        conditions.append(Transaction.source == filters.source)
    return conditions


def _transaction_order(sort: str | None) -> list[ColumnElement[Any]]:
    """`ORDER BY` for `sort` (`posted_date` or `amount_minor`, `-` prefix for descending; default
    newest first). `id` breaks ties so paging never repeats or skips a row."""
    key = sort or "-posted_date"
    column = {"posted_date": Transaction.posted_date, "amount_minor": Transaction.amount_minor}.get(
        key.removeprefix("-"), Transaction.posted_date
    )
    if key.startswith("-"):
        return [column.desc(), Transaction.id.desc()]
    return [column.asc(), Transaction.id.asc()]


def _matching_ids(
    session: Session, filters: TransactionFilters, order_by: Sequence[ColumnElement[Any]]
) -> list[int]:
    """Ids of the rows `filters` select, in `order_by` order. The `conflict` filter, when set, is
    applied here: SQL narrows the rows by every other filter, then `classify.candidates` decides
    per row (batched: one rule scan per distinct merchant) which of them have conflicting
    suggestions."""
    conditions = _transaction_conditions(filters)
    ids = list(
        session.execute(select(Transaction.id).where(*conditions).order_by(*order_by)).scalars()
    )
    if filters.conflict is None:
        return ids
    flags = conflict_flags(session, conditions, learning=filters.learning)
    return [i for i in ids if flags.get(i, False) is filters.conflict]


_IN_CHUNK = 500


def _by_ids(session: Session, ids: Sequence[int]) -> list[Transaction]:
    """The transactions for `ids`, in `ids` order (ids that vanished are dropped)."""
    if not ids:
        return []
    found: dict[int, Transaction] = {}
    # Chunked: an unfiltered export can match more ids than SQLite's bound-variable limit.
    for start in range(0, len(ids), _IN_CHUNK):
        chunk = ids[start : start + _IN_CHUNK]
        for t in session.execute(select(Transaction).where(Transaction.id.in_(chunk))).scalars():
            found[t.id] = t
    return [found[i] for i in ids if i in found]


def list_transactions(
    session: Session,
    filters: TransactionFilters,
    *,
    page: int,
    page_size: int,
    sort: str | None,
) -> tuple[list[Transaction], int]:
    page = max(page, 1)
    page_size = max(min(page_size, 500), 1)
    if filters.conflict is not None:
        # The conflict filter cannot be expressed in SQL, so page over the matching ids.
        ids = _matching_ids(session, filters, _transaction_order(sort))
        start = (page - 1) * page_size
        return _by_ids(session, ids[start : start + page_size]), len(ids)

    conditions = _transaction_conditions(filters)
    total = session.execute(
        select(func.count()).select_from(Transaction).where(*conditions)
    ).scalar_one()
    stmt = (
        select(Transaction)
        .where(*conditions)
        .order_by(*_transaction_order(sort))
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    return list(session.execute(stmt).scalars().all()), total


def transaction_ids(
    session: Session, filters: TransactionFilters, *, sort: str | None
) -> list[int]:
    """Every id `list_transactions` would page through for `filters`, in the same order (no page
    cap, so "select all N matching" really selects N)."""
    return _matching_ids(session, filters, _transaction_order(sort))


def export_transactions(session: Session, filters: TransactionFilters) -> list[Transaction]:
    """Every transaction matching `filters`, oldest first (the export's order)."""
    if filters.conflict is not None:
        ids = _matching_ids(session, filters, [Transaction.posted_date.asc(), Transaction.id.asc()])
        return _by_ids(session, ids)
    stmt = (
        select(Transaction)
        .where(*_transaction_conditions(filters))
        .order_by(Transaction.posted_date, Transaction.id)
    )
    return list(session.execute(stmt).scalars().all())


def category_key_of(session: Session, transaction: Transaction) -> str | None:
    if transaction.category_id is None:
        return None
    category = session.get(Category, transaction.category_id)
    return category.key if category is not None else None


def subcategory_key_of(session: Session, transaction: Transaction) -> str | None:
    if transaction.subcategory_id is None:
        return None
    sub = session.get(Subcategory, transaction.subcategory_id)
    return sub.key if sub is not None else None


def update_transaction_fields(
    session: Session,
    transaction: Transaction,
    *,
    kind: str | None,
    notes: str | None,
    learning: ClassifyConfig | None = None,
) -> Transaction:
    """Update fields that are plain CRUD (not routed through `apply_user_correction`).

    Changing `kind` is a one-time edit of this transaction (see `cascade.apply_kind_edit`: a row
    moved between spend and payment/transfer is re-filed to match, so payments never stay
    frozen under "Payments & transfers" as spending). When the row already has a real
    category it is marked `classified_by='user'`, so no automated pass reverts the edit. A
    kind-only edit on a row that is still uncategorized does *not* freeze it: the user said
    something about the kind, not the category, and locking would leave the row uncategorized
    forever (every re-classify, rule and LLM pass skips a `user` row). Its category can still be
    filled in; the kind itself only changes again through a rule's explicit kind override.
    `notes` never lock a row.
    """
    if kind is not None and kind != transaction.kind:
        gateway.apply_kind_edit(session, transaction, cast(Kind, kind), learning=learning)
    if notes is not None:
        transaction.notes = notes
    transaction.updated_at = utcnow_iso()
    session.flush()
    return transaction


def apply_field_corrections(
    session: Session,
    txn: Transaction,
    *,
    posted_date: str | None,
    description_clean: str | None,
    amount_minor: int | None,
    revert_fields: Sequence[str] = (),
) -> None:
    """Correct (or put back) a transaction's date, amount and cleaned description.

    ``orig_X`` non-NULL means "the user corrected X and this is the imported value"; the live
    column always holds what analytics, exports and the grid show.

    * **Set** (``posted_date`` ISO text, ``amount_minor`` signed minor units with positive =
      money out, ``description_clean``): if ``orig_X`` is NULL it first takes the current value;
      then ``X`` is overwritten. Setting a field back to its imported value clears the correction.
    * **Revert** (names in ``revert_fields``): ``X`` returns to ``orig_X`` and ``orig_X`` is cleared;
      a field that is not corrected is left alone.
    * An amount change needs no bookkeeping: the reconciliation adds the rows' live adjustment
      (`statement_row_stats`), so the delta follows the corrected figures by itself.

    Never touches ``dedupe_hash``, ``description_raw``, ``merchant_key``, ``classified_by``,
    ``needs_review``, ``kind`` or ``is_spend``: a correction is not a category decision and must
    not change what an overlapping re-import is deduplicated against. Flushes, does not commit.
    """
    if posted_date is not None and posted_date != txn.posted_date:
        if txn.orig_posted_date is None:
            txn.orig_posted_date = txn.posted_date
        txn.posted_date = posted_date
        if txn.posted_date == txn.orig_posted_date:
            txn.orig_posted_date = None
    if description_clean is not None and description_clean != txn.description_clean:
        if txn.orig_description_clean is None:
            txn.orig_description_clean = txn.description_clean
        txn.description_clean = description_clean
        if txn.description_clean == txn.orig_description_clean:
            txn.orig_description_clean = None
    if amount_minor is not None and amount_minor != txn.amount_minor:
        if txn.orig_amount_minor is None:
            txn.orig_amount_minor = txn.amount_minor
        txn.amount_minor = amount_minor
        if txn.amount_minor == txn.orig_amount_minor:
            txn.orig_amount_minor = None
    if "posted_date" in revert_fields and txn.orig_posted_date is not None:
        txn.posted_date = txn.orig_posted_date
        txn.orig_posted_date = None
    if "description_clean" in revert_fields and txn.orig_description_clean is not None:
        txn.description_clean = txn.orig_description_clean
        txn.orig_description_clean = None
    if "amount_minor" in revert_fields and txn.orig_amount_minor is not None:
        txn.amount_minor = txn.orig_amount_minor
        txn.orig_amount_minor = None
    txn.updated_at = utcnow_iso()
    session.flush()


def set_excluded(session: Session, transaction_ids: Sequence[int], excluded: bool) -> list[int]:
    """Exclude (or include again) the listed rows; returns the ids that actually changed (missing
    ids and rows already in that state are skipped). Does not commit."""
    changed: list[int] = []
    for txn in _by_ids(session, list(dict.fromkeys(transaction_ids))):
        if txn.excluded is excluded:
            continue
        txn.excluded = excluded
        txn.updated_at = utcnow_iso()
        changed.append(txn.id)
    session.flush()
    return changed


def delete_manual_transaction(session: Session, txn: Transaction) -> bool:
    """Delete a hand-added row. Rows read from a statement are refused (returns False): a
    re-import would bring them back, so they are excluded instead. Does not commit."""
    if txn.source != "manual":
        return False
    session.delete(txn)
    session.flush()
    return True


def merchant_display_names(session: Session, merchant_keys: Sequence[str]) -> dict[str, str]:
    """A friendlier label for each `merchant_key` in `merchant_keys`, for
    `GET /api/analytics/top-merchants` (never egressed — `description_clean` is egress-eligible
    in general, but this never leaves the response): the most common non-null
    `merchant_canonical` recorded for that key across every transaction, tie-broken
    lexicographically; or, when a key has none, the A5 representative `description_clean`
    (the modal value, tie-broken shortest then lexicographic — mirrors
    `classify.cascade._select_representative`'s own tie-break exactly, without importing that
    module's private helper across a package boundary)."""
    if not merchant_keys:
        return {}

    rows = session.execute(
        select(
            Transaction.merchant_key, Transaction.merchant_canonical, Transaction.description_clean
        ).where(Transaction.merchant_key.in_(merchant_keys))
    ).all()

    canonical_counts: dict[str, Counter[str]] = {}
    description_counts: dict[str, Counter[str]] = {}
    for merchant_key, merchant_canonical, description_clean in rows:
        if merchant_canonical:
            canonical_counts.setdefault(merchant_key, Counter())[merchant_canonical] += 1
        description_counts.setdefault(merchant_key, Counter())[description_clean] += 1

    display_names: dict[str, str] = {}
    for merchant_key in merchant_keys:
        canonical = canonical_counts.get(merchant_key)
        if canonical:
            top_count = max(canonical.values())
            display_names[merchant_key] = sorted(
                name for name, count in canonical.items() if count == top_count
            )[0]
            continue
        descriptions = description_counts.get(merchant_key)
        if descriptions:
            top_count = max(descriptions.values())
            display_names[merchant_key] = sorted(
                (d for d, count in descriptions.items() if count == top_count),
                key=lambda d: (len(d), d),
            )[0]
    return display_names


# --- Issuers ---------------------------------------------------------------------------------------


def list_issuers(session: Session) -> Sequence[Issuer]:
    return session.execute(select(Issuer).order_by(Issuer.id)).scalars().all()


def get_issuer(session: Session, issuer_id: int) -> Issuer | None:
    return session.get(Issuer, issuer_id)


class DuplicateIssuerError(Exception):
    """An issuer with the same name or slug already exists; `existing` is that issuer."""

    def __init__(self, existing: Issuer) -> None:
        super().__init__(f"An issuer named '{existing.name}' already exists.")
        self.existing = existing


class DuplicateLayoutSpecError(Exception):
    """A layout spec with the same `parser_id` (name + version) already exists."""

    def __init__(self, name: str, version: int) -> None:
        super().__init__(f"A layout spec named '{name}' (version {version}) already exists.")


def find_issuer_conflict(session: Session, name: str) -> Issuer | None:
    """The existing issuer `name` would collide with: same name, or same derived slug."""
    return session.execute(
        select(Issuer).where((Issuer.slug == _slugify(name)) | (Issuer.name == name)).limit(1)
    ).scalar_one_or_none()


def create_issuer(session: Session, *, name: str, match_terms: list[str]) -> Issuer:
    """Raises `DuplicateIssuerError` if the name or slug is taken (including a concurrent insert
    that wins the race between the check and the flush)."""
    conflict = find_issuer_conflict(session, name)
    if conflict is not None:
        raise DuplicateIssuerError(conflict)
    slug = _slugify(name)
    issuer = Issuer(name=name, slug=slug, match_terms=json.dumps(match_terms or [name]))
    session.add(issuer)
    try:
        session.flush()
    except IntegrityError:
        session.rollback()
        conflict = find_issuer_conflict(session, name)
        if conflict is None:
            raise
        raise DuplicateIssuerError(conflict) from None
    return issuer


def remembered_spec_problem(session: Session, issuer_id: int, spec_id: int) -> str | None:
    """Why ``spec_id`` cannot be the remembered extractor of issuer ``issuer_id`` (None when it
    can): it must exist, be approved and belong to that issuer."""
    spec = session.get(LayoutSpec, spec_id)
    if spec is None:
        return "layout spec not found"
    if spec.issuer_id != issuer_id:
        return "that layout spec belongs to another issuer"
    if not spec.approved:
        return "that layout spec is not approved yet"
    return None


def update_issuer(
    session: Session,
    issuer: Issuer,
    *,
    name: str | None,
    match_terms: list[str] | None,
    default_spec_id: int | None,
    default_parser_id: str | None = None,
    clear_default: bool = False,
    learned_terms: list[str] | None = None,
) -> Issuer:
    """`clear_default` removes the remembered extractor (both columns) before any new default is
    applied."""
    if name is not None and name != issuer.name:
        conflict = session.execute(
            select(Issuer).where(Issuer.name == name, Issuer.id != issuer.id)
        ).scalar_one_or_none()
        if conflict is not None:
            raise DuplicateIssuerError(conflict)
        issuer.name = name
    if match_terms is not None:
        issuer.match_terms = json.dumps(match_terms)
    if learned_terms is not None:
        issuer.learned_terms = json.dumps(clean_terms(learned_terms))
    if clear_default:
        issuer.default_spec_id = None
        issuer.default_parser_id = None
    if default_spec_id is not None:
        issuer.default_spec_id = default_spec_id
        issuer.default_parser_id = None  # the remembered extractor is one or the other
    elif default_parser_id is not None:
        issuer.default_parser_id = default_parser_id
        issuer.default_spec_id = None
    session.flush()
    return issuer


def delete_issuer(session: Session, issuer: Issuer) -> None:
    session.delete(issuer)
    session.flush()


def _slugify(name: str) -> str:
    slug = "".join(ch.lower() if ch.isalnum() else "-" for ch in name).strip("-")
    while "--" in slug:
        slug = slug.replace("--", "-")
    return slug or uuid.uuid4().hex[:8]


# --- Layout specs ------------------------------------------------------------------------------------


def list_layout_specs(session: Session) -> Sequence[LayoutSpec]:
    return (
        session.execute(select(LayoutSpec).order_by(LayoutSpec.name, LayoutSpec.version))
        .scalars()
        .all()
    )


def get_layout_spec(session: Session, spec_id: int) -> LayoutSpec | None:
    return session.get(LayoutSpec, spec_id)


def create_layout_spec(
    session: Session, *, name: str, spec_yaml: str, issuer_id: int | None, version: int = 1
) -> LayoutSpec:
    slug = _slugify(name)
    parser_id = f"spec_{slug}_v{version}"
    if session.execute(
        select(LayoutSpec.id).where(
            or_(
                LayoutSpec.parser_id == parser_id,
                (LayoutSpec.name == name) & (LayoutSpec.version == version),
            )
        )
    ).first():
        raise DuplicateLayoutSpecError(name, version)
    spec = LayoutSpec(
        name=name,
        version=version,
        parser_id=parser_id,
        issuer_id=issuer_id,
        spec_yaml=spec_yaml,
        source="pasted",
        approved=False,
    )
    session.add(spec)
    session.flush()
    return spec


def revise_layout_spec(
    session: Session, previous: LayoutSpec, *, spec_yaml: str, issuer_id: int | None
) -> LayoutSpec:
    return create_layout_spec(
        session,
        name=previous.name,
        spec_yaml=spec_yaml,
        issuer_id=issuer_id if issuer_id is not None else previous.issuer_id,
        version=previous.version + 1,
    )


def approve_layout_spec(session: Session, spec: LayoutSpec) -> LayoutSpec:
    spec.approved = True
    gateway.advance_remembered_spec(session, spec)
    session.flush()
    return spec


# --- Rules -----------------------------------------------------------------------------------------


def list_rules(session: Session) -> Sequence[Rule]:
    return session.execute(select(Rule).order_by(Rule.priority, Rule.id)).scalars().all()


def get_rule(session: Session, rule_id: int) -> Rule | None:
    return session.get(Rule, rule_id)


def create_rule(
    session: Session,
    *,
    pattern: str,
    match_type: str,
    category_id: int,
    subcategory_id: int,
    kind_override: str | None,
    user_id: int | None = None,
    priority: int = 100,
) -> Rule:
    rule = Rule(
        priority=priority,
        user_id=user_id,
        match_type=match_type,
        pattern=pattern,
        category_id=category_id,
        subcategory_id=subcategory_id,
        kind_override=kind_override,
        source="user",
    )
    session.add(rule)
    session.flush()
    return rule


def update_rule(
    session: Session,
    rule: Rule,
    *,
    pattern: str | None,
    category_id: int | None,
    subcategory_id: int | None,
    kind_override: str | None,
) -> Rule:
    if pattern is not None:
        rule.pattern = pattern
    if category_id is not None:
        rule.category_id = category_id
    if subcategory_id is not None:
        rule.subcategory_id = subcategory_id
    if kind_override is not None:
        rule.kind_override = kind_override
    session.flush()
    return rule


def delete_rule(session: Session, rule: Rule) -> None:
    session.delete(rule)
    session.flush()


def category_by_key(session: Session, key: str) -> Category | None:
    """The *active* category with ``key`` (archived/merged categories are not valid targets)."""
    return session.execute(
        select(Category).where(Category.key == key, Category.status == "active")
    ).scalar_one_or_none()


def subcategory_by_key(session: Session, category_id: int, key: str) -> Subcategory | None:
    """The live (active or pending-approval) subcategory; archived/merged ones are rejected."""
    return session.execute(
        select(Subcategory).where(
            Subcategory.category_id == category_id,
            Subcategory.key == key,
            Subcategory.status.in_(("active", "pending_approval")),
        )
    ).scalar_one_or_none()


# --- Taxonomy ----------------------------------------------------------------------------------------


def list_categories_with_subcategories(
    session: Session, *, include_archived: bool = False
) -> Sequence[Category]:
    stmt = select(Category).order_by(Category.sort_order, Category.id)
    if not include_archived:
        stmt = stmt.where(Category.status == "active")
    return session.execute(stmt).scalars().all()


def subcategories_for_category(
    session: Session, category_id: int, *, include_archived: bool = False
) -> Sequence[Subcategory]:
    stmt = (
        select(Subcategory)
        .where(Subcategory.category_id == category_id)
        .order_by(Subcategory.sort_order, Subcategory.id)
    )
    if not include_archived:
        stmt = stmt.where(Subcategory.status.in_(("active", "pending_approval")))
    return session.execute(stmt).scalars().all()


def get_subcategory(session: Session, subcategory_id: int) -> Subcategory | None:
    return session.get(Subcategory, subcategory_id)


# --- LLM runs ----------------------------------------------------------------------------------------


def list_llm_runs(session: Session) -> Sequence[LlmRun]:
    return session.execute(select(LlmRun).order_by(LlmRun.id.desc())).scalars().all()
