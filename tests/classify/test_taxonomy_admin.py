"""User edits to the taxonomy: add, rename, reorder, archive, merge, move, and the remap helper."""

from __future__ import annotations

import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify import taxonomy
from personal_finance_analyzer.classify import taxonomy_admin as admin
from personal_finance_analyzer.db.models import (
    Category,
    MerchantMap,
    Rule,
    Subcategory,
    Transaction,
)
from tests.api.seed import add_txn, base, category_ids


def _cat(session: Session, key: str) -> Category:
    return session.execute(select(Category).where(Category.key == key)).scalar_one()


def _sub(session: Session, cat_key: str, sub_key: str) -> Subcategory:
    cat = _cat(session, cat_key)
    return session.execute(
        select(Subcategory).where(Subcategory.category_id == cat.id, Subcategory.key == sub_key)
    ).scalar_one()


def _seed_usage(session: Session, cat_key: str, sub_key: str) -> tuple[Transaction, int, int]:
    """One transaction, one merchant_map row and one rule filed under cat/sub."""
    seed = base(session)
    txn = add_txn(
        session,
        seed,
        1,
        category=(cat_key, sub_key),
        classified_by="user",
        needs_review=False,
        merchant_key="shop one",
    )
    cat_id, sub_id = category_ids(session, cat_key, sub_key)
    session.add(
        MerchantMap(
            merchant_key="shop one",
            category_id=cat_id,
            subcategory_id=sub_id,
            source="llm",
            confidence=0.9,
        )
    )
    rule = Rule(
        match_type="contains",
        pattern="shop",
        category_id=cat_id,
        subcategory_id=sub_id,
        source="user",
    )
    session.add(rule)
    session.flush()
    return txn, sub_id, rule.id


def test_create_category_defaults_to_a_general_subcategory(session: Session) -> None:
    cat = admin.create_category(session, "  Pets  ")
    assert (cat.key, cat.label, cat.origin, cat.protected) == ("pets", "Pets", "user", False)
    subs = taxonomy.load_snapshot(session).subcategories_for("pets")
    assert subs == ("general",)
    top = session.execute(select(func.max(Category.sort_order))).scalar_one()
    assert cat.sort_order == top


def test_custom_category_and_subcategory_keys_rename_without_changing_ids(session: Session) -> None:
    cat = admin.create_category(session, "Ledger", ["Sample"])
    sub = _sub(session, cat.key, "sample")
    old_cat_id, old_sub_id = cat.id, sub.id
    admin.update_category(session, cat.key, key="household")
    admin.update_subcategory(session, sub.id, key="fixed_costs")
    assert _cat(session, "household").id == old_cat_id
    assert _sub(session, "household", "fixed_costs").id == old_sub_id
    with pytest.raises(admin.TaxonomyProtected):
        admin.update_category(session, "others", key="misc")
    with pytest.raises(admin.TaxonomyProtected):
        admin.update_subcategory(session, _sub(session, "others", "uncategorized").id, key="misc")


def test_move_collision_accepts_new_key_and_keeps_old_tombstone(session: Session) -> None:
    source = admin.create_category(session, "Source", ["Food", "Other"])
    target = admin.create_category(session, "Target", ["Food"])
    moving = _sub(session, source.key, "food")
    admin.update_subcategory(session, moving.id, category_key=target.key, key="meals", name="Meals")
    assert _sub(session, target.key, "meals").id == moving.id
    old = _sub(session, source.key, "food")
    assert old.status == "merged" and old.merged_into == moving.id


def test_move_same_name_collision_requires_rename(session: Session) -> None:
    source = admin.create_category(session, "Source", ["Food", "Other"])
    target = admin.create_category(session, "Target", ["Food"])
    moving = _sub(session, source.key, "food")
    with pytest.raises(admin.TaxonomyConflict, match="already has a subcategory named"):
        admin.update_subcategory(session, moving.id, category_key=target.key, key="meals")
    moved = admin.update_subcategory(
        session, moving.id, category_key=target.key, key="meals", name="Meals"
    )
    assert (moved.category_id, moved.key, moved.label) == (
        _cat(session, target.key).id,
        "meals",
        "Meals",
    )


