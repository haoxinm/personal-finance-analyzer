"""User edits to the taxonomy (add, rename, reorder, archive, merge, move).

Every function takes a session, flushes, and never commits (the caller owns the transaction).
Rows are never deleted: a removed category/subcategory becomes `archived` (optionally with
`merged_into` pointing at where its data went) or `merged`, so `classifications` audit rows,
`sync_taxonomy` and `resolve_pair` keep working. Keys are immutable; "rename" changes the label.

Protected rows (`others`, `others/uncategorized`, `others/payments_transfers`, `online_shopping`)
can be relabelled but never archived, merged or moved: the cascade, the batching fallback, the eval
harness and the filters refer to them by key.

`remap_subcategory` is THE single place that rewrites data referencing a subcategory when it is
merged, archived or reassigned. Any new table that stores `subcategory_id`/`category_id` must be
handled there (see the extension point in that function).
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify import learning
from personal_finance_analyzer.classify.llm.egress import matches_forbidden
from personal_finance_analyzer.classify.taxonomy import ACTIVE, PENDING, resolve_pair
from personal_finance_analyzer.core.errors import PfaError
from personal_finance_analyzer.db.models import (
    Category,
    CategoryCorrection,
    MerchantMap,
    Rule,
    Subcategory,
    Transaction,
    utcnow_iso,
)

MAX_LABEL_LENGTH = 60
_KEY_RE = re.compile(r"^[a-z0-9]+(_[a-z0-9]+)*$")
_LIVE = (ACTIVE, PENDING)


class TaxonomyError(PfaError):
    """Base class for taxonomy edit failures."""

    code = "taxonomy_error"


class TaxonomyNotFound(TaxonomyError):
    code = "taxonomy_not_found"


class TaxonomyInvalid(TaxonomyError):
    """The request is malformed (bad name, duplicate label, wrong key set, ...)."""

    code = "taxonomy_invalid"


class TaxonomyConflict(TaxonomyError):
    """The edit conflicts with current state (protected row, in use without a reassignment
    target, would leave a category empty, key collision). ``impact`` carries counts when the
    conflict is about data in use."""

    code = "taxonomy_conflict"

    def __init__(self, message: str, impact: CategoryImpact | SubcategoryImpact | None = None):
        super().__init__(message)
        self.impact = impact


class TaxonomyProtected(TaxonomyConflict):
    code = "taxonomy_protected"


@dataclass(frozen=True, slots=True)
class RemapCounts:
    transactions: int = 0
    merchant_map: int = 0
    rules: int = 0
    corrections: int = 0

    @property
    def total(self) -> int:
        return self.transactions + self.merchant_map + self.rules + self.corrections


@dataclass(frozen=True, slots=True)
class SubcategoryImpact:
    id: int
    key: str
    label: str
    transactions: int
    merchant_map: int
    rules: int
    learned: int = 0

    @property
    def in_use(self) -> bool:
        return (self.transactions + self.merchant_map + self.rules + self.learned) > 0


@dataclass(frozen=True, slots=True)
class CategoryImpact:
    category_key: str
    subcategories: tuple[SubcategoryImpact, ...] = field(default_factory=tuple)

    @property
    def transactions(self) -> int:
        return sum(s.transactions for s in self.subcategories)

    @property
    def merchant_map(self) -> int:
        return sum(s.merchant_map for s in self.subcategories)

    @property
    def rules(self) -> int:
        return sum(s.rules for s in self.subcategories)

    @property
    def learned(self) -> int:
        return sum(s.learned for s in self.subcategories)

    @property
    def in_use(self) -> bool:
        return any(s.in_use for s in self.subcategories)


# --------------------------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------------------------


def slugify(label: str) -> str:
    """`Eating Out!` -> `eating_out`. Falls back to `item` when nothing alphanumeric remains."""
    slug = re.sub(r"[^a-z0-9]+", "_", label.casefold()).strip("_")
    return slug or "item"


def _strip_invisible(text: str) -> str:
    """Drop Unicode format characters (category Cf: zero-width, bidi marks and overrides, ...)."""
    return "".join(ch for ch in text if unicodedata.category(ch) != "Cf")


def _clean_label(raw: str) -> str:
    """Validate and normalise a user-authored name.

    Labels are sent to the LLM provider in the classification prompt (I1), so besides length and
    control characters this NFKC-normalises (folding look-alike digits and `@`), strips format and
    bidi characters, and rejects anything matching the egress `FORBIDDEN` patterns.
    """
    label = " ".join(_strip_invisible(unicodedata.normalize("NFKC", raw)).split())
    if not label:
        raise TaxonomyInvalid("name must not be empty")
    if len(label) > MAX_LABEL_LENGTH:
        raise TaxonomyInvalid(f"name must be at most {MAX_LABEL_LENGTH} characters")
    if any(unicodedata.category(ch) in ("Cc", "Cs", "Co") for ch in label):
        raise TaxonomyInvalid("name contains control characters")
    if matches_forbidden(label):
        raise TaxonomyInvalid(
            "name looks like personal data (an account number, email, phone, amount or date); "
            "category names are sent to your LLM provider"
        )
    return label


def _category(session: Session, key: str) -> Category:
    cat = session.execute(select(Category).where(Category.key == key)).scalar_one_or_none()
    if cat is None:
        raise TaxonomyNotFound(f"no category {key!r}")
    return cat


def _active_category(session: Session, key: str) -> Category:
    cat = _category(session, key)
    if cat.status != ACTIVE:
        raise TaxonomyConflict(f"category {key!r} is {cat.status}")
    return cat


def _subcategory(session: Session, sub_id: int) -> Subcategory:
    sub = session.get(Subcategory, sub_id)
    if sub is None:
        raise TaxonomyNotFound(f"no subcategory with id {sub_id}")
    return sub


def _live_subs(session: Session, category_id: int) -> list[Subcategory]:
    return list(
        session.execute(
            select(Subcategory)
            .where(Subcategory.category_id == category_id, Subcategory.status.in_(_LIVE))
            .order_by(Subcategory.sort_order, Subcategory.id)
        ).scalars()
    )


def _unique_category_key(session: Session, label: str) -> str:
    taken = set(session.execute(select(Category.key)).scalars())
    base = slugify(label)
    key, n = base, 2
    while key in taken:
        key = f"{base}_{n}"
        n += 1
    return key


def _unique_sub_key(session: Session, category_id: int, label: str) -> str:
    taken = set(
        session.execute(
            select(Subcategory.key).where(Subcategory.category_id == category_id)
        ).scalars()
    )
    base = slugify(label)
    key, n = base, 2
    while key in taken:
        key = f"{base}_{n}"
        n += 1
    return key


def _check_category_label_free(
    session: Session, label: str, *, except_id: int | None = None
) -> None:
    for cat in session.execute(select(Category).where(Category.status == ACTIVE)).scalars():
        if cat.id != except_id and cat.label.casefold() == label.casefold():
            raise TaxonomyInvalid(f"a category named {cat.label!r} already exists")


def _check_sub_label_free(
    session: Session, category_id: int, label: str, *, except_id: int | None = None
) -> None:
    for sub in _live_subs(session, category_id):
        if sub.id != except_id and sub.label.casefold() == label.casefold():
            raise TaxonomyInvalid(f"a subcategory named {sub.label!r} already exists here")


def _count(
    session: Session,
    model: type[Transaction | MerchantMap | Rule | CategoryCorrection],
    sub_id: int,
) -> int:
    return int(
        session.execute(
            select(func.count()).select_from(model).where(model.subcategory_id == sub_id)
        ).scalar_one()
    )


def subcategory_impact(session: Session, sub_id: int) -> SubcategoryImpact:
    """How much data references one subcategory."""
    sub = _subcategory(session, sub_id)
    return SubcategoryImpact(
        id=sub.id,
        key=sub.key,
        label=sub.label,
        transactions=_count(session, Transaction, sub.id),
        merchant_map=_count(session, MerchantMap, sub.id),
        rules=_count(session, Rule, sub.id),
        learned=_count(session, CategoryCorrection, sub.id),
    )


def category_impact(session: Session, category_key: str) -> CategoryImpact:
    """Per-subcategory usage counts for a category's live subcategories."""
    cat = _category(session, category_key)
    return CategoryImpact(
        category_key=cat.key,
        subcategories=tuple(subcategory_impact(session, s.id) for s in _live_subs(session, cat.id)),
    )


