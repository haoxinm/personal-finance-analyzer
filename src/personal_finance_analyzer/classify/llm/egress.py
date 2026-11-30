"""Classification egress boundary (§3.7).

This module owns invariants **I1** (only `description_clean`, as CSV, plus the taxonomy keys and
labels in the system prompt, ever leave the machine for classification; both are scanned against
`FORBIDDEN` before every send), **I2** (it is one of only two modules allowed to call the LLM transport,
`personal_finance_analyzer.llm.client`; the other is `personal_finance_analyzer.llm.statement_parser`, which runs only
for a statement the user explicitly chose to parse with the LLM), and **I10** (every automated classification records
provider, model, prompt version, schema mode, cost, and confidence — via `BatchResult`).

Public surface (per §3.7): `build_csv`, `assert_safe`, `classify_batch`, `preview_payload`.
`propose_layout_spec` (A20) is Phase 5 only and is not present here.
"""

from __future__ import annotations

import csv
import hashlib
import io
import logging
import re
from collections import Counter
from dataclasses import dataclass
from typing import Literal

from pydantic import ValidationError

from personal_finance_analyzer.classify.llm.prompt import build_system_prompt, prompt_version
from personal_finance_analyzer.classify.llm.schema import Item, batch_json_schema
from personal_finance_analyzer.classify.taxonomy import TaxonomySnapshot
from personal_finance_analyzer.config import LLMConfig
from personal_finance_analyzer.core.errors import EgressViolation, LLMError
from personal_finance_analyzer.llm import client

#: Patterns that must never appear in a payload sent to an LLM (§3.7). `assert_safe` raises
#: rather than sanitizes: a match means normalization has a bug upstream, and papering over it
#: at this boundary would hide that bug (A13 catches the same patterns earlier, at normalization
#: time, without raising, so the bug surfaces at its source too).
FORBIDDEN: tuple[str, ...] = (
    r"\d{6,}",  # long digit runs (cards, account numbers)
    r"[\w.+-]+@[\w-]+\.\w+",  # email
    r"\+?\d[\d\-\(\) ]{8,}\d",  # phone
    r"\$\s?\d",  # currency amounts
    r"\b\d{4}-\d{2}-\d{2}\b",  # ISO dates
)

_FORBIDDEN_RE = tuple(re.compile(pattern) for pattern in FORBIDDEN)

logger = logging.getLogger(__name__)


def matches_forbidden(text: str) -> bool:
    """True if `text` matches any `FORBIDDEN` pattern (the non-raising form of `assert_safe`)."""
    return any(pattern.search(text) for pattern in _FORBIDDEN_RE)


SchemaMode = Literal["json_schema", "json_object", "text_fallback"]


@dataclass(frozen=True, slots=True)
class BatchResult:
    """The outcome of one `classify_batch` call: the validated classifications, plus everything
    `llm_runs` (§3.2, I10) needs recorded about the call. This module never writes to the
    database — P2-B persists.

    `items` are keyed by the ephemeral per-request id `build_csv` assigned to the `descriptions`
    passed to this call (1..N, not a database id — A2). `missing_ids` lists ids that the response
    did not echo exactly once, or that failed schema/taxonomy validation; the caller
    (`batching.py`) decides whether to retry them.
    """

    items: tuple[Item, ...]
    missing_ids: tuple[int, ...]
    provider: str
    model: str
    prompt_version: str
    schema_mode: SchemaMode
    row_count: int
    tokens_in: int | None
    tokens_out: int | None
    cost_usd: float
    latency_ms: int
    status: Literal["ok", "partial"]
    request_sha256: str


def build_csv(rows: list[tuple[int, str]]) -> str:
    """Build the exact two-column CSV payload sent to the LLM: `id,description`.

    `id` is `1..N` **per request**, not a database id (§3.7) — nothing correlates across
    requests. Uses `\\n` line endings (no `\\r\\n`) so `request_sha256` is stable across
    platforms.
    """
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(["id", "description"])
    for row_id, description in rows:
        writer.writerow([row_id, description])
    return buf.getvalue()


def assert_safe(csv_payload: str) -> None:
    """Raise `EgressViolation` if `csv_payload` matches any `FORBIDDEN` pattern.

    Called unconditionally before every network call, including for local models (I1). In
    correct operation this never fires — normalization already strips everything `FORBIDDEN`
    matches — so a match here means normalization has a bug, and it is raised rather than
    sanitized so the bug is not hidden.

    Raises:
        EgressViolation: a forbidden pattern was found in the payload.
    """
    for pattern in _FORBIDDEN_RE:
        if pattern.search(csv_payload):
            raise EgressViolation(
                f"egress payload matches a FORBIDDEN pattern ({pattern.pattern!r}); this "
                "indicates a bug in normalization, not a recoverable condition"
            )


def system_prompt_for(snapshot: TaxonomySnapshot) -> str:
    """The exact system prompt `classify_batch` sends for `snapshot`.

    The taxonomy labels are user-authored, so each is scanned against `FORBIDDEN`: a label that
    matches is omitted (its key is still sent) rather than failing the run, and the omission is
    logged (count only; the text is never logged). `taxonomy_admin` rejects such labels at entry,
    so this is defence in depth for rows that predate the check or were written another way.
    """
    omitted = 0

    def label_ok(text: str) -> bool:
        nonlocal omitted
        if matches_forbidden(text):
            omitted += 1
            return False
        return True

    prompt = build_system_prompt(snapshot, label_ok=label_ok)
    if omitted:
        logger.warning(
            "omitted %d taxonomy label(s) from the LLM system prompt: they look like personal data",
            omitted,
        )
    return prompt


