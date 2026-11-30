"""Issuers learn distinctive identifiers from manual corrections

Revision ID: 0020_issuer_learned_terms
Revises: 0019_template_display_names
Create Date: 2026-11-30 12:00:00

`issuers.learned_terms`: JSON list of identifiers (web domain, phone number) lifted from
statements the user assigned to the issuer by hand, so the next statement of that bank is
detected. Guarded `ADD COLUMN` (a fresh database already has it; `0001_initial` builds the schema
from the current models).
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0020_issuer_learned_terms"
down_revision: str | None = "0019_template_display_names"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def _has_column() -> bool:
    return any(
        c["name"] == "learned_terms" for c in sa.inspect(op.get_bind()).get_columns("issuers")
    )


def upgrade() -> None:
    if not _has_column():
        op.add_column(
            "issuers",
            sa.Column("learned_terms", sa.Text(), nullable=False, server_default="[]"),
        )


def downgrade() -> None:
    if _has_column():
        op.drop_column("issuers", "learned_terms")
