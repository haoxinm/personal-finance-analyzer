from __future__ import annotations

import pytest
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify import taxonomy
from personal_finance_analyzer.db.models import Category, Subcategory

_SEED_KEYS = tuple(cat.key for cat in taxonomy.load_seed_taxonomy().categories)


def test_yaml_loads_and_validates() -> None:
    seed = taxonomy.load_seed_taxonomy()
    assert seed.version == 1
    snap = taxonomy.seed_snapshot()
    assert "others" in snap.category_keys
    assert "uncategorized" in snap.subcategories_for("others")
    for key in snap.category_keys:
        assert len(snap.subcategories_for(key)) >= 1  # I4


def test_only_online_shopping_is_dynamic() -> None:
    snap = taxonomy.seed_snapshot()
    for key in snap.category_keys:
        assert snap.is_dynamic(key) == (key == "online_shopping")


def test_sync_taxonomy_is_idempotent(session: Session) -> None:
    # `session` fixture already synced once.
    before = sorted(session.execute(select(Category.key)).scalars())
    taxonomy.sync_taxonomy(session)
    session.commit()
    after = sorted(session.execute(select(Category.key)).scalars())
    assert before == after == sorted(_SEED_KEYS)

    sub_count_before = session.execute(select(Subcategory.id)).all()
    taxonomy.sync_taxonomy(session)
    session.commit()
    sub_count_after = session.execute(select(Subcategory.id)).all()
    assert len(sub_count_before) == len(sub_count_after)


def test_sync_taxonomy_never_raises_when_a_seed_key_left_the_yaml(
    session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    seed = taxonomy.load_seed_taxonomy()
    fake = taxonomy.SeedTaxonomy(
        version=seed.version, categories=tuple(c for c in seed.categories if c.key != "grocery")
    )
    monkeypatch.setattr(taxonomy, "_SEED", fake)
    taxonomy.sync_taxonomy(session)  # a referenced or not, missing seed key is not an error
    assert session.execute(select(Category).where(Category.key == "grocery")).scalar_one()


def test_sync_taxonomy_never_overwrites_labels_or_order(session: Session) -> None:
    cat = session.execute(select(Category).where(Category.key == "grocery")).scalar_one()
    sub = (
        session.execute(select(Subcategory).where(Subcategory.category_id == cat.id))
        .scalars()
        .first()
    )
    assert sub is not None
    cat.label, cat.sort_order, sub.label, sub.sort_order = "Food shop", 99, "Renamed", 42
    session.commit()
    taxonomy.sync_taxonomy(session)
    session.commit()
    session.refresh(cat)
    session.refresh(sub)
    assert (cat.label, cat.sort_order, sub.label, sub.sort_order) == (
        "Food shop",
        99,
        "Renamed",
        42,
    )


def test_sync_taxonomy_does_not_resurrect_archived_or_merged_rows(session: Session) -> None:
    cat = session.execute(select(Category).where(Category.key == "grocery")).scalar_one()
    sub = (
        session.execute(select(Subcategory).where(Subcategory.category_id == cat.id))
        .scalars()
        .first()
    )
    assert sub is not None
    sub.status = "archived"
    other = session.execute(select(Category).where(Category.key == "entertainment")).scalar_one()
    other.status = "archived"
    session.commit()
    before = session.execute(select(Subcategory.id)).all()
    taxonomy.sync_taxonomy(session)
    session.commit()
    assert session.execute(select(Subcategory.id)).all() == before
    session.refresh(sub)
    session.refresh(other)
    assert (sub.status, other.status) == ("archived", "archived")


def test_sync_taxonomy_inserts_a_missing_seed_row_after_existing_ones(session: Session) -> None:
    cat = session.execute(select(Category).where(Category.key == "grocery")).scalar_one()
    sub = (
        session.execute(select(Subcategory).where(Subcategory.category_id == cat.id))
        .scalars()
        .first()
    )
    assert sub is not None
    session.execute(delete(Subcategory).where(Subcategory.id == sub.id))
    session.commit()
    taxonomy.sync_taxonomy(session)
    session.commit()
    again = session.execute(
        select(Subcategory).where(Subcategory.category_id == cat.id, Subcategory.key == sub.key)
    ).scalar_one()
    top = session.execute(
        select(func.max(Subcategory.sort_order)).where(Subcategory.category_id == cat.id)
    ).scalar_one()
    assert again.sort_order == top


def test_seed_flags_are_set_on_fresh_sync(session: Session) -> None:
    others = session.execute(select(Category).where(Category.key == "others")).scalar_one()
    shop = session.execute(select(Category).where(Category.key == "online_shopping")).scalar_one()
    assert others.protected and shop.protected and shop.dynamic_subcategories
    assert not others.dynamic_subcategories
    protected = {
        s.key
        for s in session.execute(
            select(Subcategory).where(Subcategory.protected.is_(True))
        ).scalars()
    }
    assert protected == {"uncategorized", "payments_transfers"}


def test_snapshot_lists_active_rows_in_order_and_fingerprints_changes(session: Session) -> None:
    snap = taxonomy.load_snapshot(session)
    seed = taxonomy.seed_snapshot()
    assert snap.category_keys == seed.category_keys
    assert snap.subcategories_for("others") == seed.subcategories_for("others")
    assert snap.is_dynamic("online_shopping") and not snap.is_dynamic("others")
    assert snap.has_pair("others", "uncategorized") and not snap.has_pair("others", "nope")
    with pytest.raises(KeyError):
        snap.subcategories_for("nope")
    fingerprint = snap.fingerprint()
    assert fingerprint == taxonomy.load_snapshot(session).fingerprint()

    cat = session.execute(select(Category).where(Category.key == "grocery")).scalar_one()
    cat.label = "Food shop"
    cat2 = session.execute(select(Category).where(Category.key == "entertainment")).scalar_one()
    cat2.status = "archived"
    session.commit()
    changed = taxonomy.load_snapshot(session)
    assert "entertainment" not in changed.category_keys
    assert changed.category_label("grocery") == "Food shop"
    assert changed.fingerprint() != fingerprint


def test_resolve_pair_follows_merges_and_rejects_archived(session: Session) -> None:
    pair = taxonomy.resolve_pair(session, "others", "uncategorized")
    assert pair is not None and pair[1].key == "uncategorized"
    assert taxonomy.resolve_pair(session, "others", "nope") is None
    assert taxonomy.resolve_pair(session, "nope", "x") is None

    cat = session.execute(select(Category).where(Category.key == "utilities")).scalar_one()
    subs = list(
        session.execute(select(Subcategory).where(Subcategory.category_id == cat.id)).scalars()
    )
    first, second = subs[0], subs[1]
    first.status, first.merged_into = "merged", second.id
    second.status, second.merged_into = (
        "merged",
        pair[1].id,
    )  # chain: first -> second -> uncategorized
    session.flush()
    resolved = taxonomy.resolve_pair(session, "utilities", first.key)
    assert resolved is not None and resolved[1].id == pair[1].id and resolved[0].key == "others"

    third = subs[2]
    third.status = "archived"
    session.flush()
    assert taxonomy.resolve_pair(session, "utilities", third.key) is None

    cat.status = "archived"
    session.flush()
    assert taxonomy.resolve_pair(session, "utilities", subs[3].key) is None
