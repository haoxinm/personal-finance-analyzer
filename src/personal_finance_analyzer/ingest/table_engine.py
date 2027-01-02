"""Header-anchored statement-table engine shared by the seed layouts and the generic parser.

Where `layout.locate_table_bands` infers a table from the *shape of its data rows* (and needs at
least three of them), this module anchors on the table's **column-header row(s)**: it recognises
column roles from the header vocabulary (date, post date, description, amount, debit, credit,
reference, account, category, ...), including headers stacked over two or three lines, and then
reads every row beneath. That is what makes extra columns, a blank date column, month-name dates,
section headings, per-holder headings, wrapped descriptions and a sidebar to the right of the
amount column tractable.

Also here (never re-implemented elsewhere):

- `repair_words`: OCR spacing repair for money and date tokens (``15 .00``, ``07/1 6``,
  ``08 /11``, ``$ 200.00``), applied to word lists before rows are clustered.
- `resolve_period`: the statement period, from a full period, a month-day range, or a statement
  date plus billing-cycle length; failing that, a year-only hint.
- section-based sign inference for layouts that print credits as unsigned amounts.

Money is parsed only through `layout.parse_money`; amounts are signed integer cents, positive =
money leaving the user (I5). No bank name appears here: layouts are recognised by structure.
"""

from __future__ import annotations

import re
import statistics
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date, timedelta

from personal_finance_analyzer.core.errors import ParserError, UnsupportedLayoutError
from personal_finance_analyzer.core.types import (
    AccountHint,
    ExtractedDoc,
    KindHint,
    ParsedStatement,
    RawTransaction,
    Word,
)
from personal_finance_analyzer.ingest.layout import (
    CENT_AMOUNT_PATTERN,
    PartialDate,
    Row,
    extract_period_and_balances,
    infer_year,
    is_page_marker,
    parse_date,
    parse_money,
    signed_debit_credit,
)

# --------------------------------------------------------------------------------------------
# Token shapes
# --------------------------------------------------------------------------------------------

#: A printed amount: cents are always present, so a bare reference or account number
#: (``5172``, ``916873930``) is never mistaken for money.
_MONEY_TOKEN_RE = re.compile(
    rf"^\(?(?:[-\u2212]\$?|\$[-\u2212]?)?{CENT_AMOUNT_PATTERN}\)?[-\u2212]?(?:CR)?$",
    re.I,
)
_NUMERIC_DATE_RE = re.compile(r"^\d{1,2}/\d{1,2}(?:/\d{2,4})?$")
#: Numeric (slash) date formats read by default: US order, as the seed layouts print them.
DEFAULT_DATE_FORMATS: tuple[str, ...] = ("%m/%d/%Y", "%m/%d/%y", "%m/%d")


def engine_date_formats(hints: Sequence[str] | None) -> tuple[str, ...]:
    """The numeric-date formats the engine tries, from the configured date-format hints.

    Only slash-separated numeric formats apply (month-name dates have their own path); each one
    with a four-digit year also gets its two-digit-year twin right after it, so ``%d/%m/%Y`` reads
    ``05/06/26`` day-first as well. No usable hint means the US-order defaults."""
    out: list[str] = []
    for fmt in hints or ():
        if "/" not in fmt or fmt in out:
            continue
        out.append(fmt)
        twin = fmt.replace("%Y", "%y")
        if twin != fmt and twin not in out:
            out.append(twin)
    return tuple(out) or DEFAULT_DATE_FORMATS


_MONTHS = {
    name: i
    for i, name in enumerate(
        ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"),
        start=1,
    )
}
_MONTH_WORD_RE = re.compile(r"^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?$", re.I)
_DAY_WORD_RE = re.compile(r"^\d{1,2},?$")
_YEAR_WORD_RE = re.compile(r"^(?:19|20)\d{2}$")
_FX_LINE_RE = re.compile(
    rf"^(?P<amount>{CENT_AMOUNT_PATTERN})\s+(?P<currency>[A-Z]{{3}})"
    r"(?:\s*[Xx@]\s*(?P<rate>\d+(?:\.\d*)?|\.\d+))?\s*$"
)
# Layout C prefixes the amount with FX and labels the optional exchange rate.
PREFIXED_FX_LINE_RE = re.compile(
    rf"^FX\s+(?P<amount>{CENT_AMOUNT_PATTERN})\s+(?P<currency>[A-Z]{{3}})"
    r"(?:\s+RATE\s+(?P<rate>\d+(?:\.\d+)?))?$"
)

# OCR repair patterns: (left, right) word pairs that are really one token.
_MONEY_LEFT_RE = re.compile(r"^[-(]?\$?[\d,]*\d$")
_MONEY_DOT_RE = re.compile(r"^[-(]?\$?(?:[\d,]*\d)?\.$")
_DATE_LEFT_RE = re.compile(r"^\d{1,2}(?:/\d{0,2})?$")
_JOIN_GAP = 8.0
_CURRENCY_JOIN_GAP = 12.0


def is_money_token(text: str) -> bool:
    return _MONEY_TOKEN_RE.match(text) is not None


def _gap(a: Word, b: Word) -> float:
    return b.x0 - a.x1


