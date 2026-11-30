"""category_corrections: the user's category corrections, the evidence behind learned categories

Revision ID: 0021_learned_corrections
Revises: 0019_template_display_names
Create Date: 2026-11-30 12:00:00

`category_corrections (id, transaction_id UNIQUE -> transactions ON DELETE CASCADE, merchant_key,
user_id, category_id, subcategory_id, prior_classified_by, created_at)`. One row per corrected
transaction; `classify/learning.py` derives the learned merchant -> category mapping from them.
Local only (I1b). Created from the model's own `Table` object and idempotent, like `0013` and
`0019`, because `0001_initial` runs `create_all` from the current models.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from personal_finance_analyzer.db.models import Base

# revision identifiers, used by Alembic.
revision: str = "0021_learned_corrections"
down_revision: str | None = "0019_template_display_names"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None

_TABLES = [Base.metadata.tables["category_corrections"]]


def upgrade() -> None:
    bind = op.get_bind()
    existing = set(sa.inspect(bind).get_table_names())
    Base.metadata.create_all(bind=bind, tables=[t for t in _TABLES if t.name not in existing])


def downgrade() -> None:
    bind = op.get_bind()
    existing = set(sa.inspect(bind).get_table_names())
    Base.metadata.drop_all(bind=bind, tables=[t for t in reversed(_TABLES) if t.name in existing])
