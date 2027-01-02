"""Rule matching, built-in rule seeding, and the issuer-category map (§2b P2-B, D8, A16).

Two static files back this module, both loaded once at import time and validated *structurally*
against the seed taxonomy (`taxonomy.load_seed_taxonomy`: an unknown category/subcategory key is a
typo and fails fast). The live taxonomy is user-editable, so targets are resolved against the
database (`taxonomy.resolve_pair`, following merges) when they are *used*, never at import:

- `builtin_rules.yaml` — cascade step 4. `sync_builtin_rules()` idempotently upserts these into
  the `rules` table with `source='builtin'` (mirroring `taxonomy.sync_taxonomy`'s pattern), so the
  cascade's rule lookups (steps 2 and 4) are a single, uniform `rules` query differing only in
  `source`. Never deletes a row, and never touches a `source='user'` row.

User rules match merchant key, canonical name, and cleaned and raw descriptions locally.
Built-in rules match the reduced merchant key only. Regex matching is time-limited.
- `issuer_category_map.yaml` — cascade step 5 (A16). A pure lookup, `(parser_id, label) ->
  (category, subcategory)`; never written to the database.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from importlib import resources

import regex  # type: ignore[import-untyped]
import yaml
from sqlalchemy import select
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify.taxonomy import (
    SeedTaxonomy,
    load_seed_taxonomy,
    resolve_pair,
)
from personal_finance_analyzer.core.errors import ConfigError
from personal_finance_analyzer.db.models import Rule
from personal_finance_analyzer.ingest.normalize import normalize

_BUILTIN_RULES_RESOURCE = "builtin_rules.yaml"
_ISSUER_CATEGORY_MAP_RESOURCE = "issuer_category_map.yaml"

#: `Rule.match_type` values this module understands (§3.2 lists a third, `exact`, for
#: user-authored rules; no built-in rule uses it — see `builtin_rules.yaml`'s header).
_MATCH_TYPES = ("exact", "contains", "regex")


def _seed_has_pair(seed: SeedTaxonomy, category_key: str, subcategory_key: str) -> bool:
    return any(
        cat.key == category_key and any(sub.key == subcategory_key for sub in cat.subcategories)
        for cat in seed.categories
    )


def _seed_has_category(seed: SeedTaxonomy, category_key: str) -> bool:
    return any(cat.key == category_key for cat in seed.categories)


def _load_yaml_resource(name: str) -> object:
    text = (
        resources.files("personal_finance_analyzer.classify")
        .joinpath(name)
        .read_text(encoding="utf-8")
    )
    return yaml.safe_load(text)


def rule_matches_text(match_type: str, pattern: str, merchant_key: str) -> bool:
    """True if `pattern` (of `match_type`) matches `merchant_key`.

    All matching is case-insensitive. `exact` compares the whole (stripped) string; `contains` is
    a substring test; `regex` is `re.search` with `re.IGNORECASE`.

    Raises:
        ConfigError: `match_type` is none of `exact`, `contains`, `regex`.
    """
    if match_type == "exact":
        return merchant_key.strip().casefold() == pattern.strip().casefold()
    if match_type == "contains":
        return pattern.casefold() in merchant_key.casefold()
    if match_type == "regex":
        try:
            return regex.search(pattern, merchant_key, regex.IGNORECASE, timeout=0.02) is not None
        except (regex.error, TimeoutError):
            return False
    raise ConfigError(f"unknown rule match_type {match_type!r}")


def rule_matches(rule: Rule, merchant_key: str) -> bool:
    """`rule_matches_text` against a persisted `Rule` row."""
    return rule_matches_text(rule.match_type, rule.pattern, merchant_key)


def user_rule_matches(rule: Rule, txn: object) -> bool:
    """Match a user rule against the locally stored transaction text."""
    return any(
        rule_matches(rule, value)
        for value in dict.fromkeys(
            getattr(txn, field, None)
            for field in (
                "merchant_key",
                "merchant_canonical",
                "description_clean",
                "description_raw",
            )
        )
        if value
    )


# ------------------------------------------------------------------------------------------------
# builtin_rules.yaml — cascade step 4 (D8).
# ------------------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class BuiltinRuleDef:
    """One `builtin_rules.yaml` entry, validated against `taxonomy.py`."""

    pattern: str
    match_type: str  # "contains" | "regex" (no builtin rule uses "exact")
    category_key: str
    subcategory_key: str
    justification: str
    test_description: str


def load_builtin_rules() -> tuple[BuiltinRuleDef, ...]:
    """Load, validate, and self-test every `builtin_rules.yaml` entry.

    Each entry's `category`/`subcategory` must be a real taxonomy pair, its `match_type` must be
    one this module understands, and its own `pattern` must match the `merchant_key` that
    `ingest.normalize.normalize` derives from its `test_description` (i.e. exactly what the
    cascade would compute for a real transaction with that raw description) — a rule that fails
    its own example is almost certainly a typo, caught here rather than in production.

    Raises:
        ConfigError: any of the above checks fails, or the YAML is malformed.
    """
    seed = load_seed_taxonomy()
    raw = _load_yaml_resource(_BUILTIN_RULES_RESOURCE)
    if not isinstance(raw, list) or not raw:
        raise ConfigError(f"{_BUILTIN_RULES_RESOURCE}: must be a non-empty list at the top level")

    rules: list[BuiltinRuleDef] = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise ConfigError(
                f"{_BUILTIN_RULES_RESOURCE}: each entry must be a mapping, got {entry!r}"
            )
        try:
            pattern = str(entry["pattern"])
            match_type = str(entry["match_type"])
            category_key = str(entry["category"])
            subcategory_key = str(entry["subcategory"])
            justification = str(entry["justification"])
            test_description = str(entry["test_description"])
        except KeyError as exc:
            raise ConfigError(
                f"{_BUILTIN_RULES_RESOURCE}: entry missing required key {exc}: {entry!r}"
            ) from exc

        if match_type not in _MATCH_TYPES:
            raise ConfigError(f"{_BUILTIN_RULES_RESOURCE}: invalid match_type {match_type!r}")
        if not _seed_has_category(seed, category_key):
            raise ConfigError(f"{_BUILTIN_RULES_RESOURCE}: unknown category {category_key!r}")
        if not _seed_has_pair(seed, category_key, subcategory_key):
            raise ConfigError(
                f"{_BUILTIN_RULES_RESOURCE}: unknown subcategory {subcategory_key!r} for "
                f"category {category_key!r}"
            )
        if match_type == "regex":
            re.compile(pattern)  # fail fast on a broken pattern

        merchant_key = normalize(test_description, ()).merchant_key
        if not rule_matches_text(match_type, pattern, merchant_key):
            raise ConfigError(
                f"{_BUILTIN_RULES_RESOURCE}: rule {pattern!r} does not match the merchant_key "
                f"{merchant_key!r} derived from its own test_description {test_description!r}"
            )

        rules.append(
            BuiltinRuleDef(
                pattern=pattern,
                match_type=match_type,
                category_key=category_key,
                subcategory_key=subcategory_key,
                justification=justification,
                test_description=test_description,
            )
        )
    return tuple(rules)


#: Loaded and validated once at import time against the seed taxonomy.
BUILTIN_RULES: tuple[BuiltinRuleDef, ...] = load_builtin_rules()


def sync_builtin_rules(session: Session) -> None:
    """Idempotently upsert `BUILTIN_RULES` into the `rules` table with `source='builtin'`.

    Insert-only, like `taxonomy.sync_taxonomy`: matched by `(pattern, match_type)` among existing
    `source='builtin'` rows, never deletes or modifies an existing row (so a merged/archived
    target stays as the user left it), never touches a `source='user'` row, and skips a rule whose
    `(category, subcategory)` no longer resolves. Merged targets are followed. Expects the
    taxonomy to be synced (`sync_taxonomy`, P0-4).

    Called automatically, and cheaply (a handful of rows), at the start of every
    `cascade.classify_transactions` run, so callers never need to invoke it themselves.
    """
    existing = {
        (row.pattern, row.match_type): row
        for row in session.execute(select(Rule).where(Rule.source == "builtin")).scalars()
    }
    for defn in BUILTIN_RULES:
        if (defn.pattern, defn.match_type) in existing:
            # The target is set on insert only: a later merge/archive repoints the row through
            # `taxonomy_admin.remap_subcategory`, and a re-sync must not undo that.
            continue
        pair = resolve_pair(session, defn.category_key, defn.subcategory_key)
        if pair is None:  # the user archived/removed that pair: skip rather than resurrect it
            continue
        category, subcategory = pair
        session.add(
            Rule(
                user_id=None,
                match_type=defn.match_type,
                pattern=defn.pattern,
                category_id=category.id,
                subcategory_id=subcategory.id,
                kind_override=None,
                priority=100,
                enabled=True,
                source="builtin",
            )
        )
    session.flush()


# ------------------------------------------------------------------------------------------------
# issuer_category_map.yaml — cascade step 5 (A16).
# ------------------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class IssuerCategoryMatch:
    """An unambiguous `(category, subcategory)` implied by an issuer's own category label."""

    category_key: str
    subcategory_key: str


