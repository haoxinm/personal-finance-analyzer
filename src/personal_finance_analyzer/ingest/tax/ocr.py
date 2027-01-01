"""Optional local OCR for tax PDFs that deterministic text extraction cannot read.

Rendered pages and Tesseract output stay in memory. No documents, identifiers, or OCR output
are cached or logged. The resulting words keep their position in PDF points.
"""

from __future__ import annotations

import csv
import io
import os
import re
import shutil
import subprocess
import time
from contextlib import suppress
from pathlib import Path

import pypdfium2
from PIL import Image, ImageFilter, ImageOps

from personal_finance_analyzer.core.native_locks import PDFIUM_LOCK
from personal_finance_analyzer.core.types import ExtractedDoc, PageText, Word
from personal_finance_analyzer.ingest.layout import cluster_rows, parse_money
from personal_finance_analyzer.ingest.tax.fields import find_label
from personal_finance_analyzer.ingest.tax.segment import W2_TITLE
from personal_finance_analyzer.ingest.tax.year import detect_tax_year

OCR_WARNING = "Local OCR was used. Check the extracted figures against the PDF."
_MAX_PAGES = 12
_MAX_PIXELS = 12_000_000
_MAX_SECONDS = 60.0
_PAGE_SECONDS = 30.0
_RENDER_SCALE = 300 / 72
_W2_YEAR_CROPS = 4
_FORM_1099 = re.compile(r"\b1099\s*-\s*[A-Z]{1,4}\b", re.I)


def _page_text(output: bytes, number: int, scale: float) -> PageText:
    rows = csv.DictReader(
        io.StringIO(output.decode("utf-8", errors="replace")),
        delimiter="\t",
        quoting=csv.QUOTE_NONE,
    )
    words: list[Word] = []
    for row in rows:
        text = (row.get("text") or "").strip()
        if row.get("level") != "5" or not text:
            continue
        try:
            left, top, width, height = (int(row[k]) for k in ("left", "top", "width", "height"))
        except (KeyError, ValueError, TypeError):
            continue
        words.append(
            Word(text, left / scale, (left + width) / scale, top / scale, (top + height) / scale)
        )
    return _with_words(number, tuple(words))


def _with_words(number: int, words: tuple[Word, ...]) -> PageText:
    text = "\n".join(row.text for row in cluster_rows(words))
    return PageText(number, text, words, len(text))


def _overlaps(left: Word, right: Word) -> bool:
    width = min(left.x1, right.x1) - max(left.x0, right.x0)
    height = min(left.bottom, right.bottom) - max(left.top, right.top)
    return width > 0.5 * min(left.x1 - left.x0, right.x1 - right.x0) and height > 0.5 * min(
        left.bottom - left.top, right.bottom - right.top
    )


def _merge_overlay(page: PageText, prior: PageText) -> PageText:
    """In a raster form with a sparse native overlay, retain the exact native values."""
    if not prior.words or len(prior.words) * 2 >= len(page.words):
        return page
    if not any(parse_money(w.text) is not None for w in prior.words):
        return page
    recognized = tuple(w for w in page.words if not any(_overlaps(w, n) for n in prior.words))
    return _with_words(page.page_number, recognized + prior.words)


def _render_png(path: Path, index: int) -> tuple[bytes, float]:
    with PDFIUM_LOCK, pypdfium2.PdfDocument(path) as pdf:
        source = pdf[index]
        try:
            width, height = source.get_size()
            scale = min(_RENDER_SCALE, (_MAX_PIXELS / (width * height)) ** 0.5)
            bitmap = source.render(scale=scale, grayscale=True)
            try:
                with io.BytesIO() as rendered:
                    bitmap.to_pil().save(rendered, format="PNG")
                    return rendered.getvalue(), scale
            finally:
                bitmap.close()
        finally:
            source.close()


