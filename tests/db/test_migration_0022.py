"""Migration 0022: editable taxonomy columns and their backfill."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from alembic import command

from personal_finance_analyzer.db.migrate import build_alembic_config

_PREVIOUS = "0021_learned_corrections"
_CATEGORY_COLUMNS = ("status", "origin", "protected", "dynamic_subcategories")
_SUB_COLUMNS = ("origin", "protected", "sort_order")


def _columns(db: Path, table: str) -> list[str]:
    con = sqlite3.connect(db)
    try:
        return [r[1] for r in con.execute(f"PRAGMA table_info({table})")]
    finally:
        con.close()


def _legacy_database(tmp_path: Path) -> tuple[str, Path]:
    """A database as 0021 left it: taxonomy rows present, the new columns dropped again."""
    db = tmp_path / "mig.db"
    url = f"sqlite:///{db}"
    command.upgrade(build_alembic_config(url), _PREVIOUS)
    con = sqlite3.connect(db)
    try:
        for column in _CATEGORY_COLUMNS:
            con.execute(f"ALTER TABLE categories DROP COLUMN {column}")
        for column in _SUB_COLUMNS:
            con.execute(f"ALTER TABLE subcategories DROP COLUMN {column}")
        con.execute(
            "INSERT INTO categories (id, key, label, sort_order) VALUES (1, 'others', 'Others', 0)"
        )
        con.execute(
            "INSERT INTO categories (id, key, label, sort_order) VALUES (2, 'online_shopping', 'Shop', 1)"
        )
        con.execute(
            "INSERT INTO categories (id, key, label, sort_order) VALUES (3, 'travel', 'Travel', 2)"
        )
        for sub_id, cat_id, key in (
            (1, 1, "uncategorized"),
            (2, 1, "payments_transfers"),
            (3, 1, "medical"),
            (4, 3, "uncategorized"),
        ):
            con.execute(
                "INSERT INTO subcategories (id, category_id, key, label, is_dynamic, status) "
                f"VALUES ({sub_id}, {cat_id}, '{key}', '{key}', 0, 'active')"
            )
        con.commit()
    finally:
        con.close()
    return url, db


def test_upgrade_adds_columns_and_backfills_flags(tmp_path: Path) -> None:
    url, db = _legacy_database(tmp_path)
    command.upgrade(build_alembic_config(url), "head")

    assert {*_CATEGORY_COLUMNS, "merged_into"} <= set(_columns(db, "categories"))
    assert set(_SUB_COLUMNS) <= set(_columns(db, "subcategories"))
    con = sqlite3.connect(db)
    try:
        cats = con.execute(
            "SELECT key, status, origin, protected, dynamic_subcategories FROM categories ORDER BY id"
        ).fetchall()
        assert cats == [
            ("others", "active", "seed", 1, 0),
            ("online_shopping", "active", "seed", 1, 1),
            ("travel", "active", "seed", 0, 0),
        ]
        subs = con.execute(
            "SELECT id, protected, origin, sort_order FROM subcategories ORDER BY id"
        ).fetchall()
        # only others/uncategorized and others/payments_transfers are protected; order follows id
        assert subs == [(1, 1, "seed", 1), (2, 1, "seed", 2), (3, 0, "seed", 3), (4, 0, "seed", 4)]
    finally:
        con.close()


def test_upgrade_is_idempotent_and_downgrade_drops_the_new_columns(tmp_path: Path) -> None:
    url, db = _legacy_database(tmp_path)
    config = build_alembic_config(url)
    command.upgrade(config, "head")
    command.downgrade(config, _PREVIOUS)
    for column in _CATEGORY_COLUMNS:
        assert column not in _columns(db, "categories")
    for column in _SUB_COLUMNS:
        assert column not in _columns(db, "subcategories")
    command.upgrade(config, "head")
    command.upgrade(config, "head")
    assert "protected" in _columns(db, "categories")


def test_a_fresh_database_already_has_the_columns(tmp_path: Path) -> None:
    db = tmp_path / "fresh.db"
    command.upgrade(build_alembic_config(f"sqlite:///{db}"), "head")
    assert set(_CATEGORY_COLUMNS) <= set(_columns(db, "categories"))
    assert set(_SUB_COLUMNS) <= set(_columns(db, "subcategories"))


def test_down_then_up_rederives_merged_category_status(tmp_path: Path) -> None:
    url, db = _legacy_database(tmp_path)
    config = build_alembic_config(url)
    command.upgrade(config, "head")
    con = sqlite3.connect(db)
    try:
        con.execute("UPDATE categories SET status = 'merged', merged_into = 1 WHERE id = 3")
        con.commit()
    finally:
        con.close()
    command.downgrade(config, _PREVIOUS)
    command.upgrade(config, "head")
    con = sqlite3.connect(db)
    try:
        rows = dict(con.execute("SELECT key, status FROM categories").fetchall())
    finally:
        con.close()
    assert rows == {"others": "active", "online_shopping": "active", "travel": "merged"}
