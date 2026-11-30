"""Migration 0021: `category_corrections` is created on a pre-0021 database, idempotently."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from alembic import command

from personal_finance_analyzer.db.migrate import build_alembic_config

_PREVIOUS = "0019_template_display_names"


def _tables(db: Path) -> set[str]:
    con = sqlite3.connect(db)
    try:
        return {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    finally:
        con.close()


def _columns(db: Path) -> list[str]:
    con = sqlite3.connect(db)
    try:
        return [r[1] for r in con.execute("PRAGMA table_info(category_corrections)")]
    finally:
        con.close()


def test_upgrade_creates_the_table_and_downgrade_drops_it(tmp_path: Path) -> None:
    db = tmp_path / "mig.db"
    cfg = build_alembic_config(f"sqlite:///{db}")
    command.upgrade(cfg, _PREVIOUS)
    con = sqlite3.connect(db)
    try:  # `0001_initial` builds the schema from today's models: look like an existing install
        con.execute("DROP TABLE category_corrections")
        con.commit()
    finally:
        con.close()
    assert "category_corrections" not in _tables(db)

    command.upgrade(cfg, "0021_learned_corrections")
    assert _columns(db) == [
        "id",
        "transaction_id",
        "merchant_key",
        "user_id",
        "category_id",
        "subcategory_id",
        "prior_classified_by",
        "created_at",
    ]
    con = sqlite3.connect(db)
    try:
        indexes = {r[1] for r in con.execute("PRAGMA index_list(category_corrections)")}
    finally:
        con.close()
    assert "ix_category_corrections_merchant" in indexes

    command.downgrade(cfg, _PREVIOUS)
    assert "category_corrections" not in _tables(db)


def test_upgrade_is_idempotent_when_the_table_exists(tmp_path: Path) -> None:
    db = tmp_path / "mig.db"
    cfg = build_alembic_config(f"sqlite:///{db}")
    command.upgrade(cfg, _PREVIOUS)
    assert "category_corrections" in _tables(db)  # already there from 0001's create_all
    command.upgrade(cfg, "head")
    assert "category_corrections" in _tables(db)


def test_transaction_id_is_unique(tmp_path: Path) -> None:
    db = tmp_path / "mig.db"
    command.upgrade(build_alembic_config(f"sqlite:///{db}"), "head")
    con = sqlite3.connect(db)
    try:
        sql = con.execute(
            "SELECT sql FROM sqlite_master WHERE name = 'category_corrections'"
        ).fetchone()[0]
    finally:
        con.close()
    assert "UNIQUE (transaction_id)" in sql
    assert "ON DELETE CASCADE" in sql
