"""Lazy gateway to the §3.12a service interfaces (`ingest/pipeline.py`, P2-A; `classify/cascade.py`,
P2-B).

P2-A, P2-B and P2-C are built in parallel from the same frozen brief (§3.12a): each names the exact
functions and dataclasses the others will call. Because the three land in separate branches, this
module never imports `personal_finance_analyzer.ingest.pipeline` or `personal_finance_analyzer.classify.cascade` at
module scope — doing so would make every route module, and therefore the whole test suite,
depend on modules that do not exist yet in this branch. Instead, each wrapper below resolves the
real function by name, via `importlib`, the first time it is actually called.

Production code (routers, the job runner, the CLI) calls the module-level functions in this file
directly. Tests replace them with fakes via `monkeypatch.setattr(gateway, "propose_import", fake)`
(etc.), exactly as the P2-C plan section directs ("Route tests use fakes of the §3.12a
interfaces"). Once all three work packages are merged, these wrappers transparently delegate to
the real implementations — no call site elsewhere in `api/` or `jobs/` needs to change.

The dataclasses below are local, structural copies of the frozen shapes in §3.12a: attribute
access is all this codebase needs, so nothing here depends on `pipeline.py`'s or `cascade.py`'s
classes being importable, either.
"""

from __future__ import annotations

import importlib
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from sqlalchemy.orm import Session

from personal_finance_analyzer.config import ClassifyConfig, LLMConfig
from personal_finance_analyzer.core.tax_types import TaxFallbackExtractor
from personal_finance_analyzer.core.types import Kind
from personal_finance_analyzer.ingest.transaction_csv import AmountDirection


@dataclass(frozen=True)
class ImportProposal:
    """Mirrors `ingest.pipeline.ImportProposal` (§3.12a)."""

    statement_id: int
    status: str  # 'awaiting_extractor' | 'no_text_layer' | 'error' | 'duplicate'
    issuer_id: int | None
    parser_id: str | None
    layout_spec_id: int | None
    detect_score: float | None
    confident: bool
    remembered: bool = False


@dataclass(frozen=True)
class ExtractorCandidate:
    """Mirrors `ingest.pipeline.ExtractorCandidate`."""

    kind: str  # 'parser' | 'spec' | 'llm'
    parser_id: str | None
    layout_spec_id: int | None
    label: str
    score: float | None
    recorded: bool
    remembered: bool


@dataclass(frozen=True)
class ImportResult:
    """Mirrors `ingest.pipeline.ImportResult` (§3.12a)."""

    statement_id: int
    inserted: int
    skipped_duplicates: int
    transaction_ids: tuple[int, ...]
    reconciliation_delta_minor: int | None
    layout_drift: bool
    warnings: tuple[str, ...]
    restored_edits: int = 0
    unmatched_edits: int = 0
    discarded_edits: int = 0
    parsed_count: int = 0
    previous_txn_count: int | None = None
    remembered: bool = False
    absorbed_manual: int = 0


@dataclass(frozen=True)
class CsvImportResult:
    statement_id: int
    account_id: int
    inserted: int
    skipped_duplicates: int
    parsed_count: int
    duplicate: bool
    transaction_ids: tuple[int, ...]


@dataclass(frozen=True)
class ClassifyResult:
    """Mirrors `classify.cascade.ClassifyResult` (§3.12a)."""

    group_id: str
    classified: int
    needs_review: int
    llm_requests: int
    cost_usd: float


@dataclass(frozen=True)
class TaxImportResult:
    """Mirrors `ingest.tax.pipeline.TaxImportResult`."""

    document_id: int
    status: str  # 'parsed' | 'duplicate' | 'error' | 'unsupported'
    tax_year: int | None
    form_types: tuple[str, ...]
    inserted_forms: int
    skipped_duplicate_forms: int
    income_item_count: int
    tax_item_count: int
    warnings: tuple[str, ...]
    error: str | None
    skipped_from: tuple[tuple[int, str, str], ...] = ()
    llm_used: bool = False
    llm_form_count: int = 0


