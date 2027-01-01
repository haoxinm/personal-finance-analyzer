"""Issuer detection by template matching (§2f.4, A24).

A plain substring search over ``issuers.match_terms`` — deliberately so: inspectable, debuggable,
fixable by editing one list. It is scoped to the **non-table region of page 1** (`match_issuer`
reuses `layout.locate_table_bands`, P0-7) because bank names appear constantly *inside*
transaction descriptions (``PAYMENT TO CHASE``, ``ZELLE FROM BOFA``); a whole-document search
would confidently misattribute the issuer of a statement that merely mentions another bank.

Matching normalizes both the page text and every candidate term to two forms — casefolded,
punctuation-stripped, whitespace-collapsed (*spaced*) and additionally space-removed (*compact*) —
so a user-entered ``jp morgan chase`` matches a printed ``JPMorgan Chase`` even though the two
disagree about where the space goes; only the compact form lines up in that case. The longest
matching term (by either form) wins; a tie between two different issuers' longest matches is
**not** resolved — an ambiguous statement gets no auto-selected issuer (§2f.4's ``jpmorgan chase``
vs. bare ``chase`` example, and the "two issuers at comparable length" case).

A term only matches **whole words**: it must start and end on a word boundary of the page text
(in the compact form too), so ``chase`` no longer matches inside ``PURCHASES`` — a substring
search made every statement with a "Purchases" summary line look like a Chase statement.

Issuers also carry ``learned_terms`` (`Issuer.learned_terms`): distinctive identifiers (the web
domain, customer-service phone number) lifted from statements the user manually assigned to the
issuer (`derive_learned_terms`, `learn_from_text`). They are matched like ``match_terms`` but
weigh `LEARNED_TERM_BONUS` more, so a correction outranks a short generic term. A tie on score
falls back to the number of distinct matching terms, and only then to "ambiguous".

This module is local-only twice over: it never imports an HTTP client (I3) and it never sends an
issuer name or `match_terms` anywhere (I1b) — matching happens entirely on this machine.
"""

from __future__ import annotations

import json
import re
from collections.abc import Sequence

from sqlalchemy import select
from sqlalchemy.orm import Session

from personal_finance_analyzer.core.types import ExtractedDoc
from personal_finance_analyzer.db.models import Issuer
from personal_finance_analyzer.ingest.layout import TableBand, cluster_rows

_PUNCT_RE = re.compile(r"[^\w\s]", re.UNICODE)
_WS_RE = re.compile(r"\s+")

#: Added to the length of a learned term's match: what the user taught outranks a short generic
#: term of the issuer's own (``chase``) that happens to be shorter than the learned identifier.
LEARNED_TERM_BONUS = 20

#: At most this many terms are learned per issuer (oldest kept, newest dropped past the cap).
MAX_LEARNED_TERMS = 12

_DOMAIN_RE = re.compile(
    r"\b(?:www\.)?([a-z0-9][a-z0-9-]{3,}[a-z0-9])\.(?:com|net|org|bank|us|co)\b"
)
_PHONE_RE = re.compile(r"(?<![\d])(?:1[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}(?![\d])")


#: A single-word term shorter than this only matches within one printed word.
_MIN_SPLIT_SPAN = 8

#: Domains that belong to other parties (payment networks and processors, mail providers, big
#: merchants and platforms) and so never identify the issuer of a statement that mentions them.
GENERIC_DOMAINS = frozenset(
    {
        "mastercard", "visa", "americanexpress", "amex", "paypal", "venmo", "zellepay",
        "zelle", "cashapp", "stripe", "squareup", "applepay", "googlepay", "gmail", "googlemail",
        "yahoo", "outlook", "hotmail", "live", "msn", "aol", "icloud", "protonmail", "proton",
        "comcast", "verizon", "amazon", "apple", "google", "microsoft", "facebook", "netflix",
        "walmart", "target", "ebay", "paypalobjects", "adobe", "linkedin", "twitter", "instagram",
        "youtube", "irs", "usps", "fico", "experian", "equifax", "transunion", "annualcreditreport",
        "consumerfinance", "fdic", "example",
    }
)  # fmt: skip


def _normalize(text: str) -> tuple[str, str]:
    """Return ``(spaced, compact)``: casefolded, punctuation-stripped, whitespace-collapsed, and
    that same result again with every space removed."""
    spaced = _WS_RE.sub(" ", _PUNCT_RE.sub(" ", text.casefold())).strip()
    compact = spaced.replace(" ", "")
    return spaced, compact


def non_table_page_one_text(doc: ExtractedDoc, table_bands: Sequence[TableBand]) -> str:
    """Return page 1's text, excluding every row inside a located table band (§2f.4 step 2).

    Falls back to the full page-1 text when no table band was located on it (an unusual
    statement with no recognizable table on its first page): searching the whole page is still
    safer than refusing to match at all, and no table means no in-description false positives to
    guard against in the first place.
    """
    page_one = next((p for p in doc.pages if p.page_number == 1), None)
    if page_one is None:
        return ""
    excluded_rows = {
        row_index for band in table_bands if band.page_number == 1 for row_index in band.row_indices
    }
    if not excluded_rows:
        return page_one.text
    rows = cluster_rows(page_one.words)
    return "\n".join(row.text for i, row in enumerate(rows) if i not in excluded_rows)