def _recognize(executable: str, png: bytes, deadline: float, *options: str) -> bytes:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return b""
    return subprocess.run(
        [executable, "stdin", "stdout", "-l", "eng", *options],
        input=png,
        capture_output=True,
        check=True,
        timeout=min(_PAGE_SECONDS, remaining),
        env={**os.environ, "OMP_THREAD_LIMIT": "1"},
    ).stdout


def _read_w2_footer_year(
    page: PageText, png: bytes, scale: float, executable: str, deadline: float
) -> PageText:
    """Read the outlined year next to a W-2 footer title with a digits-only OCR pass."""
    doc = ExtractedDoc("", 1, (page,), True)
    titles = find_label(doc, W2_TITLE)
    if not titles or detect_tax_year(doc) is not None:
        return page

    rows = cluster_rows(page.words)
    years: list[Word] = []
    with Image.open(io.BytesIO(png)) as image:
        for title in titles[:_W2_YEAR_CROPS]:
            row = rows[title.row_index]
            nearby = [w for w in row.words if title.label_x1 + 12 <= w.x0 <= title.label_x1 + 50]
            if not nearby:
                continue
            field = nearby[0]
            x0, x1 = field.x0 - 9, field.x1 + 11
            top, bottom = title.top - 11, title.bottom + 8
            crop = image.crop((x0 * scale, top * scale, x1 * scale, bottom * scale))
            crop = ImageOps.expand(crop.filter(ImageFilter.MinFilter(3)), border=20, fill=255)
            with io.BytesIO() as rendered:
                crop.save(rendered, format="PNG")
                output = _recognize(
                    executable,
                    rendered.getvalue(),
                    deadline,
                    "--psm",
                    "7",
                    "-c",
                    "tessedit_char_whitelist=0123456789",
                )
            year = output.decode("ascii", errors="ignore").strip()
            if re.fullmatch(r"20\d{2}", year):
                years.append(Word(year, field.x0, field.x1, title.top, title.bottom))

    if len({year.text for year in years}) != 1:
        return page
    words = tuple(w for w in page.words if not any(_overlaps(w, year) for year in years))
    return _with_words(page.page_number, words + tuple(years))


def ocr_pdf(path: Path, original: ExtractedDoc) -> ExtractedDoc | None:
    """Read a bounded PDF with Tesseract when installed. Return ``None`` when unavailable."""
    executable = shutil.which("tesseract")
    if executable is None or not 0 < original.page_count <= _MAX_PAGES:
        return None
    deadline = time.monotonic() + _MAX_SECONDS
    pages: list[PageText] = []
    for index, prior in enumerate(original.pages):
        if time.monotonic() >= deadline:
            pages.extend(original.pages[index:])
            break
        try:
            png, scale = _render_png(path, index)
            output = _recognize(executable, png, deadline, "--psm", "6", "tsv")
            page = _merge_overlay(_page_text(output, prior.page_number, scale), prior)
        except (
            OSError,
            ValueError,
            IndexError,
            ZeroDivisionError,
            pypdfium2.PdfiumError,
            subprocess.SubprocessError,
        ):
            pages.append(prior)
            continue
        with suppress(OSError, ValueError, subprocess.SubprocessError):
            page = _read_w2_footer_year(page, png, scale, executable, deadline)
            if (
                _FORM_1099.search(page.text)
                and detect_tax_year(ExtractedDoc("", 1, (page,), True)) is None
            ):
                # Sparse mode can see a detached year above the small 1099 form heading.
                sparse = _recognize(executable, png, deadline, "--psm", "11", "tsv")
                candidate = _merge_overlay(_page_text(sparse, prior.page_number, scale), prior)
                if detect_tax_year(ExtractedDoc("", 1, (candidate,), True)) is not None:
                    page = candidate
        pages.append(page if page.char_count else prior)
    if not any(p.words for p in pages) or pages == list(original.pages):
        return None
    return ExtractedDoc(original.file_sha256, len(pages), tuple(pages), True)