def _normalize_label(label: str) -> str:
    return " ".join(label.split()).casefold()


def _load_issuer_category_map() -> dict[str, dict[str, IssuerCategoryMatch]]:
    seed = load_seed_taxonomy()
    raw = _load_yaml_resource(_ISSUER_CATEGORY_MAP_RESOURCE)
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ConfigError(f"{_ISSUER_CATEGORY_MAP_RESOURCE}: must be a mapping at the top level")

    result: dict[str, dict[str, IssuerCategoryMatch]] = {}
    for parser_id, labels in raw.items():
        if not isinstance(labels, dict):
            raise ConfigError(
                f"{_ISSUER_CATEGORY_MAP_RESOURCE}: entry for {parser_id!r} must be a mapping"
            )
        by_label: dict[str, IssuerCategoryMatch] = {}
        for label, mapping in labels.items():
            if not isinstance(mapping, dict):
                raise ConfigError(
                    f"{_ISSUER_CATEGORY_MAP_RESOURCE}: {parser_id!r}/{label!r} must map to a "
                    "mapping with 'category' and 'subcategory'"
                )
            category_key = str(mapping.get("category", ""))
            subcategory_key = str(mapping.get("subcategory", ""))
            if not _seed_has_category(seed, category_key):
                raise ConfigError(
                    f"{_ISSUER_CATEGORY_MAP_RESOURCE}: {parser_id!r}/{label!r}: unknown "
                    f"category {category_key!r}"
                )
            if not _seed_has_pair(seed, category_key, subcategory_key):
                raise ConfigError(
                    f"{_ISSUER_CATEGORY_MAP_RESOURCE}: {parser_id!r}/{label!r}: unknown "
                    f"subcategory {subcategory_key!r} for category {category_key!r}"
                )
            by_label[_normalize_label(str(label))] = IssuerCategoryMatch(
                category_key=category_key, subcategory_key=subcategory_key
            )
        result[str(parser_id)] = by_label
    return result


