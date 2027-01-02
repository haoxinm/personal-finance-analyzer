"""Read local transaction exports into the same raw rows used by statement parsers."""

from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from typing import TYPE_CHECKING, Literal

from personal_finance_analyzer.core.errors import PfaError
from personal_finance_analyzer.core.types import KindHint, RawTransaction

if TYPE_CHECKING:
    from _csv import Reader

AmountDirection = Literal["positive_spending", "positive_income"]
CSV_PARSER_ID = "transaction_csv"
_MAX_ROWS = 10_000
_DISCOVER_HEADERS = {"transdate", "postdate", "description", "amount", "category"}
_POST_DATE = ("posteddate", "postingdate", "postdate", "settlementdate")
_TRANSACTION_DATE = ("transactiondate", "transdate", "tradedate", "date")
_DESCRIPTION = ("description", "transactiondescription", "payee", "merchant", "name", "memo")
_AMOUNTS = ("amount", "transactionamount", "signedamount")
_DEBITS = ("debit", "debits", "debitamount", "withdrawal", "withdrawals", "moneyout")
_CREDITS = ("credit", "credits", "creditamount", "deposit", "deposits", "moneyin")
_AMOUNT_PATTERN = re.compile(
    r"(?:(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]{1,2})?|\.[0-9]{1,2})"
)
_DATES = ("%m/%d/%Y", "%m/%d/%y", "%Y/%m/%d")
_PAYMENT_ABBREVIATION = re.compile(r"\bPMT", re.IGNORECASE)
_TYPE_HINTS: dict[str, KindHint] = {
    "payment": "payment",
    "refund": "refund",
    "return": "refund",
    "transfer": "transfer",
}


class TransactionCsvError(PfaError):
    """A CSV could not be imported. Messages omit values from the source file."""


@dataclass(frozen=True, slots=True)
class TransactionCsv:
    discover: bool
    transactions: tuple[RawTransaction, ...]


def _header_key(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def _column(headers: list[str], aliases: tuple[str, ...]) -> int | None:
    return next((headers.index(key) for key in aliases if key in headers), None)


def _parse_date(value: str) -> date:
    if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        return date.fromisoformat(value)
    for fmt in _DATES:
        try:
            return datetime.strptime(value, fmt).date()
        except ValueError:
            continue
    raise ValueError("invalid date")


def _minor_units(value: str) -> int:
    value = value.replace("\N{MINUS SIGN}", "-")
    negative = value.startswith("(") and value.endswith(")")
    if negative:
        value = value[1:-1].strip()
    if value.startswith("$"):
        value = value[1:].strip()
    if not negative and value.startswith(("-", "+")):
        negative = value[0] == "-"
        value = value[1:].strip()
    if value.startswith("$"):
        value = value[1:].strip()
    if len(value) > 20 or _AMOUNT_PATTERN.fullmatch(value) is None:
        raise ValueError("invalid amount")
    units = int(Decimal(value.replace(",", "")) * 100)
    if units > 10**14:
        raise ValueError("amount out of range")
    return -units if negative else units


def _csv_rows(text: str) -> tuple[Reader, list[str]]:
    for delimiter in (",", ";", "\t"):
        rows = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter, strict=True)
        header = next((row for row in rows if any(value.strip() for value in row)), [])
        keys = [_header_key(value) for value in header]
        if len(keys) > 1:
            nonempty = [key for key in keys if key]
            if len(set(nonempty)) != len(nonempty):
                raise TransactionCsvError("CSV contains duplicate column headers.")
            return rows, keys
    raise TransactionCsvError("CSV must contain a header row with transaction columns.")


