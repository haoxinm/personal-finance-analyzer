"""Recover a tax PDF's text layer locally when the primary reader cannot read its form."""

from __future__ import annotations

from pathlib import Path

import pypdfium2
from pypdfium2 import raw as pdfium

from personal_finance_analyzer.core.native_locks import PDFIUM_LOCK
from personal_finance_analyzer.core.types import ExtractedDoc, PageText, Word
from personal_finance_analyzer.ingest.layout import cluster_rows

_MAX_PAGES = 12
_MAX_CHARACTERS = 120_000
_MAX_CHARACTER_GAP = 4.0
_MAX_CHARACTER_RISE = 5.0
_BACKWARD_TOLERANCE = 2.0


def _word(glyphs: list[Word]) -> Word:
    return Word(
        text="".join(glyph.text for glyph in glyphs),
        x0=min(glyph.x0 for glyph in glyphs),
        x1=max(glyph.x1 for glyph in glyphs),
        top=min(glyph.top for glyph in glyphs),
        bottom=max(glyph.bottom for glyph in glyphs),
    )


def _break_between(previous: Word, current: Word) -> bool:
    return (
        current.x0 - previous.x1 > _MAX_CHARACTER_GAP
        or current.x0 < previous.x0 - _BACKWARD_TOLERANCE
        or abs(current.top - previous.top) > _MAX_CHARACTER_RISE
    )


def _read_page(
    text_page: pypdfium2.PdfTextPage, number: int, height: float, count: int
) -> PageText:
    words: list[Word] = []
    glyphs: list[Word] = []
    for index in range(count):
        character = chr(pdfium.FPDFText_GetUnicode(text_page.raw, index))
        if character.isspace() or not character.isprintable():
            if glyphs:
                words.append(_word(glyphs))
                glyphs.clear()
            continue
        left, _, right, _ = text_page.get_charbox(index)
        # Font bounds keep capital letters and lowercase ascenders on the same baseline.
        _, bottom, _, top = text_page.get_charbox(index, loose=True)
        glyph = Word(character, left, right, height - top, height - bottom)
        if glyphs and _break_between(glyphs[-1], glyph):
            words.append(_word(glyphs))
            glyphs.clear()
        glyphs.append(glyph)
    if glyphs:
        words.append(_word(glyphs))
    text = "\n".join(row.text for row in cluster_rows(words))
    return PageText(number, text, tuple(words), len(text))


def extract_native_tax_text(path: Path, original: ExtractedDoc) -> ExtractedDoc | None:
    """Try a second native text reader, keeping the words in memory for local parsing."""
    if not 0 < original.page_count <= _MAX_PAGES:
        return None
    pages: list[PageText] = []
    remaining = _MAX_CHARACTERS
    try:
        with PDFIUM_LOCK, pypdfium2.PdfDocument(path) as pdf:
            if len(pdf) != len(original.pages):
                return None
            for index, prior in enumerate(original.pages):
                page = pdf[index]
                try:
                    text_page = page.get_textpage()
                    try:
                        count = text_page.count_chars()
                        if not 0 <= count <= remaining:
                            return None
                        remaining -= count
                        extracted = _read_page(
                            text_page, prior.page_number, page.get_height(), count
                        )
                    finally:
                        text_page.close()
                finally:
                    page.close()
                pages.append(extracted if extracted.words else prior)
    except (OSError, ValueError, IndexError, pypdfium2.PdfiumError):
        return None
    if pages == list(original.pages):
        return None
    return ExtractedDoc(original.file_sha256, len(pages), tuple(pages), True)
