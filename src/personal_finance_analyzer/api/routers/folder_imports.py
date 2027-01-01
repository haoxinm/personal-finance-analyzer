"""`/api/watch/*`: folder imports (`watch/`): status, "scan now", what was imported, what needs
attention, and Retry.

Switching watching on and the interval are ordinary settings (`/api/settings`, ``[watch]``). A scan
runs in the background; `POST /watch/scan` returns at once and the page polls `GET /watch/status`.
"""

from __future__ import annotations

import json
from hashlib import sha256
from typing import Annotated, Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from sqlalchemy import ColumnElement, and_, func, select

from personal_finance_analyzer.api import schemas
from personal_finance_analyzer.api.deps import SessionDep
from personal_finance_analyzer.db.models import WatchedFile
from personal_finance_analyzer.watch import scanner
from personal_finance_analyzer.watch.service import WatchService, WatchStatus

router = APIRouter(tags=["folder-imports"])


def _service(request: Request) -> WatchService:
    service: WatchService = request.app.state.watch
    return service


def _status(status: WatchStatus) -> schemas.WatchStatus:
    last = status.last_scan
    return schemas.WatchStatus(
        enabled=status.enabled,
        interval_seconds=status.interval_seconds,
        documents_dir=status.documents_dir,
        running=status.running,
        next_scan_at=status.next_scan_at,
        last_scan=(
            schemas.WatchScanSummary(
                started_at=last.started_at,
                finished_at=last.finished_at,
                scanned=last.scanned,
                imported=last.imported,
                known=last.known,
                failed=last.failed,
                ignored=last.ignored,
                waiting=last.waiting,
                busy=last.busy,
                error=last.error,
            )
            if last is not None
            else None
        ),
        problem=status.problem,
    )


def _warnings(record: WatchedFile) -> list[str]:
    if not record.warnings:
        return []
    try:
        value = json.loads(record.warnings)
    except ValueError:
        return []
    return [str(w) for w in value] if isinstance(value, list) else []


def _file(record: WatchedFile) -> schemas.WatchFile:
    kind: Literal["statement", "tax"] | None = (
        "statement" if record.kind == "statement" else "tax" if record.kind == "tax" else None
    )
    return schemas.WatchFile(
        id=record.id,
        path=record.path,
        outcome=record.outcome,
        code=record.code,
        message=record.message,
        hint=record.hint,
        kind=kind,
        folder_person=record.folder_person,
        user_id=record.user_id,
        statement_id=record.statement_id,
        tax_document_id=record.tax_document_id,
        warnings=_warnings(record),
        dismissed_at=record.dismissed_at,
        first_seen=record.first_seen,
        last_seen=record.last_seen,
    )


def _active_problems(user_id: int | None) -> ColumnElement[bool]:
    where = and_(WatchedFile.outcome.in_(("failed", "ignored")), WatchedFile.dismissed_at.is_(None))
    return where if user_id is None else and_(where, WatchedFile.user_id == user_id)


@router.get("/watch/problems", response_model=schemas.WatchProblemSummary)
def problem_summary(
    session: SessionDep, user_id: Annotated[int | None, Query()] = None
) -> schemas.WatchProblemSummary:
    """Summarize active problems without exposing paths or document data."""
    rows = session.execute(
        select(
            WatchedFile.id,
            WatchedFile.first_seen,
            WatchedFile.size_bytes,
            WatchedFile.mtime_ns,
            WatchedFile.outcome,
            WatchedFile.code,
            WatchedFile.user_id,
        )
        .where(_active_problems(user_id))
        .order_by(WatchedFile.id)
    )
    digest = sha256()
    total = 0
    for row in rows:
        # last_seen changes on every scan, even when the problem is unchanged.
        digest.update(json.dumps(tuple(row)).encode())
        total += 1
    return schemas.WatchProblemSummary(total=total, version=digest.hexdigest())