# --------------------------------------------------------------------------------------------
# The single remap helper
# --------------------------------------------------------------------------------------------


def remap_subcategory(session: Session, from_sub_id: int, to_sub_id: int) -> RemapCounts:
    """Rewrite everything that points at ``from_sub_id`` to ``to_sub_id`` (and its category).

    Covers `transactions`, `merchant_map`, `rules` and learned `category_corrections`. `classified_by`, `confidence` and
    `needs_review` are left untouched: a remap follows a category to its new home, it is not a
    classification decision. Does not change either subcategory's status; callers mark the source
    `merged`/`archived` themselves. Does not commit.

    EXTENSION POINT: this is the only place other tables get remapped. A table that stores a
    subcategory/category id (e.g. `category_corrections`) must add its UPDATE below, keeping the
    same `synchronize_session=False` pattern and adding to `RemapCounts` if worth reporting.
    """
    if from_sub_id == to_sub_id:
        return RemapCounts()
    target = _subcategory(session, to_sub_id)
    _subcategory(session, from_sub_id)
    session.flush()
    now = utcnow_iso()
    txns = session.execute(
        update(Transaction)
        .where(Transaction.subcategory_id == from_sub_id)
        .values(subcategory_id=target.id, category_id=target.category_id, updated_at=now)
        .execution_options(synchronize_session=False)
    ).rowcount  # type: ignore[attr-defined]
    maps = session.execute(
        update(MerchantMap)
        .where(MerchantMap.subcategory_id == from_sub_id)
        .values(subcategory_id=target.id, category_id=target.category_id, updated_at=now)
        .execution_options(synchronize_session=False)
    ).rowcount  # type: ignore[attr-defined]
    rules = session.execute(
        update(Rule)
        .where(Rule.subcategory_id == from_sub_id)
        .values(subcategory_id=target.id, category_id=target.category_id)
        .execution_options(synchronize_session=False)
    ).rowcount  # type: ignore[attr-defined]
    corrections = learning.remap_corrections(session, from_sub_id, to_sub_id, target.category_id)
    # <-- extension point: add further tables here.
    session.expire_all()
    return RemapCounts(transactions=txns, merchant_map=maps, rules=rules, corrections=corrections)