def _boundaries(spaced_text: str) -> tuple[set[int], set[int]]:
    """Word start and end offsets of ``spaced_text`` in its space-removed (compact) form."""
    starts: set[int] = set()
    ends: set[int] = set()
    offset = 0
    for word in spaced_text.split(" "):
        starts.add(offset)
        offset += len(word)
        ends.add(offset)
    return starts, ends


def _term_matches(
    term_spaced: str,
    term_compact: str,
    spaced_text: str,
    compact_text: str,
    bounds: tuple[set[int], set[int]],
) -> int:
    """Length of the match of one term in the text (0 for none), whole words only."""
    best = 0
    if term_spaced and f" {term_spaced} " in f" {spaced_text} ":
        best = len(term_spaced)
    if term_compact and len(term_compact) > best:
        starts, ends = bounds
        at = compact_text.find(term_compact)
        while at != -1:
            end = at + len(term_compact)
            if at in starts and end in ends:
                spans = sum(1 for st in starts if at <= st < end)
                # A short single-word term (``chase``) must not be assembled from fragments of
                # a split word (``CH ASE``); a long one (a domain, ``bankofamerica``) may span
                # the words of the printed name.
                if spans == 1 or " " in term_spaced or len(term_compact) >= _MIN_SPLIT_SPAN:
                    best = len(term_compact)
                    break
            at = compact_text.find(term_compact, at + 1)
    return best


def match_issuer(
    session: Session, doc: ExtractedDoc, table_bands: Sequence[TableBand]
) -> int | None:
    """Return the `issuers.id` with the best whole-word match among its `match_terms`, name and
    learned terms in ``doc``'s page-1, non-table text, or `None` when nothing matches or two
    issuers tie (§2f.4, A24).

    The score is the longest matching term's length (plus `LEARNED_TERM_BONUS` for a learned
    term); equal scores are broken by how many distinct terms matched, and only a tie on both is
    ambiguous. Never raises: an issuer with unparsable JSON is skipped rather than aborting
    matching for every other issuer.
    """
    text = non_table_page_one_text(doc, table_bands)
    spaced_text, compact_text = _normalize(text)
    if not spaced_text:
        return None
    bounds = _boundaries(spaced_text)

    scored: list[tuple[int, int, int]] = []  # (score, matching term count, issuer_id)
    for issuer in session.execute(select(Issuer).order_by(Issuer.id)).scalars():
        score, count = _issuer_score(issuer, spaced_text, compact_text, bounds)
        if score > 0:
            scored.append((score, count, issuer.id))

    if not scored:
        return None
    scored.sort(reverse=True)
    if len(scored) > 1 and scored[1][:2] == scored[0][:2]:
        return None  # ambiguous: two issuers matched equally well
    return scored[0][2]


def _json_list(raw: str | None) -> list[str]:
    try:
        value = json.loads(raw or "[]")
    except (json.JSONDecodeError, TypeError):
        return []
    return [str(t) for t in value] if isinstance(value, list) else []


def issuer_learned_terms(issuer: Issuer) -> list[str]:
    return _json_list(issuer.learned_terms)


def clean_terms(terms: Sequence[str], *, limit: int = MAX_LEARNED_TERMS) -> list[str]:
    """Strip, drop empties, dedupe case-insensitively (first spelling wins) and cap at ``limit``."""
    seen: set[str] = set()
    out: list[str] = []
    for term in terms:
        cleaned = term.strip()
        if cleaned and cleaned.casefold() not in seen:
            seen.add(cleaned.casefold())
            out.append(cleaned)
    return out[:limit]


def _issuer_score(
    issuer: Issuer,
    spaced_text: str,
    compact_text: str,
    bounds: tuple[set[int], set[int]],
) -> tuple[int, int]:
    """``(best score, number of matching distinct terms)`` of ``issuer`` against the text."""
    best = 0
    count = 0
    seen: set[str] = set()
    weighted = [(t, 0) for t in {issuer.name, *_json_list(issuer.match_terms)}]
    weighted += [(t, LEARNED_TERM_BONUS) for t in issuer_learned_terms(issuer)]
    for term, bonus in weighted:
        term_spaced, term_compact = _normalize(term)
        if not term_compact or term_compact in seen:
            continue
        length = _term_matches(term_spaced, term_compact, spaced_text, compact_text, bounds)
        if length:
            seen.add(term_compact)
            count += 1
            best = max(best, length + bonus)
    return best, count


def learnable_page_one_text(doc: ExtractedDoc, table_bands: Sequence[TableBand]) -> str:
    """Page 1's non-table text for learning, or ``""`` when no table band was located anywhere in
    the document: the statement's table was not recognised, so page 1 may be full of transaction
    text, and the identifiers of other parties in it (payment networks, processors) must never be
    taught to an issuer. (A table on a later page leaves page 1 a summary page: safe to learn.)"""
    if not table_bands:
        return ""
    return non_table_page_one_text(doc, table_bands)