@router.get("/watch/status", response_model=schemas.WatchStatus)
def get_status(request: Request) -> schemas.WatchStatus:
    return _status(_service(request).status())


@router.post("/watch/scan", response_model=schemas.WatchScanStarted, status_code=202)
def scan_now(request: Request) -> schemas.WatchScanStarted:
    """Scan the documents folder now (also when watching is off: this is the explicit request).
    Returns at once; ``started`` is false when a scan was already running."""
    service = _service(request)
    started = service.scan_now()
    return schemas.WatchScanStarted(started=started, status=_status(service.status()))


@router.get("/watch/files", response_model=schemas.WatchFileList)
def list_files(
    session: SessionDep,
    view: Annotated[Literal["recent", "problems", "dismissed"], Query()] = "recent",
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
    user_id: Annotated[int | None, Query()] = None,
) -> schemas.WatchFileList:
    """``recent``: the newest imports (and files that were already in the app). ``problems``:
    files that need attention (failed, or not in a folder the app imports from) and were not
    dismissed. ``dismissed``: the problems the user dismissed (newest dismissal first).

    Omit ``user_id`` to include all people and unassigned files.
    """
    where: ColumnElement[bool]
    order: tuple[ColumnElement[Any], ...]
    if view == "recent":
        where = WatchedFile.outcome.in_(("imported", "known"))
        order = (WatchedFile.last_seen.desc(), WatchedFile.id.desc())
    elif view == "problems":
        where = _active_problems(None)
        order = (WatchedFile.last_seen.desc(), WatchedFile.id.desc())
    else:
        where = and_(
            WatchedFile.outcome.in_(("failed", "ignored")), WatchedFile.dismissed_at.is_not(None)
        )
        order = (WatchedFile.dismissed_at.desc(), WatchedFile.id.desc())
    if user_id is not None:
        where = and_(where, WatchedFile.user_id == user_id)
    total = session.scalar(select(func.count()).select_from(WatchedFile).where(where)) or 0
    rows = session.scalars(select(WatchedFile).where(where).order_by(*order).limit(limit)).all()
    return schemas.WatchFileList(items=[_file(r) for r in rows], total=total)


@router.post("/watch/files/dismiss-all", response_model=schemas.WatchDismissAllResponse)
def dismiss_all_files(
    session: SessionDep, user_id: Annotated[int | None, Query()] = None
) -> schemas.WatchDismissAllResponse:
    """Dismiss active problems for ``user_id`` or every active problem when it is omitted."""
    return schemas.WatchDismissAllResponse(dismissed=scanner.dismiss_all(session, user_id=user_id))


@router.post("/watch/files/{file_id}/dismiss", status_code=204, response_class=Response)
def dismiss_file(file_id: int, session: SessionDep) -> Response:
    """Hide a problem from "needs attention". It shows again if the file changes or on Retry."""
    if not scanner.dismiss(session, file_id):
        raise HTTPException(status_code=404, detail="no such problem to dismiss")
    return Response(status_code=204)


@router.post("/watch/files/{file_id}/undismiss", status_code=204, response_class=Response)
def undismiss_file(file_id: int, session: SessionDep) -> Response:
    """Show a dismissed problem again."""
    if not scanner.undismiss(session, file_id):
        raise HTTPException(status_code=404, detail="no such dismissed problem")
    return Response(status_code=204)


@router.post("/watch/files/{file_id}/retry", status_code=204, response_class=Response)
def retry_file(file_id: int, session: SessionDep) -> Response:
    """Forget a problem so the next scan looks at the file again (after the cause is fixed)."""
    if scanner.needs_reimport(session, file_id):
        raise HTTPException(
            status_code=409,
            detail=(
                "This statement was read but had no transactions. Re-import the statement "
                "instead (Import page, Imported statements)."
            ),
        )
    if not scanner.retry(session, file_id):
        raise HTTPException(status_code=404, detail="no such problem to retry")
    return Response(status_code=204)
