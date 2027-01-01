"""Taxonomy seed, live snapshot and sync (§3.3, D7/A3, P0-4).

The **database** is the source of truth for the two-level category/subcategory taxonomy: users can
add, rename, reorder, archive and merge entries (see `taxonomy_admin`). `taxonomy.yaml` only seeds
the rows a fresh database starts with (and any new seed row a later release adds).

- `load_seed_taxonomy()` parses and validates the YAML.
- `load_snapshot(session)` reads the *live* active taxonomy as an immutable `TaxonomySnapshot`.
  There is deliberately no process-wide cache: the API and the job worker are separate processes
  and either may be editing the taxonomy.
- `resolve_pair(session, category_key, subcategory_key)` maps a key pair to rows, following
  merges, or returns None when the pair no longer exists.
- `sync_taxonomy()` is insert-only: it adds missing seed rows and never overwrites a label or
  sort order, never resurrects an archived/merged row and never raises over a missing key.

There are no module-level category constants: every consumer reads a `TaxonomySnapshot` (or
`resolve_pair`) so user edits take effect everywhere. `seed_snapshot()` is the one seed-based view,
for offline tools with no database (the eval harness, the doctor connectivity probe).
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from importlib import resources

import yaml
from sqlalchemy import select
from sqlalchemy.orm import Session

from personal_finance_analyzer.core.errors import ConfigError
from personal_finance_analyzer.db.models import Category, Subcategory

_YAML_RESOURCE = "taxonomy.yaml"

#: Load-bearing keys (the cascade, batching fallback, eval and filters refer to them by key).
#: Their existence is protected; their labels stay editable.
PROTECTED_CATEGORY_KEYS: frozenset[str] = frozenset({"others", "online_shopping"})
PROTECTED_PAIRS: frozenset[tuple[str, str]] = frozenset(
    {("others", "uncategorized"), ("others", "payments_transfers")}
)

ACTIVE = "active"
PENDING = "pending_approval"


@dataclass(frozen=True, slots=True)
class SubcategoryDef:
    key: str
    label: str


@dataclass(frozen=True, slots=True)
class CategoryDef:
    key: str
    label: str
    sort_order: int
    dynamic_subcategories: bool
    subcategories: tuple[SubcategoryDef, ...]


def _humanize(key: str) -> str:
    return key.replace("_", " ").title()


def _load_raw() -> dict[str, object]:
    text = (
        resources.files("personal_finance_analyzer.classify")
        .joinpath(_YAML_RESOURCE)
        .read_text(encoding="utf-8")
    )
    data = yaml.safe_load(text)
    if not isinstance(data, dict):
        raise ConfigError(f"{_YAML_RESOURCE} must contain a mapping at the top level")
    return data


def _parse_and_validate(raw: dict[str, object]) -> tuple[int, tuple[CategoryDef, ...]]:
    version = raw.get("version")
    if not isinstance(version, int):
        raise ConfigError(f"{_YAML_RESOURCE}: 'version' must be an integer")

    raw_categories = raw.get("categories")
    if not isinstance(raw_categories, list) or not raw_categories:
        raise ConfigError(f"{_YAML_RESOURCE}: 'categories' must be a non-empty list")

    categories: list[CategoryDef] = []
    seen_category_keys: set[str] = set()

    for sort_order, entry in enumerate(raw_categories):
        if not isinstance(entry, dict):
            raise ConfigError(f"{_YAML_RESOURCE}: each category must be a mapping, got {entry!r}")
        key = entry.get("key")
        label = entry.get("label")
        if not isinstance(key, str) or not key:
            raise ConfigError(f"{_YAML_RESOURCE}: category missing a string 'key': {entry!r}")
        if key in seen_category_keys:
            raise ConfigError(f"{_YAML_RESOURCE}: duplicate category key {key!r}")
        seen_category_keys.add(key)
        if not isinstance(label, str) or not label:
            raise ConfigError(f"{_YAML_RESOURCE}: category {key!r} missing a string 'label'")

        dynamic = bool(entry.get("dynamic_subcategories", False))
        if dynamic and key != "online_shopping":
            raise ConfigError(
                f"{_YAML_RESOURCE}: only 'online_shopping' may set dynamic_subcategories "
                f"(got {key!r})"
            )

        raw_subs = entry.get("subcategories")
        if not isinstance(raw_subs, list) or not raw_subs:
            # I4: every category has >= 1 subcategory.
            raise ConfigError(f"{_YAML_RESOURCE}: category {key!r} must declare >=1 subcategory")

        subs: list[SubcategoryDef] = []
        seen_sub_keys: set[str] = set()
        for sub_key in raw_subs:
            if not isinstance(sub_key, str) or not sub_key:
                raise ConfigError(
                    f"{_YAML_RESOURCE}: category {key!r} has a non-string subcategory key"
                )
            if sub_key in seen_sub_keys:
                raise ConfigError(
                    f"{_YAML_RESOURCE}: duplicate subcategory key {sub_key!r} in category {key!r}"
                )
            seen_sub_keys.add(sub_key)
            subs.append(SubcategoryDef(key=sub_key, label=_humanize(sub_key)))

        categories.append(
            CategoryDef(
                key=key,
                label=label,
                sort_order=sort_order,
                dynamic_subcategories=dynamic,
                subcategories=tuple(subs),
            )
        )

    if not any(
        cat.key == "others" and any(sub.key == "uncategorized" for sub in cat.subcategories)
        for cat in categories
    ):
        raise ConfigError(f"{_YAML_RESOURCE}: 'others/uncategorized' is mandatory and missing")

    return version, tuple(categories)


@dataclass(frozen=True, slots=True)
class SeedTaxonomy:
    version: int
    categories: tuple[CategoryDef, ...]


def load_seed_taxonomy() -> SeedTaxonomy:
    """Parse and validate `taxonomy.yaml` (the seed defaults, not the live taxonomy)."""
    version, categories = _parse_and_validate(_load_raw())
    return SeedTaxonomy(version=version, categories=categories)


_SEED = load_seed_taxonomy()


# ------------------------------------------------------------------------------------------------
# Live snapshot
# ------------------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class SnapshotSubcategory:
    key: str
    label: str


@dataclass(frozen=True, slots=True)
class SnapshotCategory:
    key: str
    label: str
    dynamic: bool
    subcategories: tuple[SnapshotSubcategory, ...]


@dataclass(frozen=True, slots=True)
class TaxonomySnapshot:
    """The active taxonomy at one moment: active categories (by sort order) with their active
    subcategories. Immutable; build one per run with `load_snapshot`."""

    categories: tuple[SnapshotCategory, ...]

    def _category(self, category_key: str) -> SnapshotCategory | None:
        for cat in self.categories:
            if cat.key == category_key:
                return cat
        return None

    @property
    def category_keys(self) -> tuple[str, ...]:
        return tuple(cat.key for cat in self.categories)

    def has_category(self, category_key: str) -> bool:
        return self._category(category_key) is not None

    def subcategories_for(self, category_key: str) -> tuple[str, ...]:
        """Active subcategory keys. Raises KeyError for an unknown/inactive category."""
        cat = self._category(category_key)
        if cat is None:
            raise KeyError(category_key)
        return tuple(sub.key for sub in cat.subcategories)

    def is_dynamic(self, category_key: str) -> bool:
        """Raises KeyError for an unknown/inactive category."""
        cat = self._category(category_key)
        if cat is None:
            raise KeyError(category_key)
        return cat.dynamic

    def has_pair(self, category_key: str, subcategory_key: str) -> bool:
        cat = self._category(category_key)
        return cat is not None and any(sub.key == subcategory_key for sub in cat.subcategories)

    def category_label(self, category_key: str) -> str:
        cat = self._category(category_key)
        if cat is None:
            raise KeyError(category_key)
        return cat.label

    def subcategory_label(self, category_key: str, subcategory_key: str) -> str:
        cat = self._category(category_key)
        if cat is not None:
            for sub in cat.subcategories:
                if sub.key == subcategory_key:
                    return sub.label
        raise KeyError((category_key, subcategory_key))

    def fingerprint(self) -> str:
        """A short stable hash of keys, labels and dynamic flags (changes when the taxonomy a
        prompt is built from changes)."""
        h = hashlib.sha256()
        for cat in self.categories:
            h.update(f"c|{cat.key}|{cat.label}|{int(cat.dynamic)}\n".encode())
            for sub in cat.subcategories:
                h.update(f"s|{sub.key}|{sub.label}\n".encode())
        return h.hexdigest()[:12]


def load_snapshot(session: Session) -> TaxonomySnapshot:
    """Read the live active taxonomy from the database (no caching)."""
    subs_by_category: dict[int, list[SnapshotSubcategory]] = {}
    for sub in session.execute(
        select(Subcategory)
        .where(Subcategory.status == ACTIVE)
        .order_by(Subcategory.sort_order, Subcategory.id)
    ).scalars():
        subs_by_category.setdefault(sub.category_id, []).append(
            SnapshotSubcategory(key=sub.key, label=sub.label)
        )
    categories = tuple(
        SnapshotCategory(
            key=cat.key,
            label=cat.label,
            dynamic=cat.dynamic_subcategories,
            subcategories=tuple(subs_by_category.get(cat.id, ())),
        )
        for cat in session.execute(
            select(Category)
            .where(Category.status == ACTIVE)
            .order_by(Category.sort_order, Category.id)
        ).scalars()
    )
    return TaxonomySnapshot(categories=categories)


_MAX_MERGE_HOPS = 16


def resolve_pair(
    session: Session, category_key: str, subcategory_key: str
) -> tuple[Category, Subcategory] | None:
    """Rows for ``(category_key, subcategory_key)``, following merges; None if it no longer exists.

    A subcategory that is merged (or archived with a reassignment target) resolves to its
    `merged_into` target, transitively. A subcategory missing from a *merged* category is looked
    up by key in the category it was merged into. Archived-without-target and unknown pairs give
    None, as does a target whose category is not active. `pending_approval` subcategories resolve
    (the dynamic category creates them on purpose).
    """
    category = session.execute(
        select(Category).where(Category.key == category_key)
    ).scalar_one_or_none()
    if category is None:
        return None
    sub: Subcategory | None = None
    current: Category | None = category
    category_hops = 0
    while current is not None:
        sub = session.execute(
            select(Subcategory).where(
                Subcategory.category_id == current.id, Subcategory.key == subcategory_key
            )
        ).scalar_one_or_none()
        if sub is not None or current.status != "merged" or current.merged_into is None:
            break
        category_hops += 1
        if category_hops > _MAX_MERGE_HOPS:
            return None
        current = session.get(Category, current.merged_into)
    return resolve_subcategory(session, sub)


def resolve_subcategory(
    session: Session, sub: Subcategory | None
) -> tuple[Category, Subcategory] | None:
    """Follow a known subcategory row to its active taxonomy pair."""
    hops = 0
    while sub is not None and sub.status in ("merged", "archived") and sub.merged_into is not None:
        hops += 1
        if hops > _MAX_MERGE_HOPS:
            return None
        sub = session.get(Subcategory, sub.merged_into)
    if sub is None or sub.status not in (ACTIVE, PENDING):
        return None
    final_category = session.get(Category, sub.category_id)
    if final_category is None or final_category.status != ACTIVE:
        return None
    return final_category, sub


# ------------------------------------------------------------------------------------------------
# Insert-only sync
# ------------------------------------------------------------------------------------------------


def sync_taxonomy(session: Session) -> None:
    """Insert seed categories/subcategories that are missing (D7/A3). Idempotent.

    Never overwrites an existing row's label, sort order, status or flags (users edit them), never
    resurrects an archived or merged row, never inserts subcategories into a category that is not
    active, never deletes and never raises over a key that left the YAML.
    """
    categories = {c.key: c for c in session.execute(select(Category)).scalars()}
    next_cat_order = max((c.sort_order for c in categories.values()), default=-1) + 1
    fresh = not categories

    for cat_def in _SEED.categories:
        category = categories.get(cat_def.key)
        if category is None:
            category = Category(
                key=cat_def.key,
                label=cat_def.label,
                sort_order=cat_def.sort_order if fresh else next_cat_order,
                status=ACTIVE,
                origin="seed",
                protected=cat_def.key in PROTECTED_CATEGORY_KEYS,
                dynamic_subcategories=cat_def.dynamic_subcategories,
            )
            if not fresh:
                next_cat_order += 1
            session.add(category)
            session.flush()
            categories[cat_def.key] = category
        if category.status != ACTIVE:
            continue

        existing = {
            s.key: s
            for s in session.execute(
                select(Subcategory).where(Subcategory.category_id == category.id)
            ).scalars()
        }
        next_sub_order = max((s.sort_order for s in existing.values()), default=-1) + 1
        for sub_def in cat_def.subcategories:
            if sub_def.key in existing:
                continue
            session.add(
                Subcategory(
                    category_id=category.id,
                    key=sub_def.key,
                    label=sub_def.label,
                    origin="seed",
                    protected=(cat_def.key, sub_def.key) in PROTECTED_PAIRS,
                    sort_order=next_sub_order,
                )
            )
            next_sub_order += 1
    session.flush()


def seed_snapshot() -> TaxonomySnapshot:
    """The packaged `taxonomy.yaml` defaults as a snapshot, for tools that run without a database.

    Never use it for anything that reads or writes user data: the live taxonomy is
    `load_snapshot(session)`.
    """
    return TaxonomySnapshot(
        categories=tuple(
            SnapshotCategory(
                key=cat.key,
                label=cat.label,
                dynamic=cat.dynamic_subcategories,
                subcategories=tuple(
                    SnapshotSubcategory(sub.key, sub.label) for sub in cat.subcategories
                ),
            )
            for cat in _SEED.categories
        )
    )
