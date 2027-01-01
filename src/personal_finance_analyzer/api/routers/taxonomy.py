"""`/api/taxonomy/*` (§3.12, A14) — the live taxonomy and its user edits."""

from __future__ import annotations

from collections.abc import Callable

from fastapi import APIRouter, HTTPException

from personal_finance_analyzer.api import schemas
from personal_finance_analyzer.api.deps import SessionDep
from personal_finance_analyzer.api.services import crud, gateway
from personal_finance_analyzer.classify.taxonomy_admin import (
    CategoryImpact,
    SubcategoryImpact,
    TaxonomyConflict,
    TaxonomyError,
    TaxonomyNotFound,
)
from personal_finance_analyzer.db.models import Category as CategoryModel
from personal_finance_analyzer.db.models import Subcategory as SubcategoryModel

router = APIRouter(tags=["taxonomy"])


def _subcategory_schema(sub: SubcategoryModel) -> schemas.Subcategory:
    return schemas.Subcategory(
        id=sub.id,
        key=sub.key,
        name=sub.label,
        pending=sub.status == "pending_approval",
        merged_into=str(sub.merged_into) if sub.merged_into is not None else None,
        protected=sub.protected,
        origin=sub.origin,
        archived=sub.status in ("archived", "merged"),
        merged=sub.status == "merged",
        sort_order=sub.sort_order,
    )


def _category_schema(
    session: SessionDep, cat: CategoryModel, *, include_archived: bool = False
) -> schemas.Category:
    return schemas.Category(
        id=cat.id,
        key=cat.key,
        name=cat.label,
        sort_order=cat.sort_order,
        protected=cat.protected,
        origin=cat.origin,
        archived=cat.status != "active",
        merged=cat.status == "merged",
        dynamic=cat.dynamic_subcategories,
        subcategories=[
            _subcategory_schema(sub)
            for sub in crud.subcategories_for_category(
                session, cat.id, include_archived=include_archived
            )
        ],
    )


def _impact_schema(impact: CategoryImpact) -> schemas.CategoryImpact:
    return schemas.CategoryImpact(
        category_key=impact.category_key,
        transactions=impact.transactions,
        merchant_map=impact.merchant_map,
        rules=impact.rules,
        learned=impact.learned,
        subcategories=[_sub_impact_schema(s) for s in impact.subcategories],
    )


def _sub_impact_schema(impact: SubcategoryImpact) -> schemas.SubcategoryImpact:
    return schemas.SubcategoryImpact(
        id=impact.id,
        key=impact.key,
        name=impact.label,
        transactions=impact.transactions,
        merchant_map=impact.merchant_map,
        rules=impact.rules,
        learned=impact.learned,
    )


def _run[T](session: SessionDep, action: Callable[[], T]) -> T:
    """Run a taxonomy edit; translate its errors to HTTP and roll back on any failure."""
    try:
        return action()
    except TaxonomyNotFound as exc:
        session.rollback()
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except TaxonomyConflict as exc:
        session.rollback()
        detail: dict[str, object] = {"code": exc.code or "taxonomy_conflict", "message": str(exc)}
        if exc.impact is not None:
            detail["transactions"] = getattr(exc.impact, "transactions", 0)
            detail["merchant_map"] = getattr(exc.impact, "merchant_map", 0)
            detail["rules"] = getattr(exc.impact, "rules", 0)
            detail["learned"] = getattr(exc.impact, "learned", 0)
        raise HTTPException(status_code=409, detail=detail) from exc
    except TaxonomyError as exc:
        session.rollback()
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/taxonomy", response_model=list[schemas.Category])
def get_taxonomy(session: SessionDep, include_archived: bool = False) -> list[schemas.Category]:
    return [
        _category_schema(session, cat, include_archived=include_archived)
        for cat in crud.list_categories_with_subcategories(
            session, include_archived=include_archived
        )
    ]


@router.get("/taxonomy/categories/{key}/impact", response_model=schemas.CategoryImpact)
def get_category_impact(key: str, session: SessionDep) -> schemas.CategoryImpact:
    return _impact_schema(_run(session, lambda: gateway.category_impact(session, key)))


@router.post("/taxonomy/categories", response_model=schemas.Category, status_code=201)
def create_category(body: schemas.CategoryCreate, session: SessionDep) -> schemas.Category:
    cat = _run(session, lambda: gateway.create_category(session, body.name, body.subcategory_names))
    session.commit()
    return _category_schema(session, cat)


@router.post("/taxonomy/categories/reorder", response_model=list[schemas.Category])
def reorder_categories(
    body: schemas.CategoryReorder, session: SessionDep
) -> list[schemas.Category]:
    cats = _run(session, lambda: gateway.reorder_categories(session, body.keys))
    session.commit()
    return [_category_schema(session, cat) for cat in cats]