def parse_transaction_csv(data: bytes, amount_direction: AmountDirection | None) -> TransactionCsv:
    """Parse Discover and common header-based bank/card CSV exports. Positive means outflow."""
    try:
        raw_text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise TransactionCsvError("CSV must use UTF-8 text encoding.") from exc
    if "\x00" in raw_text:
        raise TransactionCsvError("CSV must use UTF-8 text encoding.")

    try:
        return _parse_rows(raw_text, amount_direction)
    except csv.Error as exc:
        raise TransactionCsvError(
            "CSV contains invalid quoting or a field that is too large."
        ) from exc


def _parse_rows(text: str, amount_direction: AmountDirection | None) -> TransactionCsv:
    rows, headers = _csv_rows(text)
    discover = set(filter(None, headers)) == _DISCOVER_HEADERS
    post_date = _column(headers, _POST_DATE)
    transaction_date = _column(headers, _TRANSACTION_DATE)
    description = _column(headers, _DESCRIPTION)
    category = _column(headers, ("category", "issuercategory"))
    type_column = _column(headers, ("type", "transactiontype"))
    amount = _column(headers, _AMOUNTS)
    debit = _column(headers, _DEBITS)
    credit = _column(headers, _CREDITS)
    separate_amounts = debit is not None and credit is not None
    if (post_date is None and transaction_date is None) or description is None:
        raise TransactionCsvError("CSV needs a date column and a description column.")
    if not separate_amounts and amount is None:
        raise TransactionCsvError(
            "CSV needs an amount column or separate debit and credit columns."
        )
    if amount_direction is None and not discover and not separate_amounts:
        raise TransactionCsvError("Choose whether positive amounts represent spending or income.")

    transactions: list[RawTransaction] = []
    row_count = 0
    for row in rows:
        if not any(value.strip() for value in row):
            continue
        row_count += 1
        if row_count > _MAX_ROWS:
            raise TransactionCsvError("CSV exceeds the 10,000 transaction row limit.")
        line = rows.line_num
        if len(row) != len(headers):
            raise TransactionCsvError(
                f"CSV row {line} has a different number of columns than its header."
            )
        posted = row[post_date].strip() if post_date is not None else ""
        trans_date = row[transaction_date].strip() if transaction_date is not None else ""
        try:
            date_posted = _parse_date(posted or trans_date)
            date_transacted = _parse_date(trans_date) if trans_date else None
        except ValueError as exc:
            raise TransactionCsvError(f"CSV row {line} has an invalid date.") from exc

        try:
            if debit is not None and credit is not None:
                debit_value = abs(_minor_units(row[debit].strip() or "0"))
                credit_value = abs(_minor_units(row[credit].strip() or "0"))
                if debit_value and credit_value:
                    raise ValueError("multiple amounts")
                amount_minor = debit_value - credit_value
            else:
                assert amount is not None
                amount_minor = _minor_units(row[amount].strip())
                if amount_direction == "positive_income":
                    amount_minor = -amount_minor
        except ValueError as exc:
            raise TransactionCsvError(f"CSV row {line} has an invalid amount.") from exc

        if not amount_minor:
            continue
        description_raw = row[description].strip()
        if not description_raw:
            raise TransactionCsvError(f"CSV row {line} is missing a description.")
        kind_hint = (
            _TYPE_HINTS.get(row[type_column].strip().lower()) if type_column is not None else None
        )
        issuer_category = (row[category].strip() or None) if category is not None else None
        if (
            amount_minor < 0
            and issuer_category
            and re.match(r"^payments?\b", issuer_category, re.IGNORECASE)
            and _PAYMENT_ABBREVIATION.search(description_raw)
        ):
            kind_hint = "payment"
        transactions.append(
            RawTransaction(
                posted_date=date_posted,
                transaction_date=date_transacted,
                description=description_raw,
                amount_minor=amount_minor,
                currency="",  # The selected account supplies the currency.
                kind_hint=kind_hint,
                issuer_category=issuer_category,
            )
        )
    if not transactions:
        raise TransactionCsvError("CSV has no nonzero transactions.")
    return TransactionCsv(discover, tuple(transactions))
