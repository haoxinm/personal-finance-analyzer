"""Per-user Overview dashboard layout

Revision ID: 0018_dashboard_layout
Revises: 0016_manual_rows_statement_fixes
Create Date: 2026-11-29 12:00:00

`users.dashboard_layout`: nullable JSON text holding the user's saved Overview panel layout
(NULL = the built-in default). A plain `ADD COLUMN`, guarded because a fresh database already has
the column (`0001_initial` builds the schema from the current models). Downgrade uses native
`DROP COLUMN` (SQLite >= 3.35).
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0018_dashboard_layout"
# NOTE: 0017 is being added on another branch; the chain is re-pointed at merge time.
down_revision: str | None = "0016_manual_rows_statement_fixes"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def _has_column() -> bool:
    return any(
        c["name"] == "dashboard_layout" for c in sa.inspect(op.get_bind()).get_columns("users")
    )


def upgrade() -> None:
    if not _has_column():
        op.add_column("users", sa.Column("dashboard_layout", sa.Text(), nullable=True))


def downgrade() -> None:
    if _has_column():
        op.drop_column("users", "dashboard_layout")
