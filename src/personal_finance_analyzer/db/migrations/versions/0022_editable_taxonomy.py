"""Editable taxonomy: status/origin/protected flags on categories and subcategories

Revision ID: 0022_editable_taxonomy
Revises: 0021_learned_corrections
Create Date: 2026-11-30 09:00:00

`categories` gains `status` (active|archived|merged), `merged_into`, `origin` (seed|user),
`protected` and `dynamic_subcategories`; `subcategories` gains `origin`, `protected` and
`sort_order` (its `status` column, unconstrained, gains the value `archived`). The database is now
the source of truth for the taxonomy and `taxonomy.yaml` only seeds missing rows.

Existing rows are backfilled: `others`, `others/uncategorized`, `others/payments_transfers` and
`online_shopping` are protected, `online_shopping` is the dynamic category, and subcategory
`sort_order` follows `id`. Plain guarded `ADD COLUMN`s (a fresh database already has the columns:
`0001_initial` builds the schema from the current models); downgrade uses native `DROP COLUMN`
like `0014`, except `categories.merged_into` (a foreign key SQLite cannot drop), which stays.

Downgrade is lossy: dropping `categories.status` forgets which categories were archived. The
surviving `merged_into` column lets a re-upgrade re-derive `status='merged'` for merged
categories, but archived-without-target categories come back `active`; re-archive them by hand.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

_log = logging.getLogger("alembic.runtime.migration")

# revision identifiers, used by Alembic.
revision: str = "0022_editable_taxonomy"
down_revision: str | None = "0021_learned_corrections"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None

_COLUMNS: tuple[tuple[str, str, str], ...] = (
    ("categories", "status", "TEXT NOT NULL DEFAULT 'active'"),
    ("categories", "merged_into", "INTEGER REFERENCES categories(id)"),
    ("categories", "origin", "TEXT NOT NULL DEFAULT 'seed'"),
    ("categories", "protected", "BOOLEAN NOT NULL DEFAULT 0"),
    ("categories", "dynamic_subcategories", "BOOLEAN NOT NULL DEFAULT 0"),
    ("subcategories", "origin", "TEXT NOT NULL DEFAULT 'seed'"),
    ("subcategories", "protected", "BOOLEAN NOT NULL DEFAULT 0"),
    ("subcategories", "sort_order", "INTEGER NOT NULL DEFAULT 0"),
)


def _has(table: str, column: str) -> bool:
    return any(c["name"] == column for c in sa.inspect(op.get_bind()).get_columns(table))


def upgrade() -> None:
    added_sub_order = not _has("subcategories", "sort_order")
    for table, column, ddl in _COLUMNS:
        if not _has(table, column):
            op.execute(sa.text(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}"))

    # `merged_into` survives a downgrade while `status` does not: re-derive merged categories so
    # a down->up cycle never resurrects them as active.
    op.execute(sa.text("UPDATE categories SET status = 'merged' WHERE merged_into IS NOT NULL"))
    op.execute(
        sa.text("UPDATE categories SET protected = 1 WHERE key IN ('others', 'online_shopping')")
    )
    op.execute(
        sa.text("UPDATE categories SET dynamic_subcategories = 1 WHERE key = 'online_shopping'")
    )
    op.execute(
        sa.text(
            "UPDATE subcategories SET protected = 1 WHERE key IN ('uncategorized', "
            "'payments_transfers') AND category_id IN (SELECT id FROM categories "
            "WHERE key = 'others')"
        )
    )
    if added_sub_order:
        op.execute(sa.text("UPDATE subcategories SET sort_order = id"))


def downgrade() -> None:
    _log.warning(
        "0022 downgrade drops categories.status: archived categories lose that state "
        "(merged ones are re-derived from merged_into on re-upgrade)"
    )
    for table, column, _ddl in reversed(_COLUMNS):
        if column == "merged_into":
            # SQLite refuses to DROP a column that carries a FOREIGN KEY, and a table rebuild
            # could cascade-delete children. The nullable column is harmless; leave it (a later
            # upgrade skips it because it already exists).
            continue
        if _has(table, column):
            op.execute(sa.text(f"ALTER TABLE {table} DROP COLUMN {column}"))