def _reparent(session: Session, sub: Subcategory, new_category_id: int) -> None:
    """Move ``sub`` (same id) under another category, keeping every referencing row consistent."""
    session.flush()
    sub.category_id = new_category_id
    session.flush()
    now = utcnow_iso()
    for model, extra in (
        (Transaction, {"updated_at": now}),
        (MerchantMap, {"updated_at": now}),
        (Rule, {}),
    ):
        session.execute(
            update(model)
            .where(model.subcategory_id == sub.id)
            .values(category_id=new_category_id, **extra)
            .execution_options(synchronize_session=False)
        )
    session.execute(
        update(CategoryCorrection)
        .where(CategoryCorrection.subcategory_id == sub.id)
        .values(category_id=new_category_id)
        .execution_options(synchronize_session=False)
    )
    # <-- extension point: also re-point category_id of tables that denormalize it.
    session.expire_all()


def _resolve_target(
    session: Session, category_key: str, subcategory_key: str, *, exclude_category_id: int | None
) -> Subcategory:
    pair = resolve_pair(session, category_key, subcategory_key)
    if pair is None:
        raise TaxonomyInvalid(f"unknown reassignment target {category_key}/{subcategory_key}")
    category, sub = pair
    if exclude_category_id is not None and category.id == exclude_category_id:
        raise TaxonomyInvalid("reassignment target must be in a different category")
    return sub


# --------------------------------------------------------------------------------------------
# Categories
# --------------------------------------------------------------------------------------------


def create_category(
    session: Session, name: str, subcategory_names: list[str] | None = None
) -> Category:
    """Add a user category with its subcategories (default: one `General`)."""
    label = _clean_label(name)
    _check_category_label_free(session, label)
    sub_labels = [_clean_label(n) for n in (subcategory_names or [])] or ["General"]
    if len({s.casefold() for s in sub_labels}) != len(sub_labels):
        raise TaxonomyInvalid("subcategory names must be unique")
    next_order = int(session.execute(select(func.max(Category.sort_order))).scalar() or -1) + 1
    cat = Category(
        key=_unique_category_key(session, label),
        label=label,
        sort_order=next_order,
        status=ACTIVE,
        origin="user",
        protected=False,
        dynamic_subcategories=False,
    )
    session.add(cat)
    session.flush()
    for order, sub_label in enumerate(sub_labels):
        session.add(
            Subcategory(
                category_id=cat.id,
                key=_unique_sub_key(session, cat.id, sub_label),
                label=sub_label,
                origin="user",
                sort_order=order,
            )
        )
        session.flush()
    return cat


