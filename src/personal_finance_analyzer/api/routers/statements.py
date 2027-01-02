"""`/api/statements` (§3.12, A22 two-phase import).

Upload hardening (A12): a 25 MB cap enforced while streaming (never buffers an oversized file
whole), a `%PDF-` magic-byte check, a `sha256`-derived stored filename (never the user-supplied
name), and a sanitized `original_name` before it is ever echoed back.

Calls into `api/services/gateway.py` for the §3.12a `ingest/pipeline.py` interface (P2-A); never
imports `ingest.pipeline` directly (see that module's docstring).
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
from datetime import date, timedelta
from pathlib import Path
from typing import Annotated, cast, get_args

from fastapi import APIRouter, Form, HTTPException, Query, Response, UploadFile
from sqlalchemy import text
from sqlalchemy.orm import Session

from personal_finance_analyzer.api import schemas
from personal_finance_analyzer.api.deps import (
    JobRunnerDep,
    SessionDep,
    SessionFactoryDep,
    SettingsDep,
)
from personal_finance_analyzer.api.services import crud, gateway, job_tasks, statement_preview
from personal_finance_analyzer.api.services.job_tasks import enqueue_import_then_classify
from personal_finance_analyzer.api.services.uploads import (
    MAX_UPLOAD_BYTES,
    read_pdf_upload,
    sanitize_original_name,
    save_upload,
)
from personal_finance_analyzer.core.errors import PfaError
from personal_finance_analyzer.db.models import Account, Issuer, LayoutSpec, Statement, User
from personal_finance_analyzer.ingest.extract import extract
from personal_finance_analyzer.ingest.pages import load_pages, parse_page_spec, validate_pages
from personal_finance_analyzer.ingest.transaction_csv import AmountDirection, TransactionCsvError

#: Bounds on a rendered page image's width in pixels: thumbnails are ~160-400, the readable page
#: viewer asks for the maximum (a letter page at 1600 px is ~190 dpi, enough to read small print).
MIN_PAGE_IMAGE_WIDTH = 100
MAX_PAGE_IMAGE_WIDTH = 1600

router = APIRouter(tags=["statements"])


def _attention_flags(
    statement: Statement,
    *,
    reconciliation_delta: int | None,
    pdf_missing: bool,
    manual_count: int = 0,
    sign_flip: str | None = None,
) -> dict[str, str]:
    """What a *parsed* statement needs a second look for (empty for any other status), each flag
    with a fingerprint of its value: a dismissal holds only while the fingerprint is unchanged."""
    if statement.status != "parsed":
        return {}
    flags: dict[str, str] = {}
    if statement.parsed_row_count == 0 or (
        statement.parsed_row_count is None and not statement.txn_count
    ):
        # (A statement imported before row counts were recorded and with no rows: whether it
        # found nothing or only duplicates is unknown, but either way it has no transactions.)
        # Someone who typed the rows in by hand is not nagged about it.
        if not manual_count:
            flags["no_transactions"] = ""
    elif statement.parsed_row_count is not None and not statement.txn_count:
        flags["all_duplicates"] = str(statement.parsed_row_count)
    if reconciliation_delta:
        flags["reconciliation_mismatch"] = str(reconciliation_delta)
    if statement.shape_warnings:
        flags["layout_drift"] = hashlib.sha256(statement.shape_warnings.encode()).hexdigest()[:16]
    if pdf_missing:
        flags["pdf_missing"] = ""
    if sign_flip is not None:
        flags["sign_flip"] = sign_flip
    return flags


#: Statuses of a statement that is stuck (never imported); dismissible, keyed by the status.
STUCK_STATUSES = ("error", "unsupported_layout", "awaiting_extractor", "no_text_layer")


def _stuck_fingerprint(statement: Statement) -> str | None:
    """Set for a stuck statement: a hash of its error. A dismissal lapses when the error text
    changes and whenever a new attempt starts (a re-upload, confirm or re-extract clears
    `attention_dismissed`; so does recording a fresh failure), even if it fails the same way."""
    if statement.status not in STUCK_STATUSES:
        return None
    return hashlib.sha256((statement.error_detail or "").encode()).hexdigest()[:16]


def _stuck_dismissed(statement: Statement) -> bool:
    fingerprint = _stuck_fingerprint(statement)
    return (
        fingerprint is not None and _load_dismissed(statement).get(statement.status) == fingerprint
    )


def _sign_flip_fingerprint(found: crud.Reconciliation | None) -> str | None:
    """Set when the parsed total is exactly the negation of the statement's own total (so
    re-importing with signs flipped would reconcile); the fingerprint is the pair of totals, so a
    dismissal lapses if either changes."""
    if (
        found is not None
        and found.delta_minor != 0
        and found.expected_minor != 0
        and found.total_minor == -found.expected_minor
    ):
        return f"{found.total_minor}:{found.expected_minor}"
    return None


def _load_dismissed(statement: Statement) -> dict[str, str]:
    if not statement.attention_dismissed:
        return {}
    try:
        raw = json.loads(statement.attention_dismissed)
    except ValueError:
        return {}
    if not isinstance(raw, dict):
        return {}
    return {str(k): str(v) for k, v in raw.items()}


def _split_attention(
    statement: Statement, flags: dict[str, str]
) -> tuple[list[schemas.StatementAttention], list[schemas.StatementAttention]]:
    """(active, dismissed): a flag is dismissed only if its fingerprint still matches."""
    dismissed = _load_dismissed(statement)
    active: list[schemas.StatementAttention] = []
    hidden: list[schemas.StatementAttention] = []
    for code, fingerprint in flags.items():
        # (`flags` only ever holds the codes `_attention_flags` sets, all `StatementAttention`s.)
        target = hidden if dismissed.get(code) == fingerprint else active
        target.append(cast(schemas.StatementAttention, code))
    return active, hidden


def _statement_response(
    session: Session,
    statement: Statement,
    stats: dict[int, crud.StatementRowStats] | None = None,
) -> schemas.Statement:
    """``stats``: `crud.statement_row_stats` for many statements at once (the list makes one
    grouped query); computed for this statement alone when omitted."""
    account = session.get(Account, statement.account_id) if statement.account_id else None
    if stats is None:
        stats = crud.statement_row_stats(session, [statement.id])
    row_stats = stats.get(statement.id, crud.StatementRowStats())
    found = crud.reconciliation(session, statement, row_stats.adjustment_minor)
    delta = found.delta_minor if found is not None else None
    flip_fingerprint = _sign_flip_fingerprint(found)
    pdf_missing = crud.statement_pdf_missing(statement, search=False)
    active, hidden = _split_attention(
        statement,
        _attention_flags(
            statement,
            reconciliation_delta=delta,
            pdf_missing=pdf_missing,
            manual_count=row_stats.manual_count,
            sign_flip=flip_fingerprint,
        ),
    )
    return schemas.Statement(
        stuck_dismissed=_stuck_dismissed(statement),
        id=statement.id,
        user_id=crud.statement_user_id(session, statement),
        account_id=statement.account_id,
        issuer_id=statement.issuer_id,
        parser_id=statement.parser_id,
        parser_version=statement.parser_version,
        layout_spec_id=statement.layout_spec_id,
        page_count=statement.page_count,
        selected_pages=load_pages(statement.selected_pages),
        status=statement.status,
        period_start=statement.period_start,
        period_end=statement.period_end,
        period_corrected=statement.period_corrected,
        parsed_period_start=(
            statement.orig_period_start if statement.period_corrected else statement.period_start
        ),
        parsed_period_end=(
            statement.orig_period_end if statement.period_corrected else statement.period_end
        ),
        flip_sign=statement.flip_sign,
        manual_count=row_stats.manual_count,
        excluded_count=row_stats.excluded_count,
        sign_flip_suggested=flip_fingerprint is not None,
        txn_count=statement.txn_count,
        reconciliation_delta_minor=delta,
        detect_score=statement.detect_score,
        shape_warnings=statement.shape_warnings,
        error_detail=statement.error_detail,
        created_at=statement.ingested_at,
        original_name=statement.original_name,
        has_pdf=statement.stored_path is not None,
        pdf_in_place=statement.pdf_in_place,
        parsed_row_count=statement.parsed_row_count,
        attention=active,
        attention_dismissed=hidden,
        currency=account.currency if account is not None else None,
        pdf_missing=pdf_missing,
    )


def _proposal_schema(proposal: gateway.ImportProposal) -> schemas.ExtractorProposal:
    return schemas.ExtractorProposal(
        issuer_id=proposal.issuer_id,
        parser_id=proposal.parser_id,
        layout_spec_id=proposal.layout_spec_id,
        confidence=proposal.detect_score or 0.0,
        auto_confirmed=False,
        remembered=proposal.remembered,
    )


@router.post("/statements", response_model=schemas.StatementUploadResponse, status_code=201)
async def upload_statement(
    file: UploadFile,
    session: SessionDep,
    user_id: int = Form(...),
) -> schemas.StatementUploadResponse:
    """Multipart upload. `user_id` (D4: chosen in the Import screen, sticky) is a form field
    alongside `file`."""
    data = await read_pdf_upload(file)
    original_name = sanitize_original_name(file.filename or "statement.pdf")
    pdf_path = save_upload(data)

    proposal = gateway.propose_import(
        session, pdf_path, user_id=user_id, original_name=original_name
    )
    session.commit()

    statement = crud.get_statement(session, proposal.statement_id)
    if statement is None:  # pragma: no cover - defensive
        raise HTTPException(status_code=500, detail="propose_import did not create a statement")

    return schemas.StatementUploadResponse(
        statement=_statement_response(session, statement),
        proposal=_proposal_schema(proposal),
        duplicate=proposal.status == "duplicate",
    )


@router.post(
    "/statements/csv", response_model=schemas.TransactionCsvUploadResponse, status_code=201
)
def upload_transaction_csv(
    file: UploadFile,
    session: SessionDep,
    settings: SettingsDep,
    user_id: Annotated[int, Form()],
    account_id: Annotated[int | None, Form()] = None,
    amount_direction: Annotated[AmountDirection | None, Form()] = None,
) -> schemas.TransactionCsvUploadResponse:
    """Import transactions and classify them locally. The source CSV is not retained."""
    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="file exceeds the 25 MB upload limit")
    original_name = sanitize_original_name(file.filename or "transactions.csv", "transactions.csv")
    try:
        result = gateway.import_transaction_csv(
            session,
            data,
            original_name=original_name,
            user_id=user_id,
            account_id=account_id,
            amount_direction=amount_direction,
        )
    except TransactionCsvError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None

    if result.transaction_ids:
        gateway.classify_deterministic(
            session,
            result.transaction_ids,
            confidence_threshold=settings.llm.confidence_threshold,
            learning=settings.classify,
        )
    session.commit()
    return schemas.TransactionCsvUploadResponse(
        statement_id=result.statement_id,
        account_id=result.account_id,
        inserted=result.inserted,
        skipped_duplicates=result.skipped_duplicates,
        parsed_count=result.parsed_count,
        duplicate=result.duplicate,
    )


@router.get("/statements", response_model=list[schemas.Statement])
def list_statements(session: SessionDep, user_id: int | None = None) -> list[schemas.Statement]:
    statements = crud.list_statements(session, user_id=user_id)
    stats = crud.statement_row_stats(session, [s.id for s in statements])
    return [_statement_response(session, s, stats) for s in statements]


@router.get("/statements/{statement_id}", response_model=schemas.Statement)
def get_statement(statement_id: int, session: SessionDep) -> schemas.Statement:
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    return _statement_response(session, statement)


def _current_flags(session: Session, statement: Statement) -> dict[str, str]:
    row_stats = crud.statement_row_stats(session, [statement.id]).get(
        statement.id, crud.StatementRowStats()
    )
    found = crud.reconciliation(session, statement, row_stats.adjustment_minor)
    return _attention_flags(
        statement,
        reconciliation_delta=found.delta_minor if found is not None else None,
        pdf_missing=crud.statement_pdf_missing(statement, search=False),
        manual_count=row_stats.manual_count,
        sign_flip=_sign_flip_fingerprint(found),
    )


def _store_dismissed(
    session: Session, statement: Statement, dismissed: dict[str, str]
) -> schemas.Statement:
    statement.attention_dismissed = json.dumps(dismissed, sort_keys=True) if dismissed else None
    session.commit()
    return _statement_response(session, statement)


@router.post("/statements/attention-dismissals", response_model=schemas.AttentionDismissAllResponse)
def dismiss_all_attention(
    session: SessionDep,
    user_id: int | None = None,
    codes: Annotated[list[str] | None, Query()] = None,
) -> schemas.AttentionDismissAllResponse:
    """Dismiss the "needs attention" flags showing on statements (of `user_id` when given).

    `codes` (repeatable) limits what is dismissed to those flag codes and stuck statuses
    (`error`, `unsupported_layout`, `awaiting_extractor`, `no_text_layer`); the Overview banner
    sends exactly the codes it counts, so nothing it never showed is dismissed. Omitted: every
    flag and every stuck statement. 400 for an unknown code. Each dismissal holds only until its
    value changes. Returns how many statements had something to dismiss."""
    if codes is not None:
        unknown = set(codes) - set(get_args(schemas.StatementAttention)) - set(STUCK_STATUSES)
        if unknown:
            raise HTTPException(status_code=400, detail=f"unknown code(s): {sorted(unknown)}")
    wanted = None if codes is None else set(codes)
    changed = 0
    for statement in crud.list_statements(session, user_id=user_id):
        stuck = _stuck_fingerprint(statement)
        if stuck is not None:
            if (wanted is None or statement.status in wanted) and not _stuck_dismissed(statement):
                statement.attention_dismissed = json.dumps({statement.status: stuck})
                changed += 1
            continue
        if statement.status != "parsed":
            continue
        flags = {
            c: f
            for c, f in _current_flags(session, statement).items()
            if wanted is None or c in wanted
        }
        dismissed = _load_dismissed(statement)
        if any(dismissed.get(c) != f for c, f in flags.items()):
            # Keep earlier dismissals that still hold; add the ones asked for.
            current = _current_flags(session, statement)
            kept = {c: f for c, f in dismissed.items() if current.get(c) == f}
            statement.attention_dismissed = json.dumps({**kept, **flags}, sort_keys=True)
            changed += 1
    session.commit()
    return schemas.AttentionDismissAllResponse(dismissed=changed)


@router.post("/statements/{statement_id}/attention-dismissals", response_model=schemas.Statement)
def dismiss_attention(
    statement_id: int, body: schemas.AttentionDismissal, session: SessionDep
) -> schemas.Statement:
    """Dismiss one "needs attention" flag (`code`), or all that are showing (`code` omitted).

    The dismissal is remembered with the flag's current value, so it holds only until that value
    changes (another reconciliation delta, other layout warnings, other totals behind a suggested
    sign flip). Dismissed flags move to
    `attention_dismissed` and no longer count anywhere. 404 for an unknown statement, 409 for one
    that is neither imported nor stuck, 400 for a flag the statement is not showing."""
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    stuck = _stuck_fingerprint(statement)
    if stuck is not None:
        if body.code is not None:
            raise HTTPException(
                status_code=400, detail="that flag is not showing on this statement"
            )
        return _store_dismissed(session, statement, {statement.status: stuck})
    if statement.status != "parsed":
        raise HTTPException(status_code=409, detail="only imported statements have flags")
    flags = _current_flags(session, statement)
    dismissed = {c: f for c, f in _load_dismissed(statement).items() if flags.get(c) == f}
    if body.code is None:
        dismissed.update(flags)
    elif body.code in flags:
        dismissed[body.code] = flags[body.code]
    else:
        raise HTTPException(status_code=400, detail="that flag is not showing on this statement")
    return _store_dismissed(session, statement, dismissed)


@router.delete("/statements/{statement_id}/attention-dismissals", response_model=schemas.Statement)
def restore_attention(
    statement_id: int,
    session: SessionDep,
    code: schemas.StatementAttention | None = None,
) -> schemas.Statement:
    """Undo a dismissal: of `code`, or of every dismissed flag when `code` is omitted."""
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    dismissed = _load_dismissed(statement)
    if code is None:
        dismissed = {}
    else:
        dismissed.pop(code, None)
    return _store_dismissed(session, statement, dismissed)


#: Longest statement period a user may set (a quarterly statement is ~92 days; this leaves room
#: for annual ones without accepting nonsense).
_MAX_PERIOD_DAYS = 400
_MIN_PERIOD_DATE = date(1970, 1, 1)


def _check_period(body: schemas.StatementPatch) -> None:
    """400 for a period the user may not set."""
    if body.revert_period:
        if body.period_start is not None or body.period_end is not None:
            raise HTTPException(
                status_code=400, detail="give either a period or revert_period, not both"
            )
        return
    if body.period_start is None or body.period_end is None:
        raise HTTPException(status_code=400, detail="give both period_start and period_end")
    if body.period_start > body.period_end:
        raise HTTPException(status_code=400, detail="the period must not end before it starts")
    if (body.period_end - body.period_start).days > _MAX_PERIOD_DAYS:
        raise HTTPException(
            status_code=400, detail=f"a period can be at most {_MAX_PERIOD_DAYS} days long"
        )
    latest = date.today() + timedelta(days=366)
    if body.period_start < _MIN_PERIOD_DATE or body.period_end > latest:
        raise HTTPException(
            status_code=400,
            detail="the period must be between 1970-01-01 and a year from today",
        )


def _apply_period(statement: Statement, body: schemas.StatementPatch) -> None:
    """Correct (or put back) the period. `period_*` always hold the effective value and
    `orig_period_*` the parsed one, so every reader of `period_*` needs no change."""
    if body.revert_period:
        if not statement.period_corrected:
            raise HTTPException(status_code=400, detail="nothing to change")
        statement.period_start = statement.orig_period_start
        statement.period_end = statement.orig_period_end
        statement.period_corrected = False
        statement.orig_period_start = None
        statement.orig_period_end = None
        return
    assert body.period_start is not None and body.period_end is not None
    start, end = body.period_start.isoformat(), body.period_end.isoformat()
    if (start, end) == (statement.period_start, statement.period_end):
        raise HTTPException(status_code=400, detail="nothing to change")
    if not statement.period_corrected:
        statement.orig_period_start = statement.period_start
        statement.orig_period_end = statement.period_end
    statement.period_start = start
    statement.period_end = end
    if (start, end) == (statement.orig_period_start, statement.orig_period_end):
        # Typed back the parsed value: no correction any more.
        statement.period_corrected = False
        statement.orig_period_start = None
        statement.orig_period_end = None
    else:
        statement.period_corrected = True


@router.patch("/statements/{statement_id}", response_model=schemas.StatementPatchResult)
def patch_statement(
    statement_id: int, body: schemas.StatementPatch, session: SessionDep, settings: SettingsDep
) -> schemas.StatementPatchResult:
    """Move a statement to another person, bank or account, and/or correct its period.

    * `user_id` alone: the statement and all its transactions move to that person's matching
      account (same issuer, type, mask and currency), which is created when they have none.
    * `account_id` alone: they move to that account; its owner becomes the statement's person.
    * both: moved to that account; the account must belong to the given user (400 otherwise).
      An `account_id` needs an imported statement (409 otherwise) and an existing account (404).
    * `issuer_id` ("change bank"; alone or with `user_id`, never with `account_id`): moves to the
      account of the same person, type and mask under that issuer (created when missing); 404 for
      an unknown issuer, 409 for a statement that is not imported.
    * `period_start` + `period_end` correct the period (parsed statements only; the parsed value
      is kept and `revert_period` puts it back). Row dates are not changed.

    Duplicates the target account already holds are merged (`duplicates_deleted`); hand-added
    rows move along. Sending nothing, or what is already the case, is a 400.
    """
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    changes_period = (
        body.period_start is not None or body.period_end is not None or body.revert_period
    )
    if (
        body.user_id is None
        and body.account_id is None
        and body.issuer_id is None
        and not changes_period
    ):
        raise HTTPException(status_code=400, detail="give a user_id or an account_id to move to")
    if body.issuer_id is not None and body.account_id is not None:
        raise HTTPException(status_code=400, detail="give an issuer_id or an account_id, not both")
    if changes_period:
        _check_period(body)
        if statement.status != "parsed":
            raise HTTPException(
                status_code=409,
                detail="this statement is not imported yet; finish importing it first",
            )

    owner = crud.statement_user_id(session, statement)
    rows_moved = duplicates_deleted = 0
    if body.account_id is not None:
        account = session.get(Account, body.account_id)
        if account is None:
            raise HTTPException(status_code=404, detail="account not found")
        if statement.status != "parsed":
            raise HTTPException(
                status_code=409,
                detail="this statement is not imported yet; finish importing it first",
            )
        if body.user_id is not None and body.user_id != account.user_id:
            raise HTTPException(status_code=400, detail="that account belongs to someone else")
        user_id = account.user_id
        no_move = body.account_id == statement.account_id and user_id == owner
        if no_move and not changes_period:
            raise HTTPException(status_code=400, detail="nothing to change")
        # `reassign` (§3.5) recomputes `dedupe_hash` for every one of this statement's rows and
        # updates `statement.account_id` itself; a plain CRUD field write would race it and could
        # set an account_id its own dedupe recompute never ran against.
        if not no_move:
            rows_moved, duplicates_deleted = gateway.reassign(
                session,
                statement_id,
                user_id=user_id,
                account_id=body.account_id,
                learning=settings.classify,
            )
    elif body.issuer_id is not None:
        if session.get(Issuer, body.issuer_id) is None:
            raise HTTPException(status_code=404, detail="issuer not found")
        if body.user_id is not None and session.get(User, body.user_id) is None:
            raise HTTPException(status_code=404, detail="user not found")
        if statement.status != "parsed" or statement.account_id is None:
            raise HTTPException(
                status_code=409,
                detail="this statement is not imported yet; finish importing it first",
            )
        current = session.get(Account, statement.account_id)
        target_user = body.user_id if body.user_id is not None else owner
        no_move = (
            current is not None and current.issuer_id == body.issuer_id and target_user == owner
        )
        if no_move and not changes_period:
            raise HTTPException(status_code=400, detail="nothing to change")
        if not no_move:
            assert target_user is not None
            target = gateway.resolve_account_for_move(
                session, statement_id, user_id=target_user, issuer_id=body.issuer_id
            )
            rows_moved, duplicates_deleted = gateway.reassign(
                session,
                statement_id,
                user_id=target_user,
                account_id=target.id,
                learning=settings.classify,
            )
            statement.issuer_id = body.issuer_id
            # A manual correction is remembered: the issuer learns this statement's identifiers
            # (a no-op when detection already picks it; a period-only edit never re-extracts).
            gateway.learn_issuer_correction(session, statement_id, body.issuer_id)
    elif body.user_id is not None:
        if session.get(User, body.user_id) is None:
            raise HTTPException(status_code=404, detail="user not found")
        if body.user_id == owner:
            if not changes_period:
                raise HTTPException(status_code=400, detail="the statement already belongs to them")
        elif statement.account_id is None:
            statement.user_id = body.user_id  # not imported yet: it is imported for them
        else:
            target = gateway.resolve_account_for_move(session, statement_id, user_id=body.user_id)
            rows_moved, duplicates_deleted = gateway.reassign(
                session,
                statement_id,
                user_id=body.user_id,
                account_id=target.id,
                learning=settings.classify,
            )
    if changes_period:
        _apply_period(statement, body)
    session.commit()
    session.refresh(statement)
    return schemas.StatementPatchResult(
        **_statement_response(session, statement).model_dump(),
        rows_moved=rows_moved,
        duplicates_deleted=duplicates_deleted,
    )


@router.delete("/statements/{statement_id}", status_code=204)
def delete_statement(
    statement_id: int,
    session: SessionDep,
    delete_pdf: Annotated[
        bool,
        Query(
            description="Also delete the PDF file when it is one you put in the documents "
            "folder yourself (kept by default). The app's own copy is always deleted."
        ),
    ] = False,
    only_unfinished: bool = False,
) -> None:
    if only_unfinished:
        # Serialize the status check and removal with other writers, including import jobs.
        session.execute(text("BEGIN IMMEDIATE"))
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    if only_unfinished and statement.status == "parsed":
        raise HTTPException(status_code=409, detail="Statement has already been imported.")
    in_place = statement.pdf_in_place
    stored_path, sha256 = crud.delete_statement(session, statement)
    session.commit()
    crud.discard_pdf_copy(session, stored_path, sha256, in_place=in_place, delete_file=delete_pdf)


@router.get("/statements/{statement_id}/preview", response_model=schemas.StatementPreviewPage)
def preview_statement_page(
    statement_id: int, session: SessionDep, page: int = 1
) -> schemas.StatementPreviewPage:
    """One page's words (`x0`/`x1`/`top`/`bottom`) plus page size, for the Layout mapper's
    click-to-map UI (§2c). Local-only: this stays on the token-protected localhost API and never
    goes through egress (I1b/I3)."""
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")

    pdf_path = crud.staged_pdf_path(statement)
    if pdf_path is None:
        raise _pdf_unavailable(statement)

    try:
        page_preview = statement_preview.preview_page(pdf_path, page)
    except statement_preview.PagePreviewNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None

    return schemas.StatementPreviewPage(
        page_number=page_preview.page_number,
        width=page_preview.width,
        height=page_preview.height,
        words=[
            schemas.StatementPreviewWord(text=w.text, x0=w.x0, x1=w.x1, top=w.top, bottom=w.bottom)
            for w in page_preview.words
        ],
    )


def _pdf_unavailable(statement: Statement) -> HTTPException:
    """404 for a statement whose PDF cannot be read. ``code: pdf_not_found`` when a copy was kept
    but is gone from the documents folder (the UI says so), ``pdf_not_kept`` when none was kept."""
    if crud.statement_pdf_missing(statement):
        return HTTPException(
            status_code=404,
            detail={
                "code": "pdf_not_found",
                "message": (
                    "PDF not found: the copy of this statement is no longer in your documents "
                    "folder (it was moved out or deleted). Put it back, or import it again."
                ),
            },
        )
    return HTTPException(
        status_code=404,
        detail={
            "code": "pdf_not_kept",
            "message": (
                "no PDF copy is available for this statement "
                "([privacy] store_pdf_copies was off and it is already confirmed)"
            ),
        },
    )


def _pdf_or_404(statement_id: int, session: Session) -> tuple[Statement, Path]:
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    pdf_path = crud.staged_pdf_path(statement)
    if pdf_path is None:
        raise _pdf_unavailable(statement)
    return statement, pdf_path


@router.get("/statements/{statement_id}/pages", response_model=list[schemas.StatementPageInfo])
def list_statement_pages(statement_id: int, session: SessionDep) -> list[schemas.StatementPageInfo]:
    """Per-page text stats and a snippet, so the user can choose which pages to keep/parse."""
    statement, pdf_path = _pdf_or_404(statement_id, session)
    rows = statement_preview.page_infos(pdf_path, load_pages(statement.selected_pages))
    return [
        schemas.StatementPageInfo(
            page_number=n, char_count=chars, snippet=snippet, selected=is_selected
        )
        for n, chars, snippet, is_selected in rows
    ]


@router.get(
    "/statements/{statement_id}/pages/{page_number}/text", response_model=schemas.StatementPageText
)
def statement_page_text(
    statement_id: int, page_number: int, session: SessionDep, response: Response
) -> schemas.StatementPageText:
    """One page's extracted text, for the readable page viewer (copy a date or amount, search the
    page). Local-only, like the thumbnails; read from the same stored PDF."""
    _statement, pdf_path = _pdf_or_404(statement_id, session)
    try:
        char_count, text = statement_preview.page_text(pdf_path, page_number)
    except statement_preview.PagePreviewNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None
    response.headers["Cache-Control"] = "private, max-age=300"
    return schemas.StatementPageText(page_number=page_number, char_count=char_count, text=text)


@router.get("/statements/{statement_id}/pages/{page_number}/image")
def statement_page_image(
    statement_id: int, page_number: int, session: SessionDep, width: int = 400
) -> Response:
    """PNG thumbnail of one page (loaded via `<img src=...?token=...>`; local-only)."""
    _statement, pdf_path = _pdf_or_404(statement_id, session)
    width = max(MIN_PAGE_IMAGE_WIDTH, min(MAX_PAGE_IMAGE_WIDTH, width))
    try:
        png = statement_preview.render_page_png(pdf_path, page_number, width)
    except statement_preview.PagePreviewNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None
    return Response(
        content=png, media_type="image/png", headers={"Cache-Control": "private, max-age=300"}
    )


@router.get("/statements/{statement_id}/llm-preview", response_model=schemas.LlmParsePreview)
def llm_preview(
    statement_id: int, session: SessionDep, settings: SettingsDep, pages: str | None = None
) -> schemas.LlmParsePreview:
    """Exactly the (redacted) page text the LLM statement parser would send. No network call."""
    from personal_finance_analyzer.llm import statement_parser

    statement, pdf_path = _pdf_or_404(statement_id, session)
    selection: list[int] | None
    if pages:
        try:
            selection = parse_page_spec(pages, statement.page_count)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
    else:
        selection = load_pages(statement.selected_pages)
    try:
        doc = extract(pdf_path).select_pages(selection)
    except PfaError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    terms = statement_preview.llm_pii_terms(session, settings, statement.user_id)
    requests = statement_parser.preview(doc, settings.llm, terms)
    redactions = statement_parser.count_redactions(doc, terms)
    return schemas.LlmParsePreview(
        mode=settings.llm.mode,
        resolved_url=settings.llm.resolved_url if settings.llm.is_configured else "",
        model=settings.llm.model,
        pages=[p.page_number for p in doc.pages],
        requests=requests,
        total_chars=sum(len(r) for r in requests),
        redactions=redactions,
    )


@router.get(
    "/statements/{statement_id}/extractors", response_model=list[schemas.ExtractorCandidate]
)
def list_statement_extractors(
    statement_id: int, session: SessionDep
) -> list[schemas.ExtractorCandidate]:
    """Every extractor the statement could be (re-)imported with, scored on its saved pages:
    the built-in parsers, the approved layout specs of its issuer, and the LLM when configured.
    The recorded one first, then best match first. Local only; no LLM call."""
    _statement, _pdf = _pdf_or_404(statement_id, session)
    return [
        schemas.ExtractorCandidate.model_validate(dataclasses.asdict(c))
        for c in gateway.extractor_candidates(session, statement_id)
    ]


@router.post("/statements/{statement_id}/propose", response_model=schemas.StatementUploadResponse)
def repropose_statement(statement_id: int, session: SessionDep) -> schemas.StatementUploadResponse:
    """Re-run issuer matching and extractor scoring for a statement that is not parsed yet, so a
    choice made since it was uploaded (a remembered extractor, a new issuer or layout) is picked
    up. Updates the statement's issuer, extractor and score; never calls the LLM."""
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    if statement.status == "parsed":
        raise HTTPException(status_code=409, detail="this statement is already imported")
    _pdf_or_404(statement_id, session)
    try:
        proposal = gateway.repropose(session, statement_id)
    except PfaError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    session.commit()
    session.refresh(statement)
    return schemas.StatementUploadResponse(
        statement=_statement_response(session, statement),
        proposal=_proposal_schema(proposal),
        duplicate=False,
    )


