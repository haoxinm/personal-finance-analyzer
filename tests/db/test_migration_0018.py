"""Migration 0018: `users.dashboard_layout` is added to a pre-0018 database and dropped again."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from alembic import command

from personal_finance_analyzer.db.migrate import build_alembic_config

_PREVIOUS = "0016_manual_rows_statement_fixes"


def _columns(db: Path) -> list[str]:
    con = sqlite3.connect(db)
    try:
        return [r[1] for r in con.execute("PRAGMA table_info(users)")]
    finally:
        con.close()


def test_upgrade_adds_column_and_downgrade_removes_it(tmp_path: Path) -> None:
    db = tmp_path / "mig.db"
    cfg = build_alembic_config(f"sqlite:///{db}")
    command.upgrade(cfg, _PREVIOUS)
    con = sqlite3.connect(db)
    try:
        con.execute("ALTER TABLE users DROP COLUMN dashboard_layout")
        con.execute(
            "INSERT INTO users (id, name, is_default, pii_aliases, created_at) VALUES (1, 'a', 1, '[]', 'x')"
        )
        con.commit()
    finally:
        con.close()
    assert "dashboard_layout" not in _columns(db)

    command.upgrade(cfg, "0018_dashboard_layout")
    assert "dashboard_layout" in _columns(db)
    con = sqlite3.connect(db)
    try:
        assert con.execute("SELECT dashboard_layout FROM users WHERE id = 1").fetchone() == (None,)
    finally:
        con.close()

    command.downgrade(cfg, _PREVIOUS)
    assert "dashboard_layout" not in _columns(db)