def update_category(
    session: Session, category_key: str, *, name: str | None = None, key: str | None = None
) -> Category:
    """Rename a category label or a custom key without changing ID-based references."""
    cat = _category(session, category_key)
    if key is not None and key != cat.key:
        if cat.protected or cat.origin != "user":
            raise TaxonomyProtected(f"category {category_key!r} key cannot be renamed")
        if not _KEY_RE.fullmatch(key):
            raise TaxonomyInvalid("key must use lowercase letters, digits and underscores")
        if session.scalar(select(Category.id).where(Category.key == key)) is not None:
            raise TaxonomyConflict(f"category key {key!r} already exists")
        cat.key = key
    if name is not None:
        label = _clean_label(name)
        if cat.status == ACTIVE:
            _check_category_label_free(session, label, except_id=cat.id)
        cat.label = label
    session.flush()
    return cat


def restore_category(session: Session, category_key: str) -> Category:
    cat = _category(session, category_key)
    if cat.status != "archived":
        raise TaxonomyConflict("only an archived category can be restored")
    _check_category_label_free(session, cat.label, except_id=cat.id)
    cat.status = ACTIVE
    # Data reassigned during archive stays with its target. Restore taxonomy rows only.
    cat.merged_into = None
    live_labels = {sub.label.casefold() for sub in _live_subs(session, cat.id)}
    # Older archives did not record which children were live. Restore those children individually.
    for sub in session.scalars(
        select(Subcategory)
        .where(
            Subcategory.category_id == cat.id,
            Subcategory.status == "archived",
            Subcategory.status_before_category_archive.in_(_LIVE),
        )
        .order_by(Subcategory.sort_order, Subcategory.id)
    ):
        previous_status = sub.status_before_category_archive
        sub.status_before_category_archive = None
        label = sub.label.casefold()
        if previous_status is None or label in live_labels:
            continue
        sub.status = previous_status
        sub.merged_into = None
        live_labels.add(label)
    session.flush()
    return cat


def delete_custom_category(session: Session, category_key: str) -> None:
    cat = _category(session, category_key)
    if cat.origin != "user" or cat.protected:
        raise TaxonomyProtected("built-in categories cannot be permanently deleted")
    if cat.status == ACTIVE:
        raise TaxonomyConflict("archive the category before permanently deleting it")
    if cat.status == "merged":
        raise TaxonomyConflict(
            "merged categories retain taxonomy history and cannot be permanently deleted"
        )
    subs = list(session.scalars(select(Subcategory).where(Subcategory.category_id == cat.id)))
    for sub in subs:
        if sub.origin != "user":
            raise TaxonomyConflict(
                "category contains built-in subcategories and cannot be permanently deleted"
            )
        if sub.status == "merged":
            raise TaxonomyConflict(
                "category has merged subcategory history that cannot be permanently deleted"
            )
        if subcategory_impact(session, sub.id).in_use:
            raise TaxonomyConflict(
                "category still has data references; archive with reassignment instead"
            )
        if (
            session.scalar(select(Subcategory.id).where(Subcategory.merged_into == sub.id))
            is not None
        ):
            raise TaxonomyConflict("category has taxonomy history that still points to it")
    if session.scalar(select(Category.id).where(Category.merged_into == cat.id)) is not None:
        raise TaxonomyConflict("category has taxonomy history that still points to it")
    for sub in subs:
        session.delete(sub)
    session.flush()
    session.delete(cat)
    session.flush()


def reorder_categories(session: Session, keys: list[str]) -> list[Category]:
    """Set the display order; ``keys`` must be exactly the active category keys."""
    active = {
        c.key: c
        for c in session.execute(select(Category).where(Category.status == ACTIVE)).scalars()
    }
    if len(set(keys)) != len(keys) or set(keys) != set(active):
        raise TaxonomyInvalid("keys must list every active category exactly once")
    for order, key in enumerate(keys):
        active[key].sort_order = order
    session.flush()
    return [active[k] for k in keys]