def _joinable(a: Word, b: Word) -> bool:
    at, bt = a.text.replace("\u2212", "-"), b.text.replace("\u2212", "-")
    gap = _gap(a, b)
    if gap > _CURRENCY_JOIN_GAP or gap < -1.0:
        return False
    if (at, bt) in {("$", "-"), ("-", "$"), ("(", "$")}:
        return True
    if at in ("$", "-$", "$-", "($", "-") and re.match(
        r"^[-$]?(?:\d[\d,]*(?:\.\d{0,2})?|\.\d{0,2})\)?$", bt
    ):
        return at != "-" or is_money_token(bt) or bt.startswith("$")
    if gap > _JOIN_GAP:
        return False
    if _MONEY_LEFT_RE.match(at) and re.match(r"^\.\d{0,2}\)?-?$", bt):
        return True
    if _MONEY_DOT_RE.match(at) and re.match(r"^\d{1,2}\)?-?$", bt):
        return True
    if _MONEY_LEFT_RE.match(at) and re.match(r"^,\d{3}(?:\.\d{1,2})?$", bt):
        return True
    if is_money_token(at) and (bt.upper() == "CR" or (bt == ")" and at.startswith("("))):
        return True
    if _DATE_LEFT_RE.match(at) and re.match(r"^/\d{1,2}(?:/\d{2,4})?$", bt):
        return True
    if re.match(r"^\d{1,2}/\d{0,1}$", at) and re.match(r"^\d{1,2}$", bt):
        return len(at) + len(bt) <= 5
    return False


def repair_words(words: Sequence[Word]) -> tuple[Word, ...]:
    """Merge adjacent words that OCR split inside one money or date token.

    ``15 .00`` / ``29 . 85`` -> ``15.00`` / ``29.85``; ``07/1 6`` -> ``07/16``; ``08 /11`` ->
    ``08/11``; ``$ 200.00`` -> ``$200.00``. Only these narrow shapes merge, so ordinary
    description words are never glued together. Words are expected on one visual line; the input
    may span many lines (merging only joins words whose vertical positions agree).
    """
    ordered = sorted(words, key=lambda w: (round(w.top), w.x0))
    out: list[Word] = []
    i = 0
    while i < len(ordered):
        cur = ordered[i]
        i += 1
        while i < len(ordered):
            nxt = ordered[i]
            if abs(nxt.top - cur.top) > 2.0 or not _joinable(cur, nxt):
                break
            joined = cur.text + nxt.text
            if joined.startswith(("$-", "$\u2212")):
                joined = "-$" + joined[2:]  # ``$ -12.12`` -> ``-$12.12``
            cur = Word(
                text=joined,
                x0=cur.x0,
                x1=nxt.x1,
                top=min(cur.top, nxt.top),
                bottom=max(cur.bottom, nxt.bottom),
            )
            i += 1
        out.append(cur)
    return tuple(out)


# --------------------------------------------------------------------------------------------
# Rows (a looser clustering than layout.cluster_rows: amount and label may sit a few points apart)
# --------------------------------------------------------------------------------------------


def _cluster(words: Sequence[Word]) -> tuple[Row, ...]:
    if not words:
        return ()
    heights = [w.bottom - w.top for w in words if w.bottom > w.top]
    tol = 0.6 * (statistics.median(heights) if heights else 10.0)
    groups: list[list[Word]] = []
    anchor = 0.0
    for word in sorted(words, key=lambda w: w.top):
        if groups and abs(word.top - anchor) <= tol:
            groups[-1].append(word)
        else:
            groups.append([word])
            anchor = word.top
    rows = []
    for group in groups:
        ordered = sorted(group, key=lambda w: w.x0)
        rows.append(
            Row(
                words=tuple(ordered),
                top=min(w.top for w in ordered),
                bottom=max(w.bottom for w in ordered),
                text=" ".join(w.text for w in ordered),
            )
        )
    return tuple(rows)


# --------------------------------------------------------------------------------------------
# Header recognition
# --------------------------------------------------------------------------------------------

_LABEL_ROLES: tuple[tuple[re.Pattern[str], str], ...] = tuple(
    (re.compile(p, re.I), role)
    for p, role in (
        (r"^(trans(action)?|sale|purchase)\.? ?date$", "trans_date"),
        (r"^(post(ing|ed)?)\.? ?date$", "post_date"),
        (r"^date( of transaction)?$", "date"),
        (
            r"^(merchant name or transaction )?description$|^(transaction )?details$|^payee$",
            "description",
        ),
        (r"^\$? ?amount$", "amount"),
        (r"^(debits?|withdrawals?)$", "debit"),
        (r"^(credits?|deposits?)$", "credit"),
        (r"^(running )?balance$", "balance"),
        (r"^total$", "total"),
        (r"^reference( number| no\.?)?$", "reference"),
        (r"^account( number| no\.?)?$", "account"),
        (r"^(merchant\s*)?category$", "category"),
    )
)

_DATE_ROLES = frozenset({"trans_date", "post_date", "date"})
_MONEY_ROLES = frozenset({"amount", "debit", "credit", "balance", "total"})
_SECTION_HEADER_KINDS = {
    "paymentsandcredits": "credit",
    "purchases": "purchase",
}


def classify_label(text: str) -> str | None:
    cleaned = " ".join(text.replace("\u00a0", " ").split())
    for pattern, role in _LABEL_ROLES:
        if pattern.match(cleaned):
            return role
    return None


@dataclass(frozen=True, slots=True)
class HeaderColumn:
    role: str | None  # None = unrecognised label (kept as a column so bands stay aligned)
    label: str
    x0: float
    x1: float


