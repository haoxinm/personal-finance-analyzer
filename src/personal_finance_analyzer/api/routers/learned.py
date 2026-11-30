"""`/api/learned/*`: what the categorizer learned from the user's own corrections.

Every category picked by hand is remembered as evidence (`classify/learning.py`); a merchant
corrected the same way on enough separate days is categorized that way automatically
(`classified_by='learned'`). The mapping is computed from that evidence, so it needs no storage of
its own: `GET /learned` lists it, `DELETE /learned/{merchant_key}` forgets the evidence (the
merchant stops being learned), and `POST /learned/{merchant_key}/promote` turns it into an ordinary
exact user rule (and forgets the evidence). Local only; nothing here reaches the LLM.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Response

from personal_finance_analyzer.api import schemas
from personal_finance_analyzer.api.deps import SessionDep, SettingsDep
from personal_finance_analyzer.api.services import crud, gateway
from personal_finance_analyzer.core.errors import ConfigError
from personal_finance_analyzer.db.models import Category, Subcategory

router = APIRouter(tags=["learned"])


@router.get("/learned", response_model=list[schemas.LearnedMerchant])
def list_learned(
    session: SessionDep, settings: SettingsDep, include_pending: bool = False
) -> list[schemas.LearnedMerchant]:
    """Merchants with a learned category, most recently corrected first. `include_pending` also
    lists merchants with too little or inconsistent evidence (`active=false`). Listed even while
    learning is switched off in Settings (so it can still be reviewed and cleared)."""
    rows = gateway.list_learned(
        session, learning=settings.classify, include_pending=include_pending
    )
    names = crud.merchant_display_names(session, [row.merchant_key for row in rows])
    return [
        schemas.LearnedMerchant(
            merchant_key=row.merchant_key,
            merchant_name=names.get(row.merchant_key, row.merchant_key),
            category_key=row.category_key,
            subcategory_key=row.subcategory_key,
            votes=row.votes,
            transactions=row.transactions,
            total_votes=row.total_votes,
            share=row.share,
            confidence=row.confidence,
            last_seen=row.last_seen,
            active=row.active,
        )
        for row in rows
    ]


@router.delete("/learned/{merchant_key:path}", status_code=204, response_class=Response)
def forget_learned_merchant(merchant_key: str, session: SessionDep) -> Response:
    """Forget what was learned about a merchant. Transactions already filed from it keep their
    category (and `classified_by='learned'`); only future runs stop using it. `404` when nothing
    was recorded for the merchant."""
    if gateway.forget_learned_merchant(session, merchant_key) == 0:
        session.rollback()
        raise HTTPException(status_code=404, detail="nothing learned for this merchant")
    session.commit()
    return Response(status_code=204)


@router.post("/learned/{merchant_key:path}/promote", response_model=schemas.LearnedPromoteResponse)
def promote_learned_merchant(
    merchant_key: str, session: SessionDep, settings: SettingsDep
) -> schemas.LearnedPromoteResponse:
    """Make the merchant's learned category a real rule (an exact user rule, priority 50: the
    "always categorize this merchant this way" rule) and forget the evidence. Existing
    transactions change only through `POST /rules/{id}/apply`; `rule.existing_matches` says how
    many would. `404` when nothing is learned for the merchant."""
    try:
        rule, existing_matches = gateway.promote_learned(
            session, merchant_key, learning=settings.classify
        )
    except ConfigError as exc:
        session.rollback()
        raise HTTPException(status_code=404, detail=str(exc)) from None
    category = session.get(Category, rule.category_id)
    subcategory = session.get(Subcategory, rule.subcategory_id)
    session.commit()
    return schemas.LearnedPromoteResponse(
        rule=schemas.Rule(
            id=rule.id,
            pattern=rule.pattern,
            category_key=category.key if category is not None else "",
            subcategory_key=subcategory.key if subcategory is not None else "",
            kind=rule.kind_override,
            source=rule.source,
            match_type=rule.match_type,
            priority=rule.priority,
            existing_matches=existing_matches,
        )
    )