def archive_category(
    session: Session,
    category_key: str,
    *,
    reassign_category: str | None = None,
    reassign_subcategory: str | None = None,
) -> Category:
    """Archive a category. If any of its subcategories is in use, a reassignment target
    (``reassign_category``/``reassign_subcategory``) is required: all its data moves there.

    Raises:
        TaxonomyProtected: the category is protected.
        TaxonomyConflict: in use without a target, or it is the last active category.
    """
    cat = _active_category(session, category_key)
    if cat.protected:
        raise TaxonomyProtected(f"category {category_key!r} is protected")
    impact = category_impact(session, category_key)
    target: Subcategory | None = None
    if reassign_category is not None or reassign_subcategory is not None:
        if reassign_category is None or reassign_subcategory is None:
            raise TaxonomyInvalid("reassign_category and reassign_subcategory go together")
        target = _resolve_target(
            session, reassign_category, reassign_subcategory, exclude_category_id=cat.id
        )
    elif impact.in_use:
        raise TaxonomyConflict(
            f"category {category_key!r} is in use; choose where its data should go", impact
        )
    other_active = session.execute(
        select(func.count())
        .select_from(Category)
        .where(Category.status == ACTIVE, Category.id != cat.id)
    ).scalar_one()
    if other_active == 0:
        raise TaxonomyConflict("cannot archive the last active category")

    for sub in _live_subs(session, cat.id):
        if target is not None:
            remap_subcategory(session, sub.id, target.id)
            sub.merged_into = target.id
        sub.status_before_category_archive = sub.status
        sub.status = "archived"
    cat.status = "archived"
    if target is not None:
        cat.merged_into = target.category_id
    session.flush()
    return cat


def merge_category(session: Session, category_key: str, into_key: str) -> Category:
    """Merge category ``category_key`` into ``into_key``.

    Each live subcategory moves under the target category; one whose key already exists there
    is remapped into that subcategory instead. The source becomes `merged` with `merged_into`.
    """
    if category_key == into_key:
        raise TaxonomyInvalid("cannot merge a category into itself")
    source = _active_category(session, category_key)
    if source.protected:
        raise TaxonomyProtected(f"category {category_key!r} is protected")
    target = _active_category(session, into_key)

    target_rows = {
        s.key: s
        for s in session.execute(
            select(Subcategory).where(Subcategory.category_id == target.id)
        ).scalars()
    }
    next_order = max((s.sort_order for s in target_rows.values()), default=-1) + 1
    for sub in _live_subs(session, source.id):
        clash = target_rows.get(sub.key)
        if clash is None:
            _reparent(session, sub, target.id)
            sub.sort_order = next_order
            next_order += 1
        elif clash.status in _LIVE:
            remap_subcategory(session, sub.id, clash.id)
            sub.status = "merged"
            sub.merged_into = clash.id
        else:
            raise TaxonomyConflict(
                f"{into_key!r} already has an {clash.status} subcategory with key {sub.key!r}"
            )
    source.status = "merged"
    source.merged_into = target.id
    session.flush()
    return source


# --------------------------------------------------------------------------------------------
# Subcategories
# --------------------------------------------------------------------------------------------


def create_subcategory(session: Session, category_key: str, name: str) -> Subcategory:
    cat = _active_category(session, category_key)
    label = _clean_label(name)
    _check_sub_label_free(session, cat.id, label)
    next_order = (
        int(
            session.execute(
                select(func.max(Subcategory.sort_order)).where(Subcategory.category_id == cat.id)
            ).scalar()
            or -1
        )
        + 1
    )
    sub = Subcategory(
        category_id=cat.id,
        key=_unique_sub_key(session, cat.id, label),
        label=label,
        origin="user",
        sort_order=next_order,
    )
    session.add(sub)
    session.flush()
    return sub


