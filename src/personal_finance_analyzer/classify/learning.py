"""Learning a merchant's category from the user's own corrections (`category_corrections`).

Every category the user picks by hand (the edit popover, a bulk update, Review's Accept, a manual
add) is recorded as one *event*: this transaction, of this merchant, was filed under this
subcategory by the user. Nothing is stored about what to do with those events. The learned mapping
is **computed** from them whenever the cascade runs (`LearnedIndex.build`, once per run), so
forgetting an event, undoing an accept, merging a subcategory or turning the feature off takes
effect immediately and can never leave a stale rule behind.

How events turn into a mapping, per `merchant_key`:

- **One vote per merchant per day.** A bulk edit, or Review's "Accept" on a merchant's rows, writes
  one event per transaction but is one decision. Events are grouped by calendar day (UTC) and the
  latest event of a day is that day's vote. A merchant therefore needs the same correction on
  `min_support` separate days (default 2) before it is applied.
- **Recency.** A vote's weight halves every 180 days (`HALF_LIFE_DAYS`), so a merchant the user
  has since re-categorized flips as soon as the new votes outweigh the old ones.
- **The winner** is the subcategory with the most weight. It is *applied* only when it has at
  least `min_support` votes and at least `MIN_SHARE` (0.7) of the total weight; a merchant the
  user files inconsistently is never guessed.
- **Confidence** is `0.6 + 0.35 * share * min(1, votes / 5)`: between 0.6 and 0.95, so a learned
  answer backed by two consistent days (0.74) clears the default 0.7 review threshold and a
  borderline one (share 0.7, two days: 0.698) goes to Review.

Optional token fallback (`[classify] learn_token_fallback`, off by default): for a merchant that
was *never* corrected, a small naive-Bayes model over the words of the merchant key (trained on the
same one-vote-per-day examples) may suggest a subcategory when there are at least
`TOKEN_MIN_EXAMPLES` examples and the posterior is at least `TOKEN_MIN_POSTERIOR`. Such a guess is
always flagged for review.

Precedence in the cascade: your rules > legacy pins > **learned** > built-in rules > issuer
category > merchant cache > (token fallback) > LLM. This module never touches the network.
"""

from __future__ import annotations

import math
import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Final

from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from personal_finance_analyzer.config import ClassifyConfig
from personal_finance_analyzer.core.errors import ConfigError
from personal_finance_analyzer.db.models import (
    Category,
    CategoryCorrection,
    Subcategory,
    Transaction,
    utcnow_iso,
)

#: A vote's weight halves every this many days.
HALF_LIFE_DAYS: Final = 180.0
#: The winning subcategory needs at least this share of the (decayed) vote weight.
MIN_SHARE: Final = 0.7
#: Default for `[classify] learn_min_support`.
DEFAULT_MIN_SUPPORT: Final = 2
#: Fewer training examples than this and the token fallback stays silent.
TOKEN_MIN_EXAMPLES: Final = 3
#: The token fallback's posterior must reach this.
TOKEN_MIN_POSTERIOR: Final = 0.9
#: Additive (Lidstone) smoothing of the token model: small, because merchant-name words are mostly
#: unique and a full Laplace 1 would drown the few words that carry the signal.
TOKEN_SMOOTHING: Final = 0.1
#: The most confidence a token guess ever claims (it is always reviewed anyway).
TOKEN_MAX_CONFIDENCE: Final = 0.89

#: Targets that are never learned: they are not a statement about the merchant.
_PROTECTED_TARGETS: Final = frozenset(
    {("others", "uncategorized"), ("others", "payments_transfers")}
)
_NON_SPEND_KINDS: Final = frozenset({"payment", "transfer"})
_WORD_RE: Final = re.compile(r"[a-z]{3,}")