@dataclass(frozen=True, slots=True)
class TableHeader:
    """A recognised column-header block: its columns, left to right, and how many printed lines
    it is stacked over."""

    columns: tuple[HeaderColumn, ...]
    stack_height: int
    page_number: int
    first_row: int
    last_row: int

    @property
    def roles(self) -> tuple[str, ...]:
        return tuple(c.role for c in self.columns if c.role is not None)

    @property
    def x_min(self) -> float:
        return min(c.x0 for c in self.columns)

    @property
    def x_max(self) -> float:
        return max(c.x1 for c in self.columns)

    def labels(self) -> tuple[str, ...]:
        return tuple(c.label for c in self.columns)

    def section_label(self) -> tuple[str, str] | None:
        for column in self.columns:
            if column.role == "description":
                kind = _SECTION_HEADER_KINDS.get("".join(column.label.lower().split()))
                if kind is not None:
                    return column.label, kind
        return None

    def is_sectioned_credit_header(self) -> bool:
        return (
            self.roles
            in {
                ("trans_date", "description", "amount"),
                ("trans_date", "description", "category", "amount"),
            }
            and self.section_label() is not None
        )


def _fragments(row: Row, *, tight: bool = False) -> list[tuple[str, float, float]]:
    """Split a header row into column fragments at wide gaps. ``tight`` splits at a gap barely
    wider than a word space, for headers whose columns sit a space-and-a-bit apart."""
    if tight:
        # Judged by glyph height, not the row's extent: a label printed a few points lower than
        # its neighbours stretches the row.
        height = statistics.median(w.bottom - w.top for w in row.words)
        thr = max(4.0, 0.45 * height)
    else:
        thr = max(5.5, 0.75 * (row.bottom - row.top))
    frags: list[list[Word]] = []
    for word in row.words:
        if frags and word.x0 - frags[-1][-1].x1 < thr:
            frags[-1].append(word)
        else:
            frags.append([word])
    return [(" ".join(w.text for w in f), f[0].x0, f[-1].x1) for f in frags]


def _stack_columns(rows: Sequence[Row], *, tight: bool = False) -> tuple[HeaderColumn, ...]:
    groups: list[dict[str, object]] = []
    for row in rows:
        for text, x0, x1 in _fragments(row, tight=tight):
            for g in groups:
                if x0 < float(g["x1"]) and float(g["x0"]) < x1:  # type: ignore[arg-type]
                    g["parts"].append(text)  # type: ignore[attr-defined]
                    g["x0"] = min(float(g["x0"]), x0)  # type: ignore[arg-type]
                    g["x1"] = max(float(g["x1"]), x1)  # type: ignore[arg-type]
                    break
            else:
                groups.append({"parts": [text], "x0": x0, "x1": x1})
    groups.sort(key=lambda g: float(g["x0"]))  # type: ignore[arg-type]
    columns = []
    for g in groups:
        label = " ".join(g["parts"])  # type: ignore[arg-type]
        columns.append(HeaderColumn(classify_label(label), label, float(g["x0"]), float(g["x1"])))  # type: ignore[arg-type]
    # Some repeating headers use the section name as the label of the description column.
    if (
        len(columns) >= 3
        and columns[0].role == "trans_date"
        and any(c.role == "amount" for c in columns[2:])
    ):
        c = columns[1]
        if c.role is None and "".join(c.label.lower().split()) in _SECTION_HEADER_KINDS:
            columns[1] = HeaderColumn("description", c.label, c.x0, c.x1)
    # Words printed to the right of the table (a sidebar) are not columns: drop trailing
    # columns that are not recognised column labels.
    while columns and columns[-1].role is None:
        columns.pop()
    return tuple(columns)


def _header_score(columns: Sequence[HeaderColumn]) -> int:
    roles = {c.role for c in columns if c.role}
    if not (roles & _DATE_ROLES) or not (roles & {"amount", "debit", "credit"}):
        return -1
    known = sum(1 for c in columns if c.role)
    return known * 2 - len(columns)


_MAX_STACK = 3
_MAX_STACK_GAP = 16.0
_MAX_STACK_BLANK = 8.0


def _stacked(upper: Row, lower: Row) -> bool:
    """Is ``lower`` the next printed line of a header whose previous line is ``upper``? Judged by
    the top-to-top distance, or by the blank space between the lines: a label printed a few points
    lower than its neighbours (``Trans.`` beside ``Post Date``) makes the row's top misleading."""
    return lower.top - upper.top <= _MAX_STACK_GAP or lower.top - upper.bottom <= _MAX_STACK_BLANK


def _best_stack(rows: Sequence[Row], i: int) -> tuple[int, int, tuple[HeaderColumn, ...]] | None:
    best: tuple[int, int, tuple[HeaderColumn, ...]] | None = None
    for h in range(1, _MAX_STACK + 1):
        if i + h > len(rows):
            break
        if h > 1 and not _stacked(rows[i + h - 2], rows[i + h - 1]):
            break
        for tight in (False, True):
            columns = _stack_columns(rows[i : i + h], tight=tight)
            score = _header_score(columns)
            if score >= 0 and (best is None or score > best[0]):
                best = (score, h, columns)
    return best


def find_headers(rows: Sequence[Row], *, page_number: int = 1) -> list[TableHeader]:
    """Locate column-header blocks (one, two or three stacked printed lines) among ``rows``.

    A heading printed just above a header row (``Fees`` over its own column labels) must not be
    swallowed into the stack: a start row is skipped when starting one row lower scores better."""
    found: list[TableHeader] = []
    i = 0
    while i < len(rows):
        best = _best_stack(rows, i)
        if best is None:
            i += 1
            continue
        nxt = _best_stack(rows, i + 1)
        if nxt is not None and nxt[0] > best[0]:
            i += 1
            continue
        _, h, columns = best
        found.append(TableHeader(columns, h, page_number, i, i + h - 1))
        i += h
    return found


# --------------------------------------------------------------------------------------------
# Sections
# --------------------------------------------------------------------------------------------

