"""Tests for `classify/learning.py` and the learned layer of the cascade.

Corrections are evidence: one event per corrected transaction, one *vote* per merchant per day,
recency-weighted, applied only with enough separate days and enough agreement. Nothing here may
reach an LLM.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify import cascade, learning
from personal_finance_analyzer.classify.learning import LearnedIndex
from personal_finance_analyzer.classify.rules import sync_builtin_rules
from personal_finance_analyzer.config import ClassifyConfig
from personal_finance_analyzer.core.types import CLASSIFIED_BY_VALUES
from personal_finance_analyzer.db.models import (
    Account,
    CategoryCorrection,
    Rule,
    Statement,
    Subcategory,
    Transaction,
    User,
)
from tests.api.seed import add_txn, base, category_ids
from tests.llm_fakes import FakeLLM
from tests.llm_fakes import install as install_fake_llm

Seed = tuple[User, list[Account], Statement]

DINING = ("restaurant", "dine_in")
GROCERY = ("grocery", "grocery_stores")
WHOLESALE = ("grocery", "wholesale_clubs")
GAS = ("fuel", "gasoline")
UNCATEGORIZED = ("others", "uncategorized")
PAYMENTS = ("others", "payments_transfers")
NOW = datetime(2026, 11, 30, 12, 0, tzinfo=UTC)


@pytest.fixture(autouse=True)
def fake_llm(monkeypatch: pytest.MonkeyPatch) -> FakeLLM:
    """A fake LLM with nothing queued: any request fails the test loudly."""
    return install_fake_llm(monkeypatch)


def _txn(session: Session, seed: Seed, index: int, key: str, **kwargs: object) -> Transaction:
    txn = add_txn(session, seed, index, merchant_key=key, **kwargs)  # type: ignore[arg-type]
    session.flush()
    return txn


def _event(
    session: Session,
    txn: Transaction,
    category: tuple[str, str],
    *,
    days_ago: float = 0,
    hours: float = 0,
) -> CategoryCorrection:
    """An event written straight to the table with a chosen age (the real recorder stamps now)."""
    category_id, subcategory_id = category_ids(session, *category)
    when = NOW - timedelta(days=days_ago, hours=hours)
    event = CategoryCorrection(
        transaction_id=txn.id,
        merchant_key=txn.merchant_key,
        user_id=txn.user_id,
        category_id=category_id,
        subcategory_id=subcategory_id,
        prior_classified_by=None,
        created_at=when.isoformat(),
    )
    session.add(event)
    session.flush()
    return event


def _teach(
    session: Session,
    seed: Seed,
    key: str,
    category: tuple[str, str],
    days_ago: list[float],
    *,
    start: int = 100,
) -> list[Transaction]:
    """One corrected transaction of `key` per entry of `days_ago`."""
    rows = []
    for offset, age in enumerate(days_ago):
        row = _txn(session, seed, start + offset, key, category=category, classified_by="user")
        _event(session, row, category, days_ago=age)
        rows.append(row)
    return rows


def _index(session: Session, **cfg: object) -> LearnedIndex:
    return LearnedIndex.build(session, learning=ClassifyConfig(**cfg), now=NOW)  # type: ignore[arg-type]


def _sub_id(session: Session, category: tuple[str, str]) -> int:
    return category_ids(session, *category)[1]


# --------------------------------------------------------------------------------------------
# The mapping: support, share, recency, confidence.
# --------------------------------------------------------------------------------------------


def test_one_day_of_evidence_is_not_enough_two_days_apply(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "blue bottle", DINING, [3])
    assert _index(session).lookup("blue bottle") is None

    _teach(session, seed, "blue bottle", DINING, [1], start=200)
    match = _index(session).lookup("blue bottle")
    assert match is not None
    assert match.subcategory_id == _sub_id(session, DINING)
    assert (match.votes, match.transactions, match.total_votes) == (2, 2, 2)
    assert match.active is True
    # The unapplied state is still inspectable (the Learned list's "still collecting").
    assert _index(session, learn_min_support=3).lookup("blue bottle") is None
    pending = _index(session, learn_min_support=3).inspect("blue bottle")
    assert pending is not None and pending.active is False


def test_a_bulk_edit_is_one_vote_not_many(session: Session) -> None:
    seed = base(session)
    # Five transactions corrected in the same day (a bulk edit): one decision.
    for i in range(5):
        row = _txn(session, seed, 100 + i, "bulk shop", category=DINING, classified_by="user")
        _event(session, row, DINING, days_ago=2, hours=i)
    index = _index(session)
    match = index.inspect("bulk shop")
    assert match is not None
    assert (match.votes, match.transactions) == (1, 5)
    assert index.lookup("bulk shop") is None

    # Min support of 1 would let that single decision through.
    assert _index(session, learn_min_support=1).lookup("bulk shop") is not None


def test_the_latest_event_of_a_day_is_that_days_vote(session: Session) -> None:
    seed = base(session)
    first = _txn(session, seed, 100, "fickle", category=DINING, classified_by="user")
    second = _txn(session, seed, 101, "fickle", category=GAS, classified_by="user")
    _event(session, first, DINING, days_ago=1, hours=3)
    _event(session, second, GAS, days_ago=1, hours=1)  # later the same day: wins the day
    match = _index(session).inspect("fickle")
    assert match is not None
    assert match.subcategory_id == _sub_id(session, GAS)
    assert match.total_votes == 1


def test_inconsistent_merchant_is_not_guessed(session: Session) -> None:
    seed = base(session)
    # 2 days dining, 1 day gas, all recent: dining has share 2/3 < 0.7.
    _teach(session, seed, "mixed", DINING, [4, 3])
    _teach(session, seed, "mixed", GAS, [2], start=200)
    index = _index(session)
    match = index.inspect("mixed")
    assert match is not None and match.subcategory_id == _sub_id(session, DINING)
    assert match.share == pytest.approx(2 / 3, abs=0.02)
    assert index.lookup("mixed") is None


def test_recent_corrections_outweigh_old_ones(session: Session) -> None:
    seed = base(session)
    # Three old days of gas (two years ago), then two recent days of dining.
    _teach(session, seed, "moved on", GAS, [730, 735, 740])
    _teach(session, seed, "moved on", DINING, [10, 5], start=200)
    match = _index(session).lookup("moved on")
    assert match is not None
    assert match.subcategory_id == _sub_id(session, DINING)
    assert match.share > 0.9


def test_half_life_is_180_days(session: Session) -> None:
    seed = base(session)
    # One day gas exactly one half-life ago (weight 0.5) vs. one day dining now (1.0): the share
    # of the winner is 1 / 1.5.
    _teach(session, seed, "half", GAS, [180])
    _teach(session, seed, "half", DINING, [0], start=200)
    match = _index(session, learn_min_support=1).inspect("half")
    assert match is not None
    assert match.share == pytest.approx(1 / 1.5)


def test_confidence_formula(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "two", DINING, [0, 1])
    two = _index(session).lookup("two")
    assert two is not None
    # 0.6 + 0.35 * share(=1) * min(1, 2/5)
    assert two.confidence == pytest.approx(0.74, abs=0.001)
    assert two.confidence >= 0.7  # clears the default review threshold

    _teach(session, seed, "five", DINING, [0, 1, 2, 3, 4], start=300)
    five = _index(session).lookup("five")
    assert five is not None
    assert five.confidence == pytest.approx(0.95, abs=0.001)

    _teach(session, seed, "six", DINING, [0, 1, 2, 3, 4, 5, 6], start=400)
    assert _index(session).lookup("six").confidence == pytest.approx(0.95, abs=0.001)  # type: ignore[union-attr]


def test_empty_merchant_key_is_never_looked_up(session: Session) -> None:
    index = _index(session)
    assert index.lookup("") is None
    assert index.inspect("") is None
    assert len(index) == 0


def test_disabled_index_reads_nothing(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "blue bottle", DINING, [3, 1])
    assert _index(session, learn_from_corrections=False).lookup("blue bottle") is None
    assert _index(session).lookup("blue bottle") is not None


def test_min_support_setting_is_clamped_to_one() -> None:
    assert ClassifyConfig(learn_min_support=0).learn_min_support == 1
    assert ClassifyConfig().learn_min_support == 2
    assert ClassifyConfig().learn_from_corrections is True
    assert ClassifyConfig().learn_token_fallback is False


# --------------------------------------------------------------------------------------------
# Recording and forgetting.
# --------------------------------------------------------------------------------------------


def _record(
    session: Session, txn: Transaction, category: tuple[str, str], **kwargs: object
) -> bool:
    category_id, subcategory_id = category_ids(session, *category)
    return learning.record_correction(
        session,
        txn,
        category_id=category_id,
        subcategory_id=subcategory_id,
        prior_classified_by="llm",
        **kwargs,  # type: ignore[arg-type]
    )


def _events(session: Session) -> int:
    return session.execute(select(func.count()).select_from(CategoryCorrection)).scalar_one()


def test_record_replaces_the_transactions_earlier_event(session: Session) -> None:
    seed = base(session)
    txn = _txn(session, seed, 1, "shop")
    assert _record(session, txn, DINING) is True
    assert _record(session, txn, GAS) is True
    event = session.execute(select(CategoryCorrection)).scalar_one()
    assert event.subcategory_id == _sub_id(session, GAS)
    assert event.merchant_key == "shop"
    assert event.prior_classified_by == "llm"


def test_record_skips_empty_key_payments_protected_targets_and_the_off_switch(
    session: Session,
) -> None:
    seed = base(session)
    assert _record(session, _txn(session, seed, 1, ""), DINING) is False
    assert _record(session, _txn(session, seed, 2, "pay", kind="payment"), DINING) is False
    assert _record(session, _txn(session, seed, 3, "shop"), UNCATEGORIZED) is False
    assert _record(session, _txn(session, seed, 4, "shop"), PAYMENTS) is False
    off = ClassifyConfig(learn_from_corrections=False)
    assert _record(session, _txn(session, seed, 5, "shop"), DINING, learning=off) is False
    assert _events(session) == 0


def test_correcting_to_a_protected_target_drops_the_earlier_event(session: Session) -> None:
    seed = base(session)
    txn = _txn(session, seed, 1, "shop")
    _record(session, txn, DINING)
    assert _events(session) == 1
    _record(session, txn, UNCATEGORIZED)
    assert _events(session) == 0


def test_forget_transaction_and_merchant(session: Session) -> None:
    seed = base(session)
    rows = _teach(session, seed, "a shop", DINING, [1, 2, 3])
    _teach(session, seed, "b shop", DINING, [1], start=200)
    assert learning.forget_transaction(session, rows[0].id) is True
    assert learning.forget_transaction(session, rows[0].id) is False
    assert learning.forget_merchant(session, "a shop") == 2
    assert learning.forget_merchant(session, "a shop") == 0
    assert _events(session) == 1


def test_deleting_the_transaction_deletes_its_event(session: Session) -> None:
    seed = base(session)
    (row,) = _teach(session, seed, "gone", DINING, [1])
    session.execute(Transaction.__table__.delete().where(Transaction.id == row.id))
    assert _events(session) == 0


def test_remap_corrections_follows_a_merge(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "m", GAS, [1, 2])
    category_id, subcategory_id = category_ids(session, *DINING)
    assert (
        learning.remap_corrections(session, _sub_id(session, GAS), subcategory_id, category_id) == 2
    )
    assert learning.remap_corrections(session, subcategory_id, subcategory_id, category_id) == 0
    match = _index(session).lookup("m")
    assert match is not None and match.subcategory_id == subcategory_id


def test_merge_subcategory_remaps_learned_corrections(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "m", GAS, [1, 2])
    gas_id = _sub_id(session, GAS)
    dining_id = _sub_id(session, DINING)
    cascade.merge_subcategory(session, gas_id, into_id=dining_id)
    match = _index(session).lookup("m")
    assert match is not None and match.subcategory_id == dining_id
    assert session.get(Subcategory, gas_id).status == "merged"  # type: ignore[union-attr]


def test_list_learned(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "applied", DINING, [30, 20])
    _teach(session, seed, "collecting", GAS, [1], start=200)
    _teach(session, seed, "newest", GROCERY, [2, 1], start=300)

    rows = learning.list_learned(session, now=NOW)
    assert [r.merchant_key for r in rows] == ["newest", "applied"]  # most recent first
    applied = rows[1]
    assert (applied.category_key, applied.subcategory_key) == DINING
    assert applied.votes == 2 and applied.active is True

    everything = learning.list_learned(session, now=NOW, include_pending=True)
    assert {r.merchant_key: r.active for r in everything} == {
        "newest": True,
        "applied": True,
        "collecting": False,
    }
    # The list is still readable while learning is paused.
    off = ClassifyConfig(learn_from_corrections=False)
    assert len(learning.list_learned(session, learning=off, now=NOW)) == 2


def test_learned_merchant_raises_without_evidence(session: Session) -> None:
    base(session)
    from personal_finance_analyzer.core.errors import ConfigError

    with pytest.raises(ConfigError):
        learning.learned_merchant(session, "nobody")


# --------------------------------------------------------------------------------------------
# Hooks: the correction paths record, the way-out paths forget.
# --------------------------------------------------------------------------------------------


def _correct(
    session: Session,
    txn: Transaction,
    category: tuple[str, str],
    *,
    create_rule: bool = False,
    **kwargs: object,
) -> None:
    cascade.apply_user_correction(
        session,
        txn.id,
        category_key=category[0],
        subcategory_key=category[1],
        kind=None,
        create_rule=create_rule,
        **kwargs,  # type: ignore[arg-type]
    )


def test_apply_user_correction_records_and_a_rule_does_not(session: Session) -> None:
    seed = base(session)
    plain = _txn(session, seed, 1, "plain shop", category=UNCATEGORIZED, classified_by="llm")
    ruled = _txn(session, seed, 2, "ruled shop", category=UNCATEGORIZED, classified_by="llm")

    _correct(session, plain, DINING)
    _correct(session, ruled, DINING, create_rule=True)

    event = session.execute(select(CategoryCorrection)).scalar_one()
    assert event.transaction_id == plain.id
    assert event.prior_classified_by == "llm"
    assert plain.classified_by == "user"


def test_apply_user_correction_honors_the_off_switch(session: Session) -> None:
    seed = base(session)
    txn = _txn(session, seed, 1, "shop")
    _correct(session, txn, DINING, learning=ClassifyConfig(learn_from_corrections=False))
    assert _events(session) == 0


def test_accept_with_similar_rows_is_one_vote(session: Session) -> None:
    seed = base(session)
    main = _txn(session, seed, 1, "same shop", needs_review=True)
    others = [_txn(session, seed, 2 + i, "same shop", needs_review=True) for i in range(3)]
    result = cascade.accept_review(
        session,
        main.id,
        category_key=DINING[0],
        subcategory_key=DINING[1],
        create_rule=False,
        similar_ids=[o.id for o in others],
    )
    assert len(result.similar_ids) == 3
    assert _events(session) == 4
    match = LearnedIndex.build(session).inspect("same shop")
    assert match is not None and (match.votes, match.transactions) == (1, 4)
    assert LearnedIndex.build(session).lookup("same shop") is None


def test_undo_accept_takes_the_evidence_back(session: Session) -> None:
    seed = base(session)
    main = _txn(session, seed, 1, "same shop", needs_review=True, classified_by="llm")
    result = cascade.accept_review(
        session,
        main.id,
        category_key=DINING[0],
        subcategory_key=DINING[1],
        create_rule=False,
    )
    assert _events(session) == 1
    outcome = cascade.undo_accept(session, result.undo)
    assert outcome.restored == (main.id,)
    assert _events(session) == 0
    assert main.classified_by == "llm"


def test_revert_to_automatic_forgets_and_is_not_learned_from_itself(session: Session) -> None:
    seed = base(session)
    # Two other days of corrections teach the merchant; the reverted row is a third, but its own
    # evidence must not feed the answer it gets back.
    _teach(session, seed, "shop", DINING, [3, 2])
    mine = _txn(session, seed, 50, "shop", category=GAS, classified_by="user")
    _event(session, mine, GAS, days_ago=0)
    assert _events(session) == 3

    result = cascade.revert_to_automatic(session, [mine.id], confidence_threshold=0.7)
    assert result.reverted_ids == (mine.id,)
    assert _events(session) == 2
    assert mine.classified_by == "learned"
    assert (mine.category_id, mine.subcategory_id) == category_ids(session, *DINING)


def test_undo_of_a_revert_restores_the_evidence(session: Session) -> None:
    seed = base(session)
    mine = _txn(session, seed, 50, "shop", category=GAS, classified_by="user")
    _event(session, mine, GAS, days_ago=0)
    result = cascade.revert_to_automatic(session, [mine.id], confidence_threshold=0.7)
    assert _events(session) == 0

    cascade.undo_accept(session, result.undo)
    assert mine.classified_by == "user"
    event = session.execute(select(CategoryCorrection)).scalar_one()
    assert (event.transaction_id, event.subcategory_id) == (mine.id, _sub_id(session, GAS))


# --------------------------------------------------------------------------------------------
# The cascade layer.
# --------------------------------------------------------------------------------------------


def _deterministic(
    session: Session, txn: Transaction, *, learned: LearnedIndex | None
) -> cascade._Outcome | None:
    user_rules, builtin_rules = cascade._load_rule_sets(session)
    return cascade._classify_deterministic(
        session,
        txn,
        user_rules=user_rules,
        builtin_rules=builtin_rules,
        learned=learned,
        dry_run=True,
    )


def test_learned_layer_sits_between_user_rules_and_builtin_rules(session: Session) -> None:
    seed = base(session)
    sync_builtin_rules(session)
    _teach(session, seed, "costco whse", DINING, [2, 1])  # builtin says wholesale clubs
    _teach(session, seed, "mine shop", GAS, [2, 1], start=200)
    user, _, _ = seed
    category_id, subcategory_id = category_ids(session, *GROCERY)
    session.add(
        Rule(
            user_id=user.id,
            match_type="contains",
            pattern="mine",
            category_id=category_id,
            subcategory_id=subcategory_id,
            priority=50,
            enabled=True,
            source="user",
        )
    )
    session.flush()
    learned = LearnedIndex.build(session, now=NOW)

    costco = _txn(session, seed, 1, "costco whse")
    outcome = _deterministic(session, costco, learned=learned)
    assert outcome is not None
    assert (outcome.category_key, outcome.subcategory_key) == DINING  # beats the built-in rule
    assert outcome.classified_by == "learned"
    assert outcome.confidence == pytest.approx(0.74, abs=0.001)

    mine = _txn(session, seed, 2, "mine shop")
    rule_outcome = _deterministic(session, mine, learned=learned)
    assert rule_outcome is not None
    assert rule_outcome.classified_by == "user_rule"  # your rule beats what was learned

    without = _deterministic(session, costco, learned=None)
    assert without is not None and without.classified_by == "builtin_rule"


def test_learned_layer_beats_the_cache_and_writes_no_merchant_map(session: Session) -> None:
    from personal_finance_analyzer.db.models import MerchantMap

    seed = base(session)
    _teach(session, seed, "cached shop", DINING, [2, 1])
    cat_id, sub_id = category_ids(session, *GAS)
    session.add(
        MerchantMap(
            merchant_key="cached shop",
            category_id=cat_id,
            subcategory_id=sub_id,
            source="llm",
            confidence=0.9,
        )
    )
    session.flush()
    txn = _txn(session, seed, 1, "cached shop")
    outcome = _deterministic(session, txn, learned=LearnedIndex.build(session, now=NOW))
    assert outcome is not None and outcome.classified_by == "learned"
    assert session.get(MerchantMap, "cached shop").source == "llm"  # type: ignore[union-attr]


def test_classify_deterministic_writes_learned_with_review_below_threshold(
    session: Session, fake_llm: FakeLLM
) -> None:
    seed = base(session)
    _teach(session, seed, "sure shop", DINING, [2, 1])
    target = _txn(session, seed, 1, "sure shop")
    other = _txn(session, seed, 2, "unknown shop")

    written = cascade.classify_deterministic(
        session, [target.id, other.id], confidence_threshold=0.7
    )
    assert set(written) == {target.id, other.id}
    assert target.classified_by == "learned"
    assert target.needs_review is False
    assert target.confidence == pytest.approx(0.74, abs=0.001)
    assert (target.category_id, target.subcategory_id) == category_ids(session, *DINING)
    assert other.classified_by == "unplaced"

    # The same evidence, but a stricter threshold: still learned, now for review.
    again = cascade.classify_deterministic(session, [target.id], confidence_threshold=0.9)
    assert again == [target.id]
    assert target.needs_review is True
    assert fake_llm.requests == []


def test_classify_deterministic_off_switch(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "sure shop", DINING, [2, 1])
    target = _txn(session, seed, 1, "sure shop")
    cascade.classify_deterministic(
        session,
        [target.id],
        confidence_threshold=0.7,
        learning=ClassifyConfig(learn_from_corrections=False),
    )
    assert target.classified_by == "unplaced"


def test_learned_never_overrides_a_hand_edit_or_a_payment(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "sure shop", DINING, [2, 1])
    edited = _txn(session, seed, 1, "sure shop", category=GAS, classified_by="user")
    payment = _txn(session, seed, 2, "sure shop", kind="payment")
    cascade.classify_deterministic(session, [edited.id, payment.id], confidence_threshold=0.7)
    assert edited.classified_by == "user"
    assert (edited.category_id, edited.subcategory_id) == category_ids(session, *GAS)
    assert payment.classified_by == "kind"


def test_a_learned_target_that_became_a_placeholder_is_ignored(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "odd shop", GAS, [2, 1])
    cascade.merge_subcategory(
        session, _sub_id(session, GAS), into_id=_sub_id(session, UNCATEGORIZED)
    )
    txn = _txn(session, seed, 1, "odd shop")
    assert _deterministic(session, txn, learned=LearnedIndex.build(session, now=NOW)) is None


def test_learned_is_a_valid_classified_by(session: Session) -> None:
    assert "learned" in CLASSIFIED_BY_VALUES


def test_full_run_uses_learned_without_the_llm(
    session: Session, fake_llm: FakeLLM, engine: object
) -> None:
    from personal_finance_analyzer.config import LLMConfig
    from personal_finance_analyzer.db.session import make_session_factory

    seed = base(session)
    _teach(session, seed, "sure shop", DINING, [2, 1])
    target = _txn(session, seed, 1, "sure shop")
    session.commit()

    factory = make_session_factory(engine)  # type: ignore[arg-type]
    result = cascade.classify_transactions(
        factory,
        [target.id],
        cfg=LLMConfig(),
        group_id="g",
        progress_cb=lambda *_: None,
    )
    assert result.classified == 1
    session.refresh(target)
    assert target.classified_by == "learned"
    assert fake_llm.requests == []


# --------------------------------------------------------------------------------------------
# Promote.
# --------------------------------------------------------------------------------------------


def test_promote_learned_makes_an_exact_rule_and_forgets(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "sure shop", DINING, [2, 1])
    stray = _txn(session, seed, 1, "sure shop", category=UNCATEGORIZED, classified_by="llm")

    rule, existing = cascade.promote_learned(session, "sure shop")

    assert (rule.source, rule.match_type, rule.pattern, rule.priority) == (
        "user",
        "exact",
        "sure shop",
        50,
    )
    assert (rule.category_id, rule.subcategory_id) == category_ids(session, *DINING)
    assert existing >= 1 and cascade.rule_target_ids(session, rule).count(stray.id) == 1
    assert _events(session) == 0
    assert _index(session).lookup("sure shop") is None


def test_promote_without_evidence_raises(session: Session) -> None:
    from personal_finance_analyzer.core.errors import ConfigError

    base(session)
    with pytest.raises(ConfigError):
        cascade.promote_learned(session, "nobody")


# --------------------------------------------------------------------------------------------
# Token fallback.
# --------------------------------------------------------------------------------------------


def _teach_words(session: Session, seed: Seed) -> None:
    for offset, name in enumerate(("joes", "marios", "luigis", "papas", "lous", "sals")):
        _teach(session, seed, f"{name} pizza", DINING, [1 + offset], start=100 + offset)
    for offset, name in enumerate(("shell", "chevron", "arco", "sunoco", "valero", "mobil")):
        _teach(session, seed, f"{name} gasoline", GAS, [1 + offset], start=200 + offset)


def test_token_fallback_is_off_by_default(session: Session) -> None:
    seed = base(session)
    _teach_words(session, seed)
    assert _index(session).predict_tokens("tonys pizza") is None


def test_token_fallback_guesses_an_unseen_merchant_and_flags_review(session: Session) -> None:
    seed = base(session)
    _teach_words(session, seed)
    index = _index(session, learn_token_fallback=True)

    guess = index.predict_tokens("tonys pizza")
    assert guess is not None
    assert guess.subcategory_id == _sub_id(session, DINING)
    assert guess.basis == "tokens"
    assert guess.confidence <= 0.89

    txn = _txn(session, seed, 1, "tonys pizza")
    outcome = _deterministic(session, txn, learned=index)
    assert outcome is not None
    assert (outcome.classified_by, outcome.needs_review_override) == ("learned", True)
    assert (outcome.category_key, outcome.subcategory_key) == DINING

    gas = _deterministic(session, _txn(session, seed, 2, "exxon gasoline"), learned=index)
    assert gas is not None and (gas.category_key, gas.subcategory_key) == GAS


def test_token_fallback_stays_quiet_when_unsure_or_without_shared_words(session: Session) -> None:
    seed = base(session)
    _teach_words(session, seed)
    index = _index(session, learn_token_fallback=True)
    assert index.predict_tokens("zzz qqq") is None  # no known word
    # A known merchant is never guessed: it has its own history.
    assert index.predict_tokens("joes pizza") is None
    # Words from both classes: the posterior is not decisive.
    assert index.predict_tokens("pizza gasoline") is None


def test_token_fallback_needs_enough_examples(session: Session) -> None:
    seed = base(session)
    _teach(session, seed, "joes pizza", DINING, [1])
    _teach(session, seed, "marios pizza", DINING, [2], start=200)
    assert _index(session, learn_token_fallback=True).predict_tokens("tonys pizza") is None


def test_token_fallback_never_beats_the_cache(session: Session) -> None:
    from personal_finance_analyzer.db.models import MerchantMap

    seed = base(session)
    _teach_words(session, seed)
    cat_id, sub_id = category_ids(session, *GAS)
    session.add(
        MerchantMap(
            merchant_key="tonys pizza",
            category_id=cat_id,
            subcategory_id=sub_id,
            source="llm",
            confidence=0.9,
        )
    )
    session.flush()
    index = _index(session, learn_token_fallback=True)
    outcome = _deterministic(session, _txn(session, seed, 1, "tonys pizza"), learned=index)
    assert outcome is not None and outcome.classified_by == "cache"


def test_apply_user_correction_with_create_rule_forgets_an_earlier_vote(session: Session) -> None:
    seed = base(session)
    txn = _txn(session, seed, 1, "shop")
    _correct(session, txn, DINING)
    assert _events(session) == 1
    _correct(session, txn, GAS, create_rule=True)
    assert _events(session) == 0
    assert session.execute(select(Rule).where(Rule.pattern == "shop")).scalar_one() is not None


# --------------------------------------------------------------------------------------------
# Undo never restores onto a dead subcategory.
# --------------------------------------------------------------------------------------------


def _accept_from_grocery(session: Session) -> tuple[Transaction, cascade.AcceptResult]:
    seed = base(session)
    txn = _txn(session, seed, 1, "shop", category=GROCERY, needs_review=True, classified_by="llm")
    result = cascade.accept_review(
        session,
        txn.id,
        category_key=DINING[0],
        subcategory_key=DINING[1],
        create_rule=False,
    )
    session.flush()
    return txn, result


def test_undo_skips_a_row_whose_old_subcategory_was_archived(session: Session) -> None:
    from personal_finance_analyzer.classify import taxonomy_admin as admin

    txn, result = _accept_from_grocery(session)
    admin.archive_subcategory(session, _sub_id(session, GROCERY))
    outcome = cascade.undo_accept(session, result.undo)
    assert outcome.restored == ()
    assert outcome.taxonomy_skipped == (txn.id,)
    assert (txn.category_id, txn.subcategory_id) == category_ids(session, *DINING)
    assert txn.classified_by == "user"


def test_undo_remaps_a_row_to_the_merge_target(session: Session) -> None:
    from personal_finance_analyzer.classify import taxonomy_admin as admin

    txn, result = _accept_from_grocery(session)
    admin.archive_subcategory(
        session, _sub_id(session, GROCERY), reassign_to_id=_sub_id(session, WHOLESALE)
    )
    outcome = cascade.undo_accept(session, result.undo)
    assert outcome.restored == (txn.id,)
    assert outcome.remapped == (txn.id,)
    assert outcome.taxonomy_skipped == ()
    assert (txn.category_id, txn.subcategory_id) == category_ids(session, *WHOLESALE)


def test_apply_rule_requires_explicit_override_for_manual_edits_and_non_spend(
    session: Session,
) -> None:
    seed = base(session)
    user, _, _ = seed
    category_id, subcategory_id = category_ids(session, *GROCERY)
    rule = Rule(
        user_id=user.id,
        match_type="exact",
        pattern="example shop",
        category_id=category_id,
        subcategory_id=subcategory_id,
        kind_override="purchase",
        priority=50,
        enabled=True,
        source="user",
    )
    session.add(rule)
    edited = _txn(session, seed, 1001, "example shop", category=DINING, classified_by="user")
    payment = _txn(
        session,
        seed,
        1002,
        "example shop",
        category=DINING,
        classified_by="user_rule",
        kind="payment",
    )
    session.flush()
    assert cascade.preview_rule_application(session, rule).matches == 0
    preview = cascade.preview_rule_application(session, rule, include_user_edits=True)
    assert preview.matches == 2 and preview.kind_changes == 1
    count, undo = cascade.apply_rule_to_existing(session, rule, include_user_edits=True)
    assert count == 2
    assert edited.category_id == category_id and payment.kind == "purchase"
    assert len(undo.transactions) == 2
    cascade.undo_accept(session, undo)
    assert edited.classified_by == "user"
    assert payment.kind == "payment" and not payment.is_spend
