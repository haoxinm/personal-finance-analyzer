"""`statements.attention_dismissed`

Revision ID: 0017_attention_dismissals
Revises: 0016_manual_rows_statement_fixes
Create Date: 2026-11-29 12:00:00

`statements.attention_dismissed` (nullable): JSON object ``{flag code: fingerprint}`` of the
"needs attention" flags the user dismissed. The fingerprint is the flag's value when dismissed, so
a flag whose value changes shows again. NULL = nothing dismissed.

Plain `ADD COLUMN`, guarded because a fresh database already has the column (`0001_initial`
builds the schema from the current models). Downgrade uses native `DROP COLUMN` (SQLite >= 3.35).
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0017_attention_dismissals"
down_revision: str | None = "0016_manual_rows_statement_fixes"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def _has(table: str, column: str) -> bool:
    return any(c["name"] == column for c in sa.inspect(op.get_bind()).get_columns(table))


def upgrade() -> None:
    if not _has("statements", "attention_dismissed"):
        op.add_column("statements", sa.Column("attention_dismissed", sa.Text(), nullable=True))


def downgrade() -> None:
    if _has("statements", "attention_dismissed"):
        op.execute(sa.text("ALTER TABLE statements DROP COLUMN attention_dismissed"))