@dataclass(frozen=True, slots=True)
class LearnedMatch:
    """What the corrections of one merchant add up to."""

    merchant_key: str
    category_id: int
    subcategory_id: int
    #: Separate days on which the winning subcategory was chosen (the evidence that counts).
    votes: int
    #: Distinct corrected transactions behind those votes.
    transactions: int
    #: Votes of every subcategory (days), for "how consistent is the user about this merchant".
    total_votes: int
    #: The winner's share of the decayed vote weight, 0..1.
    share: float
    confidence: float
    #: The most recent correction of the winning subcategory (ISO timestamp).
    last_seen: str
    #: The user who made the most recent winning correction (a promoted rule belongs to them).
    user_id: int
    #: `True` when the mapping is strong enough for the cascade to apply it.
    active: bool
    #: `"corrections"` (this merchant's own history) or `"tokens"` (the naive-Bayes fallback).
    basis: str = "corrections"


@dataclass(frozen=True, slots=True)
class _Event:
    event_id: int
    transaction_id: int
    user_id: int
    category_id: int
    subcategory_id: int
    created_at: datetime


def _parse(ts: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(ts)
    except ValueError:
        return datetime.fromtimestamp(0, UTC)
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _votes(events: list[_Event]) -> list[_Event]:
    """One vote per calendar day: the day's latest event."""
    latest: dict[object, _Event] = {}
    for event in sorted(events, key=lambda e: (e.created_at, e.event_id)):
        latest[event.created_at.date()] = event
    return list(latest.values())


def _summarize(
    merchant_key: str,
    events: list[_Event],
    *,
    now: datetime,
    min_support: int,
    half_life_days: float = HALF_LIFE_DAYS,
) -> LearnedMatch | None:
    """The winning subcategory for `merchant_key` and how strong it is (`None` without events)."""
    if not events:
        return None
    votes = _votes(events)
    weight: dict[int, float] = defaultdict(float)
    count: dict[int, int] = defaultdict(int)
    newest: dict[int, _Event] = {}
    for vote in votes:
        age_days = max(0.0, (now - vote.created_at).total_seconds() / 86400.0)
        weight[vote.subcategory_id] += 0.5 ** (age_days / half_life_days)
        count[vote.subcategory_id] += 1
        if (
            vote.subcategory_id not in newest
            or vote.created_at >= newest[vote.subcategory_id].created_at
        ):
            newest[vote.subcategory_id] = vote
    winner = max(
        weight, key=lambda sub: (weight[sub], newest[sub].created_at, sub)
    )  # ties: newest, then id (deterministic)
    total_weight = sum(weight.values())
    share = weight[winner] / total_weight if total_weight > 0 else 0.0
    n = count[winner]
    confidence = 0.6 + 0.35 * share * min(1.0, n / 5.0)
    top = newest[winner]
    return LearnedMatch(
        merchant_key=merchant_key,
        category_id=top.category_id,
        subcategory_id=winner,
        votes=n,
        transactions=len({e.transaction_id for e in events if e.subcategory_id == winner}),
        total_votes=len(votes),
        share=share,
        confidence=round(confidence, 4),
        last_seen=top.created_at.isoformat(),
        user_id=top.user_id,
        active=n >= min_support and share >= MIN_SHARE,
    )


def _words(merchant_key: str) -> set[str]:
    return set(_WORD_RE.findall(merchant_key.lower()))


class LearnedIndex:
    """The learned mapping of every merchant, computed from `category_corrections`.

    Build one per classification run (`build`); `lookup` is then a dictionary access plus, the
    first time a merchant is asked about, one small computation. Not thread-safe; read-only.
    """

    def __init__(
        self,
        events: dict[str, list[_Event]],
        *,
        now: datetime,
        min_support: int = DEFAULT_MIN_SUPPORT,
        token_fallback: bool = False,
    ) -> None:
        self._events = events
        self._now = now
        self._min_support = min_support
        self._token_fallback = token_fallback
        self._memo: dict[str, LearnedMatch | None] = {}
        self._model: _TokenModel | None = None

    @classmethod
    def empty(cls) -> LearnedIndex:
        return cls({}, now=datetime.now(UTC))

    @classmethod
    def build(
        cls,
        session: Session,
        *,
        learning: ClassifyConfig | None = None,
        now: datetime | None = None,
    ) -> LearnedIndex:
        """Read every correction once. With `learn_from_corrections` off this reads nothing and
        the index answers `None` to everything."""
        cfg = learning if learning is not None else ClassifyConfig()
        if not cfg.learn_from_corrections:
            return cls.empty()
        events: dict[str, list[_Event]] = defaultdict(list)
        rows = session.execute(
            select(
                CategoryCorrection.id,
                CategoryCorrection.merchant_key,
                CategoryCorrection.transaction_id,
                CategoryCorrection.user_id,
                CategoryCorrection.category_id,
                CategoryCorrection.subcategory_id,
                CategoryCorrection.created_at,
            ).where(CategoryCorrection.merchant_key != "")
        )
        for event_id, key, txn_id, user_id, category_id, subcategory_id, created_at in rows:
            events[key].append(
                _Event(event_id, txn_id, user_id, category_id, subcategory_id, _parse(created_at))
            )
        return cls(
            events,
            now=now if now is not None else datetime.now(UTC),
            min_support=cfg.learn_min_support,
            token_fallback=cfg.learn_token_fallback,
        )

    def __len__(self) -> int:
        return len(self._events)

    def inspect(self, merchant_key: str) -> LearnedMatch | None:
        """The merchant's winning subcategory whether or not it is strong enough to apply."""
        if not merchant_key or merchant_key not in self._events:
            return None
        if merchant_key not in self._memo:
            self._memo[merchant_key] = _summarize(
                merchant_key,
                self._events[merchant_key],
                now=self._now,
                min_support=self._min_support,
            )
        return self._memo[merchant_key]

    def lookup(self, merchant_key: str) -> LearnedMatch | None:
        """The mapping to apply to `merchant_key`, or `None` (nothing learned, too few days of
        evidence, or the user is not consistent enough)."""
        match = self.inspect(merchant_key)
        return match if match is not None and match.active else None

    def all_matches(self) -> list[LearnedMatch]:
        """Every merchant with at least one correction, applied or not."""
        found = (self.inspect(key) for key in sorted(self._events))
        return [m for m in found if m is not None]

    def predict_tokens(self, merchant_key: str) -> LearnedMatch | None:
        """Naive-Bayes guess for a merchant that was never corrected (`None` unless the fallback
        is on, enough examples exist and the posterior reaches `TOKEN_MIN_POSTERIOR`)."""
        if not self._token_fallback or not merchant_key or merchant_key in self._events:
            return None
        if self._model is None:
            self._model = _TokenModel.train(self._events, now=self._now)
        return self._model.predict(merchant_key)


class _TokenModel:
    """Multinomial naive Bayes with additive smoothing over the words of merchant keys."""

    def __init__(
        self,
        examples: int,
        class_counts: dict[int, int],
        word_counts: dict[int, dict[str, int]],
        word_totals: dict[int, int],
        vocabulary: set[str],
        category_of: dict[int, int],
        meta: dict[int, tuple[str, int]],
    ) -> None:
        self._examples = examples
        self._class_counts = class_counts
        self._word_counts = word_counts
        self._word_totals = word_totals
        self._vocabulary = vocabulary
        self._category_of = category_of
        self._meta = meta

    @classmethod
    def train(cls, events: dict[str, list[_Event]], *, now: datetime) -> _TokenModel:
        class_counts: dict[int, int] = defaultdict(int)
        word_counts: dict[int, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        word_totals: dict[int, int] = defaultdict(int)
        vocabulary: set[str] = set()
        category_of: dict[int, int] = {}
        meta: dict[int, tuple[str, int]] = {}
        examples = 0
        for key, merchant_events in events.items():
            words = _words(key)
            if not words:
                continue
            for vote in _votes(merchant_events):
                examples += 1
                sub = vote.subcategory_id
                class_counts[sub] += 1
                category_of[sub] = vote.category_id
                for word in words:
                    word_counts[sub][word] += 1
                    word_totals[sub] += 1
                    vocabulary.add(word)
                if sub not in meta or vote.created_at.isoformat() > meta[sub][0]:
                    meta[sub] = (vote.created_at.isoformat(), vote.user_id)
        return cls(
            examples,
            dict(class_counts),
            {k: dict(v) for k, v in word_counts.items()},
            dict(word_totals),
            vocabulary,
            category_of,
            meta,
        )

    def predict(self, merchant_key: str) -> LearnedMatch | None:
        if self._examples < TOKEN_MIN_EXAMPLES:
            return None
        words = [w for w in _words(merchant_key) if w in self._vocabulary]
        if not words:
            return None
        size = len(self._vocabulary)
        scores: dict[int, float] = {}
        for sub, n in self._class_counts.items():
            score = math.log(n / self._examples)
            denominator = self._word_totals[sub] + TOKEN_SMOOTHING * size
            for word in words:
                count = self._word_counts[sub].get(word, 0)
                score += math.log((count + TOKEN_SMOOTHING) / denominator)
            scores[sub] = score
        peak = max(scores.values())
        exps = {sub: math.exp(score - peak) for sub, score in scores.items()}
        total = sum(exps.values())
        winner = max(exps, key=lambda sub: (exps[sub], sub))
        posterior = exps[winner] / total
        if posterior < TOKEN_MIN_POSTERIOR:
            return None
        last_seen, user_id = self._meta[winner]
        return LearnedMatch(
            merchant_key=merchant_key,
            category_id=self._category_of[winner],
            subcategory_id=winner,
            votes=self._class_counts[winner],
            transactions=self._class_counts[winner],
            total_votes=self._examples,
            share=posterior,
            confidence=round(min(posterior, TOKEN_MAX_CONFIDENCE), 4),
            last_seen=last_seen,
            user_id=user_id,
            active=True,
            basis="tokens",
        )


# --------------------------------------------------------------------------------------------
# Recording and forgetting.
# --------------------------------------------------------------------------------------------


def record_correction(
    session: Session,
    txn: Transaction,
    *,
    category_id: int,
    subcategory_id: int,
    prior_classified_by: str | None,
    learning: ClassifyConfig | None = None,
) -> bool:
    """Remember that the user filed `txn` under `category_id/subcategory_id`. Does not commit.

    Replaces the transaction's earlier event, if any (one event per transaction). Nothing is
    recorded when learning is off, the row has no merchant key, it is a payment or transfer (those
    never reach the learned layer), or the target is `others/uncategorized` or
    `others/payments_transfers` (not a statement about the merchant); in the last three cases an
    earlier event of the same transaction is dropped, since the user has just contradicted it.
    Returns whether an event was written.
    """
    cfg = learning if learning is not None else ClassifyConfig()
    if not cfg.learn_from_corrections:
        return False
    if (
        not txn.merchant_key
        or txn.kind in _NON_SPEND_KINDS
        or _is_protected(session, category_id, subcategory_id)
    ):
        forget_transaction(session, txn.id)
        return False
    now = utcnow_iso()
    event = session.execute(
        select(CategoryCorrection).where(CategoryCorrection.transaction_id == txn.id)
    ).scalar_one_or_none()
    if event is None:
        session.add(
            CategoryCorrection(
                transaction_id=txn.id,
                merchant_key=txn.merchant_key,
                user_id=txn.user_id,
                category_id=category_id,
                subcategory_id=subcategory_id,
                prior_classified_by=prior_classified_by,
                created_at=now,
            )
        )
    else:
        event.merchant_key = txn.merchant_key
        event.user_id = txn.user_id
        event.category_id = category_id
        event.subcategory_id = subcategory_id
        event.created_at = now
    session.flush()
    return True


def _is_protected(session: Session, category_id: int, subcategory_id: int) -> bool:
    category = session.get(Category, category_id)
    subcategory = session.get(Subcategory, subcategory_id)
    if category is None or subcategory is None:
        return True
    return (category.key, subcategory.key) in _PROTECTED_TARGETS


def forget_transaction(session: Session, transaction_id: int) -> bool:
    """Drop the correction recorded for one transaction (an undone accept, a revert to
    automatic). Does not commit. Returns whether there was one."""
    result = session.execute(
        delete(CategoryCorrection)
        .where(CategoryCorrection.transaction_id == transaction_id)
        .execution_options(synchronize_session=False)
    )
    return bool(result.rowcount)  # type: ignore[attr-defined]


def forget_merchant(session: Session, merchant_key: str) -> int:
    """Drop every correction of `merchant_key`: the merchant stops being learned. Does not
    commit. Returns how many events were removed."""
    result = session.execute(
        delete(CategoryCorrection)
        .where(CategoryCorrection.merchant_key == merchant_key)
        .execution_options(synchronize_session=False)
    )
    return int(result.rowcount)  # type: ignore[attr-defined]


def remap_corrections(session: Session, from_sub_id: int, to_sub_id: int, to_cat_id: int) -> int:
    """Point every correction of subcategory `from_sub_id` at `to_sub_id` (of `to_cat_id`): called
    when a subcategory is merged away, so what was learned follows it. Does not commit. Returns
    the number of events changed."""
    if from_sub_id == to_sub_id:
        return 0
    result = session.execute(
        update(CategoryCorrection)
        .where(CategoryCorrection.subcategory_id == from_sub_id)
        .values(subcategory_id=to_sub_id, category_id=to_cat_id)
        .execution_options(synchronize_session=False)
    )
    return int(result.rowcount)  # type: ignore[attr-defined]


# --------------------------------------------------------------------------------------------
# Listing.
# --------------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class LearnedMerchant:
    """One row of `GET /learned`: a merchant the user has corrected, and what that adds up to."""

    merchant_key: str
    category_key: str
    subcategory_key: str
    votes: int
    transactions: int
    total_votes: int
    share: float
    confidence: float
    last_seen: str
    active: bool


def list_learned(
    session: Session,
    *,
    learning: ClassifyConfig | None = None,
    now: datetime | None = None,
    include_pending: bool = False,
) -> list[LearnedMerchant]:
    """The merchants with a learned category, most recently corrected first. By default only the
    ones the cascade applies; `include_pending=True` also lists merchants with too little or too
    inconsistent evidence (`active=False`). Honors `learn_min_support`; ignores the on/off switch
    (the list stays viewable, and deletable, while learning is paused)."""
    cfg = learning if learning is not None else ClassifyConfig()
    index = LearnedIndex.build(
        session, learning=cfg.model_copy(update={"learn_from_corrections": True}), now=now
    )
    category_keys = {c.id: c.key for c in session.execute(select(Category)).scalars()}
    subcategory_keys = {s.id: s.key for s in session.execute(select(Subcategory)).scalars()}
    out: list[LearnedMerchant] = []
    for match in index.all_matches():
        if not (match.active or include_pending):
            continue
        category_key = category_keys.get(match.category_id)
        subcategory_key = subcategory_keys.get(match.subcategory_id)
        if category_key is None or subcategory_key is None:
            continue
        out.append(
            LearnedMerchant(
                merchant_key=match.merchant_key,
                category_key=category_key,
                subcategory_key=subcategory_key,
                votes=match.votes,
                transactions=match.transactions,
                total_votes=match.total_votes,
                share=round(match.share, 4),
                confidence=match.confidence,
                last_seen=match.last_seen,
                active=match.active,
            )
        )
    out.sort(key=lambda m: (m.last_seen, m.merchant_key), reverse=True)
    return out


def learned_merchant(
    session: Session,
    merchant_key: str,
    *,
    learning: ClassifyConfig | None = None,
) -> LearnedMatch:
    """The merchant's current winning mapping (applied or not).

    Raises:
        ConfigError: the merchant has no recorded corrections.
    """
    cfg = learning if learning is not None else ClassifyConfig()
    index = LearnedIndex.build(
        session, learning=cfg.model_copy(update={"learn_from_corrections": True})
    )
    match = index.inspect(merchant_key)
    if match is None:
        raise ConfigError(f"nothing learned for merchant {merchant_key!r}")
    return match


__all__ = [
    "HALF_LIFE_DAYS",
    "MIN_SHARE",
    "LearnedIndex",
    "LearnedMatch",
    "LearnedMerchant",
    "forget_merchant",
    "forget_transaction",
    "learned_merchant",
    "list_learned",
    "record_correction",
    "remap_corrections",
]
