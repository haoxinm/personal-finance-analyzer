"""template_names: a user's own display name for an extractor template

Revision ID: 0019_template_display_names
Revises: 0016_manual_rows_statement_fixes
Create Date: 2026-11-29 12:00:00

`template_names (parser_id PRIMARY KEY, display_name, updated_at)`. The stable, issuer-free
template id (``layout_e_credit``, a layout spec's ``parser_id``, ...) never changes; this table
only holds what the UI shows instead. Local only (I1b). Created from the model's own `Table`
object and idempotent, like `0013`, because `0001_initial` runs `create_all` from the current
models.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from personal_finance_analyzer.db.models import Base

# revision identifiers, used by Alembic.
revision: str = "0019_template_display_names"
down_revision: str | None = "0016_manual_rows_statement_fixes"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None

_TABLES = [Base.metadata.tables["template_names"]]


def upgrade() -> None:
    bind = op.get_bind()
    existing = set(sa.inspect(bind).get_table_names())
    Base.metadata.create_all(bind=bind, tables=[t for t in _TABLES if t.name not in existing])


def downgrade() -> None:
    bind = op.get_bind()
    existing = set(sa.inspect(bind).get_table_names())
    Base.metadata.drop_all(bind=bind, tables=[t for t in reversed(_TABLES) if t.name in existing])