def test_restore_and_permanently_delete_unused_custom_rows(session: Session) -> None:
    cat = admin.create_category(session, "Temporary", ["One", "Two"])
    subs = list(session.scalars(select(Subcategory).where(Subcategory.category_id == cat.id)))
    admin.archive_category(session, cat.key)
    restored = admin.restore_category(session, cat.key)
    assert restored.status == "active"
    assert all(sub.status == "active" for sub in subs)
    admin.archive_category(session, cat.key)
    admin.delete_custom_category(session, cat.key)
    assert session.get(Category, cat.id) is None

    cat2 = admin.create_category(session, "Another", ["Keep", "Remove"])
    removable = _sub(session, cat2.key, "remove")
    admin.archive_subcategory(session, removable.id)
    admin.restore_subcategory(session, removable.id)
    admin.archive_subcategory(session, removable.id)
    admin.delete_custom_subcategory(session, removable.id)
    assert session.get(Subcategory, removable.id) is None


def test_category_restore_preserves_prior_child_status_and_reassignments(session: Session) -> None:
    cat = admin.create_category(session, "Temporary", ["Live", "Pending", "Retired"])
    live = _sub(session, cat.key, "live")
    pending = _sub(session, cat.key, "pending")
    retired = _sub(session, cat.key, "retired")
    target = _sub(session, "others", "uncategorized")
    pending.status = "pending_approval"
    admin.archive_subcategory(session, retired.id, reassign_to_id=target.id)
    txn, _, _ = _seed_usage(session, cat.key, live.key)

    admin.archive_category(
        session, cat.key, reassign_category="others", reassign_subcategory=target.key
    )
    admin.restore_category(session, cat.key)

    assert (live.status, pending.status, retired.status) == (
        "active",
        "pending_approval",
        "archived",
    )
    assert live.merged_into is None and pending.merged_into is None
    assert retired.merged_into == target.id
    assert txn.subcategory_id == target.id


def test_category_restore_skips_clashing_children(session: Session) -> None:
    cat = admin.create_category(session, "Temporary", ["Live", "Other"])
    live = _sub(session, cat.key, "live")
    other = _sub(session, cat.key, "other")
    # Legacy duplicate labels can have distinct keys.
    other.label = "LIVE"
    admin.archive_category(session, cat.key)
    admin.restore_category(session, cat.key)

    assert live.status == "active"
    assert other.status == "archived"
    with pytest.raises(admin.TaxonomyInvalid, match="already exists here"):
        admin.restore_subcategory(session, other.id)

    admin.update_subcategory(session, live.id, name="Renamed")
    admin.archive_category(session, cat.key)
    admin.restore_category(session, cat.key)
    assert other.status == "archived"
    assert admin.restore_subcategory(session, other.id).status == "active"


def test_permanent_delete_protects_builtin_and_referenced_data(session: Session) -> None:
    with pytest.raises(admin.TaxonomyProtected):
        admin.delete_custom_category(session, "others")
    cat = admin.create_category(session, "Used", ["One", "Two"])
    txn, sub_id, _rule_id = _seed_usage(session, cat.key, "one")
    admin.archive_category(
        session, cat.key, reassign_category="others", reassign_subcategory="uncategorized"
    )
    admin.delete_custom_category(session, cat.key)
    assert session.get(Transaction, txn.id) is not None
    assert session.get(Transaction, txn.id).subcategory_id != sub_id


def test_permanent_delete_preserves_merged_history_and_moved_in_builtin_rows(
    session: Session,
) -> None:
    merged_source = admin.create_category(session, "Merged source", ["One", "Two"])
    merged_target = admin.create_category(session, "Merged target", ["Other"])
    admin.merge_category(session, merged_source.key, merged_target.key)
    with pytest.raises(admin.TaxonomyConflict, match="merged categories retain taxonomy history"):
        admin.delete_custom_category(session, merged_source.key)

    custom_target = admin.create_category(session, "Custom destination", ["Other"])
    builtin_source = _cat(session, "insurance")
    seed_sub = _sub(session, "insurance", "auto")
    admin.merge_category(session, builtin_source.key, custom_target.key)
    assert session.get(Subcategory, seed_sub.id) is not None
    admin.archive_category(session, custom_target.key)
    with pytest.raises(admin.TaxonomyConflict, match="built-in subcategories"):
        admin.delete_custom_category(session, custom_target.key)
    assert session.get(Subcategory, seed_sub.id) is not None