_HOLDER_PREFIX_RE = re.compile(r"^[^:]{1,60}#\d{3,6}:\s*(?P<rest>.+)$")
_HOLDER_MASK_RE = re.compile(r"#(\d{4}):")
_YEAR_TO_DATE = r"(?:year[\s\u2010-\u2015-]*to[\s\u2010-\u2015-]*date|YTD)"
_STATEMENT_DATE_LABEL = r"statement\s+(?:closing\s+)?date"
_FOOTER_RE = re.compile(rf"^(?P<page>page\s+\d+\s+of\s+\d+\s+)?{_STATEMENT_DATE_LABEL}\b", re.I)
_END_MARKER_RE = re.compile(
    rf"^(?:\d{{4}}\s*)?(?:totals?\s*)?{_YEAR_TO_DATE}\b|^\d{{4}}\s*totals\b|"
    rf"^(?:total\s*)?(?:fees|interest)\s*(?:charged\s*)?"
    rf"(?:in\s*(?:19|20)\d{{2}}|{_YEAR_TO_DATE})\b|"
    r"^interest charge calculation\b|^interest charges\s*:?$|^account messages\b|^important\b|"
    r"^(?:account|activity|balance|payment|rewards?|statement|transactions?) summary\s*:?$",
    re.I,
)
_TOTAL_LINE_RE = re.compile(r"^total\b.*\b(?:for|in) this (?:billing )?period\b", re.I)
#: A line printed under a row that is a pointer to another part of the statement, not part of the
#: transaction (``SEE DETAILS OF YOUR NEXT DIRECTPAY BELOW`` under a payment).
_POINTER_LINE_RE = re.compile(r"^see details of your next\b", re.I)

SECTION_CREDIT = "credit"
SECTION_PURCHASE = "purchase"
SECTION_FEE = "fee"
SECTION_INTEREST = "interest"
SECTION_OTHER = "other"


def is_activity_footer(text: str, *, after_data: bool = True) -> bool:
    """Identify numbered footers or statement dates printed below transaction activity."""
    match = _FOOTER_RE.match(text)
    return match is not None and (after_data or match.group("page") is not None)


def is_activity_end(text: str, *, after_data: bool = True) -> bool:
    """Recognize an adjacent summary, rate table or footer that ends transaction activity."""
    return _END_MARKER_RE.match(text) is not None or is_activity_footer(text, after_data=after_data)


def classify_section(text: str) -> tuple[str, str, bool] | None:
    """``(label as printed, kind, had_holder_prefix)`` when ``text`` is a section heading."""
    cleaned = " ".join(text.split())
    holder = False
    match = _HOLDER_PREFIX_RE.match(cleaned)
    if match:
        cleaned = match.group("rest")
        holder = True
    low = cleaned.lower().rstrip(":")
    kind: str | None = None
    if re.match(r"^(payments?|credits?)\b", low):
        kind = SECTION_CREDIT
    elif re.match(r"^fees?( charged)?$", low):
        kind = SECTION_FEE
    elif low == "interest charged":
        kind = SECTION_INTEREST
    elif (
        re.match(r"^(purchases?|standard purch\w*)\b", low)
        or (holder and low == "transactions")  # a bare "Transactions" is the page title
        or re.match(r"^promo\w*\b.*purchase", low)
    ):
        kind = SECTION_PURCHASE
    elif re.match(r"^(cash advances?|balance transfers?)$", low):
        kind = SECTION_OTHER
    if kind is None:
        return None
    return cleaned, kind, holder


def _kind_hint(kind: str | None, amount_minor: int) -> KindHint | None:
    if kind == SECTION_CREDIT:
        return "payment_or_refund"
    if kind == SECTION_FEE:
        return "fee"
    if kind == SECTION_INTEREST:
        return "interest"
    if kind == SECTION_PURCHASE:
        return "adjustment" if amount_minor < 0 else "purchase"
    return None


# --------------------------------------------------------------------------------------------
# Scan
# --------------------------------------------------------------------------------------------


@dataclass(slots=True)
class _ScanRow:
    posted: PartialDate
    trans: PartialDate | None
    description: str
    amount_minor: int
    section: str | None
    section_kind: str | None
    category: str | None
    account_digits: str | None
    fx: tuple[int, str, float | None] | None = None


@dataclass(slots=True)
class TableScan:
    """What the engine found: structural features (for `detect()`) and raw rows (for `parse()`)."""

    headers: list[TableHeader] = field(default_factory=list)
    rows: list[_ScanRow] = field(default_factory=list)
    section_headings: list[str] = field(default_factory=list)
    section_totals: list[tuple[str, int]] = field(default_factory=list)
    total_line_count: int = 0
    holder_heading_count: int = 0
    month_name_dates: bool = False
    has_debit_credit: bool = False
    warnings: list[str] = field(default_factory=list)
    #: Numeric date formats this scan read its rows with (see `engine_date_formats`).
    date_formats: tuple[str, ...] = DEFAULT_DATE_FORMATS


def _take_dates(
    words: Sequence[Word],
    date_formats: Sequence[str] = DEFAULT_DATE_FORMATS,
    *,
    x_limit: float = float("inf"),
    max_dates: int = 2,
) -> tuple[list[tuple[PartialDate, float]], int, bool]:
    """Consume up to two leading date tokens: ``(dates with their x0, words used, month_name)``."""
    out: list[tuple[PartialDate, float]] = []
    i = 0
    month_name = False
    while i < len(words) and len(out) < max_dates and words[i].x0 < x_limit:
        w = words[i].text
        if _NUMERIC_DATE_RE.match(w):
            partial = parse_date(w, date_formats)
            if partial is None:
                break
            out.append((partial, words[i].x0))
            i += 1
        elif (
            _MONTH_WORD_RE.match(w) and i + 1 < len(words) and _DAY_WORD_RE.match(words[i + 1].text)
        ):
            month = _MONTHS[w[:3].lower()]
            day = int(words[i + 1].text.rstrip(","))
            used = 2
            year: int | None = None
            if i + 2 < len(words) and _YEAR_WORD_RE.match(words[i + 2].text):
                year = int(words[i + 2].text)
                used = 3
            try:
                date(2000, month, day)
            except ValueError:
                break
            out.append((PartialDate(month=month, day=day, year=year), words[i].x0))
            month_name = True
            i += used
        else:
            break
    return out, i, month_name


