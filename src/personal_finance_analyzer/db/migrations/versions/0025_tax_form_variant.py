"""Keep the return variant independent of its editable tax items."""

import sqlalchemy as sa
from alembic import op

revision = "0025_tax_form_variant"
down_revision = "0024_taxonomy_archive_history"
branch_labels = None
depends_on = None


def _has_variant() -> bool:
    return any(
        column["name"] == "form_variant"
        for column in sa.inspect(op.get_bind()).get_columns("tax_forms")
    )


def upgrade() -> None:
    # Initial migration creates tables from current metadata on new installations.
    if not _has_variant():
        op.add_column("tax_forms", sa.Column("form_variant", sa.String(), nullable=True))


def downgrade() -> None:
    if _has_variant():
        op.drop_column("tax_forms", "form_variant")