def request_fingerprint(system_prompt: str, csv_payload: str) -> str:
    """`request_sha256`: covers the whole outbound request (system prompt and CSV), so provenance
    changes when the taxonomy does."""
    material = system_prompt + "\x00" + csv_payload
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def preview_payload(descriptions: list[str]) -> str:
    """Return exactly the CSV payload that `classify_batch` would send for `descriptions`.

    Makes **no network call**. Used by the review UI to show the user what will be sent before
    they approve an LLM run. Still runs `assert_safe`, so a preview cannot hide a violation that
    the real call would raise on.

    Raises:
        EgressViolation: the payload contains a `FORBIDDEN` pattern.
    """
    rows = list(enumerate(descriptions, start=1))
    payload = build_csv(rows)
    assert_safe(payload)
    return payload


def classify_batch(
    descriptions: list[str], cfg: LLMConfig, snapshot: TaxonomySnapshot
) -> BatchResult:
    """Classify `descriptions` in a single LLM request.

    Sends only `description` values, as a two-column CSV (`id,description`), plus the system
    prompt (fixed instructions and the taxonomy's keys and labels), through
    `personal_finance_analyzer.llm.client.complete`. Never sends raw PDF text, dates, amounts, issuer names, account
    identifiers, or any other local-only field (I1, I1b) — callers are responsible for passing
    already-normalized `description_clean` values.

    Args:
        descriptions: one `description_clean` per row, in the order the returned `Item.id`
            values (1-based) refer to.
        cfg: the LLM endpoint configuration (`config.toml` `[llm]` section).
        snapshot: the live taxonomy for this run (`taxonomy.load_snapshot`). It generates the
            system prompt and the schema's category enum, and every returned item is validated
            against it. Only taxonomy keys and labels reach the provider from it.

    Returns:
        A `BatchResult` with every row that validated (schema + taxonomy) and the ids of every
        row that did not.

    Raises:
        EgressViolation: the payload contains a `FORBIDDEN` pattern (never swallowed).
        LLMError: no endpoint is configured (`cfg.mode == "none"`: disabled, or `base_url`
            empty; the model is optional — a first-class mode per D2, not a crash), or the request
            itself failed (network, auth, timeout, malformed response after retries).
    """
    if not cfg.is_configured:
        raise LLMError("no provider configured")

    rows = list(enumerate(descriptions, start=1))
    csv_payload = build_csv(rows)
    assert_safe(csv_payload)
    system_prompt = system_prompt_for(snapshot)
    request_sha256 = request_fingerprint(system_prompt, csv_payload)

    resp = client.complete(
        cfg,
        system=system_prompt,
        user=csv_payload,
        json_schema=batch_json_schema(snapshot),  # A8: dict, never the class
        schema_name="classification",
    )

    raw_items = _parse_raw_items(resp.text)
    expected_ids = set(range(1, len(descriptions) + 1))
    items, missing_ids = _validate_items(raw_items, expected_ids, snapshot)

    schema_mode: SchemaMode = (
        "json_schema" if resp.schema_mode == "json_schema" else "text_fallback"
    )
    return BatchResult(
        items=tuple(items),
        missing_ids=tuple(missing_ids),
        provider=cfg.api_format,
        model=cfg.model,
        prompt_version=prompt_version(snapshot),
        schema_mode=schema_mode,
        row_count=len(descriptions),
        tokens_in=resp.tokens_in,
        tokens_out=resp.tokens_out,
        cost_usd=0.0,  # no price table for arbitrary endpoints; tokens are recorded instead
        latency_ms=resp.latency_ms,
        status="ok" if not missing_ids else "partial",
        request_sha256=request_sha256,
    )


def _parse_raw_items(content: str) -> list[object]:
    """Parse the model's JSON reply into a list of raw item dicts, tolerating a markdown code
    fence around the JSON (some providers add one even when asked for JSON only)."""
    parsed = client.extract_json(content)
    if isinstance(parsed, dict):
        items = parsed.get("items", [])
    elif isinstance(parsed, list):
        items = parsed
    else:
        raise LLMError("LLM response JSON was neither an object with 'items' nor a list")
    if not isinstance(items, list):
        raise LLMError("LLM response 'items' was not a list")
    return items


def _validate_items(
    raw_items: list[object], expected_ids: set[int], snapshot: TaxonomySnapshot
) -> tuple[list[Item], list[int]]:
    """Validate each raw item independently against the schema and taxonomy, so **one bad row
    never fails a run**: an invalid item is simply excluded, not the whole response.

    Every id must be echoed exactly once; an id echoed more than once is treated as invalid (its
    value is ambiguous) and reported missing, same as an id that never appears.
    """
    id_counts: Counter[int] = Counter()
    parsed_by_id: dict[int, Item] = {}

    for raw in raw_items:
        if not isinstance(raw, dict):
            continue
        raw_id = raw.get("id")
        try:
            item = Item.model_validate(raw, context={"taxonomy": snapshot})
        except ValidationError:
            if isinstance(raw_id, int):
                id_counts[raw_id] += 1
            continue
        id_counts[item.id] += 1
        parsed_by_id[item.id] = item

    valid_ids = {
        item_id
        for item_id in expected_ids
        if id_counts.get(item_id, 0) == 1 and item_id in parsed_by_id
    }
    items = [parsed_by_id[item_id] for item_id in sorted(valid_ids)]
    missing_ids = sorted(expected_ids - valid_ids)
    return items, missing_ids