def _money_value(text: str) -> tuple[int, bool] | None:
    parsed = parse_money(text)
    if parsed is None:
        return None
    return parsed.magnitude_minor, parsed.printed_negative


_SIDEBAR_GAP_FACTOR = 3.0
_MONEY_COLUMN_TOLERANCE = 60.0


def _drop_category_sidebar(rows: Sequence[Row], header: TableHeader) -> tuple[Word, ...]:
    """Words of ``rows`` minus a sidebar beside a category-last table. Below the header, a word
    starting past the last header label is kept only while it continues the row's text: a gap from
    the previous kept word wider than ~3 glyph heights starts a separate block, dropped with all
    that follows on the row."""
    kept: list[Word] = []
    for row in rows:
        prev: Word | None = None
        for w in sorted(row.words, key=lambda w: w.x0):
            if (
                prev is not None
                and w.x0 > header.x_max + 12.0
                and w.x0 - prev.x1 > _SIDEBAR_GAP_FACTOR * max(w.bottom - w.top, 1.0)
            ):
                break
            kept.append(w)
            prev = w
    return tuple(kept)


def _table_words(rows: Sequence[Row], header: TableHeader) -> tuple[Word, ...]:
    # A vertical print identifier in the page margin can overlap a dated row.
    left = header.x_min - 12.0
    # A trailing category can run past its label, so use gaps to distinguish a sidebar.
    if header.columns[-1].role == "category":
        return tuple(w for w in _drop_category_sidebar(rows, header) if w.x1 >= left)
    edge = header.x_max
    cut = edge + 12.0
    last = header.columns[-1]
    if last.role in _MONEY_ROLES:
        # A left-aligned section header can leave its amounts well to the right of the label.
        sectioned_credit = header.is_sectioned_credit_header()
        return tuple(
            w
            for row in rows
            for w in row.words
            if w.x1 >= left
            and (
                w.x0 <= edge
                or (
                    is_money_token(w.text)
                    and (
                        w.x0 <= cut
                        or (
                            sectioned_credit
                            and _nearest_money_col(w, (last,))[1] <= _MONEY_COLUMN_TOLERANCE
                        )
                    )
                )
            )
        )
    return tuple(w for row in rows for w in row.words if w.x1 >= left and w.x0 <= cut)


def scan_document(doc: ExtractedDoc, *, date_formats: Sequence[str] | None = None) -> TableScan:
    """Scan every page for header-anchored tables and read their rows.

    A document with no recognizable header yields an empty scan. Date format hints default to
    US month/day order. Raises `ParserError` when both debit and credit are nonzero on a row.
    """
    scan = TableScan(date_formats=engine_date_formats(date_formats))
    state = _PageState(None)
    for page in doc.pages:
        words = repair_words(page.words)
        rows = _cluster(words)
        headers = find_headers(rows, page_number=page.page_number)
        if headers:
            # Each table owns its width. Cropping the page to its first header can remove the
            # columns of a wider table farther down the page.
            # The first pass may find just the lower lines of a stacked header when sidebar
            # text is interleaved with the upper lines.
            starts_at = [h.first_row for h in headers]
            for i, start in enumerate(starts_at):
                lower_bound = headers[i - 1].last_row + 1 if i else 0
                top = rows[start].top
                while start > lower_bound and top - rows[start - 1].top <= _MAX_STACK_GAP:
                    start -= 1
                starts_at[i] = start
            kept = [w for row in rows[: starts_at[0]] for w in row.words]
            ends_at = [*starts_at[1:], len(rows)]
            for start, end, header in zip(starts_at, ends_at, headers, strict=True):
                kept.extend(_table_words(rows[start:end], header))
            rows = _cluster(kept)
            headers = find_headers(rows, page_number=page.page_number)
        elif state.header is not None:
            rows = _cluster(_table_words(rows, state.header))
            headers = find_headers(rows, page_number=page.page_number)
        scan.headers.extend(headers)
        starts = {h.first_row: h for h in headers}
        last_header_start = headers[-1].first_row if headers else -1
        row_count_before_page = len(scan.rows)
        skip_until = -1
        in_table = state.header is not None and not headers
        state.reset_continuity()
        for idx, row in enumerate(rows):
            if idx <= skip_until:
                continue
            if idx in starts:
                state.header = starts[idx]
                skip_until = state.header.last_row
                in_table = True
                state.reset_continuity()
                section = state.header.section_label()
                if section is not None:
                    state.section, state.section_kind = section
                    scan.section_headings.append(state.section)
                continue
            if not in_table or state.header is None:
                # A heading above a column header can name its section. Text below the table
                # cannot set the section of a headerless continuation page.
                if idx >= last_header_start:
                    continue
                heading = (
                    classify_section(row.text)
                    if not _take_dates(row.words, scan.date_formats)[0]
                    else None
                )
                if heading is not None:
                    state.section, state.section_kind = heading[0], heading[1]
                    scan.section_headings.append(heading[0])
                    scan.holder_heading_count += int(heading[2])
                continue
            if not _handle_row(row, state, scan, after_data=len(scan.rows) > row_count_before_page):
                in_table = False
                if not is_activity_footer(row.text):
                    state.header = None
                    state.section = state.section_kind = None
    return scan