def test_create_category_with_names_and_unique_key_suffix(session: Session) -> None:
    first = admin.create_category(session, "Pet Care", ["Vet", "Food & Treats"])
    assert taxonomy.load_snapshot(session).subcategories_for(first.key) == ("vet", "food_treats")
    # Same slug, different label -> suffixed key.
    second = admin.create_category(session, "Pet-Care")
    assert second.key == "pet_care_2"


def test_create_category_validates_names(session: Session) -> None:
    with pytest.raises(admin.TaxonomyInvalid):
        admin.create_category(session, "   ")
    with pytest.raises(admin.TaxonomyInvalid):
        admin.create_category(session, "x" * 61)
    with pytest.raises(admin.TaxonomyInvalid):
        admin.create_category(session, "travel")  # case-insensitive clash with "Travel"
    with pytest.raises(admin.TaxonomyInvalid):
        admin.create_category(session, "Fine", ["A", "a"])


def test_rename_keeps_key_and_protected_rows_can_be_renamed(session: Session) -> None:
    cat = admin.update_category(session, "others", name="Misc")
    assert (cat.key, cat.label) == ("others", "Misc")
    sub = admin.update_subcategory(
        session, _sub(session, "others", "uncategorized").id, name="Unsorted"
    )
    assert (sub.key, sub.label) == ("uncategorized", "Unsorted")
    with pytest.raises(admin.TaxonomyInvalid):
        admin.update_category(session, "fuel", name="Travel")
    with pytest.raises(admin.TaxonomyNotFound):
        admin.update_category(session, "nope", name="X")


def test_reorder_requires_every_active_key(session: Session) -> None:
    keys = list(taxonomy.load_snapshot(session).category_keys)
    with pytest.raises(admin.TaxonomyInvalid):
        admin.reorder_categories(session, keys[:-1])
    admin.reorder_categories(session, list(reversed(keys)))
    assert taxonomy.load_snapshot(session).category_keys == tuple(reversed(keys))


def test_archive_unused_subcategory_needs_no_target(session: Session) -> None:
    sub = _sub(session, "utilities", "sewer")
    admin.archive_subcategory(session, sub.id)
    assert sub.status == "archived"
    assert not taxonomy.load_snapshot(session).has_pair("utilities", "sewer")
    assert taxonomy.resolve_pair(session, "utilities", "sewer") is None
    taxonomy.sync_taxonomy(session)  # stays archived
    session.refresh(sub)
    assert sub.status == "archived"


def test_archive_in_use_subcategory_requires_target_then_remaps(session: Session) -> None:
    txn, sub_id, rule_id = _seed_usage(session, "utilities", "water")
    with pytest.raises(admin.TaxonomyConflict) as err:
        admin.archive_subcategory(session, sub_id)
    assert err.value.impact is not None
    assert (
        err.value.impact.transactions,
        err.value.impact.merchant_map,
        err.value.impact.rules,
    ) == (1, 1, 1)

    target = _sub(session, "utilities", "internet")
    admin.archive_subcategory(session, sub_id, reassign_to_id=target.id)
    session.refresh(txn)
    assert (txn.subcategory_id, txn.category_id) == (target.id, target.category_id)
    # classified_by / needs_review are untouched by a remap
    assert (txn.classified_by, txn.needs_review) == ("user", False)
    mm = session.get(MerchantMap, "shop one")
    rule = session.get(Rule, rule_id)
    assert mm is not None and rule is not None
    assert mm.subcategory_id == rule.subcategory_id == target.id
    pair = taxonomy.resolve_pair(session, "utilities", "water")
    assert pair is not None and pair[1].id == target.id  # archived with target resolves to it


def test_cannot_archive_last_live_subcategory_or_protected(session: Session) -> None:
    cat = admin.create_category(session, "Solo")
    only = _sub(session, cat.key, "general")
    with pytest.raises(admin.TaxonomyConflict):
        admin.archive_subcategory(session, only.id)
    with pytest.raises(admin.TaxonomyProtected):
        admin.archive_subcategory(session, _sub(session, "others", "uncategorized").id)
    with pytest.raises(admin.TaxonomyProtected):
        admin.archive_subcategory(session, _sub(session, "others", "payments_transfers").id)