def _resolve(module_path: str, attr: str) -> Callable[..., Any]:
    """Import `module_path` and return its `attr`, raising the same errors an ordinary
    `from module import attr` would once the module exists.

    Raises:
        ModuleNotFoundError: `module_path` does not exist (its owning work package has not been
            merged into this branch yet).
        AttributeError: the module exists but does not define `attr`.
    """
    module = importlib.import_module(module_path)
    return cast(Callable[..., Any], getattr(module, attr))


# ---------------------------------------------------------------------------
# ingest/pipeline.py (P2-A)
# ---------------------------------------------------------------------------


def propose_import(
    session: Session,
    pdf_path: Path,
    *,
    user_id: int,
    original_name: str,
    in_place: str | None = None,
) -> ImportProposal:
    """Phase 1 of A22: extract text, match the issuer, propose an extractor. Commits the
    `statements` row; never parses transactions. ``in_place`` (folder imports): the path of a
    file the user put in the documents folder, kept where it is.

    Raises:
        ModuleNotFoundError: `ingest/pipeline.py` (P2-A) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "propose_import")
    if in_place is None:
        return cast(
            ImportProposal, fn(session, pdf_path, user_id=user_id, original_name=original_name)
        )
    return cast(
        ImportProposal,
        fn(session, pdf_path, user_id=user_id, original_name=original_name, in_place=in_place),
    )


def import_transaction_csv(
    session: Session,
    data: bytes,
    *,
    original_name: str,
    user_id: int,
    account_id: int | None,
    amount_direction: AmountDirection | None,
) -> CsvImportResult:
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "import_transaction_csv")
    return cast(
        CsvImportResult,
        fn(
            session,
            data,
            original_name=original_name,
            user_id=user_id,
            account_id=account_id,
            amount_direction=amount_direction,
        ),
    )


def confirm_import(
    session: Session,
    statement_id: int,
    *,
    issuer_id: int,
    parser_id: str | None,
    layout_spec_id: int | None,
    remember: bool,
    pages: Sequence[int] | None = None,
    keep_in_place: bool = False,
) -> ImportResult:
    """Phase 2 of A22: parse and persist. Commits the statement and its transactions atomically.
    ``keep_in_place`` (folder imports): the PDF stays where the user put it.

    Raises:
        ModuleNotFoundError: `ingest/pipeline.py` (P2-A) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "confirm_import")
    extra: dict[str, Any] = {"keep_in_place": True} if keep_in_place else {}
    return cast(
        ImportResult,
        fn(
            session,
            statement_id,
            issuer_id=issuer_id,
            parser_id=parser_id,
            layout_spec_id=layout_spec_id,
            remember=remember,
            pages=pages,
            **extra,
        ),
    )


