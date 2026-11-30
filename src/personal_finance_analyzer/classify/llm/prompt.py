"""The classification system prompt (§3.7, §3.8).

The prompt is built **per run** from the live taxonomy (`build_system_prompt(snapshot)`), so a
category a user created is offered to the model, an archived one is not, and a renamed label shows
the new wording. `prompt_version(snapshot)` is recorded on every `llm_runs` row (I10): it is the
template version plus the snapshot's fingerprint, so a stored classification says exactly which
wording produced it.

What leaves the machine from this module: the fixed instructions, and for each active category and
subcategory its key and label (I1: "taxonomy keys and labels" egress alongside `description_clean`)
— nothing else the user typed. The taxonomy labels are the only user-authored text in the prompt.
`egress.py` scans them against its `FORBIDDEN` patterns before every send and omits a label that
matches (the key is still sent).
"""

from __future__ import annotations

from collections.abc import Callable

from personal_finance_analyzer.classify.llm.schema import answerable_categories
from personal_finance_analyzer.classify.taxonomy import SnapshotCategory, TaxonomySnapshot

#: Bump whenever the fixed wording of `build_system_prompt` changes. The recorded version is
#: `prompt_version(snapshot)`: this plus the taxonomy fingerprint (I10).
PROMPT_TEMPLATE_VERSION = "v2"

#: Decides whether a user-authored label may be sent. `egress` passes one that rejects labels
#: matching its FORBIDDEN patterns; `None` sends every label.
LabelFilter = Callable[[str], bool]


def prompt_version(snapshot: TaxonomySnapshot) -> str:
    """The exact-wording identifier recorded on `llm_runs.prompt_version` for this snapshot."""
    return f"{PROMPT_TEMPLATE_VERSION}+{snapshot.fingerprint()}"


def _one_line(text: str) -> str:
    """Labels are user text: collapse any whitespace (newlines included) so one label can never
    add a line to the prompt."""
    return " ".join(text.split())


def _named(key: str, label: str, label_ok: LabelFilter | None) -> str:
    """`key (label)`, or just `key` when the label is filtered out."""
    text = _one_line(label)
    if label_ok is not None and not label_ok(text):
        return key
    return f"{key} ({text})"


def _category_line(cat: SnapshotCategory, label_ok: LabelFilter | None) -> str:
    parts = [_named(sub.key, sub.label, label_ok) for sub in cat.subcategories]
    if cat.dynamic:
        parts.append("... (dynamic: any lowercase_slug of the store name)")
    return f"- {_named(cat.key, cat.label, label_ok)}: {', '.join(parts)}"


def _taxonomy_block(snapshot: TaxonomySnapshot, label_ok: LabelFilter | None) -> str:
    return "\n".join(_category_line(cat, label_ok) for cat in answerable_categories(snapshot))


def _rules(snapshot: TaxonomySnapshot) -> list[str]:
    """The rule lines. The hint lines name specific pairs, so each is emitted only while that
    pair is active — never a hint pointing the model at a category it may not answer with."""
    rules = [
        "Exactly one category and one subcategory per row, from the list below.",
        "Output English only, including merchant_canonical, regardless of input language.",
    ]
    if snapshot.has_category("online_shopping") and snapshot.is_dynamic("online_shopping"):
        rules.append(
            "online_shopping: subcategory is a slug of the store name (amazon, yami, temu). Set "
            "is_online_store=true. Use this only for online-first retailers."
        )
    if snapshot.has_pair("restaurant", "delivery"):
        rules.append(
            "Restaurant vs delivery: DoorDash/Uber Eats/Grubhub/Instacart-from-a-restaurant => "
            "delivery."
        )
    if snapshot.has_pair("grocery", "wholesale_clubs"):
        rules.append(
            "Wholesale clubs (Costco, Sam's Club, BJ's) => grocery/wholesale_clubs even though "
            "they sell everything."
        )
    rules.append(
        "If a description is ambiguous or unrecognizable, use others/uncategorized with low "
        "confidence. Do not guess to appear helpful — low confidence routes it to human review, "
        "which is the correct outcome."
    )
    rules.append("confidence reflects certainty about the merchant identity AND the category fit.")
    return rules


def build_system_prompt(snapshot: TaxonomySnapshot, *, label_ok: LabelFilter | None = None) -> str:
    """The system prompt for one run, generated from `snapshot` so it cannot drift from the schema
    (`schema.batch_json_schema`) or the validation (`Item` against the same snapshot).

    `label_ok` (see `LabelFilter`) lets the egress boundary drop a label it refuses to send."""
    rules = "\n".join(f"- {line}" for line in _rules(snapshot))
    return f"""You classify payment-card and bank transaction descriptions into a fixed taxonomy.

INPUT: CSV with columns id,description. Descriptions may be in any language and are often
abbreviated, truncated, or contain merchant codes.

OUTPUT: JSON only. One item per input row, every id echoed exactly once. No prose.

RULES
{rules}

TAXONOMY (answer with the key before the parentheses; the text in parentheses is its display name)
{_taxonomy_block(snapshot, label_ok)}
"""
