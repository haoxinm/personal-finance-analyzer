# Personal Finance Analyzer

Personal Finance Analyzer is a local-first app for understanding your own money. It turns your
credit-card, debit-card and bank-statement PDFs into a searchable, categorized spending history;
reads your W-2, 1099 and 1040 forms into an income and tax picture with a per-person federal tax
estimate; tracks your net worth from the balances you enter and forecasts it forward; and can back
everything up into one file to move to another machine. It runs entirely on your own computer
(macOS, Windows or Linux): there is no account, no hosted service, no telemetry, and no server to
trust with your documents. An LLM is optional, and can be a model running locally (Ollama, LM
Studio) so that nothing leaves your computer at all.

```console
$ pipx install personal-finance-analyzer
$ pfa migrate
$ pfa import ~/Downloads/january-statement.pdf
$ pfa classify
$ pfa report --from 2026-01-01 --to 2026-01-31
$ pfa serve       # opens the local web UI
```

> **Upgrading from Spend Analyzer?** Your data, settings and API key carry over automatically; see
> [Upgrading from Spend Analyzer](#upgrading-from-spend-analyzer).

## What's in it

The web UI is organized in four sections (plus a user bar, below); everything in it has a CLI
counterpart except the layout mapper, transaction CSV import, and the forecast.

### Spending

- **Import native digital PDF statements** (not scanned/OCR) from credit cards, debit cards and bank
  accounts: one row per transaction with a signed amount in cents, a posted date and a normalized
  merchant description. Pick which pages to keep and parse; for layouts the built-in templates
  don't handle, map the columns by hand (a reusable layout spec) or opt in to the LLM extractor
  for that statement. Re-importing a PDF or an overlapping period never creates duplicates.
- **Import transaction CSVs** from Discover and other bank or card exports. Choose the owner and
  account under **Spending › Import**, then review how many transactions were added or already
  present. See [Importing transaction CSVs](#importing-transaction-csvs) for supported formats.
- **Classify every transaction** into a fixed two-level category taxonomy via a rules-first
  cascade: kind detection, your own rules, ~120 built-in rules, the issuer's own category column,
  a cache of past classifications, then an LLM only for what nothing local could resolve; the rest
  lands in a **Review** queue.
- **Keep two kinds of correction apart.** *Editing a transaction* (the edit popover, a bulk update,
  or **Accept** on Review) changes only that transaction and always wins over every rule, the cache,
  the LLM and any re-classify. *"Always categorize this merchant this way"* saves a rule for the
  merchant's future transactions; it reaches existing ones only when you press "Apply to existing"
  on the Rules screen, and never changes one you edited by hand. Precedence: one-time edits > your
  rules > built-in rules > issuer category and merchant cache > LLM.
- **See where sources disagree, and pick one in a click.** The higher-precedence answer always
  wins by default, but when your rules, the built-in rules, the issuer's label and the saved
  merchant answer name different categories, Review and the transaction edit dialog list each as a
  suggestion chip ("Grocery › Wholesale clubs · built-in"; the applied one is marked *Current*).
  One click uses a lower-priority one as a one-time edit of that transaction only, with an Undo.
  The Transactions screen flags such rows and has a *Conflicting suggestions* filter. Suggestions
  are read from what is already stored: they never call an LLM. The answer already applied is a
  plain *Current* chip, not a button (clicking it could only freeze the row).
- **Hand an edited row back to the rules.** A one-time edit is final for every rule and re-run, so
  the edit dialog (and a bulk bar on Transactions) has *Revert to automatic*: it clears the edit and
  re-runs your rules, the built-in rules, the issuer's label and the saved merchant answer for that
  row, never an LLM (if none answers, the row becomes Uncategorized and flagged for review). On an
  edited row the chip the rules would pick is marked *Automatic*. Undo puts the edit back. A kind
  you changed by hand stays; the original kind is not stored.
- **Fix an import.** *Re-import* a statement from its kept PDF (same extractor by default, or a
  different one): the rows are rebuilt and classified again, and your edits are kept unless you
  choose to discard them; edits that cannot be matched to exactly one rebuilt row are reported, not
  guessed. You can also correct a single transaction's **date, amount or description** in the edit
  dialog: the imported value is remembered ("Imported as ..." with a restore), rules still match the
  merchant as imported, and overlapping re-imports still skip the row as a duplicate. A statement
  that was read but yielded **no transactions** is flagged as needing attention (also in the folder
  scan's problem list) instead of counted as imported, and a re-import that would leave a statement
  with no rows is refused unless you confirm it. The re-import offers every extractor that fits the
  PDF, scored. Choose **Re-import with parser…** to pick a template by ID using the saved pages.
  You can expand page selection and other options. This choice applies only to that statement.
  If a statement was filed under the wrong person, *change
  person* moves it and its rows to that person's matching account; *change bank* moves it to the
  same person's account under another issuer.
- **Add a missed transaction, exclude a bogus one.** A transaction can be **added by hand** to an
  imported statement (its account and person come from the statement); it is filed by your rules,
  the built-in rules and the saved merchant answers, never by an LLM, and is never deleted by a
  re-import. When a later import or re-import finds the same date and amount on the bank's
  statement, the hand-added row is merged into it (your category, kind and note are kept). A row
  read from a statement cannot be deleted, because a re-import would bring it back: **exclude** it
  instead. An excluded row stays on file (so an overlapping statement does not re-add it and it
  survives a re-import) but is left out of every chart, total, export and the review queue; an
  excluded line is also taken out of the statement's reconciliation. The grid can show excluded or
  hand-added rows only.
- **Correct a statement itself.** The statement's period can be corrected (the detected one is
  remembered and can be restored; row dates do not change), the currency of an account can be
  changed (all its rows follow), and a re-import can **flip the sign** of every amount when an
  extractor read debits and credits the wrong way round (the import list suggests it when flipping
  would make the statement reconcile). Reconciliation is computed from the rows as they are now,
  including corrections, hand-added and excluded rows.
- **Reconcile every import** against the statement's own printed totals and warn, rather than
  silently accept numbers that don't add up; **never double-count a card payment** (a payment from
  a tracked checking account is a transfer on both sides, not spend).
- **Chart and report** spending by category over time, in the web UI or with `pfa report`.

### Income & tax

- **Import W-2, 1099-INT/DIV/B/NEC/MISC, consolidated 1099, Form 1040 and Form 1040-NR PDFs** (`pfa tax import`,
  or **Income & tax › Import**) to see income by category and payer, withholding, refund or amount
  owed, effective and all-in tax rates, and a year-over-year comparison. W-2 and 1099 forms are the
  source of income and the 1040 the source of tax owed, so nothing is counted twice.
- **Estimate** computes a per-person federal tax estimate ("Refund $X" / "Owe $X") from the forms
  plus a few inputs you enter (filing status, deduction, credits, payments), with your filed 1040 as a
  cross-check. It is a labelled estimate, not tax advice. See [docs/TAX.md](docs/TAX.md).

### Net worth

- **Track net worth** with monthly balances for checking, savings, investments, retirement accounts
  such as a 401(k) or IRA, and credit cards. The summary shows assets and net worth with retirement
  included and excluded. It lists each retirement account separately. Balances carry forward into
  months with no entry. Closed zero-balance accounts are not flagged as stale.
- **Forecast** net worth to a year you choose from your balances, tax forms and spending, with
  adjustable income growth, tax rate, spending growth, investment return, inflation, retirement and
  one-off events; built-in and saved presets; nominal or starting-year dollars. A deterministic
  illustration, not advice. See [docs/FORECAST.md](docs/FORECAST.md).
- **Customizable Overview**: drag, resize, hide and add panels, including your own from a one-line
  query such as `sum(spend where category = restaurant) / sum(spend) * 100`, with live preview and
  templates. See [docs/DASHBOARD.md](docs/DASHBOARD.md).

### Settings

- **LLM** (off by default; local or remote), **Privacy** (names and numbers to strip before any LLM
  call), **Tax parameters** (the opt-in yearly check), and **Backup & restore**, which seals your
  whole data directory and your documents folder into one passphrase-encrypted `.pfabackup` file
  for moving machines (see [Moving to another machine](#moving-to-another-machine)).

### Your PDFs, readable without the app

Every statement and (if you opt in) tax form you import is kept as an ordinary PDF in a **documents
folder** with a name you can read and remember, next to, not inside, the database:

```
<documents folder>/
  README.txt
  Alex/Statements/Chase/2024-03 Chase credit 1234.pdf
  Alex/Statements/Ally Bank/2024-03 Ally Bank checking 5678.pdf
  Alex/Tax/2024/W-2 - Acme Corp.pdf
  Alex/Tax/2024/1099-INT - Ally Bank.pdf
  Shared/...                       not assigned to a person
```

Open it with Finder, Explorer, File Station or `ls`; copy, back up or print the files without the
app. The default is `documents/` inside the data directory; `PFA_DOCUMENTS_DIR` (or
`[storage] documents_dir` in `config.toml`) puts it anywhere else, for instance a NAS share (PDFs
are fine on a network share, the database is not). In Docker it is `./pfa/documents`, beside
`./pfa/data`. File names never contain an SSN, an EIN or a full account number. If you move or
rename a file inside the folder the app still finds it; if you delete one the screens say "PDF not
found". `pfa documents reorganize` re-applies the names after you rename a person or an account (the
app never renames files by itself), and `pfa documents check` lists what is missing or not
referenced. Details: [docs/CLI.md](docs/CLI.md#documents).

**Drop PDFs in, they get imported.** The folders say whose a file is and what it is, so you can
also put PDFs there yourself (from any computer, over the NAS share) and the app imports them,
with the same recognition, categorization and review queue as an upload:

```
<documents folder>/
  Alex/Statements/Chase/anything.pdf      -> a statement for Alex (any name, any subfolders)
  Alex/Tax/2024/W-2 from Acme.pdf         -> a tax form for Alex (the form's own year wins)
  Sam/Statements/Amex/march.pdf           -> a statement for Sam
```

The folder name must be the name of a person in the app (capitals and spacing do not matter);
an unknown name is reported, never created. Files stay exactly where you put them, a PDF still
being copied waits until it is complete, and anything the app cannot import (unknown person, a
password-protected PDF, a layout it does not recognise yet) is listed on the Import page with the
reason, a Retry button and Dismiss (a dismissed file shows up again if it changes). Deleting a statement or tax document in the app **keeps** your PDF
(tick "Also delete the PDF file" to remove it too); it is not imported again unless the file
changes or you press Import again. It is **off by default**: turn on *Folder imports* in Settings (or run
`pfa documents scan` once). If an LLM is enabled, new statements' descriptions are sent to it for
categorization without a click, exactly as after an upload. See
[docs/CLI.md](docs/CLI.md#folder-imports) and, for a NAS, [docs/DOCKER.md](docs/DOCKER.md#dropping-pdfs-into-the-folder-folder-imports).

### Everyone gets their own view

Every page except Settings has a user bar ("All users" plus one chip per user, a dropdown beyond
six). The choice is kept in the `?user=` URL parameter, so a view can be bookmarked, and remembered
in your browser between screens.

## Quick start

```console
$ pipx install personal-finance-analyzer   # or: pip install personal-finance-analyzer
$ pfa migrate               # create/upgrade the local database, sync the taxonomy
$ pfa import statement.pdf  # extract + propose an issuer/parser; confirms automatically
                            # when confident, otherwise prints the confirm command
$ pfa import odd.pdf --pages 1-3,5 --parser-id llm   # optional: parse chosen pages
                            # with your configured LLM (see "Using an LLM")
$ pfa classify              # run the rules-first cascade over new transactions
$ pfa report --from 2026-01-01 --to 2026-01-31
$ pfa tax import w2-2025.pdf  # optional: income & tax from tax forms
$ pfa serve                 # local web UI at http://127.0.0.1:<port>/?token=<token>
```

`pfa` is the command; `personal-finance-analyzer` is the same program under its long name. See
[docs/INSTALL.md](docs/INSTALL.md) for requirements, upgrading, uninstalling and troubleshooting, and
[docs/CLI.md](docs/CLI.md) for the full command reference.

Running from a source checkout? After `git pull`, rebuild the web UI with
`cd frontend && npm ci && npm run build` (an editable install never does; `serve` warns when the
build is missing or stale).

### Run it on a NAS or home server (Docker)

A multi-arch (amd64 and arm64) image runs the same app behind a password login, with your database
and PDFs in plain folders on the host that survive `docker volume prune` and are readable without
the app. **It is built for your home network only: it refuses connections from anywhere that is not
a local (private) address, and you should never make it reachable from the internet.**

```console
$ mkdir pfa-app && cd pfa-app
$ curl -O https://raw.githubusercontent.com/haoxinm/personal-finance-analyzer/main/docker-compose.yml
$ mkdir -p pfa secrets                                    # pfa = your data, secrets = the password
$ openssl rand -base64 24 > secrets/pfa_password.txt      # create the login password (see below)
$ chmod 600 secrets/pfa_password.txt
$ nano docker-compose.yml     # set PUID/PGID (run `id`), TZ, and PFA_ALLOWED_HOSTS to the name or IP you will browse to
$ docker compose up -d
$ cat secrets/pfa_password.txt                            # the password to type on the login page
```

Then open `http://<nas-name-or-ip>:8756` from a computer or phone on the same network and sign in.

The login password works as described under [Creating the password](#creating-the-password) below:
in the container the compose file already points `PFA_PASSWORD_FILE` at `secrets/pfa_password.txt`
(make the file as the same NAS user whose ids you set in `PUID`/`PGID`, in the folder next to
`docker-compose.yml`), and changing it means writing a new password into that file and running
`docker compose up -d --force-recreate`. To keep only a hash, run the image's own helper
(`docker run --rm -it --entrypoint pfa ghcr.io/haoxinm/personal-finance-analyzer:latest auth
hash-password`) and see [docs/DOCKER.md](docs/DOCKER.md#option-2-store-only-a-hash) for the exact
compose lines (every `$` of a hash given directly in `PFA_PASSWORD_HASH` must be doubled to `$$`
in a compose file).

The same rules as on any home server apply (see [Keeping it off the internet](#keeping-it-off-the-internet)),
with two Docker specifics: bind the port to the NAS's LAN address in `docker-compose.yml`
(`"192.168.1.10:8756:8756"`) so no other interface listens (the default, `"0.0.0.0:8756:8756"`, is
IPv4 only on purpose: a bare `"8756:8756"` also listens on IPv6, where Docker hides who is
connecting), and note that on some Docker setups (IPv6 connections to a published port, Docker
Desktop, rootless Docker) the app cannot see the real address of the computer that connected, so the
network check cannot tell the internet from your LAN; it logs a warning when it notices (requests
from the container's default gateway). [docs/DOCKER.md](docs/DOCKER.md#keeping-it-off-the-internet)
explains when that happens and how to test yours.

See [docs/DOCKER.md](docs/DOCKER.md) for the storage layout, NAS specifics (Synology, Unraid,
TrueNAS), HTTPS behind a reverse proxy, running with no network access, backups and upgrades.

### Serving it on your home network

By default `pfa serve` listens on this computer only. To reach the app from other devices on your
home network (a spare PC or a home server), give it a login password and an address to listen on.
**It is built for your home network only: it refuses connections from anywhere that is not a local
(private) address, and you should never make it reachable from the internet.**

```console
$ printf '%s' 'a long passphrase of your own' > ~/.pfa-password && chmod 600 ~/.pfa-password
$ PFA_PASSWORD_FILE=~/.pfa-password PFA_ALLOWED_HOSTS=nas.local,192.168.1.10 \
    pfa serve --host 0.0.0.0 --no-open-browser          # then http://<this-machine>:8756
```

(`PFA_ALLOWED_HOSTS` lists the names or addresses you will browse to; a plain `pfa serve` on
`127.0.0.1` still needs no password and no token handling on your part.)

#### Creating the password

Anything but loopback will not start without a password. There is **one shared password** (no user
names or accounts: everyone who knows it sees the same data), at least **8 characters**; a long
random one is best, because a login page on a home server is worth guessing at. The password is
never stored by the app: it is read when the server starts and only a salted scrypt hash of it is
kept, in memory. Pick one of three ways to hand it over, in order of preference:

1. **A password file (recommended).** `PFA_PASSWORD_FILE=/path/to/file`, a file only you can read:

   ```console
   $ openssl rand -base64 24 > ~/.pfa-password     # a random password...
   $ printf '%s' 'a long passphrase of your own' > ~/.pfa-password    # ...or type your own instead
   $ chmod 600 ~/.pfa-password
   ```

   *Forgot it?* It is just a file: `cat ~/.pfa-password`. *Change it?* Write a new password into the
   same file and restart `pfa serve`. Everyone is signed out whenever the server restarts.

2. **Keep only a hash, so the password itself is written down nowhere.** Run the helper, type the
   password twice (nothing is shown as you type), and it prints one line starting with `scrypt$`:

   ```console
   $ pfa auth hash-password
   Password:
   Repeat for confirmation:
   scrypt$15$8$1$...$...
   ```

   Keep that line (just that line) in a file only you can read and point `PFA_PASSWORD_HASH_FILE`
   at it, or set it as `PFA_PASSWORD_HASH`. A hash cannot be read back: if you forget the password,
   make a new hash. Only one of the password and the hash may be set.

3. **A plain environment variable (simplest, least private).** `PFA_PASSWORD="your password"`.
   Anyone who can read the process environment or the file you set it in sees it. Fine for a first
   try.

When you open the site you get a plain page titled **Personal Finance Analyzer** with a single
**Password** box and a **Sign in** button; after that the app opens, with **Sign out** at the top
right. Five wrong passwords from one device within five minutes lock the login for that device for
the rest of the window, even for the right password; wait and try again. (A device is its IPv4
address, or its whole IPv6 /64, since one machine can use any address in it.) After 40 wrong
passwords from all devices together, every other device gets a single try per window, so you can
still sign in while someone guesses; after 200 attempts in five minutes the login refuses everyone,
even the right password, until the window has passed.
A session ends after 8 hours without use, or when the server restarts.

#### Keeping it off the internet

The app refuses computers outside your local network: a request from a public address gets
`403 Forbidden` before the login page is even shown (private, link-local and loopback ranges are
allowed; `PFA_ALLOWED_CLIENTS` changes that, for example `private,100.64.0.0/10` to add Tailscale).
That is a safety net, not the lock on the door: behind some proxies and NAT layers the app cannot
see who is really connecting (it logs a warning when it notices requests from a gateway address).
What actually keeps your finances private:

- **Never port-forward `8756` on your router** (and no "DMZ" host), and switch off UPnP/NAT-PMP
  automatic port forwarding. Check from outside: on a phone with Wi-Fi off, the address
  `http://<your public IP>:8756` must not load.
- **Listen on the LAN address only** (`--host 192.168.1.10`) rather than every interface.
- **To reach it from away from home, use a VPN** (Tailscale, WireGuard, or your router's built-in
  VPN server), never an open port. A reverse proxy in front must stay LAN-only as well, and
  needs `PFA_TRUSTED_PROXIES` set so the app can see who is really connecting.

## Upgrading from Spend Analyzer

This project was called *Spend Analyzer* (package and command `spend-analyzer`). Nothing needs to be
exported or moved by hand. Replace the installed package, since the old and new ones both ship a
`spend-analyzer` command:

```console
$ pipx uninstall spend-analyzer             # or: pip uninstall spend-analyzer
$ pipx install personal-finance-analyzer    # or: pip install personal-finance-analyzer
$ pfa migrate
```

What carries over automatically the first time you run a command that opens the database
(`pfa migrate`, `pfa serve`, `pfa import`, ...). Read-only commands such as `pfa llm show` or
`pfa backup inspect` never move anything; until the first of those commands runs they simply keep
reading the old directory:

| What | Before | Now |
|---|---|---|
| Data directory | `~/Library/Application Support/SpendAnalyzer` (macOS), `%LOCALAPPDATA%\SpendAnalyzer` (Windows), `~/.local/share/spend-analyzer` (Linux) | `.../PersonalFinanceAnalyzer`, `%LOCALAPPDATA%\PersonalFinanceAnalyzer`, `~/.local/share/personal-finance-analyzer`: the old directory is renamed in place (never copied). If that fails, or an old `spend-analyzer serve` still has the database open (stop it and restart), the old one keeps being used; if both exist the new one wins with a warning |
| Database file | `spend.db` | `finance.db`, renamed inside whichever data directory you use |
| Kept PDF copies | `statements/<sha256>.pdf`, recorded by absolute path | moved to readable names in the [documents folder](#your-pdfs-readable-without-the-app) the first time a command that opens the database runs (copy, flush, record, then delete the old file; safe to interrupt) |
| LLM API key (OS credential store) | service `spend-analyzer` | service `personal-finance-analyzer`, copied and the old entry deleted the first time the key is really used (an LLM call or a save), never by `pfa doctor`, `pfa llm show` or the Settings screen, which only read it |
| Environment variables | `SPEND_ANALYZER_HOME`, `SPEND_ANALYZER_LLM_API_KEY`, `SPEND_ANALYZER_<SECTION>__<FIELD>` | `PFA_HOME`, `PFA_LLM_API_KEY`, `PFA_<SECTION>__<FIELD>`; the old names still work, the new ones win |
| Command | `spend-analyzer ...` | `pfa ...`; `spend-analyzer` remains as a deprecated alias that prints a one-line stderr notice |
| Backups | `*.spendbackup` | `*.pfabackup`; old files can still be inspected and restored |
| Web UI | remembered user selection | carried over in the browser |

A directory you point at with `SPEND_ANALYZER_HOME` or `PFA_HOME` is never moved. Details and
troubleshooting: [docs/INSTALL.md](docs/INSTALL.md#upgrading-from-spend-analyzer).

## Privacy model

This is the reason to run this instead of a hosted budgeting app.

- **Everything runs locally.** PDF extraction, parsing, deduplication, the rules engine, the
  database, and the web UI all run as one program on your machine. There is no telemetry and no
  analytics. By default there is no update check either: the one exception is the opt-in tax
  parameter check below.
- **The LLM is off by default** (`[llm] enabled = false`). The local rules cascade classifies most
  transactions on its own; anything it can't classify lands in a Review queue for you, not an API
  call. With the LLM off, nothing is ever sent anywhere.
- **If you turn an LLM on, exactly two things can be sent to the endpoint you configure** — each
  through its own audited code seam:
  1. **Classification** sends only the normalized, redacted merchant description of a transaction
     the local rules couldn't classify (e.g. `AMZN MKTP US*1A2B3` → `amazon`), as plain CSV text.
     Never dates, amounts, account numbers, issuer/bank names, or your issuer's category codes
     (`classify/llm/egress.py`).
  2. **Statement parsing with the LLM is opt-in, per statement.** Only when you choose the LLM
     extractor for a statement (Spending › Import, or `import --parser-id llm`) is the text of the
     pages *you selected* sent. Before it leaves, your personal-info entries are removed,
     email addresses are replaced, and any remaining card/account numbers (8+ digits) are masked
     to the last 4. Amounts and dates are kept, since they are the content being parsed
     (`llm/statement_parser.py`). LLM imports are never auto-confirmed.
- **Personal info you list is removed first, on both paths.** In Settings → Privacy, add your name,
  family members' names, phone numbers, address and account/SSN-like numbers (stored as
  `[privacy] pii_terms`, plus per-user aliases). Names match ignoring case, spacing and
  "Last, First" order (with an optional middle initial) and never inside a longer word. Phone and
  account numbers match in any format -- `(312) 555-0100` = `312.555.0100` = `3125550100` =
  `+1 312-555-0100` -- but never inside a longer run of digits. Entries are applied before the
  generic number masking, so nothing (not even the last 4 digits) of a listed number is sent. The
  Settings "Try it" box shows what a pasted sample looks like after redaction (local only), and
  the Import preview reports how many matches were removed (`core/pii.py`).
- **Local endpoint = nothing leaves your machine.** Local vs. remote is derived from the address:
  `localhost`, `127.0.0.1` and `::1` are local. The redaction and previews apply either way.
- **Preview before you send.** Settings shows the exact CSV a classification call would send,
  plus the instructions that go with it (your category and subcategory names, which are sent to the
  LLM provider too; `GET /api/classify/preview`), and Spending › Import shows the exact redacted page text a
  statement parse would send (`GET /api/statements/{id}/llm-preview`) — the same bytes the real
  call uses, built by the same code path.
- **One HTTP client, two callers.** Only `llm/client.py` imports an HTTP client, and only the two
  seams above may import it — checked by `tests/test_architecture_guards.py` on every change.
  Statement ingestion (`ingest/`) can never make a network call. The single other module that may
  import an HTTP client is the opt-in tax parameter check described next, and the same test pins
  that too.
- **Opt-in, once-a-year tax parameter check (off by default).** The federal tax estimate needs the
  IRS's yearly figures (brackets, standard deduction, limits), which ship inside the app for 2022 -
  2026. If you set `[tax] auto_update_params = true` (**Settings › Tax parameters**, or the file), the first tax
  estimate or summary you open in a calendar year makes **one plain HTTPS `GET`** of a single
  public file, `federal_params.yaml`, from this project's GitHub repository
  (`raw.githubusercontent.com/haoxinm/personal-finance-analyzer/main/src/personal_finance_analyzer/core/tax_data/federal_params.yaml`)
  and keeps a validated copy in your data directory, but only to ADD a tax year the app does not
  ship yet (each checked against the previous year); the figures of years the app ships are never
  replaced. The date is stored so it is not asked again that year, whatever the outcome. The request
  has no query string, cookies, credentials or proxy
  settings and carries none of your data (not your tax figures, not the installed version); GitHub
  sees your IP address like for any download. It never blocks the page and a network error is
  ignored. `pfa tax params update` (or the **Check now** button in Settings › Tax parameters) does the same on
  request, and you can instead supply your own file with `tax params import`. With the setting off,
  nothing is ever requested. See [docs/TAX.md](docs/TAX.md#where-the-parameters-come-from-and-the-opt-in-update).
- **Tax forms stay local unless you opt in.** W-2, 1099 and 1040 PDFs are read by deterministic
  local parsers, and the tax code imports neither an LLM nor an HTTP client
  (`tests/test_architecture_guards.py`). With an LLM configured, you can review and confirm
  selected pages after a web upload. CLI and folder imports have a separate, off-by-default
  automatic fallback for eligible unreadable pages, `[ingest] tax_llm_fallback = true`
  (Settings › LLM, or `llm set --tax-llm-fallback`). Tax return pages, including 1040-NR, stay
  local. For pages that are sent, SSNs, EINs and account numbers are masked to their last 4 digits, recipient /
  employee name and address rows are removed (best effort), and your personal-info entries from
  **Settings -> Privacy** (the same list and matching rules used for statements) are removed.
  Values read that way are tagged and marked "review", and `tax import --no-llm` turns it off for
  a run. Only the **last four digits** of a payer or account identifier are stored; full SSNs, ITINs
  and EINs are never written to the database, the logs or the extract cache, and your own and your
  spouse's numbers are never read. The PDF is deleted after import unless you set
  `[privacy] store_tax_pdf_copies = true`. See [docs/TAX.md](docs/TAX.md).
- **Account balances stay local.** The balances you enter for net worth (checking, savings,
  investment, credit card) live only in your local database. They are never exported, never part
  of any LLM payload, and the net-worth code (including the forecast, its manual past-year net worth
  and saved presets) imports neither an LLM nor an HTTP client.
- **Secrets** (an LLM API key) live in your OS credential store (macOS Keychain, Windows
  Credential Manager, Linux Secret Service), keyed per host — never in the database, the config
  file, or a log line. The key is looked up in this order: the `PFA_LLM_API_KEY` environment
  variable, then the OS keychain, then (only if you opt in) a plaintext key file. On a machine with
  no keychain at all (headless Linux, WSL, an SSH session, a container) saving a key fails with
  setup instructions rather than falling back silently; either export `PFA_LLM_API_KEY`, set up a
  Secret Service (see [docs/INSTALL.md](docs/INSTALL.md#linux-keychain-setup)), or switch on
  `[secrets] allow_file_store = true` (Settings -> LLM provider shows the toggle) to keep keys in
  `<data dir>/secrets/api_keys.toml`. That file is **plaintext at rest**, protected only by its
  `0600` permissions, used only while no keychain is available, and never part of a backup.
  Settings and `pfa doctor` both say which backend is in use. `pfa doctor` only *reads* the
  keychain (and creates neither the data directory nor the database on a fresh machine);
  `pfa doctor --write-test` is the explicit write round trip. A setting controlled by a `PFA_*`
  environment variable is never written to `config.toml` by a save, and the Settings toggle for the
  plaintext key file is disabled (with the variable's name) while one controls it.
- **Backups are encrypted by default and never carry secrets.** `backup create` (and Settings ->
  Backup & restore) seals the archive with a passphrase (scrypt + AES-256-GCM); skipping that is an
  explicit `--no-encrypt`. The OS-keychain API key is never read into one. The archive is built
  locally and goes nowhere on its own.
- **The local web server** binds `127.0.0.1` only, checks every request's `Host` header, and
  requires a random token minted fresh on every launch — so nothing else on your machine's network,
  let alone the internet, can reach it, and a malicious web page open in your browser can't either.
  (Serving it on your home network with `--host`, which is what the Docker image does, is the one
  deliberate exception: it refuses to start without a login password and answers only clients on
  your local network; see [Serving it on your home network](#serving-it-on-your-home-network) and
  [docs/DOCKER.md](docs/DOCKER.md#authentication).)

See [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md) for the full, code-verified security
checklist, and [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## Moving to another machine

Switching computers should not mean re-importing every statement and tax form. Back up on the old
one, copy the single file, restore on the new one:

```console
$ pfa backup create ~/Desktop/          # old machine; asks for a passphrase
$ pipx install personal-finance-analyzer                      # new machine
$ pfa backup restore pfa-2026-10-30.pfabackup
$ pfa llm set-key                       # only if you use a remote LLM that needs a key
$ pfa serve
```

The same two actions are in the web UI under **Settings -> Backup & restore**. A backup holds your
database, your documents folder (the PDFs, under their readable names), layout specs and settings,
and is **encrypted with a passphrase by default** because it contains everything the app knows about your finances (there is no way to
recover a lost passphrase). It never contains your LLM API key: that stays in the OS credential
store of the machine that made it, so enter it again on the new one. Restore checks the whole file
before touching anything, migrates a backup made by an older version, and refuses one from a newer
version (including `.spendbackup` files made before the rename). If the new machine already has data, `restore` needs `--replace`, which moves the existing
data directory aside to `<name>.<timestamp>.before-restore` instead of deleting it; the plaintext key file and the `[secrets]` opt-in of the machine being
restored into are kept (they are not part of a backup). The PDFs are written into your documents
folder in place: nothing already there is deleted or overwritten (files that are not part of the backup
are reported, not removed), so the folder can be a mount point or a share. See
[docs/CLI.md](docs/CLI.md#backup).

## Using an LLM (local or remote)

The LLM is optional. It is used to classify leftover transactions and, if you choose, to parse
statements whose layout the built-in templates don't handle. You can configure it **before or
after `pfa serve` has started — no restart is needed.** `config.toml` is re-read on
every request, so a running server picks up changes made from the Settings screen, from
`pfa llm ...`, or by editing the file by hand.

Pick whichever of these suits you; they all write the same settings.

**1. The CLI** (`--preset` fills in the URL and API format; add `--model`; the model is optional for
single-model local servers such as llama.cpp or vLLM, but OpenAI and Anthropic require one):

```console
$ pfa llm set --preset ollama --model llama3.1 --enable            # local, no key
$ pfa llm set --preset lm-studio --model qwen2.5-7b-instruct --enable
$ pfa llm set --preset openai --model gpt-4.1-mini --enable        # remote
$ pfa llm set-key                                                  # prompts, hidden
$ pfa llm set --preset anthropic --model claude-sonnet-4-5 --enable
$ pfa llm set-key
$ pfa llm test        # one real round trip; `llm show` prints the current settings
```

Presets: `ollama`, `lm-studio`, `openai`, `openai-responses`, `anthropic`, `openrouter`. Use
`pfa llm disable` to turn it off again.

**2. `config.toml`** (see [INSTALL.md](docs/INSTALL.md#data-location) for where it lives):

```toml
[llm]
enabled = true
base_url = "http://localhost:11434"   # or https://api.openai.com, https://api.anthropic.com, ...
api_format = "openai_chat"            # openai_chat | openai_responses | anthropic_messages
path = ""                             # empty = the format's default path
model = "llama3.1"                     # optional for single-model local servers; OpenAI/Anthropic need one
# temperature = 0.0                   # omit to not send one (some newer models reject it)
# max_tokens = 4096
# reasoning_effort = "low"            # minimal | low | medium | high | xhigh | max
# extra_body = { top_p = 0.9 }        # merged into every request body
# extra_headers = { "HTTP-Referer" = "https://example.com" }

[ingest]
default_extractor = "auto"            # "llm" makes the LLM the default for new imports
```

**3. Environment variables** override the file for one run (handy in CI or containers):
`PFA_LLM__ENABLED=true`, `PFA_LLM__BASE_URL=...`,
`PFA_LLM__MODEL=...` (pattern `PFA_LLM__<FIELD>`), and the API key via
`PFA_LLM_API_KEY`.

**4. The Settings screen** in the web UI has the same fields. "Test connection" tests the values
currently in the form, saved or not.

**API format, path, and extra arguments.** The app talks plain HTTP to any endpoint that speaks one
of three formats: `openai_chat` (`/v1/chat/completions` — OpenAI, Ollama, LM Studio, vLLM,
llama.cpp, OpenRouter, ...), `openai_responses` (`/v1/responses`), or `anthropic_messages`
(`/v1/messages`). Set `path` if your server mounts the API elsewhere (a trailing `/v1` on the base
URL is handled). `temperature`, `max_tokens` and `reasoning_effort` are sent only if set; anything
else the endpoint supports goes in `extra_body` (e.g. `--extra-body '{"top_p": 0.9}'`), and custom
headers in `extra_headers` (`--extra-header KEY=VALUE`). `structured_output` asks for
schema-constrained JSON and falls back automatically if the server rejects it. Older configs using
`mode`/`provider`/`api_base` are migrated automatically. Full option list:
[docs/CLI.md](docs/CLI.md#llm).

## Spending in detail

The overview above covers what the Spending section does; the details that matter when something
looks off:

- **What is parsed is your choice.** The Import screen shows page thumbnails (the CLI has
  `--pages 1-3,5`); an LLM parse previews the exact redacted text that would be sent, is opt-in per
  statement, and is never auto-confirmed.
- **The cascade ends in review.** Kind detection → your rules → ~120 built-in high-precision rules →
  the issuer's own category column, where the statement prints one → a cache of past
  classifications → an LLM, only for what nothing local could resolve → an `others/uncategorized`
  fallback that still needs your review. That fallback is recorded as `classified_by='unplaced'`
  ("nothing could classify this", not `llm`: no model answered) and is never saved to the merchant
  cache; it is also what *Revert to automatic* writes when no local layer answers. The Review screen
  can re-run the cascade over everything uncategorized.
- **Suggestions are the cascade, laid side by side.** `GET /api/transactions/{id}/candidates`
  evaluates every layer independently, reusing the cascade's own matching so the two cannot drift:
  your rules (and legacy pins), built-in rules, the issuer's label, and the learned merchant cache
  (reported as `llm` when the saved answer came from the LLM). It is read-only and makes no LLM or
  network call. A one-time edit is listed as `one_time_edit` (current) with the layers beneath it,
  and settles any conflict. The list endpoint can add each row's `candidates`/`conflict`
  (`include_candidates`, `include_conflict`) and filter with `?conflict=true`; the filter is
  computed in Python over the rows the other filters match, with one rule scan per distinct
  merchant rather than per row, so it is fast on a household-sized database (tens of thousands of
  rows) but is not indexed SQL. Each candidate also carries `is_automatic` (the winning layer,
  which is what an edited row gets back). `POST /api/transactions/{id}/revert-to-automatic` and
  `POST /api/transactions/bulk-revert-to-automatic` clear `classified_by='user'` and re-run only the
  deterministic cascade (`cascade.revert_to_automatic`: no LLM, no `merchant_map` write or hit
  count), returning the same undo token as `POST /api/review/accept` for `POST /api/review/undo`.
- **A one-time edit teaches the app nothing** about the merchant or future transactions. A rule
  reaches transactions you already have only when you press "Apply to existing" on the Rules screen
  (which first shows how many rows it will change, and whether that spans several users or changes
  kinds, then offers an Undo), and it never changes one you edited by hand; undoing a Review accept
  or a rule application never reverts something you edited afterwards. Older versions silently
  pinned a merchant on every single-transaction edit; on upgrade those pins became ordinary rules
  you can see, edit and delete on the Rules screen (ranked after your other rules), and the
  transactions those pins had classified are no longer treated as hand edits, so "Apply to
  existing" reaches them (an edit you made by hand stays).
- **Reconciliation** uses whichever the layout provides: section subtotals, running balance, or
  the opening/closing balance equation, and banners a warning when they don't add up.

### Importing transaction CSVs

In **Spending › Import**, choose the owner, then drop transaction CSVs into the upload area or
click it to browse. You can add multiple files, including statement PDFs, together. Review the
account and amount direction for each CSV, then click **Import CSV** on that file. Use UTF-8
exports with a header row, up to 10,000 transaction rows and 25 MB. Commas, semicolons, and tabs
are supported as delimiters.

- **Discover exports** include transaction and posting dates, a description, a signed amount, and
  a category. They use positive amounts for spending. **Automatic (Discover only)** uses the owner's
  Discover credit account, creates one if needed, or asks you to choose if more than one matches.
- **Other bank or card exports** need an existing account and columns for the date, description,
  and either a signed amount or separate debit and credit amounts. Headers such as `Date`,
  `Description`, `Amount`, `Debit`, and `Credit` are supported. With a single amount column,
  choose what positive numbers represent. Use **Automatic** when debit and credit have separate
  columns. Amounts use the currency of the selected account.

CSV imports use local classification and skip exact overlaps with existing transactions on the same
account. Rows with different dates or descriptions may need review. Each import appears under
**Imported statements** with the new and duplicate row counts. The app stores the imported
transactions and import record and discards the source CSV after upload.

## Supported statement layouts

Nine built-in layouts, identified by structure (never by bank name — which bank issued a statement
is separate, user-editable data):

| Layout | Shape | Typical source |
|---|---|---|
| **A** — `layout_a_credit` | Sectioned, dual-date (transaction date + posting date), per-section totals | Credit card |
| **B** — `layout_b_credit` | Two tables — an activity table plus a separate, non-transactional interest-charged table | Credit card |
| **C** — `layout_c_credit` | Repeating column-header rows double as section delimiters, no explicit section headings | Credit card |
| **D** — `layout_d_bank` | Separate debit/credit columns, a running balance on every row | Bank statement; also most **debit-card** activity |
| **E** — `layout_e_credit` | Sectioned, dual-date, reference/account columns, header stacked over two lines | Credit card |
| **F** — `layout_f_credit` | Sale/post-date stacked header, per-holder and promo sub-headings, rewards sidebar, year from the year-to-date heading | Credit card |
| **G** — `layout_g_credit` | Per-holder sections with the header repeated under each, month-name dates | Credit card |
| **H** — `layout_h_credit` | One activity date, OCR-tolerant amounts, period from the summary or statement-date footer | Credit card |
| **I** — `layout_i_credit` | Category column, `MM/DD/YY` dates, `$ 200.00` amounts, wrapped reference lines | Credit card |

Layouts E–I are the **seed templates** that ship with the app. Every template has a descriptive
default label and can be given your own display name (Rules › Extractors › Templates); names stay
local.

**Debit cards have no dedicated layout.** Debit-card activity is either a bank statement (Layout D,
or the generic parser's debit/credit-column mode) or a card-style statement with signed amounts
(Layouts A–C, or the generic parser's signed-amount mode) — see D11 in the design record.

**Anything else** goes through the **generic fallback parser**, and if that isn't confident either,
an **unknown-layout funnel**: a correctable preview table, then a point-and-click column mapper
that produces a reusable, versioned **layout spec** (plain YAML, no code, no LLM) saved locally and
tried automatically on the account's next statement. Alternatively, choose the **LLM extractor** for
that statement (see [Using an LLM](#using-an-llm-local-or-remote)). See [docs/LAYOUTS.md](docs/LAYOUTS.md) for
the full per-layout specification and how to write one by hand.

## Supported tax forms

Tax forms are a separate import path (`pfa tax import`) with their own parsers. Use software-generated
PDFs in USD. For unreadable text, local OCR requires Tesseract with English language data
(included in the Docker image). Always verify the figures against the original before use.

| Form | Role | What is read |
|---|---|---|
| **W-2** | source | Wages (box 1); federal, Social Security, Medicare, state and local tax withheld; several employers or copies in one file |
| **1099-INT** | source | Interest (boxes 1, 3), tax-exempt interest as a memo item, federal and state withholding |
| **1099-DIV** | source | Ordinary dividends, qualified dividends (memo), capital-gain distributions, exempt-interest dividends (memo), withholding |
| **1099-B** | source | Net short-term and long-term gain or loss, and withholding (proceeds and cost basis are not stored) |
| **1099-NEC / 1099-MISC** | source | Nonemployee compensation; rents, royalties and other income; withholding |
| **Consolidated 1099** | source | A broker's composite statement: its 1099-INT, -DIV, -B and -MISC sections, per account |
| **Form 1040** (2022-2025) | return | Income lines, Schedules D, 1, 2 and C, total tax, payments, refund or amount owed, and an estimated ordinary/preferential tax split |
| **Form 1040-NR** (2021–2025) | return | Effectively connected income, AGI, taxable income, total tax, federal withholding, payments, and refund or amount owed |

Not supported: 1040-SR and 1040-X, state returns and handwritten forms. The exact boxes and
how they map to categories are in [docs/TAX.md](docs/TAX.md).

## CLI reference

```
pfa migrate              create/upgrade the DB, sync the taxonomy and builtin rules
pfa serve                start the web server (127.0.0.1 + per-launch token; --host needs a password)
pfa auth                 helpers for the web login (hash-password)
pfa import <pdf>...      import statement PDFs (--pages, --parser-id llm)
pfa classify             run the classification cascade over unclassified transactions
pfa report               print monthly category totals for a date range
pfa export               export transactions to CSV/JSON (never includes account masks)
pfa backup               move all data to another machine (create / inspect / restore)
pfa documents            your PDFs under readable names (where / reorganize [--dry-run] / check / scan [--dry-run])
pfa llm                  configure the LLM (show / set / enable / disable / set-key / clear-key / test)
pfa doctor               diagnose the local install: Python, data dir, DB, secret backend (read-only; --write-test), LLM
pfa eval                 run the classifier evaluation harness against a labelled CSV
pfa users                manage local users (list / add / set-default)
pfa issuers              manage issuers (list / add), so later imports auto-confirm
pfa tax                  income & tax analysis from tax forms (import / list / report / delete)
```

Run `pfa --help` or `pfa <command> --help` for full options; see
[docs/CLI.md](docs/CLI.md) for a worked example of each command.

## Documentation

- [docs/INSTALL.md](docs/INSTALL.md) — installing (Windows/macOS/Linux), upgrading, uninstalling, troubleshooting
- [docs/DOCKER.md](docs/DOCKER.md) — the Docker image for a NAS or home server: compose file, storage, login, HTTPS, offline use
- [docs/CLI.md](docs/CLI.md) — full CLI command reference
- [docs/LAYOUTS.md](docs/LAYOUTS.md) — the four built-in layout specifications and how to add one
- [docs/TAX.md](docs/TAX.md) — income and tax analysis: supported forms, boxes, rates, the estimate and its limits
- [docs/FORECAST.md](docs/FORECAST.md) — net worth forecast: sources, parameters, formula, presets and limits
- [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md) — the security checklist, re-verified against
  the shipped code
- [SECURITY.md](SECURITY.md) — threat model and vulnerability reporting
- [CONTRIBUTING.md](CONTRIBUTING.md) — development setup, checks, and how to add a statement or tax-form parser

## License

MIT — see [LICENSE](LICENSE).