@dataclass(slots=True)
class _PageState:
    header: TableHeader | None
    section: str | None = None
    section_kind: str | None = None
    prev: _ScanRow | None = None
    prev_line: Row | None = None
    pending: tuple[Row, int, list[tuple[PartialDate, float]], bool] | None = None
    orphan_amount: int | None = None

    def reset_continuity(self) -> None:
        self.prev = None
        self.prev_line = None
        self.pending = None
        self.orphan_amount = None


def _adjacent_line(previous: Row, row: Row) -> bool:
    # Some PDFs expose text bounding boxes with almost zero height while keeping normal line
    # spacing. Use a small baseline-distance floor as well as the measured blank space.
    return row.top - previous.bottom <= row.bottom - row.top + 1.0 or row.top - previous.top <= 13.0


def _handle_row(row: Row, state: _PageState, scan: TableScan, *, after_data: bool) -> bool:
    """Process one row beneath a header. Returns False when the table has ended."""
    header = state.header
    assert header is not None
    text = row.text.strip()
    if not text:
        return True
    if is_page_marker(text):
        state.reset_continuity()
        return True
    if is_activity_end(text, after_data=after_data):
        state.reset_continuity()
        return False

    if _TOTAL_LINE_RE.match(text):
        scan.total_line_count += 1
        amounts = [t for t in text.split() if is_money_token(t)]
        value = _money_value(amounts[-1]) if amounts else None
        if value is None and state.orphan_amount is not None:
            value = (abs(state.orphan_amount), state.orphan_amount < 0)
        if value is not None and state.section is not None:
            minor = -value[0] if value[1] else value[0]
            scan.section_totals.append((state.section, minor))
        state.reset_continuity()
        return True
    if re.match(r"^total\b", text, re.I):
        state.reset_continuity()
        return True

    date_cols = [c for c in header.columns if c.role in _DATE_ROLES]
    next_col = next((c for c in header.columns if c.x0 > date_cols[-1].x0), None)
    # The date cell can be right-aligned even if its header label is left-aligned.
    date_limit = next_col.x0 - 3.0 if next_col else float("inf")
    dates, used, month_name = _take_dates(
        row.words, scan.date_formats, x_limit=date_limit, max_dates=min(len(date_cols), 2)
    )
    section = classify_section(text) if not dates else None
    if section is not None:
        label, kind, holder = section
        state.section, state.section_kind = label, kind
        scan.section_headings.append(label)
        if holder:
            scan.holder_heading_count += 1
        state.reset_continuity()
        return True

    money_cols = [c for c in header.columns if c.role in _MONEY_ROLES]
    pending = state.pending
    state.pending = None
    last_line = row
    wrapped_amount = (
        not dates
        and pending is not None
        and _adjacent_line(pending[0], row)
        and row.words[0].x0 >= date_limit - 3.0
        and any(is_money_token(word.text) for word in row.words)
    )
    if wrapped_amount and pending is not None:
        # An amount may be aligned to the last line of a wrapped description.
        previous, used, dates, month_name = pending
        row = Row(
            words=previous.words + row.words,
            text=f"{previous.text} {text}",
            top=previous.top,
            bottom=row.bottom,
        )
    if dates:
        txn = _read_data_row(row, used, dates, header, money_cols, state, scan)
        if txn is not None:
            scan.month_name_dates = scan.month_name_dates or month_name
            scan.rows.append(txn)
            state.prev = txn
            state.prev_line = last_line
            return True
        state.reset_continuity()
        if not wrapped_amount and used < len(row.words):
            state.pending = row, used, dates, month_name
        return True

    # Not a transaction. A wrapped description / FX line directly under one is folded in.
    only_money = len(row.words) == 1 and is_money_token(row.words[0].text)
    if only_money:
        value = _money_value(row.words[0].text)
        state.prev = None
        state.orphan_amount = None if value is None else (-value[0] if value[1] else value[0])
        return True
    prev = state.prev
    continuation_limit = min(
        (
            c.x0 - 3.0
            for c in header.columns
            if c.role in {"reference", "account", "category", *_MONEY_ROLES}
        ),
        default=float("inf"),
    )
    if (
        prev is not None
        and state.prev_line is not None
        and row.words
        and _adjacent_line(state.prev_line, row)
        and row.words[0].x0 > date_cols[0].x0 + 4.0
    ):
        fx = _FX_LINE_RE.match(text) or PREFIXED_FX_LINE_RE.match(text)
        if fx is not None:
            money = _money_value(fx.group("amount"))
            if money is not None:
                rate = fx.group("rate")
                prev.fx = (money[0], fx.group("currency"), float(rate) if rate else None)
        elif row.words[-1].x0 < continuation_limit and _POINTER_LINE_RE.match(text) is None:
            prev.description = f"{prev.description} {text}".strip()
        elif row.words[-1].x0 >= continuation_limit:
            state.reset_continuity()
            return True
        state.prev_line = row
        return True
    state.reset_continuity()
    return True


def _nearest_money_col(word: Word, cols: Sequence[HeaderColumn]) -> tuple[HeaderColumn, float]:
    return min(
        ((c, min(abs(word.x1 - c.x1), abs(word.x0 - c.x0))) for c in cols), key=lambda p: p[1]
    )