@router.patch("/taxonomy/categories/{key}", response_model=schemas.Category)
def update_category(
    key: str, body: schemas.CategoryUpdate, session: SessionDep
) -> schemas.Category:
    cat = _run(session, lambda: gateway.update_category(session, key, name=body.name, key=body.key))
    session.commit()
    return _category_schema(session, cat)


@router.delete("/taxonomy/categories/{key}", response_model=schemas.Category)
def archive_category(
    key: str,
    session: SessionDep,
    reassign_category: str | None = None,
    reassign_subcategory: str | None = None,
) -> schemas.Category:
    cat = _run(
        session,
        lambda: gateway.archive_category(
            session,
            key,
            reassign_category=reassign_category,
            reassign_subcategory=reassign_subcategory,
        ),
    )
    session.commit()
    return _category_schema(session, cat, include_archived=True)


@router.post("/taxonomy/categories/{key}/restore", response_model=schemas.Category)
def restore_category(key: str, session: SessionDep) -> schemas.Category:
    cat = _run(session, lambda: gateway.restore_category(session, key))
    session.commit()
    return _category_schema(session, cat)


@router.delete("/taxonomy/categories/{key}/permanent", status_code=204)
def delete_category_permanently(key: str, session: SessionDep) -> None:
    _run(session, lambda: gateway.delete_custom_category(session, key))
    session.commit()


@router.post("/taxonomy/categories/{key}/merge", response_model=schemas.Category)
def merge_category(
    key: str, body: schemas.CategoryMergeRequest, session: SessionDep
) -> schemas.Category:
    cat = _run(session, lambda: gateway.merge_category(session, key, body.into_key))
    session.commit()
    return _category_schema(session, cat, include_archived=True)


@router.post(
    "/taxonomy/categories/{key}/subcategories", response_model=schemas.Subcategory, status_code=201
)
def create_subcategory(
    key: str, body: schemas.SubcategoryCreate, session: SessionDep
) -> schemas.Subcategory:
    sub = _run(session, lambda: gateway.create_subcategory(session, key, body.name))
    session.commit()
    return _subcategory_schema(sub)


@router.patch("/taxonomy/subcategories/{subcategory_id}", response_model=schemas.Subcategory)
def update_subcategory(
    subcategory_id: int, body: schemas.SubcategoryUpdate, session: SessionDep
) -> schemas.Subcategory:
    sub = _run(
        session,
        lambda: gateway.update_subcategory(
            session, subcategory_id, name=body.name, category_key=body.category_key, key=body.key
        ),
    )
    session.commit()
    return _subcategory_schema(sub)


@router.delete("/taxonomy/subcategories/{subcategory_id}", response_model=schemas.Subcategory)
def archive_subcategory(
    subcategory_id: int, session: SessionDep, reassign_to_id: int | None = None
) -> schemas.Subcategory:
    sub = _run(
        session,
        lambda: gateway.archive_subcategory(session, subcategory_id, reassign_to_id=reassign_to_id),
    )
    session.commit()
    return _subcategory_schema(sub)


@router.post("/taxonomy/subcategories/{subcategory_id}/restore", response_model=schemas.Subcategory)
def restore_subcategory(subcategory_id: int, session: SessionDep) -> schemas.Subcategory:
    sub = _run(session, lambda: gateway.restore_subcategory(session, subcategory_id))
    session.commit()
    return _subcategory_schema(sub)


@router.delete("/taxonomy/subcategories/{subcategory_id}/permanent", status_code=204)
def delete_subcategory_permanently(subcategory_id: int, session: SessionDep) -> None:
    _run(session, lambda: gateway.delete_custom_subcategory(session, subcategory_id))
    session.commit()


@router.post("/taxonomy/subcategories/{subcategory_id}/approve", response_model=schemas.Subcategory)
def approve_subcategory(subcategory_id: int, session: SessionDep) -> schemas.Subcategory:
    sub = crud.get_subcategory(session, subcategory_id)
    if sub is None:
        raise HTTPException(status_code=404, detail="subcategory not found")
    _run(session, lambda: gateway.approve_subcategory(session, subcategory_id))
    session.commit()
    session.refresh(sub)
    return _subcategory_schema(sub)


@router.post("/taxonomy/subcategories/{subcategory_id}/merge", response_model=schemas.Subcategory)
def merge_subcategory(
    subcategory_id: int, body: schemas.MergeRequest, session: SessionDep
) -> schemas.Subcategory:
    sub = crud.get_subcategory(session, subcategory_id)
    if sub is None:
        raise HTTPException(status_code=404, detail="subcategory not found")
    _run(session, lambda: gateway.merge_subcategory(session, subcategory_id, into_id=body.into_id))
    session.commit()
    session.refresh(sub)
    return _subcategory_schema(sub)