def update_subcategory(
    session: Session,
    subcategory_id: int,
    *,
    name: str | None = None,
    category_key: str | None = None,
    key: str | None = None,
) -> Subcategory:
    """Rename a subcategory and/or move it to another category.

    A move keeps the row (same id, so data follows) and leaves a `merged` tombstone with the old
    key in the old category so `resolve_pair` and `sync_taxonomy` keep treating the old pair as
    taken. Protected subcategories can be renamed but not moved.
    """
    sub = _subcategory(session, subcategory_id)
    old_key = sub.key
    if sub.status not in _LIVE:
        raise TaxonomyConflict(f"subcategory {sub.key!r} is {sub.status}")
    if name is not None:
        label = _clean_label(name)
        _check_sub_label_free(session, sub.category_id, label, except_id=sub.id)
        sub.label = label
    if key is not None and key != old_key:
        if sub.protected or sub.origin != "user":
            raise TaxonomyProtected(f"subcategory {old_key!r} key cannot be renamed")
        if not _KEY_RE.fullmatch(key):
            raise TaxonomyInvalid("key must use lowercase letters, digits and underscores")
    if category_key is not None:
        target = _active_category(session, category_key)
        if target.id != sub.category_id:
            if sub.protected:
                raise TaxonomyProtected(f"subcategory {sub.key!r} is protected")
            if len(_live_subs(session, sub.category_id)) <= 1:
                raise TaxonomyConflict("cannot move the last subcategory out of a category")
            clash = session.execute(
                select(Subcategory).where(
                    Subcategory.category_id == target.id, Subcategory.key == old_key
                )
            ).scalar_one_or_none()
            if clash is not None:
                if clash.status == "merged" and clash.merged_into == sub.id:
                    # Moving back to where it came from: the tombstone left by the earlier move
                    # holds the key. Fold it into the moving row and drop it.
                    _absorb_tombstone(session, clash, sub)
                else:
                    if key is None or key == old_key:
                        raise TaxonomyConflict(
                            f"{category_key!r} already has a subcategory with key {old_key!r}; choose a new key to move it"
                        )
            destination_key = key or old_key
            collision = session.scalar(
                select(Subcategory.id).where(
                    Subcategory.category_id == target.id, Subcategory.key == destination_key
                )
            )
            if collision is not None and (clash is None or collision != clash.id):
                raise TaxonomyConflict(
                    f"{category_key!r} already has a subcategory with key {destination_key!r}"
                )
            named_clash = session.scalar(
                select(Subcategory.id).where(
                    Subcategory.category_id == target.id,
                    Subcategory.status.in_(_LIVE),
                    func.lower(Subcategory.label) == sub.label.casefold(),
                    Subcategory.id != sub.id,
                )
            )
            if named_clash is not None:
                raise TaxonomyConflict(
                    f"{category_key!r} already has a subcategory named {sub.label!r}; "
                    "choose another name before moving"
                )
            old = (sub.category_id, sub.label, sub.origin, sub.sort_order)
            max_order = session.execute(
                select(func.max(Subcategory.sort_order)).where(Subcategory.category_id == target.id)
            ).scalar()
            sub.key = destination_key
            _reparent(session, sub, target.id)
            sub.sort_order = int(max_order if max_order is not None else -1) + 1
            session.add(
                Subcategory(
                    category_id=old[0],
                    key=old_key,
                    label=old[1],
                    origin=old[2],
                    status="merged",
                    merged_into=sub.id,
                    sort_order=old[3],
                )
            )
        elif key is not None and key != old_key:
            if (
                session.scalar(
                    select(Subcategory.id).where(
                        Subcategory.category_id == sub.category_id, Subcategory.key == key
                    )
                )
                is not None
            ):
                raise TaxonomyConflict(f"subcategory key {key!r} already exists in this category")
            sub.key = key
    elif key is not None and key != old_key:
        if (
            session.scalar(
                select(Subcategory.id).where(
                    Subcategory.category_id == sub.category_id, Subcategory.key == key
                )
            )
            is not None
        ):
            raise TaxonomyConflict(f"subcategory key {key!r} already exists in this category")
        sub.key = key
    session.flush()
    return sub


def _absorb_tombstone(session: Session, tombstone: Subcategory, sub: Subcategory) -> None:
    """Delete a `merged` ``tombstone`` that points at ``sub``, repointing anything that still
    references it (data rows, and other tombstones) at ``sub``. Does not commit."""
    remap_subcategory(session, tombstone.id, sub.id)
    session.execute(
        update(Subcategory)
        .where(Subcategory.merged_into == tombstone.id)
        .values(merged_into=sub.id)
        .execution_options(synchronize_session=False)
    )
    session.flush()
    session.expire_all()
    session.delete(session.get(Subcategory, tombstone.id))
    session.flush()


