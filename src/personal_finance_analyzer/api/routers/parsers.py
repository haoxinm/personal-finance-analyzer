"""`/api/parsers`: the built-in extractor templates (the layout parsers and the generic parser)
and the user's own display name for each. Layout specs already carry a user-chosen name, so they
are not listed here.

Template ids stay stable and issuer-free (``layout_e_credit``); a display name is a local label
only (I1b): stored in `template_names`, shown by the UI, never sent to an LLM. This router never
imports anything from `classify/llm/`.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Response
from sqlalchemy import select

from personal_finance_analyzer.api import schemas
from personal_finance_analyzer.api.deps import SessionDep
from personal_finance_analyzer.db.models import TemplateName
from personal_finance_analyzer.db.models import utcnow_iso as _now
from personal_finance_analyzer.ingest.registry import default_label, discover_all_parsers

router = APIRouter(tags=["parsers"])

_GENERIC_ID = "generic_table"


def _templates(session: SessionDep) -> list[schemas.ParserTemplate]:
    names = {row.parser_id: row.display_name for row in session.scalars(select(TemplateName))}
    out: list[schemas.ParserTemplate] = []
    ids = [p.id for p in discover_all_parsers()]
    for parser_id in [*sorted(ids), _GENERIC_ID]:
        out.append(
            schemas.ParserTemplate(
                id=parser_id,
                kind="parser",
                default_label=default_label(parser_id),
                display_name=names.get(parser_id),
                is_fallback=parser_id == _GENERIC_ID,
            )
        )
    return out


def _find(session: SessionDep, parser_id: str) -> schemas.ParserTemplate:
    for template in _templates(session):
        if template.id == parser_id:
            return template
    raise HTTPException(status_code=404, detail="unknown template")


@router.get("/parsers", response_model=list[schemas.ParserTemplate])
def list_parsers(session: SessionDep) -> list[schemas.ParserTemplate]:
    """Every template with its descriptive default label and the user's display name, if any."""
    return _templates(session)


@router.put("/parsers/{parser_id}/display-name", response_model=schemas.ParserTemplate)
def set_display_name(
    parser_id: str, body: schemas.ParserDisplayNameUpdate, session: SessionDep
) -> schemas.ParserTemplate:
    _find(session, parser_id)
    row = session.get(TemplateName, parser_id)
    if row is None:
        session.add(TemplateName(parser_id=parser_id, display_name=body.display_name))
    else:
        row.display_name = body.display_name
        row.updated_at = _now()
    session.commit()
    return _find(session, parser_id)


@router.delete("/parsers/{parser_id}/display-name", status_code=204)
def reset_display_name(parser_id: str, session: SessionDep) -> Response:
    """Back to the default label. Idempotent for a known template."""
    _find(session, parser_id)
    row = session.get(TemplateName, parser_id)
    if row is not None:
        session.delete(row)
        session.commit()
    return Response(status_code=204)
