"""Allow retirement balances in net worth entries.

Revision ID: 0023_retirement_balance_category
Revises: 0022_editable_taxonomy
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0023_retirement_balance_category"
down_revision: str | None = "0022_editable_taxonomy"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    # `0001_initial` creates new databases from current metadata. Existing databases need the
    # category check constraint rebuilt to admit the new asset category.
    with op.batch_alter_table("balance_entries") as batch:
        batch.drop_constraint("ck_balance_category", type_="check")
        batch.create_check_constraint(
            "ck_balance_category",
            "category IN ('checking', 'savings', 'investment', 'retirement', 'credit_card')",
        )


def downgrade() -> None:
    bind = op.get_bind()
    has_retirement = bind.scalar(
        sa.text("SELECT EXISTS (SELECT 1 FROM balance_entries WHERE category = 'retirement')")
    )
    if has_retirement:
        raise RuntimeError("cannot remove retirement category while retirement balances exist")
    with op.batch_alter_table("balance_entries") as batch:
        batch.drop_constraint("ck_balance_category", type_="check")
        batch.create_check_constraint(
            "ck_balance_category",
            "category IN ('checking', 'savings', 'investment', 'credit_card')",
        )
