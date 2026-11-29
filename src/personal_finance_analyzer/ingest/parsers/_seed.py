"""Shared plumbing for the seed layouts (``layout_e_credit`` ... ``layout_i_credit``).

Each seed layout is a thin module: an id, a structural fingerprint (`detect`) over the shared
header-anchored scan, and nothing else; `parse` is the shared engine in
`personal_finance_analyzer.ingest.table_engine`. A leading underscore keeps this module out of
registry discovery.
"""

from __future__ import annotations

from collections.abc import Callable

from personal_finance_analyzer.core.types import ExtractedDoc, ParsedStatement
from personal_finance_analyzer.ingest.table_engine import (
    TableScan,
    build_statement,
    scan_document,
)

Fingerprint = Callable[[TableScan, ExtractedDoc], float]


class SeedLayoutParser:
    """A `StatementParser` defined by its id and fingerprint."""

    account_type = "credit"

    def __init__(self, parser_id: str, fingerprint: Fingerprint, version: str = "1.0.0") -> None:
        self.id = parser_id
        self.version = version
        self._fingerprint = fingerprint

    def detect(self, doc: ExtractedDoc) -> float:
        try:
            return self._fingerprint(scan_document(doc), doc)
        except Exception:  # detect() must never raise (§3.1)
            return 0.0

    def parse(self, doc: ExtractedDoc) -> ParsedStatement:
        return build_statement(doc, scan_document(doc), parser_id=self.id)
