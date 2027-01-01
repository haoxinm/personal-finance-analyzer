"""Migration 0023: retirement-category support for balance entries."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from alembic import command

from personal_finance_analyzer.db.migrate import build_alembic_config


def test_upgrade_keeps_existing_balances_and_allows_retirement(tmp_path: Path) -> None:
    db = tmp_path / "retirement.db"
    url = f"sqlite:///{db}"
    config = build_alembic_config(url)
    command.upgrade(config, "0022_editable_taxonomy")
    con = sqlite3.connect(db)
    try:
        con.execute(
            "INSERT INTO users (name, is_default, pii_aliases, created_at) VALUES ('Test', 1, '[]', 'now')"
        )
        user_id = con.execute("SELECT id FROM users ORDER BY id LIMIT 1").fetchone()[0]
        con.execute(
            "INSERT INTO balance_entries (user_id, category, account_name, year, month, "
            "balance_minor, currency, created_at, updated_at) "
            "VALUES (?, 'checking', 'Everyday', 2025, 1, 100, 'USD', 'now', 'now')",
            (user_id,),
        )
        con.commit()
    finally:
        con.close()

    command.upgrade(config, "head")
    con = sqlite3.connect(db)
    try:
        con.execute(
            "INSERT INTO balance_entries (user_id, category, account_name, year, month, "
            "balance_minor, currency, created_at, updated_at) "
            "VALUES (?, 'retirement', 'Plan', 2025, 1, 500, 'USD', 'now', 'now')",
            (user_id,),
        )
        assert con.execute("SELECT count(*) FROM balance_entries").fetchone()[0] == 2
    finally:
        con.close()


def test_downgrade_refuses_to_drop_category_with_saved_balances(tmp_path: Path) -> None:
    db = tmp_path / "retirement.db"
    url = f"sqlite:///{db}"
    config = build_alembic_config(url)
    command.upgrade(config, "head")
    con = sqlite3.connect(db)
    try:
        con.execute(
            "INSERT INTO users (name, is_default, pii_aliases, created_at) VALUES ('Test', 1, '[]', 'now')"
        )
        user_id = con.execute("SELECT id FROM users ORDER BY id LIMIT 1").fetchone()[0]
        con.execute(
            "INSERT INTO balance_entries (user_id, category, account_name, year, month, "
            "balance_minor, currency, created_at, updated_at) "
            "VALUES (?, 'retirement', 'Plan', 2025, 1, 500, 'USD', 'now', 'now')",
            (user_id,),
        )
        con.commit()
    finally:
        con.close()
    with pytest.raises(RuntimeError, match="retirement balances exist"):
        command.downgrade(config, "0022_editable_taxonomy")