def _read_data_row(
    row: Row,
    used: int,
    dates: list[tuple[PartialDate, float]],
    header: TableHeader,
    money_cols: Sequence[HeaderColumn],
    state: _PageState,
    scan: TableScan,
) -> _ScanRow | None:
    if not money_cols:
        return None
    rest = row.words[used:]
    date_cols = [c for c in header.columns if c.role in _DATE_ROLES]
    amounts: dict[str, tuple[int, bool]] = {}
    text_by_role: dict[int, list[str]] = {}
    cols = header.columns
    desc_idx = next((i for i, c in enumerate(cols) if c.role == "description"), None)
    for word in rest:
        idx = max((i for i, c in enumerate(cols) if word.x0 >= c.x0 - 3.0), default=0)
        if cols[idx].role != "category" and is_money_token(word.text):
            col, dist = _nearest_money_col(word, money_cols)
            if dist <= _MONEY_COLUMN_TOLERANCE and col.role is not None:
                value = _money_value(word.text)
                if value is not None:
                    amounts[col.role] = value
                    continue
        # The description band runs from the end of the date column(s) to the next column, not
        # from the header label's own x0 (labels are often centred or offset from the text).
        if desc_idx is not None and idx < desc_idx and cols[idx].role in _DATE_ROLES:
            idx = desc_idx
        text_by_role.setdefault(idx, []).append(word.text)

    amount_minor = _row_amount(amounts, scan)
    if amount_minor is None:
        return None

    posted, trans = _assign_dates(dates, date_cols)
    description = " ".join(
        " ".join(parts)
        for i, parts in sorted(text_by_role.items())
        if cols[i].role in ("description", None)
    ).strip()
    category = " ".join(
        p for i, parts in text_by_role.items() if cols[i].role == "category" for p in parts
    ).strip()
    account = "".join(
        re.sub(r"\D", "", p)
        for i, parts in text_by_role.items()
        if cols[i].role == "account"
        for p in parts
    )
    kind = state.section_kind
    # Sectioned credit headers identify a layout whose amounts already carry their signs.
    if (
        kind == SECTION_CREDIT
        and amount_minor > 0
        and not (scan.has_debit_credit)
        and "amount" in amounts
        and not amounts["amount"][1]
        and not header.is_sectioned_credit_header()
    ):
        amount_minor = -amount_minor
        note = "sign inferred from a payments/credits section: printed amount was unsigned"
        if note not in scan.warnings:
            scan.warnings.append(note)
    return _ScanRow(
        posted=posted,
        trans=trans,
        description=description,
        amount_minor=amount_minor,
        section=state.section,
        section_kind=kind,
        category=category or None,
        account_digits=account or None,
    )


def _row_amount(amounts: dict[str, tuple[int, bool]], scan: TableScan) -> int | None:
    if "debit" in amounts or "credit" in amounts:
        scan.has_debit_credit = True
        debit, credit = amounts.get("debit"), amounts.get("credit")
        return signed_debit_credit(
            debit[0] if debit is not None else None, credit[0] if credit is not None else None
        )
    amount = amounts.get("amount")
    if amount is None:
        return None
    return -amount[0] if amount[1] else amount[0]


def _assign_dates(
    dates: list[tuple[PartialDate, float]], date_cols: Sequence[HeaderColumn]
) -> tuple[PartialDate, PartialDate | None]:
    """``(posted, transaction)`` dates. With a post-date column, the date sitting under it is
    the posting date (the other column may be blank); otherwise the single date is the posting
    date and there is no separate transaction date."""
    post_cols = [c for c in date_cols if c.role == "post_date"]
    if len(dates) == 2:
        (first, first_x), (second, second_x) = dates
        # The header says which column is which; with no usable labels, keep the common
        # ``Trans Date | Post Date`` left-to-right order.
        post_x = [c.x0 for c in post_cols]
        trans_x = [c.x0 for c in date_cols if c.role != "post_date"]
        if post_x and trans_x:
            first_is_post = abs(first_x - post_x[0]) + abs(second_x - trans_x[0]) < abs(
                first_x - trans_x[0]
            ) + abs(second_x - post_x[0])
        elif post_x:
            first_is_post = abs(first_x - post_x[0]) < abs(second_x - post_x[0])
        else:
            first_is_post = False
        if first_is_post:
            return first, second
        return second, first
    only, x0 = dates[0]
    if post_cols and len(date_cols) > 1:
        nearest = min(date_cols, key=lambda c: abs(c.x0 - x0))
        if nearest.role != "post_date":
            return only, only
    return only, None


# --------------------------------------------------------------------------------------------
# Period and statement building
# --------------------------------------------------------------------------------------------

_MONTH_RANGE_RE = re.compile(
    r"\b([A-Za-z]{3,9})\.?\s+(\d{1,2})\s*(?:-|\u2013|to|through)\s*([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b"
)
_STATEMENT_DATE_RE = re.compile(
    rf"{_STATEMENT_DATE_LABEL}:?\s*(\d{{1,2}}/\d{{1,2}}/\d{{2,4}})", re.I
)
_CYCLE_DAYS_RE = re.compile(
    r"\b(\d{1,3})\s+Days\s+in\s+(?:the\s+)?Billing\s+(?:Period|Cycle)", re.I
)
_YEAR_HINT_RE = re.compile(
    rf"\b((?:19|20)\d{{2}})\s+(?:totals?\s+)?{_YEAR_TO_DATE}\b|"
    r"\bcharged\s+in\s*((?:19|20)\d{2})\b",
    re.I,
)
_MASK_RE = re.compile(r"\bending\s*(?:in)?\s*(\d{4})\b", re.I)


@dataclass(frozen=True, slots=True)
class Period:
    start: date | None
    end: date | None
    year_hint: int | None


