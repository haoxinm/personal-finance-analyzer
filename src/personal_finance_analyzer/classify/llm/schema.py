"""LLM response schema (§3.8, I4).

`Item.category` is a plain `str` validated against the **live taxonomy** through pydantic's
validation context: `Item.model_validate(raw, context={"taxonomy": snapshot})`. An answer outside
the snapshot (unknown, archived or merged away) is a `pydantic.ValidationError` at parse time — it
can never reach the database. `subcategory` is validated against the category's active
subcategories, except for a dynamic category (`snapshot.is_dynamic`, `online_shopping`), where any
lowercase underscore-separated slug is accepted (e.g. a store name like `amazon`, `yami`, `temu`).

Without a `taxonomy` in the context an `Item` is only structurally checked; the egress boundary
(`egress._validate_items`) always supplies one, and `batching._fallback_item` builds its
placeholder from the protected `others/uncategorized` pair.

Per A8, `batch_json_schema(snapshot)` is passed to the LLM provider as an explicit dict — never
the Pydantic class itself — with the category `enum` injected from the same snapshot, so the
provider constrains the model to exactly what validation will accept.
"""

from __future__ import annotations

import re
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, model_validator

from personal_finance_analyzer.classify.taxonomy import SnapshotCategory, TaxonomySnapshot

#: A dynamic (online_shopping) subcategory must look like a store-name slug: lowercase letters
#: and digits, words joined by a single underscore. No spaces, no punctuation.
_SLUG_RE = re.compile(r"^[a-z0-9]+(?:_[a-z0-9]+)*$")


def answerable_categories(snapshot: TaxonomySnapshot) -> tuple[SnapshotCategory, ...]:
    """The categories the model may answer with: active, and either holding at least one active
    subcategory or taking dynamic ones. (A user-made category with no subcategory yet cannot
    produce a valid pair, so it is neither offered in the prompt nor in the schema enum.)"""
    return tuple(cat for cat in snapshot.categories if cat.subcategories or cat.dynamic)


def taxonomy_from_context(info: ValidationInfo) -> TaxonomySnapshot | None:
    context = info.context
    if isinstance(context, dict):
        snapshot = context.get("taxonomy")
        if isinstance(snapshot, TaxonomySnapshot):
            return snapshot
    return None


class Item(BaseModel):
    """One classified row, keyed by the ephemeral per-request `id` assigned in `build_csv`."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    id: int
    category: str
    subcategory: str
    #: English/Latin script, title case, e.g. 'Trader Joes'. Never egressed elsewhere; this is
    #: the LLM's own output, held only in memory by this module.
    merchant_canonical: str
    confidence: float = Field(ge=0.0, le=1.0)
    is_online_store: bool = False

    @model_validator(mode="after")
    def _check_taxonomy(self, info: ValidationInfo) -> Item:
        snapshot = taxonomy_from_context(info)
        if snapshot is None:
            return self
        category = next(
            (c for c in answerable_categories(snapshot) if c.key == self.category), None
        )
        if category is None:
            raise ValueError(f"category {self.category!r} is not in the active taxonomy")
        if category.dynamic:
            if not _SLUG_RE.match(self.subcategory):
                raise ValueError(
                    f"subcategory {self.subcategory!r} is not a valid store slug for dynamic "
                    f"category {self.category!r}"
                )
        elif not any(sub.key == self.subcategory for sub in category.subcategories):
            raise ValueError(
                f"subcategory {self.subcategory!r} is not valid for category {self.category!r}"
            )
        return self


class ClassificationBatch(BaseModel):
    """The full response for one request: one `Item` per input row."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    items: list[Item]


def batch_json_schema(snapshot: TaxonomySnapshot) -> dict[str, Any]:
    """`ClassificationBatch`'s JSON schema with `category` constrained to `snapshot`'s keys."""
    schema = ClassificationBatch.model_json_schema()
    schema["$defs"]["Item"]["properties"]["category"]["enum"] = [
        cat.key for cat in answerable_categories(snapshot)
    ]
    return schema