@router.post(
    "/statements/{statement_id}/extract", response_model=schemas.JobIdResponse, status_code=202
)
def extract_statement(
    statement_id: int,
    body: schemas.ExtractRequest,
    session: SessionDep,
    settings: SettingsDep,
    runner: JobRunnerDep,
    session_factory: SessionFactoryDep,
) -> schemas.JobIdResponse:
    """A22 phase 2: enqueues an `import` job that calls `confirm_import`, then (job flow, P2-C
    plan section) enqueues a `classify` job for the transactions it inserted."""
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    if body.local_only and body.parser_id == "llm":
        raise HTTPException(status_code=400, detail="Local imports require a non-LLM extractor.")
    if body.remember and body.layout_spec_id is not None:
        problem = crud.remembered_spec_problem(session, body.issuer_id, body.layout_spec_id)
        if problem is not None:
            raise HTTPException(status_code=400, detail=problem)
    if body.parser_id is not None and not gateway.extractor_exists(
        session, parser_id=body.parser_id, layout_spec_id=None
    ):
        raise HTTPException(status_code=400, detail=f"unknown extractor {body.parser_id!r}")

    job_id = enqueue_import_then_classify(
        runner,
        session_factory,
        statement_id=statement_id,
        issuer_id=body.issuer_id,
        parser_id=body.parser_id,
        layout_spec_id=body.layout_spec_id,
        remember=body.remember,
        cfg=settings.llm.model_copy(update={"enabled": False}) if body.local_only else settings.llm,
        pages=body.pages,
    )
    return schemas.JobIdResponse(job_id=job_id)