def merge_subcategory(session: Session, subcategory_id: int, *, into_id: int) -> Subcategory:
    """Merge ``subcategory_id`` into ``into_id``: remap its data and leave a `merged` tombstone.

    Raises:
        TaxonomyNotFound: either id does not exist.
        TaxonomyProtected: the source is protected.
        TaxonomyConflict: the source is not live (archived/merged), or is its category's last
            live subcategory.
        TaxonomyInvalid: merging into itself, or the target is not live or its category is not
            active.
    """
    source = _subcategory(session, subcategory_id)
    target = _subcategory(session, into_id)
    if source.id == target.id:
        raise TaxonomyInvalid("cannot merge a subcategory into itself")
    if source.status not in _LIVE:
        raise TaxonomyConflict(f"subcategory {source.key!r} is already {source.status}")
    if source.protected:
        raise TaxonomyProtected(f"subcategory {source.key!r} is protected")
    if target.status not in _LIVE:
        raise TaxonomyInvalid(
            f"subcategory {target.id} is {target.status}; merge into an active subcategory"
        )
    target_category = session.get(Category, target.category_id)
    if target_category is None or target_category.status != ACTIVE:
        raise TaxonomyInvalid("merge target's category is not active")
    if len(_live_subs(session, source.category_id)) <= 1:
        raise TaxonomyConflict("cannot merge away the last subcategory of a category")
    remap_subcategory(session, source.id, target.id)
    source.status = "merged"
    source.merged_into = target.id
    session.flush()
    return source


def approve_subcategory(session: Session, subcategory_id: int) -> Subcategory:
    """Flip a `pending_approval` subcategory to `active`.

    Raises:
        TaxonomyNotFound: no such subcategory.
        TaxonomyConflict: it is not pending approval (archived/merged rows are never revived).
    """
    sub = _subcategory(session, subcategory_id)
    if sub.status != PENDING:
        raise TaxonomyConflict(f"subcategory {sub.key!r} is {sub.status}, not pending approval")
    sub.status = ACTIVE
    session.flush()
    return sub


def restore_subcategory(session: Session, subcategory_id: int) -> Subcategory:
    sub = _subcategory(session, subcategory_id)
    if sub.status != "archived":
        raise TaxonomyConflict("only an archived subcategory can be restored")
    cat = session.get(Category, sub.category_id)
    if cat is None or cat.status != ACTIVE:
        raise TaxonomyConflict("restore the parent category first")
    _check_sub_label_free(session, cat.id, sub.label, except_id=sub.id)
    sub.status = ACTIVE
    sub.merged_into = None
    sub.status_before_category_archive = None
    session.flush()
    return sub


def delete_custom_subcategory(session: Session, subcategory_id: int) -> None:
    sub = _subcategory(session, subcategory_id)
    if sub.origin != "user" or sub.protected:
        raise TaxonomyProtected("built-in subcategories cannot be permanently deleted")
    if sub.status in _LIVE:
        raise TaxonomyConflict("archive the subcategory before permanently deleting it")
    if subcategory_impact(session, sub.id).in_use:
        raise TaxonomyConflict(
            "subcategory still has data references; reassign them before deletion"
        )
    if session.scalar(select(Subcategory.id).where(Subcategory.merged_into == sub.id)) is not None:
        raise TaxonomyConflict("subcategory has taxonomy history that still points to it")
    session.delete(sub)
    session.flush()


def archive_subcategory(
    session: Session, subcategory_id: int, *, reassign_to_id: int | None = None
) -> Subcategory:
    """Archive a subcategory, moving its data to ``reassign_to_id`` when given (required if the
    subcategory is in use).

    Raises:
        TaxonomyProtected: the subcategory is protected.
        TaxonomyConflict: in use without a target, or it is the category's last live subcategory.
    """
    sub = _subcategory(session, subcategory_id)
    if sub.status not in _LIVE:
        raise TaxonomyConflict(f"subcategory {sub.key!r} is already {sub.status}")
    if sub.protected:
        raise TaxonomyProtected(f"subcategory {sub.key!r} is protected")
    if len(_live_subs(session, sub.category_id)) <= 1:
        raise TaxonomyConflict("cannot archive the last subcategory of a category")
    impact = subcategory_impact(session, sub.id)
    target: Subcategory | None = None
    if reassign_to_id is not None:
        target = _subcategory(session, reassign_to_id)
        if target.id == sub.id:
            raise TaxonomyInvalid("reassignment target must differ from the subcategory")
        if target.status not in _LIVE:
            raise TaxonomyInvalid("reassignment target is not active")
        target_category = session.get(Category, target.category_id)
        if target_category is None or target_category.status != ACTIVE:
            raise TaxonomyInvalid("reassignment target's category is not active")
    elif impact.in_use:
        raise TaxonomyConflict(
            f"subcategory {sub.key!r} is in use; choose where its data should go",
            impact,
        )
    if target is not None:
        remap_subcategory(session, sub.id, target.id)
        sub.merged_into = target.id
    sub.status = "archived"
    session.flush()
    return sub
