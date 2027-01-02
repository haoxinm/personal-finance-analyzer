"""Older tax returns retain their existing identity after the variant column is added."""

from pathlib import Path

from alembic import command
from sqlalchemy import inspect
from sqlalchemy.orm import Session

from personal_finance_analyzer.db.migrate import build_alembic_config
from personal_finance_analyzer.db.models import TaxForm
from personal_finance_analyzer.db.session import make_engine_for_path
from tests.analytics.tax_seed import add_form, make_user


def test_legacy_return_survives_variant_migration(tmp_path: Path) -> None:
    path = tmp_path / "legacy.db"
    config = build_alembic_config(f"sqlite:///{path}")
    engine = make_engine_for_path(path)
    command.upgrade(config, "head")
    with Session(engine) as session:
        form = add_form(session, make_user(session, "Test"), 2023, "1040")
        form_id, fingerprint = form.id, form.fingerprint
        session.commit()
    command.downgrade(config, "0024_taxonomy_archive_history")
    assert "form_variant" not in {c["name"] for c in inspect(engine).get_columns("tax_forms")}
    command.upgrade(config, "head")
    with Session(engine) as session:
        existing = session.get(TaxForm, form_id)
        assert existing is not None and existing.form_variant is None
        assert existing.form_type == "1040" and existing.fingerprint == fingerprint
    engine.dispose()
