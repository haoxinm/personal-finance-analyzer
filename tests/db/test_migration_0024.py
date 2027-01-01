"""Migration 0024 preserves archives whose child history is unknown."""

from pathlib import Path

from alembic import command
from sqlalchemy import inspect
from sqlalchemy.orm import Session

from personal_finance_analyzer.classify import taxonomy
from personal_finance_analyzer.classify import taxonomy_admin as admin
from personal_finance_analyzer.db.migrate import build_alembic_config
from personal_finance_analyzer.db.models import Subcategory
from personal_finance_analyzer.db.session import make_engine_for_path


def test_existing_archived_children_can_be_restored_manually(tmp_path: Path) -> None:
    path = tmp_path / "legacy-archive.db"
    config = build_alembic_config(f"sqlite:///{path}")
    engine = make_engine_for_path(path)
    command.upgrade(config, "head")
    with Session(engine) as session:
        taxonomy.sync_taxonomy(session)
        session.commit()
    command.downgrade(config, "0023_retirement_balance_category")
    with engine.begin() as conn:
        columns = inspect(conn).get_columns("subcategories")
        assert "status_before_category_archive" not in {column["name"] for column in columns}
        conn.exec_driver_sql("UPDATE categories SET status = 'archived' WHERE key = 'cash'")
        conn.exec_driver_sql(
            "UPDATE subcategories SET status = 'archived' "
            "WHERE category_id = (SELECT id FROM categories WHERE key = 'cash')"
        )
        child_id = conn.exec_driver_sql(
            "SELECT s.id FROM subcategories AS s JOIN categories AS c ON c.id = s.category_id "
            "WHERE c.key = 'cash' AND s.key = 'cash_advance'"
        ).scalar_one()

    command.upgrade(config, "head")
    with Session(engine) as session:
        assert admin.restore_category(session, "cash").status == "active"
        child = session.get(Subcategory, child_id)
        assert child is not None and child.status == "archived"
        assert child.status_before_category_archive is None
        assert admin.restore_subcategory(session, child_id).status == "active"
    engine.dispose()
