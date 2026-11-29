"""Parser registry (P1-B).

Discovers every built-in `StatementParser` under `personal_finance_analyzer.ingest.parsers` (one layout per
module: `layout_a_credit`, `layout_b_credit`, `layout_c_credit`, `layout_d_bank`, ...) plus any
third-party parser registered under the ``personal_finance_analyzer.parsers`` entry-point group, so an
external package can add issuer support without a PR to this repository.

`select()` picks the highest `detect()` score above ``0.5``; otherwise it falls back to the
generic parser (`personal_finance_analyzer.ingest.parsers.generic_table.generic_table`), which is never part
of the scored candidate pool — it is the guaranteed default, not a competitor (§2d.2, D3).
"""

from __future__ import annotations

import importlib
import pkgutil
from collections.abc import Callable, Sequence
from importlib.metadata import entry_points

from personal_finance_analyzer.core.logging import get_logger
from personal_finance_analyzer.core.types import ExtractedDoc, StatementParser
from personal_finance_analyzer.ingest.parsers.generic_table import generic_table

logger = get_logger("ingest.registry")

#: Entry-point group third-party packages register parsers under (`pyproject.toml`
#: ``[project.entry-points."personal_finance_analyzer.parsers"]``).
ENTRY_POINT_GROUP = "personal_finance_analyzer.parsers"

#: The group third-party packages registered under before the product was renamed. Still loaded,
#: with a deprecation warning, so a plugin that has not been updated keeps working.
LEGACY_ENTRY_POINT_GROUP = "spend_analyzer.parsers"

#: A parser must score strictly above this to be selected over the generic fallback.
DETECT_THRESHOLD = 0.5

#: Descriptive, shape-based default labels for the built-in templates (never an issuer name).
#: A user may set their own display name per template (`GET/PUT/DELETE /api/parsers`); the stable
#: id never changes.
DEFAULT_LABELS: dict[str, str] = {
    "layout_a_credit": "Sectioned credit card, dual dates, ref # columns",
    "layout_b_credit": "Credit card, ACCOUNT ACTIVITY table + interest table, one date",
    "layout_c_credit": "Credit card, repeating header rows, merchant category",
    "layout_d_bank": "Bank / debit statement, debit and credit columns, running balance",
    "layout_e_credit": "Sectioned credit card, dual dates, ref # columns, two-line header",
    "layout_f_credit": "Credit card, sale/post dates, holder headings, rewards sidebar",
    "layout_g_credit": "Credit card, per-holder sections, month-name dates",
    "layout_h_credit": "Credit card activity page, one date, no summary block",
    "layout_i_credit": "Credit card, category column, 2-digit-year dates",
    "generic_table": "Generic table (auto-detect)",
    "llm": "LLM",
    "auto": "Auto-detect (best template)",
}

#: Pseudo extractor id meaning "pick the best built-in template for this document". It is accepted
#: wherever an extractor id is (confirm, extract, re-import, an issuer's default) but is resolved to
#: the real winning parser before anything is recorded on a statement.
AUTO_EXTRACTOR_ID = "auto"

#: A template scoring at least this is trusted outright: user layout specs are not even consulted.
#: (This is the §3.12a confidence bar; `pipeline.CONFIDENT_SCORE_THRESHOLD` is this constant.)
TEMPLATE_CONFIDENT_SCORE = 0.8


def default_label(parser_id: str) -> str:
    """The descriptive default label of ``parser_id``; an unknown (third-party) id is humanised."""
    known = DEFAULT_LABELS.get(parser_id)
    if known is not None:
        return known
    words = parser_id.split("_")
    return " ".join(
        w.upper() if len(w) == 1 else (w.capitalize() if i == 0 else w) for i, w in enumerate(words)
    )


#: Modules under `ingest.parsers` that are not scored layout parsers, so they never compete with
#: the layout parsers for `select()` and are never double-counted as both "built-in" and
#: "fallback".
_EXCLUDED_MODULES = frozenset({"generic_table"})


def discover_builtin_parsers() -> tuple[StatementParser, ...]:
    """Scan `personal_finance_analyzer.ingest.parsers` for module-level objects implementing
    `StatementParser`, excluding the generic fallback module itself.

    A module that fails to import is skipped with a warning rather than crashing discovery for
    every other parser.
    """
    import personal_finance_analyzer.ingest.parsers as parsers_pkg

    found: list[StatementParser] = []
    for module_info in pkgutil.iter_modules(
        parsers_pkg.__path__, prefix=f"{parsers_pkg.__name__}."
    ):
        module_name = module_info.name.rsplit(".", 1)[-1]
        if module_name in _EXCLUDED_MODULES or module_name.startswith("_"):
            continue
        try:
            module = importlib.import_module(module_info.name)
        except Exception:  # one broken layout module must not disable the rest
            logger.warning("failed to import parser module %r", module_info.name, exc_info=True)
            continue
        for attr_name in dir(module):
            if attr_name.startswith("_"):
                continue
            obj = getattr(module, attr_name)
            if _looks_like_parser(obj):
                found.append(obj)
    return tuple(found)