def reparse(
    session: Session,
    statement_id: int,
    *,
    parser_id: str | None,
    layout_spec_id: int | None,
    pages: Sequence[int] | None = None,
    discard_edits: bool = False,
    allow_empty: bool = False,
    flip_sign: bool | None = None,
    learning: ClassifyConfig | None = None,
) -> ImportResult:
    """Re-run extraction with a different extractor, rebuilding the statement's rows. A result
    with no transactions replaces a statement that has some only with ``allow_empty``.
    ``flip_sign`` (None = keep the statement's setting) negates every parsed amount.

    Raises:
        ModuleNotFoundError: `ingest/pipeline.py` (P2-A) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "reparse")
    extra: dict[str, Any] = {"allow_empty": True} if allow_empty else {}
    if flip_sign is not None:
        extra["flip_sign"] = flip_sign
    if learning is not None:
        extra["learning"] = learning
    return cast(
        ImportResult,
        fn(
            session,
            statement_id,
            parser_id=parser_id,
            layout_spec_id=layout_spec_id,
            pages=pages,
            discard_edits=discard_edits,
            **extra,
        ),
    )


def extractor_exists(
    session: Session, *, parser_id: str | None, layout_spec_id: int | None
) -> bool:
    """Whether the named extractor (parser id or layout spec) can be resolved."""
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "extractor_exists")
    return cast(bool, fn(session, parser_id=parser_id, layout_spec_id=layout_spec_id))


def repropose(session: Session, statement_id: int) -> ImportProposal:
    """Re-run issuer matching and extractor scoring for a not-yet-parsed statement. Does not
    commit. Raises `PfaError` when it is parsed or its PDF is unavailable."""
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "repropose")
    return cast(ImportProposal, fn(session, statement_id))


def learn_issuer_correction(session: Session, statement_id: int, issuer_id: int) -> bool:
    """Teach ``issuer_id`` the identifiers of a statement the user moved to it by hand. Does not
    commit."""
    fn = _resolve(
        "personal_finance_analyzer.ingest.pipeline", "learn_issuer_correction_for_statement"
    )
    return cast(bool, fn(session, statement_id, issuer_id))


def extractor_candidates(session: Session, statement_id: int) -> list[ExtractorCandidate]:
    """Every extractor the statement could be re-imported with, scored on its saved pages."""
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "extractor_candidates")
    return cast(list[ExtractorCandidate], fn(session, statement_id))


def resolve_account_for_move(
    session: Session, statement_id: int, *, user_id: int, issuer_id: int | None = None
) -> Any:
    """The account of ``user_id`` matching the statement's account (under ``issuer_id`` when the
    bank changes), created when missing (flushes, does not commit). Returns the `Account` row."""
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "resolve_account_for_move")
    return fn(session, statement_id, user_id=user_id, issuer_id=issuer_id)


def add_manual_transaction(
    session: Session,
    statement_id: int,
    *,
    posted_date: Any,
    description: str,
    amount_minor: int,
    kind: Kind | None,
    notes: str | None,
) -> int:
    """Insert a hand-added row on an imported statement; returns its id (flushes, no commit)."""
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "add_manual_transaction")
    return cast(
        int,
        fn(
            session,
            statement_id,
            posted_date=posted_date,
            description=description,
            amount_minor=amount_minor,
            kind=kind,
            notes=notes,
        ),
    )


def reassign(
    session: Session,
    statement_id: int,
    *,
    user_id: int,
    account_id: int,
    learning: ClassifyConfig | None = None,
) -> tuple[int, int]:
    """Reassign a statement's user/account, recomputing `dedupe_hash` for its rows (§3.5).
    Returns `(rows_moved, duplicates_deleted)`.

    Raises:
        ModuleNotFoundError: `ingest/pipeline.py` (P2-A) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.ingest.pipeline", "reassign")
    extra: dict[str, Any] = {} if learning is None else {"learning": learning}
    return cast(
        tuple[int, int],
        fn(session, statement_id, user_id=user_id, account_id=account_id, **extra),
    )


# ---------------------------------------------------------------------------
# classify/cascade.py (P2-B)
# ---------------------------------------------------------------------------


def classify_transactions(
    session_factory: Callable[[], Session],
    transaction_ids: Sequence[int],
    *,
    cfg: LLMConfig,
    group_id: str,
    progress_cb: Callable[[int, int, float], None],
    learning: ClassifyConfig | None = None,
) -> ClassifyResult:
    """Run the classification cascade over `transaction_ids`, committing per batch.

    Raises:
        ModuleNotFoundError: `classify/cascade.py` (P2-B) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.classify.cascade", "classify_transactions")
    return cast(
        ClassifyResult,
        fn(
            session_factory,
            transaction_ids,
            cfg=cfg,
            group_id=group_id,
            progress_cb=progress_cb,
            learning=learning,
        ),
    )


def classify_deterministic(
    session: Session,
    transaction_ids: Sequence[int],
    *,
    confidence_threshold: float,
    learning: ClassifyConfig | None = None,
) -> list[int]:
    """Run the deterministic cascade (no LLM, no cache writes) over the rows; does not commit."""
    fn = _resolve("personal_finance_analyzer.classify.cascade", "classify_deterministic")
    return cast(
        list[int],
        fn(
            session,
            transaction_ids,
            confidence_threshold=confidence_threshold,
            learning=learning,
        ),
    )


def preview_egress(
    session: Session, transaction_ids: Sequence[int], *, learning: ClassifyConfig | None = None
) -> str:
    """The exact CSV the next classify run would send (A5). No network call.

    Raises:
        ModuleNotFoundError: `classify/cascade.py` (P2-B) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.classify.cascade", "preview_egress")
    return cast(str, fn(session, transaction_ids, learning=learning))