@router.post(
    "/statements/{statement_id}/reparse", response_model=schemas.JobIdResponse, status_code=202
)
def reparse_statement(
    statement_id: int,
    body: schemas.ReparseRequest,
    session: SessionDep,
    runner: JobRunnerDep,
    session_factory: SessionFactoryDep,
    settings: SettingsDep,
) -> schemas.JobIdResponse:
    """Rebuild a statement's transactions from its kept PDF ("re-import"), then classify them.

    With no extractor in the body the statement's recorded one is used (its layout spec, else
    its parser). The user's edits are restored onto the rebuilt rows unless `discard_edits`.
    Problems that can be known up front are synchronous 4xx errors rather than failed jobs.
    """
    statement = crud.get_statement(session, statement_id)
    if statement is None:
        raise HTTPException(status_code=404, detail="statement not found")
    if body.parser_id is not None and body.layout_spec_id is not None:
        raise HTTPException(
            status_code=400, detail="give either parser_id or layout_spec_id, not both"
        )
    if statement.account_id is None:
        raise HTTPException(
            status_code=409,
            detail="this statement was never imported; finish it on the Import page",
        )
    parser_id, layout_spec_id = body.parser_id, body.layout_spec_id
    if parser_id is None and layout_spec_id is None:
        layout_spec_id = statement.layout_spec_id
        if layout_spec_id is None:
            parser_id = statement.parser_id
        if layout_spec_id is None and parser_id is None:
            raise HTTPException(
                status_code=400,
                detail="this statement has no extractor on record; choose one",
            )
        if not gateway.extractor_exists(
            session, parser_id=parser_id, layout_spec_id=layout_spec_id
        ):
            raise HTTPException(
                status_code=400,
                detail="this statement's recorded extractor is no longer available; choose one",
            )
    else:
        # An explicit choice must be usable: fail now, not later as a job error.
        if layout_spec_id is not None:
            spec = session.get(LayoutSpec, layout_spec_id)
            if spec is None or not spec.approved:
                raise HTTPException(
                    status_code=400, detail="that layout spec does not exist or is not approved"
                )
        elif not gateway.extractor_exists(session, parser_id=parser_id, layout_spec_id=None):
            raise HTTPException(status_code=400, detail=f"unknown extractor {parser_id!r}")
    if body.pages is not None:
        try:
            if statement.page_count is not None:
                validate_pages(body.pages, statement.page_count)
            elif not body.pages:
                raise PfaError("no pages selected")
        except PfaError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
    if statement.stored_path is None:
        raise HTTPException(
            status_code=409,
            detail="no copy of this statement's PDF was kept; delete it and import the PDF again",
        )
    if crud.kept_pdf_path(statement) is None:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "pdf_not_found",
                "message": (
                    "PDF not found: the copy of this statement is no longer in your documents "
                    "folder (it was moved out or deleted). Put it back, or delete the statement "
                    "and drop the PDF again."
                ),
            },
        )

    job_id = job_tasks.enqueue_reparse_then_classify(
        runner,
        session_factory,
        statement_id=statement_id,
        parser_id=parser_id,
        layout_spec_id=layout_spec_id,
        pages=body.pages,
        discard_edits=body.discard_edits,
        cfg=settings.llm,
        allow_empty=body.allow_empty,
        flip_sign=body.flip_sign,
    )
    return schemas.JobIdResponse(job_id=job_id)
