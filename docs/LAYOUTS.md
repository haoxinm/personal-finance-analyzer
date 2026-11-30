# Statement layouts

Personal Finance Analyzer identifies a statement's **layout** — its column and section structure — and keeps
that separate from **who issued it**. No bank name is hard-coded anywhere in the code, fixtures,
or tests; issuers are your own local data (`pfa issuers`), matched by substring against
each issuer's `match_terms` on the statement's first page.

Every layout, and the generic fallback, shares a few rules (owned by `ingest/layout.py`):

- **Money** is parsed only through one shared function, which uses `Decimal` (never `float`) and
  understands `1,234.56`, `-12.34`, `(12.34)`, `12.34 CR`, `12.34-`, and a leading `$`.
- **Amounts are signed integer cents; positive = money leaving you.** Every parser has a test
  asserting the sign of a purchase, a refund, and a payment explicitly — not just a total, which
  can hide a matched pair of sign flips.
- **Reconciliation.** Every parser reads the statement's own totals (per-section totals, a running
  balance, or the opening/closing balance equation — whichever the layout prints) and the import
  banners a warning rather than silently accepting numbers that don't add up. This is also how
  **layout drift** is caught: a `detect()` score that quietly decays, or a shape assertion (an
  expected column or section) that stops matching, both flag the statement for a spot-check
  instead of trusting a possibly-broken parse.
- **Account masks** are the last 4 digits only, and are local-only data — never sent to an LLM.

