"""Migration 0017: `statements.attention_dismissed`."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from alembic import command

from personal_finance_analyzer.db.migrate import build_alembic_config

_PREVIOUS = "0016_manual_rows_statement_fixes"


def _columns(db: Path) -> list[str]:
    con = sqlite3.connect(db)
    try:
        return [r[1] for r in con.execute("PRAGMA table_info(statements)")]
    finally:
        con.close()


def test_upgrade_adds_the_column_and_downgrade_drops_it(tmp_path: Path) -> None:
    db = tmp_path / "mig.db"
    cfg = build_alembic_config(f"sqlite:///{db}")
    command.upgrade(cfg, _PREVIOUS)
    con = sqlite3.connect(db)
    con.execute("ALTER TABLE statements DROP COLUMN attention_dismissed")
    con.commit()
    con.close()
    assert "attention_dismissed" not in _columns(db)
    command.upgrade(cfg, "head")
    assert "attention_dismissed" in _columns(db)
    command.upgrade(cfg, "head")  # idempotent
    command.downgrade(cfg, _PREVIOUS)
    assert "attention_dismissed" not in _columns(db)