def resolve_period(doc: ExtractedDoc, date_formats: Sequence[str] = DEFAULT_DATE_FORMATS) -> Period:
    summary = extract_period_and_balances(doc)
    if summary.period_start and summary.period_end:
        return Period(summary.period_start, summary.period_end, None)
    text = doc.full_text
    match = _MONTH_RANGE_RE.search(text)
    if match:
        m1, d1, m2, d2, year = match.groups()
        if m1[:3].lower() in _MONTHS and m2[:3].lower() in _MONTHS:
            try:
                end = date(int(year), _MONTHS[m2[:3].lower()], int(d2))
                start_year = int(year) if _MONTHS[m1[:3].lower()] <= end.month else int(year) - 1
                return Period(date(start_year, _MONTHS[m1[:3].lower()], int(d1)), end, None)
            except ValueError:
                pass
    match = _STATEMENT_DATE_RE.search(text)
    if match:
        parsed = parse_date(match.group(1), [f for f in date_formats if "%Y" in f or "%y" in f])
        if parsed is not None and parsed.year is not None:
            end = date(parsed.year, parsed.month, parsed.day)
            cycle = _CYCLE_DAYS_RE.search(text)
            days = int(cycle.group(1)) if cycle else 31
            return Period(end - timedelta(days=days - 1), end, None)
    hint = _YEAR_HINT_RE.search(text)
    if hint:
        return Period(None, None, int(hint.group(1) or hint.group(2)))
    return Period(None, None, None)


def _resolve(partial: PartialDate, period: Period, rolls_back: bool) -> date:
    if partial.year is not None:
        return date(partial.year, partial.month, partial.day)
    if period.start is not None and period.end is not None:
        try:
            return infer_year(partial, period.start, period.end)
        except ParserError:
            for year in (period.end.year, period.end.year - 1, period.end.year + 1):
                try:
                    cand = date(year, partial.month, partial.day)
                except ValueError:
                    continue
                if abs((cand - period.end).days) <= 200:
                    return cand
            raise
    if period.year_hint is not None:
        year = period.year_hint - 1 if rolls_back and partial.month >= 11 else period.year_hint
        return date(year, partial.month, partial.day)
    raise ParserError("a date has no year and the statement period could not be read")


def build_statement(
    doc: ExtractedDoc,
    scan: TableScan,
    *,
    parser_id: str,
    require_rows: bool = True,
    currency: str = "USD",
) -> ParsedStatement:
    """Turn a scan into a `ParsedStatement`: resolve years, attach kind hints, reconcile section
    totals, and read the mask. `currency` is what the statement is in (the seed layouts, like
    layouts A-D, are US statements and keep USD; the generic parser passes its configured
    default)."""
    if not scan.headers:
        raise UnsupportedLayoutError(f"{parser_id}: no column-header row found")
    if require_rows and not scan.rows:
        raise ParserError(f"{parser_id}: header found but no transaction row could be read")
    period = resolve_period(doc, scan.date_formats)
    summary = extract_period_and_balances(doc)
    warnings = list(scan.warnings)
    months = {r.posted.month for r in scan.rows if r.posted.year is None}
    rolls_back = (
        bool(months & {11, 12}) and bool(months & {1, 2}) and not (months & {4, 5, 6, 7, 8, 9})
    )
    if period.year_hint is not None and period.start is None:
        warnings.append("statement period not printed; year taken from the year-to-date heading")
    if (
        period.start is None
        and period.year_hint is None
        and any(r.posted.year is None for r in scan.rows)
    ):
        raise ParserError(f"{parser_id}: dates carry no year and no statement period was found")

    transactions: list[RawTransaction] = []
    mask: str | None = None
    for r in scan.rows:
        fx_fields: dict[str, object] = {}
        if r.fx is not None:
            fx_fields = {"fx_amount_minor": r.fx[0], "fx_currency": r.fx[1], "fx_rate": r.fx[2]}
        posted = _resolve(r.posted, period, rolls_back)
        trans = _resolve(r.trans, period, rolls_back) if r.trans else None
        if mask is None and r.account_digits and len(r.account_digits) >= 4:
            mask = r.account_digits[-4:]
        transactions.append(
            RawTransaction(
                posted_date=posted,
                transaction_date=trans,
                description=r.description,
                amount_minor=r.amount_minor,
                currency=currency,
                kind_hint=_kind_hint(r.section_kind, r.amount_minor),
                section=r.section,
                issuer_category=r.category,
                **fx_fields,  # type: ignore[arg-type]
            )
        )
    text = doc.full_text
    if mask is None:
        found = _MASK_RE.search(text) or _HOLDER_MASK_RE.search(text)
        mask = found.group(1) if found else None

    for label, total in scan.section_totals:
        got = sum(t.amount_minor for t in transactions if t.section == label)
        if got != total:
            warnings.append(f"section {label!r} total mismatch: printed {total}, rows sum {got}")
    if period.start is None and period.year_hint is None:
        warnings.append("statement summary block not found; period and balances unavailable")

    debit_credit = scan.has_debit_credit
    return ParsedStatement(
        account_hint=AccountHint(
            account_type="checking" if debit_credit else "credit", mask=mask, currency=currency
        ),
        period_start=period.start,
        period_end=period.end,
        stated_total_minor=None,
        transactions=tuple(transactions),
        section_totals=tuple(scan.section_totals),
        warnings=tuple(warnings),
        opening_balance_minor=summary.opening_balance_minor,
        closing_balance_minor=summary.closing_balance_minor,
    )


def statement_date_only_period(doc: ExtractedDoc) -> bool:
    """True when the only period information is a ``Statement Date`` footer (no full period
    block), i.e. the document is an activity page without its summary."""
    summary = extract_period_and_balances(doc)
    if summary.period_start and summary.period_end:
        return False
    return _STATEMENT_DATE_RE.search(doc.full_text) is not None