def _canonical_phone(raw: str) -> str | None:
    digits = re.sub(r"\D", "", raw)
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    if len(digits) != 10:
        return None
    return f"{digits[:3]}-{digits[3:6]}-{digits[6:]}"


def _is_email_part(text: str, start: int) -> bool:
    """Does the whitespace-delimited token containing offset ``start`` contain an ``@`` before it?"""
    token_start = max(text.rfind(" ", 0, start), text.rfind("\n", 0, start)) + 1
    return "@" in text[token_start:start]


def derive_learned_terms(text: str) -> list[str]:
    """Distinctive identifiers in a statement's page-1 non-table ``text``: web domains
    (``www.bankofamerica.com`` -> ``bankofamerica``) and phone numbers (``800-555-0100``, the
    country code dropped). Generic domains (`GENERIC_DOMAINS`) and the domain of an email address
    are skipped: they belong to other parties. These identify the issuer far better than generic
    words, and survive a user typing a short nickname as the issuer's only term."""
    lowered = text.casefold()
    found: list[str] = []
    for match in _DOMAIN_RE.finditer(lowered):
        if match.group(1) in GENERIC_DOMAINS or _is_email_part(lowered, match.start()):
            continue
        found.append(match.group(1))
    for match in _PHONE_RE.finditer(lowered):
        phone = _canonical_phone(match.group(0))
        if phone is not None:
            found.append(phone)
    unique: dict[str, str] = {}
    for term in found:
        unique.setdefault(_normalize(term)[1], term)
    return list(unique.values())


def learn_from_text(
    session: Session,
    issuer: Issuer,
    text: str,
    *,
    previously_detected_issuer_id: int | None = None,
) -> list[str]:
    """Teach ``issuer`` the distinctive identifiers in ``text`` (a statement the user assigned to
    it by hand). Skips an identifier another issuer already claims, never exceeds
    `MAX_LEARNED_TERMS`, never touches the user's own `match_terms`. For an explicit correction,
    `previously_detected_issuer_id` lets a learned-only term from that issuer transfer when it is
    present in this statement and the corrected issuer already claims or successfully learns it;
    manual names and match terms remain protected, and a full target list leaves the source term
    in place. Returns newly added terms; does not commit."""
    existing = issuer_learned_terms(issuer)
    target_manual = {issuer.name, *_json_list(issuer.match_terms)}
    known = {_normalize(t)[1] for t in [*existing, *target_manual]}
    candidates = derive_learned_terms(text)
    previous = (
        session.get(Issuer, previously_detected_issuer_id)
        if previously_detected_issuer_id is not None and previously_detected_issuer_id != issuer.id
        else None
    )
    claimed: set[str] = set()
    for other in session.execute(select(Issuer).where(Issuer.id != issuer.id)).scalars():
        claimed.update(
            _normalize(t)[1]
            for t in [
                other.name,
                *_json_list(other.match_terms),
                *(
                    []
                    if previous is not None and other.id == previous.id
                    else issuer_learned_terms(other)
                ),
            ]
        )
    added = [
        t for t in candidates if _normalize(t)[1] not in known and _normalize(t)[1] not in claimed
    ]
    room = MAX_LEARNED_TERMS - len(existing)
    added = added[: max(room, 0)]
    if added:
        issuer.learned_terms = json.dumps([*existing, *added])

    # A manual correction can repair a term learned by the issuer detection just overruled. Move
    # only identifiers visible in this statement, and only learned-only ownership: names and
    # explicit match_terms are user-maintained and remain untouched. Transfer only when the target
    # already owns the term or actually acquired it; a full learned-term list must not erase the
    # old owner's only copy of a useful identifier.
    if previous is not None:
        transferable = known | {_normalize(t)[1] for t in added}
        candidates_norm = {_normalize(t)[1] for t in candidates}
        protected = {_normalize(t)[1] for t in [previous.name, *_json_list(previous.match_terms)]}
        previous_terms = issuer_learned_terms(previous)
        remaining = [
            term
            for term in previous_terms
            if not (
                _normalize(term)[1] in candidates_norm
                and _normalize(term)[1] in transferable
                and _normalize(term)[1] not in protected
            )
        ]
        if remaining != previous_terms:
            previous.learned_terms = json.dumps(remaining)
    return added


def learn_from_text_with_change(
    session: Session,
    issuer: Issuer,
    text: str,
    *,
    previously_detected_issuer_id: int | None = None,
) -> tuple[list[str], bool]:
    """Learn from an explicit correction and report additions or a learned-term transfer."""
    before = issuer.learned_terms
    previous = (
        session.get(Issuer, previously_detected_issuer_id)
        if previously_detected_issuer_id is not None
        else None
    )
    previous_before = previous.learned_terms if previous is not None else None
    added = learn_from_text(
        session,
        issuer,
        text,
        previously_detected_issuer_id=previously_detected_issuer_id,
    )
    changed = issuer.learned_terms != before or (
        previous is not None and previous.learned_terms != previous_before
    )
    return added, changed
