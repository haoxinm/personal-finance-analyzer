"""A nonresident return survives import and supplies the household tax totals."""

from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from tests.analytics.tax_seed import add_form, make_user
from tests.fixtures.gen.base import render_lines_pdf


def test_nonresident_import_precedes_source_forms(
    client: TestClient, session: Session, tmp_path: Path
) -> None:
    owner = make_user(session, "Test filer")
    add_form(session, owner, 2024, "w2", taxes={"federal_income_tax_withheld": 40000})
    session.commit()
    pdf = tmp_path / "return.pdf"
    render_lines_pdf(
        pdf,
        [
            [
                "Form 1040-NR 2024",
                "U.S. Nonresident Alien Income Tax Return",
                "Income 1a Total amount from Form(s) W-2, box 1      1a   24,000.",
                "z Add lines 1a through 1h      1z   24,000.",
                "9 This is your total effectively connected income    9   24,000.",
                "11 Subtract line 10 from line 9. This is your adjusted gross income    11   23,000.",
                "15 This is your taxable income     15   21,000.",
            ],
            [
                "Form 1040-NR (2024) Page 2",
                "24 Add lines 22 and 23d. This is your total tax    24   1,700.",
                "a Form(s) W-2     25a    400.",
                "d Add lines 25a through 25c    25d    400.",
                "g Form(s) 1042-S     25g   1,500.",
                "33 These are your total payments     33   1,900.",
            ],
        ],
        font_size=8,
        line_height=11,
    )
    response = client.post(
        "/api/tax/documents",
        data={"user_id": str(owner)},
        files={"file": (pdf.name, pdf.read_bytes(), "application/pdf")},
    )
    assert response.status_code == 201
    document = response.json()["document"]
    assert document["display_form_types"] == ["1040-NR"]
    (summary,) = client.get("/api/tax/summary").json()
    assert summary["return_form_types"] == ["1040-NR"]
    assert summary["total_income_minor"] == 2300000
    assert summary["federal_withholding_basis"] == "return"
    withheld = {r["category"]: r["amount_minor"] for r in summary["withheld"]}
    assert withheld["federal_income_tax_withheld"] == 190000