def test_archive_category_in_use_reassigns_everything(session: Session) -> None:
    txn, _sub_id, _rule_id = _seed_usage(session, "cash", "atm_withdrawal")
    with pytest.raises(admin.TaxonomyConflict):
        admin.archive_category(session, "cash")
    with pytest.raises(admin.TaxonomyInvalid):
        admin.archive_category(
            session, "cash", reassign_category="cash", reassign_subcategory="cash_advance"
        )
    admin.archive_category(
        session, "cash", reassign_category="others", reassign_subcategory="uncategorized"
    )
    target = _sub(session, "others", "uncategorized")
    session.refresh(txn)
    assert txn.subcategory_id == target.id
    assert "cash" not in taxonomy.load_snapshot(session).category_keys
    assert _cat(session, "cash").status == "archived"
    assert _sub(session, "cash", "cash_advance").status == "archived"
    resolved = taxonomy.resolve_pair(session, "cash", "atm_withdrawal")
    assert resolved is not None and resolved[1].id == target.id
    taxonomy.sync_taxonomy(session)
    assert _cat(session, "cash").status == "archived"


def test_archive_unused_category_and_protected_categories(session: Session) -> None:
    cat = admin.create_category(session, "Temp")
    admin.archive_category(session, cat.key)
    assert cat.status == "archived"
    for key in ("others", "online_shopping"):
        with pytest.raises(admin.TaxonomyProtected):
            admin.archive_category(session, key)
        with pytest.raises(admin.TaxonomyProtected):
            admin.merge_category(session, key, "travel")


def test_category_impact_counts(session: Session) -> None:
    _seed_usage(session, "fuel", "gasoline")
    impact = admin.category_impact(session, "fuel")
    assert (impact.transactions, impact.merchant_map, impact.rules) == (1, 1, 1)
    assert impact.in_use
    assert {s.key for s in impact.subcategories} == {"gasoline", "ev_charging"}
    assert not admin.category_impact(session, "cash").in_use


def test_merge_category_moves_subs_and_merges_key_clashes(session: Session) -> None:
    src = admin.create_category(session, "Eats", ["Takeout", "Delivery"])  # delivery clashes
    txn, _sid, _rid = _seed_usage(session, src.key, "delivery")
    admin.merge_category(session, src.key, "restaurant")
    assert src.status == "merged" and src.merged_into == _cat(session, "restaurant").id
    snap = taxonomy.load_snapshot(session)
    assert src.key not in snap.category_keys
    assert "takeout" in snap.subcategories_for("restaurant")
    session.refresh(txn)
    assert txn.category_id == _cat(session, "restaurant").id
    assert txn.subcategory_id == _sub(session, "restaurant", "delivery").id
    # old key pair still resolves (clash: through merged_into; moved: via the merged category)
    moved = taxonomy.resolve_pair(session, src.key, "takeout")
    assert moved is not None and moved[0].key == "restaurant"
    clash = taxonomy.resolve_pair(session, src.key, "delivery")
    assert clash is not None and clash[1].key == "delivery" and clash[0].key == "restaurant"


def test_merge_category_validates(session: Session) -> None:
    with pytest.raises(admin.TaxonomyInvalid):
        admin.merge_category(session, "fuel", "fuel")
    other = admin.create_category(session, "Gone")
    admin.archive_category(session, other.key)
    with pytest.raises(admin.TaxonomyConflict):
        admin.merge_category(session, "fuel", other.key)


def test_move_subcategory_keeps_id_and_leaves_a_tombstone(session: Session) -> None:
    txn, sub_id, rule_id = _seed_usage(session, "utilities", "trash")
    moved = admin.update_subcategory(session, sub_id, category_key="maintenance")
    assert moved.id == sub_id and moved.category_id == _cat(session, "maintenance").id
    session.refresh(txn)
    assert txn.category_id == _cat(session, "maintenance").id
    rule = session.get(Rule, rule_id)
    assert rule is not None and rule.category_id == _cat(session, "maintenance").id
    assert not taxonomy.load_snapshot(session).has_pair("utilities", "trash")
    resolved = taxonomy.resolve_pair(session, "utilities", "trash")
    assert resolved is not None and resolved[1].id == sub_id and resolved[0].key == "maintenance"
    taxonomy.sync_taxonomy(session)  # must not recreate utilities/trash
    assert _sub(session, "utilities", "trash").status == "merged"


