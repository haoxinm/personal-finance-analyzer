"""Tests for the native Form 1040-NR layouts."""

import pytest

from personal_finance_analyzer.ingest.tax.parsers.f1040 import PARSER, SUPPORTED_1040_NR_YEARS
from personal_finance_analyzer.ingest.tax.segment import build_segments
from tests.ingest.tax_support import doc_from_pages


@pytest.mark.parametrize("year", SUPPORTED_1040_NR_YEARS)
@pytest.mark.parametrize("has_subtotal", [False, True])
def test_nonresident_return_lines(year: int, has_subtotal: bool) -> None:
    agi_line = "11a" if year == 2025 else "11"
    gain_line = "7a" if year == 2025 else "7"
    wages = (
        [
            "Income 1a Wages, salaries, tips, etc. Attach Form(s) W-2      1a  55,000.",
            "Effectively b Scholarship and fellowship grants. Attach Form(s) 1042-S    1b  1,200.",
        ]
        if year == 2021
        else [
            "Income 1a Total amount from Form(s) W-2, box 1       1a  55,000.",
            "z Add lines 1a through 1h       1z  56,200.",
        ]
    )
    status_heading = "Status" if 2022 <= year <= 2024 else "Filing"
    page1 = [
        f"mroF 1040-NR Department of the Treasury Internal Revenue Service {year}",
        "U.S. Nonresident Alien Income Tax Return",
        f"{status_heading} Single X Married filing separately (MFS) Qualifying surviving spouse (QSS) Estate Trust",
        *wages,
        "1099-R if tax was withheld.",
        "2a Tax-exempt interest      2a  50.       b Taxable interest     2b  100.",
        "3a Qualified dividends      3a  200.      b Ordinary dividends   3b  300.",
        "4a IRA distributions        4a            b Taxable amount      4b",
        "5a Pensions and annuities    5a            b Taxable amount      5b",
        f"{gain_line} Capital gain or (loss). Attach Schedule D if required      {gain_line}  (250.)",
        "8 Other income from Schedule 1 (Form 1040), line 10    8   2,024",
        "9 Add lines 1z through 8. This is your total effectively connected income    9  58,374.",
        f"{agi_line} Subtract line 10 from line 9. This is your adjusted gross income    {agi_line}  58,000.",
    ]
    taxable_income = (
        f"15 Subtract line 14 from line {agi_line}. If zero or less, enter -0-. "
        "This is your taxable income    15  56,000."
    )
    page2 = [f"Form 1040-NR ({year}) Page 2"]
    if year == 2025:
        page2.extend(
            [
                "Tax and 11b Amount from line 11a (adjusted gross income)       11b  99,999.",
                taxable_income,
            ]
        )
    else:
        page1.append(taxable_income)
    page2.extend(
        [
            "16 Tax (see instructions)             16  5,000.",
            "24 Add lines 22 and 23d. This is your total tax         24  7,500.",
            "Payments 25 Federal income tax withheld from:",
            "and a Form(s) W-2                       25a  4,000.",
            "Refundable b Form(s) 1099                25b  400.",
            "Credits c Other forms (see instructions)   25c" + ("" if has_subtotal else "  100."),
            "d Add lines 25a through 25c             25d" + ("  4,500." if has_subtotal else ""),
            "e Form(s) 8805                         25e  500.",
            "f Form(s) 8288-A                        25f  2,005",
            "g Form(s) 1042-S                        25g  100.",
            f"26 {year} estimated tax payments and amount applied from {year - 1} return   26  95.",
            "33 Add lines 25d, 25e, 25f, 25g, 26, and 32. These are your total payments     33  7,200.",
            "Amount 37 Subtract line 33 from line 24. This is the amount you owe.",
            "For details on how to pay, see instructions     .     .    37  300.",
        ]
    )
    (segment,) = build_segments(doc_from_pages([page1, page2]))
    assert segment.family == "1040"
    assert segment.original_pages == (1, 2)
    assert PARSER.detect(segment.doc) == 0.95
    (form,) = PARSER.parse(segment.doc).forms
    assert form.form_type == "1040"
    assert form.form_variant == "1040-NR"
    assert form.tax_year == year
    assert form.filing_status == "mfs"
    assert form.agi_minor == 5_800_000
    assert form.taxable_income_minor == 5_600_000
    assert form.warnings == ()
    wages_item = next(item for item in form.income if item.category == "salary_wages")
    assert wages_item.amount_minor == (5_500_000 if year == 2021 else 5_620_000)
    gain = next(item for item in form.income if item.category == "long_term_capital_gain")
    assert gain.amount_minor == -25_000
    assert gain.box == f"line {gain_line}"
    assert all(item.source_form == "1040-NR" for item in (*form.income, *form.taxes))
    assert all(not item.is_estimate for item in form.taxes)
    assert {item.category: item.amount_minor for item in form.taxes} == {
        "total_federal_tax": 750_000,
        "federal_income_tax_withheld": 710_500,
        "estimated_tax_payments": 9_500,
        "total_payments": 720_000,
        "amount_owed": 30_000,
    }


def test_schedule_nec_is_not_a_main_return() -> None:
    doc = doc_from_pages(
        [
            [
                "SCHEDULE NEC (Form 1040-NR) 2025",
                "Tax on Income Not Effectively Connected With a U.S. Trade or Business",
                "15 Enter here and on Form 1040-NR, line 23a     15  100.",
            ]
        ]
    )
    assert PARSER.detect(doc) == 0.0


def test_2025_nonresident_refund_and_agi_carryover() -> None:
    doc = doc_from_pages(
        [
            [
                "1040-NR U.S. Nonresident Alien Income Tax Return 2025",
                "Filing Status Single [ ] Married filing separately [ ] Estate [X] Trust [ ]",
                "11a Subtract line 10 from line 9. This is your adjusted gross income   11a",
            ],
            [
                "Form 1040-NR (2025) Page 2",
                "11b Amount from line 11a (adjusted gross income)      11b  25,000.",
                "22 Subtract line 21 from line 18. If zero or less, enter -0-   22   1,000.",
                "24 Add lines 22 and 23d. This is your total tax                  24   1,250.",
                "g Form(s) 1042-S                             25g  2,000.",
                "33 These are your total payments              33   2,000.",
                "34 This is the amount you overpaid            34     750.",
                "35a Amount of line 34 you want refunded to you                    35a",
                "36 Amount of line 34 you want applied to your 2026 estimated tax   36   250.",
            ],
        ]
    )
    (form,) = PARSER.parse(doc).forms
    assert form.filing_status is None
    assert form.agi_minor == 2_500_000
    assert form.taxable_income_minor is None
    assert form.warnings == ()
    tax = {item.category: item.amount_minor for item in form.taxes}
    assert tax["federal_income_tax_withheld"] == 200_000
    assert tax["refund"] == 50_000
