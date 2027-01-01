"""Record which subcategories were archived with their category.

Revision ID: 0024_taxonomy_archive_history
Revises: 0023_retirement_balance_category
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0024_taxonomy_archive_history"
down_revision: str | None = "0023_retirement_balance_category"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def _has_archive_history() -> bool:
    return any(
        col["name"] == "status_before_category_archive"
        for col in sa.inspect(op.get_bind()).get_columns("subcategories")
    )


def upgrade() -> None:
    # The initial migration builds fresh databases from current model metadata.
    if not _has_archive_history():
        op.add_column(
            "subcategories", sa.Column("status_before_category_archive", sa.String(), nullable=True)
        )


def downgrade() -> None:
    if _has_archive_history():
        op.drop_column("subcategories", "status_before_category_archive")