def test_move_subcategory_rules(session: Session) -> None:
    with pytest.raises(admin.TaxonomyProtected):
        admin.update_subcategory(
            session, _sub(session, "others", "uncategorized").id, category_key="travel"
        )
    solo = admin.create_category(session, "Solo2")
    with pytest.raises(admin.TaxonomyConflict):  # would leave Solo2 empty
        admin.update_subcategory(
            session, _sub(session, solo.key, "general").id, category_key="fuel"
        )
    # Key clash in the destination (an existing `gasoline`-keyed row under travel).
    admin.create_subcategory(session, "travel", "Gasoline")
    with pytest.raises(admin.TaxonomyConflict):
        admin.update_subcategory(
            session, _sub(session, "fuel", "gasoline").id, category_key="travel"
        )


def test_create_subcategory_validates_and_orders(session: Session) -> None:
    sub = admin.create_subcategory(session, "fuel", "Hydrogen")
    assert (sub.key, sub.origin) == ("hydrogen", "user")
    assert taxonomy.load_snapshot(session).subcategories_for("fuel")[-1] == "hydrogen"
    with pytest.raises(admin.TaxonomyInvalid):
        admin.create_subcategory(session, "fuel", "hydrogen")
    admin.archive_category(session, admin.create_category(session, "Tmp2").key)
    with pytest.raises(admin.TaxonomyConflict):
        admin.create_subcategory(session, "tmp2", "X")


def test_remap_helper_is_noop_for_same_sub_and_counts_rows(session: Session) -> None:
    _txn, sub_id, _rule = _seed_usage(session, "fuel", "gasoline")
    assert admin.remap_subcategory(session, sub_id, sub_id).total == 0
    target = _sub(session, "fuel", "ev_charging")
    counts = admin.remap_subcategory(session, sub_id, target.id)
    assert (counts.transactions, counts.merchant_map, counts.rules) == (1, 1, 1)


def test_cascade_merge_subcategory_uses_the_remap_helper(session: Session) -> None:
    from personal_finance_analyzer.classify import cascade

    txn, sub_id, _ = _seed_usage(session, "fuel", "gasoline")
    target = _sub(session, "fuel", "ev_charging")
    cascade.merge_subcategory(session, sub_id, into_id=target.id)
    session.refresh(txn)
    assert txn.subcategory_id == target.id
    assert _sub(session, "fuel", "gasoline").status == "merged"
    with pytest.raises(admin.TaxonomyProtected):  # protected sources cannot be merged away
        cascade.merge_subcategory(
            session, _sub(session, "others", "uncategorized").id, into_id=target.id
        )
    with pytest.raises(admin.TaxonomyInvalid):  # merged target
        cascade.merge_subcategory(session, target.id, into_id=sub_id)


def test_nothing_is_ever_deleted(session: Session) -> None:
    before_c = session.execute(select(func.count()).select_from(Category)).scalar_one()
    before_s = session.execute(select(func.count()).select_from(Subcategory)).scalar_one()
    admin.archive_category(
        session, "cash", reassign_category="fuel", reassign_subcategory="gasoline"
    )
    admin.merge_category(session, "insurance", "maintenance")
    assert session.execute(select(func.count()).select_from(Category)).scalar_one() == before_c
    assert session.execute(select(func.count()).select_from(Subcategory)).scalar_one() >= before_s


def test_cascade_writes_follow_merges_and_fall_back_when_a_pair_vanished(session: Session) -> None:
    from personal_finance_analyzer.classify import cascade

    seed = base(session)
    txn = add_txn(session, seed, 1, merchant_key="m one")
    session.flush()

    def outcome(cat: str, sub: str) -> cascade._Outcome:
        return cascade._Outcome(
            category_key=cat, subcategory_key=sub, confidence=0.9, classified_by="llm"
        )

    # Merged sub: the write lands on the target.
    admin.archive_subcategory(
        session,
        _sub(session, "fuel", "gasoline").id,
        reassign_to_id=_sub(session, "fuel", "ev_charging").id,
    )
    cascade._write_outcome(session, txn, outcome("fuel", "gasoline"), needs_review=False)
    assert txn.subcategory_id == _sub(session, "fuel", "ev_charging").id
    cascade._write_merchant_map(session, "m one", outcome("fuel", "gasoline"), source="llm")
    session.flush()
    mm = session.get(MerchantMap, "m one")
    assert mm is not None and mm.subcategory_id == _sub(session, "fuel", "ev_charging").id

    # Archived without a target: uncategorized/unplaced, flagged for review; no cache entry.
    admin.archive_subcategory(session, _sub(session, "utilities", "sewer").id)
    cascade._write_outcome(session, txn, outcome("utilities", "sewer"), needs_review=False)
    assert txn.subcategory_id == _sub(session, "others", "uncategorized").id
    assert (txn.classified_by, txn.needs_review) == ("unplaced", True)
    cascade._write_merchant_map(session, "m two", outcome("utilities", "sewer"), source="llm")
    session.flush()
    assert session.get(MerchantMap, "m two") is None