def apply_user_correction(
    session: Session,
    transaction_id: int,
    *,
    category_key: str,
    subcategory_key: str,
    kind: Kind | None,
    create_rule: bool,
    learning: ClassifyConfig | None = None,
) -> None:
    """Record a user correction (I6: wins forever), optionally creating a `rules` row. Without a
    rule it is also recorded as evidence for learned categories (`[classify]` settings).

    Raises:
        ModuleNotFoundError: `classify/cascade.py` (P2-B) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.classify.cascade", "apply_user_correction")
    fn(
        session,
        transaction_id,
        category_key=category_key,
        subcategory_key=subcategory_key,
        kind=kind,
        create_rule=create_rule,
        learning=learning,
    )


def list_learned(
    session: Session, *, learning: ClassifyConfig | None = None, include_pending: bool = False
) -> list[Any]:
    """The merchants learned from the user's corrections (`classify.learning.list_learned`)."""
    fn = _resolve("personal_finance_analyzer.classify.learning", "list_learned")
    return cast(list[Any], fn(session, learning=learning, include_pending=include_pending))


def forget_learned_merchant(session: Session, merchant_key: str) -> int:
    """Forget everything learned about one merchant (does not commit); the events removed."""
    fn = _resolve("personal_finance_analyzer.classify.learning", "forget_merchant")
    return cast(int, fn(session, merchant_key))


def promote_learned(
    session: Session, merchant_key: str, *, learning: ClassifyConfig | None = None
) -> tuple[Any, int]:
    """Turn a learned merchant into the user's exact rule; `(rule, existing matches)`. Does not
    commit.

    Raises:
        ConfigError: nothing is learned about the merchant."""
    fn = _resolve("personal_finance_analyzer.classify.cascade", "promote_learned")
    return cast(tuple[Any, int], fn(session, merchant_key, learning=learning))


def apply_kind_edit(
    session: Session, txn: Any, kind: Kind, *, learning: ClassifyConfig | None = None
) -> None:
    """Apply a kind-only edit to `txn` and re-file its category to match (does not commit)."""
    fn = _resolve("personal_finance_analyzer.classify.cascade", "apply_kind_edit")
    fn(session, txn, kind, learning=learning)


def advance_remembered_spec(session: Session, spec: Any) -> None:
    """Point the issuer's remembered spec at ``spec`` when it is a newer approved revision of it
    (does not commit)."""
    fn = _resolve("personal_finance_analyzer.ingest.layout_spec", "advance_remembered_spec")
    fn(session, spec)


def approve_subcategory(session: Session, subcategory_id: int) -> None:
    """Approve a pending dynamic subcategory (A14).

    Raises:
        ModuleNotFoundError: `classify/cascade.py` (P2-B) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.classify.cascade", "approve_subcategory")
    fn(session, subcategory_id)


def merge_subcategory(session: Session, subcategory_id: int, *, into_id: int) -> None:
    """Merge a pending subcategory into another, atomically rewriting affected rows (A14).

    Raises:
        ModuleNotFoundError: `classify/cascade.py` (P2-B) is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.classify.cascade", "merge_subcategory")
    fn(session, subcategory_id, into_id=into_id)


# --- Taxonomy edits (classify/taxonomy_admin.py) --------------------------------------------------

_ADMIN = "personal_finance_analyzer.classify.taxonomy_admin"


def create_category(session: Session, name: str, subcategory_names: list[str] | None = None) -> Any:
    """Add a user category (does not commit)."""
    return _resolve(_ADMIN, "create_category")(session, name, subcategory_names)