> **Layouts the templates don't handle.** The recommended path for a statement none of these
> layouts (or a saved layout spec) fits is the **LLM extractor**: choose it for that statement in
> Spending › Import, or `pfa import x.pdf --parser-id llm --pages 1-3`. It is opt-in per
> statement, sends only the pages you select (redacted: card/account numbers masked, emails and PII
> terms removed) to your configured endpoint — a local model keeps everything on your machine — and
> is never auto-confirmed. See the [README](../README.md#using-an-llm-local-or-remote). The
> hand-built layout specs below remain the no-LLM, fully deterministic option.

## The built-in layouts (A–D, and the seed layouts E–I)

### Layout A — `layout_a_credit` (sectioned, dual-date)

Sections `Payments and Other Credits` / `Purchases and Adjustments` / `Fees` / `Interest Charged`,
each closed by a `TOTAL <SECTION> FOR THIS PERIOD` line carrying that section's own total — the
strongest reconciliation signal of the four layouts, because it localizes a dropped row to one
section. Both a transaction date and a posting date are printed.

### Layout B — `layout_b_credit` (dual-table, capitalized)

Two **separate** tables: `ACCOUNT ACTIVITY` (the actual transactions) and `INTEREST CHARGED` (APR
and balance-subject-to-interest rows — not transactions at all; a parser that treats it as one
would store an APR as a dollar amount). Only `ACCOUNT ACTIVITY` is parsed for transactions; the
label `PURCHASES` appears in both tables, so which table you're in — never the label alone —
decides how a row is read. One date column only; the year is inferred from the statement period.

### Layout C — `layout_c_credit` (repeating headers as delimiters)

No section headings — a repeated column-header row is the section delimiter, and its second
column names the section (`PAYMENTS AND CREDITS` or `PURCHASES`). Watch for `TRANS. DATE` vs.
`TRANS DATE` (punctuation varies) and re-derive column positions per section, since the two
sections don't share a column count. The `MERCHANT CATEGORY` column, where present, is captured
into `issuer_category` — a free, deterministic, local-only signal the classification cascade
consults before ever asking an LLM.

### Layout D — `layout_d_bank` (bank statement, debit/credit columns)

The reference **bank statement** shape, and also the shape of most **debit-card** activity — there
is no separate debit-card layout (see the README's [supported layouts](../README.md#supported-statement-layouts)
section). Separate withdrawal/debit and deposit/credit columns decide the sign, not a printed `-`
or `CR`; a row with values in both columns is an error, not a guess. A running balance printed on
(most) rows is the strongest reconciliation signal available: `balance[i] = balance[i-1] -
amount[i]` pinpoints the exact row that was dropped or mis-signed. A payment from this account to
a tracked credit card is classified as a transfer, not spend — the purchase was already counted on
the card statement.

### Seed layouts E–I (credit-card shapes)

Five more built-in layouts ship with the app, each named by *shape* and recognised by structure
(its column-header row, section headings and repeated blocks), never by issuer. They share one
header-anchored table engine (`ingest/table_engine.py`), which reads column roles from the header
labels — including a header stacked over two or three lines — instead of guessing from the data.
The engine also repairs OCR spacing in numbers and dates (`15 .00`, `07/1 6`, `08 /11`,
`$ 200.00`), reads `MM/DD`, `MM/DD/YY` and month-name (`Jan 15`) dates, folds wrapped description
lines (and foreign-currency lines) into the row above, ignores a sidebar printed to the right of
the amount column, and infers the sign from the section: an unsigned amount under a
payments/credits heading is a credit. Money is still parsed only by `layout.parse_money`.

| Layout | Shape |
|---|---|
| `layout_e_credit` | Sectioned (`Payments and Other Credits`, `Purchases and Adjustments`, `Interest Charged`), dual dates, reference and account number columns, header stacked over two lines, `TOTAL … FOR THIS PERIOD` per section (zero-amount interest rows included) |
| `layout_f_credit` | `Sale Date`/`Post Date` header stacked over lines, a payment that prints only a post date, per-holder and promo sub-headings, fee/interest totals, a rewards sidebar on the same rows, no printed period (year from the `<year> totals year-to-date` heading) |
| `layout_g_credit` | Per-holder section headings (`<name> #1234: Transactions`), the column header repeated under every section (a section may have no rows), month-name dates, fee/interest totals, period as `Mon D, YYYY – Mon D, YYYY` |
| `layout_h_credit` | An activity page without its summary block: one `Date of Transaction` column, upper-case sub-sections, no totals, period derived from a `Statement Date` footer plus `N Days in Billing Period`. Layout B has the same table but needs a printed period block and keeps those statements |
| `layout_i_credit` | One header with a `Category` column, no sections, `MM/DD/YY` dates, `$ 200.00` amounts (a negative as `$ -12.12`), a header whose first date label wraps over two lines (`Trans.` / `Date`), a reference number wrapped onto a second line; period as `Activity Period: Mon D – Mon D, YYYY` |

Each one is covered by synthetic fixtures (`tests/fixtures/gen/layout_[e-i].py`), goldens with
per-kind sign assertions, section-total reconciliation where the layout prints totals, and rows in
the cross-`detect()` matrix. Layout A's and B's `detect()` were tightened at the same time: A no
longer claims a page on a `TOTAL … FOR THIS PERIOD` line alone (it needs the single-line
`Reference Number`/`Account Number` header its parser requires), and B defers to H when a page has
no printed period but does have a `Statement Date` footer.

### Template names

Template ids stay stable and issuer-free, but each has a descriptive default label (for example
*Sectioned credit card, dual dates, ref # columns*) and you can give any built-in template your own
display name — Rules › Extractors › Templates, or `PUT /api/parsers/{id}/display-name` (and `DELETE`
to reset). The display name is shown wherever a template is named, with the id kept as a tooltip;
it is stored locally (`template_names`) and is never sent to an LLM. Layout specs already carry a
name of their own.

## Auto-detect and which extractor is used

Every extractor id is accepted wherever one can be chosen (import, re-import, an issuer's default):
a built-in template id, `generic_table` (the fallback, selectable explicitly), a layout spec, `llm`,
and the pseudo-extractor **`auto`** ("Auto-detect (best template)"). `auto` is resolved on the
actual document and the statement always records the *real* winning parser, never `auto`.

Precedence when a statement is uploaded or re-proposed:

1. **The issuer's remembered choice** (a spec or a template) wins, if it is confident
   (score >= 0.8) for this document; otherwise normal scoring applies. A remembered `llm` has no
   score, so it never beats a confident local extractor: it is proposed only when scoring is not
   confident, and only while the LLM is configured. Remembering `auto` means "no fixed choice":
   it is stored on the issuer as `default_parser_id = "auto"` (never a spec or template, even when
   a layout spec happened to win that time), and proposals then use the normal scoring below.
2. The configured LLM default, if set.
3. **Template-first scoring.** Built-in templates are scored first. If the best one scores >= 0.8
   it is used and the issuer's layout specs are not consulted: a spec's `detect()` score is a
   constant set by hand, so it must not outvote a template that really matches. Only when no
   template is confident are the issuer's approved specs scored too, and the best overall wins (a
   template wins ties). Below 0.5 the generic parser runs. The 0.8 bar is one constant
   (`registry.TEMPLATE_CONFIDENT_SCORE`, which `pipeline.CONFIDENT_SCORE_THRESHOLD` equals).

A re-import's "Auto-detect" row names what it would pick for that statement, never the extractor
that just failed on it. An issuer's default can be cleared again (`PATCH /api/issuers/{id}` with an
explicit `null` for `default_parser_id` or `default_spec_id`; an omitted field is left alone).

To force a spec over a matching template, choose it explicitly or remember it for the issuer.

## Anything else: the generic parser and layout specs

A statement that doesn't confidently match one of the layouts above runs through the **generic
fallback parser**. It first tries the row-shape heuristics (column positions, no layout-specific
knowledge), then the same header-anchored engine the seed layouts use, and keeps whichever reads
more rows: column roles from the header labels (including extra reference/account/category
columns and a blank date column), month-name and two-digit-year dates, OCR spacing repair,
wrapped descriptions, section headings, per-holder headings, a sidebar right of the amount
column, and section-based sign inference. With fewer than three rows it needs more structure than
a bare header (section headings, a stacked or repeated header) before it is trusted. If that also
isn't confident, nothing is silently guessed:

1. Its best-effort result shows as a **correctable preview table** in the web UI before you commit
   the import.
2. You map columns by clicking (date / description / amount / category), pick a date format, and
   mark section boundaries. That produces a **layout spec** — plain YAML, no code — saved locally
   and tried automatically on the account's next statement.
3. A spec obtained any other way (shared by another user, written by hand) can be pasted in and
   goes through the same validation as a hand-mapped one: checked against a JSON Schema, with
   every regex length-capped and screened for catastrophic backtracking before it is ever run,
   because a layout spec is untrusted input even once approved.
4. "Contribute this layout" exports the spec plus a **synthetic fixture generated from it** — never
   the real statement — for upstreaming into the built-in set.

## Adding a new built-in layout

See [CONTRIBUTING.md](../CONTRIBUTING.md#adding-a-parser) for the full walkthrough. In short: one
parser file under `src/personal_finance_analyzer/ingest/parsers/`, one `LayoutBuilder` describing its column
bands, one golden fixture set, and one row added to the cross-`detect()` matrix that checks every
parser scores every other layout's fixtures below its own — so a new layout can't accidentally
start claiming another layout's statements.