def test_learned_corrections_follow_merge_move_and_archive(session: Session) -> None:
    from personal_finance_analyzer.db.models import CategoryCorrection

    seed = base(session)
    txn = add_txn(session, seed, 1, category=("fuel", "gasoline"), merchant_key="shell")
    session.flush()
    cat_id, sub_id = category_ids(session, "fuel", "gasoline")
    event = CategoryCorrection(
        transaction_id=txn.id,
        merchant_key="shell",
        user_id=seed[0].id,
        category_id=cat_id,
        subcategory_id=sub_id,
    )
    session.add(event)
    session.flush()
    assert admin.category_impact(session, "fuel").learned == 1

    # Category merge: gasoline moves under `transportation` (same id) -> category_id follows.
    admin.merge_category(session, "fuel", "transportation")
    session.refresh(event)
    assert event.subcategory_id == sub_id
    assert event.category_id == _cat(session, "transportation").id

    # Archive with reassignment: the event points at the new target.
    target = _sub(session, "transportation", "train")
    with pytest.raises(admin.TaxonomyConflict):  # learned data alone counts as in use
        admin.archive_subcategory(session, sub_id)
    admin.archive_subcategory(session, sub_id, reassign_to_id=target.id)
    session.refresh(event)
    assert (event.subcategory_id, event.category_id) == (target.id, target.category_id)


def test_learned_correction_follows_a_subcategory_move(session: Session) -> None:
    from personal_finance_analyzer.db.models import CategoryCorrection

    seed = base(session)
    txn = add_txn(session, seed, 1, category=("utilities", "trash"), merchant_key="bins")
    session.flush()
    cat_id, sub_id = category_ids(session, "utilities", "trash")
    event = CategoryCorrection(
        transaction_id=txn.id,
        merchant_key="bins",
        user_id=seed[0].id,
        category_id=cat_id,
        subcategory_id=sub_id,
    )
    session.add(event)
    session.flush()
    admin.update_subcategory(session, sub_id, category_key="maintenance")
    session.refresh(event)
    assert event.category_id == _cat(session, "maintenance").id


def _pending_dynamic(session: Session, key: str, status: str = "pending_approval") -> Subcategory:
    shop = _cat(session, "online_shopping")
    sub = Subcategory(category_id=shop.id, key=key, label=key, is_dynamic=True, status=status)
    session.add(sub)
    session.flush()
    return sub


def test_approve_requires_pending_status(session: Session) -> None:
    from personal_finance_analyzer.classify import cascade

    _txn, sub_id, _ = _seed_usage(session, "utilities", "trash")
    admin.update_subcategory(session, sub_id, category_key="maintenance")
    tomb = _sub(session, "utilities", "trash")
    assert tomb.status == "merged"
    with pytest.raises(admin.TaxonomyConflict):
        cascade.approve_subcategory(session, tomb.id)
    assert tomb.status == "merged"
    archived = admin.create_subcategory(session, "travel", "Spare")
    admin.archive_subcategory(session, archived.id)
    with pytest.raises(admin.TaxonomyConflict):
        cascade.approve_subcategory(session, archived.id)
    assert archived.status == "archived"
    with pytest.raises(admin.TaxonomyNotFound):
        cascade.approve_subcategory(session, 999_999)
    pending = _pending_dynamic(session, "shop_a")
    cascade.approve_subcategory(session, pending.id)
    assert pending.status == "active"