def update_category(
    session: Session, category_key: str, *, name: str | None = None, key: str | None = None
) -> Any:
    """Rename a category (does not commit)."""
    return _resolve(_ADMIN, "update_category")(session, category_key, name=name, key=key)


def reorder_categories(session: Session, keys: list[str]) -> Any:
    """Set the category display order (does not commit)."""
    return _resolve(_ADMIN, "reorder_categories")(session, keys)


def category_impact(session: Session, category_key: str) -> Any:
    """Usage counts per subcategory of a category."""
    return _resolve(_ADMIN, "category_impact")(session, category_key)


def archive_category(
    session: Session,
    category_key: str,
    *,
    reassign_category: str | None = None,
    reassign_subcategory: str | None = None,
) -> Any:
    """Archive a category, reassigning its data when given a target (does not commit)."""
    return _resolve(_ADMIN, "archive_category")(
        session,
        category_key,
        reassign_category=reassign_category,
        reassign_subcategory=reassign_subcategory,
    )


def restore_category(session: Session, category_key: str) -> Any:
    return _resolve(_ADMIN, "restore_category")(session, category_key)


def delete_custom_category(session: Session, category_key: str) -> None:
    _resolve(_ADMIN, "delete_custom_category")(session, category_key)


def merge_category(session: Session, category_key: str, into_key: str) -> Any:
    """Merge one category into another (does not commit)."""
    return _resolve(_ADMIN, "merge_category")(session, category_key, into_key)


def create_subcategory(session: Session, category_key: str, name: str) -> Any:
    """Add a user subcategory (does not commit)."""
    return _resolve(_ADMIN, "create_subcategory")(session, category_key, name)


def update_subcategory(
    session: Session,
    subcategory_id: int,
    *,
    name: str | None = None,
    category_key: str | None = None,
    key: str | None = None,
) -> Any:
    """Rename and/or move a subcategory (does not commit)."""
    return _resolve(_ADMIN, "update_subcategory")(
        session, subcategory_id, name=name, category_key=category_key, key=key
    )


def archive_subcategory(
    session: Session, subcategory_id: int, *, reassign_to_id: int | None = None
) -> Any:
    """Archive a subcategory, reassigning its data when given a target (does not commit)."""
    return _resolve(_ADMIN, "archive_subcategory")(
        session, subcategory_id, reassign_to_id=reassign_to_id
    )


def restore_subcategory(session: Session, subcategory_id: int) -> Any:
    return _resolve(_ADMIN, "restore_subcategory")(session, subcategory_id)


def delete_custom_subcategory(session: Session, subcategory_id: int) -> None:
    _resolve(_ADMIN, "delete_custom_subcategory")(session, subcategory_id)


# ---------------------------------------------------------------------------
# ingest/tax/pipeline.py (income & tax analysis)
# ---------------------------------------------------------------------------


def import_tax_document(
    session: Session,
    pdf_path: Path,
    *,
    user_id: int,
    original_name: str,
    tax_year: int | None = None,
    fallback: TaxFallbackExtractor | None = None,
    in_place: str | None = None,
) -> TaxImportResult:
    """Import one W-2 / 1099 / 1040 PDF in a single step. Commits. `fallback` is the opt-in LLM
    fallback from `api.services.tax_llm.build_tax_fallback` (`None` = deterministic only).
    ``in_place`` (folder imports): the path of a file the user put in the documents folder, kept
    where it is.

    Raises:
        ModuleNotFoundError: `ingest/tax/pipeline.py` is not present in this build.
    """
    fn = _resolve("personal_finance_analyzer.ingest.tax.pipeline", "import_tax_document")
    extra: dict[str, Any] = {"in_place": in_place} if in_place is not None else {}
    return cast(
        TaxImportResult,
        fn(
            session,
            pdf_path,
            user_id=user_id,
            original_name=original_name,
            tax_year=tax_year,
            fallback=fallback,
            **extra,
        ),
    )