def discover_entrypoint_parsers() -> tuple[StatementParser, ...]:
    """Load third-party parsers registered under the ``personal_finance_analyzer.parsers`` entry-point
    group, and (with a deprecation warning) under its pre-rename name ``spend_analyzer.parsers``.
    A broken or non-conforming entry point is skipped with a warning, never raised. An entry point
    registered under both groups loads once."""
    found: list[StatementParser] = []
    seen: set[tuple[str, str]] = set()
    current = list(entry_points(group=ENTRY_POINT_GROUP))
    legacy = list(entry_points(group=LEGACY_ENTRY_POINT_GROUP))
    for ep in legacy:
        logger.warning(
            "parser entry point %r (%s) is registered under the deprecated group %r; register it "
            "under %r instead (the old group will stop being read in a future release)",
            ep.name,
            ep.value,
            LEGACY_ENTRY_POINT_GROUP,
            ENTRY_POINT_GROUP,
        )
    for ep in (*current, *legacy):
        if (ep.name, ep.value) in seen:
            continue
        seen.add((ep.name, ep.value))
        try:
            obj = ep.load()
        except Exception:  # a broken third-party entry point must not crash startup
            logger.warning("failed to load parser entry point %r", ep.name, exc_info=True)
            continue
        if _looks_like_parser(obj):
            found.append(obj)
        else:
            logger.warning(
                "entry point %r (%s) does not implement StatementParser", ep.name, ep.value
            )
    return tuple(found)


def discover_all_parsers() -> tuple[StatementParser, ...]:
    """Every built-in plus every third-party parser, in that order. Does not include the generic
    fallback (see module docstring)."""
    return discover_builtin_parsers() + discover_entrypoint_parsers()


def _looks_like_parser(obj: object) -> bool:
    return not isinstance(obj, type) and isinstance(obj, StatementParser)


def _safe_detect(parser: StatementParser, doc: ExtractedDoc) -> float:
    """Call `parser.detect(doc)`, treating an exception as a score of ``0.0`` (§3.1: `detect()`
    must not raise, but the registry does not trust that promise) and logging a warning."""
    try:
        return parser.detect(doc)
    except Exception:  # a raising detect() must not crash selection
        logger.warning("parser %r raised in detect(); scoring 0.0", parser.id, exc_info=True)
        return 0.0


def select(doc: ExtractedDoc, parsers: Sequence[StatementParser] | None = None) -> StatementParser:
    """Select the parser for ``doc``.

    Args:
        doc: the extracted document to score parsers against.
        parsers: candidate parsers to score, defaulting to `discover_all_parsers()`. The generic
            fallback is never part of this pool and is not accepted here — it is always the
            result when no candidate scores above `DETECT_THRESHOLD`.

    Returns:
        The candidate with the highest `detect()` score, if that score is strictly greater than
        `DETECT_THRESHOLD`; otherwise the generic fallback parser. A candidate whose `detect()`
        raises is scored ``0.0`` rather than crashing selection.
    """
    candidates = parsers if parsers is not None else discover_all_parsers()

    best: StatementParser | None = None
    best_score = 0.0
    for parser in candidates:
        score = _safe_detect(parser, doc)
        if best is None or score > best_score:
            best, best_score = parser, score

    if best is not None and best_score > DETECT_THRESHOLD:
        return best
    return generic_table


def select_template_first(
    doc: ExtractedDoc,
    templates: Sequence[StatementParser],
    specs: Callable[[], Sequence[StatementParser]],
) -> StatementParser:
    """Auto-detect policy: built-in templates first, user layout specs only as a backstop.

    A spec's `detect()` is a hand-set constant (often 0.9-0.99), so pooling it with the templates
    lets it outvote a template that actually matches the document. Instead the templates are
    scored first; when the best one scores at least `TEMPLATE_CONFIDENT_SCORE` it wins and
    ``specs`` (a lazy factory, so no spec is built) is never called. Otherwise the specs are
    scored too and the best overall wins, a template winning ties. Anything at or below
    `DETECT_THRESHOLD` yields the generic fallback.
    """
    best: StatementParser | None = None
    best_score = 0.0
    for parser in templates:
        score = _safe_detect(parser, doc)
        if best is None or score > best_score:
            best, best_score = parser, score
    if best is not None and best_score >= TEMPLATE_CONFIDENT_SCORE:
        return best
    for parser in specs():
        score = _safe_detect(parser, doc)
        if best is None or score > best_score:  # strict: a template wins ties
            best, best_score = parser, score
    if best is not None and best_score > DETECT_THRESHOLD:
        return best
    return generic_table