def test_legacy_merge_enforces_admin_guards(session: Session) -> None:
    from personal_finance_analyzer.classify import cascade

    solo = admin.create_category(session, "Solo3")
    only = _sub(session, solo.key, "general")
    target = _sub(session, "fuel", "gasoline")
    with pytest.raises(admin.TaxonomyConflict):  # last live subcategory of its category
        cascade.merge_subcategory(session, only.id, into_id=target.id)
    assert only.status == "active"
    # tombstone as source
    _txn, sub_id, _ = _seed_usage(session, "utilities", "trash")
    admin.update_subcategory(session, sub_id, category_key="maintenance")
    tomb = _sub(session, "utilities", "trash")
    with pytest.raises(admin.TaxonomyConflict):
        cascade.merge_subcategory(session, tomb.id, into_id=target.id)
    # target whose category is archived
    gone = admin.create_category(session, "Gone2", ["A", "B"])
    gone_sub = _sub(session, gone.key, "a")
    gone_b = _sub(session, gone.key, "b")
    admin.archive_category(
        session, gone.key, reassign_category="fuel", reassign_subcategory="gasoline"
    )
    spare = admin.create_subcategory(session, "fuel", "Spare Fuel")
    with pytest.raises(admin.TaxonomyInvalid):
        cascade.merge_subcategory(session, spare.id, into_id=gone_sub.id)
    assert gone_b.status != "active"


def test_resolve_pair_follows_chained_category_merges(session: Session) -> None:
    a = admin.create_category(session, "Chain A", ["Xx"])
    b = admin.create_category(session, "Chain B", ["Yy"])
    c = admin.create_category(session, "Chain C", ["Zz"])
    admin.merge_category(session, a.key, b.key)
    admin.merge_category(session, b.key, c.key)
    resolved = taxonomy.resolve_pair(session, a.key, "xx")
    assert resolved is not None and resolved[0].key == c.key and resolved[1].key == "xx"
    resolved = taxonomy.resolve_pair(session, b.key, "yy")
    assert resolved is not None and resolved[0].key == c.key
    assert taxonomy.resolve_pair(session, a.key, "nope") is None


def test_resolve_pair_category_cycle_is_capped(session: Session) -> None:
    a = admin.create_category(session, "Loop A", ["Xx"])
    b = admin.create_category(session, "Loop B", ["Yy"])
    a.status, a.merged_into = "merged", b.id
    b.status, b.merged_into = "merged", a.id
    session.flush()
    assert taxonomy.resolve_pair(session, a.key, "zz") is None


def test_a_moved_subcategory_can_move_back(session: Session) -> None:
    txn, sub_id, rule_id = _seed_usage(session, "utilities", "trash")
    admin.update_subcategory(session, sub_id, category_key="maintenance")
    admin.update_subcategory(session, sub_id, category_key="utilities")
    back = session.get(Subcategory, sub_id)
    assert back is not None and back.category_id == _cat(session, "utilities").id
    session.refresh(txn)
    assert txn.category_id == _cat(session, "utilities").id
    rule = session.get(Rule, rule_id)
    assert rule is not None and rule.category_id == _cat(session, "utilities").id
    resolved = taxonomy.resolve_pair(session, "utilities", "trash")
    assert resolved is not None and resolved[1].id == sub_id and resolved[0].key == "utilities"
    # the old home (maintenance) now holds the tombstone; the pair still resolves
    resolved = taxonomy.resolve_pair(session, "maintenance", "trash")
    assert resolved is not None and resolved[1].id == sub_id
    assert taxonomy.load_snapshot(session).has_pair("utilities", "trash")
    # and it can bounce again
    admin.update_subcategory(session, sub_id, category_key="maintenance")
    resolved = taxonomy.resolve_pair(session, "utilities", "trash")
    assert resolved is not None and resolved[0].key == "maintenance"


def test_learned_target_follows_archived_with_target_and_dead_ends(session: Session) -> None:
    from personal_finance_analyzer.classify import cascade
    from personal_finance_analyzer.classify.learning import LearnedMatch

    def match(sub: Subcategory) -> LearnedMatch:
        return LearnedMatch(
            merchant_key="m",
            category_id=sub.category_id,
            subcategory_id=sub.id,
            votes=2,
            transactions=2,
            total_votes=2,
            share=1.0,
            confidence=0.9,
            last_seen="2026-01-01T00:00:00+00:00",
            user_id=1,
            active=True,
        )

    target = _sub(session, "fuel", "ev_charging")
    gas = _sub(session, "fuel", "gasoline")
    admin.archive_subcategory(session, gas.id, reassign_to_id=target.id)
    assert gas.status == "archived"
    resolved = cascade.learned_target(session, match(gas))
    assert resolved is not None and resolved[1].id == target.id
    # archived without a target: no learned target
    spare = admin.create_subcategory(session, "travel", "Spare Learned")
    admin.archive_subcategory(session, spare.id)
    assert cascade.learned_target(session, match(spare)) is None