#: Loaded and validated once at import time.
ISSUER_CATEGORY_MAP: dict[str, dict[str, IssuerCategoryMatch]] = _load_issuer_category_map()


def resolve_issuer_category(
    session: Session, parser_id: str | None, label: str | None
) -> IssuerCategoryMatch | None:
    """Look up an unambiguous `(category, subcategory)` for `label` (A16).

    Tries `parser_id`'s own bucket first, then the parser-agnostic `"*"` bucket. `label` is
    matched case-insensitively with whitespace collapsed.

    Returns:
        The match, or `None` when there is no unambiguous entry for this `(parser_id, label)` —
        the caller (cascade step 5) falls through to the LLM. `label` is local-only (I1b) and is
        never included in any egress payload by this function or its callers.

        The mapped seed pair is resolved against the live taxonomy (`resolve_pair`): a merge is
        followed (the returned keys are the current ones), and a pair the user archived or
        removed counts as no match.
    """
    if not label:
        return None
    normalized = _normalize_label(label)
    for key in (parser_id, "*"):
        if key is None:
            continue
        bucket = ISSUER_CATEGORY_MAP.get(key)
        if bucket is not None and normalized in bucket:
            target = bucket[normalized]
            pair = resolve_pair(session, target.category_key, target.subcategory_key)
            if pair is None:
                return None
            return IssuerCategoryMatch(category_key=pair[0].key, subcategory_key=pair[1].key)
    return None
